/**
 * Task 6 红测 — 纯渲染（设计 §6.2 nudge 两档文案、§8.2 context_status 全字段）。
 *
 * renderNudgeList(snapshot, config, opts)：
 * - 常规档须含：当前压力、可压块区间清单（surface 块号 + 每块 token 量 + 保护标记）、
 *   「用一次 context_compress 批量提交」要点；
 * - 紧急档须含：触顶警示行 + 收益最大区间前置（出现在清单之前）+ 全量清单。
 * renderStatus(snapshot, runtime, config, opts)：§8.2 全字段——压力/窗口、距下次
 * nudge 增长量（阈值恒为基数，无倍数显示）、defer 计数、块表概要、最近压缩事务、锁状态；
 * 缺失标 `unknown`，含 orphan 显示。
 *
 * 全部用 fake 事件流经真实 reducer/snapshot 构建（零宿主 import）。
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_PLUGIN_CONFIG, type PluginConfig } from '../../src/config.js';
import { assessSurface } from '../../src/core/assessment.js';
import { deriveSuggestions, planCandidates } from '../../src/core/candidates.js';
import { reduceEvents } from '../../src/core/projection.js';
import { buildSnapshot } from '../../src/core/snapshot.js';
import { computeProtectedBlocks } from '../../src/core/assessment.js';
import { renderNudgeList, renderStatus } from '../../src/core/render.js';
import { createSessionRuntime, type SessionRuntime } from '../../src/core/scheduler.js';
import {
  mintCalibrateTokens,
  mintStepTokens,
  summaryFloorChars,
  type BlockKind,
  type Snapshot,
  type SurfaceBlockId,
} from '../../src/core/types.js';

/** P1：nudge 渲染用例统一经真实规划器取 plan（与 index 接线同源）。 */
const planOf = (snap: Snapshot, cfg: PluginConfig) => planCandidates(assessSurface(snap, cfg), cfg);
import {
  makeAssistant,
  makeCheckpoint,
  makeCompactionEnd,
  makeCompactionStart,
  makeReplaceCheckpoint,
  makeStanding,
  makeSystem,
  makeToolCall,
  makeToolResult,
  makeTurnEnd,
  makeUnknown,
  makeUser,
} from '../fixtures/fake-events.js';

const CONFIG: PluginConfig = { ...DEFAULT_PLUGIN_CONFIG, growthTokens: 1000, nudgeCooldownSteps: 5 };

type Ev = Parameters<typeof reduceEvents>[0][number];

/** compaction/summary 事件（fixture 无工厂，内联构造核心层事件）。 */
function makeSummary(
  seq: number,
  compactionId: string,
  shadowedSeqs: number[],
  shadowedTokenCount: number,
): Ev {
  return {
    seq,
    type: 'compaction/summary',
    text: '',
    compactionId,
    shadowedSeqs,
    shadowedTokenCount,
  } as Ev;
}

/** 摘要 fixture 与实现 CoreEvent 的字段扩展对齐（类型断言只为绕 fixture 工厂缺位）。 */
const asEv = (e: unknown): Ev => e as Ev;

/**
 * 标准五块面：system 豁免后 b0=user(seq1)，b1=assistant+tool-result(seq2,3)，
 * b2=user(seq4)，压后检查点 b2'=checkpoint(seq5)，b3=user(seq6)。
 * tokens 为 ceil(len/4) 占位口径（核心单测层不接宿主计量，M4 在 adapter 层）。
 */
function standardSnapshot(meter: { tokens: number; contextWindow?: number }) {
  // 旧单数夹具等价翻译：同一数同时作 step 与 calibrate 双口径（保义，原断言数值不变）。
  const dualMeter = {
    stepTokens: mintStepTokens(meter.tokens),
    calibrateTokens: mintCalibrateTokens(meter.tokens),
    ...(meter.contextWindow !== undefined ? { contextWindow: meter.contextWindow } : {}),
  };
  const state = reduceEvents([
    makeSystem(0, 'sys!'),
    makeUser(1, 'user-alpha '.repeat(4)), // 48 chars -> 12
    makeAssistant(2, 'assistant-beta '.repeat(8)), // 120 -> 30
    makeToolResult(3, 'tool-result '.repeat(4)), // 48 -> 12 (归 b1)
    makeUser(4, 'user-gamma! '.repeat(4)), // 48 -> 12
    makeReplaceCheckpoint(5, 'strata:tx1', [1, 2, 3], 'summary-one '.repeat(2)), // 24 -> 6
    makeUser(6, 'user-delta! '.repeat(4)), // 48 -> 12
  ]);
  return buildSnapshot(state, dualMeter);
}

function runtimeWith(
  over: Partial<Omit<SessionRuntime, 'stepBaselineTokens'>> & { stepBaselineTokens?: number },
  total = 5000,
): SessionRuntime {
  const { stepBaselineTokens, ...rest } = over;
  const base = createSessionRuntime(CONFIG, mintStepTokens(total), 20);
  return {
    ...base,
    ...rest,
    ...(stepBaselineTokens !== undefined ? { stepBaselineTokens: mintStepTokens(stepBaselineTokens) } : {}),
  };
}

/** 双检查点面（B1 折叠用例）：c1 压 seq1..2、c2 压 seq4..5，尾块 user(seq7)。 */
function twoCheckpointSnapshot() {
  const state = reduceEvents([
    makeSystem(0, 'sys!'),
    makeUser(1, 'user-alpha '.repeat(4)),
    makeAssistant(2, 'assistant-beta '.repeat(8)),
    makeReplaceCheckpoint(3, 'strata:tx1', [1, 2], 'summary-one '.repeat(2)),
    makeUser(4, 'user-gamma! '.repeat(4)),
    makeAssistant(5, 'assistant-delta '.repeat(4)),
    makeReplaceCheckpoint(6, 'strata:tx2', [4, 5], 'summary-two '.repeat(2)),
    makeUser(7, 'user-epsilon! '.repeat(4)),
  ]);
  return buildSnapshot(state, { stepTokens: mintStepTokens(5000), calibrateTokens: mintCalibrateTokens(5000) });
}

describe('computeProtectedBlocks (G5 尾区保护派生，render/status 共用)', () => {
  it('保护最近 preserveRecentBlocks 个非检查点块 + 最新检查点块', () => {
    const snap = standardSnapshot({ tokens: 5000 });
    // surface: b0 checkpoint(seq5), b1 user(seq4), b2 user(seq6)
    const protectedIds = computeProtectedBlocks(snap, CONFIG);
    expect(protectedIds.has('b0')).toBe(true); // 最新（唯一）检查点
    expect(protectedIds.has('b2')).toBe(true); // 最近非检查点块
    expect(protectedIds.has('b1')).toBe(true); // preserve=3 覆盖全部非检查点
  });

  it('preserveRecentBlocks=1 时只保最新非检查点块与最新检查点块', () => {
    const snap = standardSnapshot({ tokens: 5000 });
    const cfg = { ...CONFIG, preserveRecentBlocks: 1 };
    const protectedIds = computeProtectedBlocks(snap, cfg);
    expect(protectedIds.has('b2')).toBe(true);
    expect(protectedIds.has('b0')).toBe(true);
    expect(protectedIds.has('b1')).toBe(false);
  });

  it('standing 块恒受保护且不占 preserveRecentBlocks 名额', () => {
    const state = reduceEvents([
      makeSystem(0, 'sys!'),
      makeStanding(1, 'standing-rules '.repeat(4)),
      makeUser(2, 'user-alpha '.repeat(4)),
      makeUser(3, 'user-beta! '.repeat(4)),
    ]);
    const snap = buildSnapshot(state, {
      stepTokens: mintStepTokens(5000),
      calibrateTokens: mintCalibrateTokens(5000),
    });
    expect(snap.surfaceBlocks.map((b) => b.kind)).toEqual(['standing', 'user', 'user']);
    const cfg = { ...CONFIG, preserveRecentBlocks: 1 };
    const protectedIds = computeProtectedBlocks(snap, cfg);
    expect(protectedIds.has('b0')).toBe(true); // standing 恒保护
    expect(protectedIds.has('b2')).toBe(true); // preserve=1 名额给最近 user（standing 不占）
    expect(protectedIds.has('b1')).toBe(false);
    const none = computeProtectedBlocks(snap, { ...CONFIG, preserveRecentBlocks: 0 });
    expect(none.has('b0')).toBe(true);
    expect(none.has('b2')).toBe(false);
  });

  it('矩阵 14：被取代块在 status 块表标「已取代·可压」、同键最新块标硬保护（块级标记归 status，P1）', () => {
    const snap = buildSnapshot(
      reduceEvents([
        makeSystem(0, 'sys!'),
        makeStanding(1, 'old-snapshot '.repeat(6), 'runtime-context:snapshot'),
        makeUser(2, 'user-alpha '.repeat(6)),
        makeStanding(3, 'new-snapshot '.repeat(6), 'runtime-context:snapshot'),
      ]),
      { stepTokens: mintStepTokens(5000), calibrateTokens: mintCalibrateTokens(5000) },
    );
    const config: PluginConfig = { ...CONFIG, preserveRecentBlocks: 0 };
    const text = renderStatus(snap, runtimeWith({}), config, { locale: 'zh', blocks: 'all' });
    const line = (id: string) => text.split('\n').find((l) => l.trimStart().startsWith(`${id} [`)) ?? '';
    expect(line('b0')).toContain('已取代·可压'); // 被取代块：nudge 与 status 同源，标第四级
    expect(line('b2')).toContain('受保护');
    // union 口径：被取代块进 computeProtectedBlocks 之外 → 计入可压池
    expect(computeProtectedBlocks(snap, config).has('b0' as never)).toBe(false);
    expect(line('b0')).toContain('tokens');
  });

  it('尾部 standing 不占 K 名额且 history 侧块 kind 同步为 standing', () => {
    const state = reduceEvents([
      makeSystem(0, 'sys!'),
      makeUser(1, 'user-alpha '.repeat(4)),
      makeStanding(2, 'standing-rules '.repeat(4)),
    ]);
    const snap = buildSnapshot(state, {
      stepTokens: mintStepTokens(5000),
      calibrateTokens: mintCalibrateTokens(5000),
    });
    expect(snap.surfaceBlocks.map((b) => b.kind)).toEqual(['user', 'standing']);
    // history 视图与 surface 同源分段：standing 块在 historyBlocks 亦为 standing
    expect(snap.historyBlocks.map((b) => b.kind)).toContain('standing');
    const cfg = { ...CONFIG, preserveRecentBlocks: 1 };
    const protectedIds = computeProtectedBlocks(snap, cfg);
    expect(protectedIds.has('b1')).toBe(true); // standing 恒保护
    expect(protectedIds.has('b0')).toBe(true); // K 名额回落到 standing 之前的最近 user（standing 不占 K）
  });
});

describe('renderNudgeList regular tier (§6.2 常规档要点)', () => {
  const snap = standardSnapshot({ tokens: 5000, contextWindow: 200000 });
  const text = renderNudgeList(snap, { ...CONFIG, preserveRecentBlocks: 1 }, { decision: 'regular', locale: 'en' });

  it('标题不再区分首/后续：统一「增长约 {growth} tokens」，不含相对时间表述', () => {
    const cfg = { ...CONFIG, preserveRecentBlocks: 1 };
    const zh = renderNudgeList(snap, cfg, { decision: 'regular', locale: 'zh', growthTokens: 51000 });
    expect(zh).toContain('增长约 51000 tokens');
    expect(zh).not.toContain('自会话开始以来');
    expect(zh).not.toContain('自上次提醒以来');
    const en = renderNudgeList(snap, cfg, { decision: 'regular', locale: 'en', growthTokens: 51000 });
    expect(en).toContain('growth is about 51000 tokens');
    expect(en).not.toContain('since the last reminder');
    expect(en).not.toContain('session start');
  });

  it('含当前压力总量，但不含窗口与占比（常规档按增长量触发）', () => {
    expect(text).toContain('5000');
    expect(text).not.toContain('200000');
    expect(text).not.toContain('%');
    expect(text).not.toContain('of window');
  });

  it('候选形态：未保护块成候选行、硬/软保护块只进排除汇总（块库存归 status，P1 §7.2）', () => {
    // b1 = user(seq4) 12 tokens，未保护 → 候选；b2 尾区软保护、b0 检查点硬保护 → 排除行
    const cfg1 = { ...CONFIG, preserveRecentBlocks: 1, minCandidateTokens: 1 };
    const planned = renderNudgeList(snap, cfg1, { decision: 'regular', locale: 'en', plan: planOf(snap, cfg1) });
    expect(planned).toContain('Candidate ranges');
    const candLine = planned.split('\n').find((l) => l.includes('1. b1')) ?? '';
    expect(candLine).toContain('12');
    expect(candLine).not.toContain('protected');
    const excludedLine = planned.split('\n').find((l) => l.includes('Not listed:')) ?? '';
    expect(excludedLine).toContain('hard-protected');
    expect(excludedLine).toContain('tail');
    expect(excludedLine).toContain('wait 1 more');
  });

  it('含下一步生效口径与摘要下限行（提交提示句不在提醒内，批量口径只归常驻 section）', () => {
    const cfg1 = { ...CONFIG, preserveRecentBlocks: 1, minCandidateTokens: 1 };
    const planned = renderNudgeList(snap, cfg1, { decision: 'regular', locale: 'en', plan: planOf(snap, cfg1) });
    expect(planned).not.toContain('Submit the consumed ranges');
    expect(planned.toLowerCase()).toMatch(/next step|下一步/);
    expect(planned).toContain('Summary floors:');
  });

  it('zh 档含对应要点（候选头与排除汇总不随语言丢失）', () => {
    const cfg1 = { ...CONFIG, preserveRecentBlocks: 1, minCandidateTokens: 1 };
    const zh = renderNudgeList(snap, cfg1, { decision: 'regular', locale: 'zh', plan: planOf(snap, cfg1) });
    expect(zh).toContain('候选区间');
    expect(zh).toContain('硬保护');
    expect(zh).toContain('b1');
  });
});

describe('renderNudgeList emergency tier (§6.2 紧急档)', () => {
  it('触顶警示首行 + 候选清单（含最大段全段区间）+ 生效提示收尾', () => {
    // b0 小、b1 巨大(user 长文本)、b2 中；preserve=0 不保护尾区以便 b1 成最大收益
    const state = reduceEvents([
      makeSystem(0, 'sys!'),
      makeUser(1, 'tiny'),
      makeUser(2, 'huge-block '.repeat(40)), // 440 chars -> 110
      makeUser(3, 'mid-size '.repeat(10)), // 90 -> 23
    ]);
    const snap = buildSnapshot(state, {
      stepTokens: mintStepTokens(96000),
      calibrateTokens: mintCalibrateTokens(96000),
      contextWindow: 100000,
    });
    const cfg = { ...CONFIG, preserveRecentBlocks: 0, minCandidateTokens: 1 };
    const text = renderNudgeList(snap, cfg, { decision: 'emergency', locale: 'en', plan: planOf(snap, cfg) });
    const lines = text.split('\n');

    // 首行触顶语（事实句，不再命令式：「继续工作前需要先压缩」）
    expect(lines[0].toLowerCase()).toMatch(/touch|about to|exhaust|即将触顶|触顶/);
    // 三块连续可压成一段候选（134 tokens），候选行在生效提示之前
    expect(text).toContain('Candidate ranges');
    const candIdx = lines.findIndex((l) => l.includes('b0..b2'));
    expect(candIdx).toBeGreaterThanOrEqual(0);
    expect(lines[candIdx]).toContain('134');
    const effIdx = lines.findIndex((l) => l.includes('takes effect from the next step'));
    expect(effIdx).toBeGreaterThan(candIdx);
  });
});

describe('nudge unknown 块呈现一致性 (§5.5：区间不含 unknown、块行加不可压标注)', () => {
  /** 块序 [assistant 大块, unknown 块, assistant 块]；preserve=0 无保护尾区干扰。 */
  function unknownMiddleSnapshot() {
    const state = reduceEvents([
      makeSystem(0, 'sys!'),
      makeAssistant(1, 'assistant-large '.repeat(40)), // 左块为两侧中大块（160 tokens 量级）
      makeToolResult(2, 'tool-result '.repeat(4)), // 双节点块：避开终点保守化的单 seq 剔除
      makeUnknown(3, 'unknown-x '.repeat(10)),
      makeAssistant(4, 'assistant-small '.repeat(10)),
      makeToolResult(5, 'tool-result '.repeat(4)),
    ]);
    const snap = buildSnapshot(state, {
      stepTokens: mintStepTokens(96000),
      calibrateTokens: mintCalibrateTokens(96000),
      contextWindow: 100000,
    });
    expect(snap.surfaceBlocks.map((b) => [b.id, b.kind])).toEqual([
      ['b0', 'assistant'],
      ['b1', 'unknown'],
      ['b2', 'assistant'],
    ]);
    return snap;
  }

  it('bestEffort 不含 unknown 块（两侧取大者：左侧大块，P7——取代已删的 maxBenefitInterval）', () => {
    const snap = unknownMiddleSnapshot();
    const cfg = { ...CONFIG, preserveRecentBlocks: 0, minCandidateTokens: 1 };
    const p = planOf(snap, cfg);
    expect(p.bestEffort).toBeDefined();
    expect(p.bestEffort?.blockIds).not.toContain('b1');
    expect(p.bestEffort?.blockIds).toEqual(['b0']);
  });

  it.each([
    ['zh', '不可压'],
    ['en', 'uncompressible'],
  ] as const)('renderStatus %s: unknown 块行含不可压标注、相邻普通块行不含（块行标注归 status，P1 §10.1）', (locale, mark) => {
    const snap = unknownMiddleSnapshot();
    const cfg = { ...CONFIG, preserveRecentBlocks: 0 };
    const text = renderStatus(snap, runtimeWith({}), cfg, { locale });
    const lines = text.split('\n');
    const unknownLine = lines.find((l) => l.includes('[unknown]')) ?? '';
    // unknown 块本体保留在清单中（模型仍知缺口），仅行尾加标注
    expect(unknownLine).toContain('b1');
    expect(unknownLine).toContain(mark);
    for (const ordinaryId of ['b0', 'b2']) {
      const ordinaryLine = lines.find((l) => l.includes(`${ordinaryId} [`)) ?? '';
      expect(ordinaryLine).toContain(ordinaryId);
      expect(ordinaryLine).not.toContain(mark);
    }
  });
});

describe('renderStatus (§8.2 全字段表)', () => {
  function txSnapshot(meter: { tokens: number; contextWindow?: number }) {
    const dualMeter = {
      stepTokens: mintStepTokens(meter.tokens),
      calibrateTokens: mintCalibrateTokens(meter.tokens),
      ...(meter.contextWindow !== undefined ? { contextWindow: meter.contextWindow } : {}),
    };
    const state = reduceEvents([
      makeSystem(0, 'sys!'),
      makeUser(1, 'user-one '.repeat(4)),
      makeAssistant(2, 'assistant-two '.repeat(4)),
      makeUser(3, 'user-three '.repeat(4)),
      asEv(makeCompactionStart(4, 'strata:tx9', 0)),
      makeSummary(5, 'strata:tx9', [1], 321),
      // 检查点正常替换 seq1-2（span 锚点在 surface 上）
      makeReplaceCheckpoint(6, 'strata:tx9', [1, 2], 'sum'.repeat(4)),
      asEv(makeCompactionEnd(7, 'strata:tx9', 0)),
      makeUser(8, 'user-tail '.repeat(4)),
    ]);
    return buildSnapshot(state, dualMeter);
  }

  it('压力/窗口、增长与阈值（恒基数，无倍数显示）、defer、块概要、压缩事务、锁状态全在', () => {
    const snap = txSnapshot({ tokens: 6000, contextWindow: 200000 });
    // streak=3：退避已退役，阈值恒为基数 growthTokens=1000，不再显示任何倍数
    const rt = runtimeWith({ stepBaselineTokens: 5000, defer: { streak: 3, pending: { step: 18, turn: 0 } } });
    const text = renderStatus(snap, rt, CONFIG, { locale: 'en' });

    expect(text).toContain('6000'); // 当前压力
    expect(text).toContain('200000'); // 窗口
    const thresholdLine = text.split('\n').find((l) => l.includes('threshold')) ?? '';
    expect(thresholdLine).toMatch(/threshold: 1000/); // 有效阈值 = 基数
    expect(thresholdLine).not.toContain('8000'); // 不再是退避后的 8 倍值
    expect(text).not.toMatch(/退避倍数|multiplier|backoff/i); // 全文无倍数显示
    expect(text).toContain('3'); // defer streak
    // 块表概要：总数 / 可压总量 / 保护尾区大小
    expect(text).toContain('strata:tx9'); // 最近压缩事务 id
    expect(text).toContain('321'); // 释放量
    expect(text.toLowerCase()).toMatch(/lock|free|无锁|空闲/);
  });

  it('工具调用计数进 status：取回面 0 次被显式显示（2026-12-12 可观测性改进）', () => {
    const state = reduceEvents([
      makeSystem(0, 'sys!'),
      makeUser(1, 'user-one '.repeat(4)),
      makeAssistant(2, 'assistant-two '.repeat(4)),
      makeToolCall(3, 1, 'context_compress'),
      makeToolCall(4, 1, 'context_compress'),
      makeToolCall(5, 1, 'read'),
    ]);
    const snap = buildSnapshot(state, {
      stepTokens: mintStepTokens(1000),
      calibrateTokens: mintCalibrateTokens(1000),
      contextWindow: 200000,
    });

    const en = renderStatus(snap, runtimeWith({}), CONFIG, { locale: 'en' });
    const callsLine = en.split('\n').find((l) => l.includes('tool calls')) ?? '';
    expect(callsLine).toContain('context_compress 2');
    // 关键指标即使为 0 也必须在场（「从未行使」不能是隐藏事实）
    expect(callsLine).toContain('context_retrieve 0');
    expect(callsLine).toContain('context_search 0');
    // 其余实际用过的工具按名落账（不是只白名单三个名字）
    expect(callsLine).toContain('read 1');
    expect(en).toContain('compressions landed');

    const zh = renderStatus(snap, runtimeWith({}), CONFIG, { locale: 'zh' });
    expect(zh).toContain('工具调用');
    expect(zh).toContain('已落地压缩');
  });

  it('orphan start 时锁状态显示 ORPHAN_START 与事务 id', () => {
    const state = reduceEvents([
      makeSystem(0, 'sys!'),
      makeUser(1, 'user-one '.repeat(4)),
      asEv(makeCompactionStart(2, 'native-orphan-1', 0)),
      asEv(makeTurnEnd(3, 0)),
    ]);
    const snap = buildSnapshot(state, { stepTokens: mintStepTokens(1000), calibrateTokens: mintCalibrateTokens(1000), contextWindow: 200000 });
    const text = renderStatus(snap, runtimeWith({}), CONFIG, { locale: 'en' });
    expect(text).toContain('ORPHAN_START');
    expect(text).toContain('native-orphan-1');
  });

  it('active 锁时显示 LOCKED 与事务 id', () => {
    const state = reduceEvents([
      makeSystem(0, 'sys!'),
      makeUser(1, 'user-one '.repeat(4)),
      asEv(makeCompactionStart(2, 'tx-active', 0)),
    ]);
    const snap = buildSnapshot(state, { stepTokens: mintStepTokens(1000), calibrateTokens: mintCalibrateTokens(1000), contextWindow: 200000 });
    const text = renderStatus(snap, runtimeWith({}), CONFIG, { locale: 'en' });
    expect(text).toContain('LOCKED');
    expect(text).toContain('tx-active');
  });

  it('缺失字段标 unknown：缺窗口、计量非有限、基线未校准', () => {
    const snap = txSnapshot({ tokens: Number.NaN });
    const rt = runtimeWith({ stepBaselineTokens: Number.NaN });
    const text = renderStatus(snap, rt, CONFIG, { locale: 'en' });
    expect(text).toContain('unknown');
    // 至少三处缺失面各自命中 unknown（压力/窗口/增长余量）
    const unknownCount = text.split('unknown').length - 1;
    expect(unknownCount).toBeGreaterThanOrEqual(3);
  });

  it('无压缩事务时事务区标 unknown/无（不编造记录）', () => {
    const snap = standardSnapshot({ tokens: 5000, contextWindow: 200000 });
    const text = renderStatus(snap, runtimeWith({}), CONFIG, { locale: 'en' });
    expect(text.toLowerCase()).toMatch(/unknown|none|no recent|无最近|暂无/);
  });

  it('zh 档状态字段同样齐全（锁/块/事务要点）', () => {
    const snap = txSnapshot({ tokens: 6000, contextWindow: 200000 });
    const rt = runtimeWith({ stepBaselineTokens: 5000, defer: { streak: 1 } });
    const text = renderStatus(snap, rt, CONFIG, { locale: 'zh' });
    expect(text).toContain('6000');
    expect(text).toContain('strata:tx9');
    expect(text).toContain('321');
  });
});

describe('展示同口径（结构修复 §3.4：增长行走 stepTokens − stepBaseline，压力行读 calibrateTokens）', () => {
  function divergentSnapshot(meter: {
    stepTokens: number;
    calibrateTokens?: number;
    contextWindow?: number;
  }) {
    const state = reduceEvents([makeSystem(0, 'sys!'), makeUser(1, 'user-alpha '.repeat(4))]);
    return buildSnapshot(state, {
      stepTokens: mintStepTokens(meter.stepTokens),
      ...(meter.calibrateTokens !== undefined
        ? { calibrateTokens: mintCalibrateTokens(meter.calibrateTokens) }
        : {}),
      ...(meter.contextWindow !== undefined ? { contextWindow: meter.contextWindow } : {}),
    });
  }

  it('step 与 calibrate 悬殊时增长行按步进口径（2000−1500=500），压力行显示 calibrate 数', () => {
    const snap = divergentSnapshot({ stepTokens: 2000, calibrateTokens: 99999, contextWindow: 200000 });
    const rt = runtimeWith({ stepBaselineTokens: 1500 });
    const text = renderStatus(snap, rt, CONFIG, { locale: 'en' });
    expect(text).toMatch(/growth: 500 /);
    expect(text).toContain('99999'); // pressure row reads calibrate caliber
    expect(text).not.toContain('98499'); // calibrate-minus-baseline must never appear
  });

  it('calibrate 缺失时压力行标 unknown 不回落 stepTokens，增长行仍按步进口径', () => {
    const snap = divergentSnapshot({ stepTokens: 2000, contextWindow: 200000 });
    const rt = runtimeWith({ stepBaselineTokens: 1500 });
    const text = renderStatus(snap, rt, CONFIG, { locale: 'en' });
    const pressureLine = text.split('\n').find((l) => l.startsWith('pressure:')) ?? '';
    expect(pressureLine).toContain('unknown');
    expect(pressureLine).not.toMatch(/\b2000\b/); // stepTokens 数值不得回落进压力行
    expect(text).toMatch(/growth: 500 /);
  });
});

describe('renderNudgeList 恒有行契约（P1 §7.2：顺序与集合逐行锁定）', () => {
  const snap = standardSnapshot({ tokens: 5000, contextWindow: 200000 });
  const cfg1 = { ...CONFIG, preserveRecentBlocks: 1, minCandidateTokens: 1 };

  it('zh 正常形态：标题→intent→压力→候选头→候选行→排除→下限→生效→纪律尾句', () => {
    const text = renderNudgeList(snap, cfg1, {
      decision: 'regular', locale: 'zh', growthTokens: 51000,
      plan: planOf(snap, cfg1), intent: 'advisory',
    });
    const lines = text.split('\n');
    const idx = (frag: string) => lines.findIndex((l) => l.includes(frag));
    const order = [
      idx('增长约 51000'),
      idx('建议处理下列候选'),
      idx('当前压力'),
      idx('候选区间'),
      idx('1. b1'),
      idx('未列入'),
      idx('摘要下限'),
      idx('本提醒自下一步起生效'),
      idx('若压，优先覆盖整段讨论'),
    ];
    for (const i of order) expect(i).toBeGreaterThanOrEqual(0);
    for (let i = 1; i < order.length; i++) expect(order[i]).toBeGreaterThan(order[i - 1]);
    expect(lines[lines.length - 1]).toContain('若压，优先覆盖整段讨论'); // 纪律尾句恒尾行
  });

  it('directive：首行换指令口吻且无纪律尾句', () => {
    const text = renderNudgeList(snap, cfg1, {
      decision: 'regular', locale: 'en', growthTokens: 51000,
      plan: planOf(snap, cfg1), intent: 'directive',
    });
    expect(text).toContain('Please handle this first');
    expect(text).not.toContain('Advice: safe to ignore');
  });

  it('无候选三源：评估失败 / 全低于下限 / 真无候选 各自成句', () => {
    const failed = renderNudgeList(snap, cfg1, { decision: 'emergency', locale: 'zh' });
    expect(failed).toContain('候选评估失败');
    const below = renderNudgeList(snap, { ...CONFIG, preserveRecentBlocks: 1 }, {
      decision: 'emergency', locale: 'zh',
      plan: planOf(snap, { ...CONFIG, preserveRecentBlocks: 1 }),
    });
    expect(below).toContain('低于单区间下限');
    expect(below).toContain('可压总量约 12 tokens');
    const none = renderNudgeList(snap, { ...CONFIG, preserveRecentBlocks: 99 }, {
      decision: 'emergency', locale: 'zh',
      plan: planOf(snap, { ...CONFIG, preserveRecentBlocks: 99 }),
    });
    expect(none).toContain('当前无可压候选');
    expect(none).not.toContain('候选评估失败');
  });
});

describe('renderNudgeList 检查点处置建议行（P2 §5 L2）', () => {
  /** 长摘要检查点面：summaryLens 为各检查点摘要字符数（tokens≈len/4），检查点间夹 user 块。 */
  function longCheckpointSnapshot(summaryLens: number[]) {
    const events: Ev[] = [asEv(makeSystem(0, 'sys!'))];
    let seq = 1;
    summaryLens.forEach((len, idx) => {
      events.push(asEv(makeUser(seq, `u${idx}`)));
      const userSeq = seq;
      seq++;
      events.push(asEv(makeReplaceCheckpoint(seq, `strata:tx${idx}`, [userSeq], 's'.repeat(len))));
      seq++;
    });
    events.push(asEv(makeUser(seq, 'tail')));
    return buildSnapshot(reduceEvents(events), {
      stepTokens: mintStepTokens(5000),
      calibrateTokens: mintCalibrateTokens(5000),
    });
  }

  const checkpointIds = (snap: ReturnType<typeof longCheckpointSnapshot>) =>
    snap.surfaceBlocks.filter((b) => b.kind === 'checkpoint').map((b) => b.id);

  it('ok 路径：retire/rewrite 两行在摘要下限行之后、生效行之前', () => {
    const snap = longCheckpointSnapshot([1600, 2400]); // 400 / 600 tokens
    const [oldId, latestId] = checkpointIds(snap);
    const cfg = { ...CONFIG, preserveRecentBlocks: 1, minCandidateTokens: 1 };
    const text = renderNudgeList(snap, cfg, {
      decision: 'regular', locale: 'zh', growthTokens: 51000,
      plan: planOf(snap, cfg), intent: 'advisory',
    });
    expect(text).toContain('可退休');
    expect(text).toContain(oldId);
    expect(text).toContain('context_rewrite');
    expect(text).toContain(latestId);
    const lines = text.split('\n');
    const idx = (frag: string) => lines.findIndex((l) => l.includes(frag));
    expect(idx('摘要下限')).toBeGreaterThanOrEqual(0);
    expect(idx('摘要下限')).toBeLessThan(idx('可退休'));
    expect(idx('可退休')).toBeLessThan(idx('摘要偏长'));
    expect(idx('摘要偏长')).toBeLessThan(idx('本提醒自下一步起生效'));
  });

  it('empty 路径：listed=0 但建议存在时 rewrite 行照出（不被无候选句吞掉）', () => {
    const snap = longCheckpointSnapshot([2400]); // 最新检查点 600 tokens
    const [onlyId] = checkpointIds(snap);
    const cfg = { ...CONFIG, preserveRecentBlocks: 99 };
    const text = renderNudgeList(snap, cfg, {
      decision: 'emergency', locale: 'zh', plan: planOf(snap, cfg),
    });
    expect(text).toContain('当前无可压候选');
    expect(text).toContain('摘要偏长');
    expect(text).toContain(onlyId);
  });

  it('failed 路径（无 plan）：建议行结构上不出', () => {
    const snap = longCheckpointSnapshot([1600, 2400]);
    const text = renderNudgeList(snap, CONFIG, { decision: 'emergency', locale: 'zh' });
    expect(text).toContain('候选评估失败');
    expect(text).not.toContain('可退休');
    expect(text).not.toContain('context_rewrite');
  });

  it('emergency 与常规同行：emergency 档带 plan 时建议行出现', () => {
    const snap = longCheckpointSnapshot([1600, 2400]);
    const cfg = { ...CONFIG, preserveRecentBlocks: 1, minCandidateTokens: 1 };
    const text = renderNudgeList(snap, cfg, {
      decision: 'emergency', locale: 'zh', plan: planOf(snap, cfg),
    });
    expect(text).toContain('可退休');
    expect(text).toContain('摘要偏长');
  });

  it('cap 情形：retire 只列前 3（降序），余数以「等 N 个」收尾', () => {
    const snap = longCheckpointSnapshot([3600, 3200, 2800, 2400, 2000, 2400]);
    const ids = checkpointIds(snap); // 900/800/700/600/500 + 最新 600
    const cfg = { ...CONFIG, preserveRecentBlocks: 0, minCandidateTokens: 100000 };
    const text = renderNudgeList(snap, cfg, {
      decision: 'regular', locale: 'zh', growthTokens: 51000, plan: planOf(snap, cfg),
    });
    const retireLine = text.split('\n').find((l) => l.includes('可退休')) ?? '';
    expect(retireLine).toContain('等 2 个');
    expect(retireLine).toContain(ids[0]);
    expect(retireLine).toContain(ids[1]);
    expect(retireLine).toContain(ids[2]);
    expect(retireLine).not.toContain(ids[3]); // 600-token 第 4 候选只进 overflow 计数
    expect(retireLine).not.toContain(ids[4]);
  });

  it('无建议时建议行不出（标准面小检查点 < 门槛）', () => {
    const snap = standardSnapshot({ tokens: 5000, contextWindow: 200000 });
    const cfg = { ...CONFIG, preserveRecentBlocks: 1, minCandidateTokens: 1 };
    const text = renderNudgeList(snap, cfg, {
      decision: 'regular', locale: 'zh', growthTokens: 51000, plan: planOf(snap, cfg),
    });
    expect(text).not.toContain('可退休');
    expect(text).not.toContain('context_rewrite');
  });
});

describe('renderStatus 检查点处置建议回显（P2 §5 L4）', () => {
  function longCpSnapshot(summaryLens: number[]) {
    const events: Ev[] = [asEv(makeSystem(0, 'sys!'))];
    let seq = 1;
    summaryLens.forEach((len, idx) => {
      events.push(asEv(makeUser(seq, `u${idx}`)));
      const userSeq = seq;
      seq++;
      events.push(asEv(makeReplaceCheckpoint(seq, `strata:tx${idx}`, [userSeq], 's'.repeat(len))));
      seq++;
    });
    events.push(asEv(makeUser(seq, 'tail')));
    return buildSnapshot(reduceEvents(events), {
      stepTokens: mintStepTokens(5000),
      calibrateTokens: mintCalibrateTokens(5000),
    });
  }

  const suggestionsOf = (snap: ReturnType<typeof longCpSnapshot>) =>
    deriveSuggestions(assessSurface(snap, CONFIG), CONFIG);

  it('relevant：建议行在检查点折叠行之后出现（retire+rewrite）', () => {
    const snap = longCpSnapshot([1600, 2400]);
    const text = renderStatus(snap, runtimeWith({}), CONFIG, {
      locale: 'zh', lifecycleSuggestions: suggestionsOf(snap),
    });
    expect(text).toContain('可退休');
    expect(text).toContain('摘要偏长');
    const lines = text.split('\n');
    const idx = (frag: string) => lines.findIndex((l) => l.includes(frag));
    expect(idx('已折叠')).toBeGreaterThanOrEqual(0);
    expect(idx('已折叠')).toBeLessThan(idx('可退休'));
  });

  it('all：建议行出现', () => {
    const snap = longCpSnapshot([1600, 2400]);
    const text = renderStatus(snap, runtimeWith({}), CONFIG, {
      locale: 'zh', blocks: 'all', lifecycleSuggestions: suggestionsOf(snap),
    });
    expect(text).toContain('可退休');
  });

  it('none：建议行不出', () => {
    const snap = longCpSnapshot([1600, 2400]);
    const text = renderStatus(snap, runtimeWith({}), CONFIG, {
      locale: 'zh', blocks: 'none', lifecycleSuggestions: suggestionsOf(snap),
    });
    expect(text).not.toContain('可退休');
    expect(text).not.toContain('摘要偏长');
  });

  it('不传 lifecycleSuggestions 时不出（缺省兼容）', () => {
    const snap = longCpSnapshot([1600, 2400]);
    const text = renderStatus(snap, runtimeWith({}), CONFIG, { locale: 'zh' });
    expect(text).not.toContain('可退休');
  });
});

describe('renderNudgeList 连续忽略升级行（deferThreshold 触发、仅 regular 档）', () => {
  const snap = standardSnapshot({ tokens: 5000, contextWindow: 200000 });
  // CONFIG.deferThreshold 为默认值 3
  const cfg = { ...CONFIG, preserveRecentBlocks: 1 };
  const EN_ESCALATED_3 =
    'Ignored 3 nudges in a row: every deferral has left more candidates to accumulate and pushed the summary floor higher — waiting longer only means writing more summary in one go. Submit the consumed part now.';
  const ZH_ESCALATED_3 =
    '已连续忽略提醒 3 次：每次推迟都让候选多积一段、摘要下限跟着涨——再等下去，一次要写的摘要只会更多。现在先把已消费的部分提交掉。';

  it('(a) regular + streak=3（达阈值）→ 升级行在 intent 首行之后、压力行之后且 {streak} 已替换（P1 恒有行序）', () => {
    const text = renderNudgeList(snap, cfg, { decision: 'regular', locale: 'en', streak: 3 });
    const lines = text.split('\n');
    expect(text).toContain(EN_ESCALATED_3);
    expect(text).not.toContain('{streak}');
    // 恒有行序：标题(0) → intent 首行(1) → 压力行(2) → 升级行(其后)
    expect(lines[1]).toContain('Handle the candidates below');
    expect(lines[2]).toContain('Current pressure');
    expect(lines[3]).toContain('Ignored 3 nudges in a row');
  });

  it('(b) regular + streak=2（未达阈值）→ 不含升级行', () => {
    const text = renderNudgeList(snap, cfg, { decision: 'regular', locale: 'en', streak: 2 });
    expect(text).not.toContain('Ignored');
    expect(text).not.toContain('nudges in a row');
    expect(text).not.toContain('{streak}');
  });

  it('(c) emergency + streak=9 → 不含升级行', () => {
    const text = renderNudgeList(snap, cfg, { decision: 'emergency', locale: 'en', streak: 9 });
    expect(text).not.toContain('Ignored');
    expect(text).not.toContain('nudges in a row');
    expect(text).not.toContain('{streak}');
  });

  it('(d) decision=undefined + streak=9 → 不含升级行（显式判据钉住）', () => {
    const text = renderNudgeList(snap, cfg, { locale: 'en', streak: 9 });
    expect(text).not.toContain('Ignored');
    expect(text).not.toContain('nudges in a row');
    expect(text).not.toContain('{streak}');
  });

  it('(e) zh 档 streak=3 → 含 zh 定稿升级行（{streak} 已替换为 3）', () => {
    const text = renderNudgeList(snap, cfg, { decision: 'regular', locale: 'zh', streak: 3 });
    expect(text).toContain(ZH_ESCALATED_3);
    expect(text).not.toContain('{streak}');
  });

  it('(e) en 档 streak=3 → 含 en 定稿升级行（{streak} 已替换为 3）', () => {
    const text = renderNudgeList(snap, cfg, { decision: 'regular', locale: 'en', streak: 3 });
    expect(text).toContain(EN_ESCALATED_3);
    expect(text).not.toContain('{streak}');
  });
});

describe('renderNudgeList 常规档触发依据（增长量标题）与部分区间口径', () => {
  const snap = standardSnapshot({ tokens: 5000, contextWindow: 200000 });
  const cfg = { ...CONFIG, preserveRecentBlocks: 1 };

  it('传入 growthTokens 时标题含增长量与阈值、无占位残留', () => {
    const text = renderNudgeList(snap, cfg, { decision: 'regular', locale: 'zh', growthTokens: 58000 });
    expect(text).toContain('58000');
    expect(text).toContain('阈值 1000'); // 本文件 CONFIG.growthTokens=1000，阈值即基数
    expect(text).not.toContain('{growth}');
    expect(text).not.toContain('{threshold}');
  });

  it('未传 growthTokens 时用无数字标题、含候选头口径且无占位残留', () => {
    const cfg1 = { ...cfg, minCandidateTokens: 1 };
    const text = renderNudgeList(snap, cfg1, { decision: 'regular', locale: 'zh', plan: planOf(snap, cfg1) });
    expect(text).toContain('候选');
    expect(text).toContain('候选区间');
    expect(text).not.toContain('{growth}');
    expect(text).not.toContain('{threshold}');
  });

  it('紧急档保留窗口与占比（判定依据本身）', () => {
    const text = renderNudgeList(snap, cfg, { decision: 'emergency', locale: 'en' });
    expect(text).toContain('of window');
    expect(text).toContain('%');
  });
});

describe('renderNudgeList 摘要下限行（G6 契约前移：逐候选合计，与门判定同源 summaryFloorChars）', () => {
  it('候选行后出逐候选下限行（数字与 summaryFloorChars 同源）；位置在生效提示前', () => {
    const snap = standardSnapshot({ tokens: 5000, contextWindow: 200000 });
    const cfg = { ...CONFIG, preserveRecentBlocks: 1, minCandidateTokens: 1 };
    // 唯一候选 = b1（12 tokens）：下限 = summaryFloorChars(12) = 50（绝对下限）
    const b1 = snap.surfaceBlocks.find((b) => b.id === 'b1');
    expect(b1).toBeDefined();
    const floor = summaryFloorChars(b1?.tokens ?? 0);
    const zh = renderNudgeList(snap, cfg, { decision: 'regular', locale: 'zh', plan: planOf(snap, cfg) });
    expect(zh).toContain(`候选 1 ≥ ${floor} 字符`);
    expect(zh).toContain(`合计 ≥ ${floor} 字符`);
    const zhLines = zh.split('\n');
    const candIdx = zhLines.findIndex((l) => l.includes('1. b1'));
    const footerIdx = zhLines.findIndex((l) => l.includes('摘要下限'));
    const effectiveIdx = zhLines.findIndex((l) => l.includes('本提醒自下一步起生效'));
    expect(candIdx).toBeGreaterThanOrEqual(0);
    expect(footerIdx).toBeGreaterThan(candIdx);
    expect(effectiveIdx).toBeGreaterThan(footerIdx);
    expect(zh).not.toContain('未消费完的保留');
    expect(zh).not.toContain('拿不准的区间保留');
    expect(zh).not.toContain('已消费完的区间可以先提交');

    const en = renderNudgeList(snap, cfg, { decision: 'regular', locale: 'en', plan: planOf(snap, cfg) });
    expect(en).toContain(`candidate 1 ≥ ${floor} chars`);
    expect(en).toContain(`total ≥ ${floor} chars`);
  });

  it('可压总量为 0（全块受保护）时走无候选句、下限行缺席', () => {
    const snap = standardSnapshot({ tokens: 5000, contextWindow: 200000 });
    // preserveRecentBlocks 足够大覆盖全部非检查点块 + 最新检查点块 → 可压总量 0
    const cfg = { ...CONFIG, preserveRecentBlocks: 99, minCandidateTokens: 1 };
    const protectedIds = computeProtectedBlocks(snap, cfg);
    const compressible = snap.surfaceBlocks
      .filter((b) => !protectedIds.has(b.id) && b.kind !== 'unknown')
      .reduce((sum, b) => sum + b.tokens, 0);
    expect(compressible).toBe(0);
    const zh = renderNudgeList(snap, cfg, { decision: 'regular', locale: 'zh', plan: planOf(snap, cfg) });
    expect(zh).toContain('当前无可压候选');
    expect(zh).not.toContain('摘要下限');
    expect(zh).not.toContain('候选区间（旧→新');
    const en = renderNudgeList(snap, cfg, { decision: 'regular', locale: 'en', plan: planOf(snap, cfg) });
    expect(en).toContain('No compressible candidates');
    expect(en).not.toContain('Summary floors');
  });
});

describe('renderStatus 可压总量排除 unknown 块（与 nudge 不可压口径一致）', () => {
  it('(f) 含 unknown 块（25 tokens）的快照：可压总量 = 手算排除 unknown 后之和（160+40=200，非 225）', () => {
    const state = reduceEvents([
      makeSystem(0, 'sys!'),
      makeAssistant(1, 'assistant-large '.repeat(40)), // 640 chars -> 160 tokens
      makeUnknown(2, 'unknown-x '.repeat(10)), // 100 chars -> 25 tokens（不可压，须排除）
      makeAssistant(3, 'assistant-small '.repeat(10)), // 160 chars -> 40 tokens
    ]);
    const snap = buildSnapshot(state, {
      stepTokens: mintStepTokens(96000),
      calibrateTokens: mintCalibrateTokens(96000),
      contextWindow: 100000,
    });
    expect(snap.surfaceBlocks.map((b) => [b.id, b.kind, b.tokens])).toEqual([
      ['b0', 'assistant', 160],
      ['b1', 'unknown', 25],
      ['b2', 'assistant', 40],
    ]);
    const cfg = { ...CONFIG, preserveRecentBlocks: 0 };
    const text = renderStatus(snap, runtimeWith({}), cfg, { locale: 'en' });
    const blocksLine = text.split('\n').find((l) => l.includes('compressible tokens')) ?? '';
    expect(blocksLine).toMatch(/compressible tokens: 200(?!\d)/);
    expect(blocksLine).not.toMatch(/compressible tokens: 225(?!\d)/);
  });
});

describe('renderStatus anchorGrowthOverride（Task 4 §5.6：anchor 模式只读现算值出口）', () => {
  // stepTokens=6000、基线 5000、阈值 1000（本文件 CONFIG）：现行增长行 = 1000/1000/0。
  const snap = standardSnapshot({ tokens: 6000, contextWindow: 200000 });
  const rt = runtimeWith({ stepBaselineTokens: 5000 });

  it('override 在场：增长行用 override 原值（含负值）+ 来源标识，remaining 公式不变', () => {
    const en = renderStatus(snap, rt, CONFIG, { locale: 'en', anchorGrowthOverride: -3000 });
    const enLine = en.split('\n').find((l) => l.includes('growth:')) ?? '';
    // remaining = max(0, 1000 - (-3000)) = 4000：负增长原值代入，不钳为 0
    expect(enLine).toBe('growth: -3000 · next-nudge threshold: 1000 · growth remaining until next nudge: 4000 · anchor cumulative');
    const zh = renderStatus(snap, rt, CONFIG, { locale: 'zh', anchorGrowthOverride: 2500 });
    const zhLine = zh.split('\n').find((l) => l.includes('当前增长')) ?? '';
    expect(zhLine).toBe('当前增长: 2500 · 下次提醒阈值: 1000 · 距下次提醒还差: 0 · 锚定累计');
  });

  it('override 缺省：与现行逐字一致（heuristic 字节面），且仅增长行不同', () => {
    const plain = renderStatus(snap, rt, CONFIG, { locale: 'en' });
    const plainLine = plain.split('\n').find((l) => l.includes('growth:')) ?? '';
    expect(plainLine).toBe('growth: 1000 · next-nudge threshold: 1000 · growth remaining until next nudge: 0');
    expect(plain).not.toContain('anchor cumulative');
    expect(plain).not.toContain('锚定累计');

    const overridden = renderStatus(snap, rt, CONFIG, { locale: 'en', anchorGrowthOverride: 1000 });
    const plainLines = plain.split('\n');
    const overLines = overridden.split('\n');
    expect(overLines).toHaveLength(plainLines.length);
    overLines.forEach((line, i) => {
      if (plainLines[i]?.includes('growth:')) {
        // 同值 override：仅行尾多来源标识段，其余逐字不变
        expect(line).toBe(`${plainLines[i]} · anchor cumulative`);
      } else {
        expect(line).toBe(plainLines[i]);
      }
    });
  });

  it('override 非有限：回退现行步进差口径（finiteNumber 纪律，与未知字段同规）', () => {
    const plain = renderStatus(snap, rt, CONFIG, { locale: 'en' });
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(renderStatus(snap, rt, CONFIG, { locale: 'en', anchorGrowthOverride: bad })).toBe(plain);
    }
  });

  it('override 在场时不依赖步进基线可用性：基线 NaN 仍呈现现算值与来源标识', () => {
    const rtNaN = runtimeWith({ stepBaselineTokens: Number.NaN });
    const text = renderStatus(snap, rtNaN, CONFIG, { locale: 'en', anchorGrowthOverride: 700 });
    const line = text.split('\n').find((l) => l.includes('growth:')) ?? '';
    expect(line).toContain('growth: 700');
    expect(line).toContain('anchor cumulative');
    expect(line).not.toContain('unknown');
  });
});

describe('renderStatus 块表（B1：bN 位置坐标漂移，压前先核对身份）', () => {
  const rt = runtimeWith({});

  it('缺省 relevant：列全部非检查点块 + 最新检查点，更早检查点折叠为计数', () => {
    const snap = twoCheckpointSnapshot();
    const text = renderStatus(snap, rt, CONFIG, { locale: 'en' });
    expect(text).toContain('block table (bN positions drift; check node seqs/kind before compressing):');

    const cps = snap.surfaceBlocks.filter((b) => b.kind === 'checkpoint');
    expect(cps.length).toBe(2);
    const tail = snap.surfaceBlocks.filter((b) => b.kind !== 'checkpoint');
    for (const block of tail) {
      expect(text).toContain(` ${block.id} [${block.kind}] `);
    }
    const latest = cps[cps.length - 1];
    expect(text).toContain(` ${latest.id} [checkpoint] `);
    expect(text).not.toContain(` ${cps[0].id} [checkpoint] `);
    expect(text).toContain('plus 1 earlier checkpoint(s) collapsed (blocks:all lists them)');
  });

  it('all：逐块全列、无折叠行；硬软两级标记分流（最新检查点/standing 硬，尾区软）', () => {
    const snap = twoCheckpointSnapshot();
    const text = renderStatus(snap, rt, CONFIG, { locale: 'en', blocks: 'all' });
    for (const block of snap.surfaceBlocks) {
      expect(text).toContain(` ${block.id} [${block.kind}] `);
    }
    expect(text).not.toContain('collapsed');

    const cps = snap.surfaceBlocks.filter((b) => b.kind === 'checkpoint');
    const latest = cps[cps.length - 1];
    const earlier = cps[0];
    const line = (id: string) => text.split('\n').find((l) => l.trimStart().startsWith(`${id} [`)) ?? '';
    expect(line(latest.id)).toContain('protected, cannot force');
    // 更早的检查点既非硬保护（只有最新检查点算）也非软保护（软集只收非检查点）→ 无标记
    expect(line(earlier.id)).not.toContain('cannot force');
    expect(line(earlier.id)).not.toContain('force-able');
    const tail = snap.surfaceBlocks.filter((b) => b.kind !== 'checkpoint').pop();
    expect(line(tail!.id)).toContain('tail, force-able');
  });

  it('矩阵 13：四态共现——protect-all 全保 / latest-only 最新硬保 / 被取代可压 / 尾区软保', () => {
    // 面：b0 指令族(全保) b1 旧快照(被取代) b2/b3 user b4 最新快照 b5 user b6 最新检查点
    const snap = buildSnapshot(
      reduceEvents([
        makeStanding(1, 'instructions-baseline', 'agent-instructions:baseline'),
        makeStanding(2, 'runtime-snapshot-old', 'runtime-context:snapshot'),
        makeUser(3, 'u1'),
        makeUser(4, 'u2'),
        makeStanding(5, 'runtime-snapshot-new', 'runtime-context:snapshot'),
        makeUser(6, 'u3'),
        makeCheckpoint(7, 'c1', [1, 2, 3, 4, 5, 6]),
      ]),
      { stepTokens: mintStepTokens(100) },
    );
    const config: PluginConfig = { ...CONFIG, preserveRecentBlocks: 1 };
    const text = renderStatus(snap, rt, config, { locale: 'en', blocks: 'all' });
    const line = (id: string) => text.split('\n').find((l) => l.trimStart().startsWith(`${id} [`)) ?? '';

    expect(line('b0')).toContain('protected, cannot force'); // protect-all 键
    expect(line('b4')).toContain('protected, cannot force'); // latest-only 最新块
    expect(line('b6')).toContain('protected, cannot force'); // 最新检查点
    expect(line('b1')).toContain('superseded, compressible'); // 被取代块：第四级标记
    expect(line('b1')).not.toContain('cannot force');
    expect(line('b5')).toContain('tail, force-able'); // 软保护尾块
  });

  it('矩阵 13（zh）：被取代块标 `已取代·可压`，与硬/软两标记互斥', () => {
    const snap = buildSnapshot(
      reduceEvents([
        makeStanding(1, 'runtime-snapshot-old', 'runtime-context:snapshot'),
        makeUser(2, 'u1'),
        makeStanding(3, 'runtime-snapshot-new', 'runtime-context:snapshot'),
      ]),
      { stepTokens: mintStepTokens(100) },
    );
    const text = renderStatus(snap, rt, { ...CONFIG, preserveRecentBlocks: 1 }, {
      locale: 'zh',
      blocks: 'all',
    });
    const line = (id: string) => text.split('\n').find((l) => l.trimStart().startsWith(`${id} [`)) ?? '';
    expect(line('b0')).toContain('已取代·可压');
    expect(line('b0')).not.toContain('受保护·不可 force');
    expect(line('b2')).toContain('受保护·不可 force');
  });

  it('none：不出块表小节（其余字段照常）', () => {    const snap = twoCheckpointSnapshot();
    const text = renderStatus(snap, rt, CONFIG, { locale: 'en', blocks: 'none' });
    expect(text).not.toContain('block table');
    expect(text).toContain('surface blocks:');
  });

  it('zh 档标签齐备（块表标题 / 两级标记 / 折叠句）', () => {
    const snap = twoCheckpointSnapshot();
    const text = renderStatus(snap, rt, CONFIG, { locale: 'zh' });
    expect(text).toContain('块表（bN 位置会漂移，压前先核对 node seqs/种类）');
    expect(text).toContain('另有 1 个更早的检查点已折叠（blocks:all 全列）');
    const latest = snap.surfaceBlocks.filter((b) => b.kind === 'checkpoint').pop();
    expect(text).toContain(`${latest?.id} [checkpoint]`);
    // 尾区软保护在中文化文案里标注
    const tail = snap.surfaceBlocks.filter((b) => b.kind !== 'checkpoint').pop();
    expect(text.split('\n').find((l) => l.trimStart().startsWith(`${tail?.id} [`)) ?? '').toContain('尾区·可 force');
  });

  it('nudge 不出块表标题：保护级别只经排除汇总行呈现（块行归 status，P1）', () => {
    const snap = standardSnapshot({ tokens: 5000 });
    const cfg1 = { ...CONFIG, preserveRecentBlocks: 1, minCandidateTokens: 1 };
    const nudge = renderNudgeList(snap, cfg1, { locale: 'en', plan: planOf(snap, cfg1) });
    expect(nudge).not.toContain('block table');
    expect(nudge).toContain('hard-protected');
    expect(nudge).toContain('tail');
    expect(nudge).not.toContain('cannot force');
  });
});

describe('seq 记号（2026-12-13 统一：集合语义与范围语义分开出口）', () => {
  const rt = runtimeWith({});
  const snapOf = (events: Ev[]) =>
    buildSnapshot(reduceEvents(events), {
      stepTokens: mintStepTokens(5000),
      calibrateTokens: mintCalibrateTokens(5000),
    });

  it('块表：块内节点不连续（中间夹 tool/call）时列集合，不报首末跨度', () => {
    const snap = snapOf([
      makeSystem(0, 'sys!'),
      makeUser(1, 'user-alpha '.repeat(4)),
      makeAssistant(2, 'assistant-beta '.repeat(8)),
      makeToolCall(3, 1, 'read_file'),
      makeToolResult(4, 'tool-result '.repeat(4)),
    ]);
    const text = renderStatus(snap, rt, CONFIG, { locale: 'en' });
    expect(text).toContain('(seq [2,4])');
    expect(text).not.toContain('(seq 2..4)');
  });

  it('块表：节点连续时仍写裸跨度（不让人人带方括号）', () => {
    const snap = snapOf([
      makeSystem(0, 'sys!'),
      makeUser(1, 'user-alpha '.repeat(4)),
      makeAssistant(2, 'assistant-beta '.repeat(8)),
      makeToolResult(3, 'tool-result '.repeat(4)),
    ]);
    const text = renderStatus(snap, rt, CONFIG, { locale: 'en', blocks: 'all' });
    expect(text).toContain('(seq 2..3)');
    expect(text).not.toContain('(seq [2,3])');
  });

  it('最近压缩事务行：数 shadowed 集合元素个数，形如 span A..B seqs=N', () => {
    const snap = snapOf([
      makeSystem(0, 'sys!'),
      makeUser(1, 'user-alpha '.repeat(4)),
      makeAssistant(2, 'assistant-beta '.repeat(8)),
      makeToolCall(3, 1, 'read_file'),
      makeToolResult(4, 'tool-result '.repeat(4)),
      makeCompactionStart(5, 'native:c1', 1),
      makeSummary(6, 'native:c1', [1, 4], 900),
      makeCompactionEnd(7, 'native:c1', 1),
    ]);
    const text = renderStatus(snap, rt, CONFIG, { locale: 'en' });
    expect(text).toContain('span 1..4 seqs=2');
    expect(text).not.toContain('seq 1..4 · ');
  });

  it('块表：块内无节点（空集合）写 (no seqs)，绝不退化成空括号 ()', () => {
    // 空集合块只能由「检查点覆盖但无节点」这一路产生，事件流里不易造，故按显示层口径直接给块。
    const snap = snapOf([makeSystem(0, 'sys!'), makeUser(1, 'user-alpha '.repeat(4))]);
    const empty = {
      ...snap.surfaceBlocks[0]!,
      id: 'b9' as const,
      kind: 'unknown' as const,
      seqs: [] as number[],
      tokens: 42,
    };
    const text = renderStatus({ ...snap, surfaceBlocks: [empty] }, rt, CONFIG, { locale: 'en', blocks: 'all' });
    expect(text).toContain('b9 [unknown] 42 tokens (no seqs)');
    expect(text).not.toMatch(/\(\s*\)/);
  });

  it('块表：节点稀疏且超过上限时退成范围形态并带节点计数', () => {
    const events: Ev[] = [makeSystem(0, 'sys!'), makeUser(1, 'user-alpha '.repeat(4)), makeAssistant(10, 'assistant '.repeat(6))];
    for (let i = 0; i < 6; i++) {
      events.push(makeToolCall(11 + i * 2, i + 1, 'read_file'), makeToolResult(12 + i * 2, 'tool-result '.repeat(3)));
    }
    const text = renderStatus(snapOf(events), rt, CONFIG, { locale: 'en', blocks: 'all' });
    expect(text).toContain('(span 10..22 nodes=7)');
    expect(text).not.toContain('(seq [10,12,14,16,18,20,22])');
  });
});

// ---------------------------------------------------------------------------
// P2 §7.2 退休联动：块表标记优先序、relevant 行序、概要口径、事务 kind 标签。
// ---------------------------------------------------------------------------

interface RetiredSpec {
  kind: string;
  seqs: number[];
  tokens: number;
  retired?: boolean;
}

function handSnap(specs: RetiredSpec[]): Snapshot {
  const surfaceBlocks = specs.map((s, i) => ({
    id: `b${i}` as SurfaceBlockId,
    kind: s.kind as BlockKind,
    seqs: [...s.seqs],
    tokens: s.tokens,
    tier: 0,
    ...(s.retired !== undefined ? { retired: s.retired } : {}),
  }));
  const historyBlocks = surfaceBlocks.map((b, i) => ({ ...b, id: `h${i}` as `h${number}`, shadowed: false }));
  return {
    generation: 0,
    surfaceBlocks,
    historyBlocks,
    bridge: new Map(surfaceBlocks.map((b) => [b.id, [`h0` as `h${number}`]])),
    meter: { stepTokens: mintStepTokens(surfaceBlocks.reduce((sum, b) => sum + b.tokens, 0)) },
    lock: {},
    openTurn: null,
    counts: { modelStepsCompleted: 0, compressCompleted: 0, nativeCompressCompleted: 0, toolCalls: {} },
    compressTransactions: [],
  };
}

/** 六块面：b0 user12 / b1 退休检查点6 / b2 user10 / b3 检查点8 / b4 user10 / b5 最新检查点8 */
function retiredSixSnap(): Snapshot {
  return handSnap([
    { kind: 'user', seqs: [1], tokens: 12 },
    { kind: 'checkpoint', seqs: [2], tokens: 6, retired: true },
    { kind: 'user', seqs: [3], tokens: 10 },
    { kind: 'checkpoint', seqs: [4], tokens: 8 },
    { kind: 'user', seqs: [5], tokens: 10 },
    { kind: 'checkpoint', seqs: [6], tokens: 8 },
  ]);
}

const blockLineIdx = (lines: string[], id: string): number =>
  lines.findIndex((l) => l.startsWith(` ${id} [`));

describe('P2 退休联动：status 块表与概要', () => {
  const rt = runtimeWith({});
  const cfg0: PluginConfig = { ...CONFIG, preserveRecentBlocks: 0 };

  it('all 档：退休标记优先于 tier 标记（双语；退休行不再出硬保护标）', () => {
    const snap = retiredSixSnap();
    const en = renderStatus(snap, rt, cfg0, { locale: 'en', blocks: 'all' });
    const enLine = en.split('\n').find((l) => l.startsWith(' b1 [')) ?? '';
    expect(enLine).toContain('retired · retrieve-only');
    expect(enLine).not.toContain('protected, cannot force');
    const zh = renderStatus(snap, rt, cfg0, { locale: 'zh', blocks: 'all' });
    const zhLine = zh.split('\n').find((l) => l.startsWith(' b1 [')) ?? '';
    expect(zhLine).toContain('已退休·仅取回');
  });

  it('relevant 档行序：非检查点（surface 序）→ 最新检查点 → 退休指针殿后；折叠只数非退休更早检查点', () => {
    const snap = retiredSixSnap();
    const text = renderStatus(snap, rt, cfg0, { locale: 'en' });
    const lines = text.split('\n');
    const order = ['b0', 'b2', 'b4', 'b5', 'b1'].map((id) => blockLineIdx(lines, id));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((x, y) => x - y));
    // b3 为唯一被折叠的非退休更早检查点
    expect(text).toContain('plus 1 earlier checkpoint(s) collapsed (blocks:all lists them)');
    expect(text).toContain('plus 1 retired checkpoint pointer(s) listed at the end');
    // zh 折叠分句同口径
    const zh = renderStatus(snap, rt, cfg0, { locale: 'zh' });
    expect(zh).toContain('另有 1 个更早的检查点已折叠（blocks:all 全列）');
    expect(zh).toContain('另有 1 个退休检查点指针已单列于表尾');
  });

  it('relevant 档：最新检查点为退休指针时只在退休行出现一次（殿后），无单独最新行', () => {
    const snap = handSnap([
      { kind: 'user', seqs: [1], tokens: 12 },
      { kind: 'checkpoint', seqs: [2], tokens: 8 },
      { kind: 'user', seqs: [3], tokens: 10 },
      { kind: 'checkpoint', seqs: [4], tokens: 6, retired: true },
    ]);
    const text = renderStatus(snap, rt, cfg0, { locale: 'en' });
    const lines = text.split('\n').filter((l) => l.startsWith(' b3 ['));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('retired · retrieve-only');
    expect(blockLineIdx(text.split('\n'), 'b2')).toBeLessThan(blockLineIdx(text.split('\n'), 'b3'));
    // 更早的非退休检查点 b1 折叠计数为 1
    expect(text).toContain('plus 1 earlier checkpoint(s) collapsed (blocks:all lists them)');
    expect(text).toContain('plus 1 retired checkpoint pointer(s) listed at the end');
  });

  it('概要行可压总量排除指针 tokens 且与 assessment.compressibleTokens 相等（双轨收口锁）', () => {
    const snap = retiredSixSnap();
    const text = renderStatus(snap, rt, cfg0, { locale: 'en' });
    const line = text.split('\n').find((l) => l.includes('compressible tokens')) ?? '';
    expect(line).toMatch(/compressible tokens: 40(?!\d)/); // 12+10+8+10，指针 6 与最新 8 不计
    expect(assessSurface(snap, cfg0).compressibleTokens).toBe(40);
  });

  it('退休摘要行：退休指针 >0 时出现（块数/指针 tokens/取回说明），=0 时不出现', () => {
    const snap = retiredSixSnap();
    const en = renderStatus(snap, rt, cfg0, { locale: 'en' });
    expect(en).toContain(
      'retired checkpoints 1 block(s) (6 tokens of pointers; originals still retrievable by hN via context_retrieve)',
    );
    const zh = renderStatus(snap, rt, cfg0, { locale: 'zh' });
    expect(zh).toContain('已退休检查点 1 块（指针共 6 tokens，原文仍可按 hN 用 context_retrieve 取回）');
    const none = renderStatus(twoCheckpointSnapshot(), rt, CONFIG, { locale: 'en' });
    expect(none).not.toContain('retired checkpoints');
    expect(none).not.toContain('retired checkpoint pointer(s)');
  });

  it('最近事务行按台账 kind 打标：retire/rewrite 出标，compress（含无 kind 老行）无标', () => {
    const snap: Snapshot = {
      ...retiredSixSnap(),
      compressTransactions: [
        { compactionId: 'strata:retire:c1', origin: 'plugin', kind: 'retire', shadowedSeqs: [1, 2], shadowedTokenCount: 22, endSeq: 9 },
        { compactionId: 'strata:rewrite:c2', origin: 'plugin', kind: 'rewrite', shadowedSeqs: [3], shadowedTokenCount: 10, endSeq: 10 },
        { compactionId: 'strata:tx9', origin: 'plugin', shadowedSeqs: [4], shadowedTokenCount: 8, endSeq: 11 },
      ],
    };
    const text = renderStatus(snap, rt, cfg0, { locale: 'en' });
    const lineOf = (id: string) => text.split('\n').find((l) => l.includes(id)) ?? '';
    expect(lineOf('strata:retire:c1')).toContain('[retire]');
    expect(lineOf('strata:rewrite:c2')).toContain('[rewrite]');
    expect(lineOf('strata:tx9')).not.toContain('[compress]');
  });

  it('nudge 排除行退休分句：retired 桶 >0 时出现（双语），=0 时缺席', () => {
    const snap = handSnap([
      { kind: 'user', seqs: [1], tokens: 600 },
      { kind: 'checkpoint', seqs: [2], tokens: 50, retired: true },
      { kind: 'user', seqs: [3], tokens: 600 },
      { kind: 'checkpoint', seqs: [4], tokens: 50 },
    ]);
    const en = renderNudgeList(snap, cfg0, { decision: 'regular', locale: 'en', plan: planOf(snap, cfg0) });
    expect(en).toContain('retired pointers 1 block(s) 50 tokens');
    const zh = renderNudgeList(snap, cfg0, { decision: 'regular', locale: 'zh', plan: planOf(snap, cfg0) });
    expect(zh).toContain('已退休指针 1 块 50 tokens');
    const plain = handSnap([
      { kind: 'user', seqs: [1], tokens: 600 },
      { kind: 'checkpoint', seqs: [2], tokens: 50 },
    ]);
    const enNone = renderNudgeList(plain, cfg0, { decision: 'regular', locale: 'en', plan: planOf(plain, cfg0) });
    expect(enNone).not.toContain('retired pointers');
  });
});

/**
 * P1（2026-12-16 用户修正版）：子会话（header.origin='subagent'，接线层以
 * subagentChild 传入）每次提醒都带续接事实行——advisory/directive/emergency
 * 三档全带，第一次提醒就带；普通会话不带。
 */
describe('renderNudgeList 子会话续接行（P1）', () => {
  const snap = standardSnapshot({ tokens: 5000, contextWindow: 200000 });
  const zhLineStart = '本会话是可被父级续接的子会话';
  const enLineStart = 'This session is a subagent session a parent can resume';

  it('zh advisory 档（第一次提醒）即带续接行（full 句尾成本转移短语在场）', () => {
    const text = renderNudgeList(snap, CONFIG, { decision: 'regular', locale: 'zh', subagentChild: true });
    expect(text).toContain(zhLineStart);
    expect(text).toContain('成本会转移到续接后的首轮请求');
  });

  it('en directive 档同样带续接行', () => {
    const text = renderNudgeList(snap, CONFIG, {
      decision: 'regular', locale: 'en', intent: 'directive', subagentChild: true,
    });
    expect(text).toContain(enLineStart);
    expect(text).toContain('shifts its cost to the first request after resumption');
  });

  it('en emergency 档同样带续接行（不分档）', () => {
    const text = renderNudgeList(snap, CONFIG, { decision: 'emergency', locale: 'en', subagentChild: true });
    expect(text).toContain(enLineStart);
  });

  it('普通会话（无标志 / 标志为 false）不带续接行', () => {
    const absent = renderNudgeList(snap, CONFIG, { decision: 'regular', locale: 'en' });
    expect(absent).not.toContain(enLineStart);
    const explicit = renderNudgeList(snap, CONFIG, { decision: 'regular', locale: 'en', subagentChild: false });
    expect(explicit).not.toContain(enLineStart);
    const zhAbsent = renderNudgeList(snap, CONFIG, { decision: 'regular', locale: 'zh' });
    expect(zhAbsent).not.toContain(zhLineStart);
  });
});
