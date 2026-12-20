import { describe, expect, it } from 'vitest';

import {
  CHUNK_MAX,
  ProjectionAnchorError,
  applyCoreEvent,
  buildSeqTextMap,
  classifyStrataKind,
  estimateNodeTokens,
  iterChunks,
  reduceEvents,
  segmentNodes,
} from '../../src/core/projection.js';
import {
  deserializeProjectionState,
  PROJECTION_STATE_VERSION,
  PROJECTION_UNIT_KEY,
  projectionUnitDefinition,
  serializeProjectionState,
} from '../../src/host/projection-unit.js';
import { buildSnapshot } from '../../src/core/snapshot.js';
import { mintStepTokens } from '../../src/core/types.js';
import {
  makeAssistant,
  makeCheckpoint,
  makeCompactionEnd,
  makeCompactionStart,
  makeDeveloper,
  makeEndSeed,
  makePtcDispatch,
  makeReplaceCheckpoint,
  makeSystem,
  makeToolCall,
  makeToolResult,
  makeTurnEnd,
  makeStanding,
  makeTurnStart,
  makeUnknown,
  makeUser,
} from '../fixtures/fake-events.js';

describe('node0 exemption', () => {
  it('excludes the system head node from both views', () => {
    const state = reduceEvents([
      makeSystem(0, 'sys!!!'),
      makeUser(1, 'u1'),
      makeAssistant(2, 'a1'),
    ]);

    expect([...iterChunks(state.surfaceChunks)].map((n) => n.seq)).toEqual([1, 2]);
    expect([...iterChunks(state.historyChunks)].map((n) => n.seq)).toEqual([1, 2]);
  });

  it('system head refresh (replace span=headSeq) stays exempt and re-keys the head ledger', () => {
    const refresh = (seq: number, headSeq: number, text: string) => ({
      ...makeSystem(seq, text),
      surfaceOp: { op: 'replace' as const, startSeq: headSeq, endSeq: headSeq },
    });
    const state = reduceEvents([
      makeSystem(7, 'sys-v1!!!'),
      makeUser(8, 'u1'),
      makeAssistant(9, 'a1'),
      refresh(128, 7, 'sys-v2!!!'),
      makeUser(130, 'u2'),
      refresh(131, 128, 'sys-v3!!!'),
    ]);

    expect([...iterChunks(state.surfaceChunks)].map((n) => n.seq)).toEqual([8, 9, 130]);
    expect([...iterChunks(state.historyChunks)].map((n) => n.seq)).toEqual([8, 9, 130]);
    expect(state.headSystemSeq).toBe(131);
    expect(state.generation).toBe(0);
    expect(state.shadowedSeqs).toEqual([]);
  });

  it('checkpoint swallowing the exempt head splices from surface head and clears the ledger', () => {
    const state = reduceEvents([
      makeSystem(0, 'sys!!!'),
      makeUser(1, 'u1'),
      makeAssistant(2, 'a1'),
      makeReplaceCheckpoint(3, 'c1', [0, 1], 'sum!'),
    ]);

    expect([...iterChunks(state.surfaceChunks)].map((n) => n.seq)).toEqual([3, 2]);
    expect([...iterChunks(state.historyChunks)].map((n) => n.seq)).toEqual([1, 2, 3]);
    expect(state.headSystemSeq).toBeNull();
    expect(state.shadowedSeqs).toEqual(expect.arrayContaining([0, 1]));
    expect(state.generation).toBe(1);
  });

  it('checkpoint replacing exactly the exempt head inserts at surface head', () => {
    const state = reduceEvents([
      makeSystem(0, 'sys!!!'),
      makeUser(1, 'u1'),
      makeAssistant(2, 'a1'),
      makeReplaceCheckpoint(3, 'c1', [0], 'sum!'),
    ]);

    expect([...iterChunks(state.surfaceChunks)].map((n) => n.seq)).toEqual([3, 1, 2]);
    expect(state.headSystemSeq).toBeNull();
    expect(state.shadowedSeqs).toEqual([0]);
  });

  it('only the first system node is exempt; later system nodes enter as unknown', () => {
    const state = reduceEvents([
      makeUser(1, 'u1'),
      makeSystem(2, 'late sys'),
      makeAssistant(3, 'a1'),
    ]);

    const surface = [...iterChunks(state.surfaceChunks)];
    const history = [...iterChunks(state.historyChunks)];
    expect(surface.map((n) => n.seq)).toEqual([1, 2, 3]);
    expect(history.map((n) => n.seq)).toEqual([1, 2, 3]);
    expect(surface[1]).toMatchObject({ seq: 2, kind: 'unknown' });
    expect(history[1]).toMatchObject({ seq: 2, kind: 'unknown' });
  });
});

describe('nodeKind is the sole segmentation authority', () => {
  it('routes a user/message-typed checkpoint by nodeKind, not by type', () => {
    const ck = makeCheckpoint(3, 'c1', [1, 2]);
    expect(ck.type).toBe('user/message');

    const state = reduceEvents([makeUser(1, 'u1'), makeAssistant(2, 'a1'), ck]);

    expect([...iterChunks(state.surfaceChunks)].map((n) => [n.seq, n.kind])).toEqual([
      [1, 'user'],
      [2, 'assistant'],
      [3, 'checkpoint'],
    ]);
  });
});

describe('dual-view accumulation: surface folds on replace, history only grows', () => {
  it('replace splices the checkpoint at the span start and shadows the span in history', () => {
    const state = reduceEvents([
      makeSystem(0, 'sys!!!'),
      makeUser(1, 'u1'),
      makeAssistant(2, 'a1'),
      makeUser(3, 'u2'),
      makeAssistant(4, 'a2'),
      makeReplaceCheckpoint(5, 'c1', [2, 3], 'summary!'),
    ]);

    expect([...iterChunks(state.surfaceChunks)].map((n) => n.seq)).toEqual([1, 5, 4]);
    expect([...iterChunks(state.historyChunks)].map((n) => n.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(state.shadowedSeqs).toEqual(expect.arrayContaining([2, 3]));
    expect(state.shadowedSeqs).toEqual(expect.not.arrayContaining([1, 4, 5]));
    expect(state.generation).toBe(1);
  });

  it('stays correct when seqs are non-monotonic after a replace (positional span, not numeric range)', () => {
    // After the first replace the surface is [0(sys), 1, 5(ck), 4]: seq 5 sits
    // before seq 4. The second span startSeq=5..endSeq=4 is an empty numeric
    // range but a valid positional span; a range-based fold would miss it.
    const state = reduceEvents([
      makeSystem(0, 'sys!!!'),
      makeUser(1, 'u1'),
      makeUser(2, 'u2'),
      makeUser(3, 'u3'),
      makeUser(4, 'u4'),
      makeReplaceCheckpoint(5, 'c1', [2, 3], 'sum-one!'),
      makeReplaceCheckpoint(6, 'c2', [5, 4], 'sum-two!'),
    ]);

    expect([...iterChunks(state.surfaceChunks)].map((n) => n.seq)).toEqual([1, 6]);
    expect([...iterChunks(state.historyChunks)].map((n) => n.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(state.shadowedSeqs).toEqual(expect.arrayContaining([2, 3, 5, 4]));
    expect(state.generation).toBe(2);
  });
});

describe('replace anchor missing (throw, never silently fall back)', () => {
  it('throws ProjectionAnchorError instead of a wrong block table', () => {
    const orphanSpan = {
      ...makeReplaceCheckpoint(3, 'c1', [1], 'sum!'),
      surfaceOp: { op: 'replace' as const, startSeq: 99, endSeq: 98 },
    };
    expect(() =>
      reduceEvents([
        makeUser(1, 'u1'),
        makeAssistant(2, 'a1'),
        orphanSpan,
      ]),
    ).toThrowError(ProjectionAnchorError);
    expect(() =>
      reduceEvents([
        makeUser(1, 'u1'),
        makeAssistant(2, 'a1'),
        orphanSpan,
      ]),
    ).toThrowError(/anchor missing/);
  });

  it('empty stream folds to an empty state', () => {
    const state = reduceEvents([]);
    expect(state).toEqual({
      generation: 0,
      openTurn: null,
      lock: {},
      surfaceChunks: [],
      historyChunks: [],
      shadowedSeqs: [],
      checkpointSources: {},
      seenNodeEvent: false,
      headSystemSeq: null,
      pendingStarts: [],
      pendingSummaries: {},
      modelStepsCompleted: 0,
      compressCompleted: 0,
      nativeCompressCompleted: 0,
      compressTransactions: [],
      toolCalls: {},
      retiredCheckpointSeqs: [],
    });
  });
});

describe('openTurn fold (native boundary scan: turn/start|turn/end only)', () => {
  it('derives the open turn from the last turn boundary; tool/call does not participate', () => {
    const open = reduceEvents([
      makeSystem(0, 'sys!!!'),
      makeTurnStart(1, 0),
      makeTurnEnd(2, 0),
      makeTurnStart(3, 2),
      makeUser(4, 'u2'),
      makeToolCall(5, 2),
    ]);
    expect(open.openTurn).toBe(2);

    const toolOnlyTail = reduceEvents([
      makeSystem(0, 'sys!!!'),
      makeTurnStart(1, 0),
      makeTurnEnd(2, 0),
      makeToolCall(3, 5),
    ]);
    expect(toolOnlyTail.openTurn).toBeNull();
  });

  it('is null between turns and is not truncated by session/end-seed', () => {
    const state = reduceEvents([
      makeTurnStart(1, 3),
      makeEndSeed(2),
      makeUser(3, 'u3'),
    ]);
    expect(state.openTurn).toBe(3);

    const closed = reduceEvents([makeTurnStart(1, 3), makeTurnEnd(2, 3)]);
    expect(closed.openTurn).toBeNull();
  });
});

describe('LockState competing nodes (transaction-lock fold semantics, end-seed floor)', () => {
  it('a matched start/end pair folds free', () => {
    const state = reduceEvents([
      makeCompactionStart(1, 'c1', 0),
      makeCompactionEnd(2, 'c1', 0),
    ]);
    expect(state.lock).toEqual({});
  });

  it('an unmatched tail start is an active (in-flight) transaction', () => {
    const state = reduceEvents([
      makeUser(1, 'u1'),
      makeCompactionStart(2, 'c1', 0),
    ]);
    expect(state.lock).toEqual({ active: { compactionId: 'c1', seq: 2 } });
  });

  it('an unmatched start buried under a later turn/end is an orphanStart', () => {
    const state = reduceEvents([
      makeTurnStart(1, 0),
      makeCompactionStart(2, 'c1', 0),
      makeTurnEnd(3, 0),
    ]);
    expect(state.lock).toEqual({ orphanStart: { compactionId: 'c1', seq: 2 } });
  });

  it('session/end-seed is the lock floor: earlier unmatched starts no longer count', () => {
    const freed = reduceEvents([
      makeCompactionStart(1, 'c1', 0),
      makeEndSeed(2),
      makeUser(3, 'u3'),
    ]);
    expect(freed.lock).toEqual({});

    const reHeld = reduceEvents([
      makeCompactionStart(1, 'c1', 0),
      makeEndSeed(2),
      makeCompactionStart(3, 'c2', null),
    ]);
    expect(reHeld.lock).toEqual({ active: { compactionId: 'c2', seq: 3 } });
  });

  it('two unclosed starts: tail is active, earlier is orphanStart', () => {
    const state = reduceEvents([
      makeCompactionStart(1, 'c1', 0),
      makeCompactionStart(2, 'c2', 0),
    ]);
    expect(state.lock).toEqual({
      active: { compactionId: 'c2', seq: 2 },
      orphanStart: { compactionId: 'c1', seq: 1 },
    });
  });

  it('start c1 → start c2 → end c2 keeps c1 as orphan (deliberate fail-closed delta vs native latest-only)', () => {
    // Native foldLock (latest start only) would report free here; strata
    // intentionally retains the superseded unmatched start as orphanStart.
    const state = reduceEvents([
      makeCompactionStart(1, 'c1', 0),
      makeCompactionStart(2, 'c2', 0),
      makeCompactionEnd(3, 'c2', 0),
    ]);
    expect(state.lock).toEqual({ orphanStart: { compactionId: 'c1', seq: 1 } });
  });

  it('turn-closed c1 plus tail c2 coexist as orphan+active', () => {
    const state = reduceEvents([
      makeTurnStart(1, 0),
      makeCompactionStart(2, 'c1', 0),
      makeTurnEnd(3, 0),
      makeCompactionStart(4, 'c2', null),
    ]);
    expect(state.lock).toEqual({
      active: { compactionId: 'c2', seq: 4 },
      orphanStart: { compactionId: 'c1', seq: 2 },
    });
  });

  it('an end with a different id does not free the pending start', () => {
    const state = reduceEvents([
      makeCompactionStart(1, 'c1', 0),
      makeCompactionEnd(2, 'other', 0),
    ]);
    expect(state.lock.active?.compactionId).toBe('c1');
  });
});

describe('plain-JSON persistent state & volatile side-map', () => {
  const SECRET = 'SECRET-FULL-TEXT-should-not-be-persisted';

  it('ProjectionState carries no full text and survives a JSON round trip', () => {
    const state = reduceEvents([
      makeSystem(0, SECRET),
      makeUser(1, SECRET),
      makeAssistant(2, SECRET),
      makeDeveloper(3, SECRET),
      makeUnknown(4, SECRET),
      makeToolResult(5, SECRET),
    ]);

    expect(JSON.stringify(state)).not.toContain(SECRET);
    expect(JSON.parse(JSON.stringify(state))).toEqual(state);
  });

  it('buildSeqTextMap indexes node texts by seq (including nodes later shadowed)', () => {
    const events = [
      makeSystem(0, 'sys-text'),
      makeUser(1, 'orig-u1'),
      makeAssistant(2, 'orig-a1'),
      makeReplaceCheckpoint(3, 'c1', [1, 2], 'the-summary'),
    ];
    const state = reduceEvents(events);
    const sideMap = buildSeqTextMap(events);

    expect([...iterChunks(state.surfaceChunks)].map((n) => n.seq)).toEqual([3]);
    expect(sideMap[0]).toBe('sys-text');
    expect(sideMap[1]).toBe('orig-u1');
    expect(sideMap[2]).toBe('orig-a1');
    expect(sideMap[3]).toBe('the-summary');
  });
});

describe('checkpoint sources & token estimate', () => {
  it('copies sourceEventSeqs into state (no aliasing of the caller array)', () => {
    const sources = [1, 2];
    const ck = makeReplaceCheckpoint(3, 'c1', [1, 2], 'sum!', sources);
    const state = reduceEvents([makeUser(1, 'u1'), makeAssistant(2, 'a1'), ck]);
    sources.push(99);

    expect(state.checkpointSources[3]).toEqual([1, 2]);
    expect(state.checkpointSources[3]).not.toBe(sources);
  });

  it('projection-unit口径: key/stateVersion 定案且 plain JSON 往返无损', () => {
    expect(PROJECTION_UNIT_KEY).toBe('context-strata:blocks');
    // v8（clone 分块结构根治）：两视图节点表改为 chunks 分组形状（surfaceChunks/historyChunks），
    // 消费与恢复统一走 iterChunks 展平；不升版则旧形状行不会被判为过期（沿革见 projection-unit.ts）
    expect(PROJECTION_STATE_VERSION).toBe(8);
    expect(projectionUnitDefinition()).toEqual({
      key: 'context-strata:blocks',
      stateVersion: 8,
    });

    const state = reduceEvents([makeUser(1, 'u1'), makeAssistant(2, 'a1')]);
    expect(deserializeProjectionState(serializeProjectionState(state))).toEqual(state);
    expect(() => deserializeProjectionState('{"generation":0}')).toThrow(/missing field/);
    expect(() => deserializeProjectionState('[1,2]')).toThrow(/plain object/);
    const wrongType = {
      ...state,
      generation: 'zero',
    };
    expect(() => deserializeProjectionState(JSON.stringify(wrongType))).toThrow(
      /generation.*wrong type/,
    );
    const wrongArray = { ...state, surfaceChunks: {} };
    expect(() => deserializeProjectionState(JSON.stringify(wrongArray))).toThrow(
      /surfaceChunks.*wrong type/,
    );
  });

  it('estimateNodeTokens is a deterministic ceil(len/4) heuristic, 0 for empty', () => {
    expect(estimateNodeTokens('')).toBe(0);
    expect(estimateNodeTokens('a')).toBe(1);
    expect(estimateNodeTokens('aaaaaaaa')).toBe(2);
    expect(estimateNodeTokens('aaaaaaaaa')).toBe(3);
  });
});

/**
 * standing key 贯通：字段必须一路到达
 * 派生点——节点存 key、序列化往返保留 key；否则恢复过的会话 key 恒空、策略
 * 静默退化为全保而无任何报错。
 */
describe('standing key 进入投影节点', () => {
  it('fold 保留节点 standingKey；无 key 的 standing 节点不带该字段', () => {
    const state = reduceEvents([
      makeSystem(0, 'sys!!!'),
      makeStanding(1, 'snap-1', 'runtime-context:snapshot'),
      makeStanding(2, 'legacy-no-key'),
    ]);
    const surface = [...iterChunks(state.surfaceChunks)];
    const history = [...iterChunks(state.historyChunks)];
    expect(surface[0].standingKey).toBe('runtime-context:snapshot');
    expect('standingKey' in surface[1]).toBe(false);
    expect(history[0].standingKey).toBe('runtime-context:snapshot');
  });

  it('增量 apply 与全量重折产出一致（key 不因恢复路径丢失）', () => {
    const events = [
      makeSystem(0, 'sys!!!'),
      makeStanding(1, 'snap-1', 'runtime-context:snapshot'),
      makeStanding(2, 'snap-2', 'runtime-context:snapshot'),
    ];
    const folded = reduceEvents(events);
    const viaApply = events.reduce((state, e) => applyCoreEvent(state, e), reduceEvents([]));
    expect([...iterChunks(viaApply.surfaceChunks)]).toEqual([...iterChunks(folded.surfaceChunks)]);
    expect(serializeProjectionState(viaApply)).toBe(serializeProjectionState(folded));
  });

  it('segmentNodes 单节点前提——standing 节点永不与他节点合块', () => {
    const blocks = segmentNodes([
      { seq: 1, kind: 'standing', tokens: 10 },
      { seq: 2, kind: 'standing', tokens: 10 },
      { seq: 3, kind: 'assistant', tokens: 10 },
      { seq: 4, kind: 'tool-result', tokens: 10 },
      { seq: 5, kind: 'standing', tokens: 10 },
    ]);
    expect(blocks.map((b) => b.kind)).toEqual(['standing', 'standing', 'assistant', 'standing']);
    expect(blocks.filter((b) => b.kind === 'standing').every((b) => b.nodes.length === 1)).toBe(true);
  });

  it('replace 保序 + append 单调 ⇒ surface 上 standing 相对顺序 == seq 序', () => {
    const state = reduceEvents([
      makeSystem(0, 'sys!!!'),
      makeStanding(1, 's1', 'runtime-context:snapshot'),
      makeUser(2, 'u1'),
      makeStanding(3, 's2', 'runtime-context:snapshot'),
      makeUser(4, 'u2'),
      makeStanding(5, 's3', 'runtime-context:snapshot'),
      makeReplaceCheckpoint(6, 'c1', [1, 2, 3], 'summary!!'),
      makeStanding(7, 's4', 'runtime-context:snapshot'),
    ]);
    const standingSeqs = [...iterChunks(state.surfaceChunks)].filter((n) => n.kind === 'standing').map((n) => n.seq);
    // replace 吞掉 seq1..3 后：checkpoint(6) 落在头部，存活 standing 为 5，再接 append 的 7
    expect(standingSeqs).toEqual([5, 7]);
    expect(standingSeqs).toEqual([...standingSeqs].sort((a, b) => a - b));
    // 未压第二条 replace：再次确认相对顺序单调
    const before = reduceEvents([
      makeSystem(0, 'sys!!!'),
      makeStanding(1, 's1', 'runtime-context:snapshot'),
      makeUser(2, 'u1'),
      makeStanding(3, 's2', 'runtime-context:snapshot'),
      makeUser(4, 'u2'),
      makeStanding(5, 's3', 'runtime-context:snapshot'),
    ]);
    const seqs = [...iterChunks(before.surfaceChunks)].filter((n) => n.kind === 'standing').map((n) => n.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
  });

  it('v5 序列化往返保留 standingKey，缺字段的旧节点仍可反序列化', () => {    const state = reduceEvents([
      makeSystem(0, 'sys!!!'),
      makeStanding(1, 'snap-1', 'runtime-context:snapshot'),
      makeStanding(2, 'legacy-no-key'),
    ]);
    const restored = deserializeProjectionState(serializeProjectionState(state));
    const restoredSurface = [...iterChunks(restored.surfaceChunks)];
    expect(restoredSurface[0].standingKey).toBe('runtime-context:snapshot');
    expect('standingKey' in restoredSurface[1]).toBe(false);
  });
});

/**
 * 工具调用记账：`context_retrieve` 从未被调用这件事
 * 以前只能靠翻会话日志发现；计数进投影后 status 能直接显示 0。单位是**调用**，
 * `tool/call`（顶层）与 `tool/ptc-dispatch`（PTC 子调用，PTC 预设下唯一形态）两形都数。
 */
describe('tool call accounting (可见性)', () => {
  it('counts invocations by tool name across tool/call and ptc-dispatch', () => {
    const state = reduceEvents([
      makeUser(1, 'u1'),
      makeAssistant(2, 'a1'),
      makeToolCall(3, 1, 'context_retrieve'),
      makeToolCall(4, 1, 'context_compress'),
      makeToolCall(5, 1, 'read'),
      makePtcDispatch(6, 1, 'context_retrieve'),
      makePtcDispatch(7, 1, 'context_search'),
      makeToolCall(8, 1, 'context_compress'),
    ]);

    expect(state.toolCalls).toEqual({
      context_retrieve: 2,
      context_compress: 2,
      read: 1,
      context_search: 1,
    });
  });

  it('an unnamed tool call leaves the state untouched (same reference)', () => {
    const base = reduceEvents([makeUser(1, 'u1')]);
    expect(applyCoreEvent(base, makeToolCall(2, 1))).toBe(base);
  });

  it('tool calls never enter the surface or history views', () => {
    const state = reduceEvents([
      makeUser(1, 'u1'),
      makeToolCall(2, 1, 'context_retrieve'),
      makeAssistant(3, 'a1'),
    ]);

    expect([...iterChunks(state.surfaceChunks)].map((n) => n.seq)).toEqual([1, 3]);
    expect([...iterChunks(state.historyChunks)].map((n) => n.seq)).toEqual([1, 3]);
    expect(state.modelStepsCompleted).toBe(1);
  });
});

/**
 * 生命周期投影：退休检查点集合 retiredCheckpointSeqs 按事件流派生——
 * retire 检查点入集、被 replace 移除即出集；台账行补 kind 分类。恢复按持久化形状重建，
 * 故该集合必须进状态（v7），重启后仍可派生 retired 快照字段。
 */
describe('Retired checkpoint set & ledger kind', () => {
  const summaryEvent = (seq: number, compactionId: string, shadowedSeqs: number[]) => ({
    seq,
    type: 'compaction/summary' as const,
    compactionId,
    shadowedSeqs,
    shadowedTokenCount: 10,
    text: '',
  });

  it('classifyStrataKind: four kinds, old/unknown/native shapes fall back to compress', () => {
    expect(classifyStrataKind('strata:retire:abc-1')).toBe('retire');
    expect(classifyStrataKind('strata:rewrite:abc-1')).toBe('rewrite');
    expect(classifyStrataKind('strata:restore:abc-1')).toBe('restore');
    expect(classifyStrataKind('strata:abc123-xyz')).toBe('compress');
    expect(classifyStrataKind('strata:compress:abc')).toBe('compress');
    expect(classifyStrataKind('strata:foo:bar')).toBe('compress');
    expect(classifyStrataKind('native-1')).toBe('compress');
    expect(classifyStrataKind('')).toBe('compress');
  });

  it('a retire checkpoint joins the retired set; rewrite/restore/native checkpoints do not', () => {
    const retired = reduceEvents([
      makeSystem(0, 'sys!!!'),
      makeUser(1, 'u1'),
      makeAssistant(2, 'a1'),
      makeReplaceCheckpoint(5, 'strata:retire:t1-rand', [2], 'retired checkpoint pointer'),
    ]);
    expect(retired.retiredCheckpointSeqs).toEqual([5]);
    expect([...iterChunks(retired.surfaceChunks)].map((n) => n.seq)).toEqual([1, 5]);

    for (const id of ['strata:rewrite:t1-rand', 'strata:restore:t1-rand', 'strata:t1-rand', 'native-1']) {
      const state = reduceEvents([
        makeSystem(0, 'sys!!!'),
        makeUser(1, 'u1'),
        makeAssistant(2, 'a1'),
        makeReplaceCheckpoint(5, id, [2], 'some checkpoint'),
      ]);
      expect(state.retiredCheckpointSeqs).toEqual([]);
    }
  });

  it('a later replace that removes the retired pointer trims it from the set (incl. head-swallow)', () => {
    const base = [
      makeSystem(0, 'sys!!!'),
      makeUser(1, 'u1'),
      makeAssistant(2, 'a1'),
    ];
    const retireTx = [
      makeCompactionStart(3, 'strata:retire:t1-rand', 0),
      summaryEvent(4, 'strata:retire:t1-rand', [2]),
      makeReplaceCheckpoint(5, 'strata:retire:t1-rand', [2], 'retired checkpoint pointer'),
      makeCompactionEnd(6, 'strata:retire:t1-rand', 0),
    ];
    const byCompress = reduceEvents([
      ...base,
      ...retireTx,
      makeCompactionStart(7, 'strata:t2-rand', 0),
      summaryEvent(8, 'strata:t2-rand', [5]),
      makeReplaceCheckpoint(9, 'strata:t2-rand', [5], 'recompressed summary'),
      makeCompactionEnd(10, 'strata:t2-rand', 0),
    ]);
    expect(byCompress.retiredCheckpointSeqs).toEqual([]);

    const byNativeHeadSwallow = reduceEvents([
      ...base,
      ...retireTx,
      makeReplaceCheckpoint(11, 'native-9', [0, 1, 5], 'native summary'),
    ]);
    expect(byNativeHeadSwallow.retiredCheckpointSeqs).toEqual([]);
  });

  it('incremental apply and full refold agree on retired set and ledger kind; clones do not pollute', () => {
    const events = [
      makeSystem(0, 'sys!!!'),
      makeUser(1, 'u1'),
      makeAssistant(2, 'a1'),
      makeCompactionStart(3, 'strata:retire:t1-rand', 0),
      summaryEvent(4, 'strata:retire:t1-rand', [2]),
      makeReplaceCheckpoint(5, 'strata:retire:t1-rand', [2], 'retired checkpoint pointer'),
      makeCompactionEnd(6, 'strata:retire:t1-rand', 0),
      makeUser(7, 'u-last'),
    ];
    const folded = reduceEvents(events);
    const viaApply = events.reduce((state, e) => applyCoreEvent(state, e), reduceEvents([]));
    expect(serializeProjectionState(viaApply)).toBe(serializeProjectionState(folded));
    expect(folded.retiredCheckpointSeqs).toEqual([5]);
    expect(folded.compressTransactions).toHaveLength(1);
    expect(folded.compressTransactions[0]).toMatchObject({
      compactionId: 'strata:retire:t1-rand',
      origin: 'plugin',
      kind: 'retire',
    });

    const mid = reduceEvents(events.slice(0, 6));
    const later = applyCoreEvent(mid, makeUser(7, 'u-last'));
    expect(mid.retiredCheckpointSeqs).toEqual([5]);
    expect(later.retiredCheckpointSeqs).toEqual([5]);
    expect(mid).not.toBe(later);
  });

  it('ledger kind: old compress rows get kind compress, native rows too (origin distinguishes)', () => {
    const tx = (id: string, baseSeq: number) => [
      makeCompactionStart(baseSeq, id, 0),
      summaryEvent(baseSeq + 1, id, [2]),
      makeReplaceCheckpoint(baseSeq + 2, id, [2], 'summary text'),
      makeCompactionEnd(baseSeq + 3, id, 0),
    ];
    const pluginOld = reduceEvents([
      makeSystem(0, 'sys!!!'),
      makeUser(1, 'u1'),
      makeAssistant(2, 'a1'),
      ...tx('strata:oldseed-rand', 3),
    ]);
    expect(pluginOld.compressTransactions[0]).toMatchObject({ origin: 'plugin', kind: 'compress' });
    expect('kind' in pluginOld.compressTransactions[0]).toBe(true);

    const native = reduceEvents([
      makeSystem(0, 'sys!!!'),
      makeUser(1, 'u1'),
      makeAssistant(2, 'a1'),
      ...tx('native-42', 3),
    ]);
    expect(native.compressTransactions[0]).toMatchObject({ origin: 'native', kind: 'compress' });
  });
});

describe('台账全量保留（无截断上限）', () => {
  it('超过 50 笔完成事务时最早行仍在台账且进快照（累计不失真前提）', () => {
    const summaryEvent = (seq: number, compactionId: string, shadowedSeqs: number[]) => ({
      seq,
      type: 'compaction/summary' as const,
      compactionId,
      shadowedSeqs,
      shadowedTokenCount: 10,
      text: '',
    });
    const N = 60;
    const events: unknown[] = [makeSystem(0, 'sys!!!'), makeUser(1, 'u1'), makeAssistant(2, 'a1')];
    for (let i = 0; i < N; i++) {
      // 每笔事务影射各自的新 user 节点（重复 replace 同一 span 会触发锚点抛错）
      const base = 3 + i * 5;
      const id = `strata:bulk${i}-rand`;
      events.push(
        makeUser(base, `u-bulk-${i}`),
        makeCompactionStart(base + 1, id, 0),
        summaryEvent(base + 2, id, [base]),
        makeReplaceCheckpoint(base + 3, id, [base], 'summary text'),
        makeCompactionEnd(base + 4, id, 0),
      );
    }
    const folded = reduceEvents(events as never[]);
    expect(folded.compressTransactions).toHaveLength(N);
    expect(folded.compressTransactions[0].compactionId).toBe('strata:bulk0-rand');
    expect(folded.compressTransactions[N - 1].compactionId).toBe(`strata:bulk${N - 1}-rand`);
    expect(folded.compressCompleted).toBe(N);

    const snap = buildSnapshot(folded, { stepTokens: mintStepTokens(0) });
    expect(snap.compressTransactions).toHaveLength(N);
    expect(snap.compressTransactions[0].compactionId).toBe('strata:bulk0-rand');
  });
});

describe('chunk 分组不变式', () => {
  it('两表无空 chunk 且每 chunk 不超过 CHUNK_MAX', () => {
    const events = [makeSystem(0, 'sys!!!')];
    for (let i = 1; i <= 20; i++) {
      events.push(i % 2 === 1 ? makeUser(i, `u${i}`) : makeAssistant(i, `a${i}`));
    }
    const state = reduceEvents(events);
    for (const table of [state.surfaceChunks, state.historyChunks]) {
      for (const chunk of table) {
        expect(chunk.length).toBeGreaterThan(0);
        expect(chunk.length).toBeLessThanOrEqual(CHUNK_MAX);
      }
    }
  });
});
