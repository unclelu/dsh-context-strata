/**
 * 形状域差分（P1 设计 §4.2/§4.3）：`assessRangeShape` 用 SHAPE_GATE_IDS 七门
 * （G1/G2/G3/G5/G7/G8/G9）与全门 `runGates` 同源判定——不变量 A1；
 * 逐门覆盖 A4（每门至少一例失败）；G4/G6 不得出现在形状失败里。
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

/** A1 对拍一例：形状 ok ⇔ 全门 failures 不含形状域门；单区间时失败 detail 逐字相等。 */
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
  it('恰为 G1/G2/G3/G5/G7/G8/G9（差集只有 G4/G6）', () => {
    expect([...SHAPE_GATE_IDS]).toEqual(['G1', 'G2', 'G3', 'G5', 'G7', 'G8', 'G9']);
  });
});

describe('不变量 A1 差分语料', () => {
  it('干净区间：形状 ok 且 grossTokens 为区间块 tokens 和', () => {
    expectShapeMatchesFull(cleanSnap(), range('b0', 'b1'));
    expectShapeMatchesFull(cleanSnap(), range('b2', 'b4'));
  });

  it('G3 inverted：形状失败码与全门一致', () => {
    expectShapeMatchesFull(cleanSnap(), range('b2', 'b0'));
    const codes = shapeFailures(cleanSnap(), range('b2', 'b0')).map((f) => f.result.code);
    expect(codes).toContain('RANGE_INVERTED');
  });

  it('G8 不存在块号：STALE_REF', () => {
    expectShapeMatchesFull(cleanSnap(), range('b0', 'b99'));
    expect(shapeFailures(cleanSnap(), range('b0', 'b99')).map((f) => f.result.code)).toContain('STALE_REF');
  });

  it('G8 expectSeq 不属任一解析块节点 seq：RANGE_IDENTITY_MISMATCH', () => {
    expectShapeMatchesFull(cleanSnap(), range('b0', 'b1', { expectSeq: 999 }));
    expect(shapeFailures(cleanSnap(), range('b0', 'b1', { expectSeq: 999 })).map((f) => f.result.code))
      .toContain('RANGE_IDENTITY_MISMATCH');
  });

  it('G5 硬保护（最新检查点）：HARD_PROTECTED', () => {
    const snap = makeSnap([
      { kind: 'user', seqs: [1] },
      { kind: 'checkpoint', seqs: [2] },
    ]);
    expectShapeMatchesFull(snap, range('b0', 'b1'));
    expect(shapeFailures(snap, range('b0', 'b1')).map((f) => f.result.code)).toContain('HARD_PROTECTED');
  });

  it('G5 软保护（尾区无 force）：TAIL_PROTECTED；force 时放行', () => {
    const snap = cleanSnap();
    const softCfg = cfg({ preserveRecentBlocks: 1 });
    expectShapeMatchesFull(snap, range('b3', 'b4'), softCfg);
    expect(shapeFailures(snap, range('b3', 'b4'), softCfg).map((f) => f.result.code)).toContain('TAIL_PROTECTED');
    expectShapeMatchesFull(snap, range('b3', 'b4', { force: true }), softCfg);
  });

  it('G4 快照锁不在形状域：锁定快照上干净区间形状仍 ok（全门失败只来自 G4）', () => {
    const snap = cleanSnap({ active: { compactionId: 'c1', seq: 3 } });
    const shape = assessRangeShape(snap, cfg(), range('b0', 'b1'));
    expect(shape.ok).toBe(true);
    const full = runGates(snap, [range('b0', 'b1')], cfg());
    expect(full.ok).toBe(false);
    if (!full.ok) expect(full.failures.map((f) => f.gate)).toEqual(['G4']);
  });

  it('G6 摘要下限不在形状域：短摘要区间形状仍 ok', () => {
    const shape = assessRangeShape(cleanSnap(), cfg(), range('b0', 'b1', { summary: 'x' }));
    expect(shape.ok).toBe(true);
  });
});

describe('逐门覆盖（A4：每门至少一例让形状判定失败）', () => {
  it('G1 配对截断：起点落在无主 unknown 块', () => {
    const snap = makeSnap([
      { kind: 'user', seqs: [1] },
      { kind: 'unknown', seqs: [2] },
      { kind: 'user', seqs: [3] },
    ]);
    const failures = shapeFailures(snap, range('b1', 'b2'));
    expect(failures.some((f) => f.gate === 'G1' && f.result.code === 'PAIRING_TRUNCATED')).toBe(true);
    expectShapeMatchesFull(snap, range('b1', 'b2'));
  });

  it('G2 受保护头节点：system 块混入块表', () => {
    const snap = makeSnap([
      { kind: 'system', seqs: [1] },
      { kind: 'user', seqs: [2] },
    ]);
    const failures = shapeFailures(snap, range('b0', 'b1'));
    expect(failures.some((f) => f.gate === 'G2' && f.result.code === 'PROTECTED_NODE')).toBe(true);
    expectShapeMatchesFull(snap, range('b0', 'b1'));
  });

  it('G7 无主 tool-result：ORPHAN_TOOL_RESULT', () => {
    const snap = makeSnap([
      { kind: 'user', seqs: [1] },
      { kind: 'unknown', seqs: [2] },
      { kind: 'user', seqs: [3] },
    ]);
    const failures = shapeFailures(snap, range('b1', 'b2'));
    expect(failures.some((f) => f.gate === 'G7' && f.result.code === 'ORPHAN_TOOL_RESULT')).toBe(true);
  });

  it('G9 unknown 块（前一块 assistant 的真 unknown）：UNKNOWN_BLOCK 且无 G7', () => {
    const snap = makeSnap([
      { kind: 'assistant', seqs: [1, 2] },
      { kind: 'unknown', seqs: [3] },
      { kind: 'user', seqs: [4] },
    ]);
    const failures = shapeFailures(snap, range('b0', 'b2'));
    expect(failures.some((f) => f.gate === 'G9' && f.result.code === 'UNKNOWN_BLOCK')).toBe(true);
    expect(failures.some((f) => f.gate === 'G7')).toBe(false);
    expectShapeMatchesFull(snap, range('b0', 'b2'));
  });

  it('G3/G5/G8 已在 A1 语料覆盖（此处逐门点名）', () => {
    expect(shapeFailures(cleanSnap(), range('b2', 'b0')).some((f) => f.gate === 'G3')).toBe(true);
    expect(shapeFailures(cleanSnap(), range('b0', 'b99')).some((f) => f.gate === 'G8')).toBe(true);
    const snap = makeSnap([
      { kind: 'user', seqs: [1] },
      { kind: 'checkpoint', seqs: [2] },
    ]);
    expect(shapeFailures(snap, range('b0', 'b1')).some((f) => f.gate === 'G5')).toBe(true);
  });
});
