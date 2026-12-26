/**
 * Open-turn fold.
 * Then: open-turn fold value agrees with the native
 * inspectCompactionEntryState scan; with no open turn it folds to null.
 *
 * Native oracle (installed rc.5, dsh-compaction-basic/lib/index.js:706-734):
 * backward scan with exactly two branches — turn/start ⇒ openTurn = turn;
 * turn/end ⇒ known-closed. There is NO tool/call branch, and the scan does
 * NOT stop at session/end-seed (the seed seq is only recorded for the lock
 * check). An earlier draft mislabeled a tool/call-aware
 * dual fold as native; that口径 was a design assumption, now removed.
 */
import { describe, expect, it } from 'vitest';
import {
  appendAndFold,
  appendExchange,
  appendOurTransaction,
  appendRequestHeader,
  appendSystem,
  createProbeEngine,
  createProbeSession,
  foldOpenTurn,
  LONG_TEXT,
  PROBE_MODEL,
  PROBE_PROVIDER,
} from './harness.js';

describe('Open-turn fold (native oracle)', () => {
  it('finds the open turn across a trailing tool/call (tool/call ignored, turn/start decides)', async () => {
    const { host, session } = await createProbeSession('open-fold');
    appendSystem(session);
    appendAndFold(session, host, ['turn/start', { turn: 0 }]);
    const ex0 = appendExchange(session, host, { turn: 0, step: 0, userText: 'turn0 q', assistantText: 'turn0 a' });
    appendAndFold(session, host, ['turn/end', { turn: 0, reason: { kind: 'completed' } }]);
    appendAndFold(session, host, ['turn/start', { turn: 2 }]);
    const ex2 = appendExchange(session, host, { turn: 2, step: 0, userText: 'turn2 q', assistantText: 'turn2 a' });
    // latest activity: a tool/call stamped turn 2 step 1 (native scan skips it)
    appendAndFold(session, host, [
      'tool/call',
      { turn: 2, step: 1, call: { id: 'probe-call-1', name: 'probe-tool', arguments: '{}' } },
    ]);
    expect(ex0.userSeq).toBeLessThan(ex2.userSeq);
    expect(foldOpenTurn(session.snapshotEvents())).toBe(2);

    // and a transaction stamped with that folded turn commits cleanly
    const [start] = appendOurTransaction(session, host, {
      compactionId: 'probe-open-fold',
      shadowedSeqs: [ex2.userSeq, ex2.assistantSeq],
      turn: 2,
      summaryText: 'turn2 summary',
    });
    expect(start.data.turn).toBe(2);
  });

  it('tool/call-only tail folds to null (native has no tool/call branch)', async () => {
    const { host, session } = await createProbeSession('open-tool-only');
    appendSystem(session);
    appendAndFold(session, host, ['turn/start', { turn: 0 }]);
    appendExchange(session, host, { turn: 0, step: 0, userText: 'q', assistantText: 'a' });
    appendAndFold(session, host, ['turn/end', { turn: 0, reason: { kind: 'completed' } }]);
    // synthetic tail: tool/call for turn 5 with no turn/start — native scan
    // skips it and stops at turn/end ⇒ no open turn.
    appendAndFold(session, host, [
      'tool/call',
      { turn: 5, step: 1, call: { id: 'probe-call-5', name: 'probe-tool', arguments: '{}' } },
    ]);
    expect(foldOpenTurn(session.snapshotEvents())).toBeNull();
  });

  it('no open turn folds to null and a null-turn transaction is accepted', async () => {
    const { host, session } = await createProbeSession('open-closed');
    appendSystem(session);
    appendAndFold(session, host, ['turn/start', { turn: 0 }]);
    const ex = appendExchange(session, host, { turn: 0, step: 0, userText: 'closed q', assistantText: 'closed a' });
    appendAndFold(session, host, ['turn/end', { turn: 0, reason: { kind: 'completed' } }]);
    expect(foldOpenTurn(session.snapshotEvents())).toBeNull();

    const [start] = appendOurTransaction(session, host, {
      compactionId: 'probe-open-closed',
      shadowedSeqs: [ex.userSeq, ex.assistantSeq],
      turn: null,
      summaryText: 'closed summary',
    });
    expect(start.data.turn).toBeNull();
  });

  it('native-behavior anchor: tool/call-only tail — auto and manual paths report no-open-turn, never busy', async () => {
    const { host, session } = await createProbeSession('open-anchor');
    appendSystem(session);
    appendRequestHeader(session);
    appendAndFold(session, host, ['turn/start', { turn: 0 }]);
    const ex = appendExchange(session, host, { turn: 0, step: 0, userText: LONG_TEXT, assistantText: LONG_TEXT });
    appendAndFold(session, host, ['turn/end', { turn: 0, reason: { kind: 'completed' } }]);
    appendAndFold(session, host, [
      'tool/call',
      { turn: 5, step: 1, call: { id: 'probe-call-anchor', name: 'probe-tool', arguments: '{}' } },
    ]);
    expect(foldOpenTurn(session.snapshotEvents())).toBeNull();

    const { engine } = await createProbeEngine(host, {
      // minSummaryTokens: alpha.2 起压力阈值上方的可用输出须达此下限（窗口
      // 1,000 时 fitted 输出仅 675），不设则 compactIfNeeded 先抛配置错误、
      // 盖过本用例要验的 no-open-turn 拒绝（升级指南 compaction-pressure-trigger）。
      config: { thresholdRatio: 0.1, headroomTokens: 1, maxTokens: 100_000, minSummaryTokens: 10, retainTokens: 10 },
      windowTokens: 1_000, // threshold ≈100 tokens — pressure easily qualifies if reached
    });
    const agent = { session, options: { provider: PROBE_PROVIDER, model: PROBE_MODEL } };
    const seqBefore = session.seq;

    // manual path: lock is free (not busy), but owner==='current-turn' demands an open turn
    const manualErr = await engine.compactRegion(ex.userSeq, ex.assistantSeq, agent, undefined)
      .then(() => undefined, (e: any) => e);
    expect(manualErr).toBeInstanceOf(Error);
    expect(String(manualErr?.message)).toMatch(/no open turn/);
    expect(manualErr?.code).not.toBe('busy');

    // automatic pressure path: same no-open-turn refusal, zero events appended
    const autoErr = await engine.compactIfNeeded(agent, 'pressure', freshSignal())
      .then(() => undefined, (e: any) => e);
    expect(autoErr).toBeInstanceOf(Error);
    expect(String(autoErr?.message)).toMatch(/no open turn/);
    expect(autoErr?.code).not.toBe('busy');
    expect(session.seq).toBe(seqBefore);
  });
});

/** AbortController is not in the ES2022 lib globals; reach it via globalThis. */
function freshSignal(): any {
  return new (globalThis as any).AbortController().signal;
}
