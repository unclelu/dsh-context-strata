import { describe, expect, it } from 'vitest';

import type { PluginConfig } from '../../src/config.js';
import {
  computeAnchorDelta,
  createSessionRuntime,
  decide as decideCore,
  effectiveGrowthThreshold,
  type SessionRuntime,
  type StepIncrements,
} from '../../src/core/scheduler.js';
import {
  mintCalibrateTokens,
  mintStepTokens,
  type AnchorKind,
  type AnchorSample,
  type Snapshot,
} from '../../src/core/types.js';
import { SessionRuntimeStore } from '../../src/runtime.js';

/** Small numbers so the decision table stays readable: growth 100, cooldown 5. */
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

/** Minimal Snapshot for scheduling: only generation/meter/lock/openTurn differ per case. */
function snap(
  stepTokens: number,
  contextWindow?: number,
  openTurn: number | null = 7,
  calibrateTokens?: number,
): Snapshot {
  return {
    generation: 0,
    surfaceBlocks: [],
    historyBlocks: [],
    bridge: new Map(),
    meter: {
      stepTokens: mintStepTokens(stepTokens),
      ...(calibrateTokens !== undefined ? { calibrateTokens: mintCalibrateTokens(calibrateTokens) } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
    },
    lock: {},
    openTurn,
    counts: { modelStepsCompleted: 0, compressCompleted: 0, nativeCompressCompleted: 0, toolCalls: {} },
    compressTransactions: [],
  };
}

/**
 * 测试层 decide 包装器（设计 §6.1 第 5 项定案机制）：未显式传 `pressureRatio`
 * 时按旧语义由快照 stepTokens/contextWindow 派生（窗口不可用映射 undefined），
 * 使既有保义用例断言数值不变；显式传参的新用例直通。漏传参凑绿由保义用例
 * （未校准优先/双触发紧急优先/pending.turn=null/触线矩阵）点名覆盖拦截。
 */
function derivePressureRatio(snapshot: Snapshot): number | undefined {
  const w = snapshot.meter.contextWindow;
  if (typeof w !== 'number' || !Number.isFinite(w) || w <= 0) return undefined;
  const s = snapshot.meter.stepTokens;
  return Number.isFinite(s) ? s / w : undefined;
}

function decide(
  snapshot: Snapshot,
  runtime: SessionRuntime,
  config: PluginConfig,
  step: number,
  increments?: StepIncrements,
  ...rest: [pressureRatio?: number, anchorSample?: AnchorSample | null] | []
): ReturnType<typeof decideCore> {
  // rest 长度区分「显式传 undefined」与「漏传」：显式 undefined 直通核心（紧急档不触发），
  // 漏传才派生旧语义值——否则显式 undefined 的用例会被派生值双因成立、不判别。
  // anchorSample 同理：rest 长度 >1 时直通（含显式 undefined=未接线跳过），漏传以 undefined 传入核心。
  const pressureRatio = rest.length > 0 ? rest[0] : derivePressureRatio(snapshot);
  const anchorSample = rest.length > 1 ? rest[1] : undefined;
  // P1 §6.1：核心签名收为 DecideInputs 对象；本包装保留旧位置形态（139 处调用不动）。
  return decideCore(snapshot, runtime, config, step, { increments, pressureRatio, anchorSample });
}

const ANCHOR: PluginConfig = { ...BASE, growthMeasurement: 'anchor' };
const ANCHOR_WIDE: PluginConfig = { ...ANCHOR, growthTokens: 100000 };

function anchorSample(
  total: number,
  kind: AnchorKind = 'usage',
  logRevision: number,
  rhoAnchor?: number,
): AnchorSample {
  return {
    total: mintCalibrateTokens(total),
    kind,
    logRevision,
    ...(rhoAnchor !== undefined ? { rhoAnchor } : {}),
  };
}

/** Hand-crafted runtime for one-row decision-table cases. `stepBaselineTokens` 入参为裸数，经铸造器入品牌。 */
function runtimeWith(
  over: Partial<Omit<SessionRuntime, 'stepBaselineTokens'>> & { stepBaselineTokens?: number },
): SessionRuntime {
  const { stepBaselineTokens = 1000, ...rest } = over;
  return {
    stepBaselineTokens: mintStepTokens(stepBaselineTokens),
    lastNudgeStep: -1000,
    defer: { streak: 0 },
    emergencySuppressArmed: false,
    configSnapshot: BASE,
    ...rest,
  };
}

describe('regular tier: growth threshold and cooldown (§6.1/§6.2/§13.1)', () => {
  it('fires regular exactly at the growth threshold and advances baseline/pending', () => {
    const rt = createSessionRuntime(BASE, mintStepTokens(1000), 0);
    expect(rt).toMatchObject({ stepBaselineTokens: 1000, lastNudgeStep: -5 });
    expect(rt.defer).toEqual({ streak: 0 });

    const below = decide(snap(1099, 100000), rt, BASE, 10);
    expect(below.decision).toBe('none');
    expect(below.newRuntime.stepBaselineTokens).toBe(1000);
    expect(below.newRuntime.defer.pending).toBeUndefined();

    const at = decide(snap(1100, 100000), rt, BASE, 10);
    expect(at.decision).toBe('regular');
    expect(at.newRuntime.stepBaselineTokens).toBe(1100);
    expect(at.newRuntime.lastNudgeStep).toBe(10);
    expect(at.newRuntime.defer.pending).toEqual({ step: 10, turn: 7 });
    expect(at.newRuntime.defer.streak).toBe(0);
  });

  it('does not fire again inside the cooldown window, fires at its edge', () => {
    const rt = runtimeWith({ stepBaselineTokens: 1100, lastNudgeStep: 10 });
    // step 14: 14 - 10 = 4 < 5 cooldown steps, even though growth is met
    expect(decide(snap(1200, 100000), rt, BASE, 14).decision).toBe('none');
    // step 15: exactly 5 steps later, cooldown has passed
    const edge = decide(snap(1200, 100000), rt, BASE, 15);
    expect(edge.decision).toBe('regular');
    expect(edge.newRuntime.lastNudgeStep).toBe(15);
  });

  it('stays silent below the threshold even long after cooldown', () => {
    const rt = runtimeWith({ stepBaselineTokens: 1000, lastNudgeStep: -1000 });
    const r = decide(snap(1050, 100000), rt, BASE, 30);
    expect(r.decision).toBe('none');
    expect(r.newRuntime.stepBaselineTokens).toBe(1000);
    expect(r.newRuntime.defer.pending).toBeUndefined();
  });

  it('uses the config argument for thresholds (freeze point is runtime.ts, §10)', () => {
    const rt = runtimeWith({ stepBaselineTokens: 1000, lastNudgeStep: -1000 });
    const wider: PluginConfig = { ...BASE, growthTokens: 200 };
    expect(decide(snap(1150, 100000), rt, wider, 30).decision).toBe('none');
    expect(decide(snap(1150, 100000), rt, BASE, 30).decision).toBe('regular');
  });

  it('does not read snapshot lock: §6 gives the scheduler no lock rule', () => {
    const rt = runtimeWith({ stepBaselineTokens: 1000, lastNudgeStep: -1000 });
    const locked = { ...snap(1100, 100000), lock: { active: { compactionId: 'c1', seq: 3 } } };
    expect(decide(locked, rt, BASE, 30).decision).toBe('regular');
  });
});

describe('defer state machine: pending resolution and streak (§6.3)', () => {
  it('counts one defer and clears pending when a model step completes without compress', () => {
    const rt = runtimeWith({
      stepBaselineTokens: 1100,
      lastNudgeStep: 10,
      defer: { streak: 0, pending: { step: 10, turn: 7 } },
    });
    const r = decide(snap(1105, 100000), rt, BASE, 11, { modelStepsCompleted: 1 });
    expect(r.decision).toBe('none');
    expect(r.newRuntime.defer.streak).toBe(1);
    expect(r.newRuntime.defer.pending).toBeUndefined();
  });

  it('counts at most one defer per pending nudge however many steps elapsed', () => {
    const rt = runtimeWith({
      stepBaselineTokens: 1100,
      lastNudgeStep: 10,
      defer: { streak: 0, pending: { step: 10, turn: 7 } },
    });
    const r = decide(snap(1105, 100000), rt, BASE, 14, { modelStepsCompleted: 3 });
    expect(r.newRuntime.defer.streak).toBe(1);
    expect(r.newRuntime.defer.pending).toBeUndefined();
  });

  it('keeps pending untouched when no model step has completed yet', () => {
    const rt = runtimeWith({
      stepBaselineTokens: 1100,
      lastNudgeStep: 10,
      defer: { streak: 1, pending: { step: 10, turn: 7 } },
    });
    const omitted = decide(snap(1105, 100000), rt, BASE, 10);
    expect(omitted.newRuntime.defer).toEqual({ streak: 1, pending: { step: 10, turn: 7 } });
    const zeroSteps = decide(snap(1105, 100000), rt, BASE, 10, { modelStepsCompleted: 0 });
    expect(zeroSteps.newRuntime.defer).toEqual({ streak: 1, pending: { step: 10, turn: 7 } });
  });

  it('ignores model-step completions when there is no pending nudge', () => {
    const rt = runtimeWith({ stepBaselineTokens: 1000, lastNudgeStep: -1000, defer: { streak: 2 } });
    const r = decide(snap(1005, 100000), rt, BASE, 11, { modelStepsCompleted: 1 });
    expect(r.newRuntime.defer.streak).toBe(2);
  });

  it('compress completion resets streak, clears pending and rebaselines to current meter', () => {
    const rt = runtimeWith({
      stepBaselineTokens: 1100,
      lastNudgeStep: 10,
      defer: { streak: 2, pending: { step: 10, turn: 7 } },
    });
    const r = decide(snap(1050, 100000), rt, BASE, 20, { compressCompleted: 1 });
    expect(r.decision).toBe('none');
    expect(r.newRuntime.defer.streak).toBe(0);
    expect(r.newRuntime.defer.pending).toBeUndefined();
    expect(r.newRuntime.stepBaselineTokens).toBe(1050);
  });

  it('compress wins over a simultaneous model-step completion (no defer counted)', () => {
    const rt = runtimeWith({
      stepBaselineTokens: 1100,
      lastNudgeStep: 10,
      defer: { streak: 2, pending: { step: 10, turn: 7 } },
    });
    const r = decide(snap(1050, 100000), rt, BASE, 11, {
      modelStepsCompleted: 1,
      compressCompleted: 1,
    });
    expect(r.newRuntime.defer.streak).toBe(0);
    expect(r.newRuntime.defer.pending).toBeUndefined();
  });

  it('compress resets the streak even without a pending nudge', () => {
    const rt = runtimeWith({ stepBaselineTokens: 1100, lastNudgeStep: 10, defer: { streak: 3 } });
    const r = decide(snap(1050, 100000), rt, BASE, 20, { compressCompleted: 1 });
    expect(r.newRuntime.defer.streak).toBe(0);
    expect(r.newRuntime.stepBaselineTokens).toBe(1050);
  });

  it('does not mutate the input runtime', () => {
    const rt = runtimeWith({
      stepBaselineTokens: 1100,
      lastNudgeStep: 10,
      defer: { streak: 0, pending: { step: 10, turn: 7 } },
    });
    const before = JSON.parse(JSON.stringify(rt)) as SessionRuntime;
    const r = decide(snap(1105, 100000), rt, BASE, 11, { modelStepsCompleted: 1 });
    expect(rt).toEqual(before);
    expect(r.newRuntime).not.toBe(rt);
  });
});

describe('growth threshold stays at base regardless of defer streak (§5.2)', () => {
  it('no raising below deferThreshold', () => {
    const rt = runtimeWith({ stepBaselineTokens: 1000, defer: { streak: 2 } });
    expect(decide(snap(1100, 100000), rt, BASE, 30).decision).toBe('regular');
  });

  it('stays at base from deferThreshold on: streak 3 still fires at base growth', () => {
    const rt = runtimeWith({ stepBaselineTokens: 1000, defer: { streak: 3 } });
    expect(decide(snap(1099, 100000), rt, BASE, 30).decision).toBe('none');
    expect(decide(snap(1100, 100000), rt, BASE, 30).decision).toBe('regular');
    // streak=10 同样恒基数（规格 §7 纯函数层钉子）
    const rt10 = runtimeWith({ stepBaselineTokens: 1000, defer: { streak: 10 } });
    expect(decide(snap(1100, 100000), rt10, BASE, 30).decision).toBe('regular');
  });

  it('ignores maxDeferBackoff entirely: streak 3 fires at base growth whatever the cap', () => {
    const capped: PluginConfig = { ...BASE, maxDeferBackoff: 4 };
    const rt = runtimeWith({ stepBaselineTokens: 1000, defer: { streak: 3 } });
    // 退避退役后阈值恒为基数 100，不再有封顶倍数参与计算
    expect(decide(snap(1099, 100000), rt, capped, 30).decision).toBe('none');
    expect(decide(snap(1100, 100000), rt, capped, 30).decision).toBe('regular');
  });

  it('effectiveGrowthThreshold: constant base when the window is missing', () => {
    const cfg: PluginConfig = { ...BASE, growthTokens: 1000 };
    // 窗口不可用时恒为 growthTokens（大窗与小窗基数路径见 small window derivation 组）
    expect(effectiveGrowthThreshold(cfg, undefined)).toBe(1000);
  });
});

describe('small window derivation (§6.1)', () => {
  it('uses contextWindow/4 when the window is under 4x growthTokens', () => {
    // growth 100, window 300 < 400 => effective 75. Totals stay under the
    // emergency line (175/300 = 0.58) so only the regular tier is in play.
    const rt = runtimeWith({ stepBaselineTokens: 100, lastNudgeStep: -1000 });
    expect(decide(snap(174, 300), rt, BASE, 30).decision).toBe('none');
    const at = decide(snap(175, 300), rt, BASE, 30);
    expect(at.decision).toBe('regular');
    expect(at.newRuntime.stepBaselineTokens).toBe(175);
  });

  it('keeps growthTokens when the window reaches 4x growthTokens', () => {
    expect(effectiveGrowthThreshold(BASE, 400)).toBe(100);
    expect(effectiveGrowthThreshold(BASE, 399)).toBe(99.75);
    expect(effectiveGrowthThreshold(BASE, 100000)).toBe(100);
  });

  it('keeps the small-window base at contextWindow/4', () => {
    // window 300 => base 75，无倍数参与
    expect(effectiveGrowthThreshold(BASE, 300)).toBe(75);
  });
});

describe('emergency tier (§6.2)', () => {
  it('fires at the emergency line even with negative growth inside cooldown', () => {
    // baseline 1000, total 950 (growth -50), last nudge 1 step ago:
    // emergency bypasses both the growth threshold and the cooldown.
    const rt = runtimeWith({ stepBaselineTokens: 1000, lastNudgeStep: 19, defer: { streak: 0 } });
    const r = decide(snap(950, 1000), rt, BASE, 20);
    expect(r.decision).toBe('emergency');
    // baseline takes the max-of-two-references rule (§6.1): it does not drop
    expect(r.newRuntime.stepBaselineTokens).toBe(1000);
    expect(r.newRuntime.lastNudgeStep).toBe(20);
    expect(r.newRuntime.defer.pending).toEqual({ step: 20, turn: 7 });
  });

  it('advances the baseline when the meter sits above it at the emergency line', () => {
    const rt = runtimeWith({ stepBaselineTokens: 900, lastNudgeStep: -1000 });
    const r = decide(snap(950, 1000), rt, BASE, 20);
    expect(r.decision).toBe('emergency');
    expect(r.newRuntime.stepBaselineTokens).toBe(950);
  });

  it('stays below the line: no emergency, no regular either', () => {
    const rt = runtimeWith({ stepBaselineTokens: 900, lastNudgeStep: -1000 });
    expect(decide(snap(949, 1000), rt, BASE, 20).decision).toBe('none');
  });

  it('without contextWindow the emergency tier never fires; regular still can', () => {
    const rt = runtimeWith({ stepBaselineTokens: 1000, lastNudgeStep: -1000 });
    expect(decide(snap(5000), rt, BASE, 20).decision).toBe('regular');
    const quiet = runtimeWith({ stepBaselineTokens: 1000, lastNudgeStep: -1000 });
    expect(decide(snap(1050), quiet, BASE, 20).decision).toBe('none');
  });

  it('treats a zero window as missing (no emergency, no division blow-up)', () => {
    const rt = runtimeWith({ stepBaselineTokens: 1000, lastNudgeStep: -1000 });
    expect(decide(snap(5000, 0), rt, BASE, 20).decision).toBe('regular');
  });

  it('emergency outranks regular when both conditions hold (M-3)', () => {
    const rt = runtimeWith({ stepBaselineTokens: 100, lastNudgeStep: -1000 });
    // growth 860 >= 100 and 960/1000 = 0.96 >= 0.95: both tiers armed
    expect(decide(snap(960, 1000), rt, BASE, 20).decision).toBe('emergency');
  });

  it('treats negative and NaN windows as missing (sanitized, M-3)', () => {
    const rt = runtimeWith({ stepBaselineTokens: 1000, lastNudgeStep: -1000 });
    expect(decide(snap(5000, -5), rt, BASE, 20).decision).toBe('regular');
    expect(decide(snap(5000, Number.NaN), rt, BASE, 20).decision).toBe('regular');
    expect(effectiveGrowthThreshold(BASE, -5)).toBe(100);
    expect(effectiveGrowthThreshold(BASE, Number.NaN)).toBe(100);
  });

  it('records pending.turn as null between turns (openTurn null, M-3)', () => {
    const rt = runtimeWith({ stepBaselineTokens: 1000, lastNudgeStep: -1000 });
    const r = decide(snap(950, 1000, null), rt, BASE, 20);
    expect(r.decision).toBe('emergency');
    expect(r.newRuntime.defer.pending).toEqual({ step: 20, turn: null });
  });
});

describe('missing meter and disabled plugin (§6.1 degradation)', () => {
  it('missing totalTokens: whole round silent, baseline and lastNudgeStep untouched', () => {
    const rt = runtimeWith({
      stepBaselineTokens: 1000,
      lastNudgeStep: 8,
      defer: { streak: 1, pending: { step: 8, turn: 7 } },
    });
    const r = decide(snap(Number.NaN, 100000), rt, BASE, 20);
    expect(r.decision).toBe('none');
    expect(r.newRuntime.stepBaselineTokens).toBe(1000);
    expect(r.newRuntime.lastNudgeStep).toBe(8);
  });

  it('missing meter still consumes projection increments for the defer machine', () => {
    const rt = runtimeWith({
      stepBaselineTokens: 1000,
      lastNudgeStep: 8,
      defer: { streak: 1, pending: { step: 8, turn: 7 } },
    });
    const r = decide(snap(Number.NaN, 100000), rt, BASE, 9, { modelStepsCompleted: 1 });
    expect(r.decision).toBe('none');
    expect(r.newRuntime.defer.streak).toBe(2);
    expect(r.newRuntime.defer.pending).toBeUndefined();
    expect(r.newRuntime.stepBaselineTokens).toBe(1000);
  });

  it('compress during a meter outage parks the baseline for recalibration (I-1)', () => {
    const rt = runtimeWith({
      stepBaselineTokens: 1000,
      lastNudgeStep: -1000,
      defer: { streak: 2, pending: { step: 8, turn: 7 } },
    });
    const outage = decide(snap(Number.NaN, 100000), rt, BASE, 20, { compressCompleted: 1 });
    expect(outage.decision).toBe('none');
    // defer side still applies (定案 c) ...
    expect(outage.newRuntime.defer.streak).toBe(0);
    expect(outage.newRuntime.defer.pending).toBeUndefined();
    // ... and the re-anchor effect is not lost: baseline parks as NaN sentinel
    expect(Number.isFinite(outage.newRuntime.stepBaselineTokens)).toBe(false);
    // next valid meter only calibrates (existing uninitialized path)
    const calibrate = decide(snap(1050, 100000), outage.newRuntime, BASE, 21);
    expect(calibrate.decision).toBe('none');
    expect(calibrate.newRuntime.stepBaselineTokens).toBe(1050);
    // then normal growth accounting resumes from the recalibrated baseline
    const grown = decide(snap(1150, 100000), calibrate.newRuntime, BASE, 22);
    expect(grown.decision).toBe('regular');
    expect(grown.newRuntime.stepBaselineTokens).toBe(1150);
  });

  it('uninitialized (non-finite) baseline calibrates to the first valid meter without firing', () => {
    const rt = createSessionRuntime(BASE, mintStepTokens(Number.NaN), 0);
    const first = decide(snap(1100, 100000), rt, BASE, 10);
    expect(first.decision).toBe('none');
    expect(first.newRuntime.stepBaselineTokens).toBe(1100);
    const second = decide(snap(1200, 100000), first.newRuntime, BASE, 11);
    expect(second.decision).toBe('regular');
  });

  it('calibration outranks emergency on the first valid meter (M-3)', () => {
    const rt = createSessionRuntime(BASE, mintStepTokens(Number.NaN), 0);
    const r = decide(snap(950, 1000), rt, BASE, 10);
    expect(r.decision).toBe('none');
    expect(r.newRuntime.stepBaselineTokens).toBe(950);
    expect(r.newRuntime.defer.pending).toBeUndefined();
  });

  it('enabled=false: silent round even at the emergency line, runtime returned as-is', () => {
    const rt = runtimeWith({ stepBaselineTokens: 0, lastNudgeStep: -1000 });
    const off: PluginConfig = { ...BASE, enabled: false };
    const r = decide(snap(99999, 100000), rt, off, 20);
    expect(r.decision).toBe('none');
    expect(r.newRuntime).toBe(rt);
  });
});

describe('end-to-end: three defers leave the threshold at base, compress clears the streak (§5.2)', () => {
  it('threads newRuntime through a full nudge/defer/threshold/compress sequence', () => {
    let rt = createSessionRuntime(BASE, mintStepTokens(1000), 0);
    const step = (
      total: number,
      at: number,
      inc?: Parameters<typeof decide>[4],
    ): ReturnType<typeof decide> => {
      const r = decide(snap(total, 100000), rt, BASE, at, inc);
      rt = r.newRuntime;
      return r;
    };

    expect(step(1100, 10).decision).toBe('regular'); // nudge 1, baseline 1100
    expect(step(1110, 11, { modelStepsCompleted: 1 }).decision).toBe('none'); // defer 1
    expect(rt.defer.streak).toBe(1);

    expect(step(1200, 16).decision).toBe('regular'); // nudge 2
    expect(step(1210, 17, { modelStepsCompleted: 1 }).decision).toBe('none'); // defer 2

    expect(step(1300, 22).decision).toBe('regular'); // nudge 3
    expect(step(1310, 23, { modelStepsCompleted: 1 }).decision).toBe('none'); // defer 3
    expect(rt.defer.streak).toBe(3);

    // 三次 defer 后阈值仍为基数 100（不需 8 倍量）：基线 1300，增长满 100 即再次 emit
    expect(step(1399, 28).decision).toBe('none');
    expect(step(1400, 29).decision).toBe('regular'); // nudge 4 at the base line

    // the model finally compresses: streak clears, baseline re-anchors
    const cleared = step(1410, 30, { compressCompleted: 1 });
    expect(cleared.decision).toBe('none');
    expect(rt.defer).toEqual({ streak: 0 });
    expect(rt.stepBaselineTokens).toBe(1410);

    // plain 100-token growth line as before
    expect(step(1510, 35).decision).toBe('regular');
  });
});

describe('SessionRuntimeStore (src/runtime.ts): per-session holding, config freeze, dispose (§4.4/§10)', () => {
  it('getOrCreate freezes the first-seen config; later configs do not leak in', () => {
    const store = new SessionRuntimeStore();
    const first = { ...BASE, growthTokens: 111 };
    const rt = store.getOrCreate('s1', first, mintStepTokens(1000), 0);
    first.growthTokens = 999; // caller-side mutation must not reach the snapshot
    const again = store.getOrCreate('s1', { ...BASE, growthTokens: 222 }, mintStepTokens(5000), 9);
    expect(again).toBe(rt);
    expect(rt.configSnapshot.growthTokens).toBe(111);
    expect(rt.stepBaselineTokens).toBe(1000);
    expect(store.get('s1')).toBe(rt);
    expect(store.get('unknown')).toBeUndefined();
  });

  it('dispose removes the session; a fresh getOrCreate picks up the new config', () => {
    const store = new SessionRuntimeStore();
    store.getOrCreate('s1', BASE, mintStepTokens(1000), 0);
    store.dispose('s1');
    expect(store.get('s1')).toBeUndefined();
    const fresh = store.getOrCreate('s1', { ...BASE, growthTokens: 222 }, mintStepTokens(2000), 40);
    expect(fresh.configSnapshot.growthTokens).toBe(222);
    expect(fresh.stepBaselineTokens).toBe(2000);
    expect(fresh.defer).toEqual({ streak: 0 });
  });

  it('set replaces the held runtime and clear empties the whole table', () => {
    const store = new SessionRuntimeStore();
    const a = store.getOrCreate('a', BASE, mintStepTokens(1000), 0);
    const b = store.getOrCreate('b', BASE, mintStepTokens(3000), 0);
    const advanced = decide(snap(1100, 100000), a, a.configSnapshot, 10).newRuntime;
    store.set('a', advanced);
    expect(store.get('a')?.stepBaselineTokens).toBe(1100);
    expect(store.get('b')).toBe(b);
    store.clear();
    expect(store.get('a')).toBeUndefined();
    expect(store.get('b')).toBeUndefined();
  });

  it('sessions are isolated by key', () => {
    const store = new SessionRuntimeStore();
    store.getOrCreate('a', BASE, mintStepTokens(1000), 0);
    store.getOrCreate('b', BASE, mintStepTokens(9000), 0);
    store.dispose('a');
    expect(store.get('a')).toBeUndefined();
    expect(store.get('b')?.stepBaselineTokens).toBe(9000);
  });
});

describe('structural fix: caliber separation (§3.1/§3.2)', () => {
  it('scenario B replayed in step caliber: step-caliber crossing fires within 2 rounds despite calibrate divergence', () => {
    // 修复后 status 兜底等价构造：runtime 以同一快照的 stepTokens 建基线（品牌直达），
    // calibrate 与 step 悬殊（+30000 系统成本差）不得推迟提醒。
    let rt = createSessionRuntime(BASE, mintStepTokens(1000), 0);
    expect(rt.emergencySuppressArmed).toBe(false);
    const rounds: Array<[number, string]> = [
      [1050, 'none'],
      [1099, 'none'],
      [1100, 'regular'],
    ];
    let stepNo = 10;
    for (const [stepTokens, expected] of rounds) {
      const r = decide(snap(stepTokens, 100000, 7, stepTokens + 30000), rt, BASE, stepNo, undefined, 0.01);
      expect(r.decision).toBe(expected);
      rt = r.newRuntime;
      stepNo += 1;
    }
    expect(rt.stepBaselineTokens).toBe(1100);
  });
});

describe('structural fix: emergency decoupling + suppression window (§3.3)', () => {
  it('low pressure ratio with growth crossing fires regular, not emergency', () => {
    const rt = runtimeWith({ stepBaselineTokens: 1000, lastNudgeStep: -1000 });
    const r = decide(snap(1200, 100000), rt, BASE, 20, undefined, 0.5);
    expect(r.decision).toBe('regular');
  });

  it('high pressure ratio without growth crossing fires emergency', () => {
    const rt = runtimeWith({ stepBaselineTokens: 1000, lastNudgeStep: -1000 });
    const r = decide(snap(1010, 100000), rt, BASE, 20, undefined, 0.96);
    expect(r.decision).toBe('emergency');
    expect(r.newRuntime.stepBaselineTokens).toBe(1010);
  });

  it('suppression window three-round sequence: compress round and first completed-step round skip emergency, refreshed sample fires next round', () => {
    const rt = runtimeWith({ stepBaselineTokens: 1000, lastNudgeStep: -1000 });
    // Round 1: compress consumed. Stale high pressure sample must not fire emergency.
    const r1 = decide(snap(1100, 100000), rt, BASE, 20, { compressCompleted: 1 }, 0.99);
    expect(r1.decision).not.toBe('emergency');
    expect(r1.newRuntime.emergencySuppressArmed).toBe(true);
    expect(r1.newRuntime.stepBaselineTokens).toBe(1100);
    // Round 2: first completed model step (its usage is still the pre-compress sample).
    const r2 = decide(snap(1110, 100000), r1.newRuntime, BASE, 21, { modelStepsCompleted: 1 }, 0.99);
    expect(r2.decision).toBe('none');
    expect(r2.newRuntime.emergencySuppressArmed).toBe(false);
    // Round 3: sample refreshed, window closed: emergency may fire again.
    const r3 = decide(snap(1120, 100000), r2.newRuntime, BASE, 22, undefined, 0.99);
    expect(r3.decision).toBe('emergency');
  });

  it('native compress completion also arms the suppression window', () => {
    const rt = runtimeWith({ stepBaselineTokens: 1000, lastNudgeStep: -1000 });
    const r = decide(snap(900, 100000), rt, BASE, 20, { nativeCompressCompleted: 1 }, 0.99);
    expect(r.decision).not.toBe('emergency');
    expect(r.newRuntime.emergencySuppressArmed).toBe(true);
    expect(r.newRuntime.stepBaselineTokens).toBe(900);
  });

  it('invalid pressureRatio values never fire emergency (sanitized)', () => {
    const rt = runtimeWith({ stepBaselineTokens: 1000, lastNudgeStep: -1000 });
    expect(decide(snap(1010, 100000), rt, BASE, 20, undefined, Number.NaN).decision).toBe('none');
    expect(decide(snap(1010, 100000), rt, BASE, 20, undefined, -1).decision).toBe('none');
    expect(decide(snap(1010, 100000), rt, BASE, 20, undefined, Number.POSITIVE_INFINITY).decision).toBe('none');
    expect(decide(snap(1010, 100000), rt, BASE, 20, undefined, undefined).decision).toBe('none');
  });
});

describe('anchor accumulation step 2.5 (§5.5)', () => {
  it('pure usage sequence: accumulated growth equals total difference', () => {
    let rt = createSessionRuntime(ANCHOR, mintStepTokens(1000), 0);
    let r = decide(snap(1000, 100000), rt, ANCHOR, 10, undefined, 0, anchorSample(10000, 'usage', 1));
    expect(r.decision).toBe('none');
    expect(r.growthTokens).toBe(0);
    rt = r.newRuntime;
    expect(rt.anchorGrowthTokens).toBe(0);
    expect(rt.anchorPrevTotalTokens).toBe(10000);

    r = decide(snap(1010, 100000), rt, ANCHOR, 11, undefined, 0, anchorSample(10030, 'usage', 2));
    expect(r.decision).toBe('none');
    expect(r.growthTokens).toBe(30);
    expect(r.newRuntime.anchorGrowthTokens).toBe(30);
    rt = r.newRuntime;

    r = decide(snap(1020, 100000), rt, ANCHOR, 12, undefined, 0, anchorSample(10075, 'usage', 3));
    expect(r.decision).toBe('none');
    expect(r.newRuntime.anchorGrowthTokens).toBe(75);
    rt = r.newRuntime;

    r = decide(snap(1030, 100000), rt, ANCHOR, 13, undefined, 0, anchorSample(10100, 'usage', 4));
    expect(r.decision).toBe('regular');
    expect(r.growthTokens).toBe(100);
    expect(r.newRuntime.anchorGrowthTokens).toBe(0);
    expect(r.newRuntime.anchorPrevTotalTokens).toBe(10100);
    expect(r.newRuntime.anchorPrevStepTokens).toBe(1030);
  });

  it('estimated interlude: B branch continues without losing growth', () => {
    let rt = createSessionRuntime(ANCHOR_WIDE, mintStepTokens(1000), 0);
    let r = decide(snap(1000, 100000), rt, ANCHOR_WIDE, 10, undefined, 0, anchorSample(10000, 'usage', 1, 1.5));
    rt = r.newRuntime;
    r = decide(snap(1040, 100000), rt, ANCHOR_WIDE, 11, undefined, 0, anchorSample(10040, 'usage', 2, 1.5));
    expect(r.newRuntime.anchorGrowthTokens).toBe(40);
    rt = r.newRuntime;
    r = decide(snap(1090, 100000), rt, ANCHOR_WIDE, 12, undefined, 0, anchorSample(20000, 'estimated', 3));
    expect(r.decision).toBe('none');
    expect(r.growthTokens).toBe(115);
    expect(r.newRuntime.anchorGrowthTokens).toBe(115);
    expect(r.newRuntime.anchorFlipCount).toBe(1);
    expect(r.newRuntime.anchorPrevKind).toBe('estimated');
  });

  it('kind flip regression step: B bridge, no jump, no double count', () => {
    let rt = createSessionRuntime(ANCHOR_WIDE, mintStepTokens(1000), 0);
    let r = decide(snap(1000, 100000), rt, ANCHOR_WIDE, 10, undefined, 0, anchorSample(10000, 'usage', 1, 1));
    rt = r.newRuntime;
    r = decide(snap(1050, 100000), rt, ANCHOR_WIDE, 11, undefined, 0, anchorSample(10050, 'usage', 2));
    expect(r.newRuntime.anchorGrowthTokens).toBe(50);
    rt = r.newRuntime;
    // total 跳变 50000 的样本轮走 B：只计步长 10*rho1，不吃总量跳变。
    r = decide(snap(1060, 100000), rt, ANCHOR_WIDE, 12, undefined, 0, anchorSample(50000, 'estimated', 3));
    expect(r.newRuntime.anchorGrowthTokens).toBe(60);
    expect(r.newRuntime.anchorFlipCount).toBe(1);
    rt = r.newRuntime;
    // 回到 usage 的首轮仍是桥接轮（prevKind=estimated），走 B。
    r = decide(snap(1070, 100000), rt, ANCHOR_WIDE, 13, undefined, 0, anchorSample(50100, 'usage', 4, 1.2));
    expect(r.newRuntime.anchorGrowthTokens).toBe(72);
    expect(r.newRuntime.anchorFlipCount).toBe(2);
    rt = r.newRuntime;
    // 再下轮双 usage 且 rev 推进，恢复 A。
    r = decide(snap(1080, 100000), rt, ANCHOR_WIDE, 14, undefined, 0, anchorSample(50130, 'usage', 5));
    expect(r.growthTokens).toBe(102);
    expect(r.newRuntime.anchorGrowthTokens).toBe(102);
  });

  it('missing sample step then recovery: no double-counted gap, no NaN (C2)', () => {
    let rt = createSessionRuntime(ANCHOR_WIDE, mintStepTokens(1000), 0);
    let r = decide(snap(1000, 100000), rt, ANCHOR_WIDE, 10, undefined, 0, anchorSample(10000, 'usage', 1, 1.5));
    rt = r.newRuntime;
    r = decide(snap(1040, 100000), rt, ANCHOR_WIDE, 11, undefined, 0, anchorSample(10040, 'usage', 2, 1.5));
    expect(r.newRuntime.anchorGrowthTokens).toBe(40);
    rt = r.newRuntime;
    // null 轮走 B 计 1.5*50=75，清 prevTotal/Kind/Rev，保并推进 prevStep（链不灭）。
    r = decide(snap(1090, 100000), rt, ANCHOR_WIDE, 12, undefined, 0, null);
    expect(r.growthTokens).toBe(115);
    expect(Number.isFinite(r.newRuntime.anchorGrowthTokens)).toBe(true);
    expect(r.newRuntime.anchorPrevStepTokens).toBe(1090);
    expect(r.newRuntime.anchorPrevTotalTokens).toBeUndefined();
    expect(r.newRuntime.anchorPrevKind).toBeUndefined();
    expect(r.newRuntime.anchorPrevLogRevision).toBeUndefined();
    expect(r.newRuntime.anchorLastRho).toBe(1.5);
    expect(r.newRuntime.anchorFlipCount ?? 0).toBe(0);
    rt = r.newRuntime;
    // 恢复轮因 prevKind 缺失走 B 桥接：只计 1090→1110 的 20 步，不双计缺口。
    r = decide(snap(1110, 100000), rt, ANCHOR_WIDE, 13, undefined, 0, anchorSample(10120, 'usage', 3));
    expect(r.growthTokens).toBe(145);
    expect(r.newRuntime.anchorGrowthTokens).toBe(145);
    rt = r.newRuntime;
    r = decide(snap(1120, 100000), rt, ANCHOR_WIDE, 14, undefined, 0, anchorSample(10150, 'usage', 4));
    expect(r.newRuntime.anchorGrowthTokens).toBe(175);
  });

  it('non-advancing logRevision takes B branch, not A', () => {
    let rt = createSessionRuntime(ANCHOR_WIDE, mintStepTokens(1000), 0);
    let r = decide(snap(1000, 100000), rt, ANCHOR_WIDE, 10, undefined, 0, anchorSample(10000, 'usage', 5, 2));
    rt = r.newRuntime;
    // rev 同值：不走 A 的 80，走 B 的 2*30=60。
    r = decide(snap(1030, 100000), rt, ANCHOR_WIDE, 11, undefined, 0, anchorSample(10080, 'usage', 5));
    expect(r.newRuntime.anchorGrowthTokens).toBe(60);
    rt = r.newRuntime;
    // rev 回退：仍走 B。
    r = decide(snap(1040, 100000), rt, ANCHOR_WIDE, 12, undefined, 0, anchorSample(10100, 'usage', 4));
    expect(r.newRuntime.anchorGrowthTokens).toBe(80);
    rt = r.newRuntime;
    // rev 真正推进后恢复 A。
    r = decide(snap(1050, 100000), rt, ANCHOR_WIDE, 13, undefined, 0, anchorSample(10130, 'usage', 6));
    expect(r.newRuntime.anchorGrowthTokens).toBe(110);
  });

  it('compress/native consumption zeroes the segment but defers the resync to the post-compression sample', () => {
    let rt = createSessionRuntime(ANCHOR_WIDE, mintStepTokens(1000), 0);
    let r = decide(snap(1000, 100000), rt, ANCHOR_WIDE, 10, undefined, 0, anchorSample(10000, 'usage', 1));
    rt = r.newRuntime;
    r = decide(snap(1040, 100000), rt, ANCHOR_WIDE, 11, undefined, 0, anchorSample(10040, 'usage', 2));
    expect(r.newRuntime.anchorGrowthTokens).toBe(40);
    rt = r.newRuntime;
    // compress 轮（2026-12-12 修正）：累计清零（段重置），但本轮样本可能仍是压前
    // 口径——prev/flip/rho 一律不入账，挂起重锚。
    r = decide(snap(900, 100000), rt, ANCHOR_WIDE, 12, { compressCompleted: 1 }, 0, anchorSample(9000, 'usage', 3, 1.8));
    expect(r.decision).toBe('none');
    expect(r.growthTokens).toBe(0);
    expect(r.newRuntime.anchorGrowthTokens).toBe(0);
    expect(r.newRuntime.anchorPrevStepTokens).toBe(1040);
    expect(r.newRuntime.anchorPrevTotalTokens).toBe(10040);
    expect(r.newRuntime.anchorLastRho).toBeUndefined();
    expect(r.newRuntime.anchorResyncPending).toBe(true);
    expect(r.newRuntime.anchorFlipCount ?? 0).toBe(0);
    expect(r.newRuntime.stepBaselineTokens).toBe(900);
    rt = r.newRuntime;
    // 压后首样本：差分丢弃（含压缩一次性跳变），清零重锚并同步 prev。
    r = decide(snap(930, 100000), rt, ANCHOR_WIDE, 13, undefined, 0, anchorSample(9030, 'usage', 4));
    expect(r.newRuntime.anchorGrowthTokens).toBe(0);
    expect(r.newRuntime.anchorPrevTotalTokens).toBe(9030);
    expect(r.newRuntime.anchorResyncPending).toBeUndefined();
    rt = r.newRuntime;
    r = decide(snap(960, 100000), rt, ANCHOR_WIDE, 14, undefined, 0, anchorSample(9060, 'usage', 5));
    expect(r.newRuntime.anchorGrowthTokens).toBe(30);
    rt = r.newRuntime;
    // native 轮同样处置：清零 + 挂起；压后首样本才记 kind 翻转与 rho。
    r = decide(snap(800, 100000), rt, ANCHOR_WIDE, 15, { nativeCompressCompleted: 1 }, 0, anchorSample(8000, 'estimated', 6, 2.5));
    expect(r.newRuntime.anchorGrowthTokens).toBe(0);
    expect(r.newRuntime.anchorResyncPending).toBe(true);
    expect(r.newRuntime.anchorPrevKind).toBe('usage');
    expect(r.newRuntime.anchorFlipCount ?? 0).toBe(0);
    rt = r.newRuntime;
    r = decide(snap(830, 100000), rt, ANCHOR_WIDE, 16, undefined, 0, anchorSample(8100, 'estimated', 7, 2.5));
    expect(r.newRuntime.anchorGrowthTokens).toBe(0);
    expect(r.newRuntime.anchorFlipCount).toBe(1);
    expect(r.newRuntime.anchorLastRho).toBe(2.5);
    expect(r.newRuntime.anchorPrevKind).toBe('estimated');
    rt = r.newRuntime;
    r = decide(snap(860, 100000), rt, ANCHOR_WIDE, 17, undefined, 0, anchorSample(8200, 'estimated', 8));
    // 双 estimated 不满足 A（要求双 usage），走 B：rho 2.5 × 步长 30 = 75。
    expect(r.newRuntime.anchorGrowthTokens).toBe(75);
  });

  it('stale-anchor compress round is not the zero point (2026-12-12 fix)', () => {
    // 真实样本 3（session-779749db）形态：压缩落地后的首个 pre-step，宿主 measure()
    // 的锚仍指向压缩前的 assistant usage，报 130653（压后真实压力 ≈79.6K + 假零点
    // 54.8K）；下一个样本锚换新，报 79568（较上一样本 −51K，即真实缩量）。
    // 修复前：压缩轮把 130653 当零点 → 下轮加 −51085，累计被压穿，提醒系统性迟到。
    let rt = createSessionRuntime(ANCHOR_WIDE, mintStepTokens(1000), 0);
    let r = decide(snap(1000, 100000), rt, ANCHOR_WIDE, 10, undefined, 0, anchorSample(181786, 'usage', 1));
    rt = r.newRuntime; // 建链轮
    r = decide(snap(1010, 100000), rt, ANCHOR_WIDE, 11, undefined, 0, anchorSample(191000, 'usage', 2));
    expect(r.newRuntime.anchorGrowthTokens).toBe(9214);
    rt = r.newRuntime;
    // 压缩轮：样本可能是压前口径 → 不进零点，累计清零、prev 原样、挂起重锚。
    r = decide(snap(1010, 100000), rt, ANCHOR_WIDE, 12, { compressCompleted: 1 }, 0, anchorSample(130653, 'usage', 3));
    expect(r.decision).toBe('none');
    expect(r.newRuntime.anchorGrowthTokens).toBe(0);
    expect(r.newRuntime.anchorPrevTotalTokens).toBe(191000);
    expect(r.newRuntime.anchorPrevLogRevision).toBe(2);
    expect(r.newRuntime.anchorResyncPending).toBe(true);
    rt = r.newRuntime;
    // 压后首样本：差分里含真实缩量（−51085），必须丢弃，只做重锚同步。
    r = decide(snap(1020, 100000), rt, ANCHOR_WIDE, 13, undefined, 0, anchorSample(79568, 'usage', 4));
    expect(r.decision).toBe('none');
    expect(r.newRuntime.anchorGrowthTokens).toBe(0);
    expect(r.newRuntime.anchorPrevTotalTokens).toBe(79568);
    expect(r.newRuntime.anchorPrevLogRevision).toBe(4);
    expect(r.newRuntime.anchorResyncPending).toBeUndefined();
    rt = r.newRuntime;
    // 之后照常累加，不再被负差抵消。
    r = decide(snap(1030, 100000), rt, ANCHOR_WIDE, 14, undefined, 0, anchorSample(84000, 'usage', 5));
    expect(r.newRuntime.anchorGrowthTokens).toBe(4432);
  });

  it('compress during metering-gap step: NaN sentinel then recalibration step', () => {
    let rt = createSessionRuntime(ANCHOR_WIDE, mintStepTokens(1000), 0);
    let r = decide(snap(1000, 100000), rt, ANCHOR_WIDE, 10, undefined, 0, anchorSample(10000, 'usage', 1, 1.5));
    rt = r.newRuntime;
    r = decide(snap(1040, 100000), rt, ANCHOR_WIDE, 11, undefined, 0, anchorSample(10040, 'usage', 2, 1.5));
    expect(r.newRuntime.anchorGrowthTokens).toBe(40);
    rt = r.newRuntime;
    // 计量缺失 + compress：哨兵 NaN、清 prev 四字段，保留 lastRho/flip。
    r = decide(snap(Number.NaN, 100000), rt, ANCHOR_WIDE, 12, { compressCompleted: 1 }, 0, null);
    expect(r.decision).toBe('none');
    expect(r.growthTokens).toBeUndefined();
    expect(Number.isNaN(r.newRuntime.anchorGrowthTokens)).toBe(true);
    expect(r.newRuntime.anchorPrevStepTokens).toBeUndefined();
    expect(r.newRuntime.anchorPrevTotalTokens).toBeUndefined();
    expect(r.newRuntime.anchorPrevKind).toBeUndefined();
    expect(r.newRuntime.anchorPrevLogRevision).toBeUndefined();
    expect(r.newRuntime.anchorLastRho).toBe(1.5);
    rt = r.newRuntime;
    // 次有效轮校准：清零重同步、本轮不触发（高压 0.99 也不紧急）。
    r = decide(snap(900, 100000), rt, ANCHOR_WIDE, 13, undefined, 0.99, anchorSample(9000, 'usage', 3));
    expect(r.decision).toBe('none');
    expect(r.growthTokens).toBeUndefined();
    expect(r.newRuntime.anchorGrowthTokens).toBe(0);
    expect(r.newRuntime.anchorPrevStepTokens).toBe(900);
    expect(r.newRuntime.anchorPrevTotalTokens).toBe(9000);
    rt = r.newRuntime;
    r = decide(snap(930, 100000), rt, ANCHOR_WIDE, 14, undefined, 0, anchorSample(9030, 'usage', 4));
    expect(r.newRuntime.anchorGrowthTokens).toBe(30);
  });

  it('compress during NaN-baseline calibration step: sentinel survives to next valid step', () => {
    // 基线未校准（NaN）且链已建立、累计 40 的手工态。
    const rt0 = runtimeWith({
      stepBaselineTokens: Number.NaN,
      anchorGrowthTokens: 40,
      anchorPrevStepTokens: mintStepTokens(1000),
      anchorPrevTotalTokens: mintCalibrateTokens(10000),
      anchorPrevKind: 'usage',
      anchorPrevLogRevision: 2,
      anchorLastRho: 1.5,
      anchorFlipCount: 0,
    });
    // 校准步上遇计量缺失 + compress：哨兵存活到下一有效轮（不被当轮清掉）。
    let r = decide(snap(Number.NaN, 100000), rt0, ANCHOR_WIDE, 20, { compressCompleted: 1 }, 0, null);
    expect(r.decision).toBe('none');
    expect(r.growthTokens).toBeUndefined();
    expect(Number.isNaN(r.newRuntime.anchorGrowthTokens)).toBe(true);
    expect(Number.isNaN(r.newRuntime.stepBaselineTokens)).toBe(true);
    expect(r.newRuntime.anchorPrevStepTokens).toBeUndefined();
    // 下一有效轮校准：不触发（含高压紧逼）。
    r = decide(snap(900, 100000), r.newRuntime, ANCHOR_WIDE, 21, undefined, 0.99, anchorSample(9000, 'usage', 3));
    expect(r.decision).toBe('none');
    expect(r.growthTokens).toBeUndefined();
    expect(r.newRuntime.anchorGrowthTokens).toBe(0);
    expect(r.newRuntime.stepBaselineTokens).toBe(900);
    r = decide(snap(930, 100000), r.newRuntime, ANCHOR_WIDE, 22, undefined, 0, anchorSample(9030, 'usage', 4));
    expect(r.newRuntime.anchorGrowthTokens).toBe(30);
  });

  it('valid-meter compress on a would-be calibration step re-anchors instead of calibrating', () => {
    const rt0 = runtimeWith({
      stepBaselineTokens: Number.NaN,
      anchorGrowthTokens: 40,
      anchorPrevStepTokens: mintStepTokens(1000),
      anchorPrevTotalTokens: mintCalibrateTokens(10000),
      anchorPrevKind: 'usage',
      anchorPrevLogRevision: 2,
      anchorLastRho: 1.5,
    });
    // 步骤 2 的 valid-meter compress 先把基线重锚为有限值 → 走压缩轮而非校准轮：
    // growthTokens 到达判定段写入 0（非校准轮的 undefined）；锚定侧只清零挂起，
    // prev 保持压前口径直到压后样本（2026-12-12 修正）。
    const r = decide(snap(900, 100000), rt0, ANCHOR_WIDE, 20, { compressCompleted: 1 }, 0.99, anchorSample(9000, 'usage', 3));
    expect(r.decision).toBe('none');
    expect(r.growthTokens).toBe(0);
    expect(r.newRuntime.anchorGrowthTokens).toBe(0);
    expect(r.newRuntime.stepBaselineTokens).toBe(900);
    expect(r.newRuntime.anchorPrevStepTokens).toBe(1000);
    expect(r.newRuntime.anchorPrevTotalTokens).toBe(10000);
    expect(r.newRuntime.anchorResyncPending).toBe(true);
    const r2 = decide(snap(930, 100000), r.newRuntime, ANCHOR_WIDE, 21, undefined, 0, anchorSample(9030, 'usage', 4));
    expect(r2.newRuntime.anchorGrowthTokens).toBe(0);
    expect(r2.newRuntime.anchorPrevTotalTokens).toBe(9030);
    const r3 = decide(snap(960, 100000), r2.newRuntime, ANCHOR_WIDE, 22, undefined, 0, anchorSample(9060, 'usage', 5));
    expect(r3.newRuntime.anchorGrowthTokens).toBe(30);
  });

  it('metering gap without compress: prev kept, recovery step spans the gap once', () => {
    let rt = createSessionRuntime(ANCHOR_WIDE, mintStepTokens(1000), 0);
    let r = decide(snap(1000, 100000), rt, ANCHOR_WIDE, 10, undefined, 0, anchorSample(10000, 'usage', 1, 1.5));
    rt = r.newRuntime;
    r = decide(snap(1040, 100000), rt, ANCHOR_WIDE, 11, undefined, 0, anchorSample(10040, 'usage', 2, 1.5));
    expect(r.newRuntime.anchorGrowthTokens).toBe(40);
    rt = r.newRuntime;
    // 计量缺失轮样本忽略：prev 与累计原样保留（样本里的巨大 rev/total 不落账）。
    r = decide(snap(Number.NaN, 100000), rt, ANCHOR_WIDE, 12, undefined, 0, anchorSample(99999, 'usage', 99, 3));
    expect(r.decision).toBe('none');
    expect(r.growthTokens).toBeUndefined();
    expect(r.newRuntime.anchorGrowthTokens).toBe(40);
    expect(r.newRuntime.anchorPrevStepTokens).toBe(1040);
    expect(r.newRuntime.anchorPrevTotalTokens).toBe(10040);
    expect(r.newRuntime.anchorPrevLogRevision).toBe(2);
    expect(r.newRuntime.anchorLastRho).toBe(1.5);
    rt = r.newRuntime;
    // 恢复轮 A 以总量差跨缺口一次：10100-10040=60。
    r = decide(snap(1120, 100000), rt, ANCHOR_WIDE, 13, undefined, 0, anchorSample(10100, 'usage', 3));
    expect(r.newRuntime.anchorGrowthTokens).toBe(100);
  });

  it('emit zeroes accumulation, keeps prev, title value equals pre-emit accumulation', () => {
    let rt = createSessionRuntime(ANCHOR, mintStepTokens(1000), 0);
    let r = decide(snap(1000, 100000), rt, ANCHOR, 10, undefined, 0, anchorSample(10000, 'usage', 1));
    rt = r.newRuntime;
    r = decide(snap(1040, 100000), rt, ANCHOR, 11, undefined, 0, anchorSample(10040, 'usage', 2));
    expect(r.newRuntime.anchorGrowthTokens).toBe(40);
    rt = r.newRuntime;
    r = decide(snap(1070, 100000), rt, ANCHOR, 12, undefined, 0, anchorSample(10110, 'usage', 3));
    expect(r.decision).toBe('regular');
    expect(r.growthTokens).toBe(110);
    expect(r.newRuntime.anchorGrowthTokens).toBe(0);
    expect(r.newRuntime.anchorPrevStepTokens).toBe(1070);
    expect(r.newRuntime.anchorPrevTotalTokens).toBe(10110);
    expect(r.newRuntime.anchorPrevLogRevision).toBe(3);
    rt = r.newRuntime;
    r = decide(snap(1090, 100000), rt, ANCHOR, 13, undefined, 0, anchorSample(10130, 'usage', 4));
    expect(r.decision).toBe('none');
    expect(r.growthTokens).toBe(20);
  });

  it('emergency emit: anchor track continues from current prev (two-track fork)', () => {
    // 步进基线（1500）高于当前步长（1450）：步进轨经 max 保持 1500，锚定轨 prev 取当前 1450。
    const rt0 = runtimeWith({
      stepBaselineTokens: 1500,
      lastNudgeStep: -1000,
      anchorGrowthTokens: 40,
      anchorPrevStepTokens: mintStepTokens(1400),
      anchorPrevTotalTokens: mintCalibrateTokens(10040),
      anchorPrevKind: 'usage',
      anchorPrevLogRevision: 2,
      anchorLastRho: 1,
    });
    const r = decide(snap(1450, 100000), rt0, ANCHOR, 20, undefined, 0.99, anchorSample(10070, 'usage', 3));
    expect(r.decision).toBe('emergency');
    expect(r.growthTokens).toBe(70);
    expect(r.newRuntime.anchorGrowthTokens).toBe(0);
    expect(r.newRuntime.anchorPrevStepTokens).toBe(1450);
    expect(r.newRuntime.anchorPrevTotalTokens).toBe(10070);
    expect(r.newRuntime.stepBaselineTokens).toBe(1500);
    // 次轮锚定轨从当前 prev 继续 A 计 30；步进轨为负（1470-1500）。
    const r2 = decide(snap(1470, 100000), r.newRuntime, ANCHOR, 21, undefined, 0, anchorSample(10100, 'usage', 4));
    expect(r2.decision).toBe('none');
    expect(r2.growthTokens).toBe(30);
    expect(r2.newRuntime.anchorGrowthTokens).toBe(30);
  });

  it('chain unestablished falls back to current step-difference formula', () => {
    const rt = createSessionRuntime(ANCHOR, mintStepTokens(1000), 0);
    for (const key of [
      'anchorGrowthTokens',
      'anchorPrevStepTokens',
      'anchorPrevTotalTokens',
      'anchorPrevKind',
      'anchorPrevLogRevision',
      'anchorLastRho',
      'anchorFlipCount',
    ] as const) {
      expect(key in rt).toBe(false);
    }
    // 链未建立：锚定样本 total 再巨大也不作差分，触发值回退步进差 100 → regular。
    const r = decide(snap(1100, 100000), rt, ANCHOR, 10, undefined, 0, anchorSample(99999, 'usage', 1, 3));
    expect(r.decision).toBe('regular');
    expect(r.growthTokens).toBe(100);
    expect(r.newRuntime.anchorGrowthTokens).toBe(0);
    expect(r.newRuntime.anchorPrevStepTokens).toBe(1100);
    expect(r.newRuntime.anchorPrevTotalTokens).toBe(99999);
    // 未达线时回退值即步进差本身。
    const rt2 = createSessionRuntime(ANCHOR, mintStepTokens(1000), 0);
    const r2 = decide(snap(1050, 100000), rt2, ANCHOR, 10, undefined, 0, anchorSample(99999, 'usage', 1));
    expect(r2.decision).toBe('none');
    expect(r2.growthTokens).toBe(50);
    expect(r2.newRuntime.anchorGrowthTokens).toBe(0);
  });

  it('enabled=false steps leave prev intact; re-enable spans the window once', () => {
    let rt = createSessionRuntime(ANCHOR_WIDE, mintStepTokens(1000), 0);
    let r = decide(snap(1000, 100000), rt, ANCHOR_WIDE, 10, undefined, 0, anchorSample(10000, 'usage', 1, 1.5));
    rt = r.newRuntime;
    r = decide(snap(1040, 100000), rt, ANCHOR_WIDE, 11, undefined, 0, anchorSample(10040, 'usage', 2, 1.5));
    expect(r.newRuntime.anchorGrowthTokens).toBe(40);
    const established = r.newRuntime;
    const disabled: PluginConfig = { ...ANCHOR_WIDE, enabled: false };
    const rd = decide(snap(1200, 100000), established, disabled, 12, undefined, 0.99, anchorSample(10500, 'usage', 3));
    expect(rd.decision).toBe('none');
    expect(rd.growthTokens).toBeUndefined();
    expect(rd.newRuntime).toBe(established);
    expect(rd.newRuntime.anchorPrevTotalTokens).toBe(10040);
    expect(rd.newRuntime.anchorGrowthTokens).toBe(40);
    // 再启用：A 以总量差跨窗一次，40+560=600。
    const r2 = decide(snap(1250, 100000), established, ANCHOR_WIDE, 13, undefined, 0, anchorSample(10600, 'usage', 4));
    expect(r2.decision).toBe('none');
    expect(r2.growthTokens).toBe(600);
    expect(r2.newRuntime.anchorGrowthTokens).toBe(600);
  });

  it('omitted anchorSample (undefined) leaves anchor fields untouched', () => {
    const rt0 = runtimeWith({
      stepBaselineTokens: 1000,
      lastNudgeStep: -1000,
      anchorGrowthTokens: 40,
      anchorPrevStepTokens: mintStepTokens(1040),
      anchorPrevTotalTokens: mintCalibrateTokens(10040),
      anchorPrevKind: 'usage',
      anchorPrevLogRevision: 2,
      anchorLastRho: 1.5,
      anchorFlipCount: 2,
    });
    // 漏传样本（未接线）：走现行步进差路径发射，已存锚定字段不被 emit 清零。
    const r = decide(snap(1200, 100000), rt0, ANCHOR, 20, undefined, 0);
    expect(r.decision).toBe('regular');
    expect(r.growthTokens).toBe(200);
    expect(r.newRuntime.anchorGrowthTokens).toBe(40);
    expect(r.newRuntime.anchorPrevStepTokens).toBe(1040);
    expect(r.newRuntime.anchorPrevTotalTokens).toBe(10040);
    expect(r.newRuntime.anchorPrevKind).toBe('usage');
    expect(r.newRuntime.anchorPrevLogRevision).toBe(2);
    expect(r.newRuntime.anchorLastRho).toBe(1.5);
    expect(r.newRuntime.anchorFlipCount).toBe(2);
    // 全新 runtime 在未接线轮次仍不建任何锚定键。
    const fresh = createSessionRuntime(ANCHOR, mintStepTokens(1000), 0);
    const r2 = decide(snap(1100, 100000), fresh, ANCHOR, 10, undefined, 0);
    expect(r2.decision).toBe('regular');
    for (const key of [
      'anchorGrowthTokens',
      'anchorPrevStepTokens',
      'anchorPrevTotalTokens',
      'anchorPrevKind',
      'anchorPrevLogRevision',
      'anchorLastRho',
      'anchorFlipCount',
    ] as const) {
      expect(key in r2.newRuntime).toBe(false);
    }
  });

  it('rho sanitization: non-finite/<=0 discarded, clamp to [0.7, 3.0]', () => {
    let rt = createSessionRuntime(ANCHOR_WIDE, mintStepTokens(1000), 0);
    let r = decide(snap(1000, 100000), rt, ANCHOR_WIDE, 10, undefined, 0, anchorSample(10000, 'usage', 1, 0.05));
    expect(r.newRuntime.anchorLastRho).toBe(0.7);
    rt = r.newRuntime;
    r = decide(snap(1100, 100000), rt, ANCHOR_WIDE, 11, undefined, 0, anchorSample(15000, 'estimated', 2));
    expect(r.newRuntime.anchorGrowthTokens).toBe(70);
    expect(r.newRuntime.anchorLastRho).toBe(0.7);
    rt = r.newRuntime;
    // NaN rho 丢弃，落 lastRho 链（0.7），不毒化累计。
    r = decide(snap(1200, 100000), rt, ANCHOR_WIDE, 12, undefined, 0, anchorSample(16000, 'estimated', 3, Number.NaN));
    expect(r.newRuntime.anchorGrowthTokens).toBe(140);
    expect(r.newRuntime.anchorLastRho).toBe(0.7);
    rt = r.newRuntime;
    // rho=5 钳到 3.0 并写入 lastRho；本轮桥接 B 用钳后值。
    r = decide(snap(1300, 100000), rt, ANCHOR_WIDE, 13, undefined, 0, anchorSample(17000, 'usage', 4, 5));
    expect(r.newRuntime.anchorGrowthTokens).toBe(440);
    expect(r.newRuntime.anchorLastRho).toBe(3);
  });
});

describe('computeAnchorDelta pure function (§5.5 A/B table, status single source)', () => {
  it('A branch when usage-to-usage with advancing revision, ignoring rho', () => {
    const d = computeAnchorDelta(
      anchorSample(10100, 'usage', 3, 0.1),
      {
        prevStep: mintStepTokens(1000),
        prevTotal: mintCalibrateTokens(10000),
        prevKind: 'usage',
        prevLogRevision: 2,
        lastRho: 2,
      },
      1050,
    );
    expect(d).toBe(100);
  });

  it('B branch otherwise, with rho sanitization on both sample and prev.lastRho', () => {
    const prevStep = mintStepTokens(1000);
    // 同 rev 不走 A：样本 rho 0.1 钳到 0.7。
    expect(
      computeAnchorDelta(anchorSample(10100, 'usage', 2, 0.1), {
        prevStep,
        prevTotal: mintCalibrateTokens(10000),
        prevKind: 'usage',
        prevLogRevision: 2,
      }, 1100),
    ).toBe(70);
    // 样本 rho 非有限/非正丢弃，落 prev.lastRho（再钳到 3.0）。
    expect(
      computeAnchorDelta(anchorSample(10100, 'usage', 2, Number.NaN), { prevStep, lastRho: 99 }, 1100),
    ).toBe(300);
    expect(
      computeAnchorDelta(anchorSample(10100, 'estimated', 2, 0), { prevStep, lastRho: 2 }, 1100),
    ).toBe(200);
    expect(
      computeAnchorDelta(anchorSample(10100, 'estimated', 2, Number.POSITIVE_INFINITY), { prevStep }, 1100),
    ).toBe(100);
    // prevStep 缺失时步长为 0（恢复轮桥接的零增量语义）。
    expect(computeAnchorDelta(null, {}, 1100)).toBe(0);
    expect(computeAnchorDelta(anchorSample(10100, 'estimated', 2, 2), {}, 1100)).toBe(0);
    // prevTotal 缺失时 usage 也不走 A（样本缺失轮清 prev 后的桥接）。
    expect(
      computeAnchorDelta(anchorSample(10100, 'usage', 9, 1), { prevStep, prevKind: 'usage', prevLogRevision: 1 }, 1100),
    ).toBe(100);
  });
});

describe('DecideInputs 对象入参等价（P1 §6.1）', () => {
  it('对象入参、旧位置包装、本文件包装三路结果逐字段相同', () => {
    const rt = createSessionRuntime(BASE, mintStepTokens(1000), 0);
    const inc = { modelStepsCompleted: 1 };
    const viaObject = decideCore(snap(1200, 100000), rt, BASE, 20, {
      increments: inc,
      pressureRatio: undefined,
    });
    const viaWrapper = decide(snap(1200, 100000), rt, BASE, 20, inc, undefined);
    expect(viaObject).toEqual(viaWrapper);
    // 锚定样本三态：null（采样缺失轮）仍走 alt 推进并落链，与 undefined（未接线跳过）不同——
    // 对象缺省 ≡ undefined 的语义由 wrapper 直通路径锁定，此处只钉 null 的落链事实。
    const anchorRt = createSessionRuntime(ANCHOR, mintStepTokens(1000), 0);
    const viaNull = decideCore(snap(1200, 100000), anchorRt, ANCHOR, 20, { anchorSample: null, pressureRatio: 0 });
    expect(viaNull.newRuntime.anchorPrevStepTokens).toBe(1200);
    const viaUndefined = decideCore(snap(1200, 100000), anchorRt, ANCHOR, 20, { pressureRatio: 0 });
    expect(viaUndefined.newRuntime.anchorPrevStepTokens).toBeUndefined();
  });
});
