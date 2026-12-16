/**
 * 形状域差分：`assessRangeShape` 用 SHAPE_GATE_IDS 七门
 * （边缘平衡、受保护节点、区间自洽、尾区保护、配对完整、引用新鲜度、未知节点）
 * 与全门 `runGates` 同源判定；逐门失败形态由 gates.test.ts 专测，
 * 本文件只守形状域差分与事务锁、摘要下限不在形状域。
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_PLUGIN_CONFIG, type PluginConfig } from '../../src/config.js';
import {
  SHAPE_GATE_IDS,
  assessRangeShape,
  runGates,
  type GateFailure,
  type RunGatesResult,
} from '../../src/core/gates.js';
import {
  mintStepTokens,
  type CompressRangeInput,
  type LockState,
  type Snapshot,
  type SurfaceBlockId,
} from '../../src/core/types.js';

interface BlockSpec {
  kind: string;
  seqs: number[];
  tokens?: number;
  standingKey?: string;
}

function makeSnap(specs: BlockSpec[], lock: LockState = {}): Snapshot {
  const surfaceBlocks = specs.map((s, i) => ({
    id: `b${i}` as SurfaceBlockId,
    kind: s.kind as Snapshot['surfaceBlocks'][number]['kind'],
    seqs: [...s.seqs],
    tokens: s.tokens ?? 100,
    tier: 0,
    ...(s.standingKey !== undefined ? { standingKey: s.standingKey } : {}),
  }));
  const historyBlocks = surfaceBlocks.map((b, i) => ({ ...b, id: `h${i}` as `h${number}`, shadowed: false }));
  return {
    generation: 0,
    surfaceBlocks,
    historyBlocks,
    bridge: new Map(surfaceBlocks.map((b, i) => [b.id, [historyBlocks[i].id]])),
    meter: { stepTokens: mintStepTokens(surfaceBlocks.reduce((sum, b) => sum + b.tokens, 0)) },
    lock,
    openTurn: null,
    counts: { modelStepsCompleted: 0, compressCompleted: 0, nativeCompressCompleted: 0, toolCalls: {} },
    compressTransactions: [],
  };
}

const cfg = (patch: Partial<PluginConfig> = {}): PluginConfig => ({
  ...DEFAULT_PLUGIN_CONFIG,
  preserveRecentBlocks: 0,
  ...patch,
});

const range = (from: string, to: string, patch: Partial<CompressRangeInput> = {}): CompressRangeInput => ({
  fromBlock: from as SurfaceBlockId,
  toBlock: to as SurfaceBlockId,
  summary: 's'.repeat(200),
  ...patch,
});

function cleanSnap(lock: LockState = {}): Snapshot {
  return makeSnap([
    { kind: 'user', seqs: [1] },
    { kind: 'assistant', seqs: [2, 3] },
    { kind: 'user', seqs: [4] },
    { kind: 'assistant', seqs: [5, 6] },
    { kind: 'user', seqs: [7] },
  ], lock);
}

function shapeFailures(snap: Snapshot, r: CompressRangeInput, config = cfg()): GateFailure[] {
  const out = assessRangeShape(snap, config, r);
  return out.ok ? [] : out.failures;
}

/** 形状域对拍一例：形状 ok ⇔ 全门 failures 不含形状域门；单区间时失败 detail 逐字相等。 */
function expectShapeMatchesFull(snap: Snapshot, r: CompressRangeInput, config = cfg()): void {
  const shape = assessRangeShape(snap, config, r);
  const full: RunGatesResult = runGates(snap, [r], config);
  const fullFailures: GateFailure[] = full.ok ? [] : full.failures;
  const shapeGateFailures = fullFailures.filter((f) => (SHAPE_GATE_IDS as readonly string[]).includes(f.gate));
  expect(shape.ok).toBe(shapeGateFailures.length === 0);
  if (!shape.ok) {
    expect(shape.failures.map((f) => f.result)).toEqual(shapeGateFailures.map((f) => f.result));
    expect(shape.failures.map((f) => f.gate)).toEqual(shapeGateFailures.map((f) => f.gate));
  } else {
    const expected = snap.surfaceBlocks
      .slice(
        snap.surfaceBlocks.findIndex((b) => b.id === r.fromBlock),
        snap.surfaceBlocks.findIndex((b) => b.id === r.toBlock) + 1,
      )
      .reduce((sum, b) => sum + b.tokens, 0);
    expect(shape.grossTokens).toBe(expected);
  }
}

describe('SHAPE_GATE_IDS 形状域（7 门）', () => {
  it('恰为边缘平衡、受保护节点、区间自洽、尾区保护、配对完整、引用新鲜度、未知节点七门（差集只有事务锁与摘要下限）', () => {
    expect([...SHAPE_GATE_IDS]).toEqual(['edge-pairing', 'protected-node', 'range-coherence', 'tail-protection', 'pairing-completeness', 'reference-freshness', 'unknown-block']);
  });
});

describe('形状域差分语料', () => {
  it('干净区间：形状 ok 且 grossTokens 为区间块 tokens 和', () => {
    expectShapeMatchesFull(cleanSnap(), range('b0', 'b1'));
    expectShapeMatchesFull(cleanSnap(), range('b2', 'b4'));
  });

  it('区间自洽门 inverted：形状失败码与全门一致', () => {
    expectShapeMatchesFull(cleanSnap(), range('b2', 'b0'));
    const codes = shapeFailures(cleanSnap(), range('b2', 'b0')).map((f) => f.result.code);
    expect(codes).toContain('RANGE_INVERTED');
  });

  it('引用新鲜度：不存在块号 → STALE_REF', () => {
    expectShapeMatchesFull(cleanSnap(), range('b0', 'b99'));
    expect(shapeFailures(cleanSnap(), range('b0', 'b99')).map((f) => f.result.code)).toContain('STALE_REF');
  });

  it('尾区保护硬保护（最新检查点）：HARD_PROTECTED', () => {
    const snap = makeSnap([
      { kind: 'user', seqs: [1] },
      { kind: 'checkpoint', seqs: [2] },
    ]);
    expectShapeMatchesFull(snap, range('b0', 'b1'));
    expect(shapeFailures(snap, range('b0', 'b1')).map((f) => f.result.code)).toContain('HARD_PROTECTED');
  });

  it('事务锁不在形状域：锁定快照上干净区间形状仍 ok（全门失败只来自事务锁门）', () => {
    const snap = cleanSnap({ active: { compactionId: 'c1', seq: 3 } });
    const shape = assessRangeShape(snap, cfg(), range('b0', 'b1'));
    expect(shape.ok).toBe(true);
    const full = runGates(snap, [range('b0', 'b1')], cfg());
    expect(full.ok).toBe(false);
    if (!full.ok) expect(full.failures.map((f) => f.gate)).toEqual(['transaction-lock']);
  });

  it('摘要下限不在形状域：短摘要区间形状仍 ok', () => {
    const shape = assessRangeShape(cleanSnap(), cfg(), range('b0', 'b1', { summary: 'x' }));
    expect(shape.ok).toBe(true);
  });
});
