/**
 * 层 B 候选规划（P1 设计 §5）：`planCandidates` 不变量 P1–P7——清单 ⊆ 过门
 * 集合、两两不重叠且无保护/unknown 块、总量恒等、纯函数确定性、提醒块不
 * 计入用户消息（P5）、末块非单 seq assistant（P6）、bestEffort 为全部极大段
 * argmax（P7）。含终点保守化、碎块下限、surface 序截断、锁阻断、组成标注。
 */
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PLUGIN_CONFIG,
  resolveTokenFloor,
  type PluginConfig,
} from '../../src/config.js';
import { assessSurface } from '../../src/core/assessment.js';
import {
  MAX_LISTED_CANDIDATES,
  RETIRE_SUGGEST_MIN_TOKENS,
  REWRITE_SUGGEST_MIN_TOKENS,
  deriveSuggestions,
  planCandidates,
} from '../../src/core/candidates.js';
import {
  mintStepTokens,
  summaryFloorChars,
  type BlockKind,
  type LockState,
  type Snapshot,
  type SurfaceBlockId,
} from '../../src/core/types.js';

interface BlockSpec {
  kind: string;
  seqs: number[];
  tokens?: number;
  standingKey?: string;
  sourceKind?: string;
  retired?: boolean;
}

function makeSnap(specs: BlockSpec[], lock: LockState = {}): Snapshot {
  const surfaceBlocks = specs.map((s, i) => ({
    id: `b${i}` as SurfaceBlockId,
    kind: s.kind as BlockKind,
    seqs: [...s.seqs],
    tokens: s.tokens ?? 100,
    tier: 0,
    ...(s.standingKey !== undefined ? { standingKey: s.standingKey } : {}),
    ...(s.sourceKind !== undefined ? { sourceKind: s.sourceKind } : {}),
    ...(s.retired !== undefined ? { retired: s.retired } : {}),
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

const plan = (snap: Snapshot, config = cfg()) => planCandidates(assessSurface(snap, config), config);

describe('resolveTokenFloor 净化（§9）', () => {
  it('非有限/≤0/缺省回默认值，合法值直通', () => {
    expect(resolveTokenFloor(cfg({ minCandidateTokens: 500 }), 'minCandidateTokens')).toBe(500);
    expect(resolveTokenFloor(cfg({ minCandidateTokens: 0 }), 'minCandidateTokens')).toBe(300);
    expect(resolveTokenFloor(cfg({ minCandidateTokens: -5 }), 'minCandidateTokens')).toBe(300);
    expect(resolveTokenFloor(cfg({ minCandidateTokens: Number.NaN }), 'minCandidateTokens')).toBe(300);
    expect(resolveTokenFloor(cfg({ minCandidateTokens: undefined }), 'minCandidateTokens')).toBe(300);
    expect(resolveTokenFloor(cfg({ minNudgeTokens: 0 }), 'minNudgeTokens')).toBe(2000);
    expect(resolveTokenFloor(cfg({}), 'minNudgeTokens')).toBe(2000);
  });
});

describe('planCandidates 极大段与组成（P1/P2/P3/P5）', () => {
  it('混合面：两候选、组成/标注/排除计数逐项对账', () => {
    const snap = makeSnap([
      { kind: 'user', seqs: [1], tokens: 100 },
      { kind: 'assistant', seqs: [2, 3], tokens: 200 },
      { kind: 'checkpoint', seqs: [4], tokens: 50 },
      { kind: 'standing', seqs: [5], tokens: 70 },
      { kind: 'user', seqs: [6], tokens: 400 },
      { kind: 'user', seqs: [7], tokens: 100, sourceKind: 'strata-nudge' },
      { kind: 'unknown', seqs: [8], tokens: 999 },
      { kind: 'assistant', seqs: [9], tokens: 600 },
      { kind: 'checkpoint', seqs: [10], tokens: 50 },
    ]);
    const p = plan(snap);
    // 段1 = b0..b2（350，含旧检查点 b2）；段2 = b4..b5（500，含提醒块 b5）；
    // standing b3（缺键恒保）断段，旧检查点 b2 可压不断段。
    expect(p.listed.map((r) => [r.fromId, r.toId, r.tokens])).toEqual([
      ['b0', 'b2', 350],
      ['b4', 'b5', 500],
    ]);
    expect(p.totalTokens).toBe(850);
    expect(p.totalCount).toBe(2);
    expect(p.listed[0].composition).toEqual({
      assistant: 200, user: 100, developer: 0, checkpoint: 50, standing: 0, nudge: 0,
    });
    expect(p.listed[0].containsUser).toBe(true);
    expect(p.listed[0].checkpointCount).toBe(1);
    expect(p.listed[0].summaryFloorChars).toBe(summaryFloorChars(350));
    expect(p.listed[1].composition.nudge).toBe(100);
    expect(p.listed[1].composition.user).toBe(400);
    expect(p.listed[1].containsUser).toBe(true); // b4 是真实用户消息
    // 排除：硬保护=standing b3 + 最新检查点 b8；unknown=b6；终点保守=b7（单段全剔）
    expect(p.excluded.hard).toEqual({ count: 2, tokens: 120 });
    expect(p.excluded.unknown).toEqual({ count: 1, tokens: 999 });
    expect(p.excluded.terminal).toEqual({ count: 1, tokens: 600 });
    expect(p.excluded.small.count).toBe(0);
    expect(p.excluded.other.count).toBe(0);
    // P2：候选不含 hard/unknown 块、互不重叠
    const ids = p.listed.flatMap((r) => r.blockIds);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).not.toContain('b3');
    expect(ids).not.toContain('b8');
    expect(ids).not.toContain('b6');
  });

  it('P5：仅提醒块的段 containsUser=false、composition.nudge 全量', () => {
    const snap = makeSnap([
      { kind: 'user', seqs: [1], tokens: 500, sourceKind: 'strata-nudge' },
      { kind: 'checkpoint', seqs: [2], tokens: 50 },
    ]);
    const p = plan(snap);
    expect(p.listed.length).toBe(1);
    expect(p.listed[0].containsUser).toBe(false);
    expect(p.listed[0].composition.nudge).toBe(500);
    expect(p.listed[0].composition.user).toBe(0);
  });

  it('碎块低于单候选下限进 excluded.small；边界值（==下限）入选', () => {
    const snap = makeSnap([
      { kind: 'user', seqs: [1], tokens: 299 },
      { kind: 'unknown', seqs: [2], tokens: 10 },
      { kind: 'user', seqs: [3], tokens: 300 },
      { kind: 'checkpoint', seqs: [4], tokens: 50 },
    ]);
    const p = plan(snap);
    expect(p.listed.map((r) => r.tokens)).toEqual([300]);
    expect(p.excluded.small).toEqual({ count: 1, tokens: 299 });
  });

  it('P4：同快照同配置两次规划结果逐字相同（纯函数）', () => {
    const snap = makeSnap([
      { kind: 'user', seqs: [1], tokens: 400 },
      { kind: 'assistant', seqs: [2, 3], tokens: 200 },
      { kind: 'checkpoint', seqs: [4], tokens: 50 },
    ]);
    const a = plan(snap);
    const b = plan(snap);
    expect(JSON.parse(JSON.stringify(a))).toEqual(JSON.parse(JSON.stringify(b)));
  });
});

describe('终点保守化（P6）', () => {
  it('段末单 seq assistant 被剔除，剩余段成候选且末块非单 seq', () => {
    const snap = makeSnap([
      { kind: 'user', seqs: [1], tokens: 400 },
      { kind: 'assistant', seqs: [2], tokens: 400 },
      { kind: 'checkpoint', seqs: [3], tokens: 50 },
    ]);
    const p = plan(snap);
    expect(p.listed.map((r) => [r.fromId, r.toId, r.tokens])).toEqual([['b0', 'b0', 400]]);
    expect(p.excluded.terminal).toEqual({ count: 1, tokens: 400 });
    const last = snap.surfaceBlocks.find((b) => b.id === p.listed[0].toId);
    expect(last?.kind).not.toBe('assistant'); // 末块非单 seq assistant（P6 的实质）
  });

  it('连续两个单 seq assistant 尾块逐个剔除', () => {
    const snap = makeSnap([
      { kind: 'user', seqs: [1], tokens: 400 },
      { kind: 'assistant', seqs: [2], tokens: 100 },
      { kind: 'assistant', seqs: [3], tokens: 100 },
      { kind: 'checkpoint', seqs: [4], tokens: 50 },
    ]);
    const p = plan(snap);
    expect(p.listed.map((r) => r.tokens)).toEqual([400]);
    expect(p.excluded.terminal).toEqual({ count: 2, tokens: 200 });
  });
});

describe('截断与 bestEffort（P7）', () => {
  it('超上限按 surface 序取前 8，其余计 overflowCount', () => {
    expect(MAX_LISTED_CANDIDATES).toBe(8);
    const specs: BlockSpec[] = [];
    for (let i = 0; i < 10; i++) {
      specs.push({ kind: 'user', seqs: [i * 2 + 1], tokens: 400 });
      specs.push({ kind: 'unknown', seqs: [i * 2 + 2], tokens: 1 });
    }
    const p = plan(makeSnap(specs));
    expect(p.listed.length).toBe(8);
    expect(p.listed[0].fromId).toBe('b0');
    expect(p.listed[7].fromId).toBe('b14');
    expect(p.overflowCount).toBe(2);
    expect(p.totalCount).toBe(8);
    expect(p.totalTokens).toBe(3200);
  });

  it('P7：bestEffort = 全部极大段 argmax（含低于下限者）；无段时 undefined', () => {
    const snap = makeSnap([
      { kind: 'user', seqs: [1], tokens: 100 },
      { kind: 'unknown', seqs: [2], tokens: 1 },
      { kind: 'user', seqs: [3], tokens: 250 },
      { kind: 'checkpoint', seqs: [4], tokens: 50 },
    ]);
    const p = plan(snap);
    expect(p.listed).toEqual([]);
    expect(p.bestEffort?.tokens).toBe(250);
    expect(p.bestEffort?.fromId).toBe('b2');

    const none = plan(makeSnap([{ kind: 'checkpoint', seqs: [1], tokens: 50 }]));
    expect(none.bestEffort).toBeUndefined();
    expect(none.ranges).toEqual([]);
    expect(none.totalTokens).toBe(0);
  });
});

describe('锁阻断与软保护排除', () => {
  it('active 锁 → blocked=locked 且候选照算；仅 orphan → orphan；同存 active 优先', () => {
    const specs: BlockSpec[] = [
      { kind: 'user', seqs: [1], tokens: 500 },
      { kind: 'checkpoint', seqs: [2], tokens: 50 },
    ];
    const locked = plan(makeSnap(specs, { active: { compactionId: 'c1', seq: 5 } }));
    expect(locked.blocked).toBe('locked');
    expect(locked.listed.length).toBe(1);
    const orphan = plan(makeSnap(specs, { orphanStart: { compactionId: 'c2', seq: 6 } }));
    expect(orphan.blocked).toBe('orphan');
    const both = plan(makeSnap(specs, {
      active: { compactionId: 'c1', seq: 5 },
      orphanStart: { compactionId: 'c2', seq: 6 },
    }));
    expect(both.blocked).toBe('locked');
    expect(plan(makeSnap(specs)).blocked).toBeUndefined();
  });

  it('软保护块进 excluded.soft 并带 softWait 区间', () => {
    const snap = makeSnap([
      { kind: 'user', seqs: [1], tokens: 1000 },
      { kind: 'user', seqs: [2], tokens: 1000 },
      { kind: 'user', seqs: [3], tokens: 1000 },
      { kind: 'user', seqs: [4], tokens: 1000 },
    ]);
    const p = plan(snap, cfg({ preserveRecentBlocks: 3 }));
    expect(p.listed.map((r) => r.tokens)).toEqual([1000]);
    expect(p.excluded.soft).toEqual({ count: 3, tokens: 3000 });
    expect(p.excluded.softWait).toEqual({ min: 1, max: 3 });
  });
});

describe('防御桶：ambiguous 与自校验失败', () => {
  it('首块 ambiguous 的段整段丢弃计 excluded.ambiguous', () => {
    const snap = makeSnap([
      { kind: 'user', seqs: [9], tokens: 500 },
      { kind: 'user', seqs: [9], tokens: 500 },
      { kind: 'checkpoint', seqs: [10], tokens: 50 },
    ]);
    const p = plan(snap);
    expect(p.listed).toEqual([]);
    expect(p.excluded.ambiguous).toEqual({ count: 2, tokens: 1000 });
  });

  it('过不了形状自校验的段计 excluded.other（system 块混入）', () => {
    const snap = makeSnap([
      { kind: 'system', seqs: [1], tokens: 500 },
      { kind: 'checkpoint', seqs: [2], tokens: 50 },
    ]);
    const p = plan(snap);
    expect(p.listed).toEqual([]);
    expect(p.excluded.other).toEqual({ count: 1, tokens: 500 });
  });
});

describe('退休块联动（P2 §7.1：断段 + excluded.retired 单桶记账）', () => {
  it('退休块是段断点、计入 excluded.retired，且不出现在 listed/bestEffort（段内恒无退休块）', () => {
    const snap = makeSnap([
      { kind: 'user', seqs: [1], tokens: 600 },
      { kind: 'checkpoint', seqs: [2], tokens: 50, retired: true },
      { kind: 'user', seqs: [3], tokens: 600 },
      { kind: 'checkpoint', seqs: [4], tokens: 50 },
    ]);
    const p = plan(snap);
    expect(p.listed.map((r) => [r.fromId, r.toId])).toEqual([
      ['b0', 'b0'],
      ['b2', 'b2'],
    ]);
    expect(p.excluded.retired).toEqual({ count: 1, tokens: 50 });
    expect(p.excluded.hard).toEqual({ count: 1, tokens: 50 }); // 最新检查点 b3
    const listedIds = p.listed.flatMap((r) => r.blockIds);
    expect(listedIds).not.toContain('b1');
    expect(p.bestEffort?.blockIds).not.toContain('b1');
    expect(p.compressibleTokens).toBe(1200);
  });

  it('最新检查点为退休指针：只入 retired 桶（先退休后硬，单桶记账，hard 不含它）', () => {
    const snap = makeSnap([
      { kind: 'user', seqs: [1], tokens: 600 },
      { kind: 'checkpoint', seqs: [2], tokens: 50, retired: true },
    ]);
    const p = plan(snap);
    expect(p.excluded.retired).toEqual({ count: 1, tokens: 50 });
    expect(p.excluded.hard).toEqual({ count: 0, tokens: 0 });
    expect(p.listed.map((r) => r.blockIds)).toEqual([['b0']]);
  });

  it('excluded.retired.count 等于快照退休块数（多退休块逐块入桶）', () => {
    const snap = makeSnap([
      { kind: 'checkpoint', seqs: [1], tokens: 50, retired: true },
      { kind: 'user', seqs: [2], tokens: 600 },
      { kind: 'checkpoint', seqs: [3], tokens: 60, retired: true },
      { kind: 'checkpoint', seqs: [4], tokens: 50 },
    ]);
    const p = plan(snap);
    expect(p.excluded.retired).toEqual({ count: 2, tokens: 110 });
    expect(p.excluded.hard).toEqual({ count: 1, tokens: 50 });
  });
});

describe('lifecycleSuggestions 派生（P2 决策点引导设计 §5 L1）', () => {
  it('常量定值：retire 300、rewrite 500（裁决 2）', () => {
    expect(RETIRE_SUGGEST_MIN_TOKENS).toBe(300);
    expect(REWRITE_SUGGEST_MIN_TOKENS).toBe(500);
  });

  it('非最新检查点 ≥300 进 retire 集（tokens 降序、同值按 surface 序），最新 ≥500 进 rewrite 集', () => {
    const snap = makeSnap([
      { kind: 'checkpoint', seqs: [1], tokens: 373 },
      { kind: 'user', seqs: [2], tokens: 100 },
      { kind: 'checkpoint', seqs: [3], tokens: 489 },
      { kind: 'checkpoint', seqs: [4], tokens: 373 },
      { kind: 'user', seqs: [5], tokens: 100 },
      { kind: 'checkpoint', seqs: [6], tokens: 600 },
    ]);
    const p = plan(snap);
    expect(p.lifecycleSuggestions.retire).toEqual([
      { blockId: 'b2', tokens: 489 },
      { blockId: 'b0', tokens: 373 },
      { blockId: 'b3', tokens: 373 },
    ]);
    expect(p.lifecycleSuggestions.retireOverflow).toBe(0);
    expect(p.lifecycleSuggestions.rewrite).toEqual([{ blockId: 'b5', tokens: 600 }]);
  });

  it('retire 列举上限 3：余数计 retireOverflow', () => {
    const snap = makeSnap([
      { kind: 'checkpoint', seqs: [1], tokens: 900 },
      { kind: 'checkpoint', seqs: [2], tokens: 800 },
      { kind: 'checkpoint', seqs: [3], tokens: 700 },
      { kind: 'checkpoint', seqs: [4], tokens: 600 },
      { kind: 'checkpoint', seqs: [5], tokens: 550 },
      { kind: 'checkpoint', seqs: [6], tokens: 100 },
    ]);
    const p = plan(snap);
    expect(p.lifecycleSuggestions.retire.map((s) => s.blockId)).toEqual(['b0', 'b1', 'b2']);
    expect(p.lifecycleSuggestions.retireOverflow).toBe(2); // b3（600）、b4（550）；b5 是最新 → rewrite 候选
    expect(p.lifecycleSuggestions.rewrite).toEqual([]); // 最新 b5 仅 100 tokens < 500
  });

  it('门槛独立于 minCandidateTokens：=5000 时 400-token 检查点仍报；=1 时 299-token 不报', () => {
    const snapHi = makeSnap([
      { kind: 'checkpoint', seqs: [1], tokens: 400 },
      { kind: 'user', seqs: [2], tokens: 100 },
      { kind: 'checkpoint', seqs: [3], tokens: 100 },
    ]);
    const pHi = plan(snapHi, cfg({ minCandidateTokens: 5000 }));
    expect(pHi.lifecycleSuggestions.retire).toEqual([{ blockId: 'b0', tokens: 400 }]);

    const snapLo = makeSnap([
      { kind: 'checkpoint', seqs: [1], tokens: 299 },
      { kind: 'user', seqs: [2], tokens: 100 },
      { kind: 'checkpoint', seqs: [3], tokens: 499 },
    ]);
    const pLo = plan(snapLo, cfg({ minCandidateTokens: 1 }));
    expect(pLo.lifecycleSuggestions.retire).toEqual([]);
    expect(pLo.lifecycleSuggestions.rewrite).toEqual([]); // 499 < 500 不报 rewrite
  });

  it('latest 口径含退休指针：最后一个检查点是退休指针时，次新活跃块进 retire、不误报 rewrite', () => {
    const snap = makeSnap([
      { kind: 'checkpoint', seqs: [1], tokens: 800 },
      { kind: 'checkpoint', seqs: [2], tokens: 900, retired: true },
    ]);
    const p = plan(snap);
    expect(p.lifecycleSuggestions.retire).toEqual([{ blockId: 'b0', tokens: 800 }]);
    expect(p.lifecycleSuggestions.rewrite).toEqual([]);
  });

  it('ambiguous 检查点（seq 重复）不进任一建议集', () => {
    const snap = makeSnap([
      { kind: 'checkpoint', seqs: [1], tokens: 800 },
      { kind: 'user', seqs: [1], tokens: 100 }, // seq 1 重复 → 两块皆 ambiguous
      { kind: 'checkpoint', seqs: [2], tokens: 800 },
    ]);
    const p = plan(snap);
    expect(p.lifecycleSuggestions.retire).toEqual([]);
    expect(p.lifecycleSuggestions.rewrite).toEqual([{ blockId: 'b2', tokens: 800 }]);
  });

  it('无检查点块时建议集为空（数据驱动静默）；deriveSuggestions 与 plan 字段同值', () => {
    const snap = makeSnap([
      { kind: 'checkpoint', seqs: [1], tokens: 400 },
      { kind: 'user', seqs: [2], tokens: 100 },
      { kind: 'checkpoint', seqs: [3], tokens: 600 },
    ]);
    const assessment = assessSurface(snap, cfg());
    expect(deriveSuggestions(assessment, cfg())).toEqual(planCandidates(assessment, cfg()).lifecycleSuggestions);

    const bare = makeSnap([{ kind: 'user', seqs: [1], tokens: 100 }]);
    expect(plan(bare).lifecycleSuggestions).toEqual({ retire: [], retireOverflow: 0, rewrite: [] });
  });

  it('tier 等价：retire 建议块 tier=none，rewrite 建议块 tier=hard', () => {
    const snap = makeSnap([
      { kind: 'checkpoint', seqs: [1], tokens: 800 },
      { kind: 'checkpoint', seqs: [2], tokens: 800 },
    ]);
    const assessment = assessSurface(snap, cfg());
    const s = deriveSuggestions(assessment, cfg());
    expect(assessment.byId.get(s.retire[0].blockId)?.tier).toBe('none');
    expect(assessment.byId.get(s.rewrite[0].blockId)?.tier).toBe('hard');
  });
});
