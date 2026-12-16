/**
 * Direct-write transaction channel.
 * Then: one append batch carries the four-connected transaction
 * all-or-nothing; a second transaction's position validation passes in the
 * same batch; foldSurface(appended log) reproduces the live surface.
 */
import { describe, expect, it } from 'vitest';
import {
  appendAndFold,
  appendExchange,
  appendOurTransaction,
  appendSystem,
  buildFourConnected,
  createProbeSession,
  LONG_TEXT,
  seqOf,
} from './harness.js';

describe('Direct-write four-connected transaction', () => {
  it('single range: batch commits, checkpoint replaces shadowed span, fold matches', async () => {
    const { host, session } = await createProbeSession('channel-single');
    appendSystem(session);
    const header = appendAndFold(session, host, [
      'request/header',
      { header: { config: { provider: 'probe-provider', model: 'probe-model' } }, reason: 'initial' },
    ])[0];
    expect(seqOf(header)).toBe(1);
    appendAndFold(session, host, ['turn/start', { turn: 0 }]);
    const ex1 = appendExchange(session, host, { turn: 0, step: 0, userText: LONG_TEXT, assistantText: LONG_TEXT });
    const ex2 = appendExchange(session, host, { turn: 0, step: 1, userText: 'second question', assistantText: 'second answer' });
    appendAndFold(session, host, ['turn/end', { turn: 0, reason: { kind: 'completed' } }]);

    const committed = appendOurTransaction(session, host, {
      compactionId: 'probe-forged-cid',
      shadowedSeqs: [ex1.userSeq, ex1.assistantSeq],
      turn: null,
      summaryText: 'summary of first exchange',
      shadowedTokenCount: 321,
    });

    // four consecutive seqs, forged compactionId accepted verbatim by Session.append
    expect(committed.map(seqOf)).toEqual([
      committed[0].seq, committed[0].seq + 1, committed[0].seq + 2, committed[0].seq + 3,
    ]);
    expect(String(committed[0].data.compactionId)).toBe('probe-forged-cid');
    expect(committed[0].data.turn).toBeNull();

    // compaction/summary payload carries the full native field set
    const summaryData = committed[1].data;
    expect(summaryData.shadowedSeqs).toEqual([ex1.userSeq, ex1.assistantSeq]);
    expect(summaryData.shadowedRange).toEqual({ start: ex1.userSeq, end: ex1.assistantSeq });
    expect(summaryData.shadowedTokenCount).toBe(321);
    expect(summaryData.provider).toBe('probe-provider');
    expect(summaryData.model).toBe('probe-model');

    // checkpoint user/message is recognized by the native predicate
    const checkpoint = committed[2];
    expect(host.isCompactCheckpointSource(checkpoint.data.source)).toBe(true);
    expect(String(checkpoint.data.source.compactionId)).toBe('probe-forged-cid');

    // surface: shadowed gone, checkpoint in place, later exchange untouched
    expect([...session.surface.nodes]).toEqual([0, seqOf(checkpoint), ex2.userSeq, ex2.assistantSeq]);
    const texts = session.deriveMessages().map((m: any) => JSON.stringify(m.content));
    expect(texts.some((t: string) => t.includes('summary of first exchange'))).toBe(true);
    expect(texts.some((t: string) => t.includes('second answer'))).toBe(true);

    // fold replay reproduces live surface incl. replacement record
    const folded = host.foldSurface(session.snapshotEvents());
    expect(folded.nodes).toEqual([...session.surface.nodes]);
    expect(folded.replacements).toEqual([{
      seq: seqOf(checkpoint),
      start: ex1.userSeq,
      end: ex1.assistantSeq,
      shadowedSeqs: [ex1.userSeq, ex1.assistantSeq],
    }]);
  });

  it('shadowed-only sourceEventSeqs variant is also accepted by Session validation', async () => {
    const { host, session } = await createProbeSession('channel-shadowed-only');
    appendSystem(session);
    appendAndFold(session, host, ['turn/start', { turn: 0 }]);
    const ex = appendExchange(session, host, { turn: 0, step: 0, userText: 'q one', assistantText: 'a one' });
    const committed = appendOurTransaction(session, host, {
      compactionId: 'probe-shadowed-b',
      shadowedSeqs: [ex.userSeq, ex.assistantSeq],
      turn: 0,
      summaryText: 'shadowed-b summary',
      variant: 'shadowed-only',
    });
    // sourceEventSeqs on the committed event carries only the shadowed seqs
    expect(committed[2].sourceEventSeqs).toEqual([ex.userSeq, ex.assistantSeq]);
    expect([...session.surface.nodes]).toEqual([0, seqOf(committed[2])]);
  });

  it('two transactions in ONE batch (descending ranges): second position validation passes', async () => {
    const { host, session } = await createProbeSession('channel-double');
    appendSystem(session);
    appendAndFold(session, host, ['turn/start', { turn: 0 }]);
    const ex1 = appendExchange(session, host, { turn: 0, step: 0, userText: 'first q text', assistantText: 'first a text' });
    const ex2 = appendExchange(session, host, { turn: 0, step: 1, userText: 'second q text', assistantText: 'second a text' });
    appendAndFold(session, host, ['turn/end', { turn: 0, reason: { kind: 'completed' } }]);

    const base = session.seq;
    const laterTx = buildFourConnected({
      host,
      compactionId: 'probe-later',
      shadowedSeqs: [ex2.userSeq, ex2.assistantSeq],
      baseSeq: base,
      turn: null,
      summaryText: 'later summary',
    });
    const earlierTx = buildFourConnected({
      host,
      compactionId: 'probe-earlier',
      shadowedSeqs: [ex1.userSeq, ex1.assistantSeq],
      baseSeq: base + 4,
      turn: null,
      summaryText: 'earlier summary',
    });
    const committed = appendAndFold(session, host, [...laterTx, ...earlierTx]);
    expect(committed).toHaveLength(8);
    const laterCheckpointSeq = seqOf(committed[2]);
    const earlierCheckpointSeq = seqOf(committed[6]);
    expect([...session.surface.nodes]).toEqual([0, earlierCheckpointSeq, laterCheckpointSeq]);
    const folded = host.foldSurface(session.snapshotEvents());
    expect(folded.nodes).toEqual([...session.surface.nodes]);
    expect(folded.replacements).toHaveLength(2);
  });

  it('all-or-nothing: an invalid second input rolls back the whole batch', async () => {
    const { host, session } = await createProbeSession('channel-rollback');
    appendSystem(session);
    appendAndFold(session, host, ['turn/start', { turn: 0 }]);
    const ex = appendExchange(session, host, { turn: 0, step: 0, userText: 'q', assistantText: 'a' });
    const seqBefore = session.seq;
    const surfaceBefore = [...session.surface.nodes];

    expect(() => session.append([
      ['compaction/start', { compactionId: host.CompactionId('probe-rollback'), turn: 0 }],
      ['user/message',
        host.createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: 'bogus' }],
        }),
        { surfaceOp: { op: 'replace', startSeq: 9999, endSeq: 9999 }, sourceEventSeqs: [9999] },
      ],
    ])).toThrow();

    expect(session.seq).toBe(seqBefore);
    expect([...session.surface.nodes]).toEqual(surfaceBefore);
    expect(session.snapshotEvents().some((e: any) => e.type === 'compaction/start')).toBe(false);
    expect(ex.userSeq).toBeGreaterThan(0);
  });
});
