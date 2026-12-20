import { describe, expect, it } from 'vitest';
import {
  addTotals,
  contributionOfFacts,
  subtractTotals,
  type FactForStats,
} from '../../src/core/stats-model.js';

function fact(gross: number | null, summary: number | null, completedAt = 100, meterVersion = 1): FactForStats {
  return {
    grossTokens: gross, summaryTokens: summary, completedAt, meterVersion,
  };
}

describe('stats model', () => {
  it('keeps sums null rather than zero when nothing is computable', () => {
    expect(contributionOfFacts([])).toEqual({
      compressCount: 0, computableCount: 0, incompleteCount: 0,
      grossSum: null, summarySum: null, netSum: null, lastCompletedAt: null, meterVersions: [],
    });
    expect(contributionOfFacts([fact(null, null), fact(10, null), fact(null, 5)])).toMatchObject({
      compressCount: 3, computableCount: 0, incompleteCount: 3,
      grossSum: null, summarySum: null, netSum: null, lastCompletedAt: 100,
    });
  });

  it('sums only computable facts, keeps negative net, and exposes historical versions', () => {
    const c = contributionOfFacts([fact(100, 30, 100, 2), fact(5, 12, 200, 1), fact(null, null, 300, 2)]);
    expect(c).toEqual({
      compressCount: 3, computableCount: 2, incompleteCount: 1,
      grossSum: 105, summarySum: 42, netSum: 63, lastCompletedAt: 300, meterVersions: [1, 2],
    });
    expect(contributionOfFacts([fact(10, 40)]).netSum).toBe(-30);
  });

  it('computes safe rollup deltas and rejects overflow or invalid counts', () => {
    const a = contributionOfFacts([fact(100, 30, 100), fact(5, 2, 200)]);
    const b = contributionOfFacts([fact(100, 30, 100)]);
    expect(subtractTotals(a, b)).toMatchObject({ compressCount: 1, computableCount: 1, grossSum: 5, netSum: 3, lastCompletedAt: null });
    expect(addTotals(b, subtractTotals(a, b))).toEqual({
      compressCount: 2, computableCount: 2, incompleteCount: 0,
      grossSum: 105, summarySum: 32, netSum: 73, lastCompletedAt: 100,
    });
    expect(() => addTotals({ ...a, grossSum: Number.MAX_SAFE_INTEGER }, b)).toThrow();
    expect(() => contributionOfFacts([fact(Number.MAX_SAFE_INTEGER, 0, 1), fact(1, 0, 2)])).toThrow();
    expect(() => contributionOfFacts([fact(-1, 0)])).toThrow();
    expect(() => contributionOfFacts([fact(1.5, 0)])).toThrow();
  });
});
