/**
 * P2 lifecycle 纯规划（spec §4.1–§4.5）：retire/restore/rewrite 三动作的逐项判定。
 *
 * 与 compress 的有意分叉（spec D2/D5，文件头登记）：
 * - 逐项部分成功（D5）：一项失败不影响同批其余项的 applied/noop 判定；
 *   整调用 `ok` 仅当无 failures（工具层按 spec §8.3 口径组装）。
 * - 最新检查点放行（D2）：retire/rewrite 不设「最新检查点」资格禁令
 *   （pointer/rewrite 均以新 replace 事务实现，不依赖 compress 面）；
 *   最新检查点仅影响 REWRITE_NOT_SHORTER 的指引文案分流。
 *
 * 判定优先级为唯一真值（spec §4.5 九级序）：INVALID_ITEM → STALE_REF →
 * DUPLICATE_TARGET → AMBIGUOUS_TARGET → RANGE_IDENTITY_MISMATCH →
 * NOT_CHECKPOINT → IS_RETIRED → noop(ALREADY_RETIRED/NOT_RETIRED) →
 * 动作细则（EMPTY_SUMMARY/INDEX_REBUILDING/UNCHANGED/REWRITE_NOT_SHORTER/
 * SUMMARY_BELOW_FLOOR）。本模块仅依赖纯层（types/txbuilder/identity），
 * gates 仅取 GateWarning 类型面（spec §3 import 图纪律）。
 */
import type { GateWarning } from './gates.js';
import { blockIdentity } from './identity.js';
import { formatHistoryRefs, stripRetrievalIndexSuffix } from './txbuilder.js';
import {
  G6_WARNING_RATE,
  SOURCE_CHARS_PER_TOKEN,
  summaryFloorChars,
  type HistoryBlockId,
  type Snapshot,
  type SurfaceBlock,
  type SurfaceBlockId,
} from './types.js';

export type LifecycleAction = 'retire' | 'rewrite' | 'restore';

export interface LifecycleRawItem {
  block?: unknown;
  action?: unknown;
  summary?: unknown;
  expectSeq?: unknown;
}

export interface LifecycleNoopReceipt {
  itemIndex: number;
  action: LifecycleAction;
  blockId: SurfaceBlockId;
  outcome: 'noop';
  code: 'ALREADY_RETIRED' | 'NOT_RETIRED' | 'UNCHANGED';
  reason: string;
}

export interface LifecycleFailureReceipt {
  itemIndex: number;
  action: LifecycleAction | null;
  blockId: SurfaceBlockId | null;
  outcome: 'failed';
  code: string;
  detail: string;
  retryable: boolean;
}

export interface PlannedLifecycleItem {
  itemIndex: number;
  action: LifecycleAction;
  block: SurfaceBlock;
  summaryText: string;
  checkpointText: string;
  historyBlockIds: readonly HistoryBlockId[];
}

export interface LifecyclePlan {
  applied: PlannedLifecycleItem[];
  noops: LifecycleNoopReceipt[];
  failures: LifecycleFailureReceipt[];
  warnings: GateWarning[];
}

/** 单项落盘成功回执（工具层组装，spec §8.3）：镜像 compress 式字段。 */
export interface LifecycleItemReceipt {
  itemIndex: number;
  action: LifecycleAction;
  blockId: SurfaceBlockId;
  outcome: 'applied';
  compactionId: string;
  newBlockId: SurfaceBlockId | null;
  grossTokens: number;
  summaryTokens: number;
  netTokens: number;
  historyRefs: HistoryBlockId[];
  identity: string;
}

/**
 * 工具返回值形状（spec §8.3，两工具共用）：三列恒在（可为空数组）；
 * 整调用失败时三列恒空，顶层 code/detail/retryable 代之。
 * `ok` 口径：failures 为空即 true（含全 noop 批次）。
 */
export interface LifecycleToolValue {
  ok: boolean;
  text: string;
  visible: boolean;
  code?: string;
  detail?: string;
  retryable?: boolean;
  warnings: GateWarning[];
  results: LifecycleItemReceipt[];
  noops: LifecycleNoopReceipt[];
  failures: LifecycleFailureReceipt[];
}

/**
 * 退休指针行基文本（spec §4.4(a) 全文）：
 * `retired checkpoint — summary removed from the resident surface; originals retained in history: [originals: <refs> · context_retrieve]`
 * refs 为空时省略尾段；基文本本身恒 ≥50 字符。
 */
export const RETIRED_POINTER_BASE =
  'retired checkpoint — summary removed from the resident surface; originals retained in history:';

const WELL_FORMED_BLOCK_ID = /^b\d+$/;

function isLifecycleAction(value: unknown): value is LifecycleAction {
  return value === 'retire' || value === 'rewrite' || value === 'restore';
}

function withIdentity(detail: string, block: SurfaceBlock): string {
  return `${detail} [${blockIdentity(block)}]`;
}

function withIndexLine(base: string, refs: readonly HistoryBlockId[]): string {
  return refs.length > 0
    ? `${base}\n\n[originals: ${formatHistoryRefs(refs)} · context_retrieve]`
    : base;
}

/** retire/rewrite 的 refs 取序：传递溯源非空优先，其次 bridge 一跳集合（§4.4(a)/(b)）。 */
function resolveOriginRefs(snapshot: Snapshot, block: SurfaceBlock): HistoryBlockId[] {
  if (block.originHistoryIds && block.originHistoryIds.length > 0) {
    return [...block.originHistoryIds];
  }
  const bridged = snapshot.bridge.get(block.id);
  return bridged && bridged.length > 0 ? [...bridged] : [];
}

export function planLifecycle(
  snapshot: Snapshot,
  items: readonly LifecycleRawItem[],
  options: { texts?: ReadonlyMap<number, string>; tool?: 'retire' | 'rewrite' } = {},
): LifecyclePlan {
  const applied: PlannedLifecycleItem[] = [];
  const noops: LifecycleNoopReceipt[] = [];
  const failures: LifecycleFailureReceipt[] = [];
  const warnings: GateWarning[] = [];

  const blockById = new Map<SurfaceBlockId, SurfaceBlock>();
  const seqCounts = new Map<number, number>();
  let latestCheckpointId: SurfaceBlockId | null = null;
  for (const block of snapshot.surfaceBlocks) {
    blockById.set(block.id, block);
    for (const seq of block.seqs) seqCounts.set(seq, (seqCounts.get(seq) ?? 0) + 1);
    if (block.kind === 'checkpoint') latestCheckpointId = block.id;
  }

  const seenTargets = new Set<SurfaceBlockId>();
  const routedRewrite = options.tool === 'rewrite';
  const routedRetire = options.tool === 'retire';

  const fail = (
    itemIndex: number,
    action: LifecycleAction | null,
    blockId: SurfaceBlockId | null,
    code: string,
    detail: string,
    retryable: boolean,
  ): void => {
    failures.push({ itemIndex, action, blockId, outcome: 'failed', code, detail, retryable });
  };

  items.forEach((rawItem, itemIndex) => {
    const raw: LifecycleRawItem = rawItem ?? {};
    const rawBlock = raw.block;
    const rawAction = raw.action;
    const blockIdEcho: SurfaceBlockId | null =
      typeof rawBlock === 'string' && WELL_FORMED_BLOCK_ID.test(rawBlock)
        ? (rawBlock as SurfaceBlockId)
        : null;
    const actionEcho: LifecycleAction | null = isLifecycleAction(rawAction)
      ? rawAction
      : routedRewrite && rawAction === undefined
        ? 'rewrite'
        : routedRetire && rawAction === undefined
          ? 'retire'
        : null;
    const resolvedAction: LifecycleAction | null = routedRewrite
      ? rawAction === undefined || rawAction === 'rewrite'
        ? 'rewrite'
        : null
      : routedRetire
        ? rawAction === undefined
          ? 'retire'
          : rawAction === 'retire' || rawAction === 'restore'
            ? rawAction
            : null
      : actionEcho;
    const resolvedBlock = blockIdEcho ? blockById.get(blockIdEcho) : undefined;
    const withId = (detail: string): string =>
      resolvedBlock ? withIdentity(detail, resolvedBlock) : detail;

    // 1) 字段形态 INVALID_ITEM（block 非字符串 / action 非法（含路由面混入）/ expectSeq 非有限非负整数）
    const expectSeqValid =
      raw.expectSeq === undefined ||
      (typeof raw.expectSeq === 'number' &&
        Number.isFinite(raw.expectSeq) &&
        Number.isInteger(raw.expectSeq) &&
        raw.expectSeq >= 0);
    let invalidDetail: string | null = null;
    if (typeof rawBlock !== 'string') {
      invalidDetail = `item ${itemIndex}: block must be a string surface block id`;
    } else if (routedRewrite && rawAction !== undefined && rawAction !== 'rewrite') {
      invalidDetail = `item ${itemIndex}: action must be "rewrite" on the context_rewrite surface`;
    } else if (routedRetire && rawAction !== undefined && rawAction !== 'retire' && rawAction !== 'restore') {
      invalidDetail = `item ${itemIndex}: action must be "retire" or "restore" on the context_retire surface`;
    } else if (!routedRewrite && !routedRetire && !isLifecycleAction(rawAction)) {
      invalidDetail = `item ${itemIndex}: action must be one of "retire" | "rewrite" | "restore"`;
    } else if (!expectSeqValid) {
      invalidDetail = `item ${itemIndex}: expectSeq must be a finite non-negative integer`;
    }
    if (invalidDetail !== null || resolvedAction === null) {
      fail(
        itemIndex,
        actionEcho,
        blockIdEcho,
        'INVALID_ITEM',
        withId(invalidDetail ?? `item ${itemIndex}: invalid item`),
        true,
      );
      return;
    }
    const action = resolvedAction;
    const expectSeq = typeof raw.expectSeq === 'number' ? raw.expectSeq : undefined;

    // 2) STALE_REF（畸形 bN 形态与快照无此块同码）
    if (blockIdEcho === null) {
      fail(
        itemIndex,
        actionEcho,
        null,
        'STALE_REF',
        `item ${itemIndex}: block reference "${String(rawBlock)}" is not a well-formed bN surface block id; re-fetch context_status and retry`,
        true,
      );
      return;
    }
    const block = resolvedBlock;
    if (!block) {
      fail(
        itemIndex,
        actionEcho,
        blockIdEcho,
        'STALE_REF',
        `item ${itemIndex}: block ${blockIdEcho} is not present in the current snapshot; re-fetch context_status and retry`,
        true,
      );
      return;
    }

    // 3) DUPLICATE_TARGET（后到项；首项登记先于其后续判定）
    if (seenTargets.has(block.id)) {
      fail(
        itemIndex,
        actionEcho,
        block.id,
        'DUPLICATE_TARGET',
        withIdentity(`item ${itemIndex}: block ${block.id} is already targeted by an earlier item in this batch`, block),
        true,
      );
      return;
    }
    seenTargets.add(block.id);

    // 4) AMBIGUOUS_TARGET（块任一 seq 在表面出现次数 ≠1，与 assessment 同口径）
    if (block.seqs.some((seq) => seqCounts.get(seq) !== 1)) {
      fail(
        itemIndex,
        actionEcho,
        block.id,
        'AMBIGUOUS_TARGET',
        withIdentity(`item ${itemIndex}: surface seqs of this block are ambiguous (a seq appears on more than one surface block); refusing to guess`, block),
        false,
      );
      return;
    }

    // 5) RANGE_IDENTITY_MISMATCH（detail 含入参值与身份三元组，spec §8.3）
    if (expectSeq !== undefined && !block.seqs.includes(expectSeq)) {
      fail(
        itemIndex,
        actionEcho,
        block.id,
        'RANGE_IDENTITY_MISMATCH',
        withIdentity(`item ${itemIndex}: expectSeq ${expectSeq} does not match the block's node seqs`, block),
        true,
      );
      return;
    }

    // 6) 资格：非检查点拒 NOT_CHECKPOINT（unknown 明示会话形状不受支持且不指引 compress）
    if (block.kind !== 'checkpoint') {
      const detail =
        block.kind === 'unknown'
          ? `item ${itemIndex}: 该块不是检查点，且当前会话形状不受支持，不予受理`
          : `item ${itemIndex}: only checkpoint blocks can be lifecycle targets; use context_compress for ordinary blocks`;
      fail(itemIndex, actionEcho, block.id, 'NOT_CHECKPOINT', withIdentity(detail, block), false);
      return;
    }
    if (action === 'rewrite' && block.retired === true) {
      fail(
        itemIndex,
        actionEcho,
        block.id,
        'IS_RETIRED',
        withIdentity(`item ${itemIndex}: checkpoint is retired; restore it (context_retire action "restore") before rewriting`, block),
        false,
      );
      return;
    }

    // 状态 noop（先于一切原文需求，组合4）
    if (action === 'retire' && block.retired === true) {
      noops.push({
        itemIndex,
        action,
        blockId: block.id,
        outcome: 'noop',
        code: 'ALREADY_RETIRED',
        reason: 'checkpoint is already retired (pointer in place); nothing to do',
      });
      return;
    }
    if (action === 'restore' && block.retired !== true) {
      noops.push({
        itemIndex,
        action,
        blockId: block.id,
        outcome: 'noop',
        code: 'NOT_RETIRED',
        reason: 'checkpoint is not retired; nothing to restore',
      });
      return;
    }

    // 7–9) 动作细则
    if (action === 'retire') {
      const refs = resolveOriginRefs(snapshot, block);
      const pointer =
        refs.length > 0
          ? `${RETIRED_POINTER_BASE} [originals: ${formatHistoryRefs(refs)} · context_retrieve]`
          : RETIRED_POINTER_BASE;
      applied.push({
        itemIndex,
        action,
        block,
        summaryText: pointer,
        checkpointText: pointer,
        historyBlockIds: refs,
      });
      return;
    }

    if (action === 'restore') {
      const sourceSeqs = block.sourceSeqs ?? [];
      const texts = options.texts;
      if (texts === undefined || sourceSeqs.length === 0) {
        fail(
          itemIndex,
          actionEcho,
          block.id,
          'INDEX_REBUILDING',
          withIdentity(`item ${itemIndex}: origin texts are not available yet (index rebuilding); retry shortly`, block),
          true,
        );
        return;
      }
      const missingSeq = sourceSeqs.find((seq) => !texts.has(seq));
      if (missingSeq !== undefined) {
        fail(
          itemIndex,
          actionEcho,
          block.id,
          'INDEX_REBUILDING',
          withIdentity(`item ${itemIndex}: origin text for seq ${missingSeq} is unavailable (index rebuilding); retry shortly`, block),
          true,
        );
        return;
      }
      const baseText = stripRetrievalIndexSuffix(sourceSeqs.map((seq) => texts.get(seq)!).join(''));
      // refs：溯源非空优先；空时按 history 反查（禁 bridge.get(指针块号)，§4.4(c)）
      const refs: HistoryBlockId[] =
        block.originHistoryIds && block.originHistoryIds.length > 0
          ? [...block.originHistoryIds]
          : snapshot.historyBlocks
              .filter((hb) => hb.seqs.some((seq) => sourceSeqs.includes(seq)))
              .map((hb) => hb.id);
      applied.push({
        itemIndex,
        action,
        block,
        summaryText: baseText,
        checkpointText: withIndexLine(baseText, refs),
        historyBlockIds: refs,
      });
      return;
    }

    // rewrite（spec §4.4(b)）：EMPTY_SUMMARY → INDEX_REBUILDING → 剥行比较
    // UNCHANGED → REWRITE_NOT_SHORTER → G6 三分
    if (typeof raw.summary !== 'string' || raw.summary.trim() === '') {
      fail(
        itemIndex,
        actionEcho,
        block.id,
        'EMPTY_SUMMARY',
        withIdentity(`item ${itemIndex}: summary must be a non-empty string`, block),
        true,
      );
      return;
    }
    const texts = options.texts;
    if (texts === undefined) {
      fail(
        itemIndex,
        actionEcho,
        block.id,
        'INDEX_REBUILDING',
        withIdentity(`item ${itemIndex}: current summary text is not available yet (index rebuilding); retry shortly`, block),
        true,
      );
      return;
    }
    const missingSeq = block.seqs.find((seq) => !texts.has(seq));
    if (missingSeq !== undefined) {
      fail(
        itemIndex,
        actionEcho,
        block.id,
        'INDEX_REBUILDING',
        withIdentity(`item ${itemIndex}: current summary text for seq ${missingSeq} is unavailable (index rebuilding); retry shortly`, block),
        true,
      );
      return;
    }
    const currentText = stripRetrievalIndexSuffix(block.seqs.map((seq) => texts.get(seq)!).join('')).trim();
    const submitted = stripRetrievalIndexSuffix(raw.summary).trim();
    if (submitted === currentText) {
      noops.push({
        itemIndex,
        action,
        blockId: block.id,
        outcome: 'noop',
        code: 'UNCHANGED',
        reason: 'rewrite text matches the current summary (index line ignored); nothing to do',
      });
      return;
    }
    if (submitted.length >= currentText.length) {
      const detail =
        block.id === latestCheckpointId
          ? `item ${itemIndex}: rewrite (${submitted.length} chars) is not shorter than the current summary (${currentText.length} chars); 该块为最新检查点，compress 面不可达；如需更长版本，待其成为非最新检查点后经 compress 重压，或保留现状`
          : `item ${itemIndex}: rewrite (${submitted.length} chars) is not shorter than the current summary (${currentText.length} chars); use context_compress to re-compress this checkpoint instead`;
      fail(itemIndex, actionEcho, block.id, 'REWRITE_NOT_SHORTER', withIdentity(detail, block), true);
      return;
    }
    // G6 三分（常数与下限单源于 types.ts，判据与 gates.ts G6 同式）
    const sourceTokens = block.tokens;
    const sourceCharsEst = sourceTokens * SOURCE_CHARS_PER_TOKEN;
    const floor = summaryFloorChars(sourceTokens);
    const warningNumerator = Math.round(G6_WARNING_RATE * 1000);
    if (submitted.length * 1000 < floor * warningNumerator) {
      fail(
        itemIndex,
        actionEcho,
        block.id,
        'SUMMARY_BELOW_FLOOR',
        withIdentity(
          `item ${itemIndex}: summary length ${submitted.length} is below minimum ${floor} (max(50, 1% of ~${sourceCharsEst} source chars))`,
          block,
        ),
        true,
      );
      return;
    }
    if (submitted.length < floor) {
      warnings.push({
        rangeIndex: itemIndex,
        gate: 'G6',
        code: 'SUMMARY_NEAR_FLOOR',
        detail: `summary length ${submitted.length} is near the minimum ${floor} (ratio ${(submitted.length / floor).toFixed(2)} of floor; est. from ${sourceTokens} tokens); accepted with warning`,
      });
    } else if (submitted.length > sourceCharsEst) {
      warnings.push({
        rangeIndex: itemIndex,
        gate: 'G6',
        code: 'SUMMARY_LONGER_THAN_SOURCE',
        detail: `summary length ${submitted.length} exceeds source size ~${sourceCharsEst} chars (est. from ${sourceTokens} tokens x${SOURCE_CHARS_PER_TOKEN}); accepted with warning`,
      });
    }
    const refs = resolveOriginRefs(snapshot, block);
    applied.push({
      itemIndex,
      action,
      block,
      summaryText: submitted,
      checkpointText: withIndexLine(submitted, refs),
      historyBlockIds: refs,
    });
  });

  return { applied, noops, failures, warnings };
}
