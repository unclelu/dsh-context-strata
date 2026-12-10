/**
 * S6 — summarizer route chain (native behavior, measured — review fix C2).
 *
 * Installed rc.5 `summarizeWithLlm` (dsh-compaction-basic/lib/index.js:292-303)
 * resolves its target as:
 *   config.summarizationProvider/Model
 *   ?? session.requestHeader().config
 *   ?? agent.options
 * and calls `ctx.llm.stream(options)` directly (:323). `requestContext`
 * plays NO part in this chain, and there is no coded NO_ROUTE: when all
 * three legs are missing it throws a plain Error with no `.code`.
 *
 * These probes run the native summarize path unmodified against a fake
 * llm.stream that records the exact options it receives (zero real calls).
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
  return appendExchange(session, host, { turn: 0, step: 0, userText: LONG_TEXT, assistantText: LONG_TEXT });
}

describe('S6 native summarizer target chain', () => {
  it('leg 1: config.summarizationProvider/Model beats header and agent options', async () => {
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

  it('leg 2: requestHeader.config beats agent options; requestContext is ignored', async () => {
    const { host, session } = await createProbeSession('s6-leg2');
    const ex = await seedSpan(host, session, {
      header: { provider: 'hdr-p', model: 'hdr-m' },
      requestContext: { provider: 'ctx-p', model: 'ctx-m' },
    });
    // requestContext round-trips as a session read, but the summarizer never consults it
    expect(session.requestContext()).toMatchObject({ provider: 'ctx-p', model: 'ctx-m' });
    const { engine, streamCalls } = await createSummarizerProbe(host);
    const agent = { session, options: { provider: 'opt-p', model: 'opt-m' } };
    await engine.compactRegion(ex.userSeq, ex.assistantSeq, agent, undefined);
    expect(streamCalls).toHaveLength(1);
    expect(streamCalls[0]).toMatchObject({ provider: 'hdr-p', model: 'hdr-m' });
  });

  it('leg 3: agent.options is the fallback when config and header are both absent', async () => {
    const { host, session } = await createProbeSession('s6-leg3');
    const ex = await seedSpan(host, session, {
      requestContext: { provider: 'ctx-p', model: 'ctx-m' }, // present but irrelevant
    });
    expect(session.requestHeader()).toBeUndefined();
    const { engine, streamCalls } = await createSummarizerProbe(host);
    const agent = { session, options: { provider: 'opt-p', model: 'opt-m' } };
    await engine.compactRegion(ex.userSeq, ex.assistantSeq, agent, undefined);
    expect(streamCalls).toHaveLength(1);
    expect(streamCalls[0]).toMatchObject({ provider: 'opt-p', model: 'opt-m' });
  });

  it('all legs missing: plain Error without code, stream never called', async () => {
    const { host, session } = await createProbeSession('s6-noroute');
    const ex = await seedSpan(host, session, {});
    const { engine, streamCalls } = await createSummarizerProbe(host);
    const agent = { session, options: {} };

    const err = await engine.compactRegion(ex.userSeq, ex.assistantSeq, agent, undefined)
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
