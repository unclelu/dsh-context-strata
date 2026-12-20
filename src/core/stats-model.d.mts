export type FactForStats = {
  grossTokens: number | null;
  summaryTokens: number | null;
  completedAt: number;
  meterVersion: number;
};

export type StatsTotals = {
  compressCount: number;
  computableCount: number;
  incompleteCount: number;
  grossSum: number | null;
  summarySum: number | null;
  netSum: number | null;
  lastCompletedAt: number | null;
};

export type StatsContribution = StatsTotals & { meterVersions: number[] };

export function contributionOfFacts(facts: readonly FactForStats[]): StatsContribution;
export function addTotals(a: StatsTotals, b: StatsTotals): StatsTotals;
export function subtractTotals(a: StatsTotals, b: StatsTotals): StatsTotals;
