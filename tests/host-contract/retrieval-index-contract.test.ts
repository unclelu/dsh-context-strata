/**
 * Retrieval-index contract probe (design §7 step 0 / plan Task 1).
 *
 * Question: does the host accept, in ONE appendBatch, a transaction whose
 * `compaction/summary` event carries the pure model summary while the
 * `user/message` checkpoint carries divergent text (summary + suffix line)?
 * Current production code always writes identical text to both. This probe
 * is the gate for the checkpoint-suffix design: PASS → build suffix into
 * the checkpoint; FAIL → pre-registered A2-only fallback (receipt field
 * only), per design §5.5/§6.3. Never relax assertions to make it pass.
 */
import { describe, expect, it } from 'vitest';
import { formatHistoryRefs } from '../../src/core/txbuilder.js';
import type { HistoryBlockId } from '../../src/core/types.js';
import {
  appendAndFold,
  appendExchange,
  appendOurTransaction,
  appendRequestHeader,
  appendSystem,
  createProbeEngine,
  createProbeSession,
  LONG_TEXT,
  PROBE_PROVIDER,
  PROBE_MODEL,
  seqOf,
} from './harness.js';

const PURE = 'pure model summary';
const DIVERGENT = `${PURE}\n\n[originals: h0 · context_retrieve]`;

async function setupDivergent() {
  const { host, session } = await createProbeSession('retrieval-index-divergent');
  appendSystem(session);
  appendRequestHeader(session);
  appendAndFold(session, host, ['turn/start', { turn: 0 }]);
  const ex1 = appendExchange(session, host, { turn: 0, step: 0, userText: LONG_TEXT, assistantText: LONG_TEXT });
  const before = session.snapshotEvents().length;
  const ours = appendOurTransaction(session, host, {
    compactionId: 'probe-retrieval-index',
    shadowedSeqs: [ex1.userSeq, ex1.assistantSeq],
    turn: 0,
    summaryText: PURE,
    checkpointText: DIVERGENT,
  });
  return { host, session, ex1, before, ours, ourCheckpointSeq: seqOf(ours[2]) };
}

describe('retrieval-index divergent checkpoint contract', () => {
  it('(a) one batch: summary pure, checkpoint divergent, fold replay agrees', async () => {
    const { host, session, before, ours } = await setupDivergent();

    const appended = session.snapshotEvents().slice(before);
    expect(appended.map((e: any) => e.type)).toEqual([
      'compaction/start', 'compaction/summary', 'user/message', 'compaction/end',
    ]);
    expect(ours).toHaveLength(4);

    // summary event stays the pure model text; checkpoint carries the suffix
    expect(ours[1].data.summary).toEqual([{ type: 'text', text: PURE }]);
    expect(ours[2].data.content).toEqual([{ type: 'text', text: DIVERGENT }]);

    // distinct objects (host deep-freezes checkpoint content)
    expect(ours[1].data.summary).not.toBe(ours[2].data.content);
    expect(ours[1].data.summary[0]).not.toBe(ours[2].data.content[0]);

    // still recognised as a compact checkpoint, and fold replay agrees
    expect(host.isCompactCheckpointSource(ours[2].data.source)).toBe(true);
    const folded = host.foldSurface(session.snapshotEvents());
    expect(folded.nodes).toEqual([...session.surface.nodes]);
    const replayed = session.snapshotEvents().find((e: any) => e.seq === seqOf(ours[2]));
    expect(replayed.data.content).toEqual([{ type: 'text', text: DIVERGENT }]);
  });

  it('(b) native compactRegion crosses the divergent checkpoint', async () => {
    const { host, session, ourCheckpointSeq } = await setupDivergent();

    const ex2 = appendExchange(session, host, { turn: 0, step: 1, userText: LONG_TEXT + ' U2', assistantText: LONG_TEXT + ' A2' });
    const seqBeforeNative = session.seq;

    const { engine, summarizeCalls } = await createProbeEngine(host, {
      config: { thresholdRatio: 0.8, headroomTokens: 1024, retainTokens: 10 },
    });
    const agent = { session, options: { provider: PROBE_PROVIDER, model: PROBE_MODEL } };
    const result = await engine.compactRegion(ourCheckpointSeq, ex2.assistantSeq, agent, undefined);

    expect(summarizeCalls.length).toBeGreaterThan(0);
    expect(result.shadowedSeqs).toContain(ourCheckpointSeq);
    expect(result.shadowedSeqs).toContain(ex2.userSeq);
    expect(result.shadowedSeqs).toContain(ex2.assistantSeq);

    const appended = session.snapshotEvents().slice(seqBeforeNative);
    expect(appended.map((e: any) => e.type)).toEqual([
      'compaction/start', 'compaction/summary', 'user/message', 'compaction/end',
    ]);
    expect([...session.surface.nodes]).toEqual([0, seqOf(appended[2])]);

    const folded = host.foldSurface(session.snapshotEvents());
    expect(folded.nodes).toEqual([...session.surface.nodes]);
  });
});

/** Parse `[originals: hX..hY, hN · context_retrieve]` back to the id set. */
function parseOriginals(text: string): string[] {
  const m = /\[originals: ([^\]]+) · context_retrieve\]/.exec(text);
  if (!m) throw new Error(`no originals locator in: ${text}`);
  const out: string[] = [];
  for (const part of m[1].split(', ')) {
    const range = /^h(\d+)\.\.h(\d+)$/.exec(part);
    if (range) {
      for (let n = Number(range[1]); n <= Number(range[2]); n++) out.push(`h${n}`);
    } else {
      out.push(part);
    }
  }
  return out;
}

describe('retrieval-index final-form checkpoint (Task 5)', () => {
  const FINAL_IDS = ['h0', 'h1', 'h2'] as HistoryBlockId[];
  const FINAL_TEXT = `${PURE}\n\n[originals: ${formatHistoryRefs(FINAL_IDS)} · context_retrieve]`;

  async function setupFinalForm() {
    const { host, session } = await createProbeSession('retrieval-index-final-form');
    appendSystem(session);
    appendRequestHeader(session);
    appendAndFold(session, host, ['turn/start', { turn: 0 }]);
    const ex1 = appendExchange(session, host, { turn: 0, step: 0, userText: LONG_TEXT, assistantText: LONG_TEXT });
    const ours = appendOurTransaction(session, host, {
      compactionId: 'probe-retrieval-final',
      shadowedSeqs: [ex1.userSeq, ex1.assistantSeq],
      turn: 0,
      summaryText: PURE,
      checkpointText: FINAL_TEXT,
    });
    return { host, session, ex1, ours, ourCheckpointSeq: seqOf(ours[2]) };
  }

  it('(a) final-form suffix survives append + fold; parsed ids round-trip; shadowedSeqs exact', async () => {
    const { host, session, ex1, ours } = await setupFinalForm();

    expect(ours[1].data.summary).toEqual([{ type: 'text', text: PURE }]);
    expect(ours[2].data.content).toEqual([{ type: 'text', text: FINAL_TEXT }]);
    // shadowedSeqs 精确等于被压 seq（范围未吞入其他节点）
    expect(ours[1].data.shadowedSeqs).toEqual([ex1.userSeq, ex1.assistantSeq]);

    const folded = host.foldSurface(session.snapshotEvents());
    expect(folded.nodes).toEqual([...session.surface.nodes]);
    const replayedCp = session.snapshotEvents().find((e: any) => e.seq === seqOf(ours[2]));
    expect(replayedCp.data.content).toEqual([{ type: 'text', text: FINAL_TEXT }]);
    // 解析回集合与生成输入一致（format → 落盘 → 解析往返）
    expect(parseOriginals(replayedCp.data.content[0].text)).toEqual([...FINAL_IDS]);
  });

  it('(b) native compactRegion crosses the final-form checkpoint', async () => {
    const { host, session, ourCheckpointSeq } = await setupFinalForm();

    const ex2 = appendExchange(session, host, { turn: 0, step: 1, userText: LONG_TEXT + ' U2', assistantText: LONG_TEXT + ' A2' });
    const seqBeforeNative = session.seq;
    const { engine, summarizeCalls } = await createProbeEngine(host, {
      config: { thresholdRatio: 0.8, headroomTokens: 1024, retainTokens: 10 },
    });
    const agent = { session, options: { provider: PROBE_PROVIDER, model: PROBE_MODEL } };
    const result = await engine.compactRegion(ourCheckpointSeq, ex2.assistantSeq, agent, undefined);

    expect(summarizeCalls.length).toBeGreaterThan(0);
    expect(result.shadowedSeqs).toContain(ourCheckpointSeq);
    expect(result.shadowedSeqs).toContain(ex2.userSeq);
    expect(result.shadowedSeqs).toContain(ex2.assistantSeq);

    const appended = session.snapshotEvents().slice(seqBeforeNative);
    expect(appended.map((e: any) => e.type)).toEqual([
      'compaction/start', 'compaction/summary', 'user/message', 'compaction/end',
    ]);
    expect([...session.surface.nodes]).toEqual([0, seqOf(appended[2])]);
    const folded = host.foldSurface(session.snapshotEvents());
    expect(folded.nodes).toEqual([...session.surface.nodes]);
  });
});
