import { describe, expect, it } from 'vitest';

import type { PluginConfig } from '../../src/config.js';
import type { CandidatePlan } from '../../src/core/candidates.js';
import {
  buildFinalRuntime,
  buildNudgeLogEntry,
  consumeDeferSkipArm,
  diffIncrements,
  nextDeferSkipArmed,
  synthesizeEffConfig,
} from '../../src/core/prestep.js';
import {
  createSessionRuntime,
  type IncrementsCursor,
  type SessionRuntime,
} from '../../src/core/scheduler.js';
import { mintStepTokens } from '../../src/core/types.js';

const BASE: PluginConfig = {
  enabled: true,
  compressionEnabled: true,
  growthTokens: 100,
  preserveRecentBlocks: 3,
  nudgeCooldownSteps: 5,
  deferThreshold: 3,
  maxDeferBackoff: 8,
  promptLocale: 'auto',
};

const COUNTS = (modelStepsCompleted: number, compressCompleted: number, nativeCompressCompleted: number): IncrementsCursor => ({
  modelStepsCompleted,
  compressCompleted,
  nativeCompressCompleted,
});

describe('diffIncrements', () => {
  it('首次观测（无游标）以当次计数为游标，差分恒零', () => {
    expect(diffIncrements(undefined, COUNTS(7, 2, 1))).toEqual({
      modelStepsCompleted: 0,
      compressCompleted: 0,
      nativeCompressCompleted: 0,
    });
  });

  it('有游标时逐项差分', () => {
    expect(diffIncrements(COUNTS(7, 2, 1), COUNTS(10, 3, 4))).toEqual({
      modelStepsCompleted: 3,
      compressCompleted: 1,
      nativeCompressCompleted: 3,
    });
  });

  it('负差逐项 clamp 到 0（不互相抵消）', () => {
    expect(diffIncrements(COUNTS(10, 5, 5), COUNTS(9, 6, 0))).toEqual({
      modelStepsCompleted: 0,
      compressCompleted: 1,
      nativeCompressCompleted: 0,
    });
  });
});

describe('consumeDeferSkipArm', () => {
  it('未置臂（undefined/false）不扣减、返回 false', () => {
    const increments = { modelStepsCompleted: 3 };
    expect(consumeDeferSkipArm(undefined, increments)).toBe(false);
    expect(increments.modelStepsCompleted).toBe(3);
    expect(consumeDeferSkipArm(false, increments)).toBe(false);
    expect(increments.modelStepsCompleted).toBe(3);
  });

  it('置臂且本轮有模型步增量时扣除 1 并消耗臂（一次性）', () => {
    const increments = { modelStepsCompleted: 3 };
    expect(consumeDeferSkipArm(true, increments)).toBe(false);
    expect(increments.modelStepsCompleted).toBe(2);
  });

  it('置臂但本轮无模型步增量时不扣减且臂保留', () => {
    const increments = { modelStepsCompleted: 0 };
    expect(consumeDeferSkipArm(true, increments)).toBe(true);
    expect(increments.modelStepsCompleted).toBe(0);
  });

  it('增量恰为 1 时扣到 0 并消耗臂', () => {
    const increments = { modelStepsCompleted: 1 };
    expect(consumeDeferSkipArm(true, increments)).toBe(false);
    expect(increments.modelStepsCompleted).toBe(0);
  });
});

describe('nextDeferSkipArmed', () => {
  it('decision=none 时臂不变', () => {
    expect(nextDeferSkipArmed(false, 'none', false)).toBe(false);
    expect(nextDeferSkipArmed(true, 'none', false)).toBe(true);
    expect(nextDeferSkipArmed(false, 'none', true)).toBe(false);
  });

  it('发出且先前无 pending 时置臂', () => {
    expect(nextDeferSkipArmed(false, 'regular', false)).toBe(true);
    expect(nextDeferSkipArmed(true, 'regular', false)).toBe(true);
  });

  it('发出但先前已有 pending 未响应时不置臂', () => {
    expect(nextDeferSkipArmed(false, 'regular', true)).toBe(false);
    expect(nextDeferSkipArmed(true, 'regular', true)).toBe(true);
  });
});

describe('synthesizeEffConfig', () => {
  it('与快照全等时原样传引用（=== 身份性）', () => {
    const snapshot: PluginConfig = { ...BASE };
    expect(synthesizeEffConfig(snapshot, snapshot.enabled, snapshot.growthTokens)).toBe(snapshot);
  });

  it('任一键不同则派生新对象：只覆盖 enabled/growthTokens，其余字段携带', () => {
    const snapshot: PluginConfig = { ...BASE, enabled: true, growthTokens: 100 };
    const eff = synthesizeEffConfig(snapshot, false, 100);
    expect(eff).not.toBe(snapshot);
    expect(eff.enabled).toBe(false);
    expect(eff.growthTokens).toBe(100);
    expect(eff.promptLocale).toBe(snapshot.promptLocale);
    const eff2 = synthesizeEffConfig(snapshot, true, 250);
    expect(eff2.enabled).toBe(true);
    expect(eff2.growthTokens).toBe(250);
  });
});

describe('buildFinalRuntime', () => {
  it('盖游标/臂/实时开关三戳，其余字段携带 newRuntime', () => {
    const newRuntime = createSessionRuntime(BASE, mintStepTokens(500), 12);
    const finalRuntime = buildFinalRuntime(newRuntime, COUNTS(12, 1, 0), true, false);
    expect(finalRuntime.incrementsCursor).toEqual(COUNTS(12, 1, 0));
    expect(finalRuntime.deferSkipArmed).toBe(true);
    expect(finalRuntime.compressionLiveAtLastStep).toBe(false);
    expect(finalRuntime.configSnapshot).toBe(newRuntime.configSnapshot);
    expect(finalRuntime.lastNudgeStep).toBe(newRuntime.lastNudgeStep);
  });
});

describe('buildNudgeLogEntry', () => {
  const plan: CandidatePlan = {
    ranges: [],
    listed: [],
    overflowCount: 0,
    totalTokens: 123,
    totalCount: 2,
    compressibleTokens: 0,
    lifecycleSuggestions: { retire: [], retireOverflow: 0, rewrite: [] },
    excluded: {
      hard: { count: 0, tokens: 0 },
      soft: { count: 0, tokens: 0 },
      unknown: { count: 0, tokens: 0 },
      retired: { count: 0, tokens: 0 },
      small: { count: 0, tokens: 0 },
      terminal: { count: 0, tokens: 0 },
      ambiguous: { count: 0, tokens: 0 },
      other: { count: 0, tokens: 0 },
    },
  };

  function runtimeWith(overrides: Partial<SessionRuntime>): SessionRuntime {
    const runtime = createSessionRuntime(BASE, mintStepTokens(500), 12);
    return { ...runtime, ...overrides };
  }

  it('最小条目：可选键全部省略，基线有限值落数', () => {
    const entry = buildNudgeLogEntry({
      step: 12,
      turn: 3,
      decision: 'none',
      reason: 'cooldown',
      newRuntime: runtimeWith({ defer: { streak: 1 }, lastNudgeStep: 9 }),
    });
    expect(entry).toEqual({
      step: 12,
      turn: 3,
      decision: 'none',
      reason: 'cooldown',
      streak: 1,
      pending: false,
      lastNudgeStep: 9,
      baseline: 500,
    });
    expect('growth' in entry).toBe(false);
    expect('threshold' in entry).toBe(false);
    expect('intent' in entry).toBe(false);
    expect('anchorBuilding' in entry).toBe(false);
    expect('candidateTokens' in entry).toBe(false);
    expect('planStatus' in entry).toBe(false);
  });

  it('全字段条目：可选键按现行省略规则逐项落账', () => {
    const entry = buildNudgeLogEntry({
      step: 20,
      turn: null,
      decision: 'regular',
      reason: 'emitted',
      growthTokens: 130,
      threshold: 100,
      intent: 'directive',
      anchorBuilding: true,
      plan,
      planStatus: 'ok',
      newRuntime: runtimeWith({
        defer: { streak: 2, pending: { step: 20, turn: 4 } },
        lastNudgeStep: 20,
      }),
    });
    expect(entry.growth).toBe(130);
    expect(entry.threshold).toBe(100);
    expect(entry.intent).toBe('directive');
    expect(entry.anchorBuilding).toBe(true);
    expect(entry.candidateTokens).toBe(123);
    expect(entry.candidateCount).toBe(2);
    expect(entry.planStatus).toBe('ok');
    expect(entry.streak).toBe(2);
    expect(entry.pending).toBe(true);
    expect(entry.turn).toBeNull();
  });

  it('anchorBuilding 为 false 时省略（仅 true 落账）', () => {
    const entry = buildNudgeLogEntry({
      step: 1,
      turn: 0,
      decision: 'none',
      reason: 'disabled',
      anchorBuilding: false,
      newRuntime: runtimeWith({}),
    });
    expect('anchorBuilding' in entry).toBe(false);
  });

  it('baseline 非有限（NaN 哨兵）落 null', () => {
    const entry = buildNudgeLogEntry({
      step: 1,
      turn: 0,
      decision: 'none',
      reason: 'baseline-uncalibrated',
      newRuntime: runtimeWith({ stepBaselineTokens: mintStepTokens(Number.NaN) }),
    });
    expect(entry.baseline).toBeNull();
  });
});
