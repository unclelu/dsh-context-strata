/**
 * 红测 — 校验门管线（注册表驱动，九门）。
 *
 * 每门一正一负（≥18 例），逐门要点：
 * - 边缘平衡：截断配对拒 / 完整配对放；toolPairingBalanced* 抛错在门内捕获不穿透
 * - 受保护节点：node0 不可构造（块表不含 node0）且 user/developer 显式包含放行
 * - 区间自洽：重叠 / 重复 / from>to 拒，相邻不重叠放行
 * - 事务锁：active 拒（LOCKED）且 orphan 检出码正确（ORPHAN_START）；同存时 active 主码
 * - 尾区保护：触尾区拒；检查点密集区不误挡但最新检查点仍受保护
 * - 摘要成色：低于公式下限拒；高于源量只警告不拒（独立 warnings 通道，不混入 failures）
 * - 配对完整：无主 tool-result 拒（快照代理信号见 gates.ts 头注定案）
 * - 引用新鲜度：过期块号拒并附新鲜块表
 * - 未知节点：unknown 节点拒
 * 多区间一次校验：failures 按 rangeIndex 聚合、单区间多门失败全报（不短路）。
 *
 * 全部用真实 reducer/snapshot 或手工 Snapshot 构造（零宿主 import）。
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_PLUGIN_CONFIG, resolveGrowthMeasurement, type PluginConfig } from '../../src/config.js';
import {
  SUMMARY_FLOOR_RATE,
  SUMMARY_WARNING_RATE,
  GATES,
  MIN_SUMMARY_CHARS,
  SOURCE_CHARS_PER_TOKEN,
  formatFreshBlockTable,
  runGates,
  summaryFloorChars,
  type GateId,
  type RunGatesResult,
} from '../../src/core/gates.js';
import {
  toolPairingBalancedAfter,
  toolPairingBalancedBefore,
} from '../../src/core/assessment.js';
import { reduceEvents } from '../../src/core/projection.js';
import { buildSnapshot } from '../../src/core/snapshot.js';
import type {
  BlockKind,
  CompressRangeInput,
  LockState,
  Snapshot,
  SurfaceBlockId,
} from '../../src/core/types.js';
import {
  SUMMARY_FLOOR_RATE as SUMMARY_FLOOR_RATE_FROM_TYPES,
  SUMMARY_WARNING_RATE as SUMMARY_WARNING_RATE_FROM_TYPES,
  MIN_SUMMARY_CHARS as MIN_SUMMARY_CHARS_FROM_TYPES,
  SOURCE_CHARS_PER_TOKEN as SOURCE_CHARS_PER_TOKEN_FROM_TYPES,
  mintStepTokens,
  summaryFloorChars as summaryFloorCharsFromTypes,
} from '../../src/core/types.js';
import {
  makeAssistant,
  makeSystem,
  makeToolResult,
  makeUser,
} from '../fixtures/fake-events.js';

const cfg = (patch: Partial<PluginConfig> = {}): PluginConfig => ({
  ...DEFAULT_PLUGIN_CONFIG,
  preserveRecentBlocks: 1,
  ...patch,
});

/** 八键形态等价字面量（照 `src/config.ts` 现行 `DEFAULT_PLUGIN_CONFIG` 结构；本文件本地定义，不借他测件）。 */
const BASE: PluginConfig = {
  enabled: true,
  growthTokens: 50000,
  emergencyPct: 0.95,
  preserveRecentBlocks: 3,
  nudgeCooldownSteps: 5,
  deferThreshold: 3,
  maxDeferBackoff: 8,
  promptLocale: 'auto',
};

interface BlockSpec {
  id?: string;
  kind: string;
  seqs: number[];
  tokens?: number;
  tier?: number;
  /** standing 分组键；缺省 = 表外，protect-all。 */
  standingKey?: string;
}

function makeSnap(specs: BlockSpec[], lock: LockState = {}): Snapshot {
  const surfaceBlocks = specs.map((s, i) => ({
    id: (s.id ?? `b${i}`) as SurfaceBlockId,
    kind: s.kind as BlockKind,
    seqs: [...s.seqs],
    tokens: s.tokens ?? 100,
    tier: s.tier ?? 0,
    ...(s.standingKey !== undefined ? { standingKey: s.standingKey } : {}),
  }));
  const historyBlocks = specs.map((s, i) => ({
    id: `h${i}` as `h${number}`,
    kind: s.kind as BlockKind,
    seqs: [...s.seqs],
    tokens: s.tokens ?? 100,
    tier: s.tier ?? 0,
    shadowed: false,
  }));
  const bridge = new Map(surfaceBlocks.map((b, i) => [b.id, [historyBlocks[i].id]]));
  return {
    generation: 0,
    surfaceBlocks,
    historyBlocks,
    bridge,
    meter: { stepTokens: mintStepTokens(surfaceBlocks.reduce((sum, b) => sum + b.tokens, 0)) },
    lock,
    openTurn: null,
    counts: { modelStepsCompleted: 0, compressCompleted: 0, nativeCompressCompleted: 0, toolCalls: {} },
    compressTransactions: [],
  };
}

/** 标准面：b0 user / b1 assistant(+tool-result) / b2 user / b3 assistant / b4 user(尾区，preserve=1) */
function cleanSnap(lock: LockState = {}): Snapshot {
  return makeSnap([
    { kind: 'user', seqs: [1] },
    { kind: 'assistant', seqs: [2, 3] },
    { kind: 'user', seqs: [4] },
    { kind: 'assistant', seqs: [5] },
    { kind: 'user', seqs: [6] },
  ], lock);
}

const range = (from: string, to: string, summary = 's'.repeat(200)): CompressRangeInput => ({
  fromBlock: from as SurfaceBlockId,
  toBlock: to as SurfaceBlockId,
  summary,
});

type Failure = { rangeIndex: number; gate: GateId; result: { code: string; detail: string; retryable: boolean } };

function failuresOf(r: RunGatesResult): Failure[] {
  return r.ok ? [] : (r.failures as Failure[]);
}
const gateCodes = (r: RunGatesResult, gate: GateId): string[] =>
  failuresOf(r).filter((f) => f.gate === gate).map((f) => f.result.code);

describe('GATES registry (注册表驱动)', () => {
  it('有序注册九门，每门带 run 函数', () => {
    expect(GATES.map((g) => g.id)).toEqual(['edge-pairing', 'protected-node', 'range-coherence', 'transaction-lock', 'tail-protection', 'summary-quality', 'pairing-completeness', 'reference-freshness', 'unknown-block']);
    for (const g of GATES) expect(typeof g.run).toBe('function');
  });
});

describe('边缘平衡', () => {
  it('完整配对放行：assistant 块含其 tool-result，区间覆盖整块', () => {
    const r = runGates(cleanSnap(), [range('b0', 'b1')], cfg());
    expect(r.ok).toBe(true);
    expect(gateCodes(r, 'edge-pairing')).toEqual([]);
  });

  it('截断配对拒绝：区间起点落在无主 tool-result 代理块（其 call 不在区间内）', () => {
    const snap = makeSnap([
      { kind: 'user', seqs: [1] },
      { kind: 'unknown', seqs: [2] }, // 无主 tool-result 的快照代理信号（前面是 user 非 assistant）
      { kind: 'user', seqs: [3] },
      { kind: 'user', seqs: [4] },
    ]);
    const r = runGates(snap, [range('b1', 'b2')], cfg());
    expect(r.ok).toBe(false);
    expect(gateCodes(r, 'edge-pairing')).toContain('PAIRING_TRUNCATED');
  });

  it('toolPairingBalanced* 抛错（seq 不在 surface / 重复）在门内捕获映射，不穿透', () => {
    // 手工损坏快照：seq 3 在 b1 与 b2 重复出现 → 边缘 seq 计数不为恰一次，助手函数抛错
    const snap = makeSnap([
      { kind: 'user', seqs: [1] },
      { kind: 'assistant', seqs: [2, 3] },
      { kind: 'user', seqs: [3] },
      { kind: 'user', seqs: [4] },
      { kind: 'user', seqs: [5] },
    ]);
    let r: RunGatesResult | undefined;
    expect(() => { r = runGates(snap, [range('b0', 'b1')], cfg()); }).not.toThrow();
    expect(r?.ok).toBe(false);
    expect(gateCodes(r as RunGatesResult, 'edge-pairing')).toContain('PAIRING_CHECK_FAILED');
  });

  it('助手函数直测：seq 不在 surface 时抛错；Before/After 对配对两侧的判定', () => {
    const blocks = cleanSnap().surfaceBlocks;
    expect(() => toolPairingBalancedBefore(999, blocks)).toThrow(/not on surface/);
    expect(() => toolPairingBalancedAfter(999, blocks)).toThrow(/not on surface/);
    expect(toolPairingBalancedBefore(3, blocks)).toBe(false); // tool-result，其 call(seq2)在起点之前
    expect(toolPairingBalancedAfter(2, blocks)).toBe(false); // caller，其 tool-result(seq3)在终点之后
    expect(toolPairingBalancedBefore(2, blocks)).toBe(true);
    expect(toolPairingBalancedAfter(3, blocks)).toBe(true);
  });

  it('镜像盲区锁定：单 seq assistant 块 After 现行返回 true，与宿主在途 call 计数分歧', () => {
    const blocks = makeSnap([
      { kind: 'assistant', seqs: [2] },
      { kind: 'user', seqs: [3] },
    ]).surfaceBlocks;
    // 宿主 fold 按累计计数（calls−results）：该 caller 未答时 inProgress>0 → After=false。
    // Snapshot 丢失 tool-call 计数，本镜像 blockSeqCount===1 时返回 true——假设域外
    // 的已知分歧（仅 calls==results 闭合配对内等价），回归锁在此留痕，待根治议题
    // （Snapshot 保留逐 seq nodeKind／tool-call 计数）落地后改判 false。
    expect(toolPairingBalancedAfter(2, blocks)).toBe(true);
    expect(toolPairingBalancedBefore(2, blocks)).toBe(true);
  });
});

describe('受保护节点（node0 system 头节点）', () => {
  it('node0 不可构造：真实快照块表不含 system 头节点，首块即可压', () => {
    const snap = buildSnapshot(reduceEvents([
      makeSystem(0, 'sys-head'),
      makeUser(1, 'u'.repeat(64)),
      makeAssistant(2, 'a'.repeat(64)),
      makeUser(3, 'u'.repeat(64)),
      makeUser(4, 'u'.repeat(64)),
    ]), { stepTokens: mintStepTokens(100) });
    // 结构性保证：node0 system 已豁免出块表，b0 就是 seq1 的 user 块
    expect(snap.surfaceBlocks[0]).toMatchObject({ id: 'b0', kind: 'user', seqs: [1] });
    expect(snap.surfaceBlocks.some((b) => b.kind === 'system' as BlockKind)).toBe(false);
    const r = runGates(snap, [range('b0', 'b1')], cfg());
    expect(r.ok).toBe(true);
    expect(gateCodes(r, 'protected-node')).toEqual([]);
  });

  it('user/developer 显式包含时放行（不再整类拒绝，受保护节点门更正口径）', () => {
    const snap = makeSnap([
      { kind: 'user', seqs: [1] },
      { kind: 'developer', seqs: [2] },
      { kind: 'user', seqs: [3] },
      { kind: 'user', seqs: [4] },
    ]);
    const r = runGates(snap, [range('b0', 'b1')], cfg());
    expect(r.ok).toBe(true);
    expect(gateCodes(r, 'protected-node')).toEqual([]);
  });

  it('手工损坏快照含 system 块时 fail-closed 拒（PROTECTED_NODE）', () => {
    const snap = makeSnap([
      { kind: 'system', seqs: [0] },
      { kind: 'user', seqs: [1] },
      { kind: 'user', seqs: [2] },
      { kind: 'user', seqs: [3] },
    ]);
    const r = runGates(snap, [range('b0', 'b1')], cfg());
    expect(r.ok).toBe(false);
    expect(gateCodes(r, 'protected-node')).toContain('PROTECTED_NODE');
  });
});

describe('区间自洽', () => {
  it('相邻不重叠区间放行', () => {
    const r = runGates(cleanSnap(), [range('b0', 'b0', 's'.repeat(100)), range('b1', 'b2', 's'.repeat(100))], cfg());
    expect(r.ok).toBe(true);
  });

  it('重叠区间拒：报在后出现的 rangeIndex', () => {
    const r = runGates(cleanSnap(), [range('b0', 'b1'), range('b1', 'b2')], cfg());
    expect(r.ok).toBe(false);
    const f = failuresOf(r).filter((x) => x.gate === 'range-coherence');
    expect(f).toHaveLength(1);
    expect(f[0].rangeIndex).toBe(1);
    expect(f[0].result.code).toBe('RANGE_OVERLAP');
  });

  it('重复区间拒（同起同止）', () => {
    const r = runGates(cleanSnap(), [range('b0', 'b1'), range('b0', 'b1')], cfg());
    expect(gateCodes(r, 'range-coherence')).toContain('RANGE_OVERLAP');
    expect(failuresOf(r).find((x) => x.gate === 'range-coherence')?.rangeIndex).toBe(1);
  });

  it('from>to 拒（RANGE_INVERTED）', () => {
    const r = runGates(cleanSnap(), [range('b2', 'b0', 's'.repeat(100))], cfg());
    expect(r.ok).toBe(false);
    expect(gateCodes(r, 'range-coherence')).toContain('RANGE_INVERTED');
  });
});

describe('事务锁与 orphan', () => {
  it('无锁放行', () => {
    expect(runGates(cleanSnap(), [range('b0', 'b1')], cfg()).ok).toBe(true);
  });

  it('active 在途事务拒：LOCKED 附 compactionId，可重试（与 adapter 锁门口径一致）', () => {
    const snap = cleanSnap({ active: { compactionId: 'compaction-active', seq: 9 } });
    const r = runGates(snap, [range('b0', 'b1')], cfg());
    expect(r.ok).toBe(false);
    const f = failuresOf(r).filter((x) => x.gate === 'transaction-lock');
    expect(f).toHaveLength(1);
    expect(f[0].result).toMatchObject({ code: 'LOCKED', retryable: true });
    expect(f[0].result.detail).toContain('compaction-active');
  });

  it('仅 orphanStart 拒：ORPHAN_START 码、不可重试（等宿主清理，不自补 end-seed）', () => {
    const snap = cleanSnap({ orphanStart: { compactionId: 'compaction-orphan', seq: 7 } });
    const r = runGates(snap, [range('b0', 'b1')], cfg());
    const f = failuresOf(r).filter((x) => x.gate === 'transaction-lock');
    expect(f).toHaveLength(1);
    expect(f[0].result).toMatchObject({ code: 'ORPHAN_START', retryable: false });
    expect(f[0].result.detail).toContain('compaction-orphan');
  });

  it('active 与 orphan 同存：主码 LOCKED（登记优先级），orphan 信息附在 detail', () => {
    const snap = cleanSnap({
      active: { compactionId: 'compaction-active', seq: 9 },
      orphanStart: { compactionId: 'compaction-orphan', seq: 7 },
    });
    const r = runGates(snap, [range('b0', 'b1')], cfg());
    const f = failuresOf(r).filter((x) => x.gate === 'transaction-lock');
    expect(f).toHaveLength(1);
    expect(f[0].result.code).toBe('LOCKED');
    expect(f[0].result.detail).toContain('compaction-active');
    expect(f[0].result.detail).toContain('compaction-orphan');
    expect(f[0].result.detail).toContain('(ORPHAN_START)');
  });

  it('多区间同锁：事务锁门按区间逐个重复报（同锁多区间各报一次）', () => {
    const snap = cleanSnap({ active: { compactionId: 'compaction-active', seq: 9 } });
    const r = runGates(snap, [range('b0', 'b0', 's'.repeat(100)), range('b1', 'b2', 's'.repeat(100))], cfg());
    expect(r.ok).toBe(false);
    const f = failuresOf(r).filter((x) => x.gate === 'transaction-lock');
    expect(f.map((x) => x.rangeIndex)).toEqual([0, 1]);
    expect(f.every((x) => x.result.code === 'LOCKED')).toBe(true);
  });
});

describe('尾区保护', () => {
  it('不触尾区放行；触尾区拒（TAIL_PROTECTED）', () => {
    expect(runGates(cleanSnap(), [range('b0', 'b1')], cfg()).ok).toBe(true);
    const r = runGates(cleanSnap(), [range('b3', 'b4')], cfg());
    expect(gateCodes(r, 'tail-protection')).toContain('TAIL_PROTECTED');
  });

  it('检查点密集区不误挡：较早的检查点块可压（检查点不计入 K、仅最新检查点受保护）', () => {
    const snap = makeSnap([
      { kind: 'user', seqs: [1] },
      { kind: 'checkpoint', seqs: [2], tier: 1 },
      { kind: 'checkpoint', seqs: [3], tier: 2 },
      { kind: 'checkpoint', seqs: [4], tier: 3 }, // 最新检查点 → 受保护
      { kind: 'user', seqs: [5] },
      { kind: 'user', seqs: [6] },
      { kind: 'user', seqs: [7] },
    ]);
    const c = cfg({ preserveRecentBlocks: 2 }); // 保护 b6,b5（最近非检查点）+ b3（最新检查点）
    const ok = runGates(snap, [range('b1', 'b2', 's'.repeat(100))], c);
    expect(ok.ok).toBe(true);
    expect(gateCodes(ok, 'tail-protection')).toEqual([]);
  });

  it('最新检查点块仍受保护：含 b3 的区间拒（报 HARD_PROTECTED、不可 force）', () => {
    const snap = makeSnap([
      { kind: 'user', seqs: [1] },
      { kind: 'checkpoint', seqs: [2], tier: 1 },
      { kind: 'checkpoint', seqs: [3], tier: 2 },
      { kind: 'checkpoint', seqs: [4], tier: 3 },
      { kind: 'user', seqs: [5] },
      { kind: 'user', seqs: [6] },
      { kind: 'user', seqs: [7] },
    ]);
    const r = runGates(snap, [range('b2', 'b3', 's'.repeat(100))], cfg({ preserveRecentBlocks: 2 }));
    expect(gateCodes(r, 'tail-protection')).toContain('HARD_PROTECTED');
    const f = failuresOf(r).find((x) => x.gate === 'tail-protection');
    expect(f?.result.retryable).toBe(false);
    expect(f?.result.detail).toContain('b3(seq 4, checkpoint');
  });

  it('尾块为检查点、preserve=1 时前一块 user 仍受保护（检查点不占 K 名额，判别构型）', () => {
    const snap = makeSnap([
      { kind: 'user', seqs: [1] },
      { kind: 'user', seqs: [2] },
      { kind: 'user', seqs: [3] },
      { kind: 'checkpoint', seqs: [4], tier: 1 }, // 尾块且最新检查点
    ]);
    // 保护集 = {最近 1 个非检查点块 b2, 最新检查点 b3}；朴素「最后 1 块」读法只保 b3 会误放行 b2
    expect(gateCodes(runGates(snap, [range('b0', 'b1', 's'.repeat(100))], cfg()), 'tail-protection')).toEqual([]);
    const r = runGates(snap, [range('b2', 'b2', 's'.repeat(100))], cfg());
    expect(gateCodes(r, 'tail-protection')).toContain('TAIL_PROTECTED');
    expect(failuresOf(r).find((x) => x.gate === 'tail-protection')?.result.detail).toContain('b2');
  });

  it('preserve=0 时门层仅保护最新检查点块（非检查点尾块全放行）', () => {
    const snap = makeSnap([
      { kind: 'user', seqs: [1] },
      { kind: 'checkpoint', seqs: [2], tier: 1 },
      { kind: 'checkpoint', seqs: [3], tier: 2 }, // 最新检查点
      { kind: 'user', seqs: [4] },
      { kind: 'user', seqs: [5] },
    ]);
    const c = cfg({ preserveRecentBlocks: 0 });
    expect(runGates(snap, [range('b3', 'b4', 's'.repeat(100))], c).ok).toBe(true);
    expect(runGates(snap, [range('b0', 'b1', 's'.repeat(100))], c).ok).toBe(true);
    const r = runGates(snap, [range('b1', 'b2', 's'.repeat(100))], c);
    expect(gateCodes(r, 'tail-protection')).toContain('HARD_PROTECTED'); // b2 = 最新检查点（归硬保护）
    expect(failuresOf(r).find((x) => x.gate === 'tail-protection')?.result.detail).toContain('b2');
  });

  it('standing 块恒受保护（preserve=0 亦拒）且不占 K 名额', () => {
    const snap = makeSnap([
      { kind: 'standing', seqs: [1] },
      { kind: 'user', seqs: [2] },
      { kind: 'user', seqs: [3] },
    ]);
    const c0 = cfg({ preserveRecentBlocks: 0 });
    expect(runGates(snap, [range('b1', 'b2', 's'.repeat(100))], c0).ok).toBe(true);
    const r = runGates(snap, [range('b0', 'b0', 's'.repeat(100))], c0);
    expect(gateCodes(r, 'tail-protection')).toContain('HARD_PROTECTED'); // standing 属硬保护
    expect(failuresOf(r).find((x) => x.gate === 'tail-protection')?.result.detail).toContain('b0');
    const c1 = cfg({ preserveRecentBlocks: 1 });
    expect(runGates(snap, [range('b1', 'b1', 's'.repeat(100))], c1).ok).toBe(true);
    expect(gateCodes(runGates(snap, [range('b2', 'b2', 's'.repeat(100))], c1), 'tail-protection')).toContain('TAIL_PROTECTED');
  });

  it('standing 在区间中部时整区间拒（尾区保护门 detail 点名 standing 块，硬保护码）', () => {
    const snap = makeSnap([
      { kind: 'user', seqs: [1] },
      { kind: 'standing', seqs: [2] },
      { kind: 'user', seqs: [3] },
    ]);
    const r = runGates(snap, [range('b0', 'b2', 's'.repeat(100))], cfg());
    expect(gateCodes(r, 'tail-protection')).toContain('HARD_PROTECTED');
    expect(failuresOf(r).find((x) => x.gate === 'tail-protection')?.result.detail).toContain('b1');
  });

  it('尾部 standing 不占 K 且多 standing 并存：preserve=1 名额落到其前最近 user，standing 全恒保护', () => {
    const snap = makeSnap([
      { kind: 'user', seqs: [1] },
      { kind: 'standing', seqs: [2] },
      { kind: 'user', seqs: [3] },
      { kind: 'standing', seqs: [4] },
    ]);
    const c1 = cfg({ preserveRecentBlocks: 1 });
    // 保护集 = {全部 standing b1/b3, 最近非检查点非 standing 块 b2}；b0 放行
    expect(runGates(snap, [range('b0', 'b0', 's'.repeat(100))], c1).ok).toBe(true);
    expect(gateCodes(runGates(snap, [range('b2', 'b2', 's'.repeat(100))], c1), 'tail-protection')).toContain('TAIL_PROTECTED');
    expect(gateCodes(runGates(snap, [range('b1', 'b1', 's'.repeat(100))], c1), 'tail-protection')).toContain('HARD_PROTECTED');
    expect(gateCodes(runGates(snap, [range('b3', 'b3', 's'.repeat(100))], c1), 'tail-protection')).toContain('HARD_PROTECTED');
    // preserve=0 时仅全部 standing 受保护，user 块全放行
    const c0 = cfg({ preserveRecentBlocks: 0 });
    expect(runGates(snap, [range('b0', 'b0', 's'.repeat(100)), range('b2', 'b2', 's'.repeat(100))], c0).ok).toBe(true);
  });

  /**
   * standing 分级后的尾区保护交互：被取代块转可压，
   * 但「跨过某键最新块」仍是整区间拒绝——这条无法通过本设计消除，故单列观察。
   */
  it('同区间含某键旧块 + 最新块 → 整区间 HARD_PROTECTED（retryable=false），合法子范围只到旧块', () => {
    const snap = makeSnap([
      { kind: 'standing', seqs: [1], standingKey: 'runtime-context:snapshot' },
      { kind: 'user', seqs: [2] },
      { kind: 'standing', seqs: [3], standingKey: 'runtime-context:snapshot' },
    ]);
    const c0 = cfg({ preserveRecentBlocks: 0 });
    const r = runGates(snap, [range('b0', 'b2', 's'.repeat(300))], c0);
    const g5 = failuresOf(r).find((x) => x.gate === 'tail-protection');
    expect(g5?.result.code).toBe('HARD_PROTECTED');
    expect(g5?.result.retryable).toBe(false);
    expect(g5?.result.detail).toContain('b2');
    // 旧块可压，不出现在违规名单（身份串三形：seq / seq [..] / span ... 都算出现）
    expect(g5?.result.detail).not.toMatch(/b0\((seq|span|no seqs)/);
    expect(g5?.result.detail).toContain('legal sub-ranges: b0..b1');
  });

  it('区间只含被取代块 → 通过；force:true 对被取代块无额外影响（它本就无保护）', () => {
    const snap = makeSnap([
      { kind: 'standing', seqs: [1], standingKey: 'runtime-context:snapshot' },
      { kind: 'user', seqs: [2] },
      { kind: 'standing', seqs: [3], standingKey: 'runtime-context:snapshot' },
    ]);
    const c0 = cfg({ preserveRecentBlocks: 0 });
    expect(runGates(snap, [range('b0', 'b0', 's'.repeat(100))], c0).ok).toBe(true);
    expect(runGates(snap, [{ ...range('b0', 'b0', 's'.repeat(100)), force: true }], c0).ok).toBe(true);
    // 最新块 force 也越不过
    expect(gateCodes(runGates(snap, [{ ...range('b2', 'b2', 's'.repeat(100)), force: true }], c0), 'tail-protection'))
      .toContain('HARD_PROTECTED');
  });

  it('身份面：expectSeq 与区间块身份不一致 → 仍是引用新鲜度门 RANGE_IDENTITY_MISMATCH（被取代块与最新块同规则）', () => {
    const snap = makeSnap([
      { kind: 'standing', seqs: [1], standingKey: 'runtime-context:snapshot' },
      { kind: 'user', seqs: [2] },
      { kind: 'standing', seqs: [3], standingKey: 'runtime-context:snapshot' },
    ]);
    const c0 = cfg({ preserveRecentBlocks: 0 });
    const g8 = (from: string, to: string, expectSeq: number) =>
      gateCodes(runGates(snap, [{ ...range(from, to, 's'.repeat(300)), expectSeq }], c0), 'reference-freshness');
    // 区间只含被取代块、却声称身份是新块 seq → 拒
    expect(g8('b0', 'b0', 3)).toContain('RANGE_IDENTITY_MISMATCH');
    // 区间只含最新块、却声称身份是被取代块 seq → 拒
    expect(g8('b2', 'b2', 1)).toContain('RANGE_IDENTITY_MISMATCH');
    // 身份一致 → 不报引用新鲜度门
    expect(g8('b0', 'b0', 1)).not.toContain('RANGE_IDENTITY_MISMATCH');
  });

  it('文案：硬保护尾句按新口径说明，不再声称 standing 块全不可 force', () => {
    const snap = makeSnap([
      { kind: 'standing', seqs: [1], standingKey: 'runtime-context:snapshot' },
      { kind: 'standing', seqs: [2], standingKey: 'runtime-context:snapshot' },
    ]);
    const detail = failuresOf(runGates(snap, [range('b1', 'b1', 's'.repeat(300))], cfg({ preserveRecentBlocks: 0 })))
      .find((x) => x.gate === 'tail-protection')?.result.detail ?? '';
    expect(detail).toContain('cannot be forced');
    expect(detail).toContain('latest-only');
    expect(detail).not.toContain('standing blocks and the latest checkpoint cannot be forced');
  });
});

describe('两级保护的动作面（尾区保护：硬不可 force、软可 force + waitFor + 合法子范围）', () => {
  /** 五块全 user：C=5，K=3 时软区 = b2(rank3,wait1)、b3(rank2,wait2)、b4(rank1,wait3)。 */
  const fiveUsers = (): Snapshot =>
    makeSnap([1, 2, 3, 4, 5].map((seq) => ({ kind: 'user', seqs: [seq] })));

  it('软保护默认拒 TAIL_PROTECTED（retryable、逐块身份、waitFor 区间、force 提示），force:true 放行', () => {
    const c = cfg({ preserveRecentBlocks: 3 });
    const r = runGates(fiveUsers(), [range('b2', 'b3')], c);
    const f = failuresOf(r).find((x) => x.gate === 'tail-protection');
    expect(f?.result.code).toBe('TAIL_PROTECTED');
    expect(f?.result.retryable).toBe(true);
    expect(f?.result.detail).toContain('b2(seq 3, user, 100 tokens)');
    expect(f?.result.detail).toContain('b3(seq 4, user, 100 tokens)');
    expect(f?.result.detail).toContain('needs 1..2 more non-checkpoint block(s)');
    expect(f?.result.detail).toContain('force:true');
    const forced = runGates(fiveUsers(), [{ ...range('b2', 'b3'), force: true }], c);
    expect(gateCodes(forced, 'tail-protection')).toEqual([]);
    expect(forced.ok).toBe(true);
  });

  it('force 越不过硬保护：standing 仍 HARD_PROTECTED（retryable=false，消息明说不可 force）', () => {
    const snap = makeSnap([
      { kind: 'user', seqs: [1] },
      { kind: 'standing', seqs: [2] },
      { kind: 'user', seqs: [3] },
    ]);
    const r = runGates(snap, [{ ...range('b1', 'b1'), force: true }], cfg({ preserveRecentBlocks: 0 }));
    const f = failuresOf(r).find((x) => x.gate === 'tail-protection');
    expect(f?.result.code).toBe('HARD_PROTECTED');
    expect(f?.result.retryable).toBe(false);
    expect(f?.result.detail).toContain('b1(seq 2, standing, 100 tokens)');
    expect(f?.result.detail).toContain('cannot be forced');
  });

  it('waitFor 可执行：追加相应数量的非检查点块后同一块放行', () => {
    const c = cfg({ preserveRecentBlocks: 3 });
    expect(gateCodes(runGates(fiveUsers(), [range('b2', 'b2')], c), 'tail-protection')).toContain('TAIL_PROTECTED');
    const after = makeSnap([1, 2, 3, 4, 5, 6].map((seq) => ({ kind: 'user', seqs: [seq] })));
    expect(runGates(after, [range('b2', 'b2')], c).ok).toBe(true);
    // 再追加一个块后仍放行（保护窗只前移，不回卷）
    const later = makeSnap([1, 2, 3, 4, 5, 6, 7].map((seq) => ({ kind: 'user', seqs: [seq] })));
    expect(runGates(later, [range('b2', 'b2')], c).ok).toBe(true);
  });

  it('合法子范围：部分受阻时列出可压段；全受阻时不给假建议', () => {
    const snap = makeSnap([
      { kind: 'user', seqs: [1] },
      { kind: 'standing', seqs: [2] },
      { kind: 'user', seqs: [3] },
      { kind: 'user', seqs: [4] },
    ]);
    const c = cfg({ preserveRecentBlocks: 1 }); // 软区 = b3（最近 1 个非检查点非 standing）
    const partial = runGates(snap, [range('b0', 'b3')], c);
    const detail = failuresOf(partial).find((x) => x.gate === 'tail-protection')?.result.detail ?? '';
    expect(detail).toContain('legal sub-ranges: b0, b2');
    const allBlocked = runGates(snap, [range('b3', 'b3')], c);
    const allBlockedDetail = failuresOf(allBlocked).find((x) => x.gate === 'tail-protection')?.result.detail ?? '';
    expect(allBlockedDetail).toContain('no legal sub-range inside this range');
    expect(allBlockedDetail).not.toContain('legal sub-ranges:');
  });
});

describe('引用新鲜度门的身份校验（expectSeq 与解析结果对账）', () => {
  const fiveUsers = (): Snapshot =>
    makeSnap([1, 2, 3, 4, 5].map((seq) => ({ kind: 'user', seqs: [seq] })));
  const c = cfg({ preserveRecentBlocks: 0 });

  it('expectSeq 落在解析块 seq 并集内放行（未给时同样放行，既有行为零变化）', () => {
    expect(runGates(fiveUsers(), [{ ...range('b1', 'b2'), expectSeq: 3 }], c).ok).toBe(true);
    expect(gateCodes(runGates(fiveUsers(), [range('b1', 'b2')], c), 'reference-freshness')).toEqual([]);
  });

  it('expectSeq 不在范围内 → RANGE_IDENTITY_MISMATCH（retryable），detail 回显实际块身份', () => {
    const r = runGates(fiveUsers(), [{ ...range('b1', 'b2'), expectSeq: 9 }], c);
    const f = failuresOf(r).find((x) => x.gate === 'reference-freshness');
    expect(f?.result.code).toBe('RANGE_IDENTITY_MISMATCH');
    expect(f?.result.retryable).toBe(true);
    expect(f?.result.detail).toContain('expectSeq 9');
    expect(f?.result.detail).toContain('resolved range b1..b2(span 2..3 nodes=2, 200 tokens, 2 blocks)');
    expect(f?.result.detail).toContain('b1(seq 2, user, 100 tokens)');
    expect(f?.result.detail).toContain('b2(seq 3, user, 100 tokens)');
  });

  it('断言句只说「不是任一解析块的节点 seq」，不再声称「不在范围内」（跨度含非节点事件）', () => {
    const detail = failuresOf(runGates(fiveUsers(), [{ ...range('b1', 'b2'), expectSeq: 9 }], c))
      .find((x) => x.gate === 'reference-freshness')?.result.detail ?? '';
    expect(detail).toContain('is not a node seq of any resolved block');
    expect(detail).not.toContain('is not inside');
  });

  it('块内节点稀疏时回显集合：不接受被跨度圈进来的 90', () => {
    const snap = makeSnap([
      { kind: 'user', seqs: [80] },
      { kind: 'assistant', seqs: [89, 91] },
    ]);
    const detail = failuresOf(runGates(snap, [{ ...range('b1', 'b1'), expectSeq: 90 }], c))
      .find((x) => x.gate === 'reference-freshness')?.result.detail ?? '';
    expect(detail).toContain('expectSeq 90 is not a node seq of any resolved block');
    expect(detail).toContain('b1(seq [89,91], assistant, 100 tokens)');
    expect(detail).not.toContain('89..91');
  });

  it('24 块大区间：范围计数与逐块身份齐给（真实拒收形态同量级）', () => {
    const snap = makeSnap(
      Array.from({ length: 24 }, (_, i) => ({ kind: 'user' as const, seqs: [i + 1] })),
    );
    const detail = failuresOf(runGates(snap, [{ ...range('b0', 'b23'), expectSeq: 99 }], c))
      .find((x) => x.gate === 'reference-freshness')?.result.detail ?? '';
    expect(detail).toContain('resolved range b0..b23(span 1..24 nodes=24, 2400 tokens, 24 blocks)');
    expect(detail.split(' tokens)').length - 1).toBe(24);
  });

  it('不可解析区间只报 STALE_REF，不叠报身份不一致', () => {
    const r = runGates(fiveUsers(), [{ ...range('b9', 'b9'), expectSeq: 1 }], c);
    expect(gateCodes(r, 'reference-freshness')).toEqual(['STALE_REF']);
  });
});

describe('摘要成色', () => {
  it('summaryFloorChars 纯函数（types 单源、gates re-export 同一引用）：0→50、2500→100、83797→3352', () => {
    expect(summaryFloorCharsFromTypes(0)).toBe(50);
    expect(summaryFloorCharsFromTypes(2500)).toBe(100);
    expect(summaryFloorCharsFromTypes(83797)).toBe(3352);
    expect(summaryFloorChars).toBe(summaryFloorCharsFromTypes);
    expect(SUMMARY_WARNING_RATE).toBe(0.65);
    expect(SUMMARY_WARNING_RATE_FROM_TYPES).toBe(0.65);
    expect(MIN_SUMMARY_CHARS).toBe(MIN_SUMMARY_CHARS_FROM_TYPES);
    expect(SOURCE_CHARS_PER_TOKEN).toBe(SOURCE_CHARS_PER_TOKEN_FROM_TYPES);
    expect(SUMMARY_FLOOR_RATE).toBe(SUMMARY_FLOOR_RATE_FROM_TYPES);
  });

  it('达下限放行且无警告', () => {
    const r = runGates(cleanSnap(), [range('b0', 'b1', 's'.repeat(200))], cfg());
    expect(r.ok).toBe(true);
    expect(r.warnings).toEqual([]);
  });

  it('警告带硬拒下沿（0.65 定格翻面）：源 2500tok 时 floor=100，64 字（0.64<0.65; 旧 60 字同属硬拒区）→ SUMMARY_TOO_SHORT', () => {
    const snap = makeSnap([
      { kind: 'user', seqs: [1], tokens: 2500 },
      { kind: 'user', seqs: [2] },
    ]);
    const r = runGates(snap, [range('b0', 'b0', 's'.repeat(64))], cfg());
    expect(r.ok).toBe(false);
    expect(gateCodes(r, 'summary-quality')).toContain('SUMMARY_TOO_SHORT');
    expect(r.warnings).toEqual([]);
  });

  it('摘要硬拒文案给真实硬拒线、警告线差距和拆分建议（floor=100，64 字）', () => {
    const snap = makeSnap([
      { kind: 'user', seqs: [1], tokens: 2500 },
      { kind: 'user', seqs: [2] },
    ]);
    const r = runGates(snap, [range('b0', 'b0', 's'.repeat(64))], cfg());
    const failure = failuresOf(r).find((f) => f.gate === 'summary-quality');
    expect(failure?.result.code).toBe('SUMMARY_TOO_SHORT');
    expect(failure?.result.detail).toContain('below the hard reject line 65');
    expect(failure?.result.detail).toContain('65% of floor 100');
    expect(failure?.result.detail).toContain('Add at least 1 more character(s) to pass with a warning');
    expect(failure?.result.detail).toContain('or 36 to reach the warning-free floor');
    expect(failure?.result.detail).toContain('alternatively split the range');
  });

  it('警告带放行：源 2500tok 时 floor=100，65 字（恰 0.65）与 99 字 → ok 且恰一条 SUMMARY_NEAR_FLOOR（detail 含摘要长/floor/比值）', () => {
    const snap = makeSnap([
      { kind: 'user', seqs: [1], tokens: 2500 },
      { kind: 'user', seqs: [2] },
    ]);
    for (const [len, ratio] of [[65, '0.65'], [99, '0.99']] as const) {
      const r = runGates(snap, [range('b0', 'b0', 's'.repeat(len))], cfg());
      expect(r.ok).toBe(true);
      expect(r.warnings).toHaveLength(1);
      expect(r.warnings[0]).toMatchObject({ rangeIndex: 0, gate: 'summary-quality', code: 'SUMMARY_NEAR_FLOOR' });
      expect(r.warnings[0].detail).toContain(String(len));
      expect(r.warnings[0].detail).toContain('100');
      expect(r.warnings[0].detail).toContain(ratio);
      expect(r.warnings[0].detail).toContain('below the warning-free floor 100');
      expect(r.warnings[0].detail).toContain('accepted with warning');
    }
  });

  it('恰等于下限放行且无警告', () => {
    const snap = makeSnap([
      { kind: 'user', seqs: [1], tokens: 2500 },
      { kind: 'user', seqs: [2] },
    ]);
    const r = runGates(snap, [range('b0', 'b0', 's'.repeat(100))], cfg());
    expect(r.ok).toBe(true);
    expect(r.warnings).toEqual([]);
  });

  it('绝对下限警告带（翻面现行「49 拒」）：floor=50 时 33 与 49 字警告放行、50 字干净放行', () => {
    // cleanSnap b0=100tok → floor=max(50, ceil(100*4*0.01))=50；0.65*50=32.5
    for (const len of [33, 49]) {
      const r = runGates(cleanSnap(), [range('b0', 'b0', 's'.repeat(len))], cfg());
      expect(r.ok).toBe(true);
      expect(r.warnings).toHaveLength(1);
      expect(r.warnings[0]).toMatchObject({ rangeIndex: 0, gate: 'summary-quality', code: 'SUMMARY_NEAR_FLOOR' });
      expect(r.warnings[0].detail).toContain(String(len));
      expect(r.warnings[0].detail).toContain('50');
    }
    const at = runGates(cleanSnap(), [range('b0', 'b0', 's'.repeat(50))], cfg());
    expect(at.ok).toBe(true);
    expect(at.warnings).toEqual([]);
  });

  it('绝对下限硬拒沿：floor=50 时 32 字（<0.65）与 24 字 → SUMMARY_TOO_SHORT', () => {
    for (const len of [32, 24]) {
      const r = runGates(cleanSnap(), [range('b0', 'b0', 's'.repeat(len))], cfg());
      expect(r.ok).toBe(false);
      expect(gateCodes(r, 'summary-quality')).toContain('SUMMARY_TOO_SHORT');
    }
  });

  it('空摘要与纯空白摘要拒', () => {
    expect(gateCodes(runGates(cleanSnap(), [range('b0', 'b1', '')], cfg()), 'summary-quality'))
      .toContain('SUMMARY_TOO_SHORT');
    expect(gateCodes(runGates(cleanSnap(), [range('b0', 'b1', ' '.repeat(60))], cfg()), 'summary-quality'))
      .toContain('SUMMARY_TOO_SHORT');
  });

  it('高于源文本量只警告不拒：ok=true 且警告在独立 warnings 通道（不混入 failures）', () => {
    const snap = makeSnap([
      { kind: 'user', seqs: [1], tokens: 10 }, // 源 ≈40 字符
      { kind: 'user', seqs: [2] },
    ]);
    const r = runGates(snap, [range('b0', 'b0', 's'.repeat(100))], cfg());
    expect(r.ok).toBe(true);
    expect('failures' in r).toBe(false);
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toMatchObject({ rangeIndex: 0, gate: 'summary-quality', code: 'SUMMARY_LONGER_THAN_SOURCE' });
  });

  it('等于源量不警告（“高于”严格大于）', () => {
    const snap = makeSnap([
      { kind: 'user', seqs: [1], tokens: 25 }, // 源 ≈100 字符
      { kind: 'user', seqs: [2] },
    ]);
    const r = runGates(snap, [range('b0', 'b0', 's'.repeat(100))], cfg());
    expect(r.ok).toBe(true);
    expect(r.warnings).toEqual([]);
  });

  it('警告通道与失败通道分离：整批有失败时警告仍只在 warnings、不升级为失败', () => {
    const snap = makeSnap([
      { kind: 'user', seqs: [1], tokens: 10 },
      { kind: 'user', seqs: [2] },
      { kind: 'user', seqs: [3] },
      { kind: 'user', seqs: [4] },
    ]);
    const r = runGates(snap, [
      range('b0', 'b0', 's'.repeat(100)), // 警告（长于源）
      range('b1', 'b2', 'short'), // 失败（过短）
    ], cfg());
    expect(r.ok).toBe(false);
    const failures = failuresOf(r);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({ rangeIndex: 1, gate: 'summary-quality' });
    expect(failures[0].result.code).toBe('SUMMARY_TOO_SHORT');
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toMatchObject({ rangeIndex: 0, gate: 'summary-quality', code: 'SUMMARY_LONGER_THAN_SOURCE' });
  });
});

describe('配对完整', () => {
  it('配对完整放行（tool-result 已随 assistant 块进入区间）', () => {
    const r = runGates(cleanSnap(), [range('b0', 'b1')], cfg());
    expect(gateCodes(r, 'pairing-completeness')).toEqual([]);
  });

  it('无主 tool-result 拒（ORPHAN_TOOL_RESULT）', () => {
    const snap = makeSnap([
      { kind: 'user', seqs: [1] },
      { kind: 'unknown', seqs: [2] }, // 前块为 user：代理判无主
      { kind: 'user', seqs: [3] },
      { kind: 'user', seqs: [4] },
    ]);
    const r = runGates(snap, [range('b0', 'b2')], cfg());
    expect(gateCodes(r, 'pairing-completeness')).toContain('ORPHAN_TOOL_RESULT');
  });

  it('首块 unknown（无前块）代理判无主：配对完整门拒（无前块分支锁定）', () => {
    const snap = makeSnap([
      { kind: 'unknown', seqs: [1] },
      { kind: 'user', seqs: [2] },
      { kind: 'user', seqs: [3] },
      { kind: 'user', seqs: [4] },
    ]);
    const r = runGates(snap, [range('b0', 'b2')], cfg());
    expect(gateCodes(r, 'pairing-completeness')).toContain('ORPHAN_TOOL_RESULT');
  });

  it('assistant 之后的 unknown 块不误报配对完整门（必为真 unknown 节点——tool-result 会被并入 assistant 块）', () => {
    const snap = makeSnap([
      { kind: 'user', seqs: [1] },
      { kind: 'assistant', seqs: [2] },
      { kind: 'unknown', seqs: [3] },
      { kind: 'user', seqs: [4] },
      { kind: 'user', seqs: [5] },
    ]);
    const r = runGates(snap, [range('b0', 'b3')], cfg());
    expect(gateCodes(r, 'pairing-completeness')).toEqual([]);
    expect(gateCodes(r, 'unknown-block')).toContain('UNKNOWN_BLOCK');
  });
});

describe('引用新鲜度', () => {
  it('新鲜块号放行', () => {
    expect(runGates(cleanSnap(), [range('b0', 'b1')], cfg()).ok).toBe(true);
  });

  it('过期块号拒并附新鲜块表（STALE_REF，detail 含全部现存块号）', () => {
    const r = runGates(cleanSnap(), [range('b99', 'b1')], cfg());
    expect(r.ok).toBe(false);
    const f = failuresOf(r).filter((x) => x.gate === 'reference-freshness');
    expect(f).toHaveLength(1);
    expect(f[0].result.code).toBe('STALE_REF');
    expect(f[0].result.retryable).toBe(true);
    for (const id of ['b0', 'b1', 'b2', 'b3', 'b4']) expect(f[0].result.detail).toContain(id);
    expect(f[0].result.detail).toContain('fresh');
  });

  it('畸形块号拒（非 bN 形态）', () => {
    const r = runGates(cleanSnap(), [range('x1', 'b1')], cfg());
    expect(gateCodes(r, 'reference-freshness')).toContain('STALE_REF');
  });

  it('快照内 id 重复（映射不到唯一 span）拒', () => {
    const snap = makeSnap([
      { id: 'b0', kind: 'user', seqs: [1] },
      { id: 'b0', kind: 'user', seqs: [2] },
      { id: 'b1', kind: 'user', seqs: [3] },
      { id: 'b2', kind: 'user', seqs: [4] },
    ]);
    const r = runGates(snap, [range('b0', 'b1')], cfg());
    expect(gateCodes(r, 'reference-freshness')).toContain('STALE_REF');
  });

  it('空 seqs 块无法映射 span 拒', () => {
    const snap = makeSnap([
      { kind: 'user', seqs: [1] },
      { kind: 'user', seqs: [] },
      { kind: 'user', seqs: [3] },
      { kind: 'user', seqs: [4] },
    ]);
    const r = runGates(snap, [range('b0', 'b1')], cfg());
    expect(gateCodes(r, 'reference-freshness')).toContain('STALE_REF');
  });

  it('formatFreshBlockTable 给出紧凑块表（含 kind 与 tokens）', () => {
    const text = formatFreshBlockTable(cleanSnap());
    expect(text).toContain('b0:user:100');
    expect(text).toContain('b1:assistant:100');
  });
});

describe('未知节点 fail-closed', () => {
  it('无 unknown 块放行', () => {
    expect(gateCodes(runGates(cleanSnap(), [range('b0', 'b1')], cfg()), 'unknown-block')).toEqual([]);
  });

  it('区间含 unknown 块拒（UNKNOWN_BLOCK，不可重试）', () => {
    const snap = makeSnap([
      { kind: 'user', seqs: [1] },
      { kind: 'assistant', seqs: [2] },
      { kind: 'unknown', seqs: [3] },
      { kind: 'user', seqs: [4] },
      { kind: 'user', seqs: [5] },
    ]);
    const r = runGates(snap, [range('b0', 'b3')], cfg());
    const f = failuresOf(r).filter((x) => x.gate === 'unknown-block');
    expect(f).toHaveLength(1);
    expect(f[0].result).toMatchObject({ code: 'UNKNOWN_BLOCK', retryable: false });
    expect(f[0].result.detail).toContain('b2');
  });
});

describe('多区间聚合与纯度', () => {
  it('单区间多门失败全报不短路：尾区保护、摘要成色、配对完整与未知节点四门按门序聚合在同一 rangeIndex', () => {
    const snap = makeSnap([
      { kind: 'user', seqs: [1] },
      { kind: 'unknown', seqs: [2] }, // 前块 user → 配对完整门代理判无主 + 未知节点门
      { kind: 'user', seqs: [3] }, // preserve=1 时为尾区 → 尾区保护门
    ]);
    const r = runGates(snap, [range('b0', 'b2', 'short')], cfg());
    expect(r.ok).toBe(false);
    const mine = failuresOf(r).filter((x) => x.rangeIndex === 0);
    expect(mine.map((x) => x.gate)).toEqual(['tail-protection', 'summary-quality', 'pairing-completeness', 'unknown-block']);
  });

  it('多区间失败按 rangeIndex 分组；干净区间不产生失败', () => {
    const r = runGates(cleanSnap(), [
      range('b0', 'b0', 's'.repeat(100)),
      range('b99', 'b1'),
    ], cfg());
    expect(r.ok).toBe(false);
    const failures = failuresOf(r);
    expect(failures.every((x) => x.rangeIndex === 1)).toBe(true);
    expect(failures.map((x) => x.gate)).toContain('reference-freshness');
  });

  it('空 ranges 真空通过（ok 且无警告）', () => {
    expect(runGates(cleanSnap(), [], cfg())).toEqual({ ok: true, warnings: [] });
  });

  it('纯函数：不改 snapshot/ranges，两次运行结果一致（门无副作用）', () => {
    const snap = cleanSnap();
    const ranges = [range('b0', 'b1'), range('b2', 'b3', 's'.repeat(100))];
    const before = JSON.stringify({ blocks: snap.surfaceBlocks, ranges });
    const r1 = runGates(snap, ranges, cfg());
    const r2 = runGates(snap, ranges, cfg());
    expect(JSON.stringify({ blocks: snap.surfaceBlocks, ranges })).toBe(before);
    expect(r1).toEqual(r2);
  });

  it('构建器快照端到端：无主 tool-result 经真实 reducer 落 unknown 块并被配对完整门与未知节点门检出', () => {
    const snap = buildSnapshot(reduceEvents([
      makeSystem(0, 'sys'),
      makeUser(1, 'u'.repeat(64)),
      makeToolResult(2, 't'.repeat(64)), // 无 assistant 前置
      makeUser(3, 'u'.repeat(64)),
      makeUser(4, 'u'.repeat(64)),
    ]), { stepTokens: mintStepTokens(100) });
    expect(snap.surfaceBlocks[1]).toMatchObject({ kind: 'unknown', seqs: [2] });
    const r = runGates(snap, [range('b0', 'b2')], cfg());
    expect(gateCodes(r, 'pairing-completeness')).toContain('ORPHAN_TOOL_RESULT');
    expect(gateCodes(r, 'unknown-block')).toContain('UNKNOWN_BLOCK');
  });
});

describe('resolveGrowthMeasurement（锚定计量地基）', () => {
  it('resolveGrowthMeasurement: explicit heuristic only, anchor otherwise (flipped default)', () => {
    expect(resolveGrowthMeasurement({ ...BASE, growthMeasurement: 'anchor' })).toBe('anchor');
    expect(resolveGrowthMeasurement({ ...BASE, growthMeasurement: 'heuristic' })).toBe('heuristic');
    expect(resolveGrowthMeasurement(BASE)).toBe('anchor');
    expect(resolveGrowthMeasurement({ ...BASE, growthMeasurement: 'bogus' as never })).toBe('anchor');
  });
  it('DEFAULT_PLUGIN_CONFIG sets growthMeasurement anchor (flipped default)', () => {
    expect(DEFAULT_PLUGIN_CONFIG.growthMeasurement).toBe('anchor');
    expect(resolveGrowthMeasurement(DEFAULT_PLUGIN_CONFIG)).toBe('anchor');
  });
});
