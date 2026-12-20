/** TypeScript 入口；唯一实现是与真实 Worker 共用的 `stats-model.mjs`。 */
export { contributionOfFacts, addTotals, subtractTotals } from './stats-model.mjs';
export type { FactForStats, StatsContribution, StatsTotals } from './stats-model.mjs';
