/**
 * 锚定状态持久化模块（设计稿：docs/superpowers/specs/2026-12-13-anchor-state-
 * persistence-design.md，2026-12-13 评审后修订稿）。
 *
 * 职责：把 per-session 锚定运行态（累计值、prev 样本链、转移标志、defer 状态
 * 与增量游标）经宿主 `storage` 服务的 `json` 后端落盘，并在进程重启后首次
 * 遇到同 session 时读回，供入口层构造续行 runtime。管持久化面与恢复守卫；
 * 不管 nudge 文案/阈值，也不改锚定计量的 A/B 状态机（decide 原样消费恢复态）。
 *
 * 服务面是**可选**的：`ctx.get('storage')` 在未提供时返回 undefined（Cordis 4
 * 惰性服务解析），插件不新增硬 inject；服务缺失、后端缺失、open/读/写失败
 * 一律降级为易失行为（与未接存储的现状逐字一致），不阻断 pre-step。
 *
 * 写序纪律：宿主 KV 契约不串行化并发写，写序是调用方责任（storage/
 * backend.ts「KvUnit」注释）。本模块用一条 per-store promise 链串行化所有
 * putRecord；单元选 `per-record` 布局（每次只重写自己的 session 记录，避免
 * single 布局整文件回退丢他会话记录），记录 key 用 `sessionId`（须匹配
 * `[a-zA-Z0-9_-]+`，`session-<uuid>` 合法）。
 *
 * 关闭纪律：dispose 时先 flush 挂起写、再 `unit.close()`。同名 unit 重复 open
 * 会抛错，不关会在插件重载/HMR 后永久降级。
 */
import { z } from 'zod';
import type { PluginConfig } from '../config.js';
import type { IncrementsCursor, SessionRuntime } from '../core/scheduler.js';
import {
  mintCalibrateTokens,
  mintStepTokens,
  type AnchorKind,
  type AnchorSample,
} from '../core/types.js';

/** storage 单元名（UNIT_NAME_RE = /^[a-z][a-z0-9_]*$/：连字符非法）。 */
export const ANCHOR_UNIT_NAME = 'dsh_context_strata';
/** 单元内表名（同受 UNIT_NAME_RE 约束）。 */
export const ANCHOR_TABLE = 'anchor';
/** 记录内容版本（记录内 `v` 承载；unit version 保持 1）。 */
export const ANCHOR_RECORD_VERSION = 1;
const DEFAULT_DEBOUNCE_MS = 250;

/** 落盘快照（白名单字段，逐字段见设计 §4.1）。NaN 哨兵编码为 null。 */
export interface PersistedAnchorSnapshot {
  v: 1;
  savedAt: number;
  /** 保存时该会话的采样 revision（取 anchorPrevLogRevision，仅 anchor 轮有值）。 */
  logRevision?: number;
  /** 步进基线；null = 未校准的 NaN 哨兵（绝不可落 0）。 */
  stepBaselineTokens: number | null;
  lastNudgeStep: number;
  emergencySuppressArmed: boolean;
  deferStreak: number;
  deferPending?: { step: number; turn: number | null };
  cursor?: IncrementsCursor;
  deferSkipArmed?: boolean;
  /** 锚定累计；null = 计量缺失轮的 NaN 哨兵。 */
  anchorGrowthTokens?: number | null;
  anchorPrevStepTokens?: number;
  anchorPrevTotalTokens?: number;
  anchorPrevKind?: AnchorKind;
  anchorPrevLogRevision?: number;
  anchorLastRho?: number;
  anchorResyncPending?: true;
  anchorFlipCount?: number;
}

const nullableNumber = z.union([z.number(), z.null()]);

/**
 * 记录 schema：strictObject 拒收多余字段（旧版本/手工写入的脏项整条丢弃），
 * `z.number()` 在 zod 4 里拒绝 NaN/Infinity，故数值字段天然只收有限值；
 * 两个 NaN 哨兵字段显式允许 null。
 */
const snapshotSchema = z.strictObject({
  v: z.literal(ANCHOR_RECORD_VERSION),
  savedAt: z.number(),
  logRevision: z.number().optional(),
  stepBaselineTokens: nullableNumber,
  lastNudgeStep: z.number(),
  emergencySuppressArmed: z.boolean(),
  deferStreak: z.number(),
  deferPending: z
    .object({ step: z.number(), turn: z.union([z.number(), z.null()]) })
    .optional(),
  cursor: z
    .object({
      modelStepsCompleted: z.number(),
      compressCompleted: z.number(),
      nativeCompressCompleted: z.number(),
    })
    .optional(),
  deferSkipArmed: z.boolean().optional(),
  anchorGrowthTokens: nullableNumber.optional(),
  anchorPrevStepTokens: z.number().optional(),
  anchorPrevTotalTokens: z.number().optional(),
  anchorPrevKind: z.enum(['usage', 'estimated', 'none']).optional(),
  anchorPrevLogRevision: z.number().optional(),
  anchorLastRho: z.number().optional(),
  anchorResyncPending: z.literal(true).optional(),
  anchorFlipCount: z.number().optional(),
});

const snapshotSchemaStrict = snapshotSchema;

/** 解析一条落盘记录；失败（版本不符/缺字段/多余字段/类型错）按缺失处理。 */
export function parseSnapshot(raw: unknown): PersistedAnchorSnapshot | undefined {
  if (raw === undefined || raw === null) return undefined;
  const parsed = snapshotSchemaStrict.safeParse(raw);
  return parsed.success ? (parsed.data as PersistedAnchorSnapshot) : undefined;
}

function finiteOrNull(n: number): number | null {
  return Number.isFinite(n) ? n : null;
}

/** 运行态 → 落盘快照（纯函数）。NaN 哨兵统一编码 null，undefined 不建键。 */
export function captureSnapshot(
  runtime: SessionRuntime,
  savedAt: number,
): PersistedAnchorSnapshot {
  const prevKind = runtime.anchorPrevKind;
  const prevTotal = runtime.anchorPrevTotalTokens;
  const prevRevision = runtime.anchorPrevLogRevision;
  const growth = runtime.anchorGrowthTokens;
  return {
    v: ANCHOR_RECORD_VERSION,
    savedAt,
    stepBaselineTokens: finiteOrNull(runtime.stepBaselineTokens),
    lastNudgeStep: runtime.lastNudgeStep,
    emergencySuppressArmed: runtime.emergencySuppressArmed === true,
    deferStreak: runtime.defer.streak,
    ...(runtime.defer.pending !== undefined
      ? { deferPending: { step: runtime.defer.pending.step, turn: runtime.defer.pending.turn } }
      : {}),
    ...(runtime.incrementsCursor !== undefined
      ? {
          cursor: {
            modelStepsCompleted: runtime.incrementsCursor.modelStepsCompleted,
            compressCompleted: runtime.incrementsCursor.compressCompleted,
            nativeCompressCompleted: runtime.incrementsCursor.nativeCompressCompleted,
          },
        }
      : {}),
    ...(runtime.deferSkipArmed === true ? { deferSkipArmed: true } : {}),
    ...(prevKind !== undefined ? { anchorPrevKind: prevKind } : {}),
    ...(prevTotal !== undefined ? { anchorPrevTotalTokens: prevTotal as number } : {}),
    ...(prevRevision !== undefined ? { anchorPrevLogRevision: prevRevision } : {}),
    ...(prevRevision !== undefined ? { logRevision: prevRevision } : {}),
    ...(growth !== undefined
      ? { anchorGrowthTokens: Number.isFinite(growth) ? growth : null }
      : {}),
    ...(runtime.anchorPrevStepTokens !== undefined
      ? { anchorPrevStepTokens: runtime.anchorPrevStepTokens as number }
      : {}),
    ...(runtime.anchorLastRho !== undefined ? { anchorLastRho: runtime.anchorLastRho } : {}),
    ...(runtime.anchorResyncPending === true ? { anchorResyncPending: true } : {}),
    ...(runtime.anchorFlipCount !== undefined ? { anchorFlipCount: runtime.anchorFlipCount } : {}),
  };
}

/**
 * 落盘快照 → 续行 runtime（纯函数，入口层在守卫通过后调用）。
 * 品牌字段经铸造器重建（禁止裸 as）；null 还原为 NaN 哨兵（NaN 会让首轮走
 * 校准分支、只校准不发送）；configSnapshot 按当前配置重新冻结（显式偏离
 * 主设计「同会话配置冻结」：重启后改配置即对该会话生效一次，见设计 §5.3）。
 */
export function runtimeFromSnapshot(
  seed: PersistedAnchorSnapshot,
  config: PluginConfig,
  initialStepTokens: number,
): SessionRuntime {
  const baseline =
    seed.stepBaselineTokens === null
      ? Number.NaN
      : Number.isFinite(seed.stepBaselineTokens)
        ? seed.stepBaselineTokens
        : initialStepTokens;
  const growth =
    seed.anchorGrowthTokens === undefined
      ? undefined
      : seed.anchorGrowthTokens === null
        ? Number.NaN
        : seed.anchorGrowthTokens;
  return {
    stepBaselineTokens: mintStepTokens(baseline),
    emergencySuppressArmed: seed.emergencySuppressArmed === true,
    lastNudgeStep: seed.lastNudgeStep,
    defer: {
      streak: seed.deferStreak,
      ...(seed.deferPending !== undefined
        ? { pending: { step: seed.deferPending.step, turn: seed.deferPending.turn } }
        : {}),
    },
    configSnapshot: Object.freeze({ ...config }),
    ...(seed.cursor !== undefined ? { incrementsCursor: { ...seed.cursor } } : {}),
    ...(seed.deferSkipArmed === true ? { deferSkipArmed: true } : {}),
    ...(growth !== undefined ? { anchorGrowthTokens: growth } : {}),
    ...(seed.anchorPrevStepTokens !== undefined
      ? { anchorPrevStepTokens: mintStepTokens(seed.anchorPrevStepTokens) }
      : {}),
    ...(seed.anchorPrevTotalTokens !== undefined
      ? { anchorPrevTotalTokens: mintCalibrateTokens(seed.anchorPrevTotalTokens) }
      : {}),
    ...(seed.anchorPrevKind !== undefined ? { anchorPrevKind: seed.anchorPrevKind } : {}),
    ...(seed.anchorPrevLogRevision !== undefined
      ? { anchorPrevLogRevision: seed.anchorPrevLogRevision }
      : {}),
    ...(seed.anchorLastRho !== undefined ? { anchorLastRho: seed.anchorLastRho } : {}),
    ...(seed.anchorResyncPending === true ? { anchorResyncPending: true } : {}),
    ...(seed.anchorFlipCount !== undefined ? { anchorFlipCount: seed.anchorFlipCount } : {}),
  };
}

/** 守卫所需的投影累计计数（与 SnapshotCounts 同形，取三项即可）。 */
export interface GuardCounts {
  modelStepsCompleted: number;
  compressCompleted: number;
  nativeCompressCompleted: number;
}

/**
 * 恢复守卫（设计 §5.2 六条）：schema 已过（条件 1）+ 本函数覆盖 2–6。
 * 任一不过 → 调用方丢弃整条记录、从头建链（绝不部分采用）。
 */
export function acceptSnapshot(
  seed: PersistedAnchorSnapshot,
  sample: AnchorSample | null | undefined,
  counts: GuardCounts,
): boolean {
  // 条件 2 + 3：prev 四字段要么同时缺、要么同时有；数值字段有限。
  const trio = [seed.anchorPrevKind, seed.anchorPrevTotalTokens, seed.anchorPrevLogRevision];
  const trioPresent = trio.filter((v) => v !== undefined).length;
  if (trioPresent !== 0 && trioPresent !== trio.length) return false;
  if (seed.anchorPrevStepTokens !== undefined && !Number.isFinite(seed.anchorPrevStepTokens)) {
    return false;
  }
  if (!Number.isFinite(seed.lastNudgeStep) || !Number.isFinite(seed.deferStreak)) return false;
  if (seed.deferPending !== undefined && !Number.isFinite(seed.deferPending.step)) return false;
  if (seed.anchorLastRho !== undefined && !Number.isFinite(seed.anchorLastRho)) return false;
  if (seed.anchorFlipCount !== undefined && !Number.isFinite(seed.anchorFlipCount)) return false;
  if (seed.cursor !== undefined) {
    const cursor = seed.cursor;
    if (
      !Number.isFinite(cursor.modelStepsCompleted)
      || !Number.isFinite(cursor.compressCompleted)
      || !Number.isFinite(cursor.nativeCompressCompleted)
    ) {
      return false;
    }
  }

  // 条件 4：冷却可推进（否则回卷/截断后 cooldown 永远不过）。
  if (counts.modelStepsCompleted < seed.lastNudgeStep) return false;

  // 条件 5：增量游标不得超过当次投影计数（否则日志被外部截断）。
  if (seed.cursor !== undefined) {
    if (seed.cursor.modelStepsCompleted > counts.modelStepsCompleted) return false;
    if (seed.cursor.compressCompleted > counts.compressCompleted) return false;
    if (seed.cursor.nativeCompressCompleted > counts.nativeCompressCompleted) return false;
  }

  // 条件 6：revision 弱守卫（只防外部截断；日志只增，正常路径恒真）。
  // sample.logRevision 有限性由宿主计量解析边界保证（measurement.ts），核心层不再校验。
  if (seed.logRevision !== undefined && sample !== undefined && sample !== null) {
    if (seed.logRevision > sample.logRevision) return false;
  }
  return true;
}

// —— 宿主 storage 面的最小结构类型（不 import 宿主包，保持零类型依赖）——

interface KvUnitLike {
  loadAll(): Promise<{ tables: Record<string, Record<string, unknown>>; global: unknown }>;
  putRecord(table: string, key: string, value: unknown): Promise<void>;
  close(): Promise<void>;
}

interface StorageHubLike {
  backend?: { get(name: string): { kv?: { open(descriptor: unknown): Promise<KvUnitLike> } } };
}

type TimerApi = {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
};

function timers(): TimerApi | undefined {
  const g = globalThis as unknown as Partial<TimerApi>;
  return typeof g.setTimeout === 'function' && typeof g.clearTimeout === 'function'
    ? (g as TimerApi)
    : undefined;
}

export interface AnchorStoreOptions {
  /** 防抖窗口（默认 250ms；测试可调小）。 */
  debounceMs?: number;
  /** 时钟（默认 Date.now；测试可注入）。 */
  now?: () => number;
  /** 失败告警出口（默认全局 console.warn；测试可捕获）。 */
  onWarn?: (message: string) => void;
}

/**
 * per-session 锚定状态持久化仓库。
 *
 * 生命周期：`loadOnce`（每个 session 每进程一次）→ `save`（每次 pre-step，
 * 250ms 防抖；跳变点立即写）→ `flush`（dispose 前落盘）→ `close`（释放 unit）。
 * 服务/后端缺失或任何 IO 失败时全部降级为易失行为并只告警一次。
 */
export class AnchorStore {
  readonly #ctx: unknown;
  readonly #config: PluginConfig;
  readonly #debounceMs: number;
  readonly #now: () => number;
  readonly #onWarn: (message: string) => void;
  readonly #warned = new Set<string>();
  readonly #loaded = new Map<string, PersistedAnchorSnapshot | undefined>();
  readonly #pending = new Map<string, SessionRuntime>();

  #unit: Promise<KvUnitLike | undefined> | undefined;
  #writeChain: Promise<void> = Promise.resolve();
  #timer: unknown;
  #closed = false;

  constructor(ctx: unknown, config: PluginConfig, options: AnchorStoreOptions = {}) {
    this.#ctx = ctx;
    this.#config = config;
    this.#debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    this.#now = options.now ?? (() => Date.now());
    this.#onWarn =
      options.onWarn
      ?? ((message: string) => {
        try {
          (globalThis as unknown as { console?: { warn?: (m: string) => void } }).console?.warn?.(
            `[dsh-context-strata] ${message}`,
          );
        } catch {
          // 告警面本身失败不改变调度结果
        }
      });
  }

  /** 该配置副本（只读，便于测试/诊断）。 */
  get config(): PluginConfig {
    return this.#config;
  }

  /**
   * 读一次该 session 的落盘快照（进程内缓存；无记录返回 undefined）。
   * 永不 reject：任何失败降级为 undefined 并告警一次。
   */
  async loadOnce(sessionId: string): Promise<PersistedAnchorSnapshot | undefined> {
    if (this.#closed) return undefined;
    if (this.#loaded.has(sessionId)) return this.#loaded.get(sessionId);
    const unit = await this.#openUnit();
    if (unit === undefined) {
      this.#loaded.set(sessionId, undefined);
      return undefined;
    }
    try {
      const state = await unit.loadAll();
      const record = state?.tables?.[ANCHOR_TABLE]?.[sessionId];
      const parsed = parseSnapshot(record);
      this.#loaded.set(sessionId, parsed);
      return parsed;
    } catch (err) {
      this.#warnOnce('load', err);
      this.#loaded.set(sessionId, undefined);
      return undefined;
    }
  }

  /**
   * 记录一次待落盘状态。`immediate` 用于跳变点（nudge 发出/压缩消费/重锚
   * 挂起翻转）立即排入写链；其余按防抖窗口合并，只写最新值。
   * 同步返回：写链失败不影响调用方调度结果。
   */
  save(sessionId: string, runtime: SessionRuntime, options: { immediate?: boolean } = {}): void {
    if (this.#closed) return;
    this.#pending.set(sessionId, runtime);
    if (options.immediate === true) {
      this.#enqueuePending();
      return;
    }
    if (this.#timer !== undefined) return;
    const api = timers();
    if (api === undefined) {
      this.#enqueuePending();
      return;
    }
    this.#timer = api.setTimeout(() => {
      this.#timer = undefined;
      this.#enqueuePending();
    }, this.#debounceMs);
    // 定时器句柄不阻止进程退出（Node 侧 unref；其它环境无此方法时忽略）。
    const unref = (this.#timer as { unref?: () => void } | undefined)?.unref;
    if (typeof unref === 'function') {
      try {
        unref.call(this.#timer);
      } catch {
        // 忽略
      }
    }
  }

  /** 立即落盘全部挂起写（取消防抖定时器），等待写链排空。 */
  async flush(): Promise<void> {
    this.#cancelTimer();
    this.#enqueuePending();
    await this.#writeChain;
  }

  /** dispose：flush → 释放 unit（幂等）。 */
  async close(): Promise<void> {
    if (this.#closed) return;
    await this.flush();
    this.#closed = true;
    const unitPromise = this.#unit;
    this.#unit = undefined;
    if (unitPromise === undefined) return;
    try {
      const unit = await unitPromise;
      await unit?.close();
    } catch (err) {
      this.#warnOnce('close', err);
    }
  }

  #cancelTimer(): void {
    if (this.#timer === undefined) return;
    const api = timers();
    try {
      api?.clearTimeout(this.#timer);
    } catch {
      // 忽略
    }
    this.#timer = undefined;
  }

  #enqueuePending(): void {
    this.#cancelTimer();
    if (this.#pending.size === 0) return;
    const batch = [...this.#pending.entries()];
    this.#pending.clear();
    for (const [sessionId, runtime] of batch) {
      const snapshot = captureSnapshot(runtime, this.#now());
      this.#writeChain = this.#writeChain.then(() => this.#put(sessionId, snapshot));
    }
  }

  async #put(sessionId: string, snapshot: PersistedAnchorSnapshot): Promise<void> {
    const unit = await this.#openUnit();
    if (unit === undefined) return;
    try {
      await unit.putRecord(ANCHOR_TABLE, sessionId, snapshot);
      this.#loaded.set(sessionId, snapshot);
    } catch (err) {
      this.#warnOnce('write', err);
    }
  }

  #openUnit(): Promise<KvUnitLike | undefined> {
    if (this.#unit !== undefined) return this.#unit;
    this.#unit = (async (): Promise<KvUnitLike | undefined> => {
      try {
        const hub = (this.#ctx as { get?: (name: string) => unknown } | undefined)?.get?.(
          'storage',
        ) as StorageHubLike | undefined;
        const facet = hub?.backend?.get?.('json');
        const kv = facet?.kv;
        if (kv === undefined || typeof kv.open !== 'function') {
          this.#warnOnce('no-storage', 'storage service unavailable; anchor state stays volatile');
          return undefined;
        }
        return await kv.open({
          name: ANCHOR_UNIT_NAME,
          version: 1,
          tables: [ANCHOR_TABLE],
          hasGlobal: false,
          layout: 'per-record',
        });
      } catch (err) {
        this.#warnOnce('open', err);
        return undefined;
      }
    })();
    return this.#unit;
  }

  #warnOnce(key: string, err: unknown): void {
    if (this.#warned.has(key)) return;
    this.#warned.add(key);
    const detail = err instanceof Error ? err.message : String(err);
    try {
      this.#onWarn(`anchor-store ${key}: ${detail}`);
    } catch {
      // 告警面失败不改变调度结果
    }
  }
}
