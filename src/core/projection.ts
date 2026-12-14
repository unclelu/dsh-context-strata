/**
 * 双块投影 reducer（设计 §5.1、§5.2、§10；Task 4 建、Task 6 扩展）。
 *
 * 纯函数：`CoreEvent[]`（append 序）→ `ProjectionState`（plain JSON，无全文文本）。
 * `applyCoreEvent` 为单事件增量步（投影 unit 的 `apply` 消费它），
 * `reduceEvents` 是其全量循环。双视图同源累加：
 * - history 视图只增：每个 surface 节点事件按 append 序进 history 视图（`historyChunks` 分组存储），永不删除；
 * - surface 视图随 replace 折叠：`replace` 按 span 起始下标 splice（位置连续 span，
 *   §5.2；seq 经历史 replace 后非单调，不可按数值区间反推，S7/S11）。
 *
 * 判别权威（Task 1 LESSONS 第 2 条定案）：分段只看 `nodeKind`，`type` 仅作粗粒度
 * 来源标记。检查点事件 `type='user/message'` + `nodeKind='checkpoint'` 必须走
 * 检查点分流，reducer 不做 type/nodeKind 双路猜测。适配层义务：有分段需求的
 * surface 节点事件必须填 `nodeKind`；无 `nodeKind` 的事件是非节点事件
 * （turn/compaction/request 等），只参与锁与 open-turn fold。
 * Task 6 M5 落地：未知宿主节点 type 由适配层译为 `nodeKind: 'unknown'`
 * （契约测试 tests/host-contract/adapter.test.ts 锁定翻译口径，核心层只认译文）。
 *
 * M1 裁决落地（Task 6，controller 定案）：replace 锚点在当前 surface 上找不到时
 * 直接抛 `ProjectionAnchorError`——不再静默按 seq 集合回退移除+尾插（旧口径会产出
 * 错误块表且无任何信号）。适配层捕获后回结构化 GateResult（PROJECTION_ANCHOR_MISSING）。
 * 合法 log 中 span 由快照块界构造，锚点必在 surface 上（宿主 Session.append 亦对
 * replace span 做存在性校验，S 系列实测）；锚点缺失只可能来自损坏/伪造 log，
 * 显形优于掩盖。唯一结构性例外：span 锚在被豁免的系统头（node0）上——宿主原地
 * 刷新系统头时 replace span=headSeq，头按账本（headSystemSeq）识别处理，不抛错。
 *
 * 计数口径登记（Task 6 M-1/I-2，§6.3/§6.1）：
 * - `modelStepsCompleted`：每条 `assistant/message` 事件计 1（已注册口径）。
 *   依据：一次成功模型调用恰提交一条 assistant/message（tool-call blocks 在其中），
 *   以之作为「模型步完成」边界；§6.3「新增 tool/call 与 assistant 事件」的
 *   可计数化即此——tool/call 是同一模型步的产物，与 assistant/message 分别计数
 *   会重复计数同一步。`assistant/attempt`（失败尝试、无 surface message）不计。
 * - compress 完成：同事务先出现 `compaction/summary`、后 `compaction/end` 且无
 *   `error` → 计一次并记台账（id/origin/shadowedSeqs/shadowedTokenCount）。
 *   error-end 自闭（CONCERNS-1 原生 shrink guard 等）不计数；`session/end-seed`
 *   截断未闭合事务一并作废其 summary 暂存。
 * - origin 判别（可判别依据登记）：本插件事务 compactionId 带 `strata:` 前缀
 *   （adapter `mintStrataCompactionId` 铸造），原生 dsh-compaction-basic 用裸
 *   `randomUUID()`（region.ts:204 实测）。译文层只看前缀，纯 reducer 可判。
 *   信号缺失（无 summary 的 end）按 fail-closed 不计数——原生信号若未来改形，
 *   本插件只认自身 compress 清 streak/pending，退化安全。
 *
 * 块计量（Task 6 M4）：节点 tokens 优先取译文 `CoreEvent.tokens`（适配层按宿主
 * `estimateMessage(deriveEventMessage(node))` 口径定价，与 measure 逐块同口径）；
 * 缺失/非法时回退 `estimateNodeTokens` 的 ceil(len/4) 占位（纯核心路径）。
 *
 * 原文文本只进易失 side-map 索引（`buildSideMap`，供 Task 9 retrieve/search），
 * `ProjectionState` 只存 seq/kind/tokens（§10：无全文、plain JSON 可往返）。
 */
import type {
  BlockKind,
  CompressTransactionRecord,
  CoreEvent,
  CoreNodeKind,
  HistoryBlockId,
  LockState,
  StrataTransactionKind,
} from './types.js';

/** 投影内的单个节点（首个 system 头节点除外，见 §5.1 node0 豁免；其后 system 改标 unknown）。 */
export interface ProjectionNode {
  seq: number;
  kind: CoreNodeKind;
  /** 节点计量：译文 tokens（宿主口径，Task 6 M4）或 `estimateNodeTokens` 占位值。 */
  tokens: number;
  /**
   * standing 分组键（standing 分级设计 §4.3.2）：随节点进出 surface/history，
   * fold 与 re-anchor 后保留；非 standing 节点不带。键缺失 = 表外，
   * 派生点按 `protect-all` 处理（fail-closed）。
   */
  standingKey?: string;
  /** 宿主 `source.kind` 透传（P1 §4.1）：随节点进投影状态，块构建时逐块拷贝。 */
  sourceKind?: string;
}

/** 在途/遗留事务 start 的账本条目（锁 fold 增量状态，plain JSON）。 */
export interface PendingStart {
  compactionId: string;
  seq: number;
  /** start 之后是否出现过 turn/end 事件（区分在途与遗留，见 deriveLock）。 */
  sawTurnEndAfter: boolean;
  /** 是否被其后另一个不同 id 的 start 越过（更早的 start 已不可能在途）。 */
  superseded: boolean;
}

/** 已见 summary、待 end 结算的事务暂存（计数/台账口径见文件头）。 */
export interface PendingSummary {
  shadowedSeqs: number[];
  shadowedTokenCount?: number;
}

/** 结构投影持久态（plain JSON，§10）。由 `reduceEvents` 全量折叠或 unit 增量推进产出。 */
export interface ProjectionState {
  /** 已折叠的 replace 次数（Snapshot.generation 的来源）。 */
  generation: number;
  /** 原生 boundary 扫描口径的 open turn（§9 第 1 项）；两轮间为 null。 */
  openTurn: number | null;
  /** 事务锁 fold 结果（§8.5 G4；口径见 deriveLock）。 */
  lock: LockState;
  /** 当前 surface 节点（分块表，chunk 拼接序 = surface 序；首个 system 除外，其后 system 以 unknown 计）。 */
  surfaceChunks: ProjectionNode[][];
  /** append-origin 节点（分块表，append 序只增不改，首个 system 除外）。 */
  historyChunks: ProjectionNode[][];
  /** 已被 shadow 的 surface 节点 seq（首次出现序，去重）。 */
  shadowedSeqs: number[];
  /** 检查点节点 seq → 其 `sourceEventSeqs` 副本（tier 派生依据，§5.4）。 */
  checkpointSources: Record<string, number[]>;
  /** 是否已见过任一节点事件（node0 system 豁免名额的增量账本）。 */
  seenNodeEvent: boolean;
  /**
   * 被豁免的系统头节点 seq（node0 账本）：首个 system 节点不进双视图，但宿主会
   * 以 replace span=头seq 原地刷新系统头（link 安装实测），须凭此账本识别头锚
   * replace 而非误判锚点缺失；头被检查点等非 system 节点吞并时清除为 null。
   */
  headSystemSeq: number | null;
  /** 未闭合 start 账本（锁 fold 增量状态）。 */
  pendingStarts: PendingStart[];
  /** 已见 summary 待结算事务（完成计数门）。 */
  pendingSummaries: Record<string, PendingSummary>;
  /** 已完成模型步数累计（口径见文件头）。 */
  modelStepsCompleted: number;
  /** 本插件 compress 成功落盘累计。 */
  compressCompleted: number;
  /** 原生 compress 成功落盘累计。 */
  nativeCompressCompleted: number;
  /** 成功事务台账（append 序，有界保留最近 MAX_RETAINED_TRANSACTIONS 条）。 */
  compressTransactions: CompressTransactionRecord[];
  /**
   * 当前 surface 上、由 retire 事务落盘的检查点节点 seq 集合（append 序去重，P2 §6.1）：
   * retire 检查点入集，被任何后续 replace 移除（splice 或头部吞并）即出集；
   * 原生当前表面不可能产生该记号。全量重折可派生（v7 起持久，重启不丢）。
   */
  retiredCheckpointSeqs: number[];
  /**
   * 工具调用次数按工具名累计（口径见 `countToolCall`）：`context_retrieve` 为 0
   * 这件事由此可观测——它是「取回面从未行使」的唯一生产信号，不进会话日志
   * 就只能靠翻盘才知道。fold 派生，冷重放/重启后同值。
   */
  toolCalls: Record<string, number>;
}

/** 成功事务台账保留上限（status 只读最近数，§8.2；防状态无限增长）。 */
export const MAX_RETAINED_TRANSACTIONS = 50;

/** 节点分块表 chunk 上限（clone 分块结构根治设计 D1：写死 256，无配置项）。 */
export const CHUNK_MAX = 256;

/** 本插件压缩事务 id 前缀（origin 判别依据，见文件头登记）。 */
export const STRATA_COMPACTION_ID_PREFIX = 'strata:';

/** compactionId → 事务归属：strata 前缀 = 本插件，其余 = 原生（fail-closed）。 */
export function classifyCompactionOrigin(compactionId: string): 'plugin' | 'native' {
  return compactionId.startsWith(STRATA_COMPACTION_ID_PREFIX) ? 'plugin' : 'native';
}

/**
 * compactionId → 本插件事务种类（P2 §5.3）：`strata:<kind>:` 段判别；
 * 旧 id 无种类段、未识别段、原生 id 一律落 `compress`（fail-closed 到既有消费路径）。
 */
export function classifyStrataKind(compactionId: string): StrataTransactionKind {
  if (!compactionId.startsWith(STRATA_COMPACTION_ID_PREFIX)) return 'compress';
  const rest = compactionId.slice(STRATA_COMPACTION_ID_PREFIX.length);
  const segment = rest.slice(0, rest.indexOf(':'));
  return segment === 'retire' || segment === 'rewrite' || segment === 'restore' ? segment : 'compress';
}

/**
 * replace 锚点缺失的显性错误（M1 裁决）：span 起止 seq 不在当前 surface 节点表中。
 * 适配层捕获后翻译为结构化 GateResult，核心层不产出错误块表。
 */
export class ProjectionAnchorError extends Error {
  readonly eventSeq: number;
  readonly startSeq: number;
  readonly endSeq: number;

  constructor(eventSeq: number, startSeq: number, endSeq: number) {
    super(`projection anchor missing for event seq ${eventSeq}: replace span ${startSeq}..${endSeq} not on surface`);
    this.name = 'ProjectionAnchorError';
    this.eventSeq = eventSeq;
    this.startSeq = startSeq;
    this.endSeq = endSeq;
  }
}

/** 空投影状态（unit init 口径）。 */
export function emptyProjectionState(): ProjectionState {
  return {
    generation: 0,
    openTurn: null,
    lock: {},
    surfaceChunks: [],
    historyChunks: [],
    shadowedSeqs: [],
    checkpointSources: {},
    seenNodeEvent: false,
    headSystemSeq: null,
    pendingStarts: [],
    pendingSummaries: {},
    modelStepsCompleted: 0,
    compressCompleted: 0,
    nativeCompressCompleted: 0,
    compressTransactions: [],
    toolCalls: {},
    retiredCheckpointSeqs: [],
  };
}

/** 不计入累计账本的键名（原型链保留字；工具名不会是它们，跳过即 fail-closed）。 */
const RESERVED_TOOL_COUNT_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * 工具调用记账（纯函数，返回新记录；空名/保留字原样返回）。
 * 单位是**调用**：被门禁拒绝的 compress 调用也计，与落盘事务数分列，差额即拒绝面。
 */
function countToolCall(counts: Record<string, number>, name: string): Record<string, number> {
  if (name.length === 0 || RESERVED_TOOL_COUNT_KEYS.has(name)) return counts;
  const prev = Object.prototype.hasOwnProperty.call(counts, name) ? counts[name] : 0;
  return { ...counts, [name]: prev + 1 };
}

/**
 * 核心层节点计量启发式：`ceil(text.length / 4)`，空文本 0。
 * 仅纯核心路径（无适配层译文 tokens 时）的回退口径；真实宿主链路里节点 tokens
 * 由适配层按宿主 estimateMessage 定价（M4），块仅作调度参考的占位口径已退役。
 */
export function estimateNodeTokens(text: string): number {
  if (text.length === 0) return 0;
  return Math.ceil(text.length / 4);
}

/**
 * open-turn 折叠（S2 原生口径，与 rc.5 `inspectCompactionEntryState` 对拍）：
 * 正向扫描仅认 `turn/start`（置 open）与 `turn/end`（置闭）两类边界事件；
 * `tool/call` 不参与（原生无此分支），`session/end-seed` 不截断（原生扫描不停）。
 * 与原生逆向扫描等价：最后一条边界事件决定结果。
 */
export function foldOpenTurn(events: readonly CoreEvent[]): number | null {
  let open: number | null = null;
  for (const e of events) {
    if (e.type === 'turn/start') {
      if (typeof e.turn === 'number') open = e.turn;
    } else if (e.type === 'turn/end') {
      open = null;
    }
  }
  return open;
}

/**
 * 锁账本单步推进（就地修改传入数组，调用方负责持有副本）：
 * - `session/end-seed` 清账（锁底，S4c）；
 * - `turn/end` 标记在途条目已越轮；
 * - `compaction/start` 入账并越过此前不同 id 条目；
 * - 同 id `compaction/end`（含 error-end）使条目出队。
 */
function stepPendingStarts(pending: PendingStart[], e: CoreEvent): void {
  if (e.type === 'session/end-seed') {
    pending.length = 0;
  } else if (e.type === 'turn/end') {
    for (const p of pending) p.sawTurnEndAfter = true;
  } else if (e.type === 'compaction/start') {
    if (e.compactionId === undefined) return;
    for (const p of pending) {
      if (p.compactionId !== e.compactionId) p.superseded = true;
    }
    pending.push({
      compactionId: e.compactionId,
      seq: e.seq,
      sawTurnEndAfter: false,
      superseded: false,
    });
  } else if (e.type === 'compaction/end') {
    if (e.compactionId === undefined) return;
    for (let i = pending.length - 1; i >= 0; i--) {
      if (pending[i].compactionId === e.compactionId) pending.splice(i, 1);
    }
  }
}

/**
 * 事务锁派生（S4 实测口径纯重写，核心层自有实现，不 import 探针代码）：
 * 余下 pending：最后一个未被 turn/end 越过、也未被后继 start 越过的为
 * `active`（在途事务）；其余（turn 已闭或已被越过）为崩溃遗留，
 * 最早的一个记为 `orphanStart`（G4 ORPHAN_START 检出用）。
 * 纯 log fold 无法区分「尾巴上的未闭合 start 是在途还是伪造」（S4b/S4c log
 * 形态相同），故尾巴 start 归 active；它随 turn 关闭后自然转 orphan。
 * 与原生 latest-only 折叠的差异（有意 fail-closed 扩展，I4）：原生只看最新
 * start 是否未闭合，`start c1 → start c2 → end c2` 在原生口径下 fold 为
 * free（c1 被忽略）；本实现保留 c1 为 orphanStart——更早的未闭合 start
 * 在真实 log 中意味着事务被放弃或双写交错，静默放行会掩盖 REFUSE 窗口。
 * 消费优先级（供 adapter 锁门与 scheduler 前置直接消费）：`active` 优先回
 * LOCKED（busy）拒绝；`orphanStart` 附 status 显示并以 ORPHAN_START 回执；
 * 两者同存时以 active 为拒绝主码、orphan 为附带信息。
 */
export function deriveLock(pending: readonly PendingStart[]): LockState {
  if (pending.length === 0) return {};
  const last = pending[pending.length - 1];
  const lock: LockState = {};
  let orphan: PendingStart | undefined = pending.find((p) => p.sawTurnEndAfter || p.superseded);
  if (!last.sawTurnEndAfter && !last.superseded) {
    lock.active = { compactionId: last.compactionId, seq: last.seq };
  } else if (orphan === undefined) {
    orphan = last;
  }
  if (lock.active !== undefined) {
    const extra = pending.find(
      (p) => p !== last && (p.sawTurnEndAfter || p.superseded),
    );
    if (extra !== undefined) orphan = extra;
  }
  if (orphan !== undefined) {
    lock.orphanStart = { compactionId: orphan.compactionId, seq: orphan.seq };
  }
  return lock;
}

/** 事务锁 fold（全量扫描版，与 deriveLock + stepPendingStarts 同源）。 */
export function foldLock(events: readonly CoreEvent[]): LockState {
  const pending: PendingStart[] = [];
  for (const e of events) stepPendingStarts(pending, e);
  return deriveLock(pending);
}

/**
 * 分块表尾追加（COW）：末 chunk 未满则复制末 chunk 后 push（目录 slice 替换同槽位），
 * 满则新 chunk 作末位（旧末 chunk 封口、共享引用）。节点对象永不原地改。
 */
function appendToChunks(chunks: ProjectionNode[][], node: ProjectionNode): ProjectionNode[][] {
  const lastIdx = chunks.length - 1;
  if (lastIdx >= 0 && chunks[lastIdx].length < CHUNK_MAX) {
    const next = chunks.slice();
    next[lastIdx] = [...chunks[lastIdx], node];
    return next;
  }
  return [...chunks, [node]];
}

/** 事件是否可能改变投影状态（unit apply 未关心事件返回同引用的判别点）。 */
function isConcerned(e: CoreEvent): boolean {
  return (
    e.nodeKind !== undefined ||
    e.toolName !== undefined ||
    e.type === 'assistant/message' ||
    e.type === 'compaction/start' ||
    e.type === 'compaction/summary' ||
    e.type === 'compaction/end' ||
    e.type === 'turn/start' ||
    e.type === 'turn/end' ||
    e.type === 'session/end-seed' ||
    (e.shadowedSeqs !== undefined && e.shadowedSeqs.length > 0)
  );
}

/**
 * 单事件增量折叠（投影 unit `apply` 的实现体；未关心事件返回同一引用，
 * 关心事件返回新状态对象，不修改入参）。replace 锚点缺失抛
 * `ProjectionAnchorError`（M1），此时入参状态不被修改。
 */
export function applyCoreEvent(state: ProjectionState, e: CoreEvent): ProjectionState {
  if (!isConcerned(e)) return state;
  // COW 草稿（设计 §6.7）：浅拷状态对象，各容器字段写入前复制、未触字段同引用共享。
  const draft: ProjectionState = { ...state };
  // 懒 shadowedSeqs 收集（设计 §6.4）：判重 Set 首次新增时自旧数组建、复用至收尾；
  // 收尾缓冲非空才一次 COW 拼接，全重复（或无新增）保留旧数组同引用、不建 Set。
  let shadowedBuffer: number[] | null = null;
  let shadowedSet: Set<number> | null = null;
  const markShadowed = (seqs: readonly number[]): void => {
    for (const s of seqs) {
      if (shadowedSet === null) shadowedSet = new Set(draft.shadowedSeqs);
      if (!shadowedSet.has(s)) {
        shadowedSet.add(s);
        (shadowedBuffer ??= []).push(s);
      }
    }
  };
  const flushShadowed = (): void => {
    if (shadowedBuffer !== null && shadowedBuffer.length > 0) {
      draft.shadowedSeqs = [...draft.shadowedSeqs, ...shadowedBuffer];
    }
  };

  if (e.shadowedSeqs !== undefined && e.shadowedSeqs.length > 0) {
    markShadowed(e.shadowedSeqs);
  }

  // 计数：模型步完成（口径见文件头）
  if (e.type === 'assistant/message') {
    draft.modelStepsCompleted += 1;
  }

  // 计数：工具调用（两形态同口径；见 countToolCall 注释）
  if (e.toolName !== undefined) {
    draft.toolCalls = countToolCall(draft.toolCalls, e.toolName);
  }

  // 事务结算：summary 暂存，error-free end 且有暂存才计数+记台账
  if (e.type === 'compaction/summary' && e.compactionId !== undefined) {
    // 记录 COW（设计 §6.3）：写入前复制 map（值记录建后不可变）。
    draft.pendingSummaries = {
      ...draft.pendingSummaries,
      [e.compactionId]: {
        shadowedSeqs: e.shadowedSeqs !== undefined ? [...e.shadowedSeqs] : [],
        ...(typeof e.shadowedTokenCount === 'number' && Number.isFinite(e.shadowedTokenCount)
          ? { shadowedTokenCount: e.shadowedTokenCount }
          : {}),
      },
    };
  } else if (e.type === 'compaction/end' && e.compactionId !== undefined) {
    const pending = draft.pendingSummaries[e.compactionId];
    if (pending !== undefined) {
      // 记录 COW：删键须在副本上（无暂存时原 map 同引用不动）。
      const nextSummaries = { ...draft.pendingSummaries };
      delete nextSummaries[e.compactionId];
      draft.pendingSummaries = nextSummaries;
    }
    if (e.error !== true && pending !== undefined) {
      const origin = classifyCompactionOrigin(e.compactionId);
      if (origin === 'plugin') draft.compressCompleted += 1;
      else draft.nativeCompressCompleted += 1;
      const txList = [
        ...draft.compressTransactions,
        {
          compactionId: e.compactionId,
          origin,
          // P2 §9.2：种类入台账（原生 id 由 classifyStrataKind 落 compress，靠 origin 区分）
          kind: classifyStrataKind(e.compactionId),
          shadowedSeqs: [...pending.shadowedSeqs],
          ...(pending.shadowedTokenCount !== undefined
            ? { shadowedTokenCount: pending.shadowedTokenCount }
            : {}),
          endSeq: e.seq,
        },
      ];
      draft.compressTransactions =
        txList.length > MAX_RETAINED_TRANSACTIONS
          ? txList.slice(txList.length - MAX_RETAINED_TRANSACTIONS)
          : txList;
    }
  } else if (e.type === 'session/end-seed') {
    // 锁底截断：未结算 summary 一并作废（fork/seed 继承的旧事务不计完成）
    draft.pendingSummaries = {};
  }

  // 锁与 open-turn 增量维护（与全量 fold 同源）
  // pendingStarts 例外口径（设计 §6.6）：元素建后被原地改（stepPendingStarts 翻标记），
  // 故每关心事件先整数组浅拷副本再就地改副本——全状态唯一建后原地改者。
  draft.pendingStarts = draft.pendingStarts.map((p) => ({ ...p }));
  stepPendingStarts(draft.pendingStarts, e);
  draft.lock = deriveLock(draft.pendingStarts);
  if (e.type === 'turn/start' && typeof e.turn === 'number') {
    draft.openTurn = e.turn;
  } else if (e.type === 'turn/end') {
    draft.openTurn = null;
  }

  const kind = e.nodeKind;
  if (kind === undefined) {
    flushShadowed();
    return draft;
  }
  const isFirstNodeEvent = !draft.seenNodeEvent;
  draft.seenNodeEvent = true;
  const op = e.surfaceOp;
  // 系统头豁免（§5.1 node0）：首个 system 节点不进双视图，但记账其 seq——宿主会
  // 原地刷新系统头（后续 system/message 以 replace span=headSeq 重发射，link 安装
  // 实测 seq128 replace 7..7），锚点对豁免头在 surface 中结构性不存在，须按头刷新
  // 处理而非抛锚点错误：新头仍豁免，账本 seq 随之更新。
  if (kind === 'system' && isFirstNodeEvent) {
    draft.headSystemSeq = e.seq;
    flushShadowed();
    return draft;
  }
  if (
    kind === 'system' &&
    op?.op === 'replace' &&
    draft.headSystemSeq !== null &&
    op.startSeq === draft.headSystemSeq &&
    op.endSeq === draft.headSystemSeq
  ) {
    draft.headSystemSeq = e.seq;
    flushShadowed();
    return draft;
  }
  const nodeKind: CoreNodeKind = kind === 'system' ? 'unknown' : kind;

  const tokens =
    typeof e.tokens === 'number' && Number.isFinite(e.tokens) && e.tokens >= 0
      ? e.tokens
      : estimateNodeTokens(e.text);
  const node: ProjectionNode = {
    seq: e.seq,
    kind: nodeKind,
    tokens,
    // 分组键随节点持久（§4.3.2）：只在 standing 节点上存在，其余省略以保状态形状最小
    ...(nodeKind === 'standing' && e.standingKey !== undefined ? { standingKey: e.standingKey } : {}),
    ...(e.sourceKind !== undefined ? { sourceKind: e.sourceKind } : {}),
  };
  // 分块表尾追加（COW，设计 §6.2）；history 只增不改。
  draft.historyChunks = appendToChunks(draft.historyChunks, node);
  if (kind === 'checkpoint') {
    // 记录 COW（设计 §6.3）：写入前复制 map；值数组建后不可变。
    draft.checkpointSources = {
      ...draft.checkpointSources,
      [String(e.seq)]: e.sourceEventSeqs ? [...e.sourceEventSeqs] : [],
    };
    // P2 §6.1：retire 检查点入退休集合（去重保 append 序；后续 replace 移除时出集）
    if (
      e.compactionId !== undefined &&
      classifyStrataKind(e.compactionId) === 'retire' &&
      !draft.retiredCheckpointSeqs.includes(e.seq)
    ) {
      draft.retiredCheckpointSeqs = [...draft.retiredCheckpointSeqs, e.seq];
    }
  }

  if (op?.op === 'replace') {
    // span 以被豁免的系统头为锚（来者非 system 头刷新，如检查点吞掉头部）：豁免头
    // 不在 surface 中，其位置等价于 surface 头部下标 0；吞并后头账本清除并把头
    // seq 记入 shadowed。span 恰为头本身时新节点直接插到头部。
    const headSeq = draft.headSystemSeq;
    const startsAtHead = headSeq !== null && op.startSeq === headSeq;
    // 被移除 seq 同步出退休集合（P2 §6.1：splice 与头部吞并同一口径）
    const trimRetired = (seqs: readonly number[]): void => {
      if (seqs.length === 0 || draft.retiredCheckpointSeqs.length === 0) return;
      const gone = new Set(seqs);
      draft.retiredCheckpointSeqs = draft.retiredCheckpointSeqs.filter((s) => !gone.has(s));
    };
    const chunks = draft.surfaceChunks;
    if (startsAtHead && op.endSeq === headSeq) {
      // 纯插入路径（头刷新，设计 §6.5 i）：新节点插到 surface 头部；满首 chunk 头插入
      // 后 257 个节点切分为两个 chunk（首 256 + 余段），不合并。
      if (chunks.length === 0) {
        draft.surfaceChunks = [[node]];
      } else {
        const c0 = [...chunks[0]];
        c0.splice(0, 0, node);
        draft.surfaceChunks =
          c0.length > CHUNK_MAX ? [c0.slice(0, CHUNK_MAX), c0.slice(CHUNK_MAX), ...chunks.slice(1)] : [c0, ...chunks.slice(1)];
      }
      markShadowed([headSeq!]);
      trimRetired([headSeq!]);
      draft.headSystemSeq = null;
      draft.generation += 1;
    } else {
      // span 路径（设计 §6.5 ii/iii）：按 (chunk, offset) 定位双端点；chunk 内 findIndex 线性扫。
      const locateOnSurface = (seq: number): { chunk: number; offset: number } | null => {
        for (let ci = 0; ci < chunks.length; ci++) {
          const off = chunks[ci].findIndex((n) => n.seq === seq);
          if (off !== -1) return { chunk: ci, offset: off };
        }
        return null;
      };
      const s = startsAtHead ? { chunk: 0, offset: 0 } : locateOnSurface(op.startSeq);
      const ePos = locateOnSurface(op.endSeq);
      if (s === null || ePos === null || ePos.chunk < s.chunk || (ePos.chunk === s.chunk && ePos.offset < s.offset)) {
        // M1 裁决：锚点缺失显性抛错，不回退、不产错误块表（倒序 span 亦抛锚）。
        throw new ProjectionAnchorError(e.seq, op.startSeq, op.endSeq);
      }
      const { chunk: cs, offset: os } = s;
      const { chunk: ce, offset: oe } = ePos;
      const sc = [...chunks[cs]];
      let removedSeqs: number[];
      let tailChunk: ProjectionNode[] | null = null;
      if (ce === cs) {
        removedSeqs = sc.splice(os, oe - os + 1, node).map((n) => n.seq);
      } else {
        removedSeqs = sc.splice(os, sc.length - os, node).map((n) => n.seq);
        for (let ci = cs + 1; ci < ce; ci++) {
          for (const n of chunks[ci]) removedSeqs.push(n.seq);
        }
        const ec = [...chunks[ce]];
        removedSeqs.push(...ec.splice(0, oe + 1).map((n) => n.seq));
        if (ec.length > 0) tailChunk = ec;
      }
      const prefix = chunks.slice(0, cs);
      const suffix = chunks.slice(ce + 1);
      draft.surfaceChunks = tailChunk !== null ? [...prefix, sc, tailChunk, ...suffix] : [...prefix, sc, ...suffix];
      markShadowed(removedSeqs);
      trimRetired(removedSeqs);
      if (startsAtHead) {
        markShadowed([op.startSeq]);
        trimRetired([op.startSeq]);
        draft.headSystemSeq = null;
      }
      draft.generation += 1;
    }
  } else {
    draft.surfaceChunks = appendToChunks(draft.surfaceChunks, node);
  }
  flushShadowed();
  return draft;
}

/**
 * 事件流 → 双视图结构状态（纯函数，applyCoreEvent 的全量循环）。
 * replace 语义：按 `surfaceOp.startSeq..endSeq` 在当前 surface 节点表中的
 * 起止下标（含）splice 移除 span 并在 span 起始下标插入新节点（宿主 splice
 * 落点，S7）；锚点缺失抛 `ProjectionAnchorError`（M1 裁决，见文件头）。
 * 移除的 seq 与事件 `shadowedSeqs` 并入 `shadowedSeqs`（history 块 shadowed 标记依据）。
 */
export function reduceEvents(events: readonly CoreEvent[]): ProjectionState {
  let state = emptyProjectionState();
  for (const e of events) state = applyCoreEvent(state, e);
  return state;
}

/**
 * 分段规则单源（§5.1；Task 9 由 snapshot.ts 下沉至本文件）：节点序列 →
 * 块序列。snapshot 双视图构建与 `buildSideMap` 共用此一实现，hN 编号
 * 与快照 historyBlocks 恒同号（杜绝双实现分叉）。
 * - checkpoint / standing / user / developer / unknown 节点永远自成一块；
 * - assistant 节点起始一块，其后配对的 tool-result 归入该块；
 * - 无配对 assistant 前置的 tool-result 自成 `unknown` 块（后续 tool-result
 *   因 last 非 assistant 也各自成块；无主信号保留供 G9/R7 在快照层检出，I1）；
 * - 无法归类的节点由投影层标 kind=unknown 并自成一块（G9 fail-closed 判别点）。
 */
export interface SegmentedBlock {
  kind: BlockKind;
  nodes: ProjectionNode[];
}

/** 节点 → 块 kind（tool-result 无独立块 kind，见 segmentNodes）。 */
function blockKindOf(kind: ProjectionNode['kind']): BlockKind {
  switch (kind) {
    case 'user':
    case 'developer':
    case 'assistant':
    case 'checkpoint':
    case 'standing':
    case 'unknown':
      return kind;
    case 'tool-result':
      // 无配对 assistant 的 tool-result（segmentNodes 的 else 分支处理）：
      // 不冒充 assistant 块——抹掉无主信号会让 G7/G9 在快照层不可检出（I1）
      return 'unknown';
    case 'system':
      // 不可达：node0 已在投影层豁免，其后 system 已在投影层改标 unknown；
      // 此分支仅防御手工构造的 ProjectionState
      return 'unknown';
  }
}

/** 分块表统一展平入口（clone 分块根治设计 D3）：逐 chunk 按序产出节点，两视图共用单源。 */
export function* iterChunks(chunks: readonly ProjectionNode[][]): Iterable<ProjectionNode> {
  for (const chunk of chunks) yield* chunk;
}

/** §5.1 分段规则（确定性、写死，两视图同一实现）。 */
export function segmentNodes(nodes: Iterable<ProjectionNode>): SegmentedBlock[] {
  const blocks: SegmentedBlock[] = [];
  for (const node of nodes) {
    if (node.kind === 'tool-result') {
      const last = blocks[blocks.length - 1];
      if (last !== undefined && last.kind === 'assistant') {
        last.nodes.push(node);
      } else {
        blocks.push({ kind: 'unknown', nodes: [node] });
      }
      continue;
    }
    blocks.push({ kind: blockKindOf(node.kind), nodes: [node] });
  }
  return blocks;
}

/**
 * 易失文本索引（side-map，seq 口径）：seq → 节点原文，供 adapter 在投影
 * unit `apply` 折叠期按此口径捕获、工具层按 history 块 seq 取回（含被
 * shadow 的节点）。只收 nodeKind 事件（含 system 与检查点）；不入
 * `ProjectionState`，重启后随 log 重放重建（§10）。Task 9 自
 * `buildSideMap` 改名（原名让位 history 块口径构建器，见下）。
 */
export function buildSeqTextMap(events: readonly CoreEvent[]): Record<number, string> {
  const map: Record<number, string> = {};
  for (const e of events) {
    if (e.nodeKind !== undefined) map[e.seq] = e.text;
  }
  return map;
}

/**
 * 易失文本索引（side-map，history 块口径，Task 9）：events → `hN` → 该块
 * 逐字原文。分段走 `segmentNodes` 单源（与快照 historyBlocks 同号），块内
 * 多节点原文按 append 序直连拼接（不插入任何自造分隔符，保证逐字一致）。
 * 纯函数零宿主 import；锚点损坏时随 `reduceEvents` 抛 `ProjectionAnchorError`
 * （调用方按结构化失败处置）。
 */
export function buildSideMap(
  events: readonly CoreEvent[],
): Map<HistoryBlockId, string> {
  const state = reduceEvents(events);
  const seqTexts = buildSeqTextMap(events);
  const map = new Map<HistoryBlockId, string>();
  segmentNodes(iterChunks(state.historyChunks)).forEach((seg, i) => {
    map.set(`h${i}` as HistoryBlockId, seg.nodes.map((n) => seqTexts[n.seq] ?? '').join(''));
  });
  return map;
}
