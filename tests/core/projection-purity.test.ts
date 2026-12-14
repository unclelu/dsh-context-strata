import { describe, expect, it } from 'vitest';

import {
  applyCoreEvent,
  ProjectionAnchorError,
  reduceEvents,
  type ProjectionState,
} from '../../src/core/projection.js';
import type { CoreEvent } from '../../src/core/types.js';
import {
  makeAssistant,
  makeCheckpoint,
  makeCompactionEnd,
  makeCompactionStart,
  makeEndSeed,
  makeReplaceCheckpoint,
  makeSystem,
  makeToolCall,
  makeUser,
} from '../fixtures/fake-events.js';

/**
 * T-CL2 纯度矩阵（R-CL2 主锁）：深冻结入参中段状态 → applyCoreEvent，
 * 不得原地写入（不抛 TypeError），结果与未冻结对照语义等值；
 * 未关心事件同引用、关心事件新对象、未触字段同引用、坏锚抛锚且入参不变。
 */

/** 递归冻结 plain 对象与数组；seen 防重复引用/环；返回同一引用。 */
function deepFreeze<T>(value: T, seen: Set<object> = new Set()): T {
  if (value !== null && typeof value === 'object' && !seen.has(value as object)) {
    seen.add(value as object);
    for (const key of Object.keys(value as object)) {
      deepFreeze((value as Record<string, unknown>)[key], seen);
    }
    Object.freeze(value);
  }
  return value;
}

/** 取一份与对照状态不共享引用的深冻结副本（中段状态入参）。 */
function frozenCopy(state: ProjectionState): ProjectionState {
  // @ts-ignore -- structuredClone 运行时存在，项目 lib 无 DOM/Node 类型面
  return deepFreeze(structuredClone(state));
}

/** 冻结入参与未冻结对照各 apply 一次；断言不抛且语义等值，返回新状态。 */
function applyFrozen(state: ProjectionState, event: CoreEvent): ProjectionState {
  const frozen = frozenCopy(state);
  // @ts-ignore -- structuredClone 运行时存在，项目 lib 无 DOM/Node 类型面
  const control = applyCoreEvent(structuredClone(state), event);
  const result = applyCoreEvent(frozen, event);
  expect(result).toEqual(control);
  return result;
}

function summaryEvent(
  seq: number,
  compactionId: string,
  shadowedSeqs: number[],
  shadowedTokenCount?: number,
): CoreEvent {
  return {
    seq,
    type: 'compaction/summary',
    compactionId,
    text: '',
    shadowedSeqs: [...shadowedSeqs],
    ...(shadowedTokenCount !== undefined ? { shadowedTokenCount } : {}),
  };
}

function userRange(from: number, to: number): CoreEvent[] {
  const events: CoreEvent[] = [];
  for (let seq = from; seq <= to; seq++) events.push(makeUser(seq, `message ${seq}`));
  return events;
}

describe('T-CL2 纯度：深冻结全事件类矩阵', () => {
  it('append 三类（user / assistant / tool-call 计数）在冻结中段态上无原地写', () => {
    const withTwoChunks = reduceEvents([
      ...userRange(1, 260),
      makeAssistant(261, 'prior answer'),
      makeToolCall(262, 0, 'context_compress'),
    ]);
    // 前段已跨两个 chunk，append 只复制末 chunk，未触 chunk 须保持同引用。
    expect(withTwoChunks.surfaceChunks).toHaveLength(2);

    const userResult = applyFrozen(withTwoChunks, makeUser(263, 'next user'));
    const assistantResult = applyFrozen(withTwoChunks, makeAssistant(264, 'next answer'));
    const toolResult = applyFrozen(withTwoChunks, makeToolCall(265, 1, 'context_compress'));

    expect(userResult.surfaceChunks).toHaveLength(2);
    expect(assistantResult.surfaceChunks).toHaveLength(2);
    expect(assistantResult.modelStepsCompleted).toBe(withTwoChunks.modelStepsCompleted + 1);
    expect(toolResult.toolCalls.context_compress).toBe(
      (withTwoChunks.toolCalls.context_compress ?? 0) + 1,
    );
  });

  it('replace 路径 i：头刷新（system 头 replace 同 seq）在冻结态上无原地写', () => {
    const base = reduceEvents([makeSystem(1, 'head'), ...userRange(2, 4)]);
    const refresh: CoreEvent = {
      ...makeSystem(5, 'refreshed head'),
      surfaceOp: { op: 'replace', startSeq: 1, endSeq: 1 },
      shadowedSeqs: [1],
    };
    const result = applyFrozen(base, refresh);
    expect(result.headSystemSeq).toBe(5);
    expect(result.generation).toBe(base.generation);
    expect(result.shadowedSeqs).toContain(1);
  });

  it('replace 路径 ii：startsAtHead 一般式跨 chunk 吞并，在冻结态上无原地写', () => {
    const base = reduceEvents([makeSystem(0, 'head'), ...userRange(1, 300)]);
    expect(base.surfaceChunks).toHaveLength(2);
    const swallow = makeReplaceCheckpoint(301, 'strata:rewrite:head-swallow', [0, 280], 'swallow');
    const result = applyFrozen(base, swallow);
    expect(result.headSystemSeq).toBeNull();
    expect(result.shadowedSeqs).toContain(0);
    expect(result.shadowedSeqs).toContain(280);
    expect(result.generation).toBe(base.generation + 1);
  });

  it('replace 路径 iii：普通 span 跨 ≥3 chunk，在冻结态上无原地写', () => {
    const base = reduceEvents(userRange(1, 600));
    expect(base.surfaceChunks).toHaveLength(3);
    const span = makeReplaceCheckpoint(601, 'strata:rewrite:big-span', [100, 590], 'span summary');
    const result = applyFrozen(base, span);
    expect(result.generation).toBe(base.generation + 1);
    expect(result.shadowedSeqs).toContain(100);
    expect(result.shadowedSeqs).toContain(590);
  });

  it('compaction 事务四连（start / summary / replace checkpoint / end）逐事件冻结态无原地写', () => {
    const base = reduceEvents([...userRange(1, 2)]);
    const chain: CoreEvent[] = [
      makeCompactionStart(3, 'strata:rewrite:c1', 0),
      summaryEvent(4, 'strata:rewrite:c1', [1], 10),
      makeReplaceCheckpoint(5, 'strata:rewrite:c1', [1], 'tx summary'),
      makeCompactionEnd(6, 'strata:rewrite:c1', 0),
    ];
    let frozenPath = base;
    let controlPath = base;
    for (const event of chain) {
      // @ts-ignore -- structuredClone 运行时存在，项目 lib 无 DOM/Node 类型面
      frozenPath = deepFreeze(structuredClone(frozenPath));
      // @ts-ignore -- structuredClone 运行时存在，项目 lib 无 DOM/Node 类型面
      controlPath = applyCoreEvent(structuredClone(controlPath), event);
      const actual = applyCoreEvent(frozenPath, event);
      expect(actual).toEqual(controlPath);
      frozenPath = actual;
    }
    expect(frozenPath.compressCompleted).toBe(base.compressCompleted + 1);
    expect(frozenPath.compressTransactions).toHaveLength(base.compressTransactions.length + 1);
    expect(frozenPath.lock).toEqual({});
  });

  it('end-seed 清账在冻结态上无原地写', () => {
    const base = reduceEvents([
      makeUser(1, 'u1'),
      makeCompactionStart(2, 'native:c1', 0),
      summaryEvent(3, 'native:c1', [1], 5),
    ]);
    expect(base.pendingStarts).toHaveLength(1);
    expect(Object.keys(base.pendingSummaries)).toHaveLength(1);
    const result = applyFrozen(base, makeEndSeed(4));
    expect(result.pendingSummaries).toEqual({});
    expect(result.pendingStarts).toEqual([]);
    expect(result.lock).toEqual({});
  });

  it('checkpoint-source 写入在冻结态上无原地写', () => {
    const base = reduceEvents([makeUser(1, 'u1'), makeAssistant(2, 'a1')]);
    const result = applyFrozen(base, makeCheckpoint(3, 'strata:rewrite:src', [1, 2]));
    expect(result.checkpointSources['3']).toEqual([1, 2]);
  });

  it('退休修剪在冻结态上无原地写', () => {
    const base = reduceEvents([
      makeUser(1, 'u1'),
      makeUser(2, 'u2'),
      makeCompactionStart(3, 'strata:retire:t1', 0),
      summaryEvent(4, 'strata:retire:t1', [2], 3),
      makeReplaceCheckpoint(5, 'strata:retire:t1', [2], 'retired pointer'),
      makeCompactionEnd(6, 'strata:retire:t1', 0),
    ]);
    expect(base.retiredCheckpointSeqs).toEqual([5]);
    const result = applyFrozen(base, makeReplaceCheckpoint(7, 'strata:rewrite:trim', [5], 'rewrite'));
    expect(result.retiredCheckpointSeqs).toEqual([]);
  });
});

describe('T-CL2 纯度：引用身份与坏锚', () => {
  it('未关心事件返回同一引用；关心事件返回新对象且未触字段同引用', () => {
    const base = reduceEvents(userRange(1, 300));
    const frozen = frozenCopy(base);

    const unconcerned: CoreEvent = { seq: 900, type: 'assistant/delta', text: 'delta' };
    expect(applyCoreEvent(frozen, unconcerned)).toBe(frozen);

    const next = applyCoreEvent(frozen, makeUser(301, 'next'));
    expect(next).not.toBe(frozen);
    // 未触 chunk（首 chunk 已满并封口）与未写记录字段保持同引用。
    expect(next.surfaceChunks[0]).toBe(frozen.surfaceChunks[0]);
    expect(next.checkpointSources).toBe(frozen.checkpointSources);
    expect(next.retiredCheckpointSeqs).toBe(frozen.retiredCheckpointSeqs);
  });

  it('冻结态喂缺锚 replace 抛 ProjectionAnchorError（非 TypeError）且入参不变', () => {
    const base = reduceEvents(userRange(1, 3));
    const frozen = frozenCopy(base);
    const before = JSON.stringify(frozen);
    let caught: unknown;
    try {
      applyCoreEvent(frozen, makeReplaceCheckpoint(9, 'strata:rewrite:bad', [999], 'bad'));
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ProjectionAnchorError);
    expect(caught).not.toBeInstanceOf(TypeError);
    expect(JSON.stringify(frozen)).toBe(before);
  });

});
