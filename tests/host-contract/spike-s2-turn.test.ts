/**
 * S2 — open-turn fold.
 * §13.2 Then: open-turn fold value agrees with the latest tool/call turn and
 * falls back to boundary scan; with no open turn it folds to null.
 *
 * Native oracle (dsh-compaction-basic region.ts inspectCompactionEntryState):
 * backward scan — turn/end ⇒ closed (null), turn/start ⇒ that turn,
 * tool/call ⇒ its turn. The boundary-only scan ignores tool/call.
 * Both oracles are folded here so divergence is observable.
 */
import { describe, expect, it } from 'vitest';
import {
  appendAndFold,
  appendExchange,
  appendOurTransaction,
  appendSystem,
  createProbeSession,
  foldOpenTurn,
} from './harness.js';

describe('S2 open-turn fold', () => {
  it('agrees with latest tool/call turn inside an open turn', async () => {
    const { host, session } = await createProbeSession('s2-open');
    appendSystem(session);
    appendAndFold(session, host, ['turn/start', { turn: 0 }]);
    const ex0 = appendExchange(session, host, { turn: 0, step: 0, userText: 'turn0 q', assistantText: 'turn0 a' });
    appendAndFold(session, host, ['turn/end', { turn: 0, reason: { kind: 'completed' } }]);
    appendAndFold(session, host, ['turn/start', { turn: 2 }]);
    const ex2 = appendExchange(session, host, { turn: 2, step: 0, userText: 'turn2 q', assistantText: 'turn2 a' });
    // latest activity: a tool/call stamped turn 2 step 1 (no turn/start after it)
    appendAndFold(session, host, [
      'tool/call',
      { turn: 2, step: 1, call: { id: 'probe-call-1', name: 'probe-tool', arguments: '{}' } }
    ]);
    expect(ex0.userSeq).toBeLessThan(ex2.userSeq);
    expect(foldOpenTurn(session.snapshotEvents())).toEqual({ byToolCall: 2, byBoundary: 2 });

    // and a transaction stamped with that folded turn commits cleanly
    const [start] = appendOurTransaction(session, host, {
      compactionId: 'probe-s2-open',
      shadowedSeqs: [ex2.userSeq, ex2.assistantSeq],
      turn: 2,
      summaryText: 'turn2 summary',
    });
    expect(start.data.turn).toBe(2);
  });

  it('tool/call-only tail: native oracle sees a turn the boundary scan misses', async () => {
    const { host, session } = await createProbeSession('s2-tool-only');
    appendSystem(session);
    appendAndFold(session, host, ['turn/start', { turn: 0 }]);
    appendExchange(session, host, { turn: 0, step: 0, userText: 'q', assistantText: 'a' });
    appendAndFold(session, host, ['turn/end', { turn: 0, reason: { kind: 'completed' } }]);
    // synthetic tail: tool/call for turn 5 with no turn/start — only the
    // native (tool/call-aware) oracle reports an open turn.
    appendAndFold(session, host, [
      'tool/call',
      { turn: 5, step: 1, call: { id: 'probe-call-5', name: 'probe-tool', arguments: '{}' } }
    ]);
    expect(foldOpenTurn(session.snapshotEvents())).toEqual({ byToolCall: 5, byBoundary: null });
  });

  it('no open turn folds to null and a null-turn transaction is accepted', async () => {
    const { host, session } = await createProbeSession('s2-closed');
    appendSystem(session);
    appendAndFold(session, host, ['turn/start', { turn: 0 }]);
    const ex = appendExchange(session, host, { turn: 0, step: 0, userText: 'closed q', assistantText: 'closed a' });
    appendAndFold(session, host, ['turn/end', { turn: 0, reason: { kind: 'completed' } }]);
    expect(foldOpenTurn(session.snapshotEvents())).toEqual({ byToolCall: null, byBoundary: null });

    const [start] = appendOurTransaction(session, host, {
      compactionId: 'probe-s2-closed',
      shadowedSeqs: [ex.userSeq, ex.assistantSeq],
      turn: null,
      summaryText: 'closed summary',
    });
    expect(start.data.turn).toBeNull();
  });
});
