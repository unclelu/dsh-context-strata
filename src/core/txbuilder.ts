/**
 * 纯事务构建器。
 *
 * 职责边界（定案）：由不可变快照与已通过校验门管线（见 gates.ts 文件头九门列举）的区间构建
 * 四连载荷，落盘动作只在编排层调用 adapter。本文件零宿主 import、零熵、
 * 无副作用：compactionId 经注入工厂获得（唯一铸造出口是 adapter
 * `mintStrataCompactionId()`，编排层绑定注入，纯层不铸 id），工厂按
 * **落盘序（surface 位置倒序）**调用，故后区间 id 先铸——回执按 rangeIndex
 * 升序重排不受影响。
 *
 * 定案登记（未逐字写死、本模块定死并由测试锁定）：
 * - `sourceEventSeqs` 用 **shadowed-only** 拼法（= span 全节点 seq）：
 *   纯构建没有宿主 base-seq 面可预测批内未落盘事件的 seq，
 *   原生拼法 `[startSeq, summarySeq, ...shadowed]` 不可构造；shadowed-only
 *   经直接写事务通道实测与多事务下降序批量实测验证，宿主接受，且 tier 派生对不存在 seq 本就忽略。
 * - topic 标题行：`topic` trim 后非空时，摘要文本 = `# {topic.trim()}\n\n{summary}`
 *   （单 text 块）；空白/缺省 topic 不加行；summary 原文不 trim。
 * - 取回定位索引（双文本分流）：纯模型摘要只入
 *   `compaction/summary` 事件；检查点 content = 纯摘要 + 插件索引行后缀
 *   `\n\n[originals: <显示文本> · context_retrieve]`（显示文本按连续段分组）；
 *   两份文本各一份独立拷贝（宿主 `createUserMessage` 深冻结其 content，
 *   同引用会冻住 summary 载荷）。异文整批落盘与原生跨压经
 *   tests/host-contract/retrieval-index-contract.test.ts 证实。
 *   `historyBlockIds` = 快照桥对 span 的并集（history 序、去重精确集合）；
 *   桥无条目 → 空集 → 不附索引行、事务照常落盘（fail-open 于索引）。
 * - 计量：三数只经 `meterTransaction` 单一公式点（与只读压缩视图逐笔同源）；
 *   `shadowedTokenCount` = span 块 tokens 和（gross 口径）；
 *   `summaryTokens` = 核心 `estimateNodeTokens(检查点实际文本)`（含索引行，
 *   ceil(len/4) 占位口径，真宿主计量在 adapter 侧，纯层不可得，实现局限登记；
 *   摘要成色门只判模型入参摘要，与计量刻意不同源）；`net = gross − summaryTokens`
 *   不钳位（摘要长于源时为负，如实呈现膨胀量）。
 * - 前置条件：本函数不重跑门（编排层保证已过门）；区间不可解析/inverted/空 span
 *   抛 `TxBuildError{INVALID_RANGE, retryable:true}`；route 缺失（快照无 route 或
 *   provider/model 空白）抛 `TxBuildError{NO_ROUTE, retryable:false}`（取值链
 *   双缺失整批拒、禁止伪造路由）；两者都在任何工厂调用之前检出。
 */
import { estimateNodeTokens } from './projection.js';
import type {
  CompressRangeInput,
  HistoryBlockId,
  Snapshot,
  StrataTransactionKind,
  SurfaceBlock,
  SurfaceBlockId,
} from './types.js';

/** 逐笔计量三数（落盘回执与只读压缩视图同源共用的唯一公式点）。 */
export interface MeteredTransaction {
  grossTokens: number;
  summaryTokens: number;
  netTokens: number;
}

/**
 * 持久化计量口径的版本。收紧或改变摘要文本取法/估值公式时递增；
 * 索引器发现库内旧版本事实会保留旧贡献直至整会话后台重建。
 */
export const METER_VERSION = 1;

/** 摘要文本的唯一计量入口；落盘回执、只读视图与日志索引共用。 */
export function meterSummaryTokens(summaryText: string): number {
  return estimateNodeTokens(summaryText);
}

/**
 * 计量三数单一公式：`net = gross − summary` 不钳位（摘要长于源时为负）。
 * gross 非有限归零（与块 fold 防御同口径）；summary = `estimateNodeTokens(现行文本)`。
 * 入参 gross 由调用方求得（落盘侧 = span 块 fold 和；视图侧 = 块齐求和或
 * 台账回退值），本函数不关心块集来源，只锁公式——同 gross + 同文本两路必同三数。
 */
export function meterTransaction(grossTokens: number, summaryText: string): MeteredTransaction {
  const gross = Number.isFinite(grossTokens) ? grossTokens : 0;
  const summaryTokens = meterSummaryTokens(summaryText);
  return { grossTokens: gross, summaryTokens, netTokens: gross - summaryTokens };
}

/** 纯文本内容块（四连载荷的文本单元；宿主消息组装在入口层，宿主类型只在入口/适配边界构造）。 */
export interface TextContentBlock {
  type: 'text';
  text: string;
}

/** `compaction/start` 载荷（turn = 当前 open turn，两轮间 null）。 */
export interface CompactionStartPayload {
  compactionId: string;
  turn: number | null;
}

/** `compaction/summary` 载荷（无 rawOutput/llmStreamCall） */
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

/** `compaction/end` 载荷（turn 与 start 同源同值）。 */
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
  /** 被压 span 命中的 history 块精确集合（history 序、去重；回执与索引行同源真值）。 */
  historyBlockIds: HistoryBlockId[];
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
  /**
   * id 工厂：compress 路径无参调用（种类段缺省即既有形状）；lifecycle 路径
   * 按项 action 传 kind（adapter 据此插 `strata:<kind>:` 种类段，供投影
   * `classifyStrataKind` 判别——台账 kind 与退休派生的同源真值）。
   */
  mintCompactionId: (kind?: StrataTransactionKind) => string;
}

/**
 * 纯构建失败（结构化越界）：`code`/`retryable` 由编排层原样映射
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
 * 摘要文本组装（topic 标题行定案，见文件头）：topic trim 非空时以
 * `# {topic}\n\n` 冠于摘要头部；summary 原样保留（不 trim）。
 * 非字符串入参（运行时脏数据）按缺省/空处理——成色归摘要成色门，组装只做安全降级。
 */
export function assembleSummaryText(range: CompressRangeInput): string {
  const summary = typeof range.summary === 'string' ? range.summary : '';
  const topic = typeof range.topic === 'string' ? range.topic.trim() : '';
  return topic.length > 0 ? `# ${topic}\n\n${summary}` : summary;
}

/** `hN` 数值序解析（显示分组用）；非 `h<digits>` 形态返回 NaN。 */
function historyNumber(id: HistoryBlockId): number {
  const m = /^h(\d+)$/.exec(id);
  return m ? Number(m[1]) : Number.NaN;
}

/**
 * 索引行拼装单源：refsText 非空时在文本尾附 `\n\n[originals: … · context_retrieve]`，
 * 空集原样返回（fail-open 于索引口径不变）。compress 与 lifecycle 双路共用此一拼法。
 */
function appendRetrievalIndex(text: string, refsText: string): string {
  return refsText.length > 0 ? `${text}\n\n[originals: ${refsText} · context_retrieve]` : text;
}

/**
 * 取回定位索引行后缀形态（锚尾）：`\n\n[originals: … · context_retrieve]`。
 * `[^\]]*` 不跨 `]`，故文本含两段索引行时正则只命中尾段——剥离恒只剥一段。
 */
const RETRIEVAL_INDEX_SUFFIX = /\n\n\[originals: [^\]]* · context_retrieve\]$/;

/**
 * 剥除尾部恰一段取回索引行（单源：compress 落盘拼装的逆操作，restore
 * 取回原文时据此去行）。无 `\n\n` 前缀命中、索引形态不在尾部、或无后缀时原样返回；
 * 正文以 `[originals: …]` 形态结尾但无 `\n\n` 前缀者不剥（拼装恒带双换行前缀）。
 */
export function stripRetrievalIndexSuffix(text: string): string {
  return text.replace(RETRIEVAL_INDEX_SUFFIX, '');
}

/**
 * 被压 span 命中的 history 块精确集合：对 span 内
 * 每块取快照桥条目并集，按 `historyBlocks` 下标排序去重。桥无条目的块跳过
 * （空桥 → 空集，调用方据此降级不附索引行）；桥中出现但 historyBlocks 里找不到
 * 的 id 置于末尾按数值序（防御口径，生产快照不应出现）。
 */
export function historyIdsForSpan(
  snapshot: Snapshot,
  blocks: readonly SurfaceBlock[],
): HistoryBlockId[] {
  const order = new Map<HistoryBlockId, number>(
    snapshot.historyBlocks.map((b, i) => [b.id, i] as const),
  );
  const seen = new Set<HistoryBlockId>();
  for (const block of blocks) {
    for (const id of snapshot.bridge.get(block.id) ?? []) seen.add(id);
  }
  return [...seen].sort((a, b) => {
    const oa = order.get(a) ?? Number.MAX_SAFE_INTEGER;
    const ob = order.get(b) ?? Number.MAX_SAFE_INTEGER;
    if (oa !== ob) return oa - ob;
    const na = historyNumber(a);
    const nb = historyNumber(b);
    return (Number.isFinite(na) ? na : 0) - (Number.isFinite(nb) ? nb : 0);
  });
}

/**
 * 集合显示文本：排序后按连续段分组——单块写 `hN`、
 * 连续段（≥2）写 `hX..hY`、多段以 `, ` 连接；空集合返回空串。范围记法只允许
 * 表示精确连续集合，绝不吞入间隔块。非 `hN` 形态的 id 原样附在末尾（防御）。
 */
export function formatHistoryRefs(ids: readonly HistoryBlockId[]): string {
  const nums = [...new Set(ids.map(historyNumber).filter((n) => Number.isFinite(n)))]
    .sort((a, b) => a - b);
  const others = ids.filter((id) => !Number.isFinite(historyNumber(id)));
  const parts: string[] = [];
  for (let i = 0; i < nums.length;) {
    let j = i;
    while (j + 1 < nums.length && nums[j + 1] === nums[j] + 1) j += 1;
    parts.push(j > i ? `h${nums[i]}..h${nums[j]}` : `h${nums[i]}`);
    i = j + 1;
  }
  parts.push(...others);
  return parts.join(', ');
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
 * 双缺失 route 拒绝：快照 route 缺失或 provider/model 空白 → NO_ROUTE。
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

/** open turn 解析（compress/lifecycle 双路同源）：非有限数归 null（两轮间）。 */
function snapshotTurn(snapshot: Snapshot): number | null {
  return typeof snapshot.openTurn === 'number' && Number.isFinite(snapshot.openTurn)
    ? snapshot.openTurn
    : null;
}

/** id 铸造与空值拒绝（双路同口径）：非 string/空串 → INVALID_COMPACTION_ID。 */
function mintCompactionIdOrThrow(
  options: TxBuildOptions,
  label: string,
  kind?: StrataTransactionKind,
): string {
  const compactionId = options.mintCompactionId(kind);
  if (typeof compactionId !== 'string' || compactionId.length === 0) {
    throw new TxBuildError(
      'INVALID_COMPACTION_ID',
      `${label}: compaction id factory returned an empty/invalid id`,
      false,
    );
  }
  return compactionId;
}

/**
 * 构建全部区间四连载荷（**落盘序倒序**：后区间先落盘，前区间 replace 不移位
 * 后区间 span）。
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
  const turn = snapshotTurn(snapshot);

  const resolved = ranges.map((range, rangeIndex) => resolveRange(snapshot, range, rangeIndex));
  const descending = [...resolved].sort((a, b) => b.fromIndex - a.fromIndex);

  return descending.map(({ rangeIndex, range, blocks }) => {
    const compactionId = mintCompactionIdOrThrow(options, `range ${rangeIndex}`);

    const shadowedSeqs: number[] = [];
    let grossTokens = 0;
    for (const block of blocks) {
      shadowedSeqs.push(...block.seqs);
      grossTokens += Number.isFinite(block.tokens) ? block.tokens : 0;
    }
    const startSeq = shadowedSeqs[0];
    const endSeq = shadowedSeqs[shadowedSeqs.length - 1];

    const summaryText = assembleSummaryText(range);
    const historyBlockIds = historyIdsForSpan(snapshot, blocks);
    const refsText = formatHistoryRefs(historyBlockIds);
    const checkpointText = appendRetrievalIndex(summaryText, refsText);
    const metered = meterTransaction(grossTokens, checkpointText);

    return {
      rangeIndex,
      compactionId,
      turn,
      fromBlock: range.fromBlock,
      toBlock: range.toBlock,
      shadowedSeqs: [...shadowedSeqs],
      shadowedTokenCount: metered.grossTokens,
      grossTokens: metered.grossTokens,
      summaryTokens: metered.summaryTokens,
      netTokens: metered.netTokens,
      historyBlockIds: [...historyBlockIds],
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
          content: [{ type: 'text' as const, text: checkpointText }],
          sourceEventSeqs: [...shadowedSeqs],
          surfaceOp: { op: 'replace', startSeq, endSeq },
        },
        end: { compactionId, turn },
      },
    };
  });
}

/**
 * 单块生命周期事项：规划层产出、构建层消费的最小形状。
 * `summaryText` 为 summary 事件纯文本，`checkpointText` 为检查点实文（已含
 * 调用方拼好的索引行后缀，构建器不重拼）；`historyBlockIds` 为该块命中的
 * history 精确集合（回执原文定位同源真值）。`action` 仅作编排标注，构建器
 * 三种动作共用同一四连拼法（种类差异只体现在 id 段与文本内容）。
 */
export interface LifecycleTxItem {
  itemIndex: number;
  action: 'retire' | 'rewrite' | 'restore';
  blockId: SurfaceBlockId;
  summaryText: string;
  checkpointText: string;
  historyBlockIds: readonly HistoryBlockId[];
}

/**
 * 构建单块生命周期四连载荷（落盘序倒序：surface 位置靠后者先落盘，与
 * `buildTransactions` 同纪律）。每项 = 目标单块的 shadowed-only 四连：
 * `sourceEventSeqs`/`shadowedSeqs` 同为块 seqs 副本（与索引、回执同源）、
 * `surfaceOp.replace` span 为块首末 seq、计量 gross = 块 tokens、
 * `summaryTokens = estimateNodeTokens(checkpointText)`、net 不钳位。
 *
 * 前置：块引用须在快照中且 seqs 非空（否则 INVALID_RANGE，铸号前检出）；
 * route 双缺失 NO_ROUTE；空 id INVALID_COMPACTION_ID（与 compress 路径同口径）。
 * 返回载荷数组均为拷贝，与快照块 seqs、入参 historyBlockIds 无别名。
 */
export function buildLifecycleTransactions(
  snapshot: Snapshot,
  items: readonly LifecycleTxItem[],
  options: TxBuildOptions,
): TransactionPayload[] {
  const route = requireRoute(snapshot);
  const turn = snapshotTurn(snapshot);

  const resolved = items.map((item) => {
    const index = snapshot.surfaceBlocks.findIndex((b) => b.id === item.blockId);
    if (index < 0) {
      throw new TxBuildError(
        'INVALID_RANGE',
        `item ${item.itemIndex}: block reference not found in snapshot (${String(item.blockId)})`,
        true,
      );
    }
    const block = snapshot.surfaceBlocks[index];
    if (block.seqs.length === 0) {
      throw new TxBuildError(
        'INVALID_RANGE',
        `item ${item.itemIndex}: empty surface block (${String(item.blockId)})`,
        true,
      );
    }
    return { item, index, block };
  });
  const descending = [...resolved].sort((a, b) => b.index - a.index);

  return descending.map(({ item, block }) => {
    const compactionId = mintCompactionIdOrThrow(options, `item ${item.itemIndex}`, item.action);
    const shadowedSeqs = [...block.seqs];
    const grossTokens = Number.isFinite(block.tokens) ? block.tokens : 0;
    const startSeq = shadowedSeqs[0];
    const endSeq = shadowedSeqs[shadowedSeqs.length - 1];
    const summaryTokens = estimateNodeTokens(item.checkpointText);

    return {
      rangeIndex: item.itemIndex,
      compactionId,
      turn,
      fromBlock: item.blockId,
      toBlock: item.blockId,
      shadowedSeqs: [...shadowedSeqs],
      shadowedTokenCount: grossTokens,
      grossTokens,
      summaryTokens,
      netTokens: grossTokens - summaryTokens,
      historyBlockIds: [...item.historyBlockIds],
      provider: route.provider,
      model: route.model,
      events: {
        start: { compactionId, turn },
        summary: {
          compactionId,
          summary: [{ type: 'text' as const, text: item.summaryText }],
          shadowedRange: { start: startSeq, end: endSeq },
          shadowedSeqs: [...shadowedSeqs],
          shadowedTokenCount: grossTokens,
          provider: route.provider,
          model: route.model,
        },
        checkpoint: {
          content: [{ type: 'text' as const, text: item.checkpointText }],
          sourceEventSeqs: [...shadowedSeqs],
          surfaceOp: { op: 'replace', startSeq, endSeq },
        },
        end: { compactionId, turn },
      },
    };
  });
}
