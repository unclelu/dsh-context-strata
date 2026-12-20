/**
 * 易失态表。
 *
 * 唯一持有 per-session 易失态（nudge 基线、defer 状态机、会话配置快照）的
 * 模块：纯 TS 状态持有，零宿主 import（具体计算在 `core/scheduler.ts`，
 * 本模块只负责分键存取与生命周期）。重启即重置（可接受），不入持久
 * 投影、不序列化。
 *
 * 会话配置冻结（存储与失效点在此）：`getOrCreate` 首次观测时把配置
 * 快照入内存（拷贝+冻结，见 `createSessionRuntime`），此后同一 session 的
 * 新配置入参一律忽略；中途改配置只对新会话（或 dispose 后重建的会话）
 * 生效。调用方在每次 `decide` 时传回 `runtime.configSnapshot`。
 *
 * 持有引用纪律：`get`/`getOrCreate` 返回活引用，调用方禁止就地修改
 * 其字段（decide 为纯函数、靠入参不被改动才可组合）；状态推进必须走
 * `set(sessionId, decide(...).newRuntime)` 回写整对象。唯一例外是工厂
 * 产出的全新对象在首次持有前由本模块组装。
 *
 * 原文索引持有：per-session 易失 side-map（seq→原文）的
 * 就绪索引另表存于本模块（`SessionOriginIndex`），与 scheduler 运行态同
 * 生命周期（dispose/clear 同清）。adapter 在投影折叠期捕获原文，工具层
 * 覆盖校验通过后整对象写通本表；索引缺失=重建期（工具回 INDEX_REBUILDING），
 * 永不残缺服务。与 `SessionRuntime` 分表：原文索引不属调度状态，
 * 混入会污染 decide 的纯入参面。
 */
import type { PluginConfig } from './config.js';
import {
  createSessionRuntime,
  NUDGE_LOG_MAX,
  type NudgeLogEntry,
  type SessionRuntime,
} from './core/scheduler.js';
import type { StepTokens } from './core/types.js';

export type { SessionRuntime } from './core/scheduler.js';

/**
 * nudge 判定日志侧表：会话内环形日志，不进
 * `SessionRuntime`（decide 的逐字段重建会丢未列字段），也不进锚定持久
 * 记录——重启后清空，属可接受的调试面。cap `NUDGE_LOG_MAX`，超限删最旧。
 */
export class NudgeLogStore {
  readonly #logs = new Map<string, NudgeLogEntry[]>();

  append(sessionId: string, entry: NudgeLogEntry): void {
    const frozen = Object.freeze(entry);
    const arr = this.#logs.get(sessionId) ?? [];
    arr.push(frozen);
    if (arr.length > NUDGE_LOG_MAX) arr.splice(0, arr.length - NUDGE_LOG_MAX);
    this.#logs.set(sessionId, arr);
  }

  /** 最近 n 条（append 序）；无记录返回空数组。 */
  recent(sessionId: string, n: number): NudgeLogEntry[] {
    const arr = this.#logs.get(sessionId);
    if (arr === undefined || arr.length === 0 || n <= 0) return [];
    return arr.slice(-n);
  }

  clear(sessionId: string): void {
    this.#logs.delete(sessionId);
  }

  clearAll(): void {
    this.#logs.clear();
  }
}

/** per-session 原文易失索引持有项。 */
export interface SessionOriginIndex {
  /** seq → 节点原文（adapter 捕获面活引用，只读消费；内容只增）。 */
  readonly texts: ReadonlyMap<number, string>;
  /** 是否就绪（由工具层对当次快照 history seq 覆盖校验后置位）。 */
  readonly ready: boolean;
}

/** per-session 运行态表：按 sessionId 分键，dispose 时逐个清理、插件销毁时整表清理。 */
export class SessionRuntimeStore {
  readonly #sessions = new Map<string, SessionRuntime>();
  /** Current writer owner (the live agent) for owned entries. */
  readonly #owners = new Map<string, object>();
  readonly #originIndexes = new Map<string, SessionOriginIndex>();
  /** nudge 判定日志侧表：与运行态同生命周期（dispose 同清）。 */
  readonly nudgeLog = new NudgeLogStore();

  /** 追加一条判定日志（index 在 decide 后合成 entry 经此落表）。 */
  appendNudgeLog(sessionId: string, entry: NudgeLogEntry): void {
    this.nudgeLog.append(sessionId, entry);
  }

  /**
   * 取已有运行态；不存在时以首次观测的配置与步进计量新建（基线 = 首次
   * 步进计量，品牌类型强制口径，防洪水）。已存在时
   * `config`/`initialStepTokens`/`step` 入参被忽略（配置冻结语义）。
   *
   * `seed` 为持久化快照恢复出的续行运行态（锚定状态持久化）：
   * 仅在该 session 进程内尚无运行态时采用；已存在时一律以内存态为准
   * （同 session 并发首步的竞态由入口层的「await 后重查」兜底）。
   */
  getOrCreate(
    sessionId: string,
    config: PluginConfig,
    initialStepTokens: StepTokens,
    step: number,
    seed?: SessionRuntime,
  ): SessionRuntime {
    const existing = this.#sessions.get(sessionId);
    if (existing !== undefined) return existing;
    const created = seed ?? createSessionRuntime(config, initialStepTokens, step);
    this.#sessions.set(sessionId, created);
    return created;
  }

  /**
   * Create or read the runtime belonging to this agent. A new owner never
   * inherits the previous owner's volatile chain; it starts from `seed`.
   */
  getOrCreateOwned(
    owner: object,
    sessionId: string,
    config: PluginConfig,
    initialStepTokens: StepTokens,
    step: number,
    seed?: SessionRuntime,
  ): SessionRuntime {
    if (this.#owners.get(sessionId) === owner) {
      const existing = this.#sessions.get(sessionId);
      if (existing !== undefined) return existing;
    }
    const created = seed ?? createSessionRuntime(config, initialStepTokens, step);
    this.#owners.set(sessionId, owner);
    this.#sessions.set(sessionId, created);
    return created;
  }

  /** Read only the runtime still owned by this agent. */
  getOwned(owner: object, sessionId: string): SessionRuntime | undefined {
    return this.#owners.get(sessionId) === owner ? this.#sessions.get(sessionId) : undefined;
  }

  /** Replace an owned runtime; a stale owner can never overwrite a new one. */
  setOwned(owner: object, sessionId: string, runtime: SessionRuntime): void {
    if (this.#owners.get(sessionId) !== owner) return;
    this.#sessions.set(sessionId, runtime);
  }

  /** Remove only this owner's current entry. */
  disposeOwned(owner: object, sessionId: string): void {
    if (this.#owners.get(sessionId) !== owner) return;
    this.#owners.delete(sessionId);
    this.#sessions.delete(sessionId);
    this.#originIndexes.delete(sessionId);
    this.nudgeLog.clear(sessionId);
  }

  /** session/disposed cannot identify an owner; never erase an owned successor. */
  disposeUnowned(sessionId: string): void {
    if (!this.#owners.has(sessionId)) this.dispose(sessionId);
  }

  /** 只读已有运行态；不存在返回 undefined（不隐式创建，创建须显式走 getOrCreate）。 */
  get(sessionId: string): SessionRuntime | undefined {
    return this.#sessions.get(sessionId);
  }

  /**
   * 以 decide 的 newRuntime 等新值替换持有（调用方在每次决策后回写整对象）。
   * 禁止改为就地修改已持有对象后省略回写：纯决策的组合性依赖
   * 「旧引用不变、新引用替换」。
   */
  set(sessionId: string, runtime: SessionRuntime): void {
    this.#sessions.set(sessionId, runtime);
  }

  /**
   * 取已就绪（或在持有中）的原文索引；无持有返回 undefined（=重建期，
   * 工具层回 INDEX_REBUILDING）。不隐式创建——索引只由 adapter 捕获 +
   * 工具层覆盖校验后经 `setOriginIndex` 整对象写入。
   */
  getOriginIndex(sessionId: string): SessionOriginIndex | undefined {
    return this.#originIndexes.get(sessionId);
  }

  /** 整对象写入原文索引（同活引用纪律：替换持有，不就地改旧对象字段）。 */
  setOriginIndex(sessionId: string, index: SessionOriginIndex): void {
    this.#originIndexes.set(sessionId, index);
  }

  /** 索引是否就绪（持有存在且 ready=true）。 */
  isOriginIndexReady(sessionId: string): boolean {
    return this.#originIndexes.get(sessionId)?.ready === true;
  }

  /** 清理单个会话（session dispose 时调用；其后同 id 视为新会话）。 */
  dispose(sessionId: string): void {
    this.#owners.delete(sessionId);
    this.#sessions.delete(sessionId);
    this.#originIndexes.delete(sessionId);
    this.nudgeLog.clear(sessionId);
  }

  /** 整表清理（插件 dispose 时调用）。 */
  clear(): void {
    this.#owners.clear();
    this.#sessions.clear();
    this.#originIndexes.clear();
    this.nudgeLog.clearAll();
  }
}
