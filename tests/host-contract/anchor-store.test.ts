/** 锚定快照纯函数合同：捕获/还原/白名单与恢复守卫。持久化写路径由 anchor-gateway / anchor-repository 测试覆盖。 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_PLUGIN_CONFIG, type PluginConfig } from '../../src/config.js';
import type { SessionRuntime } from '../../src/core/scheduler.js';
import { mintCalibrateTokens, mintStepTokens } from '../../src/core/types.js';
import { acceptSnapshot, captureSnapshot, parseSnapshot, runtimeFromSnapshot } from '../../src/core/anchor-snapshot.js';
const CONFIG: PluginConfig = { ...DEFAULT_PLUGIN_CONFIG, growthMeasurement: 'anchor' };
function runtimeWith(over: Partial<Omit<SessionRuntime, 'stepBaselineTokens'>> & { stepBaselineTokens?: number } = {}): SessionRuntime {
  const { stepBaselineTokens = 10_000, ...rest } = over;
  return { stepBaselineTokens: mintStepTokens(stepBaselineTokens), lastNudgeStep: 2, defer: { streak: 0 }, configSnapshot: Object.freeze({ ...CONFIG }), incrementsCursor: { modelStepsCompleted: 4, compressCompleted: 0, nativeCompressCompleted: 0 }, anchorGrowthTokens: 49_000, anchorPrevStepTokens: mintStepTokens(10_000), anchorPrevTotalTokens: mintCalibrateTokens(30_000), anchorPrevKind: 'usage', anchorPrevLogRevision: 9, anchorLastRho: 1.2, anchorFlipCount: 0, ...rest };
}
const ZERO_COUNTS = { modelStepsCompleted: 4, compressCompleted: 0, nativeCompressCompleted: 0 };

describe('快照纯函数（捕获/还原/守卫）', () => {
  it('独立紧急档已删除：旧快照携带 emergencySuppressArmed 仍可解析，新快照不写该字段', () => {
    const captured = captureSnapshot(runtimeWith(), 1);
    expect('emergencySuppressArmed' in captured).toBe(false);
    const parsed = parseSnapshot({ ...captured, emergencySuppressArmed: true } as never);
    expect(parsed).toBeDefined();
    const restored = runtimeFromSnapshot(parsed!, CONFIG, 1000);
    expect('emergencySuppressArmed' in restored).toBe(false);
  });

  it('捕获 → 还原保持字段与品牌（NaN 往返）', () => {
    const runtime = runtimeWith({ stepBaselineTokens: Number.NaN, anchorGrowthTokens: Number.NaN });
    const snap = captureSnapshot(runtime, 123);
    expect(snap.stepBaselineTokens).toBeNull();
    expect(snap.v).toBe(1);
    expect(snap.savedAt).toBe(123);
    const restored = runtimeFromSnapshot(snap, CONFIG, 500);
    expect(Number.isNaN(restored.stepBaselineTokens)).toBe(true);
    expect(Number.isNaN(restored.anchorGrowthTokens)).toBe(true);
    expect(restored.anchorPrevTotalTokens).toBe(30_000);
    expect(restored.anchorPrevLogRevision).toBe(9);
    expect(restored.deferSkipArmed).toBeUndefined();
    expect(restored.incrementsCursor).toEqual(ZERO_COUNTS);
    expect(restored.configSnapshot).not.toBe(CONFIG);
    expect(Object.isFrozen(restored.configSnapshot)).toBe(true);
  });

  it('schema：v 不符、数值 NaN、多余字段、缺必填字段一律丢弃', () => {
    const good = captureSnapshot(runtimeWith(), 1);
    expect(parseSnapshot(good)).toBeDefined();
    expect(parseSnapshot({ ...good, v: 2 })).toBeUndefined();
    expect(parseSnapshot({ ...good, lastNudgeStep: Number.NaN })).toBeUndefined();
    expect(parseSnapshot({ ...good, extra: 1 })).toBeUndefined();
    expect(parseSnapshot({ v: 1, savedAt: 1 })).toBeUndefined();
    expect(parseSnapshot(undefined)).toBeUndefined();
  });

  it('守卫：prev 三字段不同时存在 → 拒绝', () => {
    const snap = captureSnapshot(runtimeWith({ anchorPrevTotalTokens: undefined }), 1);
    expect(acceptSnapshot(snap, null, ZERO_COUNTS)).toBe(false);
  });

  it('守卫：cursor 超过当次投影计数（日志被截断）→ 拒绝', () => {
    const snap = captureSnapshot(runtimeWith(), 1);
    expect(acceptSnapshot(snap, null, { ...ZERO_COUNTS, modelStepsCompleted: 2 })).toBe(false);
    expect(acceptSnapshot(snap, null, { ...ZERO_COUNTS, compressCompleted: -1 })).toBe(false);
  });

  it('守卫：冷却不可推进（lastNudgeStep 超过当前步数）→ 拒绝', () => {
    const snap = captureSnapshot(runtimeWith({ lastNudgeStep: 99 }), 1);
    expect(acceptSnapshot(snap, null, ZERO_COUNTS)).toBe(false);
  });

  it('守卫：revision 倒退 → 拒绝；样本缺失时跳过 revision 条', () => {
    const snap = captureSnapshot(runtimeWith(), 1);
    expect(acceptSnapshot(snap, { total: mintCalibrateTokens(1), kind: 'usage', logRevision: 3 }, ZERO_COUNTS)).toBe(false);
    expect(acceptSnapshot(snap, undefined, ZERO_COUNTS)).toBe(true);
  });

  it('compressionLiveAtLastStep：true/false 建键往返，无存值（undefined）不建键', () => {
    const offSnap = captureSnapshot(runtimeWith({ compressionLiveAtLastStep: false }), 1);
    expect('compressionLiveAtLastStep' in offSnap).toBe(true);
    expect(offSnap.compressionLiveAtLastStep).toBe(false);
    const offRestored = runtimeFromSnapshot(parseSnapshot(offSnap)!, CONFIG, 1000);
    expect('compressionLiveAtLastStep' in offRestored).toBe(true);
    expect(offRestored.compressionLiveAtLastStep).toBe(false);
    const onSnap = captureSnapshot(runtimeWith({ compressionLiveAtLastStep: true }), 1);
    expect(onSnap.compressionLiveAtLastStep).toBe(true);
    expect(runtimeFromSnapshot(parseSnapshot(onSnap)!, CONFIG, 1000).compressionLiveAtLastStep).toBe(true);
    // 合成运行时无该字段（undefined）：不建键，与规格「缺字段=undefined 不重锚」对齐。
    const unsetSnap = captureSnapshot(runtimeWith(), 1);
    expect('compressionLiveAtLastStep' in unsetSnap).toBe(false);
    expect(unsetSnap.compressionLiveAtLastStep).toBeUndefined();
  });

  it('旧快照缺 compressionLiveAtLastStep：仍可解析，恢复后不建键（不重锚）', () => {
    const legacy = { ...captureSnapshot(runtimeWith({ compressionLiveAtLastStep: false }), 1) };
    delete legacy.compressionLiveAtLastStep;
    const parsed = parseSnapshot(legacy);
    expect(parsed).toBeDefined();
    const restored = runtimeFromSnapshot(parsed!, CONFIG, 1000);
    expect('compressionLiveAtLastStep' in restored).toBe(false);
    expect(restored.compressionLiveAtLastStep).toBeUndefined();
  });
});

