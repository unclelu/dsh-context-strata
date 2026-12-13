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
import { reduceEvents } from '../../src/core/projection.js';
import { buildSnapshot } from '../../src/core/snapshot.js';
import { computeProtectedBlocks, maxBenefitInterval, renderNudgeList, renderStatus } from '../../src/core/render.js';
import { createSessionRuntime, type SessionRuntime } from '../../src/core/scheduler.js';
import { mintCalibrateTokens, mintStepTokens, summaryFloorChars } from '../../src/core/types.js';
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

  it('矩阵 14：nudge 清单只标同键最新块（被取代块无标记），可压总量把它计入', () => {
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
    const text = renderNudgeList(snap, config, { decision: 'regular', locale: 'zh' });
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

  it('列出每个 surface 块：块号、每块 token 量、两级保护标记（与 status 同源）', () => {
    // b1 = user(seq4) 12 tokens，未保护；b2 12 tokens 尾区软保护；b0 检查点 6 tokens 硬保护
    expect(text).toContain('b1');
    expect(text).toContain('b2');
    expect(text).toMatch(/protected/i);
    const lines = text.split('\n');
    const line = (id: string) => lines.find((l) => l.trimStart().startsWith(`${id} [`)) ?? '';
    expect(line('b1')).toContain('12');
    expect(line('b1')).not.toContain('protected');
    expect(line('b2')).toContain('tail, force-able');
    expect(line('b0')).toContain('protected, cannot force');
  });

  it('含 context_compress 提示与下一步生效口径（提交提示行已移除，批量口径只归常驻 section）', () => {
    expect(text).toContain('context_compress');
    expect(text).not.toContain('Submit the consumed ranges');
    expect(text.toLowerCase()).toMatch(/next step|下一步/);
  });

  it('zh 档含对应要点（context_compress 标记与保护标记不随语言丢失）', () => {
    const zh = renderNudgeList(snap, { ...CONFIG, preserveRecentBlocks: 1 }, { decision: 'regular', locale: 'zh' });
    expect(zh).toContain('context_compress');
    expect(zh).toContain('保护');
    expect(zh).toContain('b1');
  });
});

describe('renderNudgeList emergency tier (§6.2 紧急档)', () => {
  it('触顶警示前置 + 收益最大区间在清单之前前置 + 仍含全量清单', () => {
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
    const cfg = { ...CONFIG, preserveRecentBlocks: 0 };
    const text = renderNudgeList(snap, cfg, { decision: 'emergency', locale: 'en' });
    const lines = text.split('\n');

    // 首行触顶语（事实句，不再命令式：「继续工作前需要先压缩」）
    expect(lines[0].toLowerCase()).toMatch(/touch|about to|exhaust|即将触顶|触顶/);
    expect(text).toContain('context_compress');

    // 收益最大区间（b1，110 tokens）前置：出现在正文清单标题行之前
    const headerIdx = lines.findIndex((l) => /blocks|清单|list/i.test(l) && !l.includes('110'));
    const firstB1 = lines.findIndex((l) => l.includes('b1'));
    expect(firstB1).toBeGreaterThanOrEqual(0);
    expect(firstB1).toBeLessThan(headerIdx === -1 ? lines.length : headerIdx + 1);
    expect(lines[firstB1]).toContain('110');

    // 全量清单仍含 b0/b2
    expect(text).toContain('b0');
    expect(text).toContain('b2');
  });
});

describe('nudge unknown 块呈现一致性 (§5.5：区间不含 unknown、块行加不可压标注)', () => {
  /** 块序 [assistant 大块, unknown 块, assistant 块]；preserve=0 无保护尾区干扰。 */
  function unknownMiddleSnapshot() {
    const state = reduceEvents([
      makeSystem(0, 'sys!'),
      makeAssistant(1, 'assistant-large '.repeat(40)), // 左块为两侧中大块（160 tokens 量级）
      makeUnknown(2, 'unknown-x '.repeat(10)),
      makeAssistant(3, 'assistant-small '.repeat(10)),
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

  it('maxBenefitInterval 返回区间不含 unknown 块（两侧取大者：左侧大块）', () => {
    const snap = unknownMiddleSnapshot();
    const cfg = { ...CONFIG, preserveRecentBlocks: 0 };
    const best = maxBenefitInterval(snap, computeProtectedBlocks(snap, cfg));
    expect(best).toBeDefined();
    expect(best?.blockIds).not.toContain('b1');
    expect(best?.blockIds).toEqual(['b0']);
  });

  it.each([
    ['zh', '不可压'],
    ['en', 'uncompressible'],
  ] as const)('renderNudgeList %s: unknown 块行含不可压标注、相邻普通块行不含', (locale, mark) => {
    const snap = unknownMiddleSnapshot();
    const cfg = { ...CONFIG, preserveRecentBlocks: 0 };
    const text = renderNudgeList(snap, cfg, { decision: 'regular', locale });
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

describe('renderNudgeList 连续忽略升级行（deferThreshold 触发、仅 regular 档）', () => {
  const snap = standardSnapshot({ tokens: 5000, contextWindow: 200000 });
  // CONFIG.deferThreshold 为默认值 3
  const cfg = { ...CONFIG, preserveRecentBlocks: 1 };
  const EN_ESCALATED_3 =
    "Ignored 3 nudges in a row: further ignoring hands compaction over to host-native auto-compaction, without this plugin's structured summaries or retrieval surface.";
  const ZH_ESCALATED_3 =
    '已连续忽略提醒 3 次：继续忽略将由宿主原生自动压缩接管，且不经本插件的结构化摘要与取回面。';

  it('(a) regular + streak=3（达阈值）→ 标题行后、压力行前插入升级行且 {streak} 已替换', () => {
    const text = renderNudgeList(snap, cfg, { decision: 'regular', locale: 'en', streak: 3 });
    const lines = text.split('\n');
    expect(text).toContain(EN_ESCALATED_3);
    expect(text).not.toContain('{streak}');
    // 插入位置：第 2 行（lines[1]），压力行在其后
    expect(lines[1]).toContain('Ignored 3 nudges in a row');
    expect(lines[2]).toContain('Current pressure');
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

  it('未传 growthTokens 时用无数字标题、含候选/部分区间口径且无占位残留', () => {
    const text = renderNudgeList(snap, cfg, { decision: 'regular', locale: 'zh' });
    expect(text).toContain('候选');
    expect(text).toContain('部分区间');
    expect(text).not.toContain('{growth}');
    expect(text).not.toContain('{threshold}');
  });

  it('紧急档保留窗口与占比（判定依据本身）', () => {
    const text = renderNudgeList(snap, cfg, { decision: 'emergency', locale: 'en' });
    expect(text).toContain('of window');
    expect(text).toContain('%');
  });
});

describe('renderNudgeList 摘要长度 footer（G6 契约前移：与门判定同源 summaryFloorChars）', () => {
  it('含清单汇总行与 footer 行（数字与 summaryFloorChars 同源、逐字断言）；位置：清单标题后、生效提示前，且不再追加提交提示句', () => {
    const snap = standardSnapshot({ tokens: 5000, contextWindow: 200000 });
    const cfg = { ...CONFIG, preserveRecentBlocks: 1 };
    const protectedIds = computeProtectedBlocks(snap, cfg);
    const compressible = snap.surfaceBlocks
      .filter((b) => !protectedIds.has(b.id) && b.kind !== 'unknown')
      .reduce((sum, b) => sum + b.tokens, 0);
    expect(compressible).toBeGreaterThan(0);
    const compressibleBlocks = snap.surfaceBlocks.filter((b) => !protectedIds.has(b.id) && b.kind !== 'unknown').length;
    const expectedZh = `若压整份清单，摘要参考约 ${summaryFloorChars(compressible)} 字符（下限公式见 context_compress 工具说明）；只压部分区间时按块量比例缩小。`;
    const zh = renderNudgeList(snap, cfg, { decision: 'regular', locale: 'zh' });
    expect(zh).toContain(expectedZh);
    expect(zh).toContain(`可压总量 ${compressible} tokens（${compressibleBlocks} 块）`);
    const zhLines = zh.split('\n');
    const totalIdx = zhLines.findIndex((l) => l.includes('可压总量'));
    const footerIdx = zhLines.findIndex((l) => l.includes('若压整份清单'));
    const effectiveIdx = zhLines.findIndex((l) => l.includes('本提醒自下一步起生效'));
    expect(totalIdx).toBeGreaterThanOrEqual(0);
    expect(footerIdx).toBeGreaterThan(totalIdx);
    expect(effectiveIdx).toBeGreaterThan(footerIdx);
    expect(zh).not.toContain('未消费完的保留');
    expect(zh).not.toContain('拿不准的区间保留');
    expect(zh).not.toContain('已消费完的区间可以先提交');

    const expectedEn = `Compressing the whole list at once references about ${summaryFloorChars(compressible)} characters of summary (floor formula in the context_compress tool description); scale down proportionally for partial ranges.`;
    const en = renderNudgeList(snap, cfg, { decision: 'regular', locale: 'en' });
    expect(en).toContain(expectedEn);
    expect(en).toContain('Compressible total');
  });

  it('可压总量为 0（全块受保护）时 footer 行缺席', () => {
    const snap = standardSnapshot({ tokens: 5000, contextWindow: 200000 });
    // preserveRecentBlocks 足够大覆盖全部非检查点块 + 最新检查点块 → 可压总量 0
    const cfg = { ...CONFIG, preserveRecentBlocks: 99 };
    const protectedIds = computeProtectedBlocks(snap, cfg);
    const compressible = snap.surfaceBlocks
      .filter((b) => !protectedIds.has(b.id) && b.kind !== 'unknown')
      .reduce((sum, b) => sum + b.tokens, 0);
    expect(compressible).toBe(0);
    const zh = renderNudgeList(snap, cfg, { decision: 'regular', locale: 'zh' });
    expect(zh).not.toContain('若压整份清单');
    expect(zh).not.toContain('可压总量');
    const en = renderNudgeList(snap, cfg, { decision: 'regular', locale: 'en' });
    expect(en).not.toContain('Compressing the whole list');
    expect(en).not.toContain('Compressible total');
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

  it('nudge 块行改用两级保护标记（与 status 同源），但仍不出现块表标题', () => {
    const snap = standardSnapshot({ tokens: 5000 });
    const nudge = renderNudgeList(snap, { ...CONFIG, preserveRecentBlocks: 1 }, { locale: 'en' });
    expect(nudge).not.toContain('block table');
    expect(nudge).toContain('protected, cannot force');
    expect(nudge).toContain('tail, force-able');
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
