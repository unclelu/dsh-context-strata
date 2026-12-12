/**
 * Snapshot 构建（设计 §4.2、§5.1、§5.4；Task 4）。
 *
 * `ProjectionState` → 不可变 `Snapshot`：双块表分段（§5.1 同一规则两视图）、
 * 检查点 tier 派生（§5.4）、surface↔history 桥（seq 重叠派生）。
 * 尾区保护标记不在此派生——按 brief 由 scheduler/gates 消费快照另行计算。
 */
import {
  segmentNodes,
  type ProjectionState,
  type SegmentedBlock,
} from './projection.js';
import type {
  CalibrateTokens,
  HistoryBlock,
  HistoryBlockId,
  Snapshot,
  SnapshotRoute,
  StepTokens,
  SurfaceBlock,
  SurfaceBlockId,
} from './types.js';

/** 快照计量输入（与 `Snapshot.meter` 同形；adapter 在构建时填双口径品牌值）。 */
export interface MeterSnapshot {
  stepTokens: StepTokens;
  calibrateTokens?: CalibrateTokens;
  contextWindow?: number;
}

/**
 * §5.1 分段规则在 `projection.ts` 的 `segmentNodes`（单源，Task 9 下沉）：
 * snapshot 双视图与 `buildSideMap` 共用同一实现，hN 编号恒一致。
 */

/**
 * §5.4 tier 派生：检查点块 tier = 1 + 其 `sourceEventSeqs` 对应 history 块的
 * 最高 tier（无对应块时最高 tier 记 0，即 tier 1）；非检查点块 tier 恒 0。
 * `seqTier` 是 history 侧已算出的 seq→tier 表（按 append 序逐块推进，
 * source 只会指向更早的块；指向不存在 seq 的来源——如原生拼写里的事务
 * seq——忽略）。
 */
function checkpointTier(
  block: SegmentedBlock,
  checkpointSources: Readonly<Record<string, number[]>>,
  seqTier: ReadonlyMap<number, number>,
): number {
  let max = 0;
  for (const node of block.nodes) {
    const sources = checkpointSources[String(node.seq)] ?? [];
    for (const s of sources) {
      const t = seqTier.get(s);
      if (t !== undefined && t > max) max = t;
    }
  }
  return max + 1;
}

/**
 * 结构状态 → Snapshot（纯函数）。
 * - surface 块号按 surface 序 `b0..`（当次快照内有效），history 块号按
 *   append-origin 序 `h0..`（只增不改）；被 shadow 的 history 块保留并标记；
 * - bridge：每个存活 surface 块的节点 seq 命中的 history 块集合（按 history
 *   序），seq 重叠派生，不另存来源账本；
 * - meter/route/lock 均为值拷贝，调用方后改入参不影响快照；返回对象及块
 *   数组/seqs 数组、bridge 的值数组均冻结（Map 本身无法冻结内部条目，
 *   由 `ReadonlyMap` 类型约束）。
 */
export function buildSnapshot(
  state: ProjectionState,
  meter: MeterSnapshot,
  route?: SnapshotRoute,
): Snapshot {
  const historySegments = segmentNodes(state.historyNodes);
  const shadowedSet = new Set(state.shadowedSeqs);

  // history tier 按 append 序推进：seq→tier 表供检查点块与后续块引用
  const seqTier = new Map<number, number>();
  const historyBlocks: HistoryBlock[] = historySegments.map((seg, i) => {
    const id = `h${i}` as HistoryBlockId;
    const tier = seg.kind === 'checkpoint'
      ? checkpointTier(seg, state.checkpointSources, seqTier)
      : 0;
    for (const n of seg.nodes) seqTier.set(n.seq, tier);
    return {
      id,
      kind: seg.kind,
      seqs: seg.nodes.map((n) => n.seq),
      tokens: seg.nodes.reduce((sum, n) => sum + n.tokens, 0),
      tier,
      shadowed: seg.nodes.some((n) => shadowedSet.has(n.seq)),
    };
  });

  const seqToHistoryId = new Map<number, HistoryBlockId>();
  for (const hb of historyBlocks) {
    for (const s of hb.seqs) seqToHistoryId.set(s, hb.id);
  }
  const historyOrder = new Map<HistoryBlockId, number>(
    historyBlocks.map((hb, i) => [hb.id, i]),
  );

  const surfaceSegments = segmentNodes(state.surfaceNodes);
  const surfaceBlocks: SurfaceBlock[] = surfaceSegments.map((seg, i) => {
    const node = seg.nodes[0];
    return {
      id: `b${i}` as SurfaceBlockId,
      kind: seg.kind,
      seqs: seg.nodes.map((n) => n.seq),
      tokens: seg.nodes.reduce((sum, n) => sum + n.tokens, 0),
      tier: seg.kind === 'checkpoint'
        ? checkpointTier(seg, state.checkpointSources, seqTier)
        : 0,
      // standing 分组键（§4.3.3，评审 B1）：segmentNodes 保证 standing 块恒单节点，
      // 故取首节点即块键；漏这一步派生点读不到 key、策略静默退化为全保。
      ...(seg.kind === 'standing' && node?.standingKey !== undefined
        ? { standingKey: node.standingKey }
        : {}),
    };
  });

  const bridge = new Map<SurfaceBlockId, HistoryBlockId[]>();
  for (const sb of surfaceBlocks) {
    const hit = new Set<HistoryBlockId>();
    for (const s of sb.seqs) {
      const hid = seqToHistoryId.get(s);
      if (hid !== undefined) hit.add(hid);
    }
    const ordered = [...hit].sort(
      (a, b) => (historyOrder.get(a) ?? 0) - (historyOrder.get(b) ?? 0),
    );
    bridge.set(sb.id, Object.freeze(ordered) as HistoryBlockId[]);
  }

  const snapshot: Snapshot = {
    generation: state.generation,
    surfaceBlocks: surfaceBlocks.map((b) => Object.freeze(b)),
    historyBlocks: historyBlocks.map((b) => Object.freeze(b)),
    bridge,
    meter: {
      stepTokens: meter.stepTokens,
      ...(meter.calibrateTokens !== undefined ? { calibrateTokens: meter.calibrateTokens } : {}),
      ...(meter.contextWindow !== undefined ? { contextWindow: meter.contextWindow } : {}),
    },
    lock: {
      ...(state.lock.active !== undefined ? { active: { ...state.lock.active } } : {}),
      ...(state.lock.orphanStart !== undefined
        ? { orphanStart: { ...state.lock.orphanStart } }
        : {}),
    },
    openTurn: state.openTurn,
    // M-1/I-2 计数与事务台账：值拷贝透传，冻结于下方收尾段（Task 6）
    counts: {
      modelStepsCompleted: state.modelStepsCompleted,
      compressCompleted: state.compressCompleted,
      nativeCompressCompleted: state.nativeCompressCompleted,
      toolCalls: { ...state.toolCalls },
    },
    compressTransactions: state.compressTransactions.map((t) => ({
      compactionId: t.compactionId,
      origin: t.origin,
      shadowedSeqs: [...t.shadowedSeqs],
      ...(t.shadowedTokenCount !== undefined ? { shadowedTokenCount: t.shadowedTokenCount } : {}),
      endSeq: t.endSeq,
    })),
    ...(route !== undefined ? { route: { ...route } } : {}),
  };
  for (const b of snapshot.surfaceBlocks) Object.freeze(b.seqs);
  for (const b of snapshot.historyBlocks) Object.freeze(b.seqs);
  Object.freeze(snapshot.surfaceBlocks);
  Object.freeze(snapshot.historyBlocks);
  Object.freeze(snapshot.meter);
  Object.freeze(snapshot.lock);
  if (snapshot.lock.active !== undefined) Object.freeze(snapshot.lock.active);
  if (snapshot.lock.orphanStart !== undefined) Object.freeze(snapshot.lock.orphanStart);
  if (snapshot.route !== undefined) Object.freeze(snapshot.route);
  Object.freeze(snapshot.counts.toolCalls);
  Object.freeze(snapshot.counts);
  for (const t of snapshot.compressTransactions) {
    Object.freeze(t.shadowedSeqs);
    Object.freeze(t);
  }
  Object.freeze(snapshot.compressTransactions);
  return Object.freeze(snapshot) as Snapshot;
}
