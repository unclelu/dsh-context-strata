import { describe, expect, it } from 'vitest';
import {
  COMPRESSION_INDEXER_VERSION,
  PermanentLogError,
  foldCompressionLog,
  type LogRecord,
} from '../../src/core/compression-log.js';
import { METER_VERSION, meterTransaction } from '../../src/core/txbuilder.js';

const CHECKPOINT_TEXT = 'summary line\n\n[originals: h1..h2 · context_retrieve]';

function start(seq: number, id: string, time: number): LogRecord {
  return { seq, time, type: 'compaction/start', data: { compactionId: id, turn: 1 } };
}

function summary(
  seq: number,
  id: string,
  time: number,
  gross: number | null | undefined = 100,
  shadowedSeqs: number[] = [10, 11],
  text = CHECKPOINT_TEXT,
): LogRecord {
  return {
    seq, time, type: 'compaction/summary',
    data: {
      compactionId: id, turn: 1,
      summary: [{ type: 'text', text }],
      shadowedRange: { startSeq: shadowedSeqs[0], endSeq: shadowedSeqs.at(-1) },
      shadowedSeqs,
      ...(gross === undefined || gross === null ? {} : { shadowedTokenCount: gross }),
      provider: 'p', model: 'm',
    },
  };
}

function checkpoint(
  seq: number,
  id: string,
  time: number,
  blocks: unknown = [{ type: 'text', text: CHECKPOINT_TEXT }],
): LogRecord {
  return {
    seq, time, type: 'user/message',
    data: {
      role: 'user',
      content: blocks,
      source: { kind: 'compact-checkpoint', compactionId: id },
    },
    surfaceOp: { op: 'replace', startSeq: 10, endSeq: 11 },
    sourceEventSeqs: [10, 11],
  };
}

function end(
  seq: number,
  id: string,
  time: number,
  error?: unknown,
): LogRecord {
  return {
    seq, time, type: 'compaction/end',
    data: { compactionId: id, turn: 1, ...(error === undefined ? {} : { error }) },
  };
}

function pluginPluginRecords(prefix = 'strata:one', t = 1000): LogRecord[] {
  const id = prefix;
  return [
    start(1, id, t),
    summary(2, id, t + 1),
    checkpoint(3, id, t + 2),
    end(4, id, t + 3),
  ];
}

describe('compression log fold', () => {
  it('folds only successful plugin compress and meters the checkpoint, not the model summary', () => {
    const id = 'strata:one';
    const records = [
      start(1, 'native-11111111', 100),
      end(2, 'native-11111111', 101),
      start(3, id, 1000),
      summary(4, id, 1001, 100, [10, 11], 'model-only text'),
      checkpoint(5, id, 1002),
      end(6, id, 1003),
    ];
    const out = foldCompressionLog({ records, open: [], coveredSeq: 0, summarize: (text) => Math.ceil(text.length / 4) });
    const expected = meterTransaction(100, CHECKPOINT_TEXT);

    expect(out.facts).toEqual([{
      compactionId: id, kind: 'compress', startSeq: 3, endSeq: 6,
      completedAt: 1003, recordedAt: 1003,
      grossTokens: 100, summaryTokens: expected.summaryTokens, netTokens: expected.netTokens,
      meterVersion: METER_VERSION,
    }]);
    expect(out.open).toEqual([]);
    expect(out.coveredSeq).toBe(6);
    expect(out.facts[0]?.summaryTokens).not.toBe(Math.ceil('model-only text'.length / 4));
    expect(COMPRESSION_INDEXER_VERSION).toBeGreaterThanOrEqual(2);
  });

  it('keeps an unfinished attempt across batches and restart without producing a fact', () => {
    const id = 'strata:resume';
    const records = pluginPluginRecords(id, 5000);
    const first = foldCompressionLog({ records: records.slice(0, 2), open: [], coveredSeq: 0, summarize: () => 7 });
    expect(first.facts).toEqual([]);
    expect(first.coveredSeq).toBe(2);
    expect(first.open).toEqual([{
      compactionId: id, kind: 'compress', phase: 'summary', startSeq: 1,
      startedAt: 5000, grossTokens: 100, summaryTokens: null, meterVersion: null, updatedAt: 5001,
    }]);

    const rest = foldCompressionLog({ records: records.slice(2), open: structuredClone(first.open), coveredSeq: first.coveredSeq, summarize: () => 7 });
    expect(rest.facts).toHaveLength(1);
    expect(rest.facts[0]).toMatchObject({ startSeq: 1, endSeq: 4, summaryTokens: 7, netTokens: 93 });
    expect(rest.open).toEqual([]);
    expect(rest.coveredSeq).toBe(4);

    const again = foldCompressionLog({ records, open: [], coveredSeq: 0, summarize: () => 7 });
    expect(again).toEqual(foldCompressionLog({ records, open: [], coveredSeq: 0, summarize: () => 7 }));
  });

  it('tracks overlapping attempts independently and removes an error end', () => {
    const a = 'strata:a';
    const b = 'strata:b';
    const base = foldCompressionLog({
      records: [start(1, a, 10), start(2, b, 11), summary(3, a, 12, 50)],
      open: [], coveredSeq: 0, summarize: () => 5,
    });
    expect(base.open.map((o) => o.compactionId)).toEqual([a, b]);
    const out = foldCompressionLog({
      records: [checkpoint(4, a, 13), end(5, a, 14), end(6, b, 15, { message: 'aborted' })],
      open: base.open, coveredSeq: 3, summarize: () => 5,
    });
    expect(out.facts.map((f) => f.compactionId)).toEqual([a]);
    expect(out.open).toEqual([]);
  });

  it('allows a plugin compress attempt with no meter data and never invents zero', () => {
    const id = 'strata:nometer';
    const out = foldCompressionLog({
      records: [
        start(1, id, 10),
        summary(2, id, 11, null),
        checkpoint(3, id, 12, []),
        end(4, id, 13),
      ],
      open: [], coveredSeq: 0, summarize: () => { throw new Error('must not meter absent text'); },
    });
    expect(out.facts[0]).toMatchObject({ grossTokens: null, summaryTokens: null, netTokens: null, meterVersion: METER_VERSION });
  });

  it('accepts shadowedSeqs in surface order even when numeric seqs decrease', () => {
    const id = 'strata:surface-order';
    const out = foldCompressionLog({
      records: [
        start(1, id, 1000),
        // A later summary node can sit before older surface nodes after replace.
        summary(2, id, 1001, 100, [485, 346, 12]),
        checkpoint(3, id, 1002),
        end(4, id, 1003),
      ],
      open: [], coveredSeq: 0, summarize: () => 20,
    });
    expect(out.facts).toHaveLength(1);
    expect(out.facts[0]).toMatchObject({ compactionId: id, grossTokens: 100, summaryTokens: 20, netTokens: 80 });
    expect(out.open).toEqual([]);
  });

  it('rejects duplicate or non-integer shadowed seqs while ignoring their numeric order', () => {
    const cases: Array<[string, unknown]> = [
      ['duplicate seq', [485, 346, 485]],
      ['negative seq', [485, -1]],
      ['fractional seq', [485, 1.5]],
      ['string seq', [485, '346']],
    ];
    for (const [name, shadowedSeqs] of cases) {
      const records: LogRecord[] = [
        start(1, 'strata:x', 1000),
        { ...summary(2, 'strata:x', 1001), data: { ...(summary(2, 'strata:x', 1001).data as object), shadowedSeqs } },
        checkpoint(3, 'strata:x', 1002),
        end(4, 'strata:x', 1003),
      ];
      expect(() => foldCompressionLog({
        records, open: [], coveredSeq: 0, summarize: () => 20,
      }), name).toThrow(PermanentLogError);
    }
  });

  it('preserves negative net savings and concatenates text blocks for the actual checkpoint', () => {
    const id = 'strata:negative';
    const text = 'x'.repeat(400);
    const seen: string[] = [];
    const out = foldCompressionLog({
      records: pluginPluginRecords(id).map((r, i) => i === 2 ? checkpoint(3, id, 12, [{ type: 'text', text: 'x'.repeat(100) }, { type: 'text', text: 'x'.repeat(300) }]) : r),
      open: [], coveredSeq: 0, summarize: (t) => { seen.push(t); return Math.ceil(t.length / 4); },
    });
    expect(seen).toEqual([text]);
    expect(out.facts[0]).toMatchObject({ grossTokens: 100, summaryTokens: 100, netTokens: 0 });
    const short = foldCompressionLog({ records: pluginPluginRecords(id), open: [], coveredSeq: 0, summarize: () => 400 });
    expect(short.facts[0]).toMatchObject({ grossTokens: 100, summaryTokens: 400, netTokens: -300 });
  });

  it('ignores native and non-compress lifecycle transactions, including their checkpoints', () => {
    const records: LogRecord[] = [];
    let seq = 1;
    for (const id of ['native-22222222', 'strata:retire:one', 'strata:rewrite:two', 'strata:restore:three']) {
      records.push(start(seq++, id, 100), summary(seq++, id, 101), checkpoint(seq++, id, 102), end(seq++, id, 103));
    }
    const out = foldCompressionLog({ records, open: [], coveredSeq: 0, summarize: () => 6 });
    expect(out.facts).toEqual([]);
    expect(out.open).toEqual([]);
    expect(out.coveredSeq).toBe(records.length);
  });

  it('deduplicates repeated successful end events for the same already completed id', () => {
    const records = [...pluginPluginRecords(), end(5, 'strata:one', 1004)];
    const out = foldCompressionLog({ records, open: [], coveredSeq: 0, summarize: () => 6 });
    expect(out.facts).toHaveLength(1);
    expect(out.coveredSeq).toBe(5);
  });

  it.each([
    ['seq gap', [start(1, 'strata:x', 1), end(3, 'strata:x', 2)]],
    ['duplicate start', [start(1, 'strata:x', 1), start(2, 'strata:x', 2)]],
    ['missing id', [{ seq: 1, time: 1, type: 'compaction/start', data: { turn: 1 } }]],
    ['unknown compaction event', [{ seq: 1, time: 1, type: 'compaction/weird', data: { compactionId: 'strata:x' } }]],
    ['missing shadowed seqs', [start(1, 'strata:x', 1), { seq: 2, time: 2, type: 'compaction/summary', data: { compactionId: 'strata:x', shadowedTokenCount: 2 } }]],
    ['summary without start', [summary(1, 'strata:x', 1)]],
    ['end before checkpoint', [start(1, 'strata:x', 1), summary(2, 'strata:x', 2), end(3, 'strata:x', 3)]],
    ['negative gross', [start(1, 'strata:x', 1), summary(2, 'strata:x', 2, -1), checkpoint(3, 'strata:x', 3), end(4, 'strata:x', 4)]],
    ['fractional gross', [start(1, 'strata:x', 1), summary(2, 'strata:x', 2, 1.5), checkpoint(3, 'strata:x', 3), end(4, 'strata:x', 4)]],
    ['checkpoint with wrong id', [start(1, 'strata:x', 1), summary(2, 'strata:x', 2), checkpoint(3, 'strata:other', 3)]],
  ] as const)('rejects malformed or out-of-order logs: %s', (_name, records) => {
    expect(() => foldCompressionLog({ records: [...records], open: [], coveredSeq: 0, summarize: () => 1 }))
      .toThrow(PermanentLogError);
  });

  it('rejects a continuation whose first seq does not follow coveredSeq', () => {
    expect(() => foldCompressionLog({ records: [end(7, 'strata:x', 1)], open: [], coveredSeq: 5, summarize: () => 1 }))
      .toThrow(PermanentLogError);
  });
});
