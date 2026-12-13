/**
 * S6 — summarizer route chain (native behavior, measured — review fix C2;
 * 0.3.0-rc.1 改写：rc.5 三级链 config ?? header ?? agent.options 已演进）。
 *
 * Installed 0.3.0-rc.1 `summarizeWithLlm` (dsh-compaction-basic/src/summarizer.ts)
 * takes the FIRST complete route among:
 *   1. config.summarizationProvider/Model (both non-empty)
 *   2. conversationTarget = answered ?? routedTarget ?? agent.options, where
 *      answered = route recorded on the latest assistant/message source
 *      (compactionAnsweredRoute projection), routedTarget =
 *      session.requestHeader().config (index.ts conversationTarget:98-103).
 * `requestContext` plays NO part, and there is still no coded NO_ROUTE:
 * when every leg is missing it throws a plain Error with no `.code`.
 *
 * These probes run the native summarize path unmodified against a fake
 * llm.stream that records the exact options it receives (zero real calls).
 * Legs without an assistant message seed a user-only span so the answered
 * leg is absent (null) and header/options legs are reachable.
 */
import { describe, expect, it } from 'vitest';
import {
  append1,
  appendExchange,
  appendRequestHeader,
  appendSystem,
  createProbeSession,
  createSummarizerProbe,
  LONG_TEXT,
  type HostBundle,
} from './harness.js';

/** Seed an open-turn session with one long closed-step exchange; returns its seqs. */
async function seedSpan(host: HostBundle, session: any, opts: {
  header?: { provider: string; model: string };
  requestContext?: { provider: string; model: string };
  assistantProvider?: string;
  assistantModel?: string;
}): Promise<{ userSeq: number; assistantSeq: number }> {
  appendSystem(session);
  if (opts.header) appendRequestHeader(session, opts.header.provider, opts.header.model);
  if (opts.requestContext) {
    append1(session, [
      'request/context',
      { provider: opts.requestContext.provider, model: opts.requestContext.model, contextWindow: 200_000 },
    ]);
  }
  const turnStart = append1(session, ['turn/start', { turn: 0 }]);
  expect(turnStart.seq).toBeGreaterThan(0);
  return appendExchange(session, host, {
    turn: 0, step: 0, userText: LONG_TEXT, assistantText: LONG_TEXT,
    assistantProvider: opts.assistantProvider, assistantModel: opts.assistantModel,
  });
}

/**
 * Seed a user-only span (no assistant/message anywhere → answered route null):
 * the only shape under which header / agent-options legs remain reachable.
 */
function seedUserSpan(host: HostBundle, session: any, opts: {
  header?: { provider: string; model: string };
}): { firstUserSeq: number; lastUserSeq: number } {
  appendSystem(session);
  if (opts.header) appendRequestHeader(session, opts.header.provider, opts.header.model);
  append1(session, ['turn/start', { turn: 0 }]);
  const mkUser = () => host.createUserMessage({
    source: { kind: 'user' }, content: [{ type: 'text', text: LONG_TEXT }],
  });
  const u1 = append1(session, ['user/message', mkUser(), { surfaceOp: 'append' }]);
  const u2 = append1(session, ['user/message', mkUser(), { surfaceOp: 'append' }]);
  return { firstUserSeq: u1.seq, lastUserSeq: u2.seq };
}

describe('S6 native summarizer target chain', () => {
  it('leg 1: config.summarizationProvider/Model beats answered, header and agent options', async () => {
    const { host, session } = await createProbeSession('s6-leg1');
    const ex = await seedSpan(host, session, { header: { provider: 'hdr-p', model: 'hdr-m' } });
    const { engine, streamCalls } = await createSummarizerProbe(host, {
      summarizationProvider: 'cfg-p', summarizationModel: 'cfg-m',
    });
    const agent = { session, options: { provider: 'opt-p', model: 'opt-m' } };
    await engine.compactRegion(ex.userSeq, ex.assistantSeq, agent, undefined);
    expect(streamCalls).toHaveLength(1);
    expect(streamCalls[0]).toMatchObject({ provider: 'cfg-p', model: 'cfg-m', purpose: 'compaction' });
    expect([...session.surface.nodes].length).toBe(2); // system + native checkpoint
  });

  it('leg 2: answered route (latest assistant source) beats header and agent options; requestContext is ignored', async () => {
    const { host, session } = await createProbeSession('s6-leg2');
    const ex = await seedSpan(host, session, {
      header: { provider: 'hdr-p', model: 'hdr-m' },
      requestContext: { provider: 'ctx-p', model: 'ctx-m' },
      assistantProvider: 'ans-p', assistantModel: 'ans-m',
    });
    // requestContext round-trips as a session read, but the summarizer never consults it
    expect(session.requestContext()).toMatchObject({ provider: 'ctx-p', model: 'ctx-m' });
    const { engine, streamCalls } = await createSummarizerProbe(host);
    const agent = { session, options: { provider: 'opt-p', model: 'opt-m' } };
    await engine.compactRegion(ex.userSeq, ex.assistantSeq, agent, undefined);
    expect(streamCalls).toHaveLength(1);
    expect(streamCalls[0]).toMatchObject({ provider: 'ans-p', model: 'ans-m' });
  });

  it('leg 3: requestHeader.config beats agent options when no assistant route was recorded', async () => {
    const { host, session } = await createProbeSession('s6-leg3');
    const span = seedUserSpan(host, session, { header: { provider: 'hdr-p', model: 'hdr-m' } });
    const { engine, streamCalls } = await createSummarizerProbe(host);
    const agent = { session, options: { provider: 'opt-p', model: 'opt-m' } };
    await engine.compactRegion(span.firstUserSeq, span.lastUserSeq, agent, undefined);
    expect(streamCalls).toHaveLength(1);
    expect(streamCalls[0]).toMatchObject({ provider: 'hdr-p', model: 'hdr-m' });
  });

  it('leg 4: agent.options is the fallback when config, answered and header are all absent', async () => {
    const { host, session } = await createProbeSession('s6-leg4');
    const span = seedUserSpan(host, session, {});
    expect(session.requestHeader()).toBeUndefined();
    const { engine, streamCalls } = await createSummarizerProbe(host);
    const agent = { session, options: { provider: 'opt-p', model: 'opt-m' } };
    await engine.compactRegion(span.firstUserSeq, span.lastUserSeq, agent, undefined);
    expect(streamCalls).toHaveLength(1);
    expect(streamCalls[0]).toMatchObject({ provider: 'opt-p', model: 'opt-m' });
  });

  it('all legs missing: plain Error without code, stream never called', async () => {
    const { host, session } = await createProbeSession('s6-noroute');
    const span = seedUserSpan(host, session, {});
    const { engine, streamCalls } = await createSummarizerProbe(host);
    const agent = { session, options: {} };

    const err = await engine.compactRegion(span.firstUserSeq, span.lastUserSeq, agent, undefined)
      .then(() => undefined, (e: any) => e);
    expect(err).toBeInstanceOf(Error);
    expect(String(err?.message)).toMatch(/no provider\/model available for summarization/);
    expect(err?.code).toBeUndefined(); // NOT a coded NO_ROUTE / ManualCompactionError
    expect(err?.name).not.toBe('ManualCompactionError');
    expect(streamCalls).toHaveLength(0);

    // the failed attempt still bracketed itself durably: start + error end, lock folds free
    const types = session.snapshotEvents().filter((e: any) =>
      e.type === 'compaction/start' || e.type === 'compaction/end').map((e: any) => e.type);
    expect(types).toEqual(['compaction/start', 'compaction/end']);
  });
});
