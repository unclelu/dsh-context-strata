import { describe, expect, it } from 'vitest';

import { iterChunks, reduceEvents } from '../../src/core/projection.js';
import { buildSnapshot, expandOriginHistoryIds } from '../../src/core/snapshot.js';
import { mintStepTokens } from '../../src/core/types.js';
import {
  makeAssistant,
  makeCheckpoint,
  makeCompactionStart,
  makeDeveloper,
  makeReplaceCheckpoint,
  makeSystem,
  makeStanding,
  makeToolResult,
  makeTurnStart,
  makeUnknown,
  makeUser,
} from '../fixtures/fake-events.js';

/** All texts below are 8 chars => 2 tokens each under the core estimator. */
const t = (label: string): string => label.padEnd(8, '.');

function snapshotOf(events: Parameters<typeof reduceEvents>[0], route?: { provider: string; model: string }) {
  return buildSnapshot(reduceEvents(events), { stepTokens: mintStepTokens(123), contextWindow: 200000 }, route);
}

describe('segmentation (§5.1): node0, self-blocks, assistant+tool-result, unknown', () => {
  it('segments surface and history identically before any replace', () => {
    const snap = snapshotOf([
      makeSystem(0, t('sys')),
      makeUser(1, t('u1')),
      makeAssistant(2, t('a1')),
      makeToolResult(3, t('t1')),
      makeToolResult(4, t('t2')),
      makeAssistant(5, t('a2')),
      makeDeveloper(6, t('d1')),
      makeUser(7, t('u2')),
      makeCheckpoint(8, 'c1', [1, 2, 3, 4, 5, 6, 7]),
      makeUnknown(9, t('x1')),
      makeToolResult(10, t('t3')),
    ]);

    expect(snap.surfaceBlocks).toEqual([
      { id: 'b0', kind: 'user', seqs: [1], tokens: 2, tier: 0 },
      { id: 'b1', kind: 'assistant', seqs: [2, 3, 4], tokens: 6, tier: 0 },
      { id: 'b2', kind: 'assistant', seqs: [5], tokens: 2, tier: 0 },
      { id: 'b3', kind: 'developer', seqs: [6], tokens: 2, tier: 0 },
      { id: 'b4', kind: 'user', seqs: [7], tokens: 2, tier: 0 },
      // P2 §6.2：检查点块新增 sourceSeqs/originHistoryIds 派生（其余块恒无此二字段）
      {
        id: 'b5', kind: 'checkpoint', seqs: [8], tokens: 0, tier: 1,
        sourceSeqs: [1, 2, 3, 4, 5, 6, 7],
        originHistoryIds: ['h0', 'h1', 'h2', 'h3', 'h4'],
      },
      { id: 'b6', kind: 'unknown', seqs: [9], tokens: 2, tier: 0 },
      // unpaired tool-result: own unknown block (no-master signal preserved for G9, I1)
      { id: 'b7', kind: 'unknown', seqs: [10], tokens: 2, tier: 0 },
    ]);
    // node0 is exempt: first block is the user at seq 1, not the system head
    expect(snap.surfaceBlocks[0].seqs).toEqual([1]);

    expect(snap.historyBlocks.map((b) => [b.id, b.kind, b.seqs, b.shadowed])).toEqual([
      ['h0', 'user', [1], false],
      ['h1', 'assistant', [2, 3, 4], false],
      ['h2', 'assistant', [5], false],
      ['h3', 'developer', [6], false],
      ['h4', 'user', [7], false],
      ['h5', 'checkpoint', [8], false],
      ['h6', 'unknown', [9], false],
      ['h7', 'unknown', [10], false],
    ]);
  });

  it('consecutive user/developer nodes each form their own block (no merging)', () => {
    const snap = snapshotOf([
      makeUser(1, t('u1')),
      makeUser(2, t('u2')),
      makeDeveloper(3, t('d1')),
      makeDeveloper(4, t('d2')),
      makeAssistant(5, t('a1')),
      makeAssistant(6, t('a2')),
    ]);

    expect(snap.surfaceBlocks.map((b) => [b.kind, b.seqs])).toEqual([
      ['user', [1]],
      ['user', [2]],
      ['developer', [3]],
      ['developer', [4]],
      ['assistant', [5]],
      ['assistant', [6]],
    ]);
  });

  it('freezes snapshot blocks so consumers cannot mutate the shared read face', () => {
    // bridge entries/values cannot be frozen inside a Map; the ReadonlyMap
    // type is the constraint there (asserted in types.test) — every other
    // reachable container must be frozen (M3)
    const snap = buildSnapshot(
      reduceEvents([
        makeUser(1, t('u1')),
        makeCompactionStart(2, 'cX', 0),
      ]),
      { stepTokens: mintStepTokens(2) },
      { provider: 'p1', model: 'm1' },
    );
    expect(Object.isFrozen(snap)).toBe(true);
    expect(Object.isFrozen(snap.surfaceBlocks)).toBe(true);
    expect(Object.isFrozen(snap.surfaceBlocks[0])).toBe(true);
    expect(Object.isFrozen(snap.surfaceBlocks[0].seqs)).toBe(true);
    expect(Object.isFrozen(snap.historyBlocks)).toBe(true);
    expect(Object.isFrozen(snap.historyBlocks[0])).toBe(true);
    expect(Object.isFrozen(snap.historyBlocks[0].seqs)).toBe(true);
    expect(Object.isFrozen(snap.meter)).toBe(true);
    expect(Object.isFrozen(snap.lock)).toBe(true);
    expect(Object.isFrozen(snap.lock.active)).toBe(true);
    expect(Object.isFrozen(snap.route)).toBe(true);
    expect(Object.isFrozen(snap.bridge.get('b0'))).toBe(true);
  });

  it('marks unclassifiable nodes kind=unknown so G9 can fail closed', () => {
    const snap = snapshotOf([makeUser(1, t('u1')), makeUnknown(2, t('x1'))]);

    expect(snap.surfaceBlocks[1]).toMatchObject({ kind: 'unknown', seqs: [2] });
    expect(snap.historyBlocks[1]).toMatchObject({ kind: 'unknown', shadowed: false });
  });
});

describe('bridge: dual-view mapping (§5.1)', () => {
  it('is 1:1 while the surface is untouched', () => {
    const snap = snapshotOf([
      makeSystem(0, t('sys')),
      makeUser(1, t('u1')),
      makeAssistant(2, t('a1')),
      makeToolResult(3, t('t1')),
    ]);

    expect([...snap.bridge.entries()]).toEqual([
      ['b0', ['h0']],
      ['b1', ['h1']],
    ]);
  });

  it('maps a surviving checkpoint block to its own history block after replace', () => {
    const snap = snapshotOf([
      makeSystem(0, t('sys')),
      makeAssistant(1, t('a1')),
      makeToolResult(2, t('t1')),
      makeUser(3, t('u1')),
      makeAssistant(4, t('a2')),
      makeReplaceCheckpoint(5, 'c1', [3], t('sum1')),
    ]);

    expect(snap.surfaceBlocks.map((b) => b.seqs)).toEqual([[1, 2], [5], [4]]);
    expect(snap.bridge.get('b0')).toEqual(['h0']);
    expect(snap.bridge.get('b1')).toEqual(['h3']);
    expect(snap.bridge.get('b2')).toEqual(['h2']);
    // the shadowed user history block h1 has no surviving surface block
    expect([...snap.bridge.values()].flat()).not.toContain('h1');
    expect(snap.historyBlocks[1]).toMatchObject({ kind: 'user', shadowed: true });
  });

  it('can map one surface block to several history blocks (seq-overlap derivation)', () => {
    // History: a1(h0), u2(h1), tool3 unpaired own block(h2).
    // Replacing u2 with a fresh assistant node makes surface [1, 4, 3] where
    // tool3 joins the new assistant block: b1 seqs [4,3] span h3 and h2.
    const replacement = {
      ...makeAssistant(4, t('a9')),
      surfaceOp: { op: 'replace' as const, startSeq: 2, endSeq: 2 },
      shadowedSeqs: [2],
      sourceEventSeqs: [2],
    };
    const snap = snapshotOf([
      makeAssistant(1, t('a1')),
      makeUser(2, t('u1')),
      makeToolResult(3, t('t1')),
      replacement,
    ]);

    expect(snap.surfaceBlocks.map((b) => b.seqs)).toEqual([[1], [4, 3]]);
    expect(snap.bridge.get('b1')).toEqual(['h2', 'h3']);
  });
});

describe('sourceEventSeqs full coverage (§5.2)', () => {
  it('shadowed-only spelling: filtered sourceEventSeqs and shadowed history seqs both equal the pre-replace span set exactly', () => {
    const pre = [
      makeUser(1, t('u1')),
      makeAssistant(2, t('a1')),
      makeUser(3, t('u2')),
      makeAssistant(4, t('a2')),
    ];
    // span = surface blocks b1..b2 of the pre-replace snapshot (seqs 2,3)
    const preSnap = snapshotOf(pre);
    const expected = new Set(preSnap.surfaceBlocks.slice(1, 3).flatMap((b) => b.seqs));
    expect(expected).toEqual(new Set([2, 3]));

    const ck = makeReplaceCheckpoint(5, 'c1', [2, 3], t('sum1'));
    const postSnap = snapshotOf([...pre, ck]);
    const nodeSeqs = new Set(postSnap.historyBlocks.flatMap((h) => h.seqs));

    const filteredSources = new Set((ck.sourceEventSeqs ?? []).filter((s) => nodeSeqs.has(s)));
    expect(filteredSources).toEqual(expected);
    const shadowedSeqs = new Set(
      postSnap.historyBlocks.filter((h) => h.shadowed).flatMap((h) => h.seqs),
    );
    expect(shadowedSeqs).toEqual(expected);
  });

  it('native spelling [txn seqs, ...shadowed]: filtered sourceEventSeqs and shadowed history seqs both equal the pre-replace span set exactly', () => {
    const pre = [
      makeUser(1, t('u1')),
      makeAssistant(2, t('a1')),
      makeUser(3, t('u2')),
    ];
    const preSnap = snapshotOf(pre);
    // span = surface blocks b0..b1 of the pre-replace snapshot (seqs 1,2)
    const expected = new Set(preSnap.surfaceBlocks.slice(0, 2).flatMap((b) => b.seqs));
    expect(expected).toEqual(new Set([1, 2]));

    const ck = makeReplaceCheckpoint(4, 'c1', [1, 2], t('sum1'), [90, 91, 1, 2]);
    const postSnap = snapshotOf([...pre, ck, makeAssistant(5, t('a2'))]);
    const nodeSeqs = new Set(postSnap.historyBlocks.flatMap((h) => h.seqs));

    // txn seqs 90/91 are not node seqs and drop out of the filter; the
    // checkpoint's own seq (4) is not in sourceEventSeqs and stays out
    const filteredSources = new Set((ck.sourceEventSeqs ?? []).filter((s) => nodeSeqs.has(s)));
    expect(filteredSources).toEqual(expected);
    const shadowedSeqs = new Set(
      postSnap.historyBlocks.filter((h) => h.shadowed).flatMap((h) => h.seqs),
    );
    expect(shadowedSeqs).toEqual(expected);
  });
});

describe('tier derivation (§5.4): checkpoint tier = 1 + max source history tier', () => {
  it('derives tier 1 for a checkpoint over originals, tier 2 when it re-compresses a checkpoint', () => {
    const snap = snapshotOf([
      makeUser(1, t('u1')),
      makeAssistant(2, t('a1')),
      makeReplaceCheckpoint(3, 'c1', [1, 2], t('sum1')),
      makeUser(4, t('u2')),
      makeReplaceCheckpoint(5, 'c2', [3, 4], t('sum2'), [90, 3, 4]),
    ]);

    const hCk1 = snap.historyBlocks.find((b) => b.seqs.includes(3));
    const hCk2 = snap.historyBlocks.find((b) => b.seqs.includes(5));
    expect(hCk1).toMatchObject({ kind: 'checkpoint', tier: 1 });
    // native-spelling extras (seq 90) map to no history block and are ignored
    expect(hCk2).toMatchObject({ kind: 'checkpoint', tier: 2 });
    expect(snap.surfaceBlocks).toEqual([
      // P2 §6.2/§6.3：来源含原生杂 seq 90（溯源忽略）、一代检查点 seq3 展开直达 h0/h1
      {
        id: 'b0', kind: 'checkpoint', seqs: [5], tokens: 2, tier: 2,
        sourceSeqs: [90, 3, 4],
        originHistoryIds: ['h0', 'h1', 'h3'],
      },
    ]);
  });

  it('keeps non-checkpoint blocks at tier 0 and an unsourced checkpoint at tier 1', () => {
    const snap = snapshotOf([
      makeUser(1, t('u1')),
      makeCheckpoint(2, 'c1', []),
    ]);

    expect(snap.historyBlocks.map((b) => b.tier)).toEqual([0, 1]);
    expect(snap.surfaceBlocks.map((b) => b.tier)).toEqual([0, 1]);
  });
});

describe('snapshot assembly: meter, route, lock, openTurn, generation', () => {
  it('carries meter (copied), route, lock, openTurn and generation from state', () => {
    const meter = { stepTokens: mintStepTokens(999), contextWindow: 50000 };
    const state = reduceEvents([
      makeTurnStart(1, 2),
      makeUser(2, t('u1')),
      makeUser(3, t('u2')),
      makeReplaceCheckpoint(4, 'c1', [2, 3], t('sum1')),
      makeCompactionStart(5, 'cX', 2),
    ]);
    const snap = buildSnapshot(state, meter, { provider: 'p1', model: 'm1' });
    meter.stepTokens = mintStepTokens(-1);

    expect(snap.meter).toEqual({ stepTokens: 999, contextWindow: 50000 });
    expect(snap.route).toEqual({ provider: 'p1', model: 'm1' });
    expect(snap.lock).toEqual({ active: { compactionId: 'cX', seq: 5 } });
    expect(snap.openTurn).toBe(2);
    expect(snap.generation).toBe(1);
  });

  it('omits route when not supplied and defaults meter without a window', () => {
    const snap = buildSnapshot(reduceEvents([makeUser(1, t('u1'))]), { stepTokens: mintStepTokens(2) });

    expect(snap.route).toBeUndefined();
    expect('route' in snap).toBe(false);
    expect(snap.meter).toEqual({ stepTokens: 2 });
    expect(snap.openTurn).toBeNull();
    expect(snap.generation).toBe(0);
  });

  it('surface stays positionally correct after a second replace over non-monotonic seqs', () => {
    const snap = snapshotOf([
      makeUser(1, t('u1')),
      makeUser(2, t('u2')),
      makeUser(3, t('u3')),
      makeUser(4, t('u4')),
      makeReplaceCheckpoint(5, 'c1', [2, 3], t('sum1')),
      makeReplaceCheckpoint(6, 'c2', [5, 4], t('sum2')),
    ]);

    expect(snap.surfaceBlocks.map((b) => b.seqs)).toEqual([[1], [6]]);
    expect(snap.historyBlocks.filter((b) => b.shadowed).flatMap((b) => b.seqs)).toEqual(
      expect.arrayContaining([2, 3, 4, 5]),
    );
    expect(snap.generation).toBe(2);
  });
});

/**
 * standing key 拷贝到 SurfaceBlock（standing 分级设计 §4.3.3，评审 B1）：
 * surfaceBlocks 原只拷 kind/seqs/tokens/tier 且快照深冻结——漏这步则派生点读不到
 * 任何 key，全部落 protect-all，功能静默不生效而测试可能假绿。
 */
describe('standing key 拷贝到 SurfaceBlock（§4.3.3）', () => {
  it('buildSnapshot 逐块拷贝 standingKey；非 standing 块不带该字段', () => {
    const snap = snapshotOf([
      makeUser(1, t('u1')),
      makeStanding(2, t('s1'), 'runtime-context:snapshot'),
      makeStanding(3, t('s2'), 'skill-catalog:catalog'),
      makeStanding(4, t('s3')),
    ]);
    expect(snap.surfaceBlocks.map((b) => b.standingKey)).toEqual([
      undefined,
      'runtime-context:snapshot',
      'skill-catalog:catalog',
      undefined,
    ]);
    expect('standingKey' in snap.surfaceBlocks[0]).toBe(false);
    expect('standingKey' in snap.surfaceBlocks[3]).toBe(false);
    // 快照冻结口径不变：块仍是冻结对象
    expect(Object.isFrozen(snap.surfaceBlocks[1])).toBe(true);
  });

  it('矩阵 7：快照侧 key 与 fold 侧逐块相等（堵「两处各拼一份」）', () => {
    const state = reduceEvents([
      makeSystem(0, t('sys')),
      makeStanding(1, t('s1'), 'runtime-context:snapshot'),
      makeUser(2, t('u1')),
      makeStanding(3, t('s2'), 'runtime-context:snapshot'),
      makeStanding(4, t('s3'), 'skill-catalog:catalog'),
      makeStanding(5, t('s4')),
    ]);
    const snap = buildSnapshot(state, { stepTokens: mintStepTokens(123) });
    const foldKeys = [...iterChunks(state.surfaceChunks)]
      .filter((n) => n.kind === 'standing')
      .map((n) => n.standingKey);
    const snapKeys = snap.surfaceBlocks
      .filter((b) => b.kind === 'standing')
      .map((b) => b.standingKey);
    expect(snapKeys).toEqual(foldKeys);
    expect(snapKeys).toEqual([
      'runtime-context:snapshot',
      'runtime-context:snapshot',
      'skill-catalog:catalog',
      undefined,
    ]);
  });
});

/**
 * P2 快照派生（spec §6.2/§6.3）：检查点块携带 retired/sourceSeqs/originHistoryIds；
 * 溯源传递展开直达原文层（中间检查点层不入集）；损坏来源不挂死、命中上限整字段省略。
 */
describe('P2 checkpoint derived fields & transitive origins (§6.2/§6.3)', () => {
  const threeGenerations = () => [
    makeSystem(0, t('sys')),
    makeUser(1, t('u1')),
    makeAssistant(2, t('a1')),
    makeUser(3, t('u2')),
    makeReplaceCheckpoint(5, 'strata:gen-a', [1], 'summary-a'),
    makeReplaceCheckpoint(6, 'strata:gen-b', [5], 'summary-b'),
    makeReplaceCheckpoint(7, 'strata:retire:gen-r', [6], 'retired checkpoint pointer'),
  ];

  it('retired pointer block: retired/sourceSeqs set, originHistoryIds reaches the original layer directly', () => {
    const snap = snapshotOf(threeGenerations());
    const pointer = snap.surfaceBlocks.find((b) => b.kind === 'checkpoint')!;
    expect(pointer.seqs).toEqual([7]);
    expect(pointer.retired).toBe(true);
    expect(pointer.sourceSeqs).toEqual([6]);
    // h0=user(seq1) 原文层；中间 h3/h4 检查点层与指针自身 h5 不入集
    expect(pointer.originHistoryIds).toEqual(['h0']);
    expect(Object.isFrozen(pointer.sourceSeqs)).toBe(true);
    expect(Object.isFrozen(pointer.originHistoryIds)).toBe(true);
  });

  it('non-retired checkpoint derives sourceSeqs/origin but no retired; non-checkpoint blocks carry none of the three', () => {
    const snap = snapshotOf([
      makeSystem(0, t('sys')),
      makeUser(1, t('u1')),
      makeAssistant(2, t('a1')),
      makeReplaceCheckpoint(5, 'strata:gen-a', [1, 2], 'summary-a'),
    ]);
    const ck = snap.surfaceBlocks.find((b) => b.kind === 'checkpoint')!;
    expect(ck.sourceSeqs).toEqual([1, 2]);
    expect(ck.originHistoryIds).toEqual(['h0', 'h1']);
    expect('retired' in ck).toBe(false);
    for (const b of snap.surfaceBlocks.filter((x) => x.kind !== 'checkpoint')) {
      expect('retired' in b).toBe(false);
      expect('sourceSeqs' in b).toBe(false);
      expect('originHistoryIds' in b).toBe(false);
    }
  });

  it('native-spelling stray source seqs (future/transaction seqs) are ignored, not fatal', () => {
    const snap = snapshotOf([
      makeSystem(0, t('sys')),
      makeUser(1, t('u1')),
      makeAssistant(2, t('a1')),
      makeReplaceCheckpoint(5, 'native-1', [1], 'summary', [1, 999, 998]),
    ]);
    const ck = snap.surfaceBlocks.find((b) => b.kind === 'checkpoint')!;
    expect(ck.sourceSeqs).toEqual([1, 999, 998]);
    expect(ck.originHistoryIds).toEqual(['h0']);
  });

  it('self-referential checkpoint sources do not hang; empty expansion omits originHistoryIds', () => {
    const snap = snapshotOf([
      makeSystem(0, t('sys')),
      makeUser(1, t('u1')),
      makeCheckpoint(8, 'c-self', [8]),
    ]);
    const ck = snap.surfaceBlocks.find((b) => b.kind === 'checkpoint')!;
    expect(ck.sourceSeqs).toEqual([8]);
    expect('originHistoryIds' in ck).toBe(false);
  });

  it('expandOriginHistoryIds: cap hit returns undefined (whole-field omission signal), never a truncated array', () => {
    const historyBlocks = [1, 2, 3].map((seq, i) => ({
      id: `h${i}` as const,
      kind: 'user' as const,
      seqs: [seq],
      tokens: 1,
      tier: 0,
      shadowed: false,
    }));
    expect(expandOriginHistoryIds([1, 2, 3], historyBlocks, {}, { maxSteps: 100, maxEntries: 100 }))
      .toEqual(['h0', 'h1', 'h2']);
    expect(expandOriginHistoryIds([1, 2, 3], historyBlocks, {}, { maxSteps: 100, maxEntries: 2 }))
      .toBeUndefined();
    expect(expandOriginHistoryIds([1, 2, 3], historyBlocks, {}, { maxSteps: 2, maxEntries: 100 }))
      .toBeUndefined();
    expect(expandOriginHistoryIds([], historyBlocks, {})).toEqual([]);
  });

  it('ledger kind survives the snapshot copy; rows without kind fabricate none', () => {
    const summary = (seq: number, id: string) => ({
      seq, type: 'compaction/summary' as const, compactionId: id, shadowedSeqs: [2], shadowedTokenCount: 3, text: '',
    });
    const withRetire = snapshotOf([
      makeSystem(0, t('sys')),
      makeUser(1, t('u1')),
      makeAssistant(2, t('a1')),
      makeCompactionStart(3, 'strata:retire:t1', 0),
      summary(4, 'strata:retire:t1'),
      makeReplaceCheckpoint(5, 'strata:retire:t1', [2], 'retired checkpoint pointer'),
      { seq: 6, type: 'compaction/end' as const, compactionId: 'strata:retire:t1', turn: 0, text: '' },
    ]);
    expect(withRetire.compressTransactions).toHaveLength(1);
    expect(withRetire.compressTransactions[0].kind).toBe('retire');
  });
});
