/**
 * 纯事务构建器（设计 §4.2/§5.2/§5.3/§8.1/§9；Task 8）。
 *
 * 职责边界（§4.2 定案）：由不可变快照与已通过校验门（G1–G9）的区间构建
 * 四连载荷，落盘动作只在编排层调用 adapter。本文件零宿主 import、零熵、
 * 无副作用：compactionId 经注入工厂获得（唯一铸造出口是 adapter
 * `mintStrataCompactionId()`，编排层绑定注入，纯层不铸 id），工厂按
 * **落盘序（surface 位置倒序）**调用，故后区间 id 先铸——回执按 rangeIndex
 * 升序重排不受影响。
 *
 * 定案登记（设计未逐字写死、本任务定死并由测试锁定）：
 * - `sourceEventSeqs` 用 **shadowed-only** 拼法（= span 全节点 seq，§5.2/§9.3
 *   字面口径）：纯构建没有宿主 base-seq 面可预测批内未落盘事件的 seq，
 *   原生拼法 `[startSeq, summarySeq, ...shadowed]` 不可构造；shadowed-only
 *   经 S1/S11 探针验证宿主接受，且 tier 派生（§5.4）对不存在 seq 本就忽略。
 * - topic 标题行：`topic` trim 后非空时，摘要文本 = `# {topic.trim()}\n\n{summary}`
 *   （单 text 块）；空白/缺省 topic 不加行；summary 原文不 trim。
 *   同一文本组装两份独立拷贝，分别入 summary 事件与检查点 content
 *   （宿主 `createUserMessage` 深冻结其 content，同引用会冻住 summary 载荷）。
 * - 计量（§5.3）：`shadowedTokenCount` = span 块 tokens 和（gross 口径）；
 *   `summaryTokens` = 核心 `estimateNodeTokens(组装文本)`（ceil(len/4) 占位口径，
 *   真宿主计量在 adapter 侧，纯层不可得，实现局限登记报告）；`net = gross − summaryTokens`
 *   不钳位（摘要长于源时为负，如实呈现膨胀量）。
 * - 前置条件：本函数不重跑门（编排层保证已过门）；区间不可解析/inverted/空 span
 *   抛 `TxBuildError{INVALID_RANGE, retryable:true}`；route 缺失（快照无 route 或
 *   provider/model 空白）抛 `TxBuildError{NO_ROUTE, retryable:false}`（§9 取值链
 *   双缺失整批拒、禁止伪造路由）；两者都在任何工厂调用之前检出。
 */
import { estimateNodeTokens } from './projection.js';
import type {
  CompressRangeInput,
  Snapshot,
  SurfaceBlock,
  SurfaceBlockId,
} from './types.js';

/** 纯文本内容块（四连载荷的文本单元；宿主消息组装在入口层，§4.2 M-8）。 */
export interface TextContentBlock {
  type: 'text';
  text: string;
}

/** `compaction/start` 载荷（turn = 当前 open turn，两轮间 null，§9）。 */
export interface CompactionStartPayload {
  compactionId: string;
  turn: number | null;
}

/** `compaction/summary` 载荷（§9 第 2 项；无 rawOutput/llmStreamCall） */
export interface CompactionSummaryPayload {
  compactionId: string;
  summary: TextContentBlock[];
  shadowedRange: { start: number; end: number };
  shadowedSeqs: number[];
  shadowedTokenCount: number;
  provider: string;
  model: string;
}

/** 检查点 `user/message` 载荷（纯数据；组装 UserMessage 在入口层转换点）。 */
export interface CheckpointPayload {
  content: TextContentBlock[];
  sourceEventSeqs: number[];
  surfaceOp: { op: 'replace'; startSeq: number; endSeq: number };
}

/** `compaction/end` 载荷（turn 与 start 同源同值，§9 第 4 项）。 */
export interface CompactionEndPayload {
  compactionId: string;
  turn: number | null;
}

/** 单区间四连载荷 + 回执计量字段（落盘序倒序数组的元素）。 */
export interface TransactionPayload {
  /** 原始入参下标（回执按此升序重排）。 */
  rangeIndex: number;
  compactionId: string;
  turn: number | null;
  fromBlock: SurfaceBlockId;
  toBlock: SurfaceBlockId;
  shadowedSeqs: number[];
  /** gross 口径：span 块 tokens 和，写入 summary 事件的 `shadowedTokenCount`。 */
  shadowedTokenCount: number;
  grossTokens: number;
  summaryTokens: number;
  netTokens: number;
  provider: string;
  model: string;
  events: {
    start: CompactionStartPayload;
    summary: CompactionSummaryPayload;
    checkpoint: CheckpointPayload;
    end: CompactionEndPayload;
  };
}

/** 构建选项：id 工厂由编排层注入（唯一铸造出口在 adapter，见文件头）。 */
export interface TxBuildOptions {
  mintCompactionId: () => string;
}

/**
 * 纯构建失败（结构化越界，§4.1 规则 3）：`code`/`retryable` 由编排层原样映射
 * 进工具回执，不吞成内部错误。`NO_ROUTE` retryable=false（快照路由面缺失须
 * 先修复会话头/agent 配置）；`INVALID_RANGE` retryable=true（重取快照后重提）。
 */
export class TxBuildError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(code: string, detail: string, retryable: boolean) {
    super(detail);
    this.name = 'TxBuildError';
    this.code = code;
    this.retryable = retryable;
  }
}

/**
 * 摘要文本组装（§8.1 topic 标题行定案，见文件头）：topic trim 非空时以
 * `# {topic}\n\n` 冠于摘要头部；summary 原样保留（不 trim）。
 * 非字符串入参（运行时脏数据）按缺省/空处理——成色归 G6，组装只做安全降级。
 */
export function assembleSummaryText(range: CompressRangeInput): string {
  const summary = typeof range.summary === 'string' ? range.summary : '';
  const topic = typeof range.topic === 'string' ? range.topic.trim() : '';
  return topic.length > 0 ? `# ${topic}\n\n${summary}` : summary;
}

interface ResolvedRange {
  rangeIndex: number;
  range: CompressRangeInput;
  fromIndex: number;
  blocks: SurfaceBlock[];
}

function resolveRange(snapshot: Snapshot, range: CompressRangeInput, rangeIndex: number): ResolvedRange {
  const fromIndex = snapshot.surfaceBlocks.findIndex((b) => b.id === range.fromBlock);
  const toIndex = snapshot.surfaceBlocks.findIndex((b) => b.id === range.toBlock);
  if (fromIndex < 0 || toIndex < 0) {
    throw new TxBuildError(
      'INVALID_RANGE',
      `range ${rangeIndex}: block reference not found in snapshot (${String(range.fromBlock)}..${String(range.toBlock)})`,
      true,
    );
  }
  if (fromIndex > toIndex) {
    throw new TxBuildError(
      'INVALID_RANGE',
      `range ${rangeIndex}: inverted block range (${String(range.fromBlock)}..${String(range.toBlock)})`,
      true,
    );
  }
  const blocks = snapshot.surfaceBlocks.slice(fromIndex, toIndex + 1);
  if (blocks.length === 0 || blocks.every((b) => b.seqs.length === 0)) {
    throw new TxBuildError(
      'INVALID_RANGE',
      `range ${rangeIndex}: empty surface span (${String(range.fromBlock)}..${String(range.toBlock)})`,
      true,
    );
  }
  return { rangeIndex, range, fromIndex, blocks };
}

/**
 * 双缺失 route 拒绝（§9 取值链）：快照 route 缺失或 provider/model 空白 → NO_ROUTE。
 * 编排层正常路径下快照 route 与 adapter `getRoute` 同源（定义即 `getSnapshot().route`）。
 */
function requireRoute(snapshot: Snapshot): { provider: string; model: string } {
  const route = snapshot.route;
  const provider = route?.provider;
  const model = route?.model;
  if (
    typeof provider !== 'string' || provider.trim().length === 0
    || typeof model !== 'string' || model.trim().length === 0
  ) {
    throw new TxBuildError(
      'NO_ROUTE',
      'no working-model route available (request header and agent options both missing provider/model); refusing to persist a transaction without provider/model',
      false,
    );
  }
  return { provider, model };
}

/**
 * 构建全部区间四连载荷（**落盘序倒序**：后区间先落盘，前区间 replace 不移位
 * 后区间 span，§8.1 第 3 项插件纪律）。
 *
 * 前置：ranges 已过 `runGates`（本函数不重跑门）；`snapshot.route` 须在（否则
 * NO_ROUTE）。入参不被改写；返回载荷的数组均为拷贝，与快照块 seqs 无别名。
 */
export function buildTransactions(
  snapshot: Snapshot,
  ranges: readonly CompressRangeInput[],
  options: TxBuildOptions,
): TransactionPayload[] {
  const route = requireRoute(snapshot);
  const turn = typeof snapshot.openTurn === 'number' && Number.isFinite(snapshot.openTurn)
    ? snapshot.openTurn
    : null;

  const resolved = ranges.map((range, rangeIndex) => resolveRange(snapshot, range, rangeIndex));
  const descending = [...resolved].sort((a, b) => b.fromIndex - a.fromIndex);

  return descending.map(({ rangeIndex, range, blocks }) => {
    const compactionId = options.mintCompactionId();
    if (typeof compactionId !== 'string' || compactionId.length === 0) {
      throw new TxBuildError(
        'INVALID_COMPACTION_ID',
        `range ${rangeIndex}: compaction id factory returned an empty/invalid id`,
        false,
      );
    }

    const shadowedSeqs: number[] = [];
    let grossTokens = 0;
    for (const block of blocks) {
      shadowedSeqs.push(...block.seqs);
      grossTokens += Number.isFinite(block.tokens) ? block.tokens : 0;
    }
    const startSeq = shadowedSeqs[0];
    const endSeq = shadowedSeqs[shadowedSeqs.length - 1];

    const summaryText = assembleSummaryText(range);
    const summaryTokens = estimateNodeTokens(summaryText);

    return {
      rangeIndex,
      compactionId,
      turn,
      fromBlock: range.fromBlock,
      toBlock: range.toBlock,
      shadowedSeqs: [...shadowedSeqs],
      shadowedTokenCount: grossTokens,
      grossTokens,
      summaryTokens,
      netTokens: grossTokens - summaryTokens,
      provider: route.provider,
      model: route.model,
      events: {
        start: { compactionId, turn },
        summary: {
          compactionId,
          summary: [{ type: 'text' as const, text: summaryText }],
          shadowedRange: { start: startSeq, end: endSeq },
          shadowedSeqs: [...shadowedSeqs],
          shadowedTokenCount: grossTokens,
          provider: route.provider,
          model: route.model,
        },
        checkpoint: {
          content: [{ type: 'text' as const, text: summaryText }],
          sourceEventSeqs: [...shadowedSeqs],
          surfaceOp: { op: 'replace', startSeq, endSeq },
        },
        end: { compactionId, turn },
      },
    };
  });
}
