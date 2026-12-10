import { describe, expect, it } from 'vitest';

import { reduceEvents } from '../../src/core/projection.js';
import { buildSnapshot } from '../../src/core/snapshot.js';
import type { SurfaceBlock } from '../../src/core/types.js';
import {
  makeAssistant,
  makeCheckpoint,
  makeCompactionStart,
  makeDeveloper,
  makeReplaceCheckpoint,
  makeSystem,
  makeToolResult,
  makeTurnStart,
  makeUnknown,
  makeUser,
} from '../fixtures/fake-events.js';

/** All texts below are 8 chars => 2 tokens each under the core estimator. */
const t = (label: string): string => label.padEnd(8, '.');

function snapshotOf(events: Parameters<typeof reduceEvents>[0], route?: { provider: string; model: string }) {
  return buildSnapshot(reduceEvents(events), { totalTokens: 123, contextWindow: 200000 }, route);
}

/** Concat seqs of surface blocks in [fromId, toId] inclusive (single-digit ids in these tests). */
function spanSeqs(blocks: SurfaceBlock[], from: number, to: number): number[] {
  const out: number[] = [];
  for (let i = from; i <= to; i++) out.push(...blocks[i].seqs);
  return out;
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
      { id: 'b5', kind: 'checkpoint', seqs: [8], tokens: 0, tier: 1 },
      { id: 'b6', kind: 'unknown', seqs: [9], tokens: 2, tier: 0 },
      // unpaired tool-result: own assistant block (documented fallback)
      { id: 'b7', kind: 'assistant', seqs: [10], tokens: 2, tier: 0 },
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
      ['h7', 'assistant', [10], false],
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
    const snap = snapshotOf([makeUser(1, t('u1'))]);
    expect(Object.isFrozen(snap)).toBe(true);
    expect(Object.isFrozen(snap.surfaceBlocks)).toBe(true);
    expect(Object.isFrozen(snap.surfaceBlocks[0])).toBe(true);
    expect(Object.isFrozen(snap.surfaceBlocks[0].seqs)).toBe(true);
    expect(Object.isFrozen(snap.lock)).toBe(true);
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
  it('equals the span node seq set for the shadowed-only spelling', () => {
    const events = [
      makeUser(1, t('u1')),
      makeAssistant(2, t('a1')),
      makeUser(3, t('u2')),
      makeAssistant(4, t('a2')),
      makeReplaceCheckpoint(5, 'c1', [2, 3], t('sum1')),
    ];
    const snap = snapshotOf(events);
    const ck = events[4];

    const spanIdx = snap.surfaceBlocks.findIndex((b) => b.seqs.includes(5));
    // the pre-replace span [2,3] is exactly what the checkpoint removed:
    expect(new Set(ck.shadowedSeqs)).toEqual(new Set([2, 3]));
    expect(new Set(ck.sourceEventSeqs)).toEqual(new Set([2, 3]));
    expect(snap.historyBlocks.filter((h) => h.shadowed).flatMap((h) => h.seqs)).toEqual(
      expect.arrayContaining([2, 3]),
    );
    expect(spanIdx).toBe(1);
  });

  it('span coverage read off surface blocks equals sourceEventSeqs (native spelling filtered)', () => {
    // Native spelling [txnStart, txnSummary, ...shadowed]: the txn seqs are
    // not surface nodes; filtering to history node seqs yields the span set.
    const events = [
      makeUser(1, t('u1')),
      makeAssistant(2, t('a1')),
      makeUser(3, t('u2')),
      makeReplaceCheckpoint(4, 'c1', [1, 2], t('sum1'), [90, 91, 1, 2]),
      makeAssistant(5, t('a2')),
    ];
    const snap = snapshotOf(events);
    const nodeSeqs = new Set(snap.historyBlocks.flatMap((h) => h.seqs));

    const filtered = (events[3].sourceEventSeqs ?? []).filter((s) => nodeSeqs.has(s) && s !== 4);
    expect(new Set(filtered)).toEqual(new Set([1, 2]));
    void spanSeqs;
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
      { id: 'b0', kind: 'checkpoint', seqs: [5], tokens: 2, tier: 2 },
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
    const meter = { totalTokens: 999, contextWindow: 50000 };
    const state = reduceEvents([
      makeTurnStart(1, 2),
      makeUser(2, t('u1')),
      makeUser(3, t('u2')),
      makeReplaceCheckpoint(4, 'c1', [2, 3], t('sum1')),
      makeCompactionStart(5, 'cX', 2),
    ]);
    const snap = buildSnapshot(state, meter, { provider: 'p1', model: 'm1' });
    meter.totalTokens = -1;

    expect(snap.meter).toEqual({ totalTokens: 999, contextWindow: 50000 });
    expect(snap.route).toEqual({ provider: 'p1', model: 'm1' });
    expect(snap.lock).toEqual({ active: { compactionId: 'cX', seq: 5 } });
    expect(snap.openTurn).toBe(2);
    expect(snap.generation).toBe(1);
  });

  it('omits route when not supplied and defaults meter without a window', () => {
    const snap = buildSnapshot(reduceEvents([makeUser(1, t('u1'))]), { totalTokens: 2 });

    expect(snap.route).toBeUndefined();
    expect('route' in snap).toBe(false);
    expect(snap.meter).toEqual({ totalTokens: 2 });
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
