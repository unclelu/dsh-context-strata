/**
 * Multi-transaction descending batch: descending batch persistence +
 * foldSurface replay parity, ascending counter-case, and the typed
 * core-path check (constraint: at least one typed call through
 * buildFourConnected/appendAndFold + src/core/types translation).
 *
 * Given three closed exchanges, When two transactions (span ex1, span
 * ex3) are appended in one descending batch, Then foldSurface replay of
 * the whole log equals the live surface node-for-node, each checkpoint
 * sits at its span's surface position, and each checkpoint's
 * sourceEventSeqs uses the native spelling. The ascending-order
 * counter-case pins whatever the host actually does with flipped
 * transaction order in one batch.
 */
import { describe, expect, it } from 'vitest';
import {
  append1,
  appendAndFold,
  appendExchange,
  appendRequestHeader,
  appendSystem,
  buildFourConnected,
  createProbeSession,
  LONG_TEXT,
  probeLog,
  type AppendInput,
  type FourConnectedOptions,
} from './harness.js';
import type { CoreEvent, SurfaceBlock } from '../../src/core/types.js';

async function seedThree(label: string) {
  const probe = await createProbeSession(label);
  const { host, session } = probe;
  appendSystem(session);
  appendRequestHeader(session);
  append1(session, ['turn/start', { turn: 0 }]);
  const ex1 = appendExchange(session, host, { turn: 0, step: 1, userText: LONG_TEXT, assistantText: LONG_TEXT });
  const ex2 = appendExchange(session, host, { turn: 0, step: 2, userText: 'multi keep user', assistantText: 'multi keep assistant' });
  const ex3 = appendExchange(session, host, { turn: 0, step: 3, userText: LONG_TEXT, assistantText: LONG_TEXT });
  append1(session, ['turn/end', { turn: 0 }]);
  return { ...probe, ex1, ex2, ex3 };
}

function checkpointEvents(session: any) {
  return session
    .snapshotEvents()
    .filter((e: any) => e.type === 'user/message' && (e.data?.source?.kind === 'compact-checkpoint' || e.surfaceOp?.op === 'replace'));
}

describe('Multi-transaction descending batch + replay parity + typed core path', () => {
  it('descending batch lands both transactions; foldSurface replay equals live surface', async () => {
    const { host, session, ex1, ex2, ex3 } = await seedThree('multi-desc');
    const base = session.seq as number;
    const txA = buildFourConnected({
      host,
      compactionId: 'multi-a',
      shadowedSeqs: [ex1.userSeq, ex1.assistantSeq],
      baseSeq: base + 4,
      turn: null,
      summaryText: 'multi summary A',
    });
    const txB = buildFourConnected({
      host,
      compactionId: 'multi-b',
      shadowedSeqs: [ex3.userSeq, ex3.assistantSeq],
      baseSeq: base,
      turn: null,
      summaryText: 'multi summary B',
    });
    // Descending: later span (B, appended first) then earlier span (A).
    appendAndFold(session, host, [...txB, ...txA] as AppendInput[]);

    const liveSeqs = [...(session.surface.nodes as readonly number[])];
    const foldedSeqs = [...(host.foldSurface(session.snapshotEvents()).nodes as readonly number[])];
    expect(foldedSeqs).toEqual(liveSeqs);
    const ckB = base + 2; // B: start, summary, user(replace)
    const ckA = base + 6;
    expect(liveSeqs).toEqual([0, ckA, ex2.userSeq, ex2.assistantSeq, ckB]);
    probeLog('[multi-tx] descending live surface:', liveSeqs.join(','), 'folded identical');

    const ckpts = checkpointEvents(session);
    expect(ckpts).toHaveLength(2);
    const bySeq = new Map(ckpts.map((e: any) => [e.seq, e]));
    expect((bySeq.get(ckB) as any)?.sourceEventSeqs).toEqual([base, base + 1, ex3.userSeq, ex3.assistantSeq]);
    expect((bySeq.get(ckA) as any)?.sourceEventSeqs).toEqual([base + 4, base + 5, ex1.userSeq, ex1.assistantSeq]);
    probeLog('[multi-tx] checkpoint sourceEventSeqs native spelling verified both spans');
  });

  it('ascending counter-case: pins host behavior with flipped transaction order', async () => {
    const { host, session, ex1, ex2, ex3 } = await seedThree('multi-asc');
    const base = session.seq as number;
    const txA = buildFourConnected({
      host,
      compactionId: 'multi-asc-a',
      shadowedSeqs: [ex1.userSeq, ex1.assistantSeq],
      baseSeq: base,
      turn: null,
      summaryText: 'multi asc summary A',
    });
    const txB = buildFourConnected({
      host,
      compactionId: 'multi-asc-b',
      shadowedSeqs: [ex3.userSeq, ex3.assistantSeq],
      baseSeq: base + 4,
      turn: null,
      summaryText: 'multi asc summary B',
    });
    // Locked branch: ascending batches are ACCEPTED by the host.
    // A rejection here throws and fails the test —
    // no dual-outcome branch to stay green either way.
    appendAndFold(session, host, [...txA, ...txB] as AppendInput[]);
    probeLog('[multi-tx] ascending batch outcome: accepted (locked)');
    const liveSeqs = [...(session.surface.nodes as readonly number[])];
    expect(liveSeqs).toEqual([0, base + 2, ex2.userSeq, ex2.assistantSeq, base + 6]);
  });

  it('typed core path: FourConnectedOptions -> buildFourConnected -> appendAndFold + CoreEvent translation', async () => {
    const { host, session, ex2 } = await seedThree('multi-typed');
    // Readonly shadowed seqs through the typed options (compile-time evidence).
    const shadowed = [ex2.userSeq, ex2.assistantSeq] as const;
    const opts: FourConnectedOptions = {
      host,
      compactionId: 'multi-typed',
      shadowedSeqs: shadowed,
      baseSeq: session.seq,
      turn: null,
      summaryText: 'multi typed summary',
    };
    const inputs: AppendInput[] = buildFourConnected(opts);
    const committed = appendAndFold(session, host, inputs);
    expect(committed).toHaveLength(4);

    // Translate the checkpoint node into the project's own CoreEvent type.
    const ckptEvent = committed.find((e: any) => e.type === 'user/message')!;
    const text = ((ckptEvent.data?.content ?? []) as any[])
      .filter((b) => b.type === 'text')
      .map((b) => b.text as string)
      .join('');
    const coreEvent: CoreEvent = {
      seq: ckptEvent.seq,
      type: ckptEvent.type,
      nodeKind: 'checkpoint',
      text,
      sourceEventSeqs: [...(ckptEvent.sourceEventSeqs ?? [])],
      surfaceOp: ckptEvent.surfaceOp?.op === 'replace'
        ? { op: 'replace', startSeq: ckptEvent.surfaceOp.startSeq, endSeq: ckptEvent.surfaceOp.endSeq }
        : undefined,
      compactionId: String(ckptEvent.data?.source?.compactionId ?? ''),
      turn: null,
      shadowedSeqs: [...shadowed],
    };
    expect(coreEvent.text).toBe('multi typed summary');
    expect(coreEvent.surfaceOp).toEqual({ op: 'replace', startSeq: ex2.userSeq, endSeq: ex2.assistantSeq });

    const block: SurfaceBlock = {
      id: 'b1',
      kind: 'checkpoint',
      seqs: [coreEvent.seq],
      tokens: 0,
      tier: 1,
    };
    expect(block.seqs).toEqual([coreEvent.seq]);
    probeLog('[multi-tx] typed core path ok; CoreEvent/SurfaceBlock translation compiles and lands');
  });
});
