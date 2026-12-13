/**
 * 锚定状态恢复的行为测试（锚定状态持久化设计 §7.1 第 3/4 条）：
 * 不跑宿主动力学，直接把「重启后从持久快照还原的 runtime」交给 decide，
 * 断言恢复态下累计量续行、首步不误发、压缩在飞不重锚、NaN 哨兵先校准。
 * 与 tests/host-contract/anchor-store.test.ts 的存储契约互补：
 * 这里只关心 restore 出来的 SessionRuntime 在决策面上是否等价于未重启。
 */
import { describe, expect, it } from 'vitest';

import type { PluginConfig } from '../../src/config.js';
import { decide, type SessionRuntime } from '../../src/core/scheduler.js';
import {
  mintCalibrateTokens,
  mintStepTokens,
  type AnchorKind,
  type AnchorSample,
  type Snapshot,
} from '../../src/core/types.js';
import {
  captureSnapshot,
  runtimeFromSnapshot,
} from '../../src/host/anchor-store.js';

const CONFIG: PluginConfig = Object.freeze({
  enabled: true,
  growthTokens: 50_000,
  growthMeasurement: 'anchor',
  emergencyPct: 0.95,
  preserveRecentBlocks: 3,
  nudgeCooldownSteps: 5,
  deferThreshold: 3,
  maxDeferBackoff: 8,
  promptLocale: 'auto',
}) as PluginConfig;

const ZERO_COUNTS = { modelStepsCompleted: 0, compressCompleted: 0, nativeCompressCompleted: 0, toolCalls: {} };

/** Minimal snapshot: only meter.stepTokens matters for the scheduling gate. */
function snap(stepTokens: number): Snapshot {
  return {
    generation: 0,
    surfaceBlocks: [],
    historyBlocks: [],
    bridge: new Map(),
    meter: { stepTokens: mintStepTokens(stepTokens) },
    lock: {},
    openTurn: 7,
    counts: ZERO_COUNTS,
    compressTransactions: [],
  };
}

function sample(total: number, logRevision: number, kind: AnchorKind = 'usage', rhoAnchor?: number): AnchorSample {
  return {
    total: mintCalibrateTokens(total),
    kind,
    logRevision,
    ...(rhoAnchor !== undefined ? { rhoAnchor } : {}),
  };
}

/**
 * A runtime as it looked just before a restart, after one nudge and with a
 * long accumulated anchor growth. `captureSnapshot` → `runtimeFromSnapshot`
 * is the exact restore path installStrata uses.
 */
function preRestartRuntime(over: Partial<Omit<SessionRuntime, 'stepBaselineTokens'>> & { stepBaselineTokens?: number } = {}): SessionRuntime {
  const { stepBaselineTokens = 20_500, ...rest } = over;
  return {
    stepBaselineTokens: mintStepTokens(stepBaselineTokens),
    emergencySuppressArmed: false,
    lastNudgeStep: 3,
    defer: { streak: 0 },
    configSnapshot: CONFIG,
    incrementsCursor: ZERO_COUNTS,
    anchorGrowthTokens: 49_000,
    anchorPrevStepTokens: mintStepTokens(20_000),
    anchorPrevTotalTokens: mintCalibrateTokens(100_000),
    anchorPrevKind: 'usage',
    anchorPrevLogRevision: 40,
    anchorLastRho: 1.0,
    anchorFlipCount: 0,
    ...rest,
  };
}

function restore(runtime: SessionRuntime, step = 100): SessionRuntime {
  const snap0 = captureSnapshot(runtime, Date.now());
  return runtimeFromSnapshot(snap0, CONFIG, step);
}

describe('跨重启续行', () => {
  it('恢复态 + 新样本：累计从 49K 续到 51.5K 并触发（不重锚、不重复计）', () => {
    const restored = restore(preRestartRuntime());
    const result = decide(snap(21_500), restored, CONFIG, 10, { anchorSample: sample(102_500, 41) });
    // 样本 102_500 − prev 100_000 = 2_500 真实增长，累计 51_500 ≥ 50 000。
    expect(result.decision).toBe('regular');
    expect(result.growthTokens).toBe(51_500);
    expect(result.newRuntime.anchorGrowthTokens).toBe(0);
    expect(result.newRuntime.anchorPrevTotalTokens).toBe(102_500);
    expect(result.newRuntime.anchorPrevLogRevision).toBe(41);
    expect(result.newRuntime.lastNudgeStep).toBe(10);
  });

  it('恢复态低于阈值：累计与 prev 原样续行，不发 nudge', () => {
    const restored = restore(preRestartRuntime());
    const result = decide(snap(21_000), restored, CONFIG, 9, { anchorSample: sample(100_900, 41) });
    expect(result.decision).toBe('none');
    expect(result.growthTokens).toBe(49_900);
    expect(result.newRuntime.anchorGrowthTokens).toBe(49_900);
    expect(result.newRuntime.anchorPrevTotalTokens).toBe(100_900);
  });

  it('差分走 A 式（usage 锚 + revision 前进）：不受 rho×步进 影响', () => {
    const restored = restore(preRestartRuntime({ anchorLastRho: 0.1 }));
    // A 式给 2_500；若误走 B 式会得到 rho×步进差（0.1×1500=150）——断言抓错。
    const result = decide(snap(21_500), restored, CONFIG, 10, { anchorSample: sample(102_500, 41) });
    expect(result.growthTokens).toBe(51_500);
  });
});

describe('首步不误发', () => {
  it('恢复态 NaN 基线（上一轮坏样本留下哨兵）：先校准只校准、不发', () => {
    const restored = restore(preRestartRuntime({
      stepBaselineTokens: Number.NaN,
      anchorGrowthTokens: Number.NaN,
    }));
    const result = decide(snap(20_000), restored, CONFIG, 4, { anchorSample: sample(100_000, 41) });
    expect(result.decision).toBe('none');
    expect(result.newRuntime.stepBaselineTokens).toBe(20_000);
    expect(result.newRuntime.anchorGrowthTokens).toBe(0);
    expect(result.newRuntime.anchorPrevLogRevision).toBe(41);

    // 下一轮：校准已清，恢复常规累计。
    const next = decide(snap(20_500), result.newRuntime, CONFIG, 5, { anchorSample: sample(101_500, 42) });
    expect(next.decision).toBe('none');
    expect(next.newRuntime.anchorGrowthTokens).toBe(1_500);
  });

  it('恢复态链未建立（无 prev）：建链轮清零落链，不把历史当增长', () => {
    const restored = restore(preRestartRuntime({
      anchorGrowthTokens: undefined,
      anchorPrevStepTokens: undefined,
      anchorPrevTotalTokens: undefined,
      anchorPrevKind: undefined,
      anchorPrevLogRevision: undefined,
    }));
    const result = decide(snap(21_000), restored, CONFIG, 4, { anchorSample: sample(101_000, 41) });
    expect(result.decision).toBe('none');
    // 链未建立：判定取步进差（21_000 − 20_500 = 500），锚定累计本身归零。
    expect(result.growthTokens).toBe(500);
    expect(result.newRuntime.anchorGrowthTokens).toBe(0);
    expect(result.newRuntime.anchorPrevTotalTokens).toBe(101_000);
  });
});

describe('压缩在飞', () => {
  it('恢复态上消费到 compress：清零并挂起 resync，prev 保留（不落压前样本）', () => {
    const restored = restore(preRestartRuntime());
    const result = decide(
      snap(5_000),
      restored,
      CONFIG,
      11,
      {
        increments: { ...ZERO_COUNTS, compressCompleted: 1 },
        anchorSample: sample(40_000, 41),
      },
    );
    expect(result.decision).toBe('none');
    expect(result.newRuntime.anchorGrowthTokens).toBe(0);
    expect(result.newRuntime.anchorResyncPending).toBe(true);
    // 压前 prev 四字段原样保留（不当零点，翻转/rho 不入账）。
    expect(result.newRuntime.anchorPrevTotalTokens).toBe(100_000);
    expect(result.newRuntime.anchorPrevStepTokens).toBe(20_000);
  });

  it('压后首样本（恢复态带 resyncPending）：丢弃整跳变、清零后重同步续行', () => {
    const restored = restore(preRestartRuntime({ anchorResyncPending: true, anchorGrowthTokens: 0 }));
    const result = decide(snap(6_000), restored, CONFIG, 12, { increments: { ...ZERO_COUNTS, modelStepsCompleted: 1 }, anchorSample: sample(35_000, 42) });
    expect(result.decision).toBe('none');
    expect(result.newRuntime.anchorResyncPending).toBeUndefined();
    expect(result.newRuntime.anchorGrowthTokens).toBe(0);
    expect(result.newRuntime.anchorPrevTotalTokens).toBe(35_000);
    expect(result.newRuntime.anchorPrevLogRevision).toBe(42);

    // 之后的样本按新链正常累计（35_000 → 45_000 = 10 000）。
    const next = decide(snap(6_500), result.newRuntime, CONFIG, 13, { increments: { ...ZERO_COUNTS, modelStepsCompleted: 1 }, anchorSample: sample(45_000, 43) });
    expect(next.newRuntime.anchorGrowthTokens).toBe(10_000);
  });
});

describe('恢复面拒收数据不污染决策', () => {
  it('冷却条与 cursor 条按恢复当次投影计数判定', async () => {
    const { acceptSnapshot } = await import('../../src/host/anchor-store.js');
    const restored = restore(preRestartRuntime());
    const snap0 = captureSnapshot(restored, Date.now());
    // 持久态 lastNudgeStep=3，当次计数 ≥3 才可推进冷却。
    expect(acceptSnapshot(snap0, undefined, ZERO_COUNTS)).toBe(false);
    expect(acceptSnapshot(snap0, undefined, { ...ZERO_COUNTS, modelStepsCompleted: 5 })).toBe(true);
    expect(acceptSnapshot(snap0, undefined, { ...ZERO_COUNTS, modelStepsCompleted: 5, compressCompleted: -1 })).toBe(false);
  });
});
