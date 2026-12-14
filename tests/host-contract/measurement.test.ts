/**
 * 宿主计量面解析边界（2026-12-14 设计 docs/superpowers/specs/
 * 2026-12-14-measurement-parse-boundary-design.md §3/§6）脏矩阵：
 * 解析器逐字对齐现行散装校验口径，仅 logRevision 与校准面两处脏值收紧。
 */
import { describe, expect, it } from 'vitest';
import {
  parseContextPressure,
  parseContextWindow,
  parseEstimateTokens,
  parseTokenMeasurement,
} from '../../src/host/measurement.js';

const usageRaw = (usage: Record<string, unknown>, over: Record<string, unknown> = {}) => ({
  totalTokens: 260,
  logRevision: 42,
  baseline: { kind: 'usage', usage },
  surfaceTokens: 180,
  surfaceDeltaTokens: 30,
  ...over,
});

describe('parseTokenMeasurement: overall shape + totalTokens', () => {
  it('null/undefined/非对象/function → null', () => {
    expect(parseTokenMeasurement(null)).toBeNull();
    expect(parseTokenMeasurement(undefined)).toBeNull();
    expect(parseTokenMeasurement(42)).toBeNull();
    expect(parseTokenMeasurement('x')).toBeNull();
    const fn = Object.assign(() => 1, { totalTokens: 5, logRevision: 1 });
    expect(parseTokenMeasurement(fn)).toBeNull();
  });

  it('totalTokens 非有限/异型 → null（含字符串数值不得蒙混）；负有限值放行（符号口径与现行一致）', () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, undefined, null, '260']) {
      expect(parseTokenMeasurement({ totalTokens: bad, logRevision: 1 })).toBeNull();
    }
    expect(parseTokenMeasurement({ totalTokens: -5, logRevision: 1 })?.totalTokens).toBe(-5);
    expect(parseTokenMeasurement({ totalTokens: 0, logRevision: 0 })).toMatchObject({ totalTokens: 0, logRevision: 0 });
  });
});

describe('parseTokenMeasurement: logRevision 五形态', () => {
  it('有限数保留（含 0）；undefined/NaN/Infinity/null/字符串 → undefined，其余字段不受影响', () => {
    expect(parseTokenMeasurement(usageRaw({ inputTokens: 1, outputTokens: 1 }))?.logRevision).toBe(42);
    for (const bad of [undefined, Number.NaN, Number.POSITIVE_INFINITY, null, '42']) {
      const parsed = parseTokenMeasurement(usageRaw(
        { inputTokens: 100, cacheReadTokens: 50, cacheWriteTokens: 25, outputTokens: 25 },
        { logRevision: bad },
      ));
      expect(parsed).not.toBeNull();
      expect(parsed?.logRevision).toBeUndefined();
      expect(parsed?.totalTokens).toBe(260);
      expect(parsed?.usagePromptTokens).toBe(175);
    }
  });
});

describe('parseTokenMeasurement: kind 归一与组装门序', () => {
  it('kind 三目归一：usage/estimated 原样，其余（含缺失）→ none', () => {
    expect(parseTokenMeasurement(usageRaw({ inputTokens: 1, outputTokens: 1 }))?.kind).toBe('usage');
    expect(parseTokenMeasurement({ totalTokens: 1, logRevision: 1, baseline: { kind: 'estimated' } })?.kind).toBe('estimated');
    expect(parseTokenMeasurement({ totalTokens: 1, logRevision: 1, baseline: { kind: 'weird' } })?.kind).toBe('none');
    expect(parseTokenMeasurement({ totalTokens: 1, logRevision: 1 })?.kind).toBe('none');
    expect(parseTokenMeasurement({ totalTokens: 1, logRevision: 1, baseline: null })?.kind).toBe('none');
  });

  it('门① kind≠usage 不建 prompt/total（usage 对象在场亦然）', () => {
    const parsed = parseTokenMeasurement({
      totalTokens: 10, logRevision: 1,
      baseline: { kind: 'estimated', usage: { inputTokens: 5, outputTokens: 5 } },
      surfaceTokens: 10, surfaceDeltaTokens: 0,
    });
    expect(parsed?.usagePromptTokens).toBeUndefined();
    expect(parsed?.usageTotalTokens).toBeUndefined();
  });

  it('门② prompt 独立于 output：output 脏 → prompt 保留、总量丢弃', () => {
    const parsed = parseTokenMeasurement(usageRaw({
      inputTokens: 100, cacheReadTokens: 50, cacheWriteTokens: 25, outputTokens: Number.NaN,
    }));
    expect(parsed?.usagePromptTokens).toBe(175);
    expect(parsed?.usageTotalTokens).toBeUndefined();
    expect(parsed?.surface).toBeUndefined();
  });

  it('cache 缺失与 null 按 0（?? 0）；字符串 cache → prompt 与总量同丢（不得写成 finite?? 0）', () => {
    const missing = parseTokenMeasurement(usageRaw({ inputTokens: 80, outputTokens: 20 }));
    expect(missing?.usagePromptTokens).toBe(80);
    expect(missing?.usageTotalTokens).toBe(100);
    const nulled = parseTokenMeasurement(usageRaw({
      inputTokens: 80, cacheReadTokens: null, cacheWriteTokens: null, outputTokens: 20,
    }));
    expect(nulled?.usagePromptTokens).toBe(80);
    expect(nulled?.usageTotalTokens).toBe(100);
    const stringCache = parseTokenMeasurement(usageRaw({
      inputTokens: 80, cacheReadTokens: '5', cacheWriteTokens: 0, outputTokens: 20,
    }));
    expect(stringCache?.usagePromptTokens).toBeUndefined();
    expect(stringCache?.usageTotalTokens).toBeUndefined();
  });

  it('prompt 三桶任一非有限 → prompt 与总量同丢；usage 缺失/非对象 → 同丢但样本保留', () => {
    const badInput = parseTokenMeasurement(usageRaw({
      inputTokens: Number.POSITIVE_INFINITY, cacheReadTokens: 50, cacheWriteTokens: 25, outputTokens: 25,
    }));
    expect(badInput?.usagePromptTokens).toBeUndefined();
    expect(badInput?.usageTotalTokens).toBeUndefined();
    for (const usage of [undefined, null, 'x', 42]) {
      const parsed = parseTokenMeasurement(usageRaw({} as never, {
        baseline: { kind: 'usage', usage },
      }));
      expect(parsed).not.toBeNull();
      expect(parsed?.usagePromptTokens).toBeUndefined();
      expect(parsed?.usageTotalTokens).toBeUndefined();
    }
  });

  it('门③ surface 配对：四桶全有限且 surface 两字段有限才建组；负有限值原样保留', () => {
    const ok = parseTokenMeasurement(usageRaw({ inputTokens: 10, outputTokens: 5 }));
    expect(ok?.surface).toEqual({ surfaceTokens: 180, surfaceDeltaTokens: 30 });
    expect(ok?.usageTotalTokens).toBe(15);
    const badSurface = parseTokenMeasurement(usageRaw(
      { inputTokens: 10, outputTokens: 5 }, { surfaceTokens: Number.NaN },
    ));
    expect(badSurface?.surface).toBeUndefined();
    expect(badSurface?.usageTotalTokens).toBe(15);
    const negative = parseTokenMeasurement(usageRaw(
      { inputTokens: 10, outputTokens: 5 }, { surfaceTokens: -5, surfaceDeltaTokens: 0 },
    ));
    expect(negative?.surface).toEqual({ surfaceTokens: -5, surfaceDeltaTokens: 0 });
  });
});

describe('parseTokenMeasurement: 求和溢出 parity', () => {
  it('prompt/总量可为 Infinity（与旧散装同式左结合，不加 clamp），surface 组仍建', () => {
    const parsed = parseTokenMeasurement(usageRaw({
      inputTokens: 1e308, cacheReadTokens: 1e308, cacheWriteTokens: 0, outputTokens: 0,
    }));
    expect(parsed?.usagePromptTokens).toBe(Number.POSITIVE_INFINITY);
    expect(parsed?.usageTotalTokens).toBe(Number.POSITIVE_INFINITY);
    expect(parsed?.surface).toEqual({ surfaceTokens: 180, surfaceDeltaTokens: 30 });
  });
});

describe('parseContextPressure / parseContextWindow', () => {
  it('pressure 两字段 finite 门：任一缺失/非有限/异型 → undefined；负值原样保留（符号策略留 adapter）', () => {
    expect(parseContextPressure({ pressureTokens: 50, contextWindow: 100 }))
      .toEqual({ pressureTokens: 50, contextWindow: 100 });
    expect(parseContextPressure({ pressureTokens: -1, contextWindow: 100 }))
      .toEqual({ pressureTokens: -1, contextWindow: 100 });
    for (const bad of [
      { pressureTokens: Number.NaN, contextWindow: 100 },
      { pressureTokens: 50 },
      { contextWindow: 100 },
      { pressureTokens: '50', contextWindow: 100 },
      null, undefined, 42,
    ]) {
      expect(parseContextPressure(bad)).toBeUndefined();
    }
  });

  it('window 单字段门：pressureTokens 缺失/脏不影响 contextWindow 可用；负窗原样保留', () => {
    expect(parseContextWindow({ contextWindow: 200_000 })).toBe(200_000);
    expect(parseContextWindow({ pressureTokens: Number.NaN, contextWindow: 200_000 })).toBe(200_000);
    expect(parseContextWindow({ contextWindow: -1 })).toBe(-1);
    for (const bad of [{ contextWindow: Number.NaN }, { contextWindow: '200' }, {}, null, undefined, 42]) {
      expect(parseContextWindow(bad)).toBeUndefined();
    }
    const fn = Object.assign(() => 1, { contextWindow: 5 });
    expect(parseContextWindow(fn)).toBeUndefined();
  });
});

describe('parseEstimateTokens', () => {
  it('有限数原样（含负数，拦截仍归 adapter:247）；非有限/异型 → undefined 哨兵', () => {
    expect(parseEstimateTokens(123)).toBe(123);
    expect(parseEstimateTokens(0)).toBe(0);
    expect(parseEstimateTokens(-5)).toBe(-5);
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, undefined, null, '12', {}]) {
      expect(parseEstimateTokens(bad)).toBeUndefined();
    }
  });
});
