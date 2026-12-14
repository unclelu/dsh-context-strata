/**
 * clone 分块计划 T-CL4（G-CL1 / G-CL1b / G-CL5）性能验收 + R-CL3 序列化计时附测。
 *
 * 阶段 0 实测基线（v7，基线提交 a51e3ac，同机同口径由 `clone-bench-harness.ts`
 * 在项目 tmp 内临时副本录得；原始输出见 evidence/projection-clone-baseline-2026-12-15.log）：
 * - 纯 fold：N=8000 211.7ms、N=20000 2094.8ms（min-of-3，预热 3 次后采样）；
 * - 真实链路混合序：1887.5ms（min-of-3，预热 3 次后采样）；
 * - live 增量：286.703 µs/event（best-of-3，预热 3 次后采样）。
 * 阈值口径（设计 §9）：
 * - G-CL1：20000 < 200ms、8000 < 50ms（固定绝对阈值，不随新实现实测调参）；
 * - G-CL1b：mixedMs < BASELINE_MIXED_MS / 3；
 * - G-CL5：perEventUs <= BASELINE_LIVE_PER_EVENT_US（不回退）；
 * - R-CL3：20000 节点终态 v8 形状 serializeProjectionState + zod schema parse 计时登记（无阈值）。
 */
import { describe, expect, it } from 'vitest';
import { reduceEvents } from '../../src/core/projection.js';
import { projectionStateSchema } from '../../src/host/adapter.js';
import { serializeProjectionState } from '../../src/host/projection-unit.js';
import {
  benchLog,
  buildPureFoldEvents,
  measureLiveIncrementalUsPerEvent,
  measureMinMs,
  measureMixedRealLinkMs,
  measurePureFoldMs,
  mixedRealLinkCounts,
} from './clone-bench-harness.js';

export { measureMinMs };

/** 阶段 0 v7 真实链路混合序基线（ms，min-of-3；log 见 evidence/projection-clone-baseline-2026-12-15.log）。 */
export const BASELINE_MIXED_MS = 1887.5;
/** 阶段 0 v7 live 增量基线（µs/event，best-of-3；同 log）。 */
export const BASELINE_LIVE_PER_EVENT_US = 286.703;

describe('clone bench: T-CL4 性能验收（G-CL1 / G-CL1b / G-CL5 / R-CL3）', () => {
  it('G-CL1 冷重折纯 fold：8000 < 50ms、20000 < 200ms（min-of-3）', () => {
    const ms8000 = measurePureFoldMs(8000);
    benchLog(`[bench] pure-fold N=8000 ms=${ms8000.toFixed(1)} (threshold < 50ms)`);
    const ms20000 = measurePureFoldMs(20000);
    benchLog(
      `[bench] pure-fold N=20000 ms=${ms20000.toFixed(1)} (threshold < 200ms; v7 baseline 2094.8ms, ratio=${(2094.8 / ms20000).toFixed(1)}x)`,
    );
    expect(ms8000).toBeLessThan(50);
    expect(ms20000).toBeLessThan(200);
    benchLog('[verdict] G-CL1 PASS: cold refold 8000<50ms and 20000<200ms');
  }, 120000);

  it('G-CL1b 真实链路混合序：mixedMs < v7 基线 / 3', async () => {
    const mixedMs = await measureMixedRealLinkMs();
    const threshold = BASELINE_MIXED_MS / 3;
    const counts = await mixedRealLinkCounts();
    benchLog(
      `[bench] mixed-real-link ms=${mixedMs.toFixed(1)} (v7 baseline=${BASELINE_MIXED_MS.toFixed(1)}ms, threshold < ${threshold.toFixed(1)}ms, speedup=${(BASELINE_MIXED_MS / mixedMs).toFixed(1)}x)`,
    );
    benchLog(`[bench] mixed-real-link final counts=${JSON.stringify(counts)}`);
    expect(counts.modelStepsCompleted).toBe(8500);
    expect(counts.compressCompleted).toBe(250);
    expect(counts.nativeCompressCompleted).toBe(0);
    expect(counts.toolCalls).toEqual({ context_compress: 1000 });
    expect(mixedMs).toBeLessThan(threshold);
    benchLog('[verdict] G-CL1b PASS: mixed real-link time below one third of v7 baseline');
  }, 180000);

  it('G-CL5 live 增量：单事件均值不高于 v7 基线', () => {
    const perEventUs = measureLiveIncrementalUsPerEvent();
    benchLog(
      `[bench] live-incremental us/event=${perEventUs.toFixed(3)} (v7 baseline=${BASELINE_LIVE_PER_EVENT_US.toFixed(3)}us, speedup=${(BASELINE_LIVE_PER_EVENT_US / perEventUs).toFixed(1)}x)`,
    );
    expect(perEventUs).toBeLessThanOrEqual(BASELINE_LIVE_PER_EVENT_US);
    benchLog('[verdict] G-CL5 PASS: live incremental cost did not regress');
  }, 120000);

  it('R-CL3 恢复期附测：20000 节点终态 v8 serializeProjectionState + schema parse 计时', () => {
    const finalState = reduceEvents(buildPureFoldEvents(20000));
    const schema = projectionStateSchema();
    let serialized = '';
    let surfaceNodes = 0;
    let historyNodes = 0;
    const ms = measureMinMs(() => {
      serialized = serializeProjectionState(finalState);
      const parsed: any = schema.parse(JSON.parse(serialized));
      surfaceNodes = 0;
      historyNodes = 0;
      for (const chunk of parsed.surfaceChunks) surfaceNodes += chunk.length;
      for (const chunk of parsed.historyChunks) historyNodes += chunk.length;
    });
    benchLog(
      `[bench] v8 serialize+parse ms=${ms.toFixed(2)} (surfaceNodes=${surfaceNodes}, historyNodes=${historyNodes}, bytes=${serialized.length}, min-of-3; includes JSON.stringify+JSON.parse+zod strict parse)`,
    );
    // 独立复核（计时外）：20000 条交替节点在 surface/history 两视图各 20000 节点、均为分块表且 parse 成功。
    const restored: any = schema.parse(JSON.parse(serialized));
    expect(Array.isArray(restored.surfaceChunks)).toBe(true);
    expect(Array.isArray(restored.historyChunks)).toBe(true);
    expect(restored.surfaceChunks.every((c: unknown) => Array.isArray(c))).toBe(true);
    expect(restored.historyChunks.every((c: unknown) => Array.isArray(c))).toBe(true);
    expect(surfaceNodes).toBe(20000);
    expect(historyNodes).toBe(20000);
    benchLog('[verdict] R-CL3 recorded: v8 large-shape serialize+schema parse timing logged (no threshold)');
  }, 120000);
});
