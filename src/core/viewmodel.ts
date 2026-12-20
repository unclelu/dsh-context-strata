/**
 * 只读压缩视图模型（core 纯派生层）。
 *
 * 输入 = 快照 + 检查点文本覆盖 + 候选块集 + 检查点来源映射；输出 = 可直接冻结
 * 推送的 CompressionView（v1）。本模块不读宿主、不写状态、不触发 heal——宿主
 * wire 的 view(state) 只做输入拼装（Task 4），本层只做派生。
 *
 * 命中口径（定案 R-b）：候选集 = surface 检查点块；候选 C 的展开集 expand(C)
 * 为其 sourceSeqs 沿 checkpointSources 谱系传递闭包（含中途检查点 seq 本身），
 * 超限（步数/条目上限，复用 snapshot 的 ORIGIN_EXPANSION_* 常量）归 undefined
 * 视作无命中。expand(C) ⊇ tx.shadowedSeqs 者命中；直接命中（C 自身 sourceSeqs
 * 超集）优先于仅靠展开者，同级取锚 seq 最大者。命中块为退休指针（retired）时，
 * 文本沿谱系下探直命中祖先块（sources ⊇ shadowed 者取锚 seq 最大，surface∪
 * history 内查找）取其文本与块号，找不到回退命中块本身——history 块终身存在
 * 故候选不含 history 块：restore 后 surface 无检查点即脱落。
 */
import { meterTransaction } from './txbuilder.js';
import { ORIGIN_EXPANSION_MAX_ENTRIES, ORIGIN_EXPANSION_MAX_STEPS } from './snapshot.js';
import type {
  CompressTransactionRecord,
  HistoryBlock,
  HistoryBlockId,
  Snapshot,
  SurfaceBlock,
  SurfaceBlockId,
} from './types.js';

/** 块在压缩视图中的四态（优先级 retired>candidate>standing>protected）。 */
export type CompressionBlockStatus = 'retired' | 'candidate' | 'standing' | 'protected';

export interface CompressionViewBlock {
  id: SurfaceBlockId;
  kind: SurfaceBlock['kind'];
  seqs: readonly number[];
  tokens: number;
  status: CompressionBlockStatus;
  /** 仅检查点块可达：其锚 seq 在文本覆盖中的现行文本，未覆盖为 null。 */
  summaryText: string | null;
}

export interface CompressionViewTransaction {
  compactionId: string;
  origin: CompressTransactionRecord['origin'];
  /** 台账 kind 缺省即 compress（既有行形状），在此归一。 */
  kind: NonNullable<CompressTransactionRecord['kind']>;
  endSeq: number;
  /** 块齐精确覆盖求和，否则回退台账 shadowedTokenCount，皆无为 null。 */
  grossTokens: number | null;
  summaryText: string | null;
  summaryTokens: number | null;
  /** 不钳位（负净省如实呈现）；gross 或文本缺任一为 null。 */
  netTokens: number | null;
  /** 定位命中的现行检查点块（可为已退休的历史块，故含 hN 形态）。 */
  checkpointBlockId: SurfaceBlockId | HistoryBlockId | null;
}

export interface CompressionViewTotals {
  surfaceTokens: number;
  candidateTokens: number;
  surfaceBlockCount: number;
  checkpointCount: number;
  historyBlockCount: number;
  shadowedBlockCount: number;
}

export interface CompressionViewCounts {
  compressCompleted: number;
  nativeCompressCompleted: number;
  toolCallTotal: number;
  lockActive: boolean;
}

export interface CompressionView {
  schemaVersion: 1;
  totals: CompressionViewTotals;
  counts: CompressionViewCounts;
  blocks: readonly CompressionViewBlock[];
  /** 台账倒序（新在前）：builder 给出，client 不重排。 */
  transactions: readonly CompressionViewTransaction[];
  /** 仅 kind=compress（归一后）且 net 非 null 行之和；无可计算行时为 null。 */
  cumulativeNetTokens: number | null;
  /** kind=compress（归一后）但 net 为 null 的行数。 */
  uncomputableRows: number;
  /** 历史块任一 seq 未被文本覆盖（补齐进行中）为 true。 */
  textsPending: boolean;
}

export interface CompressionViewInput {
  snapshot: Snapshot;
  /** 检查点/历史文本覆盖（seq → 文本），未补齐的 seq 缺席。 */
  texts: ReadonlyMap<number, string>;
  candidateIds: ReadonlySet<SurfaceBlockId>;
  /** 检查点 seq → 直接来源 seqs（只增不删的宿主投影表）。 */
  checkpointSources: Readonly<Record<string, readonly number[]>>;
}

function finiteOr0(n: number): number {
  return Number.isFinite(n) ? n : 0;
}

function anchorOf(block: SurfaceBlock | HistoryBlock): number {
  return block.seqs[0] ?? -1;
}

function ownSources(
  block: SurfaceBlock | HistoryBlock,
  checkpointSources: Readonly<Record<string, readonly number[]>>,
): readonly number[] {
  if ('sourceSeqs' in block && block.sourceSeqs !== undefined) return block.sourceSeqs;
  return checkpointSources[String(anchorOf(block))] ?? [];
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

export function emptyCompressionView(): CompressionView {
  return deepFreeze<CompressionView>({
    schemaVersion: 1,
    totals: {
      surfaceTokens: 0,
      candidateTokens: 0,
      surfaceBlockCount: 0,
      checkpointCount: 0,
      historyBlockCount: 0,
      shadowedBlockCount: 0,
    },
    counts: {
      compressCompleted: 0,
      nativeCompressCompleted: 0,
      toolCallTotal: 0,
      lockActive: false,
    },
    blocks: [],
    transactions: [],
    cumulativeNetTokens: null,
    uncomputableRows: 0,
    textsPending: false,
  });
}

export function buildCompressionView(input: CompressionViewInput): CompressionView {
  const { snapshot, texts, candidateIds, checkpointSources } = input;
  const surface = snapshot.surfaceBlocks;
  const history = snapshot.historyBlocks;

  // seq → 块种类 / 检查点块 / 历史块（展开与块齐判定用）
  const kindBySeq = new Map<number, SurfaceBlock['kind']>();
  const checkpointBlockBySeq = new Map<number, SurfaceBlock | HistoryBlock>();
  const historyBlockBySeq = new Map<number, HistoryBlock>();
  for (const blk of surface) {
    for (const seq of blk.seqs) {
      kindBySeq.set(seq, blk.kind);
      if (blk.kind === 'checkpoint') checkpointBlockBySeq.set(seq, blk);
    }
  }
  for (const blk of history) {
    for (const seq of blk.seqs) {
      kindBySeq.set(seq, blk.kind);
      if (blk.kind === 'checkpoint' && !checkpointBlockBySeq.has(seq)) {
        checkpointBlockBySeq.set(seq, blk);
      }
      historyBlockBySeq.set(seq, blk);
    }
  }

  // 谱系展开：从起点 seqs 出发，遇检查点 seq 续展开其来源；结果含全部触达 seq（检查点 seq 本身在内）。
  const expandCache = new Map<string, ReadonlySet<number> | undefined>();
  function expandFrom(startSeqs: readonly number[], cacheKey: string): ReadonlySet<number> | undefined {
    const cached = expandCache.get(cacheKey);
    if (cached !== undefined || expandCache.has(cacheKey)) return cached;
    const result = new Set<number>();
    const visited = new Set<number>();
    const queue: number[] = [...startSeqs];
    let steps = 0;
    let overflow = false;
    while (queue.length > 0) {
      const seq = queue.shift() as number;
      if (visited.has(seq)) continue;
      visited.add(seq);
      steps += 1;
      if (steps > ORIGIN_EXPANSION_MAX_STEPS) {
        overflow = true;
        break;
      }
      result.add(seq);
      if (result.size > ORIGIN_EXPANSION_MAX_ENTRIES) {
        overflow = true;
        break;
      }
      if (kindBySeq.get(seq) === 'checkpoint') {
        for (const src of checkpointSources[String(seq)] ?? []) queue.push(src);
      }
    }
    const out = overflow ? undefined : result;
    expandCache.set(cacheKey, out);
    return out;
  }

  function isSuperset(haystack: ReadonlySet<number>, needle: readonly number[]): boolean {
    return needle.every((s) => haystack.has(s));
  }

  /** 退休指针下探：谱系内 sources 直超集 shadowed 的最深祖先块（锚 seq 最大）。 */
  function descendToDirectHit(
    pointer: SurfaceBlock,
    shadowed: readonly number[],
  ): SurfaceBlock | HistoryBlock | undefined {
    const seen = new Set<number>();
    const queue: number[] = [...ownSources(pointer, checkpointSources)];
    let best: SurfaceBlock | HistoryBlock | undefined;
    let bestAnchor = -Infinity;
    while (queue.length > 0) {
      const seq = queue.shift() as number;
      if (seen.has(seq)) continue;
      seen.add(seq);
      const blk = checkpointBlockBySeq.get(seq);
      if (blk === undefined) continue;
      const srcs = ownSources(blk, checkpointSources);
      if (isSuperset(new Set(srcs), shadowed) && seq > bestAnchor) {
        best = blk;
        bestAnchor = seq;
      }
      for (const s of srcs) queue.push(s);
    }
    return best;
  }

  const surfaceCheckpoints = surface.filter((x) => x.kind === 'checkpoint');

  function locateCheckpoint(
    shadowed: readonly number[],
  ): { block: SurfaceBlock | HistoryBlock; summaryText: string | null } | null {
    let bestDirect: SurfaceBlock | undefined;
    let bestDirectAnchor = -Infinity;
    let bestExpanded: SurfaceBlock | undefined;
    let bestExpandedAnchor = -Infinity;
    for (const cand of surfaceCheckpoints) {
      const expanded = expandFrom(ownSources(cand, checkpointSources), `cand:${anchorOf(cand)}`);
      if (expanded === undefined || !isSuperset(expanded, shadowed)) continue;
      const direct = isSuperset(new Set(ownSources(cand, checkpointSources)), shadowed);
      const anchor = anchorOf(cand);
      if (direct) {
        if (anchor > bestDirectAnchor) {
          bestDirect = cand;
          bestDirectAnchor = anchor;
        }
      } else if (anchor > bestExpandedAnchor) {
        bestExpanded = cand;
        bestExpandedAnchor = anchor;
      }
    }
    const hit = bestDirect ?? bestExpanded;
    if (hit === undefined) return null;
    const target = hit.retired === true ? (descendToDirectHit(hit, shadowed) ?? hit) : hit;
    return { block: target, summaryText: texts.get(anchorOf(target)) ?? null };
  }

  function grossOf(tx: CompressTransactionRecord): number | null {
    // 块齐 = 覆盖块并集恰为 shadowed 集：任一 seq 无历史块、或覆盖块含集外 seq
    // （整块 tokens 不可拆分归属本笔）都回退台账 shadowedTokenCount。
    const shadowedSet = new Set(tx.shadowedSeqs);
    const blocks = new Set<HistoryBlock>();
    let exact = true;
    for (const s of tx.shadowedSeqs) {
      const blk = historyBlockBySeq.get(s);
      if (blk === undefined) {
        exact = false;
        break;
      }
      blocks.add(blk);
    }
    if (exact) {
      for (const blk of blocks) {
        if (blk.seqs.some((s) => !shadowedSet.has(s))) {
          exact = false;
          break;
        }
      }
    }
    if (exact) {
      let sum = 0;
      for (const blk of blocks) sum += finiteOr0(blk.tokens);
      return sum;
    }
    return tx.shadowedTokenCount ?? null;
  }

  const transactions: CompressionViewTransaction[] = [];
  let cumulative: number | null = null;
  let uncomputableRows = 0;
  for (const tx of [...snapshot.compressTransactions].reverse()) {
    const kind = tx.kind ?? 'compress';
    const gross = grossOf(tx);
    const located = locateCheckpoint(tx.shadowedSeqs);
    const summaryText = located?.summaryText ?? null;
    let summaryTokens: number | null = null;
    let netTokens: number | null = null;
    if (gross !== null && summaryText !== null) {
      const metered = meterTransaction(gross, summaryText);
      summaryTokens = metered.summaryTokens;
      netTokens = metered.netTokens;
    }
    if (kind === 'compress') {
      if (netTokens !== null) cumulative = (cumulative ?? 0) + netTokens;
      else uncomputableRows += 1;
    }
    transactions.push({
      compactionId: tx.compactionId,
      origin: tx.origin,
      kind,
      endSeq: tx.endSeq,
      grossTokens: gross,
      summaryText,
      summaryTokens,
      netTokens,
      checkpointBlockId: located?.block.id ?? null,
    });
  }

  const blocks: CompressionViewBlock[] = surface.map((blk) => ({
    id: blk.id,
    kind: blk.kind,
    seqs: blk.seqs,
    tokens: blk.tokens,
    status:
      blk.retired === true
        ? 'retired'
        : candidateIds.has(blk.id)
          ? 'candidate'
          : blk.kind === 'standing'
            ? 'standing'
            : 'protected',
    summaryText: blk.kind === 'checkpoint' ? (texts.get(anchorOf(blk)) ?? null) : null,
  }));

  let candidateTokens = 0;
  for (const blk of surface) {
    if (candidateIds.has(blk.id)) candidateTokens += finiteOr0(blk.tokens);
  }
  let toolCallTotal = 0;
  for (const n of Object.values(snapshot.counts.toolCalls)) toolCallTotal += finiteOr0(n);

  const textsPending = history.some((blk) => blk.seqs.some((s) => !texts.has(s)));

  return deepFreeze<CompressionView>({
    schemaVersion: 1,
    totals: {
      surfaceTokens: surface.reduce((acc, x) => acc + finiteOr0(x.tokens), 0),
      candidateTokens,
      surfaceBlockCount: surface.length,
      checkpointCount: surfaceCheckpoints.length,
      historyBlockCount: history.length,
      shadowedBlockCount: history.filter((x) => x.shadowed).length,
    },
    counts: {
      compressCompleted: snapshot.counts.compressCompleted,
      nativeCompressCompleted: snapshot.counts.nativeCompressCompleted,
      toolCallTotal,
      lockActive: snapshot.lock.active !== undefined,
    },
    blocks,
    transactions,
    cumulativeNetTokens: cumulative,
    uncomputableRows,
    textsPending,
  });
}
