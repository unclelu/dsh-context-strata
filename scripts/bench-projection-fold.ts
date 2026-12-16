/**
 * 投影折叠 bench（clone 分块结构根治计划 Task 2；原金样本捕获模式随 projection-golden 测试一并退役）。
 * - `--bench [--mode=isolated]`：20000 事件折叠计时（绝对口径=reduceEvents 全量；
 *   isolated 口径=单事件 applyCoreEvent 链，与宿主逐事件 assignment 同构）。
 * 运行：npx tsx scripts/bench-projection-fold.ts --bench [--mode=isolated]
 */
import {
  applyCoreEvent,
  emptyProjectionState,
  reduceEvents,
} from '../src/core/projection.js';
import type { CoreEvent } from '../src/core/types.js';
import {
  makeAssistant,
  makeCompactionEnd,
  makeCompactionStart,
  makeReplaceCheckpoint,
  makeSystem,
  makeToolCall,
  makeToolResult,
  makeTurnEnd,
  makeTurnStart,
  makeUser,
} from '../tests/fixtures/fake-events.js';

/** compaction/summary 事件（工厂无此项，bench 本地构造；结算门的前置暂存）。 */
function makeCompactionSummary(seq: number, compactionId: string, shadowedSeqs: number[]): CoreEvent {
  return { seq, type: 'compaction/summary', compactionId, shadowedSeqs: [...shadowedSeqs], text: '' };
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

// 仅作脚本直跑时执行。
// @ts-ignore -- no Node types in project lib; process exists at runtime only
const args = process.argv.slice(2);
if (args.includes('--bench')) {
  runBench(args.includes('--mode=isolated') ? 'isolated' : 'absolute');
}
