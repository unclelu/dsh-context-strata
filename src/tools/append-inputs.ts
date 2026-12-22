/**
 * 入口层转换点单源：纯构建载荷（`TransactionPayload[]`，落盘序
 * 倒序）→ 宿主 append 元组序列。compress 与 lifecycle（retire/rewrite）
 * 共用此一拼法，不复制第二份组装逻辑。
 *
 * 每事务四连：start/summary 原样载荷；检查点经 `createUserMessage` 组装
 * （source = `compactCheckpointSource(CompactionId(id))`，content 为独立拷贝
 * 防深冻结污染）；intent 载 surfaceOp replace + sourceEventSeqs
 * （shadowed-only，txbuilder 定案）。summary 的 content 同样拷贝，与检查点
 * content 不同引用。
 */
import { CompactionId, compactCheckpointSource } from '@deepseek-ai/dsh-compaction';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import type { TransactionPayload } from '../core/txbuilder.js';
import type { Snapshot, SurfaceBlockId } from '../core/types.js';
import { isGateFailure, type AppendInput, type SnapshotResult } from '../host/adapter.js';

/** 纯载荷 → 宿主 append 元组序列（每事务四连，落盘序与入参 payloads 同序）。 */
export function toAppendInputs(payloads: readonly TransactionPayload[]): AppendInput[] {
  const inputs: AppendInput[] = [];
  for (const p of payloads) {
    const { start, summary, checkpoint, end } = p.events;
    inputs.push(['compaction/start', { compactionId: start.compactionId, turn: start.turn }]);
    inputs.push(['compaction/summary', {
      compactionId: summary.compactionId,
      summary: summary.summary.map((b) => ({ type: b.type, text: b.text })),
      shadowedRange: { start: summary.shadowedRange.start, end: summary.shadowedRange.end },
      shadowedSeqs: [...summary.shadowedSeqs],
      shadowedTokenCount: summary.shadowedTokenCount,
      provider: summary.provider,
      model: summary.model,
    }]);
    const message = createUserMessage({
      content: checkpoint.content.map((b) => ({ type: b.type, text: b.text })),
      source: compactCheckpointSource(CompactionId(p.compactionId)),
    });
    inputs.push(['user/message', message, {
      surfaceOp: { op: checkpoint.surfaceOp.op, startSeq: checkpoint.surfaceOp.startSeq, endSeq: checkpoint.surfaceOp.endSeq },
      sourceEventSeqs: [...checkpoint.sourceEventSeqs],
    }]);
    inputs.push(['compaction/end', { compactionId: end.compactionId, turn: end.turn }]);
  }
  return inputs;
}

/** 落盘后新块号：按检查点 seq 在新快照中定位其所在 surface 块；找不到 → null。 */
export function findNewBlockId(post: Snapshot, checkpointSeq: number): SurfaceBlockId | null {
  const block = post.surfaceBlocks.find((b) => b.seqs.includes(checkpointSeq));
  return block !== undefined ? block.id : null;
}

/**
 * 落盘后重取快照：取快照失败（结构化失败回执或抛错）一律降级为 undefined，
 * 不推翻已落盘成功（不穿透到外层入口兜底）。
 */
export function takePostSnapshot(
  adapter: { getSnapshot(session: any, agent?: any, intent?: 'step' | 'calibrate'): SnapshotResult },
  session: any,
  execAgent?: any,
): Snapshot | undefined {
  try {
    const postResult = adapter.getSnapshot(session, execAgent, 'step');
    if (!isGateFailure(postResult)) return postResult;
  } catch {
    /* fall through to undefined */
  }
  return undefined;
}

/**
 * 检查点 seq → 新块号安全定位：无后快照/无 seq/定位抛错（畸形快照）都降级 null。
 */
export function safeCheckpointBlockId(
  post: Snapshot | undefined,
  checkpointSeq: number | undefined,
): SurfaceBlockId | null {
  if (post === undefined || checkpointSeq === undefined) return null;
  try {
    return findNewBlockId(post, checkpointSeq);
  } catch {
    return null;
  }
}
