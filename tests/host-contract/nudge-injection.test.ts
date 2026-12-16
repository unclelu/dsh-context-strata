/**
 * Inject landing step (delivery point).
 * Then: the actual step at which an inject() issued during a pre-step
 * listener first becomes model-visible is recorded.
 *
 * Real agent-loop stack with a fake LlmRuntime (zero real inference):
 * followup starts turn 1; during pre-step(step=1) the probe calls
 * agent.inject(marker). agent.inject = send('next-step', wakeup=false),
 * and preStep claims the inbox BEFORE dispatching 'agent/pre-step', so the
 * marker must miss step 1 and land at step 2 of the same turn.
 */
import { describe, expect, it } from 'vitest';
import { createAgentStack, loadHost } from './harness.js';

const MARKER = 'INJECT-MARKER';

describe('Inject during pre-step (delivery point)', () => {
  it('marker first visible at the next step of the same turn (+1 step)', async () => {
    const host = await loadHost();
    const { agent, calls, dispose } = await createAgentStack(host);
    try {
      const session = agent.session;
      let injected = false;
      agent.ctx.on('agent/pre-step', (payload: any, next: any) => {
        if (!injected && payload.step === 1) {
          injected = true;
          agent.inject(host.createUserMessage({
            source: { kind: 'user' },
            content: [{ type: 'text', text: MARKER }],
          }));
        }
        return next(payload);
      });

      agent.followup(host.createUserMessage({
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'initial question' }],
      }));
      await agent.whenIdle();

      expect(injected).toBe(true);
      expect(calls).toHaveLength(2);
      // step 1 request: no marker; step 2 request: marker present
      expect(calls[0].messages.join('\n')).not.toContain(MARKER);
      expect(calls[1].messages.join('\n')).toContain(MARKER);

      // session evidence: marker user/message lands after step-1 assistant,
      // inside step 2 (between its step/start and assistant/message)
      const events = session.snapshotEvents();
      const markerEvent = events.find((e: any) =>
        e.type === 'user/message' && JSON.stringify(e.data.content).includes(MARKER));
      expect(markerEvent).toBeDefined();
      const step2Start = events.find((e: any) => e.type === 'step/start' && e.data.step === 2);
      const step1Assistant = events.find((e: any) => e.type === 'assistant/message' && e.data.step === 1);
      const step2Assistant = events.find((e: any) => e.type === 'assistant/message' && e.data.step === 2);
      expect(markerEvent.seq).toBeGreaterThan(step1Assistant.seq);
      expect(markerEvent.seq).toBeGreaterThan(step2Start.seq);
      expect(markerEvent.seq).toBeLessThan(step2Assistant.seq);

      const turnEnd = events.find((e: any) => e.type === 'turn/end');
      expect(turnEnd.data.reason).toMatchObject({ kind: 'completed' });
    } finally {
      await dispose();
    }
  }, 30_000);
});
