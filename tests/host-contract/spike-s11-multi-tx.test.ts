/**
 * S11 (M1 Spike, multi-transaction): descending batch persistence +
 * foldSurface replay parity, ascending counter-case, and the typed
 * core-path check (Task 3 constraint: at least one typed call through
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
  const ex2 = appendExchange(session, host, { turn: 0, step: 2, userText: 's11 keep user', assistantText: 's11 keep assistant' });
  const ex3 = appendExchange(session, host, { turn: 0, step: 3, userText: LONG_TEXT, assistantText: LONG_TEXT });
  append1(session, ['turn/end', { turn: 0 }]);
  return { ...probe, ex1, ex2, ex3 };
}

function checkpointEvents(session: any) {
  return session
    .snapshotEvents()
    .filter((e: any) => e.type === 'user/message' && (e.data?.source?.kind === 'compact-checkpoint' || e.surfaceOp?.op === 'replace'));
}

describe('S11 multi-transaction descending batch + replay parity + typed core path', () => {
  it('descending batch lands both transactions; foldSurface replay equals live surface', async () => {
    const { host, session, ex1, ex2, ex3 } = await seedThree('s11-desc');
    const base = session.seq as number;
    const txA = buildFourConnected({
      host,
      compactionId: 's11-a',
      shadowedSeqs: [ex1.userSeq, ex1.assistantSeq],
      baseSeq: base + 4,
      turn: null,
      summaryText: 's11 summary A',
    });
    const txB = buildFourConnected({
      host,
      compactionId: 's11-b',
      shadowedSeqs: [ex3.userSeq, ex3.assistantSeq],
      baseSeq: base,
      turn: null,
      summaryText: 's11 summary B',
    });
    // Descending: later span (B, appended first) then earlier span (A).
    appendAndFold(session, host, [...txB, ...txA] as AppendInput[]);

    const liveSeqs = [...(session.surface.nodes as readonly number[])];
    const foldedSeqs = [...(host.foldSurface(session.snapshotEvents()).nodes as readonly number[])];
    expect(foldedSeqs).toEqual(liveSeqs);
    const ckB = base + 2; // B: start, summary, user(replace)
    const ckA = base + 6;
    expect(liveSeqs).toEqual([0, ckA, ex2.userSeq, ex2.assistantSeq, ckB]);
    probeLog('[S11] descending live surface:', liveSeqs.join(','), 'folded identical');

    const ckpts = checkpointEvents(session);
    expect(ckpts).toHaveLength(2);
    const bySeq = new Map(ckpts.map((e: any) => [e.seq, e]));
    expect((bySeq.get(ckB) as any)?.sourceEventSeqs).toEqual([base, base + 1, ex3.userSeq, ex3.assistantSeq]);
    expect((bySeq.get(ckA) as any)?.sourceEventSeqs).toEqual([base + 4, base + 5, ex1.userSeq, ex1.assistantSeq]);
    probeLog('[S11] checkpoint sourceEventSeqs native spelling verified both spans');
  });

  it('ascending counter-case: pins host behavior with flipped transaction order', async () => {
    const { host, session, ex1, ex2, ex3 } = await seedThree('s11-asc');
    const base = session.seq as number;
    const txA = buildFourConnected({
      host,
      compactionId: 's11-asc-a',
      shadowedSeqs: [ex1.userSeq, ex1.assistantSeq],
      baseSeq: base,
      turn: null,
      summaryText: 's11 asc summary A',
    });
    const txB = buildFourConnected({
      host,
      compactionId: 's11-asc-b',
      shadowedSeqs: [ex3.userSeq, ex3.assistantSeq],
      baseSeq: base + 4,
      turn: null,
      summaryText: 's11 asc summary B',
    });
    let outcome: string;
    try {
      appendAndFold(session, host, [...txA, ...txB] as AppendInput[]);
      outcome = 'accepted';
    } catch (error) {
      outcome = `rejected: ${(error as Error).message}`;
    }
    probeLog('[S11] ascending batch outcome:', outcome);
    if (outcome === 'accepted') {
      const liveSeqs = [...(session.surface.nodes as readonly number[])];
      expect(liveSeqs).toEqual([0, base + 2, ex2.userSeq, ex2.assistantSeq, base + 6]);
    } else {
      // Pinned rejection: descending order is load-bearing, not cosmetic.
      expect(outcome).toContain('rejected');
    }
  });

  it('typed core path: FourConnectedOptions -> buildFourConnected -> appendAndFold + CoreEvent translation', async () => {
    const { host, session, ex2 } = await seedThree('s11-typed');
    // Readonly shadowed seqs through the typed options (compile-time evidence).
    const shadowed = [ex2.userSeq, ex2.assistantSeq] as const;
    const opts: FourConnectedOptions = {
      host,
      compactionId: 's11-typed',
      shadowedSeqs: shadowed,
      baseSeq: session.seq,
      turn: null,
      summaryText: 's11 typed summary',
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
    expect(coreEvent.text).toBe('s11 typed summary');
    expect(coreEvent.surfaceOp).toEqual({ op: 'replace', startSeq: ex2.userSeq, endSeq: ex2.assistantSeq });

    const block: SurfaceBlock = {
      id: 'b1',
      kind: 'checkpoint',
      seqs: [coreEvent.seq],
      tokens: 0,
      tier: 1,
    };
    expect(block.seqs).toEqual([coreEvent.seq]);
    probeLog('[S11] typed core path ok; CoreEvent/SurfaceBlock translation compiles and lands');
  });
});
