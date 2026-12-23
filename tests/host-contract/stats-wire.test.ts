import { describe, expect, it } from 'vitest';
import {
  statsPageResponseRequiredSchema,
  statsRequestSchema,
  statsResponseSchema,
  type StatsPageResponse,
} from '../../src/contract/stats-schema.js';

const session = {
  sessionId: 's1', name: null, compressCount: 1, computableCount: 0, incompleteCount: 1,
  grossSum: null, summarySum: null, netSum: null, lastCompletedAt: 400, meterVersions: [1],
};

const readyPage = {
  contractVersion: 1,
  status: 'ok',
  kind: 'page',
  availability: 'ready',
  dataVersion: 'stats:0',
  observedAt: 500,
  meterVersions: [1],
  rollup: {
    coveredCount: 1, pendingCount: 0, failedCount: 0, unavailableCount: 0,
    compressCount: 1, computableCount: 0, incompleteCount: 1,
    grossSum: null, summarySum: null, netSum: null, lastCompletedAt: 400, lastUpdated: 401,
  },
  progress: { coveredCount: 1, pendingCount: 0, failedCount: 0, unavailableCount: 0 },
  sessions: [session],
  nextSessionsCursor: null,
  unavailable: null,
} satisfies StatsPageResponse;

describe('statistics wire contract v1', () => {
  it('accepts strict requests and rejects malformed, extra or out-of-range fields', () => {
    for (const request of [
      { contractVersion: 1, kind: 'page' },
      { contractVersion: 1, kind: 'sessions', sort: 'net', limit: 100 },
      { contractVersion: 1, kind: 'sessions', sessionId: 's1', limit: 1 },
      { contractVersion: 1, kind: 'facts', from: 400, to: 600, sessionId: 's1', limit: 20 },
    ]) expect(statsRequestSchema.safeParse(request).success).toBe(true);

    for (const request of [
      { contractVersion: 1, kind: 'page', extra: true },
      { contractVersion: 2, kind: 'page' },
      { contractVersion: 1, kind: 'page', limit: 0 },
      { contractVersion: 1, kind: 'page', limit: 101 },
      { contractVersion: 1, kind: 'page', limit: 1.5 },
      { contractVersion: 1, kind: 'sessions', sort: 'gross' },
      { contractVersion: 1, kind: 'sessions', cursor: '' },
      { contractVersion: 1, kind: 'sessions', sessionId: '' },
      { contractVersion: 1, kind: 'facts', from: 601, to: 600 },
      { contractVersion: 1, kind: 'facts', from: -1 },
      { contractVersion: 1, kind: 'facts', sessionId: '' },
    ]) expect(statsRequestSchema.safeParse(request).success, JSON.stringify(request)).toBe(false);
  });

  it('carries optional growthTokens with a finite-positive domain and required dual keys', () => {
    // Optional form: a positive value passes; zero/negative/non-finite/non-number reject.
    expect(statsResponseSchema.safeParse({ ...readyPage, growthTokens: 50000 }).success).toBe(true);
    expect(statsResponseSchema.safeParse(readyPage).success).toBe(true);
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, '50000', null]) {
      expect(
        statsResponseSchema.safeParse({ ...readyPage, growthTokens: bad }).success,
        `growthTokens=${String(bad)}`,
      ).toBe(false);
    }
    // Required form: both live keys must be present and well-typed.
    expect(statsPageResponseRequiredSchema.safeParse({
      ...readyPage, compressionEnabled: true, growthTokens: 50000,
    }).success).toBe(true);
    for (const missing of [
      { ...readyPage, growthTokens: 50000 },
      { ...readyPage, compressionEnabled: true },
      readyPage,
      { ...readyPage, compressionEnabled: true, growthTokens: 0 },
      { ...readyPage, compressionEnabled: 'yes', growthTokens: 50000 },
    ]) expect(statsPageResponseRequiredSchema.safeParse(missing).success).toBe(false);
  });

  it('carries optional page-only maintenance state and rejects malformed shapes', () => {
    const maintenance = {
      dbBytes: 409600, freelistPages: 3, pageCount: 100,
      lastMaintenance: { at: 1735574400000, freedBytes: -512, durationMs: 42 },
    };
    // Present: both base and required page schemas accept it (freedBytes may be negative).
    expect(statsResponseSchema.safeParse({ ...readyPage, maintenance }).success).toBe(true);
    expect(statsPageResponseRequiredSchema.safeParse({
      ...readyPage, compressionEnabled: true, growthTokens: 50000, maintenance,
    }).success).toBe(true);
    // Absent and never-ran (null lastMaintenance) forms stay valid on both.
    const neverRan = { ...maintenance, lastMaintenance: null };
    expect(statsResponseSchema.safeParse({ ...readyPage, maintenance: neverRan }).success).toBe(true);
    expect(statsPageResponseRequiredSchema.safeParse({
      ...readyPage, compressionEnabled: true, growthTokens: 50000,
    }).success).toBe(true);
    for (const bad of [
      { ...maintenance, dbBytes: -1 },
      { ...maintenance, freelistPages: 1.5 },
      { ...maintenance, pageCount: '100' },
      { ...maintenance, dbBytes: 2 ** 53 },
      { dbBytes: 1, freelistPages: 0, pageCount: 1 },
      { ...maintenance, extra: true },
      { ...maintenance, lastMaintenance: { at: -1, freedBytes: 0, durationMs: 0 } },
      { ...maintenance, lastMaintenance: { at: 1, freedBytes: 0.5, durationMs: 0 } },
      { ...maintenance, lastMaintenance: { at: 1, freedBytes: 0, durationMs: -1 } },
      { ...maintenance, lastMaintenance: { at: 1, freedBytes: 0, durationMs: 0, extra: 1 } },
      { ...maintenance, lastMaintenance: { at: 1, freedBytes: 0 } },
      null,
      'x',
    ]) expect(
      statsResponseSchema.safeParse({ ...readyPage, maintenance: bad }).success,
      JSON.stringify(bad),
    ).toBe(false);
    // Page-only: a sessions response carrying maintenance is rejected by strictness.
    const sessionsPage = {
      contractVersion: 1, status: 'ok', kind: 'sessions', availability: 'ready',
      dataVersion: 'stats:0', observedAt: 500, unavailable: null,
      sessions: [session], nextCursor: null,
    };
    expect(statsResponseSchema.safeParse(sessionsPage).success).toBe(true);
    expect(statsResponseSchema.safeParse({ ...sessionsPage, maintenance }).success).toBe(false);
  });

  it('keeps stored null distinct from real zero and rejects non-safe integers', () => {
    const parsed = statsResponseSchema.parse(readyPage);
    expect(parsed).toMatchObject({
      status: 'ok', sessions: [{ netSum: null, grossSum: null, compressCount: 1 }],
      rollup: { netSum: null, compressCount: 1 },
    });
    const zero = structuredClone(readyPage) as unknown as {
      sessions: { netSum: number | null; grossSum: number | null }[];
      rollup: { netSum: number | null; grossSum: number | null };
    };
    zero.sessions[0]!.netSum = 0;
    zero.rollup.netSum = 0;
    zero.rollup.grossSum = 0;
    zero.sessions[0]!.grossSum = 0;
    expect(statsResponseSchema.parse(zero)).toMatchObject({
      sessions: [{ netSum: 0, grossSum: 0 }], rollup: { netSum: 0, grossSum: 0 },
    });
    expect(statsResponseSchema.safeParse({
      ...readyPage, rollup: { ...readyPage.rollup, grossSum: Number.MAX_SAFE_INTEGER + 1 },
    }).success).toBe(false);
  });

  it('keeps old session rows readable and carries optional subagent identity separately from numbers', () => {
    expect(statsResponseSchema.parse(readyPage)).toMatchObject({
      sessions: [{ sessionId: 's1', name: null, compressCount: 1 }],
    });
    const identified = structuredClone(readyPage) as unknown as { sessions: Record<string, unknown>[] };
    Object.assign(identified.sessions[0]!, {
      sessionKind: 'subagent',
      parentSessionId: 'parent-1',
      parentSessionName: null,
    });
    expect(statsResponseSchema.parse(identified)).toMatchObject({
      sessions: [{
        sessionId: 's1', name: null, sessionKind: 'subagent', parentSessionId: 'parent-1',
        parentSessionName: null, compressCount: 1,
      }],
    });
    for (const [field, value] of [
      ['sessionKind', 'side'],
      ['sessionKind', ''],
      ['parentSessionId', ''],
      ['parentSessionName', ''],
      ['parentSessionId', 42],
      ['parentSessionName', {}],
    ] as const) {
      const invalid = structuredClone(identified) as unknown as { sessions: Record<string, unknown>[] };
      invalid.sessions[0]![field] = value;
      expect(statsResponseSchema.safeParse(invalid).success, `${field}=${JSON.stringify(value)}`).toBe(false);
    }
  });

  it('enforces availability invariants and strict response objects', () => {
    expect(statsResponseSchema.safeParse({ ...readyPage, extra: 1 }).success).toBe(false);
    expect(statsResponseSchema.safeParse({ ...readyPage, contractVersion: 2 }).success).toBe(false);
    expect(statsResponseSchema.safeParse({ ...readyPage, dataVersion: null }).success).toBe(false);
    expect(statsResponseSchema.safeParse({ ...readyPage, availability: 'initializing' }).success).toBe(false);
    expect(statsResponseSchema.safeParse({
      ...readyPage, availability: 'initializing', dataVersion: null, rollup: null,
      sessions: [], meterVersions: [],
    }).success).toBe(true);
    expect(statsResponseSchema.safeParse({
      ...readyPage, availability: 'unavailable', dataVersion: null, rollup: null, progress: null,
      sessions: [], meterVersions: [],
      unavailable: { code: 'worker-exited', message: 'gone', retryable: true },
    }).success).toBe(true);
    expect(statsResponseSchema.safeParse({
      ...readyPage, availability: 'unavailable', dataVersion: null, rollup: null, progress: null,
      meterVersions: [], unavailable: { code: 'worker-exited', message: 'gone', retryable: true },
    }).success).toBe(false);
    expect(statsResponseSchema.safeParse({
      ...readyPage, availability: 'unavailable', dataVersion: null, rollup: null, progress: null,
      sessions: [], meterVersions: [],
    }).success).toBe(false);
  });

  it('represents cursor invalidation as a strict versioned error', () => {
    expect(statsResponseSchema.parse({
      contractVersion: 1, status: 'error',
      error: { code: 'cursor-invalid', message: 'data changed', retryable: false },
    })).toMatchObject({ status: 'error', error: { code: 'cursor-invalid' } });
    expect(statsResponseSchema.safeParse({
      contractVersion: 1, status: 'error',
      error: { code: 'cursor-invalid', message: 'data changed', retryable: false, extra: true },
    }).success).toBe(false);
    expect(statsResponseSchema.safeParse({
      contractVersion: 1, status: 'error', error: { code: 'something-else', message: 'x', retryable: false },
    }).success).toBe(false);
  });

  it('validates strict on-demand summary requests with bounded ids', () => {
    const valid = { contractVersion: 1, kind: 'summary', sessionId: 's1', compactionId: 'strata:c1' };
    expect(statsRequestSchema.safeParse(valid).success).toBe(true);
    expect(statsRequestSchema.safeParse({ ...valid, compactionId: 'c'.repeat(1024) }).success).toBe(true);
    expect(statsRequestSchema.safeParse({ ...valid, sessionId: 's'.repeat(1024) }).success).toBe(true);
    for (const bad of [
      { ...valid, extra: true },
      { ...valid, sessionId: '' },
      { ...valid, compactionId: '' },
      { ...valid, sessionId: 's'.repeat(1025) },
      { ...valid, compactionId: 'c'.repeat(1025) },
      { ...valid, kind: 'facts' },
      { ...valid, contractVersion: 2 },
      { contractVersion: 1, kind: 'summary', sessionId: 's1' },
      { contractVersion: 1, kind: 'summary', sessionId: 's1', compactionId: 42 },
    ]) expect(statsRequestSchema.safeParse(bad).success, JSON.stringify(bad).slice(0, 120)).toBe(false);
  });

  it('keeps summary responses strict and distinguishes readable, missing, and retryable/unavailable bodies', () => {
    const base = { contractVersion: 1, status: 'ok', kind: 'summary' };
    const available = { state: 'available', text: '当时的摘要正文', message: null, retryable: false };
    const missing = { state: 'missing', text: null, message: '原始日志已移除', retryable: false };
    const unavailable = { state: 'unavailable', text: null, message: '请稍后重试', retryable: true };
    for (const summary of [available, missing, unavailable]) {
      expect(statsResponseSchema.parse({ ...base, summary })).toEqual({ ...base, summary });
    }
    for (const summary of [
      { ...available, text: '' },
      { ...available, message: '不应带提示' },
      { ...available, retryable: true },
      { ...missing, retryable: true },
      { ...missing, text: 'missing 不能带正文' },
      { ...missing, message: '' },
      { ...unavailable, text: 'unavailable 不能带正文' },
      { ...unavailable, message: '' },
      { ...unavailable, retryable: 'yes' },
      { ...available, extra: 1 },
      { ...missing, state: 'unknown' },
    ]) expect(statsResponseSchema.safeParse({ ...base, summary }).success, JSON.stringify(summary)).toBe(false);
    for (const bad of [
      { ...base, summary: available, extra: true },
      { ...base, summary: available, availability: 'ready' },
      { ...base, summary: available, dataVersion: 'stats:1' },
      { ...base, summary: null },
      { contractVersion: 2, status: 'ok', kind: 'summary', summary: available },
      { contractVersion: 1, status: 'error', kind: 'summary', summary: available },
    ]) expect(statsResponseSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  });
});
