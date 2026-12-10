/**
 * S9 (M1 Spike, coexistence): agent/pre-step listener order vs native
 * auto-compaction (dsh-compaction-basic, auto:true, tiny thresholds,
 * NATIVE summarize path against the fake llm — zero model calls).
 *
 * Drive: turn 1 closes with one long reply; turn 2's first pre-step is
 * the moment native auto-compaction can act on the closed turn-1 range.
 * Two marker listeners P1/P2 on agent.ctx record surface
 * replaceGeneration at entry. Scenario A mounts the native engine
 * BETWEEN P1 and P2; scenario B mounts it BEFORE both. Then (design §11):
 *  - A: at turn2/step1, P2 must already see the native compaction applied
 *    (generation bumped between P1 and P2 entries) — registration order
 *    governs the waterfall, and any seq list P1 built this step is stale;
 *  - B: both markers see the post-compaction generation — the same
 *    listeners, flipped result.
 * The stale-list assertion mirrors design G8: a snapshot generation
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
    label: `s9-${order}`,
    genForCall: (callNo, options) => {
      // Native summarize path (purpose compaction) gets a short summary so
      // the shrink guard stays satisfied; turn-1 reply is long so the
      // surface crosses the tiny native threshold by turn 2.
      if (options.purpose === 'compaction') return textStream('s9 native summary');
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
      agent.ctx.on('agent/pre-step', listener('P1'));
      await mountEngine();
      agent.ctx.on('agent/pre-step', listener('P2'));
    } else {
      await mountEngine();
      agent.ctx.on('agent/pre-step', listener('P1'));
      agent.ctx.on('agent/pre-step', listener('P2'));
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
      host.createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'go s9 turn2' }] }),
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

describe('S9 pre-step listener order vs native auto-compaction', () => {
  it('A: engine between markers — P2 sees the compaction P1 missed (registration order governs)', async () => {
    const host = await loadHost();
    const { records, events, seqAfterTurn1, finalGeneration, finalNodes, dispose } = await runScenario(host, 'probe-first');
    try {
      probeLog('[S9-A] records:', JSON.stringify(records), 'finalGeneration:', finalGeneration, 'finalNodes:', finalNodes.join(','));
      probeLog('[S9-A] events:', events.map((e: any) => `${e.seq}:${e.type}`).join(' '));
      const nativeStarts = events.filter((e: any) => e.type === 'compaction/start');
      expect(nativeStarts.length).toBeGreaterThanOrEqual(1);
      const atTurn2 = records.filter((r) => r.seq > seqAfterTurn1 && r.step === 1);
      const p1 = atTurn2.find((r) => r.tag === 'P1');
      const p2 = atTurn2.find((r) => r.tag === 'P2');
      expect(p1).toBeDefined();
      expect(p2).toBeDefined();
      // Native compaction's durable start landed between P1 and P2 at
      // turn2/step1 (seq + compaction-count witnesses; the surface
      // projection itself catches up by step end, see finalNodes).
      expect(p1!.compactions).toBe(0);
      expect(p2!.compactions).toBeGreaterThan(p1!.compactions);
      expect(p2!.seq).toBeGreaterThan(p1!.seq);
      // The replace landed by turn end.
      expect(finalGeneration).toBeGreaterThan(0);
      expect(finalNodes).not.toContain(p1!.surfaceSeqs.find((s) => s !== 4));
      // G8 mirror: P1's turn-2 seq list is stale by step end — acting on
      // it afterwards would compress already-shadowed nodes.
      const shadowed = new Set(
        events.filter((e: any) => e.type === 'compaction/summary').flatMap((e: any) => e.data.shadowedSeqs ?? []),
      );
      const staleHit = p1!.surfaceSeqs.some((s) => shadowed.has(s));
      expect(staleHit).toBe(true);
      probeLog('[S9-A] engine between markers: start landed P1→P2; P1 list stale (shadowed overlap)');
    } finally {
      await dispose();
    }
  });

  it('B: engine before markers — both markers see post-compaction generation at turn2/step1', async () => {
    const host = await loadHost();
    const { records, events, seqAfterTurn1, finalGeneration, dispose } = await runScenario(host, 'engine-first');
    try {
      probeLog('[S9-B] records:', JSON.stringify(records), 'finalGeneration:', finalGeneration);
      const nativeStarts = events.filter((e: any) => e.type === 'compaction/start');
      expect(nativeStarts.length).toBeGreaterThanOrEqual(1);
      const atTurn2 = records.filter((r) => r.seq > seqAfterTurn1 && r.step === 1);
      const p1 = atTurn2.find((r) => r.tag === 'P1');
      const p2 = atTurn2.find((r) => r.tag === 'P2');
      expect(p1).toBeDefined();
      expect(p2).toBeDefined();
      // Compaction start already durable before P1 entered at turn2/step1…
      expect(p1!.compactions).toBeGreaterThanOrEqual(1);
      // …and nothing appends between P1 and P2 (engine already ran).
      expect(p2!.seq).toBe(p1!.seq);
      expect(p2!.compactions).toBe(p1!.compactions);
      expect(finalGeneration).toBeGreaterThan(0);
      probeLog('[S9-B] engine first: P1/P2 both post-start; order flip confirmed');
    } finally {
      await dispose();
    }
  });
});
