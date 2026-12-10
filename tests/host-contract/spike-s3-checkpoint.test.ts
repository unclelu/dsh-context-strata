/**
 * S3 — our checkpoint under native cross-compaction.
 * §13.2 Then: a checkpoint written by our direct-write transaction is
 * successfully shadowed by native BasicCompactionEngine.compactRegion
 * (stubbed summarizer — zero real model calls).
 */
import { describe, expect, it } from 'vitest';
import {
  appendAndFold,
  appendExchange,
  appendOurTransaction,
  appendRequestHeader,
  appendSystem,
  createProbeEngine,
  createProbeSession,
  LONG_TEXT,
  PROBE_MODEL,
  PROBE_PROVIDER,
  seqOf,
} from './harness.js';

describe('S3 native compactRegion across our checkpoint', () => {
  it('shadows our checkpoint node and records a native transaction', async () => {
    const { host, session } = await createProbeSession('s3-cross');
    appendSystem(session);
    appendRequestHeader(session);
    appendAndFold(session, host, ['turn/start', { turn: 0 }]);
    const ex1 = appendExchange(session, host, { turn: 0, step: 0, userText: LONG_TEXT, assistantText: LONG_TEXT });

    const ours = appendOurTransaction(session, host, {
      compactionId: 'probe-s3-ours',
      shadowedSeqs: [ex1.userSeq, ex1.assistantSeq],
      turn: 0,
      summaryText: 'our strata summary',
    });
    const ourCheckpointSeq = seqOf(ours[2]);
    expect(host.isCompactCheckpointSource(ours[2].data.source)).toBe(true);

    const ex2 = appendExchange(session, host, { turn: 0, step: 1, userText: LONG_TEXT + ' U2', assistantText: LONG_TEXT + ' A2' });
    const seqBeforeNative = session.seq;
    expect([...session.surface.nodes]).toEqual([0, ourCheckpointSeq, ex2.userSeq, ex2.assistantSeq]);

    const { engine, summarizeCalls } = await createProbeEngine(host, {
      config: { thresholdRatio: 0.8, headroomTokens: 1024, retainTokens: 10 },
    });
    const agent = { session, options: { provider: PROBE_PROVIDER, model: PROBE_MODEL } };
    const result = await engine.compactRegion(ourCheckpointSeq, ex2.assistantSeq, agent, undefined);

    // native summarizer stub was really invoked (prepared span fed to summarize)
    expect(summarizeCalls.length).toBeGreaterThan(0);

    // result spans our checkpoint; native cid is a fresh UUID (region.ts randomUUID mint)
    expect(result.shadowedSeqs).toContain(ourCheckpointSeq);
    expect(result.shadowedSeqs).toContain(ex2.userSeq);
    expect(result.shadowedRange).toEqual({ start: ourCheckpointSeq, end: ex2.assistantSeq });
    expect(String(result.compactionId)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(String(result.compactionId)).not.toBe('probe-s3-ours');

    // exactly one native transaction appended after our transaction, contiguous
    const appended = session.snapshotEvents().slice(seqBeforeNative);
    expect(appended.map((e: any) => e.type)).toEqual([
      'compaction/start', 'compaction/summary', 'user/message', 'compaction/end',
    ]);
    expect(seqOf(appended[0])).toBe(result.startSeq);
    expect(seqOf(appended[1])).toBe(result.summarySeq);
    expect(seqOf(appended[2])).toBe(result.summarySeq + 1);

    // native checkpoint source carries the NATIVE cid, still kind=compact-checkpoint
    const nativeSource = appended[2].data.source;
    expect(host.isCompactCheckpointSource(nativeSource)).toBe(true);
    expect(String(nativeSource.compactionId)).toBe(String(result.compactionId));

    // our checkpoint node is gone from the surface; summary stands at the head
    expect([...session.surface.nodes]).toEqual([0, seqOf(appended[2])]);
    expect(session.deriveMessages().some((m: any) => JSON.stringify(m.content).includes('probe native summary'))).toBe(true);

    // fold replay still agrees after the cross-compaction
    const folded = host.foldSurface(session.snapshotEvents());
    expect(folded.nodes).toEqual([...session.surface.nodes]);
  });
});
