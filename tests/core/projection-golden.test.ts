// @ts-ignore -- no Node types in project lib; node:fs exists at runtime only
import { readFileSync } from 'node:fs';
// @ts-ignore -- no Node types in project lib; node:path exists at runtime only
import { dirname, join } from 'node:path';
// @ts-ignore -- no Node types in project lib; node:url exists at runtime only
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { CHUNK_MAX, reduceEvents } from '../../src/core/projection.js';
import { buildGoldenEvents, digestHash, digestState } from '../../scripts/bench-projection-fold.js';

/**
 * 金样本冻结（clone 分块结构根治计划 Task 1，设计 D6）：现行实现输出先冻结，
 * 结构切换（Task 4-8）后 digest 必须逐字节不变。fixture 由
 * `npx tsx scripts/bench-projection-fold.ts --capture-golden` 于切换前捕获；
 * golden 漂移 = 语义漂移信号，须人工裁决后才可重捕（禁止自动刷新）。
 */
// @ts-ignore -- no Node types in project lib; import.meta.url exists at runtime only
const fixturePath = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'projection-golden.json');
const golden = JSON.parse(readFileSync(fixturePath, 'utf8')) as {
  digest: Record<string, unknown>;
  sha256: string;
};

describe('projection golden fixture（结构切换前后逐字节一致）', () => {
  it('digest 与冻结样本深等', () => {
    expect(digestState(reduceEvents(buildGoldenEvents()))).toEqual(golden.digest);
  });

  it('sha256 与冻结样本一致', () => {
    expect(digestHash(digestState(reduceEvents(buildGoldenEvents())))).toBe(golden.sha256);
  });

  it('chunk 不变式：两表无空 chunk 且每 chunk 不超过 CHUNK_MAX', () => {
    expectChunkInvariants(reduceEvents(buildGoldenEvents()));
  });
});

/** chunk 不变式（计划 Task 8）：两视图分组表无空 chunk、每 chunk 长度 ≤ CHUNK_MAX。 */
function expectChunkInvariants(state: ReturnType<typeof reduceEvents>): void {
  for (const table of [state.surfaceChunks, state.historyChunks]) {
    for (const chunk of table) {
      expect(chunk.length).toBeGreaterThan(0);
      expect(chunk.length).toBeLessThanOrEqual(CHUNK_MAX);
    }
  }
}
