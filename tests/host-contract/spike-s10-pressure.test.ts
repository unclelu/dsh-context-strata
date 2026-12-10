/**
 * S10 (M1 Spike, metering): measure() drop + pressureTokens non-drop +
 * measure() single-call cost (decides design §5.3 metering frequency).
 *
 * Seeded detached history carries a usage sample (assistant/message
 * data.usage inputTokens=42000) so contextPressure().pressureTokens is
 * set. After a strata transaction lands:
 *  - meter.measure(session).totalTokens/surfaceTokens must DROP
 *    immediately (surface repriced from the live fold);
 *  - meter.contextPressure(session).pressureTokens must NOT drop
 *    (last-request sample; nothing new reported usage) — reproduced;
 *  - measure() cost is timed at 5/20/60-exchange surfaces (median of
 *    30 calls) and logged for the §5.3 decision. measure() reprices the
 *    whole surface per call by construction (O(surface)), so the
 *    decision rests on these numbers, not on reassurance.
 * Zero model calls.
 */
import { describe, expect, it } from 'vitest';
import {
  append1,
  appendExchange,
  appendOurTransaction,
  appendRequestHeader,
  appendSystem,
  createMeterStack,
  createProbeSession,
  performanceNow,
  probeLog,
  seqOf,
  LONG_TEXT,
} from './harness.js';

const USAGE_PRESSURE = 42_000;

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

async function seedWithUsage(exchangeCount: number, usageOnFirst: boolean) {
  const probe = await createProbeSession(`s10-seed-${exchangeCount}`);
  const { host, session } = probe;
  appendSystem(session);
  appendRequestHeader(session);
  append1(session, ['request/context', { provider: 'probe-provider', model: 'probe-model', contextWindow: 200_000 }]);
  append1(session, ['turn/start', { turn: 0 }]);
  const seqs: { userSeq: number; assistantSeq: number }[] = [];
  for (let i = 1; i <= exchangeCount; i++) {
    if (i === 1 && usageOnFirst) {
      const user = append1(session, [
        'user/message',
        host.createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: LONG_TEXT }] }),
        { surfaceOp: 'append' },
      ]);
      append1(session, ['step/start', { turn: 0, step: i }]);
      const assistant = append1(session, [
        'assistant/message',
        {
          turn: 0,
          step: i,
          message: { role: 'assistant', content: [{ type: 'text', text: LONG_TEXT }], source: { kind: 'model' } },
          stream: [],
          usage: { inputTokens: USAGE_PRESSURE, outputTokens: 100 },
        },
        { surfaceOp: 'append' },
      ]);
      append1(session, ['step/end', { turn: 0, step: i }]);
      seqs.push({ userSeq: seqOf(user), assistantSeq: seqOf(assistant) });
    } else {
      seqs.push(
        appendExchange(session, host, { turn: 0, step: i, userText: LONG_TEXT, assistantText: LONG_TEXT }),
      );
    }
  }
  append1(session, ['turn/end', { turn: 0 }]);
  return { ...probe, seqs };
}

describe('S10 metering: measure() drop, pressureTokens non-drop, measure() cost', () => {
  it('drops on compaction immediately while pressureTokens holds; quantifies measure() per-call cost', async () => {
    const { host } = await createProbeSession('s10-host');
    const meterStack = await createMeterStack(host);
    const { meter } = meterStack;
    try {
      const seeded = await seedWithUsage(6, true);
      const { session, seqs } = seeded;
      const m1 = meter.measure(session);
      const cp1 = meter.contextPressure(session);
      probeLog('[S10] before measure:', JSON.stringify({ total: m1.totalTokens, surface: m1.surfaceTokens, nodes: m1.nodes?.length }));
      probeLog('[S10] before pressure:', JSON.stringify(cp1));
      expect(m1.totalTokens).toBeGreaterThan(0);
      expect(cp1.pressureTokens).toBe(USAGE_PRESSURE);

      appendOurTransaction(session, host, {
        compactionId: 's10-tx-1',
        shadowedSeqs: [seqs[0]!.userSeq, seqs[0]!.assistantSeq],
        turn: null,
        summaryText: 's10 summary',
        shadowedTokenCount: 400,
      });
      const m2 = meter.measure(session);
      const cp2 = meter.contextPressure(session);
      probeLog('[S10] after measure:', JSON.stringify({ total: m2.totalTokens, surface: m2.surfaceTokens, nodes: m2.nodes?.length }));
      probeLog('[S10] after pressure:', JSON.stringify(cp2));
      expect(m2.surfaceTokens).toBeLessThan(m1.surfaceTokens);
      expect(m2.totalTokens).toBeLessThan(m1.totalTokens);
      // pressureTokens is the last REQUEST sample: compaction alone cannot move it.
      expect(cp2.pressureTokens).toBe(cp1.pressureTokens);
      probeLog('[S10] measure drops immediately; pressureTokens reproduced non-drop');

      // Cost quantification at growing surfaces (median of 30 calls each).
      for (const n of [5, 20, 60]) {
        const s = await seedWithUsage(n, false);
        meter.measure(s.session); // warm-up (anchor/projection catch-up)
        const samples: number[] = [];
        for (let i = 0; i < 30; i++) {
          const t0 = performanceNow();
          meter.measure(s.session);
          samples.push(performanceNow() - t0);
        }
        const med = median(samples);
        const surfaceNodes = (s.session.surface.nodes as any[]).length;
        probeLog(`[S10] measure() cost exchanges=${n} surfaceNodes=${surfaceNodes} medianMs=${med.toFixed(3)} avgMs=${(samples.reduce((a, b) => a + b, 0) / samples.length).toFixed(3)}`);
        // M-5: meaningful magnitude guard — observed medians ≤0.211ms at
        // ≤121 nodes (evidence/s10); a per-step hot-path call must stay
        // in the low-single-digit ms even on NOISY machines. 250ms was a
        // vacuous bound; 5ms still leaves >20x headroom.
        expect(med).toBeLessThan(5);
      }
    } finally {
      await meterStack.dispose();
    }
  });
});
