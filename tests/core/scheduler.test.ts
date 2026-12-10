import { describe, expect, it } from 'vitest';

import type { PluginConfig } from '../../src/config.js';
import {
  createSessionRuntime,
  decide,
  effectiveGrowthThreshold,
  type SessionRuntime,
} from '../../src/core/scheduler.js';
import type { Snapshot } from '../../src/core/types.js';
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
function snap(totalTokens: number, contextWindow?: number, openTurn: number | null = 7): Snapshot {
  return {
    generation: 0,
    surfaceBlocks: [],
    historyBlocks: [],
    bridge: new Map(),
    meter:
      contextWindow !== undefined ? { totalTokens, contextWindow } : { totalTokens },
    lock: {},
    openTurn,
    counts: { modelStepsCompleted: 0, compressCompleted: 0, nativeCompressCompleted: 0 },
    compressTransactions: [],
  };
}

/** Hand-crafted runtime for one-row decision-table cases. */
function runtimeWith(over: Partial<SessionRuntime>): SessionRuntime {
  return {
    baselineTokens: 1000,
    lastNudgeStep: -1000,
    defer: { streak: 0 },
    configSnapshot: BASE,
    ...over,
  };
}

describe('regular tier: growth threshold and cooldown (§6.1/§6.2/§13.1)', () => {
  it('fires regular exactly at the growth threshold and advances baseline/pending', () => {
    const rt = createSessionRuntime(BASE, 1000, 0);
    expect(rt).toMatchObject({ baselineTokens: 1000, lastNudgeStep: -5 });
    expect(rt.defer).toEqual({ streak: 0 });

    const below = decide(snap(1099, 100000), rt, BASE, 10);
    expect(below.decision).toBe('none');
    expect(below.newRuntime.baselineTokens).toBe(1000);
    expect(below.newRuntime.defer.pending).toBeUndefined();

    const at = decide(snap(1100, 100000), rt, BASE, 10);
    expect(at.decision).toBe('regular');
    expect(at.newRuntime.baselineTokens).toBe(1100);
    expect(at.newRuntime.lastNudgeStep).toBe(10);
    expect(at.newRuntime.defer.pending).toEqual({ step: 10, turn: 7 });
    expect(at.newRuntime.defer.streak).toBe(0);
  });

  it('does not fire again inside the cooldown window, fires at its edge', () => {
    const rt = runtimeWith({ baselineTokens: 1100, lastNudgeStep: 10 });
    // step 14: 14 - 10 = 4 < 5 cooldown steps, even though growth is met
    expect(decide(snap(1200, 100000), rt, BASE, 14).decision).toBe('none');
    // step 15: exactly 5 steps later, cooldown has passed
    const edge = decide(snap(1200, 100000), rt, BASE, 15);
    expect(edge.decision).toBe('regular');
    expect(edge.newRuntime.lastNudgeStep).toBe(15);
  });

  it('stays silent below the threshold even long after cooldown', () => {
    const rt = runtimeWith({ baselineTokens: 1000, lastNudgeStep: -1000 });
    const r = decide(snap(1050, 100000), rt, BASE, 30);
    expect(r.decision).toBe('none');
    expect(r.newRuntime.baselineTokens).toBe(1000);
    expect(r.newRuntime.defer.pending).toBeUndefined();
  });

  it('uses the config argument for thresholds (freeze point is runtime.ts, §10)', () => {
    const rt = runtimeWith({ baselineTokens: 1000, lastNudgeStep: -1000 });
    const wider: PluginConfig = { ...BASE, growthTokens: 200 };
    expect(decide(snap(1150, 100000), rt, wider, 30).decision).toBe('none');
    expect(decide(snap(1150, 100000), rt, BASE, 30).decision).toBe('regular');
  });

  it('does not read snapshot lock: §6 gives the scheduler no lock rule', () => {
    const rt = runtimeWith({ baselineTokens: 1000, lastNudgeStep: -1000 });
    const locked = { ...snap(1100, 100000), lock: { active: { compactionId: 'c1', seq: 3 } } };
    expect(decide(locked, rt, BASE, 30).decision).toBe('regular');
  });
});

describe('defer state machine: pending resolution and streak (§6.3)', () => {
  it('counts one defer and clears pending when a model step completes without compress', () => {
    const rt = runtimeWith({
      baselineTokens: 1100,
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
      baselineTokens: 1100,
      lastNudgeStep: 10,
      defer: { streak: 0, pending: { step: 10, turn: 7 } },
    });
    const r = decide(snap(1105, 100000), rt, BASE, 14, { modelStepsCompleted: 3 });
    expect(r.newRuntime.defer.streak).toBe(1);
    expect(r.newRuntime.defer.pending).toBeUndefined();
  });

  it('keeps pending untouched when no model step has completed yet', () => {
    const rt = runtimeWith({
      baselineTokens: 1100,
      lastNudgeStep: 10,
      defer: { streak: 1, pending: { step: 10, turn: 7 } },
    });
    const omitted = decide(snap(1105, 100000), rt, BASE, 10);
    expect(omitted.newRuntime.defer).toEqual({ streak: 1, pending: { step: 10, turn: 7 } });
    const zeroSteps = decide(snap(1105, 100000), rt, BASE, 10, { modelStepsCompleted: 0 });
    expect(zeroSteps.newRuntime.defer).toEqual({ streak: 1, pending: { step: 10, turn: 7 } });
  });

  it('ignores model-step completions when there is no pending nudge', () => {
    const rt = runtimeWith({ baselineTokens: 1000, lastNudgeStep: -1000, defer: { streak: 2 } });
    const r = decide(snap(1005, 100000), rt, BASE, 11, { modelStepsCompleted: 1 });
    expect(r.newRuntime.defer.streak).toBe(2);
  });

  it('compress completion resets streak, clears pending and rebaselines to current meter', () => {
    const rt = runtimeWith({
      baselineTokens: 1100,
      lastNudgeStep: 10,
      defer: { streak: 2, pending: { step: 10, turn: 7 } },
    });
    const r = decide(snap(1050, 100000), rt, BASE, 20, { compressCompleted: 1 });
    expect(r.decision).toBe('none');
    expect(r.newRuntime.defer.streak).toBe(0);
    expect(r.newRuntime.defer.pending).toBeUndefined();
    expect(r.newRuntime.baselineTokens).toBe(1050);
  });

  it('compress wins over a simultaneous model-step completion (no defer counted)', () => {
    const rt = runtimeWith({
      baselineTokens: 1100,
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
    const rt = runtimeWith({ baselineTokens: 1100, lastNudgeStep: 10, defer: { streak: 3 } });
    const r = decide(snap(1050, 100000), rt, BASE, 20, { compressCompleted: 1 });
    expect(r.newRuntime.defer.streak).toBe(0);
    expect(r.newRuntime.baselineTokens).toBe(1050);
  });

  it('does not mutate the input runtime', () => {
    const rt = runtimeWith({
      baselineTokens: 1100,
      lastNudgeStep: 10,
      defer: { streak: 0, pending: { step: 10, turn: 7 } },
    });
    const before = JSON.parse(JSON.stringify(rt)) as SessionRuntime;
    const r = decide(snap(1105, 100000), rt, BASE, 11, { modelStepsCompleted: 1 });
    expect(rt).toEqual(before);
    expect(r.newRuntime).not.toBe(rt);
  });
});

describe('backoff: threshold multiplier from defer streak (§6.3)', () => {
  it('no doubling below deferThreshold', () => {
    const rt = runtimeWith({ baselineTokens: 1000, defer: { streak: 2 } });
    expect(decide(snap(1100, 100000), rt, BASE, 30).decision).toBe('regular');
  });

  it('doubles from deferThreshold on: streak 3 => 2^3 = 8x the base growth', () => {
    const rt = runtimeWith({ baselineTokens: 1000, defer: { streak: 3 } });
    expect(decide(snap(1799, 100000), rt, BASE, 30).decision).toBe('none');
    expect(decide(snap(1800, 100000), rt, BASE, 30).decision).toBe('regular');
  });

  it('caps the multiplier at maxDeferBackoff', () => {
    const capped: PluginConfig = { ...BASE, maxDeferBackoff: 4 };
    const rt = runtimeWith({ baselineTokens: 1000, defer: { streak: 3 } });
    // min(2^3, 4) = 4 => effective 400, not 800
    expect(decide(snap(1399, 100000), rt, capped, 30).decision).toBe('none');
    expect(decide(snap(1400, 100000), rt, capped, 30).decision).toBe('regular');
  });

  it('effectiveGrowthThreshold: backoff table and cap extremes', () => {
    expect(effectiveGrowthThreshold(BASE, 100000, 0)).toBe(100);
    expect(effectiveGrowthThreshold(BASE, 100000, 2)).toBe(100);
    expect(effectiveGrowthThreshold(BASE, 100000, 3)).toBe(800);
    expect(effectiveGrowthThreshold(BASE, 100000, 4)).toBe(800); // min(16, 8)
    expect(effectiveGrowthThreshold(BASE, 100000, 30)).toBe(800); // min(2^30, 8)
  });
});

describe('small window derivation (§6.1)', () => {
  it('uses contextWindow/4 when the window is under 4x growthTokens', () => {
    // growth 100, window 300 < 400 => effective 75. Totals stay under the
    // emergency line (175/300 = 0.58) so only the regular tier is in play.
    const rt = runtimeWith({ baselineTokens: 100, lastNudgeStep: -1000 });
    expect(decide(snap(174, 300), rt, BASE, 30).decision).toBe('none');
    const at = decide(snap(175, 300), rt, BASE, 30);
    expect(at.decision).toBe('regular');
    expect(at.newRuntime.baselineTokens).toBe(175);
  });

  it('keeps growthTokens when the window reaches 4x growthTokens', () => {
    expect(effectiveGrowthThreshold(BASE, 400, 0)).toBe(100);
    expect(effectiveGrowthThreshold(BASE, 399, 0)).toBe(99.75);
    expect(effectiveGrowthThreshold(BASE, 100000, 0)).toBe(100);
  });

  it('multiplies the small-window base by the backoff multiplier', () => {
    // window 300 => base 75; streak 3 => 8x => 600
    expect(effectiveGrowthThreshold(BASE, 300, 3)).toBe(600);
  });
});

describe('emergency tier (§6.2)', () => {
  it('fires at the emergency line even with negative growth inside cooldown', () => {
    // baseline 1000, total 950 (growth -50), last nudge 1 step ago:
    // emergency bypasses both the growth threshold and the cooldown.
    const rt = runtimeWith({ baselineTokens: 1000, lastNudgeStep: 19, defer: { streak: 0 } });
    const r = decide(snap(950, 1000), rt, BASE, 20);
    expect(r.decision).toBe('emergency');
    // baseline takes the max-of-two-references rule (§6.1): it does not drop
    expect(r.newRuntime.baselineTokens).toBe(1000);
    expect(r.newRuntime.lastNudgeStep).toBe(20);
    expect(r.newRuntime.defer.pending).toEqual({ step: 20, turn: 7 });
  });

  it('advances the baseline when the meter sits above it at the emergency line', () => {
    const rt = runtimeWith({ baselineTokens: 900, lastNudgeStep: -1000 });
    const r = decide(snap(950, 1000), rt, BASE, 20);
    expect(r.decision).toBe('emergency');
    expect(r.newRuntime.baselineTokens).toBe(950);
  });

  it('stays below the line: no emergency, no regular either', () => {
    const rt = runtimeWith({ baselineTokens: 900, lastNudgeStep: -1000 });
    expect(decide(snap(949, 1000), rt, BASE, 20).decision).toBe('none');
  });

  it('without contextWindow the emergency tier never fires; regular still can', () => {
    const rt = runtimeWith({ baselineTokens: 1000, lastNudgeStep: -1000 });
    expect(decide(snap(5000), rt, BASE, 20).decision).toBe('regular');
    const quiet = runtimeWith({ baselineTokens: 1000, lastNudgeStep: -1000 });
    expect(decide(snap(1050), quiet, BASE, 20).decision).toBe('none');
  });

  it('treats a zero window as missing (no emergency, no division blow-up)', () => {
    const rt = runtimeWith({ baselineTokens: 1000, lastNudgeStep: -1000 });
    expect(decide(snap(5000, 0), rt, BASE, 20).decision).toBe('regular');
  });

  it('emergency outranks regular when both conditions hold (M-3)', () => {
    const rt = runtimeWith({ baselineTokens: 100, lastNudgeStep: -1000 });
    // growth 860 >= 100 and 960/1000 = 0.96 >= 0.95: both tiers armed
    expect(decide(snap(960, 1000), rt, BASE, 20).decision).toBe('emergency');
  });

  it('treats negative and NaN windows as missing (sanitized, M-3)', () => {
    const rt = runtimeWith({ baselineTokens: 1000, lastNudgeStep: -1000 });
    expect(decide(snap(5000, -5), rt, BASE, 20).decision).toBe('regular');
    expect(decide(snap(5000, Number.NaN), rt, BASE, 20).decision).toBe('regular');
    expect(effectiveGrowthThreshold(BASE, -5, 0)).toBe(100);
    expect(effectiveGrowthThreshold(BASE, Number.NaN, 0)).toBe(100);
  });

  it('records pending.turn as null between turns (openTurn null, M-3)', () => {
    const rt = runtimeWith({ baselineTokens: 1000, lastNudgeStep: -1000 });
    const r = decide(snap(950, 1000, null), rt, BASE, 20);
    expect(r.decision).toBe('emergency');
    expect(r.newRuntime.defer.pending).toEqual({ step: 20, turn: null });
  });
});

describe('missing meter and disabled plugin (§6.1 degradation)', () => {
  it('missing totalTokens: whole round silent, baseline and lastNudgeStep untouched', () => {
    const rt = runtimeWith({
      baselineTokens: 1000,
      lastNudgeStep: 8,
      defer: { streak: 1, pending: { step: 8, turn: 7 } },
    });
    const r = decide(snap(Number.NaN, 100000), rt, BASE, 20);
    expect(r.decision).toBe('none');
    expect(r.newRuntime.baselineTokens).toBe(1000);
    expect(r.newRuntime.lastNudgeStep).toBe(8);
  });

  it('missing meter still consumes projection increments for the defer machine', () => {
    const rt = runtimeWith({
      baselineTokens: 1000,
      lastNudgeStep: 8,
      defer: { streak: 1, pending: { step: 8, turn: 7 } },
    });
    const r = decide(snap(Number.NaN, 100000), rt, BASE, 9, { modelStepsCompleted: 1 });
    expect(r.decision).toBe('none');
    expect(r.newRuntime.defer.streak).toBe(2);
    expect(r.newRuntime.defer.pending).toBeUndefined();
    expect(r.newRuntime.baselineTokens).toBe(1000);
  });

  it('compress during a meter outage parks the baseline for recalibration (I-1)', () => {
    const rt = runtimeWith({
      baselineTokens: 1000,
      lastNudgeStep: -1000,
      defer: { streak: 2, pending: { step: 8, turn: 7 } },
    });
    const outage = decide(snap(Number.NaN, 100000), rt, BASE, 20, { compressCompleted: 1 });
    expect(outage.decision).toBe('none');
    // defer side still applies (定案 c) ...
    expect(outage.newRuntime.defer.streak).toBe(0);
    expect(outage.newRuntime.defer.pending).toBeUndefined();
    // ... and the re-anchor effect is not lost: baseline parks as NaN sentinel
    expect(Number.isFinite(outage.newRuntime.baselineTokens)).toBe(false);
    // next valid meter only calibrates (existing uninitialized path)
    const calibrate = decide(snap(1050, 100000), outage.newRuntime, BASE, 21);
    expect(calibrate.decision).toBe('none');
    expect(calibrate.newRuntime.baselineTokens).toBe(1050);
    // then normal growth accounting resumes from the recalibrated baseline
    const grown = decide(snap(1150, 100000), calibrate.newRuntime, BASE, 22);
    expect(grown.decision).toBe('regular');
    expect(grown.newRuntime.baselineTokens).toBe(1150);
  });

  it('uninitialized (non-finite) baseline calibrates to the first valid meter without firing', () => {
    const rt = createSessionRuntime(BASE, Number.NaN, 0);
    const first = decide(snap(1100, 100000), rt, BASE, 10);
    expect(first.decision).toBe('none');
    expect(first.newRuntime.baselineTokens).toBe(1100);
    const second = decide(snap(1200, 100000), first.newRuntime, BASE, 11);
    expect(second.decision).toBe('regular');
  });

  it('calibration outranks emergency on the first valid meter (M-3)', () => {
    const rt = createSessionRuntime(BASE, Number.NaN, 0);
    const r = decide(snap(950, 1000), rt, BASE, 10);
    expect(r.decision).toBe('none');
    expect(r.newRuntime.baselineTokens).toBe(950);
    expect(r.newRuntime.defer.pending).toBeUndefined();
  });

  it('enabled=false: silent round even at the emergency line, runtime returned as-is', () => {
    const rt = runtimeWith({ baselineTokens: 0, lastNudgeStep: -1000 });
    const off: PluginConfig = { ...BASE, enabled: false };
    const r = decide(snap(99999, 100000), rt, off, 20);
    expect(r.decision).toBe('none');
    expect(r.newRuntime).toBe(rt);
  });
});

describe('end-to-end: three defers arm the backoff, compress disarms it (§6.3)', () => {
  it('threads newRuntime through a full nudge/defer/backoff/compress sequence', () => {
    let rt = createSessionRuntime(BASE, 1000, 0);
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

    expect(step(1200, 16).decision).toBe('regular'); // nudge 2 (streak 1 < 3: no backoff)
    expect(step(1210, 17, { modelStepsCompleted: 1 }).decision).toBe('none'); // defer 2

    expect(step(1300, 22).decision).toBe('regular'); // nudge 3
    expect(step(1310, 23, { modelStepsCompleted: 1 }).decision).toBe('none'); // defer 3 => armed
    expect(rt.defer.streak).toBe(3);

    // effective threshold is now 100 * 8 = 800 above baseline 1300
    expect(step(2099, 30).decision).toBe('none');
    expect(step(2100, 31).decision).toBe('regular'); // nudge 4 at the backed-off line

    // the model finally compresses: streak clears, baseline re-anchors
    const cleared = step(2110, 32, { compressCompleted: 1 });
    expect(cleared.decision).toBe('none');
    expect(rt.defer).toEqual({ streak: 0 });
    expect(rt.baselineTokens).toBe(2110);

    // back to the plain 100-token growth line
    expect(step(2210, 37).decision).toBe('regular');
  });
});

describe('SessionRuntimeStore (src/runtime.ts): per-session holding, config freeze, dispose (§4.4/§10)', () => {
  it('getOrCreate freezes the first-seen config; later configs do not leak in', () => {
    const store = new SessionRuntimeStore();
    const first = { ...BASE, growthTokens: 111 };
    const rt = store.getOrCreate('s1', first, 1000, 0);
    first.growthTokens = 999; // caller-side mutation must not reach the snapshot
    const again = store.getOrCreate('s1', { ...BASE, growthTokens: 222 }, 5000, 9);
    expect(again).toBe(rt);
    expect(rt.configSnapshot.growthTokens).toBe(111);
    expect(rt.baselineTokens).toBe(1000);
    expect(store.get('s1')).toBe(rt);
    expect(store.get('unknown')).toBeUndefined();
  });

  it('dispose removes the session; a fresh getOrCreate picks up the new config', () => {
    const store = new SessionRuntimeStore();
    store.getOrCreate('s1', BASE, 1000, 0);
    store.dispose('s1');
    expect(store.get('s1')).toBeUndefined();
    const fresh = store.getOrCreate('s1', { ...BASE, growthTokens: 222 }, 2000, 40);
    expect(fresh.configSnapshot.growthTokens).toBe(222);
    expect(fresh.baselineTokens).toBe(2000);
    expect(fresh.defer).toEqual({ streak: 0 });
  });

  it('set replaces the held runtime and clear empties the whole table', () => {
    const store = new SessionRuntimeStore();
    const a = store.getOrCreate('a', BASE, 1000, 0);
    const b = store.getOrCreate('b', BASE, 3000, 0);
    const advanced = decide(snap(1100, 100000), a, a.configSnapshot, 10).newRuntime;
    store.set('a', advanced);
    expect(store.get('a')?.baselineTokens).toBe(1100);
    expect(store.get('b')).toBe(b);
    store.clear();
    expect(store.get('a')).toBeUndefined();
    expect(store.get('b')).toBeUndefined();
  });

  it('sessions are isolated by key', () => {
    const store = new SessionRuntimeStore();
    store.getOrCreate('a', BASE, 1000, 0);
    store.getOrCreate('b', BASE, 9000, 0);
    store.dispose('a');
    expect(store.get('a')).toBeUndefined();
    expect(store.get('b')?.baselineTokens).toBe(9000);
  });
});
