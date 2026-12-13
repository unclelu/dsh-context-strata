/**
 * B7 判定日志（P1 设计 §6.5）：`decide` 每步恒有 `reason`（优先级表）、
 * `threshold` 按路径分列（早返回四路径无值）、日志侧表 cap 120 且不进
 * SessionRuntime、status 经 `nudgeLog:true` 渲染最近 5 条。
 */
import { describe, expect, it } from 'vitest';
import type { PluginConfig } from '../../src/config.js';
import {
  createSessionRuntime,
  decide,
  type NudgeLogEntry,
  type SessionRuntime,
} from '../../src/core/scheduler.js';
import { renderStatus } from '../../src/core/render.js';
import {
  mintCalibrateTokens,
  mintStepTokens,
  type Snapshot,
} from '../../src/core/types.js';
import { NudgeLogStore, SessionRuntimeStore } from '../../src/runtime.js';

const BASE: PluginConfig = {
  enabled: true,
  growthTokens: 100,
  emergencyPct: 0.95,
  preserveRecentBlocks: 3,
  nudgeCooldownSteps: 5,
  deferThreshold: 3,
  maxDeferBackoff: 8,
  promptLocale: 'auto',
};

const ANCHOR: PluginConfig = { ...BASE, growthMeasurement: 'anchor' };

function snap(stepTokens: number, contextWindow?: number): Snapshot {
  return {
    generation: 0,
    surfaceBlocks: [],
    historyBlocks: [],
    bridge: new Map(),
    meter: {
      stepTokens: mintStepTokens(stepTokens),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
    },
    lock: {},
    openTurn: 7,
    counts: { modelStepsCompleted: 0, compressCompleted: 0, nativeCompressCompleted: 0, toolCalls: {} },
    compressTransactions: [],
  };
}

const rt = (): SessionRuntime => createSessionRuntime(BASE, mintStepTokens(1000), 0);

describe('decide reason 出口优先级（§6.5）', () => {
  it('disabled：整轮不发，runtime 同引用透传', () => {
    const r0 = rt();
    const r = decide(snap(5000), r0, { ...BASE, enabled: false }, 20, { pressureRatio: 0.99 });
    expect(r.decision).toBe('none');
    expect(r.reason).toBe('disabled');
    expect(r.newRuntime).toBe(r0);
    expect(r.threshold).toBeUndefined();
  });

  it('meter-invalid：stepTokens 非有限', () => {
    const r = decide(snap(Number.NaN), rt(), BASE, 20, {});
    expect(r.reason).toBe('meter-invalid');
    expect(r.threshold).toBeUndefined();
    expect(r.growthTokens).toBeUndefined();
  });

  it('baseline-uncalibrated：基线哨兵轮只校准不发', () => {
    const r0 = createSessionRuntime(BASE, mintStepTokens(Number.NaN), 0);
    const r = decide(snap(1000), r0, BASE, 20, {});
    expect(r.reason).toBe('baseline-uncalibrated');
    expect(r.threshold).toBeUndefined();
    expect(r.newRuntime.stepBaselineTokens).toBe(1000);
  });

  it('anchor-calibrating：锚定哨兵校准轮（紧急亦不触发）', () => {
    const r0: SessionRuntime = {
      ...createSessionRuntime(ANCHOR, mintStepTokens(1000), 0),
      anchorGrowthTokens: Number.NaN,
    };
    const r = decide(snap(1000), r0, ANCHOR, 20, {
      pressureRatio: 0.99,
      anchorSample: { total: mintCalibrateTokens(10000), kind: 'usage', logRevision: 1 },
    });
    expect(r.decision).toBe('none');
    expect(r.reason).toBe('anchor-calibrating');
    expect(r.threshold).toBeUndefined();
  });

  it('cooldown 优先于 growth-below-threshold（两者皆不达时报 cooldown）', () => {
    const r0: SessionRuntime = { ...rt(), lastNudgeStep: 18 };
    const r = decide(snap(1050), r0, BASE, 20, {});
    expect(r.reason).toBe('cooldown');
    expect(r.threshold).toBe(100);
    expect(r.growthTokens).toBe(50);
    expect(r.newRuntime.lastNudgeStep).toBe(18);
  });

  it('growth-below-threshold：冷却已过但增长未达', () => {
    const r = decide(snap(1050), rt(), BASE, 20, {});
    expect(r.reason).toBe('growth-below-threshold');
    expect(r.threshold).toBe(100);
  });

  it('emitted（常规档）：reason/threshold/growth 三件齐', () => {
    const r = decide(snap(1200), rt(), BASE, 20, {});
    expect(r.decision).toBe('regular');
    expect(r.reason).toBe('emitted');
    expect(r.threshold).toBe(100);
    expect(r.growthTokens).toBe(200);
  });

  it('emitted-emergency：threshold 在紧急早返回路径无值（§6.1 注）', () => {
    const r = decide(snap(1200), rt(), BASE, 20, { pressureRatio: 0.99 });
    expect(r.decision).toBe('emergency');
    expect(r.reason).toBe('emitted-emergency');
    expect(r.threshold).toBeUndefined();
  });

  it('emergencySuppressed 标记：压缩轮高压被抑制窗拦下，reason 落判定段', () => {
    const r = decide(snap(1050), rt(), BASE, 20, {
      increments: { compressCompleted: 1 },
      pressureRatio: 0.99,
    });
    expect(r.decision).toBe('none');
    expect(r.reason).toBe('growth-below-threshold');
    expect(r.emergencySuppressed).toBe(true);
  });

  it('anchorBuilding 标记：锚定建链轮为真，启发轮缺省', () => {
    const r0 = createSessionRuntime(ANCHOR, mintStepTokens(1000), 0);
    const built = decide(snap(1200), r0, ANCHOR, 20, {
      pressureRatio: 0,
      anchorSample: { total: mintCalibrateTokens(10000), kind: 'usage', logRevision: 1 },
    });
    expect(built.anchorBuilding).toBe(true);
    const plain = decide(snap(1200), rt(), BASE, 20, {});
    expect(plain.anchorBuilding).toBeUndefined();
  });
});

function entry(step: number, patch: Partial<NudgeLogEntry> = {}): NudgeLogEntry {
  return {
    step,
    turn: 7,
    decision: 'none',
    reason: 'growth-below-threshold',
    growth: 7100 + step,
    threshold: 100,
    streak: 0,
    pending: false,
    lastNudgeStep: -5,
    baseline: 1000,
    ...patch,
  };
}

describe('B2 收益下限与锁阻断（P1 §6.2，阶段 3）', () => {
  it('对照臂：增长达标时 candidates 缺省照常 emitted、达下限线 emitted、低于线 insufficient', () => {
    const bare = decide(snap(1200), rt(), BASE, 20, {});
    expect(bare.decision).toBe('regular');
    const at = decide(snap(1200), rt(), BASE, 20, { candidates: { tokens: 2000, count: 1 } });
    expect(at.decision).toBe('regular');
    expect(at.reason).toBe('emitted');
    const below = decide(snap(1200), rt(), BASE, 20, { candidates: { tokens: 1999, count: 1 } });
    expect(below.decision).toBe('none');
    expect(below.reason).toBe('insufficient-candidates');
    expect(below.threshold).toBe(100);
    expect(below.growthTokens).toBe(200);
    // 不推进 emit 状态：lastNudgeStep 与基线原样（下轮可再评估）
    expect(below.newRuntime.lastNudgeStep).toBe(rt().lastNudgeStep);
    expect(below.newRuntime.stepBaselineTokens).toBe(1000);
  });

  it('零候选抑制；紧急档不受 B2 约束；自定义/非法下限经 resolveTokenFloor 净化', () => {
    const zero = decide(snap(1200), rt(), BASE, 20, { candidates: { tokens: 0, count: 0 } });
    expect(zero.reason).toBe('insufficient-candidates');
    const emerg = decide(snap(1200), rt(), BASE, 20, {
      pressureRatio: 0.99,
      candidates: { tokens: 0, count: 0 },
    });
    expect(emerg.decision).toBe('emergency');
    expect(emerg.reason).toBe('emitted-emergency');
    const cust = { ...BASE, minNudgeTokens: 100 };
    expect(decide(snap(1200), rt(), cust, 20, { candidates: { tokens: 150, count: 1 } }).reason).toBe('emitted');
    expect(decide(snap(1200), rt(), cust, 20, { candidates: { tokens: 50, count: 1 } }).reason)
      .toBe('insufficient-candidates');
    // 非法值 0 回默认 2000：1500 仍被抑制
    expect(decide(snap(1200), rt(), { ...BASE, minNudgeTokens: 0 }, 20, { candidates: { tokens: 1500, count: 1 } }).reason)
      .toBe('insufficient-candidates');
  });

  it('blocked：locked/orphan 两档皆抑制，reason 直出且优先于 cooldown', () => {
    const locked = decide(snap(1200), rt(), BASE, 20, {
      candidates: { tokens: 5000, count: 2 },
      blocked: 'locked',
    });
    expect(locked.decision).toBe('none');
    expect(locked.reason).toBe('locked');
    expect(locked.threshold).toBe(100);
    expect(locked.growthTokens).toBe(200);
    expect(locked.newRuntime.lastNudgeStep).toBe(rt().lastNudgeStep);
    const orphanEmerg = decide(snap(1200), rt(), BASE, 20, {
      pressureRatio: 0.99,
      blocked: 'orphan',
    });
    expect(orphanEmerg.decision).toBe('none');
    expect(orphanEmerg.reason).toBe('orphan');
    const cooling: SessionRuntime = { ...rt(), lastNudgeStep: 18 };
    const prio = decide(snap(1200), cooling, BASE, 20, { blocked: 'locked' });
    expect(prio.reason).toBe('locked');
  });
});

describe('NudgeLogStore 侧表（§6.5：cap 120、会话隔离、不进 runtime）', () => {
  it('超 cap 删最旧：130 条后只剩最近 120 条', () => {
    const store = new NudgeLogStore();
    for (let i = 0; i < 130; i++) store.append('s1', entry(i));
    const recent = store.recent('s1', 200);
    expect(recent.length).toBe(120);
    expect(recent[0].step).toBe(10);
    expect(recent[recent.length - 1].step).toBe(129);
  });

  it('recent(n) 取末 n 条；会话互不串扰；clear 只清一会话', () => {
    const store = new NudgeLogStore();
    store.append('s1', entry(1));
    store.append('s1', entry(2));
    store.append('s2', entry(99));
    expect(store.recent('s1', 1).map((e) => e.step)).toEqual([2]);
    expect(store.recent('s2', 5).map((e) => e.step)).toEqual([99]);
    store.clear('s1');
    expect(store.recent('s1', 5)).toEqual([]);
    expect(store.recent('s2', 5).length).toBe(1);
  });

  it('SessionRuntimeStore 持有侧表：dispose 会话同步清日志', () => {
    const store = new SessionRuntimeStore();
    store.appendNudgeLog('s1', entry(1));
    expect(store.nudgeLog.recent('s1', 5).length).toBe(1);
    store.dispose('s1');
    expect(store.nudgeLog.recent('s1', 5)).toEqual([]);
    expect(store.get('s1')).toBeUndefined();
  });
});

describe('renderStatus nudgeLog 渲染（§6.5 暴露面）', () => {
  const entries = Array.from({ length: 7 }, (_, i) => entry(i + 1, { planStatus: 'ok' }));

  it('传入 entries 时只列最近 5 条且单行含 lastNudgeStep/baseline/reason/planStatus', () => {
    const text = renderStatus(snap(1000), rt(), BASE, { locale: 'en', nudgeLogEntries: entries });
    expect(text).toContain('recent nudge decisions');
    // 最近 5 条 = step 3..7；step1/2 的独占 growth 标记不应出现
    expect(text).toContain('7107');
    expect(text).toContain('7103');
    expect(text).not.toContain('7101');
    expect(text).not.toContain('7102');
    expect(text).toContain('reason=growth-below-threshold');
    expect(text).toContain('lastNudgeStep=-5');
    expect(text).toContain('baseline=1000');
    expect(text).toContain('planStatus=ok');
  });

  it('缺省不渲染日志段', () => {
    const text = renderStatus(snap(1000), rt(), BASE, { locale: 'en' });
    expect(text).not.toContain('recent nudge decisions');
  });
});
