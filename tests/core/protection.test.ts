/**
 * G5 保护分级（2026-12-12 块引用身份化设计 B3 + standing 分级设计 §4.4）：硬/软拆分与
 * `waitFor` 数学。
 *
 * 硬 = `protect-all` standing 块 + 各 `latest-only` 键的表面最新块 + 最新检查点
 * （force 不可越）；软 = 最近 K 个非检查点、非 standing 块（可 force）。
 * `computeProtectedBlocks` 必须仍是两者并集——render/nudge/maxBenefitInterval
 * 与既有门判定的调用面因此零改动；被取代块不进并集，属无保护可压块。
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_PLUGIN_CONFIG, type PluginConfig } from '../../src/config.js';
import { classifyProtection, computeProtectedBlocks } from '../../src/core/assessment.js';
import { mintStepTokens, type BlockKind, type Snapshot, type SurfaceBlockId } from '../../src/core/types.js';

interface BlockSpec {
  kind: BlockKind;
  seqs: number[];
  tokens?: number;
  tier?: number;
  /** standing 分组键（§4.1 派生）；缺省 = 表外，按 protect-all 处理。 */
  standingKey?: string;
}

function makeSnap(specs: BlockSpec[]): Snapshot {
  const surfaceBlocks = specs.map((s, i) => ({
    id: `b${i}` as SurfaceBlockId,
    kind: s.kind,
    seqs: [...s.seqs],
    tokens: s.tokens ?? 100,
    tier: s.tier ?? 0,
    ...(s.standingKey !== undefined ? { standingKey: s.standingKey } : {}),
  }));
  const historyBlocks = surfaceBlocks.map((b, i) => ({ ...b, id: `h${i}` as `h${number}`, shadowed: false }));
  return {
    generation: 0,
    surfaceBlocks,
    historyBlocks,
    bridge: new Map(surfaceBlocks.map((b, i) => [b.id, [historyBlocks[i].id]])),
    meter: { stepTokens: mintStepTokens(surfaceBlocks.reduce((sum, b) => sum + b.tokens, 0)) },
    lock: {},
    openTurn: null,
    counts: { modelStepsCompleted: 0, compressCompleted: 0, nativeCompressCompleted: 0, toolCalls: {} },
    compressTransactions: [],
  };
}

const cfg = (patch: Partial<PluginConfig> = {}): PluginConfig => ({
  ...DEFAULT_PLUGIN_CONFIG,
  preserveRecentBlocks: 3,
  ...patch,
});

/**
 * 六块面（非检查点、非 standing 序列 = b0,b1,b2,b3,b5，C=5）：
 * b0 user · b1 assistant · b2 user · b3 checkpoint(tier1) · b4 user · b5 assistant
 */
function mixedSnap(): Snapshot {
  return makeSnap([
    { kind: 'user', seqs: [1] },
    { kind: 'assistant', seqs: [2, 3] },
    { kind: 'user', seqs: [4] },
    { kind: 'checkpoint', seqs: [5], tier: 1 },
    { kind: 'user', seqs: [6] },
    { kind: 'assistant', seqs: [7, 8] },
  ]);
}

describe('classifyProtection（B3 硬/软分级）', () => {
  it('硬保护 = 全部 standing + 最新检查点；软保护 = 最近 K 个非检查点非 standing 块', () => {
    const snap = makeSnap([
      { kind: 'standing', seqs: [1] },
      { kind: 'user', seqs: [2] },
      { kind: 'checkpoint', seqs: [3], tier: 1 },
      { kind: 'user', seqs: [4] },
      { kind: 'assistant', seqs: [5, 6] },
      { kind: 'user', seqs: [7] },
    ]);
    const tiers = classifyProtection(snap, cfg({ preserveRecentBlocks: 2 }));
    expect([...tiers.hard].sort()).toEqual(['b0', 'b2']); // standing + 最新检查点
    expect([...tiers.soft].sort()).toEqual(['b4', 'b5']); // 最近 2 个非检查点非 standing
  });

  it('waitFor = K − rank + 1：最近的块要等最久（K=3、C=5 时为 3/2/1）', () => {
    const tiers = classifyProtection(mixedSnap(), cfg({ preserveRecentBlocks: 3 }));
    // 非检查点序列 = b0,b1,b2,b4,b5（C=5）；软区 rank1=b5、rank2=b4、rank3=b2
    expect(tiers.waitFor.get('b5' as SurfaceBlockId)).toBe(3);
    expect(tiers.waitFor.get('b4' as SurfaceBlockId)).toBe(2);
    expect(tiers.waitFor.get('b2' as SurfaceBlockId)).toBe(1);
    expect(tiers.waitFor.has('b1' as SurfaceBlockId)).toBe(false); // 已出尾区
  });

  it('软块每新增一个非检查点块就前移一格：K=3 时 rank3 的块只差 1 个块解除保护', () => {
    const snap = makeSnap([
      { kind: 'user', seqs: [1] },
      { kind: 'user', seqs: [2] },
      { kind: 'user', seqs: [3] },
      { kind: 'user', seqs: [4] },
    ]);
    const tiers = classifyProtection(snap, cfg({ preserveRecentBlocks: 3 }));
    expect(tiers.soft.has('b0' as SurfaceBlockId)).toBe(false);
    expect(tiers.waitFor.get('b1' as SurfaceBlockId)).toBe(1);
  });

  it('preserveRecentBlocks=0：软集为空，只剩硬保护', () => {
    const tiers = classifyProtection(mixedSnap(), cfg({ preserveRecentBlocks: 0 }));
    expect(tiers.soft.size).toBe(0);
    expect(tiers.waitFor.size).toBe(0);
    expect([...tiers.hard]).toEqual(['b3']); // 最新检查点
  });

  it('检查点不占 K 名额：软区跨过检查点继续向前取', () => {
    const snap = makeSnap([
      { kind: 'user', seqs: [1] },
      { kind: 'assistant', seqs: [2] },
      { kind: 'checkpoint', seqs: [3], tier: 1 },
      { kind: 'checkpoint', seqs: [4], tier: 2 },
      { kind: 'user', seqs: [5] },
    ]);
    const tiers = classifyProtection(snap, cfg({ preserveRecentBlocks: 3 }));
    expect([...tiers.soft].sort()).toEqual(['b0', 'b1', 'b4']);
    expect([...tiers.hard]).toEqual(['b3']); // 只有最新检查点硬保护，较早检查点 b2 可压
  });

  it('computeProtectedBlocks 仍等于 hard ∪ soft（调用面与既有断言不破）', () => {
    for (const patch of [{ preserveRecentBlocks: 0 }, { preserveRecentBlocks: 1 }, { preserveRecentBlocks: 3 }]) {
      const snap = mixedSnap();
      const config = cfg(patch);
      const tiers = classifyProtection(snap, config);
      const union = new Set<SurfaceBlockId>([...tiers.hard, ...tiers.soft]);
      expect([...computeProtectedBlocks(snap, config)].sort()).toEqual([...union].sort());
    }
  });
});

/**
 * standing 保护分级（standing 分级设计 §4.4，测试矩阵 1–5、11）：`latest-only`
 * 键只保表面最后一块，被取代的旧块转可压但**仍不占最近-K 名额**；`protect-all`
 * 键（含表外、含缺键）全部恒保。`hard` 是唯一派生点，union 面零改动。
 */
describe('classifyProtection：按 standing key 分级（§4.4）', () => {
  const snapKey = (key: string | undefined, seqs: number[]): BlockSpec =>
    ({ kind: 'standing', seqs, ...(key !== undefined ? { standingKey: key } : {}) });

  it('矩阵 1：runtime-context:snapshot 两块 → 旧块可压、最新块硬保护', () => {
    const snap = makeSnap([
      snapKey('runtime-context:snapshot', [1]),
      { kind: 'user', seqs: [2] },
      snapKey('runtime-context:snapshot', [3]),
    ]);
    const tiers = classifyProtection(snap, cfg({ preserveRecentBlocks: 0 }));
    expect([...tiers.hard]).toEqual(['b2']);
    expect(tiers.soft.has('b0' as SurfaceBlockId)).toBe(false); // standing 仍不占 K
    expect(computeProtectedBlocks(snap, cfg({ preserveRecentBlocks: 0 })).has('b0' as SurfaceBlockId))
      .toBe(false);
  });

  it('矩阵 2：三块 → 仅最后一块硬保护；重算不缓存（块号漂移后仍只保最后一块）', () => {
    const specs: BlockSpec[] = [
      snapKey('runtime-context:snapshot', [1]),
      snapKey('runtime-context:snapshot', [2]),
      { kind: 'user', seqs: [3] },
      snapKey('runtime-context:snapshot', [4]),
    ];
    expect([...classifyProtection(makeSnap(specs), cfg()).hard]).toEqual(['b3']);
    // 压掉 b0 后块号整体前移一格：派生点必须按当次快照重算
    const drifted = makeSnap(specs.slice(1));
    expect([...classifyProtection(drifted, cfg()).hard]).toEqual(['b2']);
  });

  it('矩阵 3：skill-catalog:catalog 两块 → 同规则（只保最新）', () => {
    const snap = makeSnap([
      snapKey('skill-catalog:catalog', [1]),
      { kind: 'assistant', seqs: [2, 3] },
      snapKey('skill-catalog:catalog', [4]),
    ]);
    expect([...classifyProtection(snap, cfg({ preserveRecentBlocks: 0 })).hard]).toEqual(['b2']);
  });

  it('矩阵 4：某 latest-only 键只有一块 → 该块硬保护（唯一块不得被当可压）', () => {
    const snap = makeSnap([
      snapKey('runtime-context:snapshot', [1]),
      snapKey('skill-catalog:catalog', [2]),
      { kind: 'user', seqs: [3] },
    ]);
    expect([...classifyProtection(snap, cfg({ preserveRecentBlocks: 0 })).hard].sort())
      .toEqual(['b0', 'b1']);
  });

  it('矩阵 5：agent-instructions baseline/delta 各两块 → 全部硬保护（首版不放开）', () => {
    const snap = makeSnap([
      snapKey('agent-instructions:baseline', [1]),
      snapKey('agent-instructions:baseline', [2]),
      snapKey('agent-instructions:delta', [3]),
      snapKey('agent-instructions:delta', [4]),
      { kind: 'user', seqs: [5] },
    ]);
    expect([...classifyProtection(snap, cfg({ preserveRecentBlocks: 0 })).hard].sort())
      .toEqual(['b0', 'b1', 'b2', 'b3']);
  });

  it('矩阵 6：无 form 形态（runtime-context:unknown）与未登记 form 并列 → 各自全保，不抢 snapshot 名额', () => {
    const snap = makeSnap([
      snapKey('runtime-context:unknown', [1]),
      snapKey('runtime-context:notice', [2]),
      snapKey('runtime-context:snapshot', [3]),
      snapKey('runtime-context:snapshot', [4]),
    ]);
    expect([...classifyProtection(snap, cfg({ preserveRecentBlocks: 0 })).hard].sort())
      .toEqual(['b0', 'b1', 'b3']);
  });

  it('矩阵 7：表外键与缺键 standing 块 → 全保（fail-closed）', () => {
    const snap = makeSnap([
      snapKey('method-x:whatever', [1]),
      snapKey(undefined, [2]),
      snapKey('runtime-context:snapshot', [3]),
      snapKey('runtime-context:snapshot', [4]),
    ]);
    expect([...classifyProtection(snap, cfg({ preserveRecentBlocks: 0 })).hard].sort())
      .toEqual(['b0', 'b1', 'b3']);
  });

  it('矩阵 11：被取代块落在尾区也无任何保护；最新 standing 与最新检查点相邻两种顺序互不影响', () => {
    const tail = makeSnap([
      { kind: 'user', seqs: [1] },
      snapKey('runtime-context:snapshot', [2]),
      snapKey('runtime-context:snapshot', [3]),
      { kind: 'user', seqs: [4] },
    ]);
    const tiers = classifyProtection(tail, cfg({ preserveRecentBlocks: 3 }));
    expect(tiers.hard.has('b1' as SurfaceBlockId)).toBe(false); // 被取代块不因在尾区而受保护
    expect(tiers.soft.has('b1' as SurfaceBlockId)).toBe(false); // 也不占 K 名额

    const keyThenCk = makeSnap([
      { kind: 'user', seqs: [1] },
      snapKey('runtime-context:snapshot', [2]),
      snapKey('runtime-context:snapshot', [3]),
      { kind: 'checkpoint', seqs: [4], tier: 1 },
    ]);
    expect([...classifyProtection(keyThenCk, cfg({ preserveRecentBlocks: 1 })).hard].sort())
      .toEqual(['b2', 'b3']);

    const ckThenKey = makeSnap([
      { kind: 'user', seqs: [1] },
      { kind: 'checkpoint', seqs: [2], tier: 1 },
      snapKey('runtime-context:snapshot', [3]),
      snapKey('runtime-context:snapshot', [4]),
    ]);
    const tiers2 = classifyProtection(ckThenKey, cfg({ preserveRecentBlocks: 1 }));
    expect([...tiers2.hard].sort()).toEqual(['b1', 'b3']);
    // 非检查点非 standing 序列只有 b0：K=1 → soft，waitFor = K − rank + 1 = 1
    expect([...tiers2.soft]).toEqual(['b0']);
    expect(tiers2.waitFor.get('b0' as SurfaceBlockId)).toBe(1);
  });
});
