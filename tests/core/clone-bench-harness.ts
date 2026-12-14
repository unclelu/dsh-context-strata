/**
 * clone 分块计划 T-CL4 性能测量夹具（常设；`clone-bench.test.ts` 消费，基线测量同源复用）。
 *
 * 口径：
 * - 纯 fold：交替 user/assistant 节点序，整序列 `reduceEvents`；
 * - 真实链路：经 HostAdapter 注册捕获的 definition.init/apply（含 translateSessionEvent、
 *   side-map 捕获），喂 20000 条混合宿主事件（17000 消息节点 + 1000 tool-result +
 *   1000 tool-call + 250 组 compaction 四连）；stub ctx 无 tokenMeter，走文本估算分支；
 * - live 增量：20000 条 append 纯折叠末态之上，续接 1000 条交替节点的单步 `applyCoreEvent`
 *   总耗时均值（µs/event），best-of-runs。
 */
import { HostAdapter } from '../../src/host/adapter.js';
import {
  applyCoreEvent,
  reduceEvents,
  type ProjectionState,
} from '../../src/core/projection.js';
import type { CoreEvent } from '../../src/core/types.js';
import { makeAssistant, makeUser } from '../fixtures/fake-events.js';

const nowMs = (): number => (globalThis as any).performance.now() as number;
const log = (...args: unknown[]): void => {
  (globalThis as any).console.log(...args);
};

/** 预热次数（不计入采样；与 scripts/bench-projection-fold.ts 的 warmup 3 对齐）。 */
export const WARMUP_RUNS = 3;
/** 采样次数（取最小值）。 */
export const SAMPLE_RUNS = 3;

/** min-of-`runs` 计时（ms）。fn 内的构建不计时。 */
export function measureMinMs(fn: () => void, runs: number = SAMPLE_RUNS): number {
  if (!Number.isInteger(runs) || runs < 1) throw new Error(`measureMinMs: invalid runs ${runs}`);
  let best = Number.POSITIVE_INFINITY;
  for (let i = 0; i < runs; i++) {
    const t0 = nowMs();
    fn();
    const dt = nowMs() - t0;
    if (dt < best) best = dt;
  }
  return best;
}

/** 交替 user/assistant 的纯节点事件序（seq 从 1 单调递增，text 长度稳定）。 */
export function buildPureFoldEvents(count: number): CoreEvent[] {
  const events: CoreEvent[] = [];
  for (let i = 0; i < count; i++) {
    const seq = i + 1;
    events.push(
      i % 2 === 0
        ? makeUser(seq, `user message ${i}`)
        : makeAssistant(seq, `assistant message ${i}`),
    );
  }
  return events;
}

/** 纯 fold 口径：整序列 reduceEvents 的 min-of-runs 毫秒数。 */
export function measurePureFoldMs(count: number, runs: number = SAMPLE_RUNS, warmups: number = WARMUP_RUNS): number {
  const events = buildPureFoldEvents(count);
  const fold = (): void => {
    reduceEvents(events);
  };
  for (let i = 0; i < warmups; i++) fold();
  return measureMinMs(fold, runs);
}

/** live 增量抽测的续接事件（seq 从 startSeq 起，交替 user/assistant，长度稳定）。 */
export function buildLiveEvents(startSeq: number, count: number): CoreEvent[] {
  const events: CoreEvent[] = [];
  for (let i = 0; i < count; i++) {
    const seq = startSeq + i;
    events.push(
      i % 2 === 0
        ? makeUser(seq, `live user ${i}`)
        : makeAssistant(seq, `live assistant ${i}`),
    );
  }
  return events;
}

export type HostBenchEvent = Record<string, unknown> & { seq: number; type: string };

/** 真实链路口径的 20000 条混合宿主事件序（形状对齐 translateSessionEvent 各分支）。 */
export function buildMixedRealLinkEvents(): HostBenchEvent[] {
  const events: HostBenchEvent[] = [];
  let seq = 1;
  // 17000 条消息节点主体：user/assistant 交替。
  for (let i = 0; i < 17000; i++) {
    events.push({
      seq: seq++,
      type: i % 2 === 0 ? 'user/message' : 'assistant/message',
      data: {
        message: {
          content: [{ type: 'text', text: i % 2 === 0 ? `user message ${i}` : `assistant message ${i}` }],
        },
      },
    });
  }
  // 1000 条 tool-result（节点类）。
  for (let i = 0; i < 1000; i++) {
    events.push({
      seq: seq++,
      type: 'tool/result',
      data: {
        message: { content: [{ type: 'text', text: `tool result ${i}` }] },
      },
    });
  }
  // 1000 条 tool-call（计数类：toolName=context_compress，不产节点）。
  for (let i = 0; i < 1000; i++) {
    events.push({
      seq: seq++,
      type: 'tool/call',
      data: { name: 'context_compress', turn: i + 1 },
    });
  }
  // 250 组 compaction 四连（start/summary/checkpoint replace/end，每组 4 条共 1000 条）。
  for (let g = 0; g < 250; g++) {
    const compactionId = `strata:compress:mixed-${g}`;
    // 目标为开头 500 条消息节点中互不重叠的相邻一对（seq 1..500，全在 surface 上）。
    const startSeq = 1 + 2 * g;
    const endSeq = 2 + 2 * g;
    events.push({
      seq: seq++,
      type: 'compaction/start',
      data: { compactionId, turn: null },
    });
    events.push({
      seq: seq++,
      type: 'compaction/summary',
      data: { compactionId, shadowedSeqs: [startSeq, endSeq], shadowedTokenCount: 10 },
    });
    events.push({
      seq: seq++,
      type: 'user/message',
      data: {
        compactionId,
        shadowedSeqs: [startSeq, endSeq],
        message: {
          content: [{ type: 'text', text: `checkpoint summary ${g}` }],
          source: { kind: 'compact-checkpoint', compactionId },
        },
      },
      surfaceOp: { op: 'replace', startSeq, endSeq },
      sourceEventSeqs: [startSeq, endSeq],
    });
    events.push({
      seq: seq++,
      type: 'compaction/end',
      data: { compactionId },
    });
  }
  return events;
}

/** 捕获真实 HostAdapter 注册的 definition（init/apply），供 bench 逐事件喂宿主事件。 */
export interface CapturedProjectionDefinition {
  key: unknown;
  stateVersion: unknown;
  init: () => ProjectionState;
  apply: (state: ProjectionState, event: unknown) => ProjectionState;
}

export async function captureProjectionDefinition(): Promise<{
  definition: CapturedProjectionDefinition;
  dispose: () => Promise<void>;
}> {
  let captured: CapturedProjectionDefinition | undefined;
  const ctx = {
    sessionProjections: {
      register: async (definition: CapturedProjectionDefinition) => {
        captured = definition;
        return { dispose: async (): Promise<void> => {} };
      },
    },
  };
  const adapter = new HostAdapter(ctx as any);
  await adapter.registerProjectionUnit();
  if (captured === undefined) throw new Error('captureProjectionDefinition: register did not capture definition');
  const definition = captured;
  return {
    definition,
    dispose: async (): Promise<void> => {
      await adapter.dispose();
    },
  };
}

/** 真实链路口径：definition.init→apply 逐条喂 20000 混合宿主事件，min-of-runs 毫秒数。 */
export async function measureMixedRealLinkMs(
  runs: number = SAMPLE_RUNS,
  warmups: number = WARMUP_RUNS,
): Promise<number> {
  const { definition, dispose } = await captureProjectionDefinition();
  const events = buildMixedRealLinkEvents();
  const run = (): void => {
    let state = definition.init();
    for (const event of events) state = definition.apply(state, event);
    // 防止极端优化：把末态挂到 init 返回对象的可观测属性上不可行（纯函数）；此处仅保留引用。
    if (state === undefined) throw new Error('mixed-real-link: apply returned undefined');
  };
  try {
    for (let i = 0; i < warmups; i++) run();
    return measureMinMs(run, runs);
  } finally {
    await dispose();
  }
}

/** 真实链路末态计数口径（验收自检：确认 20000 条 workload 真被消费）。 */
export async function mixedRealLinkCounts(): Promise<{
  modelStepsCompleted: number;
  compressCompleted: number;
  nativeCompressCompleted: number;
  toolCalls: Record<string, number>;
  surfaceChunks: number;
  historyChunks: number;
}> {
  const { definition, dispose } = await captureProjectionDefinition();
  try {
    let state = definition.init();
    for (const event of buildMixedRealLinkEvents()) state = definition.apply(state, event);
    return {
      modelStepsCompleted: state.modelStepsCompleted,
      compressCompleted: state.compressCompleted,
      nativeCompressCompleted: state.nativeCompressCompleted,
      toolCalls: { ...state.toolCalls },
      surfaceChunks: (state as any).surfaceChunks === undefined ? -1 : (state as any).surfaceChunks.length,
      historyChunks: (state as any).historyChunks === undefined ? -1 : (state as any).historyChunks.length,
    };
  } finally {
    await dispose();
  }
}

/**
 * live 增量口径：20000 append 纯折叠末态上续接 1000 条，逐条 `applyCoreEvent` 单步；
 * 返回 best-of-runs 的每事件均值 µs/event（总耗时 ms×1000/1000）。
 */
export function measureLiveIncrementalUsPerEvent(
  runs: number = SAMPLE_RUNS,
  warmups: number = WARMUP_RUNS,
): number {
  const baseState = reduceEvents(buildPureFoldEvents(20000));
  const liveEvents = buildLiveEvents(20001, 1000);
  const run = (): number => {
    let state = baseState;
    const t0 = nowMs();
    for (const event of liveEvents) state = applyCoreEvent(state, event);
    const elapsedMs = nowMs() - t0;
    if (state.modelStepsCompleted !== baseState.modelStepsCompleted + 500) {
      throw new Error('live-incremental: unexpected modelStepsCompleted delta');
    }
    return (elapsedMs * 1000) / liveEvents.length;
  };
  for (let i = 0; i < warmups; i++) run();
  let best = Number.POSITIVE_INFINITY;
  for (let i = 0; i < runs; i++) {
    const us = run();
    if (us < best) best = us;
  }
  return best;
}

export { log as benchLog };
