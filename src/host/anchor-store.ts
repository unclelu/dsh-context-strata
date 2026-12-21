/**
 * 锚定快照的纯函数与恢复守卫（白名单解析、捕获、恢复、接受判定）。
 * 旧宿主 storage 读写类已移除；旧 JSON 只由导入器经隔离适配器一次性读取，
 * 日常持久化只走 SQLite 锚定仓储。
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
import { createWarnOnce, type WarnOnce } from './warn-once.js';

/** 记录内容版本（记录内 `v` 承载；unit version 保持 1）。 */
export const ANCHOR_RECORD_VERSION = 1;

/** 落盘快照（白名单字段）。NaN 哨兵编码为 null。 */
export interface PersistedAnchorSnapshot {
  v: 1;
  savedAt: number;
  /** 保存时该会话的采样 revision（取 anchorPrevLogRevision，仅 anchor 轮有值）。 */
  logRevision?: number;
  /** 步进基线；null = 未校准的 NaN 哨兵（绝不可落 0）。 */
  stepBaselineTokens: number | null;
  lastNudgeStep: number;
  deferStreak: number;
  deferPending?: { step: number; turn: number | null };
  cursor?: IncrementsCursor;
  deferSkipArmed?: boolean;
  /**
   * 上一轮压缩总开关实时值（恒存布尔，含 false）：恢复后关→开翻转判定的
   * 唯一存值来源；旧快照缺键 → undefined（一次性不重锚偏差，见 Task 5）。
   */
  compressionLiveAtLastStep?: boolean;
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
  /** 历史兼容：独立紧急档删除前落盘的状态字段，读取后剥离，新写入不产生。 */
  emergencySuppressArmed: z.boolean().optional(),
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
  compressionLiveAtLastStep: z.boolean().optional(),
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
  if (!parsed.success) return undefined;
  const data: Record<string, unknown> = { ...parsed.data };
  delete data.emergencySuppressArmed;
  return data as unknown as PersistedAnchorSnapshot;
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
    // 恒存建键（含 false）：false 是须跨进程恢复的事实本身（下一进程首轮据此
    // 判关→开翻转并重锚），与 deferSkipArmed 的 only-true 先例刻意偏离——
    // 若随先例省略，关态存值丢失、重启后漏重锚。undefined（无存值，合成
    // 运行时）不建键，与规格「缺字段=undefined 不重锚」对齐；生产路径每轮
    // finalRuntime 必写布尔实时值。
    ...(runtime.compressionLiveAtLastStep !== undefined
      ? { compressionLiveAtLastStep: runtime.compressionLiveAtLastStep === true }
      : {}),
  };
}

/**
 * 落盘快照 → 续行 runtime（纯函数，入口层在守卫通过后调用）。
 * 品牌字段经铸造器重建（禁止裸 as）；null 还原为 NaN 哨兵（NaN 会让首轮走
 * 校准分支、只校准不发送）；configSnapshot 按当前配置重新冻结（显式偏离
 * 「同会话配置冻结」口径：重启后改配置即对该会话生效一次）。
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
    // 存在即还原（含 false）：不用 === true 条件，false 是有效存值。
    ...(seed.compressionLiveAtLastStep !== undefined
      ? { compressionLiveAtLastStep: seed.compressionLiveAtLastStep }
      : {}),
  };
}

/** 守卫所需的投影累计计数（与 SnapshotCounts 同形，取三项即可）。 */
export interface GuardCounts {
  modelStepsCompleted: number;
  compressCompleted: number;
  nativeCompressCompleted: number;
}

/**
 * 恢复守卫六条：schema 已过（条件 1）+ 本函数覆盖 2–6。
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
