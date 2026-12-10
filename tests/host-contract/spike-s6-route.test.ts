/**
 * S6 — route resolution chain.
 * §13.2 Then: requestContext wins over agent options; options are the
 * fallback; both missing folds to NO_ROUTE (undefined in probe terms —
 * native resolveCompactTarget throws a coded NO_ROUTE LlmError there).
 *
 * Also records the second route face: request/header config (what
 * token-meter prices under) is independent of request/context (what the
 * summarizer targets).
 */
import { describe, expect, it } from 'vitest';
import {
  append1,
  appendExchange,
  appendOurTransaction,
  appendRequestHeader,
  appendSystem,
  createProbeSession,
  resolveSessionRoute,
} from './harness.js';

describe('S6 route chain', () => {
  it('options fallback when no request/context is logged', async () => {
    const { session } = await createProbeSession('s6-options');
    appendSystem(session);
    expect(session.requestContext()).toBeUndefined();
    expect(resolveSessionRoute(session, { provider: 'opt-p', model: 'opt-m' }))
      .toEqual({ provider: 'opt-p', model: 'opt-m' });
  });

  it('request/context wins over agent options', async () => {
    const { host, session } = await createProbeSession('s6-context-wins');
    appendSystem(session);
    appendRequestHeader(session, 'header-p', 'header-m');
    append1(session, [
      'request/context',
      { provider: 'ctx-p', model: 'ctx-m', contextWindow: 200_000 },
    ]);
    expect(session.requestContext()).toMatchObject({ provider: 'ctx-p', model: 'ctx-m' });
    expect(resolveSessionRoute(session, { provider: 'opt-p', model: 'opt-m' }))
      .toEqual({ provider: 'ctx-p', model: 'ctx-m' });

    // distinct faces: header config still carries the header route
    expect(session.requestHeader()?.config).toMatchObject({ provider: 'header-p', model: 'header-m' });
  });

  it('both missing folds to NO_ROUTE (undefined)', async () => {
    const { session } = await createProbeSession('s6-noroute');
    appendSystem(session);
    expect(session.requestContext()).toBeUndefined();
    expect(resolveSessionRoute(session, {})).toBeUndefined();
    expect(resolveSessionRoute(session, { provider: 'only-p' })).toBeUndefined();
  });

  it('appendAndFold remains consistent after a request/context append', async () => {
    const { host, session } = await createProbeSession('s6-fold');
    appendSystem(session);
    append1(session, [
      'request/context',
      { provider: 'ctx-p', model: 'ctx-m', contextWindow: 200_000 },
    ]);
    const ex = appendExchange(session, host, { turn: 0, step: 0, userText: 'fold q', assistantText: 'fold a' });
    const committed = appendOurTransaction(session, host, {
      compactionId: 'probe-s6-fold',
      shadowedSeqs: [ex.userSeq, ex.assistantSeq],
      turn: null,
      summaryText: 'post-context summary',
      provider: 'ctx-p',
      model: 'ctx-m',
    });
    expect(committed[0].type).toBe('compaction/start');
    expect(session.requestContext()).toMatchObject({ provider: 'ctx-p', model: 'ctx-m' });
  });
});
