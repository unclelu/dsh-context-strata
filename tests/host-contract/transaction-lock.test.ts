/**
 * Compaction lock, three scenes.
 * Then: (a) right after our own transaction the native engine sees a
 * free lock (no double-compaction, no interleave); (b) while a native
 * transaction is in flight our gated writer refuses; (c) a forged
 * unmatched compaction/start is detected as orphan, native rejects with
 * code 'busy', and session/end-seed restores the free state.
 *
 * Host fact under test: Session.append performs NO lock check — the lock
 * is an engine/adapter convention, so the probe-side gate is load-bearing.
 */
import { describe, expect, it } from 'vitest';
import {
  appendAndFold,
  appendExchange,
  appendOurTransaction,
  appendOurTransactionGated,
  appendRequestHeader,
  appendSystem,
  createProbeEngine,
  createProbeSession,
  foldCompactionLock,
  LONG_TEXT,
  PROBE_MODEL,
  PROBE_PROVIDER,
} from './harness.js';

/** AbortController is not in the ES2022 lib globals; reach it via globalThis. */
function freshSignal(): any {
  return new (globalThis as any).AbortController().signal;
}

describe('Native right after our transaction', () => {
  it('below threshold: compactIfNeeded is a no-op (no double compaction); above: exactly one native tx', async () => {
    const { host, session } = await createProbeSession('lock-a');
    appendSystem(session);
    appendRequestHeader(session);
    appendAndFold(session, host, ['turn/start', { turn: 0 }]); // turn stays open
    const ex1 = appendExchange(session, host, { turn: 0, step: 0, userText: LONG_TEXT, assistantText: LONG_TEXT });
    appendOurTransaction(session, host, {
      compactionId: 'probe-lock-a-ours',
      shadowedSeqs: [ex1.userSeq, ex1.assistantSeq],
      turn: 0,
      summaryText: 'our small summary',
    });
    expect(foldCompactionLock(session.snapshotEvents())).toMatchObject({ state: 'free' });

    const { engine, windowTokens } = await createProbeEngine(host, {
      // minSummaryTokens: alpha.2 压力阈值下限检查要求可用摘要输出达标；
      // 窗口缩到 10_000 时 fitted 输出 6_750 < 默认下限 16_384，不设会先抛
      // 配置错误（升级指南 compaction-pressure-trigger）。
      config: { thresholdRatio: 0.1, headroomTokens: 1, maxTokens: 100_000, minSummaryTokens: 10, retainTokens: 10 },
      windowTokens: 100_000, // threshold ≈ 10_000 tokens — far above current pressure
      summaryText: 'tiny',
    });
    const agent = { session, options: { provider: PROBE_PROVIDER, model: PROBE_MODEL } };

    const seqBeforeNoop = session.seq;
    const noop = await engine.compactIfNeeded(agent, 'pressure', freshSignal());
    expect(noop).toBeNull();
    expect(session.seq).toBe(seqBeforeNoop); // zero new events: no double compaction

    // raise pressure with a long exchange, shrink the window → native fires exactly once
    const ex2 = appendExchange(session, host, {
      turn: 0, step: 1,
      userText: LONG_TEXT + LONG_TEXT + LONG_TEXT,
      assistantText: LONG_TEXT + LONG_TEXT + LONG_TEXT,
    });
    // threshold ≈ 1_000 tokens: above the initial ≈1_236 total, below the
    // post-compaction total (≈718 incl. retained tail) so exactly one pass runs
    windowTokens.value = 10_000;
    const seqBeforeNative = session.seq;
    const result = await engine.compactIfNeeded(agent, 'pressure', freshSignal());
    expect(result).not.toBeNull();
    expect(result.shadowedSeqs).toContain(ex2.userSeq);

    const appended = session.snapshotEvents().slice(seqBeforeNative);
    expect(appended.map((e: any) => e.type)).toEqual([
      'compaction/start', 'compaction/summary', 'user/message', 'compaction/end',
    ]);
    expect(foldCompactionLock(session.snapshotEvents())).toMatchObject({ state: 'free' });
  });

  it('deterministic repro: first pass commits, still-above-threshold error throws after the commit', async () => {
    // Threshold far below the post-compaction total forces the pressure path
    // to remeasure after its single pass (alpha.1 removed the retry loop and
    // the compactionRetries knob; see upgrade guide
    // compaction-basic-retain-keys): still at/above threshold, it throws
    // 'compaction still above threshold' — AFTER the first transaction is
    // already durably committed.
    const { host, session } = await createProbeSession('lock-a-concerns1');
    appendSystem(session);
    appendRequestHeader(session);
    appendAndFold(session, host, ['turn/start', { turn: 0 }]);
    const ex1 = appendExchange(session, host, { turn: 0, step: 0, userText: LONG_TEXT, assistantText: LONG_TEXT });
    appendOurTransaction(session, host, {
      compactionId: 'probe-concerns1-ours',
      shadowedSeqs: [ex1.userSeq, ex1.assistantSeq],
      turn: 0,
      summaryText: 'our small summary',
    });
    const ex2 = appendExchange(session, host, {
      turn: 0, step: 1,
      userText: LONG_TEXT + LONG_TEXT + LONG_TEXT,
      assistantText: LONG_TEXT + LONG_TEXT + LONG_TEXT,
    });

    const { engine } = await createProbeEngine(host, {
      // minSummaryTokens: 同上——窗口 1_000 时 fitted 输出仅 675。
      config: { thresholdRatio: 0.1, headroomTokens: 1, maxTokens: 100_000, minSummaryTokens: 10, retainTokens: 10 },
      windowTokens: 1_000, // threshold ≈100 — unreachable even after a successful pass
      summaryText: 'tiny',
    });
    const agent = { session, options: { provider: PROBE_PROVIDER, model: PROBE_MODEL } };

    const seqBeforeNative = session.seq;
    await expect(engine.compactIfNeeded(agent, 'pressure', freshSignal()))
      .rejects.toThrow(/compaction still above threshold/);

    const appended = session.snapshotEvents().slice(seqBeforeNative);
    // the single pass: a complete four-event transaction committed durably,
    // and no second attempt follows the post-commit remeasure failure
    expect(appended.map((e: any) => e.type)).toEqual([
      'compaction/start', 'compaction/summary', 'user/message', 'compaction/end',
    ]);
    expect(appended[3].data.error).toBeUndefined();
    const firstCheckpointSeq = appended[2].seq;
    expect(foldCompactionLock(session.snapshotEvents())).toMatchObject({ state: 'free' });
    // surface shows the first pass's durable progress despite the thrown error.
    // alpha.1 replaces everything through the last assistant message with
    // the checkpoint (recent dialogue is quoted inside it instead of retained
    // as surface nodes), so ex2's assistant node is shadowed too.
    expect([...session.surface.nodes]).toEqual([0, firstCheckpointSeq]);
  });
});

describe('Native transaction in flight', () => {
  it('folded lock reports held, gated writer refuses, raw append would still succeed (host has no lock check)', async () => {
    const { host, session } = await createProbeSession('lock-b-gated');
    appendSystem(session);
    appendAndFold(session, host, ['turn/start', { turn: 0 }]);
    const ex = appendExchange(session, host, { turn: 0, step: 0, userText: 'q in flight', assistantText: 'a in flight' });
    // native in-flight: unmatched compaction/start
    appendAndFold(session, host, [
      'compaction/start', { compactionId: host.CompactionId('probe-lock-b-native'), turn: 0 },
    ]);
    expect(foldCompactionLock(session.snapshotEvents())).toEqual({
      state: 'held', compactionId: 'probe-lock-b-native', startSeq: session.seq - 1,
    });

    const seqBefore = session.seq;
    const gated = appendOurTransactionGated(session, host, {
      compactionId: 'probe-lock-b-ours',
      shadowedSeqs: [ex.userSeq, ex.assistantSeq],
      turn: 0,
      summaryText: 'must not land',
    });
    expect(gated.ok).toBe(false);
    expect(gated.reason).toContain('probe-lock-b-native');
    expect(session.seq).toBe(seqBefore); // refused before any append

    // control session: raw Session.append does NOT enforce the lock
    const control = await createProbeSession('lock-b-raw');
    appendSystem(control.session);
    appendAndFold(control.session, host, ['turn/start', { turn: 0 }]);
    const exRaw = appendExchange(control.session, host, { turn: 0, step: 0, userText: 'raw q', assistantText: 'raw a' });
    appendAndFold(control.session, host, [
      'compaction/start', { compactionId: host.CompactionId('probe-lock-b-raw-native'), turn: 0 },
    ]);
    const raw = appendOurTransaction(control.session, host, {
      compactionId: 'probe-lock-b-raw-ours',
      shadowedSeqs: [exRaw.userSeq, exRaw.assistantSeq],
      turn: 0,
      summaryText: 'raw landed despite lock',
    });
    expect(raw).toHaveLength(4); // accepted by host — adapter gate is the only guard
  });
});

describe('Forged orphan compaction/start', () => {
  it('detected as held, native compactRegion rejects busy, session/end-seed restores free', async () => {
    const { host, session } = await createProbeSession('lock-c-orphan');
    appendSystem(session);
    appendRequestHeader(session);
    appendAndFold(session, host, ['turn/start', { turn: 0 }]);
    const ex = appendExchange(session, host, { turn: 0, step: 0, userText: LONG_TEXT, assistantText: LONG_TEXT });
    appendAndFold(session, host, [
      'compaction/start', { compactionId: host.CompactionId('probe-lock-c-orphan'), turn: 0 },
    ]);
    const lock = foldCompactionLock(session.snapshotEvents());
    expect(lock).toEqual({ state: 'held', compactionId: 'probe-lock-c-orphan', startSeq: session.seq - 1 });

    const { engine } = await createProbeEngine(host, {
      config: { thresholdRatio: 0.8, headroomTokens: 1024, retainTokens: 10 },
    });
    const agent = { session, options: { provider: PROBE_PROVIDER, model: PROBE_MODEL } };
    await expect(engine.compactRegion(ex.userSeq, ex.assistantSeq, agent, undefined))
      .rejects.toMatchObject({ code: 'busy' });

    // recovery口径 (native inspectCompactionEntryState): a session/end-seed
    // boundary closes the previous lifecycle; lock folds free again.
    appendAndFold(session, host, ['session/end-seed', {}]);
    expect(foldCompactionLock(session.snapshotEvents())).toMatchObject({ state: 'free' });

    const result = await engine.compactRegion(ex.userSeq, ex.assistantSeq, agent, undefined);
    expect(result.shadowedSeqs).toEqual([ex.userSeq, ex.assistantSeq]);
  });
});
