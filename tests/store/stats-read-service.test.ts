import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore } from '../../src/store/store-client.js';
import { IndexRepository, type FactCandidate } from '../../src/store/index-repository.js';
import { statsQueryPlan } from '../../src/store/workers/stats-queries.mjs';
import { StatsReadService } from '../../src/stats/read-service.js';
import type {
  StatsErrorResponse,
  StatsFactsResponse,
  StatsPageResponse,
  StatsSessionsResponse,
} from '../../src/contract/stats-schema.js';
import { DatabaseSync } from 'node:sqlite';

const dirs: string[] = [];
const stores: Awaited<ReturnType<typeof openStore>>[] = [];

afterEach(async () => {
  for (const store of stores.splice(0)) await store.close().catch(() => undefined);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function fresh(readWorkers = 1) {
  const dir = mkdtempSync(join(tmpdir(), 'strata-stats-'));
  dirs.push(dir);
  const dbPath = join(dir, 'strata.sqlite3');
  const store = await openStore({ dbPath, readWorkers });
  stores.push(store);
  return { dbPath, store, repo: new IndexRepository(store) };
}

const fact = (
  compactionId: string,
  completedAt: number,
  grossTokens: number | null,
  summaryTokens: number | null,
  netTokens: number | null,
  meterVersion = 1,
  startSeq = 1,
): FactCandidate => ({
  compactionId, kind: 'compress', startSeq, endSeq: startSeq + 1, completedAt, recordedAt: completedAt,
  grossTokens, summaryTokens, netTokens, meterVersion,
});

async function seed(repo: IndexRepository, sessionId: string, facts: FactCandidate[]) {
  const identity = `identity-${sessionId}`;
  const now = 1_000;
  await repo.registerSource({ sessionId, logIdentity: identity, targetSeq: 100, now });
  const lease = await repo.claim({ sessionId, owner: 'stats-test', now, leaseMs: 10_000 });
  if (!lease) throw new Error('lease unavailable');
  await repo.commitBatch({
    lease: { sessionId: lease.sessionId, owner: lease.owner, epoch: lease.epoch },
    now: now + 1,
    baseline: lease.baseline,
    mode: 'append',
    logIdentity: identity,
    targetSeq: 100,
    coveredSeq: 100,
    readOffset: 101,
    indexerVersion: 1,
    facts,
    open: [],
    outcome: { status: 'ready' },
  });
}

async function seedDataset(repo: IndexRepository) {
  await seed(repo, 's1', [
    fact('strata:f1a', 500, 100, 30, 70, 1, 1),
    fact('strata:f1b', 600, 50, 60, -10, 1, 3),
    fact('strata:f1c', 600, 10, 10, 0, 1, 5),
  ]);
  await seed(repo, 's2', [fact('strata:f2', 400, null, null, null, 2, 7)]);
  await seed(repo, 's3', [fact('strata:f3', 400, 10, 0, 10, 1, 9)]);
  await seed(repo, 's4', [fact('strata:f4', 400, 20, 10, 10, 1, 11)]);
}

const page = (limit?: number) => ({ contractVersion: 1, kind: 'page', ...(limit === undefined ? {} : { limit }) }) as const;
const sessions = (sort?: 'net' | 'count' | 'recent', limit?: number, cursor?: string) => ({
  contractVersion: 1, kind: 'sessions',
  ...(sort === undefined ? {} : { sort }), ...(limit === undefined ? {} : { limit }),
  ...(cursor === undefined ? {} : { cursor }),
}) as const;
const facts = (options: { from?: number; to?: number; sessionId?: string; limit?: number; cursor?: string } = {}) => ({
  contractVersion: 1, kind: 'facts', ...options,
}) as const;

describe('statistics read service over real SQLite', () => {
  it('keeps initializing, NULL and a real zero distinct, then serves rollup, versions and bounded names', async () => {
    const { store, repo } = await fresh();
    const service = new StatsReadService(store, {
      now: () => 9_000,
      resolveSessionName: (id) => id === 's1' ? 'First session' : (() => { throw new Error('directory offline'); })(),
    });
    const before = await service.read(page(10)) as StatsPageResponse;
    expect(before).toMatchObject({
      status: 'ok', kind: 'page', availability: 'initializing', dataVersion: null, observedAt: 9_000,
      rollup: null, sessions: [], nextSessionsCursor: null, meterVersions: [],
      progress: { coveredCount: 0, pendingCount: 0, failedCount: 0, unavailableCount: 0 },
    });
    expect(await service.read(sessions('net', 10))).toMatchObject({
      status: 'ok', kind: 'sessions', availability: 'initializing', dataVersion: null, sessions: [], nextCursor: null,
    });

    await seed(repo, 'empty-net', [fact('strata:null', 400, null, null, null, 2, 1)]);
    const ready = await service.read(page(10)) as StatsPageResponse;
    expect(ready.availability).toBe('ready');
    expect(ready.dataVersion).toMatch(/^stats:\d+$/);
    expect(ready.rollup).toMatchObject({
      compressCount: 1, computableCount: 0, grossSum: null, summarySum: null, netSum: null, lastCompletedAt: 400,
    });
    expect(ready.meterVersions).toEqual([2]);
    expect(ready.sessions[0]).toMatchObject({
      sessionId: 'empty-net', name: null, compressCount: 1, grossSum: null, summarySum: null, netSum: null,
    });

    const { store: store2, repo: repo2 } = await fresh();
    await seedDataset(repo2);
    const service2 = new StatsReadService(store2, {
      now: () => 9_001,
      resolveSessionName: (id) => {
        if (id === 's1') return 'First session';
        if (id === 's3') throw new Error('directory offline');
        return null;
      },
    });
    const dataset = await service2.read(page(10)) as StatsPageResponse;
    expect(dataset.availability).toBe('ready');
    expect(dataset.meterVersions).toEqual([1, 2]);
    expect(dataset.rollup).toMatchObject({
      compressCount: 6, computableCount: 5, incompleteCount: 1,
      grossSum: 190, summarySum: 110, netSum: 80, lastCompletedAt: 600,
    });
    // page 内嵌榜单与默认排序一致：按最近完成排（s1=600 在前，其余 400 按 session_id 升序）。
    expect(dataset.sessions.map((row) => row.sessionId)).toEqual(['s1', 's2', 's3', 's4']);
    expect(dataset.sessions[0]).toMatchObject({ name: 'First session', compressCount: 3, netSum: 60, grossSum: 160, summarySum: 100 });
    expect(dataset.sessions[2]).toMatchObject({ name: null, netSum: 10 });
    expect(dataset.sessions[1]).toMatchObject({ name: null, netSum: null, grossSum: null, summarySum: null });
  });

  it('uses stable keyset pagination for every session order and binds cursors to the committed revision', async () => {
    const { store, repo } = await fresh();
    await seedDataset(repo);
    const service = new StatsReadService(store, {
      resolveSessionName: () => new Promise(() => undefined),
      nameTimeoutMs: 5,
    });
    for (const [sort, expected] of [
      ['net', ['s1', 's3', 's4', 's2']],
      ['count', ['s1', 's2', 's3', 's4']],
      ['recent', ['s1', 's2', 's3', 's4']],
    ] as const) {
      const ids: string[] = [];
      let cursor: string | undefined;
      for (let guard = 0; guard < 10; guard++) {
        const response = await service.read(sessions(sort, 2, cursor)) as StatsSessionsResponse;
        expect(response.availability).toBe('ready');
        expect(response.sessions.every((row) => row.name === null)).toBe(true);
        ids.push(...response.sessions.map((row) => row.sessionId));
        if (!response.nextCursor) break;
        cursor = response.nextCursor;
      }
      expect(ids).toEqual(expected);
    }

    const first = await service.read(sessions('net', 2)) as StatsSessionsResponse;
    expect(first.nextCursor).not.toBeNull();
    const wrongSort = await service.read(sessions('count', 2, first.nextCursor!)) as StatsErrorResponse;
    expect(wrongSort).toMatchObject({ status: 'error', error: { code: 'cursor-invalid' } });
    expect(await service.read(sessions('net', 2, 'not-a-cursor'))).toMatchObject({
      status: 'error', error: { code: 'cursor-invalid' },
    });

    await seed(repo, 's5', [fact('strata:f5', 700, 100, 0, 100, 1, 13)]);
    expect(await service.read(sessions('net', 2, first.nextCursor!))).toMatchObject({
      status: 'error', error: { code: 'cursor-invalid' },
    });
    const reset = await service.read(page(2)) as StatsPageResponse;
    expect(reset.dataVersion).not.toBe(first.dataVersion);
    expect(reset.nextSessionsCursor).not.toBeNull();
  });

  it('labels subagents with their creation label and parent title without changing rows, sums or cursors', async () => {
    const { store, repo } = await fresh();
    await seed(repo, 'parent-1', [fact('strata:parent', 700, 100, 0, 100, 1, 1)]);
    await seed(repo, 'child-1', [
      fact('strata:child-a', 800, 80, 20, 60, 1, 1),
      fact('strata:child-b', 810, 20, 10, 10, 1, 3),
    ]);
    await seed(repo, 'child-2', [fact('strata:child-two', 820, 30, 10, 20, 1, 1)]);
    const lookedUp: string[] = [];
    const resolveSessionIdentity = vi.fn(async (id: string) => {
      lookedUp.push(id);
      if (id === 'parent-1') return { sessionKind: 'session' as const, name: '父会话标题', parentSessionId: null };
      if (id === 'child-1') return { sessionKind: 'subagent' as const, name: '编写真实多进程验收', parentSessionId: 'parent-1' };
      if (id === 'child-2') return { sessionKind: 'subagent' as const, name: null, parentSessionId: 'missing-parent' };
      return null;
    });
    const service = new StatsReadService(store, { now: () => 9_000, resolveSessionIdentity });

    const response = await service.read(page(10)) as StatsPageResponse;
    expect(response.availability).toBe('ready');
    const byId = new Map(response.sessions.map((row) => [row.sessionId, row]));
    expect(byId.get('parent-1')).toMatchObject({
      sessionKind: 'session', name: '父会话标题', parentSessionId: null, parentSessionName: null,
      compressCount: 1, netSum: 100,
    });
    expect(byId.get('child-1')).toMatchObject({
      sessionKind: 'subagent', name: '编写真实多进程验收', parentSessionId: 'parent-1', parentSessionName: '父会话标题',
      compressCount: 2, computableCount: 2, incompleteCount: 0, grossSum: 100, summarySum: 30, netSum: 70,
      lastCompletedAt: 810, meterVersions: [1],
    });
    expect(byId.get('child-2')).toMatchObject({
      sessionKind: 'subagent', name: null, parentSessionId: 'missing-parent', parentSessionName: null,
      compressCount: 1, netSum: 20,
    });
    expect(lookedUp).toEqual(expect.arrayContaining(['parent-1', 'child-1', 'child-2', 'missing-parent']));
    expect(response.rollup).toMatchObject({ compressCount: 4, grossSum: 230, summarySum: 40, netSum: 190 });

    const sorted = await service.read(sessions('net', 2)) as StatsSessionsResponse;
    expect(sorted.sessions).toHaveLength(2);
    expect(sorted.sessions[0]).toMatchObject({
      sessionId: 'parent-1', sessionKind: 'session', name: '父会话标题',
    });
    expect(sorted.sessions[1]).toMatchObject({
      sessionId: 'child-1', sessionKind: 'subagent', name: '编写真实多进程验收', parentSessionName: '父会话标题',
    });
  });

  it('shares one bounded name budget across rows and parent lookups; timeout only drops display metadata', async () => {
    const { store, repo } = await fresh();
    await seed(repo, 'child-slow', [fact('strata:slow', 900, 12, 4, 8, 1, 1)]);
    const parent = new Promise<{ sessionKind: 'session'; name: string; parentSessionId: null }>((resolve) => {
      setTimeout(() => resolve({ sessionKind: 'session', name: '迟到的父标题', parentSessionId: null }), 500);
    });
    const service = new StatsReadService(store, {
      nameTimeoutMs: 20,
      resolveSessionIdentity: async (id) => id === 'child-slow'
        ? { sessionKind: 'subagent', name: '子代理标签', parentSessionId: 'parent-slow' }
        : parent,
    });
    const started = Date.now();
    const response = await service.read(page(10)) as StatsPageResponse;
    expect(Date.now() - started).toBeLessThan(250);
    expect(response.sessions).toHaveLength(1);
    expect(response.sessions[0]).toMatchObject({
      sessionId: 'child-slow', sessionKind: 'subagent', name: '子代理标签',
      parentSessionId: 'parent-slow', parentSessionName: null, compressCount: 1, netSum: 8,
    });
    expect(response.rollup).toMatchObject({ compressCount: 1, netSum: 8 });
  });

  it('pages facts newest-first by time and compaction id, filters inclusively by session, and rejects a rebound cursor', async () => {
    const { store, repo } = await fresh();
    await seedDataset(repo);
    const service = new StatsReadService(store, { resolveSessionName: () => null });

    const all: string[] = [];
    let cursor: string | undefined;
    for (let guard = 0; guard < 10; guard++) {
      const response = await service.read(facts({ from: 400, to: 600, limit: 2, cursor })) as StatsFactsResponse;
      expect(response.availability).toBe('ready');
      all.push(...response.facts.map((row) => `${row.completedAt}:${row.sessionId}:${row.compactionId}`));
      if (!response.nextCursor) break;
      cursor = response.nextCursor;
    }
    expect(all).toEqual([
      '600:s1:strata:f1c', '600:s1:strata:f1b', '500:s1:strata:f1a',
      '400:s4:strata:f4', '400:s3:strata:f3', '400:s2:strata:f2',
    ]);

    const s1First = await service.read(facts({ from: 500, to: 600, sessionId: 's1', limit: 2 })) as StatsFactsResponse;
    expect(s1First.facts.map((row) => row.compactionId)).toEqual(['strata:f1c', 'strata:f1b']);
    expect(s1First.nextCursor).not.toBeNull();
    const s1Second = await service.read(facts({ from: 500, to: 600, sessionId: 's1', limit: 2, cursor: s1First.nextCursor! })) as StatsFactsResponse;
    expect(s1Second.facts.map((row) => row.compactionId)).toEqual(['strata:f1a']);
    expect(s1Second.nextCursor).toBeNull();

    const inclusive = await service.read(facts({ from: 600, to: 600, sessionId: 's1' })) as StatsFactsResponse;
    expect(inclusive.facts.map((row) => row.compactionId)).toEqual(['strata:f1c', 'strata:f1b']);
    expect(await service.read(facts({ from: 600, to: 600, sessionId: 's1', cursor: s1First.nextCursor! }))).toMatchObject({
      status: 'error', error: { code: 'cursor-invalid' },
    });
    expect(await service.read(facts({ from: 601, to: 600 }))).toMatchObject({
      status: 'error', error: { code: 'invalid-request' },
    });

    const pageFirst = await service.read(page(2)) as StatsPageResponse;
    expect(pageFirst.nextSessionsCursor).not.toBeNull();
    await seed(repo, 's6', [fact('strata:f6', 800, 10, 0, 10, 1, 15)]);
    expect(await service.read(facts({ from: 400, to: 600, limit: 2, cursor: cursor! }))).toMatchObject({
      status: 'error', error: { code: 'cursor-invalid' },
    });
  });

  it('rejects non-strict requests and out-of-range limits at the wire boundary', async () => {
    const { store } = await fresh();
    const service = new StatsReadService(store);
    for (const bad of [
      page(0), page(101), page(1.5), { ...page(1), extra: true },
      { contractVersion: 2, kind: 'page' }, { contractVersion: 1, kind: 'unknown' },
      { contractVersion: 1, kind: 'facts', from: -1 },
      { contractVersion: 1, kind: 'sessions', cursor: '' },
    ]) {
      expect(await service.read(bad)).toMatchObject({
        status: 'error', error: { code: 'invalid-request', retryable: false },
      });
    }
  });

  it('continues a net ranking through negative totals and its NULL tail', async () => {
    const { store, repo } = await fresh();
    await seed(repo, 'positive', [fact('strata:pos', 500, 100, 10, 90, 1, 1)]);
    await seed(repo, 'negative', [fact('strata:neg', 500, 10, 40, -30, 1, 3)]);
    await seed(repo, 'unknown', [fact('strata:unknown', 500, null, null, null, 1, 5)]);
    const service = new StatsReadService(store);
    const ids: string[] = [];
    let cursor: string | undefined;
    for (let guard = 0; guard < 6; guard++) {
      const response = await service.read(sessions('net', 1, cursor)) as StatsSessionsResponse;
      expect(response.availability).toBe('ready');
      ids.push(...response.sessions.map((row) => row.sessionId));
      if (!response.nextCursor) break;
      cursor = response.nextCursor;
    }
    expect(ids).toEqual(['positive', 'negative', 'unknown']);
  });

  it('serves a single session row by sessionId without ranking or cursor handling', async () => {
    const { store, repo } = await fresh();
    await seedDataset(repo);
    const service = new StatsReadService(store);
    // The lowest-ranked session still answers directly; limit does not page it away.
    const single = await service.read({
      contractVersion: 1, kind: 'sessions', sessionId: 's4', limit: 1, sort: 'count',
    }) as StatsSessionsResponse;
    expect(single).toMatchObject({
      status: 'ok', kind: 'sessions', availability: 'ready', nextCursor: null,
      sessions: [{ sessionId: 's4', compressCount: 1 }],
    });
    // No such row is a legal ready + empty answer, never an error.
    const missing = await service.read({
      contractVersion: 1, kind: 'sessions', sessionId: 'no-such-session', limit: 1,
    }) as StatsSessionsResponse;
    expect(missing).toMatchObject({
      status: 'ok', kind: 'sessions', availability: 'ready', sessions: [], nextCursor: null,
    });
    // With sessionId the cursor is short-circuited: even a garbage cursor is ignored.
    const withCursor = await service.read({
      contractVersion: 1, kind: 'sessions', sessionId: 's2', limit: 1, cursor: 'not-a-real-cursor',
    }) as StatsSessionsResponse;
    expect(withCursor).toMatchObject({
      status: 'ok', kind: 'sessions', availability: 'ready', nextCursor: null,
      sessions: [{ sessionId: 's2' }],
    });
  });

  it('reports an inconsistent read model as unavailable without exposing its totals', async () => {
    const { dbPath, store, repo } = await fresh();
    await seedDataset(repo);
    const service = new StatsReadService(store);
    const raw = new DatabaseSync(dbPath);
    try {
      raw.exec('UPDATE store_rollup SET read_model_stale = 1 WHERE id = 1');
      const before = await service.read(page(10)) as StatsPageResponse;
      expect(before).toMatchObject({
        status: 'ok', kind: 'page', availability: 'unavailable', dataVersion: null,
        rollup: null, progress: null, sessions: [], nextSessionsCursor: null, meterVersions: [],
        unavailable: { code: 'stale-read-model', retryable: true },
      });
      expect(await service.read(sessions('net', 10))).toMatchObject({
        status: 'ok', availability: 'unavailable', sessions: [], nextCursor: null,
        unavailable: { code: 'stale-read-model', retryable: true },
      });
      expect(await service.read(facts({ limit: 10 }))).toMatchObject({
        status: 'ok', availability: 'unavailable', facts: [], nextCursor: null,
        unavailable: { code: 'stale-read-model', retryable: true },
      });
      raw.exec('UPDATE store_rollup SET read_model_stale = 0 WHERE id = 1');
    } finally {
      raw.close();
    }
    const after = await service.read(page(10)) as StatsPageResponse;
    expect(after).toMatchObject({ availability: 'ready', rollup: { netSum: 80, compressCount: 6 } });
  });

  it('reports a stale read model before rejecting cursors issued at an earlier revision', async () => {
    const { dbPath, store, repo } = await fresh();
    await seedDataset(repo);
    const service = new StatsReadService(store);
    const firstSessions = await service.read(sessions('net', 2)) as StatsSessionsResponse;
    const firstFacts = await service.read(facts({ limit: 2 })) as StatsFactsResponse;
    expect(firstSessions.nextCursor).not.toBeNull();
    expect(firstFacts.nextCursor).not.toBeNull();
    const raw = new DatabaseSync(dbPath);
    try {
      raw.exec('UPDATE store_rollup SET read_model_stale = 1 WHERE id = 1');
      const stale = await service.read(sessions('net', 2, firstSessions.nextCursor!));
      expect(stale).toMatchObject({
        status: 'ok', kind: 'sessions', availability: 'unavailable', dataVersion: null,
        sessions: [], nextCursor: null,
        unavailable: { code: 'stale-read-model', retryable: true },
      });
      const staleFacts = await service.read(facts({ limit: 2, cursor: firstFacts.nextCursor! }));
      expect(staleFacts).toMatchObject({
        status: 'ok', kind: 'facts', availability: 'unavailable', dataVersion: null,
        facts: [], nextCursor: null,
        unavailable: { code: 'stale-read-model', retryable: true },
      });
    } finally {
      raw.close();
    }
  });

  it('rejects an unencodable page cursor through the wire contract instead of throwing', async () => {
    const cases = [
      {
        sessionId: 's'.repeat(3_100), compactionId: 'strata:long-session',
        requests: [page(1), sessions('net', 1), facts({ limit: 1 })],
      },
      {
        sessionId: 'short', compactionId: `strata:${'f'.repeat(3_100)}`,
        requests: [facts({ limit: 1 })],
      },
    ];
    for (const item of cases) {
      const { store, repo } = await fresh();
      await seed(repo, item.sessionId, [fact(item.compactionId, 500, 10, 4, 6, 1, 1)]);
      const service = new StatsReadService(store);
      for (const request of item.requests) {
        const response = await service.read(request);
        expect(response).toMatchObject({
          status: 'error', error: { code: 'invalid-request', retryable: false },
        });
      }
    }
  });

  it('drops a page whose identity lookup outlives an abort', async () => {
    const { store, repo } = await fresh();
    await seedDataset(repo);
    let release!: (value: null) => void;
    const blocked = new Promise<null>((resolve) => { release = resolve; });
    let started!: () => void;
    const lookupStarted = new Promise<void>((resolve) => { started = resolve; });
    const ctrl = new AbortController();
    const read = new StatsReadService(store, {
      resolveSessionIdentity: () => {
        started();
        return blocked;
      },
      nameTimeoutMs: 1_000,
    }).read(page(2), { signal: ctrl.signal });
    await lookupStarted;
    ctrl.abort();
    release(null);
    await expect(read).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('does not read facts for the overview and keeps every query on an index or primary key', async () => {
    const { dbPath, repo } = await fresh();
    await seedDataset(repo);
    const raw = new DatabaseSync(dbPath);
    try {
      const plan = statsQueryPlan(raw);
      // The overview query must not mention compaction_fact at all.
      expect(plan.rollup.join(' ')).not.toContain('compaction_fact');
      expect(plan.net.join(' ')).not.toContain('compaction_fact');
      expect(plan.net.join(' ')).toContain('stats_net');
      expect(plan.count.join(' ')).toContain('stats_count');
      expect(plan.recent.join(' ')).toContain('stats_recent');
      expect(plan.facts.join(' ')).toContain('facts_time');
      expect(plan.factsBySession.join(' ')).toContain('facts_session_time');
      // Single-session lookup stays on the session_stats primary-key face.
      expect(plan.sessionsById.join(' ')).toMatch(/SEARCH session_stats/);
      expect(plan.sessionsById.join(' ')).not.toMatch(/SCAN session_stats/);
      for (const details of Object.values(plan)) {
        expect(details.join(' ')).not.toMatch(/SCAN (compaction_fact|session_stats)(?! USING (COVERING )?INDEX)/);
        expect(details.join(' ')).not.toContain('TEMP B-TREE');
      }
      for (const [name, details] of Object.entries(plan)) {
        if (name.endsWith('Next') || name.endsWith('NextValue') || name.endsWith('NextNull')) {
          expect(details.join(' '), name).not.toMatch(/SCAN (session_stats|compaction_fact)/);
          expect(details.join(' '), name).toMatch(/SEARCH (session_stats|compaction_fact) USING INDEX/);
        }
      }
    } finally {
      raw.close();
    }
  });

  it('fails an in-flight read when read Workers terminate, then serves the committed snapshot after reopening', async () => {
    const { dbPath, store, repo } = await fresh();
    await seedDataset(repo);
    const before = await new StatsReadService(store).read(page(2)) as StatsPageResponse;
    expect(before.availability).toBe('ready');
    await store.close();

    const stalled = await openStore({
      dbPath,
      readWorkers: 1,
      workerUrl: new URL('./fixtures/stalled-read-worker.mjs', import.meta.url),
    });
    stores.push(stalled);
    const pending = new StatsReadService(stalled).read(page(2));
    await new Promise((resolve) => setTimeout(resolve, 25));
    await stalled.terminateReaders();
    const failed = await pending;
    expect(failed).toMatchObject({
      status: 'ok', kind: 'page', availability: 'unavailable', dataVersion: null, sessions: [],
      unavailable: { code: 'worker-exited', retryable: true },
    });

    const reopened = await openStore({ dbPath, readWorkers: 2 });
    stores.push(reopened);
    const after = await new StatsReadService(reopened).read(page(2)) as StatsPageResponse;
    expect(after).toMatchObject({
      status: 'ok', availability: 'ready', dataVersion: before.dataVersion,
      rollup: before.rollup, progress: before.progress,
    });
    expect(after.sessions.map((row) => row.sessionId)).toEqual(['s1', 's2']);
  });
});

describe('on-demand historical summaries', () => {
  const summaryRequest = {
    contractVersion: 1 as const, kind: 'summary' as const, sessionId: 's1', compactionId: 'strata:c1',
  };
  const bare = new StatsReadService({} as any);

  it('returns available text only from the resolver, forwards abort signals, and omits availability metadata', async () => {
    const resolveSummary = vi.fn(async () => ({ state: 'available' as const, text: '当时的摘要正文' }));
    const service = new StatsReadService({} as any, { now: () => 9_123, resolveSummary });
    const ctrl = new AbortController();
    const result = await service.read(summaryRequest, { signal: ctrl.signal });
    expect(resolveSummary).toHaveBeenCalledWith('s1', 'strata:c1', { signal: ctrl.signal });
    expect(result).toEqual({
      contractVersion: 1, status: 'ok', kind: 'summary',
      summary: { state: 'available', text: '当时的摘要正文', message: null, retryable: false },
    });
    expect(result).not.toHaveProperty('availability');
    expect(result).not.toHaveProperty('dataVersion');
    expect(result).not.toHaveProperty('rollup');
  });

  it('maps empty text to missing and preserves explicit missing/unavailable states and retryability', async () => {
    const empty = new StatsReadService({} as any, { resolveSummary: async () => ({ state: 'available', text: '' }) });
    expect((await empty.read(summaryRequest) as any).summary).toMatchObject({
      state: 'missing', text: null, retryable: false,
    });
    const missing = new StatsReadService({} as any, {
      resolveSummary: async () => ({ state: 'missing', message: '原始会话日志已移除。', retryable: false }),
    });
    expect((await missing.read(summaryRequest) as any).summary).toEqual({
      state: 'missing', text: null, message: '原始会话日志已移除。', retryable: false,
    });
    const retry = new StatsReadService({} as any, {
      resolveSummary: async () => ({ state: 'unavailable', message: '稍后重试', retryable: true }),
    });
    expect((await retry.read(summaryRequest) as any).summary).toEqual({
      state: 'unavailable', text: null, message: '稍后重试', retryable: true,
    });
    const unsupported = await bare.read(summaryRequest);
    expect(unsupported).toMatchObject({
      status: 'ok', kind: 'summary',
      summary: { state: 'unavailable', text: null, retryable: false },
    });
    expect((unsupported as any).summary.message).toContain('不支持读取历史摘要');
  });

  it('degrades resolver exceptions to retryable unavailable and passes strict request validation before resolution', async () => {
    const throwing = vi.fn(async () => { throw new Error('raw host failure'); });
    const result = await new StatsReadService({} as any, { resolveSummary: throwing }).read(summaryRequest);
    expect(result).toMatchObject({
      status: 'ok', kind: 'summary',
      summary: { state: 'unavailable', text: null, retryable: true },
    });
    expect((result as any).summary.message).not.toContain('raw host failure');

    const resolver = vi.fn(async () => ({ state: 'available' as const, text: 'x' }));
    const validating = new StatsReadService({} as any, { resolveSummary: resolver });
    for (const input of [
      { ...summaryRequest, extra: true },
      { ...summaryRequest, sessionId: '' },
      { ...summaryRequest, compactionId: '' },
      { ...summaryRequest, compactionId: 'x'.repeat(1025) },
      { contractVersion: 2, kind: 'summary', sessionId: 's1', compactionId: 'c1' },
    ]) {
      expect(await validating.read(input)).toMatchObject({
        status: 'error', error: { code: 'invalid-request', retryable: false },
      });
    }
    expect(resolver).not.toHaveBeenCalled();
  });

  it('aborts before resolution and discards a resolver result that arrives after cancellation', async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    const never = vi.fn(async () => ({ state: 'available' as const, text: '迟到正文' }));
    await expect(new StatsReadService({} as any, { resolveSummary: never })
      .read(summaryRequest, { signal: preAborted.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(never).not.toHaveBeenCalled();

    let release!: (value: any) => void;
    const pending = new Promise<any>((resolve) => { release = resolve; });
    const ctrl = new AbortController();
    const read = new StatsReadService({} as any, { resolveSummary: () => pending }).read(summaryRequest, { signal: ctrl.signal });
    ctrl.abort();
    release({ state: 'available', text: '不应展示' });
    await expect(read).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('title snapshot fallback and read-repair', () => {
  it('serves the stored snapshot when live resolution finds nothing (deleted session)', async () => {
    const { store, repo } = await fresh();
    await seed(repo, 'parent-1', [fact('strata:p1', 700, 100, 30, 70, 1, 1)]);
    await seed(repo, 'child-1', [fact('strata:c1', 600, 100, 30, 70, 1, 3)]);
    await repo.recordTitleSnapshot({ sessionId: 'parent-1', name: 'Parent title', sessionKind: 'session', parentSessionId: null });
    await repo.recordTitleSnapshot({ sessionId: 'child-1', name: 'Reviewer', sessionKind: 'subagent', parentSessionId: 'parent-1' });

    const resolvingNothing = new StatsReadService(store, {
      now: () => 9_000,
      resolveSessionIdentity: async () => null,
    });
    const ready = await resolvingNothing.read(page(10)) as StatsPageResponse;
    const byId = new Map(ready.sessions.map((session) => [session.sessionId, session]));
    expect(byId.get('parent-1')).toMatchObject({ name: 'Parent title', sessionKind: 'session', parentSessionId: null });
    expect(byId.get('child-1')).toMatchObject({
      name: 'Reviewer', sessionKind: 'subagent', parentSessionId: 'parent-1', parentSessionName: 'Parent title',
    });

    // Even without any live resolver configured, snapshots still name the rows.
    const noResolver = new StatsReadService(store, { now: () => 9_000 });
    const bare = await noResolver.read(page(10)) as StatsPageResponse;
    expect(bare.sessions.find((session) => session.sessionId === 'child-1'))
      .toMatchObject({ name: 'Reviewer', sessionKind: 'subagent', parentSessionName: 'Parent title' });
  });

  it('prefers a fresh live identity over a stale snapshot and records the repair', async () => {
    const { store, repo } = await fresh();
    await seed(repo, 's1', [fact('strata:f1', 500, 100, 30, 70, 1, 1)]);
    await repo.recordTitleSnapshot({ sessionId: 's1', name: 'Old title', sessionKind: 'session', parentSessionId: null });

    const recorder = vi.fn(async (_id: string, _identity: unknown) => undefined);
    const service = new StatsReadService(store, {
      now: () => 9_000,
      resolveSessionIdentity: async () => ({ sessionKind: 'session', name: 'New title', parentSessionId: null }),
      recordTitleSnapshot: recorder,
    });
    const ready = await service.read(page(10)) as StatsPageResponse;
    expect(ready.sessions[0]).toMatchObject({ name: 'New title' });
    await expect.poll(() => recorder.mock.calls.length).toBe(1);
    expect(recorder).toHaveBeenCalledWith('s1', { sessionKind: 'session', name: 'New title', parentSessionId: null });
  });

  it('backfills a missing snapshot from the live identity, and a failed backfill never fails the read', async () => {
    const { store, repo } = await fresh();
    await seed(repo, 's1', [fact('strata:f1', 500, 100, 30, 70, 1, 1)]);

    const recorder = vi.fn(async (_id: string, _identity: unknown) => undefined);
    const live = new StatsReadService(store, {
      now: () => 9_000,
      resolveSessionIdentity: async () => ({ sessionKind: 'session', name: 'Live title', parentSessionId: null }),
      recordTitleSnapshot: recorder,
    });
    const ready = await live.read(page(10)) as StatsPageResponse;
    expect(ready.sessions[0]).toMatchObject({ name: 'Live title' });
    await expect.poll(() => recorder.mock.calls.length).toBe(1);

    const failing = new StatsReadService(store, {
      now: () => 9_000,
      resolveSessionIdentity: async () => ({ sessionKind: 'session', name: 'Live title', parentSessionId: null }),
      recordTitleSnapshot: async () => { throw new Error('writer busy'); },
    });
    const degraded = await failing.read(page(10)) as StatsPageResponse;
    expect(degraded.status).toBe('ok');
    expect(degraded.sessions[0]).toMatchObject({ name: 'Live title' });
  });

  it('does not record when the live identity already matches the snapshot', async () => {
    const { store, repo } = await fresh();
    await seed(repo, 's1', [fact('strata:f1', 500, 100, 30, 70, 1, 1)]);
    await repo.recordTitleSnapshot({ sessionId: 's1', name: 'Same title', sessionKind: 'session', parentSessionId: null });

    const recorder = vi.fn(async (_id: string, _identity: unknown) => undefined);
    const service = new StatsReadService(store, {
      now: () => 9_000,
      resolveSessionIdentity: async () => ({ sessionKind: 'session', name: 'Same title', parentSessionId: null }),
      recordTitleSnapshot: recorder,
    });
    await service.read(page(10));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(recorder).not.toHaveBeenCalled();
  });

  it('carries worker maintenance state onto the ready page', async () => {
    const { store, repo } = await fresh();
    await seedDataset(repo);
    const response = await new StatsReadService(store).read(page(10)) as StatsPageResponse;
    expect(response.availability).toBe('ready');
    expect(response.maintenance?.pageCount).toBeGreaterThan(0);
    expect(Number.isSafeInteger(response.maintenance?.dbBytes)).toBe(true);
    expect(response.maintenance?.dbBytes).toBeGreaterThan(0);
    expect(response.maintenance?.lastMaintenance).toBeNull();
  });
});
