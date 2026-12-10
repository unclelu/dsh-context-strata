/**
 * 项目自有核心类型（设计 §4.2、§5）。
 * 纯核心层：零宿主 import，只认本文件与 `src/config.ts` 导出的类型。
 */

export type { PluginConfig } from '../config.js';

/** 块的节点类别。无法归类的新节点类型标记为 `unknown`（G9 fail-closed，设计 §5.1）。 */
export type BlockKind = 'user' | 'developer' | 'assistant' | 'checkpoint' | 'unknown';

/** Surface 块号（管 compress，单次快照内有效）。 */
export type SurfaceBlockId = `b${number}`;

/** History 块号（管 retrieve/search，append-origin 序，只增不改，终身稳定）。 */
export type HistoryBlockId = `h${number}`;

/** 当前 surface 上的一个连续块（设计 §5.1）。tier 由投影按 §5.4 派生，无持久字段。 */
export interface SurfaceBlock {
  id: SurfaceBlockId;
  kind: BlockKind;
  seqs: number[];
  tokens: number;
  tier: number;
}

/** append-origin 事件流上的一个块；被 shadow 的块不消失（设计 §5.1）。 */
export interface HistoryBlock {
  id: HistoryBlockId;
  kind: BlockKind;
  seqs: number[];
  tokens: number;
  tier: number;
  shadowed: boolean;
}

/** 事务锁状态（设计 §8.5 G4）：在途事务或崩溃遗留的 unmatched start。 */
export interface LockState {
  active?: { compactionId: string; seq: number };
  orphanStart?: { compactionId: string; seq: number };
}

/** 模型路由（设计 §9：`provider` / `model` 为必填取值链产物）。 */
export interface SnapshotRoute {
  provider: string;
  model: string;
}

/**
 * 一次判定使用的不可变快照（设计 §4.1 硬规则 1：一份快照走到底）。
 * `bridge`：当前存活的 surface 块 ↔ 其组成的 history 块集合。
 */
export interface Snapshot {
  generation: number;
  surfaceBlocks: SurfaceBlock[];
  historyBlocks: HistoryBlock[];
  bridge: ReadonlyMap<SurfaceBlockId, HistoryBlockId[]>;
  meter: { totalTokens: number; contextWindow?: number };
  lock: LockState;
  /** 当前 open turn 的投影 fold 派生值（原生 boundary 扫描口径，设计 §4.2/§9）；两轮间为 null。 */
  openTurn: number | null;
  route?: SnapshotRoute;
}

/**
 * CoreEvent 的节点类别：块类别之外，reducer 还需要区分受保护头节点
 * （`system`，node0，不计入块号）与 tool-result（归入其配对 assistant 块）。
 */
export type CoreNodeKind = 'system' | BlockKind | 'tool-result';

/** 位置连续 span 替换（设计 §5.2）。 */
export interface SurfaceReplaceOp {
  op: 'replace';
  startSeq: number;
  endSeq: number;
}

/** surface 操作（项目自有译文；形状以设计 §1.3 / §5.2 静态事实为准）。 */
export type SurfaceOp = SurfaceReplaceOp;

/**
 * 宿主事件的项目自有译文（适配层在 `src/host/` 唯一翻译，核心层只认本类型）。
 * 字段集：seq/type/nodeKind/text 为事件本体；sourceEventSeqs 为全覆盖来源集合
 * （§5.2）；surfaceOp 为替换 span；compactionId/turn 供事务 fold 与锁派生
 * （turn 为 null 表示两轮间独立事务，§9）；shadowedSeqs 为被 shadow 的 seq 集合。
 */
export interface CoreEvent {
  /** 事件在 log 中的序号。 */
  seq: number;
  /** 事件类型（如 `user/message`、`compaction/start`），由适配层译文约定。 */
  type: string;
  /** 节点类别（有 surface 节点分段需求的事件才填）。 */
  nodeKind?: CoreNodeKind;
  /** 节点文本（非文本事件可为空串）。 */
  text: string;
  /** 来源事件 seq 全覆盖集合（§5.2）。 */
  sourceEventSeqs?: number[];
  /** surface 操作（replace span 等）。 */
  surfaceOp?: SurfaceOp;
  /** 所属压缩事务标识。 */
  compactionId?: string;
  /** 所属 turn；null = 两轮间独立事务（§9）。 */
  turn?: number | null;
  /** 被 shadow 的 surface 节点 seq 集合（§5.2）。 */
  shadowedSeqs?: number[];
}

/** 结构化失败回执（设计 §4.1 硬规则 3）：错误只以此越界，不抛裸异常。 */
export interface GateResult {
  ok: boolean;
  code: string;
  detail: string;
  retryable: boolean;
}
