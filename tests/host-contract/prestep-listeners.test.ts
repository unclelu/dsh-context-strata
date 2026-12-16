/**
 * Dual-listener coexistence: agent/pre-step listener order vs native
 * auto-compaction (dsh-compaction-basic, auto:true, tiny thresholds,
 * NATIVE summarize path against the fake llm — zero model calls).
 *
 * Drive: turn 1 closes with one long reply; turn 2's first pre-step is
 * the moment native auto-compaction can act on the closed turn-1 range.
 * Two marker listeners FIRST/SECOND on agent.ctx record surface
 * replaceGeneration at entry. Scenario A mounts the native engine
 * BETWEEN FIRST and SECOND; scenario B mounts it BEFORE both. Then:
 *  - A: at turn2/step1, SECOND must already see the native compaction applied
 *    (generation bumped between FIRST and SECOND entries) — registration order
 *    governs the waterfall, and any seq list FIRST built this step is stale;
 *  - B: both markers see the post-compaction generation — the same
 *    listeners, flipped result.
 * The stale-list assertion mirrors the reference-freshness design: a snapshot generation
 * captured pre-compaction must not be acted on after the fact.
 */
import { describe, expect, it } from 'vitest';
import {
  createAgentStack,
  loadHost,
  loadHostModule,
  LONG_TEXT,
  probeLog,
  type HostBundle,
} from './harness.js';

async function* textStream(text: string): AsyncGenerator<any> {
  yield { type: 'block-start', index: 0, blockType: 'text' };
  yield { type: 'text-delta', index: 0, text };
  yield { type: 'block-end', index: 0, block: { type: 'text', text } };
  yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } };
  yield { type: 'finish', reason: { kind: 'stop' } };
}

interface PreStepRecord {
  tag: string;
  turn: number | undefined;
  step: number;
  generation: number;
  seq: number;
  compactions: number;
  surfaceSeqs: number[];
}

async function runScenario(host: HostBundle, order: 'probe-first' | 'engine-first') {
  const stack = await createAgentStack(host, {
    label: `dual-${order}`,
    genForCall: (callNo, options) => {
      // Native summarize path (purpose compaction) gets a short summary so
      // the shrink guard stays satisfied; turn-1 reply is long so the
      // surface crosses the tiny native threshold by turn 2.
      if (options.purpose === 'compaction') return textStream('dual native summary');
      if (callNo === 1) return textStream(LONG_TEXT.repeat(8));
      return undefined;
    },
  });
  const { ctx, agent } = stack;
  const records: PreStepRecord[] = [];
  const listener = (tag: string) => async (payload: any, next: any) => {
    records.push({
      tag,
      turn: payload.turn,
      step: payload.step,
      generation: agent.session.surface.replaceGeneration,
      seq: agent.session.seq,
      compactions: agent.session.snapshotEvents().filter((e: any) => e.type === 'compaction/start').length,
      surfaceSeqs: [...(agent.session.surface.nodes as readonly number[])],
    });
    return next(payload);
  };
  const mountEngine = async () => {
    const basicMod = await loadHostModule('dsh-compaction-basic/lib/index.js');
    await agent.ctx.plugin(basicMod.BasicCompactionEngine, {
      auto: true,
      thresholdRatio: 0.002,
      retainRatio: 0.001,
      headroomTokens: 1,
      maxTokens: 100_000,
    });
  };
  try {
    if (order === 'probe-first') {
      agent.ctx.on('agent/pre-step', listener('FIRST'));
      await mountEngine();
      agent.ctx.on('agent/pre-step', listener('SECOND'));
    } else {
      await mountEngine();
      agent.ctx.on('agent/pre-step', listener('FIRST'));
      agent.ctx.on('agent/pre-step', listener('SECOND'));
    }
    // Turn-1 user must be long too: with retainRatio tail-protection the
    // eligible range is [turn1 user] alone once the long assistant reply
    // is retained — a short user node trips the native shrink guard
    // (probe-verified: "summary is not smaller ... 107 >= 11", self-closed).
    await agent.followup(
      host.createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: LONG_TEXT.repeat(2) }] }),
    );
    await agent.whenIdle();
    const seqAfterTurn1 = agent.session.seq as number;
    await agent.followup(
      host.createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'go dual turn2' }] }),
    );
    await agent.whenIdle();
    const events = agent.session.snapshotEvents();
    const finalGeneration = agent.session.surface.replaceGeneration;
    const finalNodes = [...(agent.session.surface.nodes as readonly number[])];
    return { records, events, seqAfterTurn1, finalGeneration, finalNodes, dispose: stack.dispose };
  } catch (error) {
    await stack.dispose();
    throw error;
  }
}

describe('Dual-listener pre-step order vs native auto-compaction', () => {
  it('A: engine between markers — SECOND sees the compaction FIRST missed (registration order governs)', async () => {
    const host = await loadHost();
    const { records, events, seqAfterTurn1, finalGeneration, finalNodes, dispose } = await runScenario(host, 'probe-first');
    try {
      probeLog('[dual-listener-A] records:', JSON.stringify(records), 'finalGeneration:', finalGeneration, 'finalNodes:', finalNodes.join(','));
      probeLog('[dual-listener-A] events:', events.map((e: any) => `${e.seq}:${e.type}`).join(' '));
      const nativeStarts = events.filter((e: any) => e.type === 'compaction/start');
      expect(nativeStarts.length).toBeGreaterThanOrEqual(1);
      const atTurn2 = records.filter((r) => r.seq > seqAfterTurn1 && r.step === 1);
      const p1 = atTurn2.find((r) => r.tag === 'FIRST');
      const p2 = atTurn2.find((r) => r.tag === 'SECOND');
      expect(p1).toBeDefined();
      expect(p2).toBeDefined();
      // Native compaction's durable start landed between FIRST and SECOND at
      // turn2/step1 (seq + compaction-count witnesses).
      expect(p1!.compactions).toBe(0);
      expect(p2!.compactions).toBeGreaterThan(p1!.compactions);
      expect(p2!.seq).toBeGreaterThan(p1!.seq);
      // Locked behavior (observed + asserted): SECOND's entry already sees
      // the POST-compaction surface — the native listener awaits the whole
      // transaction before next(), so generation has advanced AND the
      // checkpoint node is in SECOND's surface seq list (and shadowed nodes
      // are gone from it). There is no live-surface lag to key on.
      expect(p2!.generation).toBeGreaterThan(p1!.generation);
      const checkpointSeqs = events
        .filter((e: any) => e.type === 'user/message' && e.surfaceOp?.op === 'replace')
        .map((e: any) => e.seq as number);
      expect(checkpointSeqs.length).toBeGreaterThanOrEqual(1);
      for (const s of checkpointSeqs) {
        expect(p2!.surfaceSeqs).toContain(s);
        expect(p1!.surfaceSeqs).not.toContain(s);
      }
      // The replace landed by turn end.
      expect(finalGeneration).toBeGreaterThan(0);
      expect(finalNodes).not.toContain(p1!.surfaceSeqs.find((s) => s !== 4));
      // Reference-freshness mirror: FIRST's turn-2 seq list overlaps the shadowed set (observed).
      // "Acting on the stale list would mis-compress" is a design inference
      // from this overlap, not a directly observed mis-compression.
      const shadowed = new Set(
        events.filter((e: any) => e.type === 'compaction/summary').flatMap((e: any) => e.data.shadowedSeqs ?? []),
      );
      const staleHit = p1!.surfaceSeqs.some((s) => shadowed.has(s));
      expect(staleHit).toBe(true);
      for (const s of shadowed) {
        expect(p2!.surfaceSeqs).not.toContain(s);
      }
      probeLog('[dual-listener-A] engine between markers: start landed FIRST→SECOND; FIRST list stale (shadowed overlap)');
    } finally {
      await dispose();
    }
  });

  it('B: engine before markers — both markers see post-compaction generation at turn2/step1', async () => {
    const host = await loadHost();
    const { records, events, seqAfterTurn1, finalGeneration, dispose } = await runScenario(host, 'engine-first');
    try {
      probeLog('[dual-listener-B] records:', JSON.stringify(records), 'finalGeneration:', finalGeneration);
      const nativeStarts = events.filter((e: any) => e.type === 'compaction/start');
      expect(nativeStarts.length).toBeGreaterThanOrEqual(1);
      const atTurn2 = records.filter((r) => r.seq > seqAfterTurn1 && r.step === 1);
      const p1 = atTurn2.find((r) => r.tag === 'FIRST');
      const p2 = atTurn2.find((r) => r.tag === 'SECOND');
      expect(p1).toBeDefined();
      expect(p2).toBeDefined();
      // Compaction start already durable before FIRST entered at turn2/step1…
      expect(p1!.compactions).toBeGreaterThanOrEqual(1);
      // …and nothing appends between FIRST and SECOND (engine already ran).
      expect(p2!.seq).toBe(p1!.seq);
      expect(p2!.compactions).toBe(p1!.compactions);
      // Locked behavior: FIRST already enters post-compaction (generation
      // advanced, checkpoint node in its surface seq list); SECOND sees the
      // identical post-compaction surface.
      expect(p1!.generation).toBeGreaterThan(0);
      expect(p2!.generation).toBe(p1!.generation);
      expect(p2!.surfaceSeqs).toEqual(p1!.surfaceSeqs);
      const checkpointSeqs = events
        .filter((e: any) => e.type === 'user/message' && e.surfaceOp?.op === 'replace')
        .map((e: any) => e.seq as number);
      expect(checkpointSeqs.length).toBeGreaterThanOrEqual(1);
      for (const s of checkpointSeqs) {
        expect(p1!.surfaceSeqs).toContain(s);
      }
      expect(finalGeneration).toBeGreaterThan(0);
      probeLog('[dual-listener-B] engine first: FIRST/SECOND both post-start; order flip confirmed');
    } finally {
      await dispose();
    }
  });
});
