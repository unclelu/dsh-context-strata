/**
 * 投影 `sourceKind` 透传与升版（P1 设计 §4.1/§4.3 A3、§10.1）：
 * - adapter 从宿主消息 `source.kind` 透传到 CoreEvent（只透传不推断）；
 * - reducer 节点保留、buildSnapshot 块透传；同序列升版前后块边界/kind 逐位相同；
 * - PROJECTION_STATE_VERSION 升至 6（P1），P2 再升至 7（退休集合与台账 kind）；注册面 node schema 接受 sourceKind 可选字段。
 */
import { describe, expect, it } from 'vitest';
import { reduceEvents } from '../../src/core/projection.js';
import { buildSnapshot } from '../../src/core/snapshot.js';
import { mintStepTokens, type CoreEvent } from '../../src/core/types.js';
import { projectionStateSchema, translateSessionEvent } from '../../src/host/adapter.js';
import { PROJECTION_STATE_VERSION } from '../../src/host/projection-unit.js';

const nudgeEvent = (seq: number, text: string): CoreEvent => ({
  seq,
  type: 'user/message',
  nodeKind: 'user',
  text,
  sourceKind: 'strata-nudge',
});

describe('adapter 透传 sourceKind', () => {
  it('user/message 带 source.kind=strata-nudge → CoreEvent.sourceKind 透传', () => {
    const core = translateSessionEvent({
      seq: 5,
      type: 'user/message',
      data: {
        source: { kind: 'strata-nudge' },
        content: [{ type: 'text', text: 'reminder' }],
      },
    });
    expect(core.nodeKind).toBe('user');
    expect(core.sourceKind).toBe('strata-nudge');
  });

  it('无 source 时 sourceKind 缺省（不推断）', () => {
    const core = translateSessionEvent({
      seq: 6,
      type: 'user/message',
      data: { content: [{ type: 'text', text: 'hello' }] },
    });
    expect(core.sourceKind).toBeUndefined();
  });
});

describe('投影/快照透传与升版不变性（A3）', () => {
  it('PROJECTION_STATE_VERSION = 8（clone 分块：两视图节点表改为 chunks 形状）', () => {
    expect(PROJECTION_STATE_VERSION).toBe(8);
  });

  it('reduceEvents → buildSnapshot：nudge 节点块带 sourceKind，块边界/kind 与无 sourceKind 时逐位相同', () => {
    const withKind: CoreEvent[] = [
      { seq: 1, type: 'user/message', nodeKind: 'user', text: 'task' },
      nudgeEvent(2, 'reminder'),
      { seq: 3, type: 'assistant/message', nodeKind: 'assistant', text: 'ans' },
    ];
    const withoutKind: CoreEvent[] = withKind.map(({ sourceKind: _drop, ...rest }) => rest);
    const snapA = buildSnapshot(reduceEvents(withKind), { stepTokens: mintStepTokens(3) });
    const snapB = buildSnapshot(reduceEvents(withoutKind), { stepTokens: mintStepTokens(3) });
    expect(snapA.surfaceBlocks.map((b) => [b.id, b.kind, b.seqs])).toEqual(
      snapB.surfaceBlocks.map((b) => [b.id, b.kind, b.seqs]),
    );
    expect(snapA.surfaceBlocks[1].sourceKind).toBe('strata-nudge');
    expect(snapA.surfaceBlocks[0].sourceKind).toBeUndefined();
    expect(snapB.surfaceBlocks[1].sourceKind).toBeUndefined();
  });

  it('注册面 node schema 接受可选 sourceKind 且仍 strict', () => {
    const schema = projectionStateSchema();
    const base = {
      generation: 0,
      openTurn: null,
      lock: {},
      surfaceChunks: [[{ seq: 1, kind: 'user', tokens: 2, sourceKind: 'strata-nudge' }]],
      historyChunks: [[{ seq: 1, kind: 'user', tokens: 2, sourceKind: 'strata-nudge' }]],
      shadowedSeqs: [],
      checkpointSources: {},
      seenNodeEvent: true,
      headSystemSeq: null,
      pendingStarts: [],
      pendingSummaries: {},
      modelStepsCompleted: 0,
      compressCompleted: 0,
      nativeCompressCompleted: 0,
      toolCalls: {},
      compressTransactions: [],
      retiredCheckpointSeqs: [],
    };
    expect(() => schema.parse(base)).not.toThrow();
    expect(() => schema.parse({
      ...base,
      surfaceChunks: [[{ seq: 1, kind: 'user', tokens: 2, bogus: 1 }]],
    })).toThrow();
  });
});
