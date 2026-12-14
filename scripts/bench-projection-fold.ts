/**
 * 投影折叠 bench + 金样本捕获（clone 分块结构根治计划 Task 1/2）。
 * - `--capture-golden`：对固定事件集折叠，写 tests/fixtures/projection-golden.json（冻结现行输出）。
 * - `--bench [--mode=isolated]`：20000 事件折叠计时（绝对口径=reduceEvents 全量；
 *   isolated 口径=单事件 applyCoreEvent 链，与宿主逐事件 assignment 同构）。
 * 运行：npx tsx scripts/bench-projection-fold.ts --capture-golden | --bench [--mode=isolated]
 */
// @ts-ignore -- no Node types in project lib; node:crypto exists at runtime only
import { createHash } from 'node:crypto';
// @ts-ignore -- no Node types in project lib; node:fs exists at runtime only
import { writeFileSync } from 'node:fs';
// @ts-ignore -- no Node types in project lib; node:path exists at runtime only
import { dirname, join } from 'node:path';
// @ts-ignore -- no Node types in project lib; node:url exists at runtime only
import { fileURLToPath } from 'node:url';
import {
  applyCoreEvent,
  emptyProjectionState,
  iterChunks,
  reduceEvents,
  segmentNodes,
  type ProjectionNode,
  type ProjectionState,
} from '../src/core/projection.js';
import type { CoreEvent } from '../src/core/types.js';
import {
  makeAssistant,
  makeCompactionEnd,
  makeCompactionStart,
  makeDeveloper,
  makeEndSeed,
  makeReplaceCheckpoint,
  makeStanding,
  makeSystem,
  makeToolCall,
  makeToolResult,
  makeTurnEnd,
  makeTurnStart,
  makeUnknown,
  makeUser,
} from '../tests/fixtures/fake-events.js';

/** compaction/summary 事件（工厂无此项，bench 本地构造；结算门的前置暂存）。 */
function makeCompactionSummary(seq: number, compactionId: string, shadowedSeqs: number[]): CoreEvent {
  return { seq, type: 'compaction/summary', compactionId, shadowedSeqs: [...shadowedSeqs], text: '' };
}

/** 固定事件集（金样本）：覆盖系统头豁免/三计数/replace span/台账双 origin/standing/未知/end-seed 清账。 */
export function buildGoldenEvents(): CoreEvent[] {
  return [
    makeSystem(1, 'system head'),
    makeUser(2, 'hello'),
    makeAssistant(3, 'reply'),
    makeToolResult(4, 'tool out'),
    makeTurnStart(5, 1),
    makeTurnEnd(6, 1),
    makeToolCall(7, 1, 'context_compress'),
    makeCompactionStart(8, 'strata:compress:abc', 1),
    makeCompactionSummary(9, 'strata:compress:abc', [2, 3]),
    makeReplaceCheckpoint(10, 'strata:compress:abc', [2, 3], 'checkpoint text'),
    makeCompactionEnd(11, 'strata:compress:abc', 1),
    makeStanding(12, 'standing text', 'env:key'),
    makeCompactionStart(13, 'native-1', null),
    makeCompactionSummary(14, 'native-1', [4]),
    makeReplaceCheckpoint(15, 'native-1', [4], 'native cp', [4, 13]),
    makeCompactionEnd(16, 'native-1', null),
    makeUnknown(17, 'mystery'),
    makeDeveloper(18, 'dev note'),
    makeCompactionStart(19, 'strata:compress:zzz', null),
    makeEndSeed(20),
  ];
}

function flattenNode(n: ProjectionNode): Record<string, unknown> {
  return {
    seq: n.seq,
    kind: n.kind,
    tokens: n.tokens,
    ...(n.standingKey !== undefined ? { standingKey: n.standingKey } : {}),
    ...(n.sourceKind !== undefined ? { sourceKind: n.sourceKind } : {}),
  };
}

/** 金样本摘要口径（计划 Task 1：展平双视图 + 关键标量 + 台账 + 工具计数 + 分段）。 */
export function digestState(state: ProjectionState): Record<string, unknown> {
  return {
    generation: state.generation,
    openTurn: state.openTurn,
    lock: state.lock,
    surface: [...iterChunks(state.surfaceChunks)].map(flattenNode),
    history: [...iterChunks(state.historyChunks)].map(flattenNode),
    shadowedSeqs: state.shadowedSeqs,
    checkpointSources: state.checkpointSources,
    headSystemSeq: state.headSystemSeq,
    counters: {
      modelStepsCompleted: state.modelStepsCompleted,
      compressCompleted: state.compressCompleted,
      nativeCompressCompleted: state.nativeCompressCompleted,
    },
    compressTransactions: state.compressTransactions,
    toolCalls: state.toolCalls,
    retiredCheckpointSeqs: state.retiredCheckpointSeqs,
    segments: segmentNodes(iterChunks(state.surfaceChunks)).map((b) => ({
      kind: b.kind,
      seqs: b.nodes.map((n) => n.seq),
    })),
  };
}

export function digestHash(digest: Record<string, unknown>): string {
  return createHash('sha256').update(JSON.stringify(digest)).digest('hex');
}

/** 20000 事件工作负载（追加型为主 + 周期性检查点/结算，压测 clone 成本面）。 */
export function buildBenchEvents(count: number): CoreEvent[] {
  const events: CoreEvent[] = [makeSystem(1, 'system head')];
  let seq = 2;
  let cycle = 0;
  while (events.length < count) {
    const turn = Math.floor(cycle / 2) + 1;
    events.push(makeTurnStart(seq++, turn));
    events.push(makeUser(seq++, `user ${cycle}`));
    events.push(makeAssistant(seq++, `assistant ${cycle}`));
    events.push(makeToolCall(seq++, turn, 'context_compress'));
    events.push(makeToolResult(seq++, `result ${cycle}`));
    events.push(makeTurnEnd(seq++, turn));
    if (cycle % 250 === 0 && events.length < count) {
      const id = `strata:compress:bench-${cycle}`;
      const targetSeq = events[events.length - 2].seq; // 上一循环的 tool-result 节点（在 surface 上）
      events.push(makeCompactionStart(seq++, id, null));
      events.push(makeCompactionSummary(seq++, id, [targetSeq]));
      events.push(makeReplaceCheckpoint(seq++, id, [targetSeq], 'cp'));
      events.push(makeCompactionEnd(seq++, id, null));
    }
    cycle++;
  }
  return events.slice(0, count);
}

function median(sorted: number[]): number {
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function runBench(mode: 'absolute' | 'isolated'): void {
  const events = buildBenchEvents(20000);
  const runOnce = (): number => {
    // @ts-ignore -- no Node types in project lib; performance exists at runtime only
    const t0 = performance.now();
    if (mode === 'absolute') {
      reduceEvents(events);
    } else {
      let state = emptyProjectionState();
      for (const e of events) state = applyCoreEvent(state, e);
    }
    // @ts-ignore -- no Node types in project lib; performance exists at runtime only
    return performance.now() - t0;
  };
  for (let i = 0; i < 3; i++) runOnce(); // warmup
  const samples: number[] = [];
  for (let i = 0; i < 9; i++) samples.push(runOnce());
  samples.sort((a, b) => a - b);
  // @ts-ignore -- no Node types in project lib; console exists at runtime only
  console.log(
    JSON.stringify({
      events: events.length,
      mode,
      minMs: Number(samples[0].toFixed(1)),
      medianMs: Number(median(samples).toFixed(1)),
      samplesMs: samples.map((v) => Number(v.toFixed(1))),
    }),
  );
}

function captureGolden(): void {
  const digest = digestState(reduceEvents(buildGoldenEvents()));
  // @ts-ignore -- no Node types in project lib; import.meta.url exists at runtime only
  const here = dirname(fileURLToPath(import.meta.url));
  const out = join(here, '..', 'tests', 'fixtures', 'projection-golden.json');
  writeFileSync(out, JSON.stringify({ digest, sha256: digestHash(digest) }, null, 2) + '\n', 'utf8');
  // @ts-ignore -- no Node types in project lib; console exists at runtime only
  console.log(`golden captured: ${out} sha256=${digestHash(digest)}`);
}

// 仅作脚本直跑时执行（测试 import 本模块取 buildGoldenEvents/digestState 时不触发）。
// @ts-ignore -- no Node types in project lib; process exists at runtime only
const args = process.argv.slice(2);
if (args.includes('--capture-golden')) {
  captureGolden();
} else if (args.includes('--bench')) {
  runBench(args.includes('--mode=isolated') ? 'isolated' : 'absolute');
}
