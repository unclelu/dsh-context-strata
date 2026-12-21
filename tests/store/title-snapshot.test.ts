import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openStore, isStoreFailure } from '../../src/store/store-client.js';
import { IndexRepository, type CommitBatch, type FactCandidate, type TitleSnapshot } from '../../src/store/index-repository.js';
import { StatsQueryRepository } from '../../src/store/stats-queries.js';

const dirs: string[] = [];
const stores: Awaited<ReturnType<typeof openStore>>[] = [];

afterEach(async () => {
  for (const store of stores.splice(0)) await store.close().catch(() => undefined);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function fresh() {
  const dir = mkdtempSync(join(tmpdir(), 'strata-title-'));
  dirs.push(dir);
  const dbPath = join(dir, 'strata.sqlite3');
  const store = await openStore({ dbPath, readWorkers: 1 });
  stores.push(store);
  return { dbPath, store, repo: new IndexRepository(store), queries: new StatsQueryRepository(store) };
}

const fact = (id: string): FactCandidate => ({
  compactionId: id, kind: 'compress', startSeq: 1, endSeq: 2, completedAt: 500, recordedAt: 500,
  grossTokens: 100, summaryTokens: 30, netTokens: 70, meterVersion: 1,
});

async function commitWith(repo: IndexRepository, sessionId: string, snapshot?: TitleSnapshot | null) {
  const identity = `identity-${sessionId}`;
  const now = 1_000;
  await repo.registerSource({ sessionId, logIdentity: identity, targetSeq: 100, now });
  let lease = await repo.claim({ sessionId, owner: 'title-test', now, leaseMs: 10_000 });
  if (!lease) {
    await repo.requestRecheck({ sessionId, now: now + 1, reason: 'test-reseed', targetSeq: 100 });
    lease = await repo.claim({ sessionId, owner: 'title-test', now: now + 1, leaseMs: 10_000 });
  }
  if (!lease) throw new Error('lease unavailable');
  const input: CommitBatch = {
    lease: { sessionId: lease.sessionId, owner: lease.owner, epoch: lease.epoch },
    now: now + 2,
    baseline: lease.baseline,
    mode: 'append',
    logIdentity: identity,
    targetSeq: 100,
    coveredSeq: 100,
    readOffset: 101,
    indexerVersion: 1,
    facts: [fact('strata:one')],
    open: [],
    outcome: { status: 'ready' },
    ...(snapshot === undefined ? {} : { titleSnapshot: snapshot }),
  };
  return repo.commitBatch(input);
}

const sessionRow = async (queries: StatsQueryRepository, sessionId: string) => {
  const page = await queries.page(50);
  return page.sessions.find((session) => session.sessionId === sessionId);
};

describe('title snapshot in the single SQLite store', () => {
  it('stores the snapshot in the same commit and lets a later commit overwrite it', async () => {
    const { repo, queries } = await fresh();
    await commitWith(repo, 's1', { name: 'First title', sessionKind: 'session', parentSessionId: null });
    expect(await sessionRow(queries, 's1')).toMatchObject({
      displayName: 'First title', displayKind: 'session', displayParentSessionId: null,
    });

    await commitWith(repo, 's1', { name: 'Renamed title', sessionKind: 'session', parentSessionId: null });
    expect(await sessionRow(queries, 's1')).toMatchObject({ displayName: 'Renamed title' });

    // A commit without a snapshot never erases the stored one.
    await commitWith(repo, 's1');
    expect(await sessionRow(queries, 's1')).toMatchObject({ displayName: 'Renamed title' });
  });

  it('round-trips a subagent snapshot with its parent reference', async () => {
    const { repo, queries } = await fresh();
    await commitWith(repo, 'parent-1', { name: 'Parent title', sessionKind: 'session', parentSessionId: null });
    await commitWith(repo, 'child-1', { name: 'Reviewer', sessionKind: 'subagent', parentSessionId: 'parent-1' });
    expect(await sessionRow(queries, 'child-1')).toMatchObject({
      displayName: 'Reviewer', displayKind: 'subagent', displayParentSessionId: 'parent-1',
    });
  });

  it('recordTitleSnapshot updates an existing row and ignores unknown sessions', async () => {
    const { repo, queries } = await fresh();
    await commitWith(repo, 's1');
    expect(await sessionRow(queries, 's1')).toMatchObject({ displayName: null });

    const applied = await repo.recordTitleSnapshot({
      sessionId: 's1', name: 'Repaired title', sessionKind: 'session', parentSessionId: null,
    });
    expect(applied).toMatchObject({ applied: true });
    expect(await sessionRow(queries, 's1')).toMatchObject({ displayName: 'Repaired title' });

    const missing = await repo.recordTitleSnapshot({
      sessionId: 'never-seen', name: 'Ghost', sessionKind: 'session', parentSessionId: null,
    });
    expect(missing).toMatchObject({ applied: false });
    expect(await sessionRow(queries, 'never-seen')).toBeUndefined();
  });

  it('keeps snapshots across repairReadModel', async () => {
    const { repo, queries } = await fresh();
    await commitWith(repo, 's1', { name: 'Survives repair', sessionKind: 'session', parentSessionId: null });
    await repo.repairReadModel({ now: 5_000 });
    expect(await sessionRow(queries, 's1')).toMatchObject({
      displayName: 'Survives repair', displayKind: 'session', compressCount: 1, netSum: 70,
    });
  });

  it('rejects malformed snapshots without applying the batch', async () => {
    const { repo, queries } = await fresh();
    await commitWith(repo, 's1', { name: 'Good title', sessionKind: 'session', parentSessionId: null });

    await expect(commitWith(repo, 's1', { name: '', sessionKind: 'session', parentSessionId: null }))
      .rejects.toSatisfy((e: unknown) => isStoreFailure(e, 'invalid-request'));
    await expect(commitWith(repo, 's1', { name: 'ok', sessionKind: 'group', parentSessionId: null } as unknown as TitleSnapshot))
      .rejects.toSatisfy((e: unknown) => isStoreFailure(e, 'invalid-request'));
    await expect(repo.recordTitleSnapshot({
      sessionId: 's1', name: 'ok', sessionKind: 'session', parentSessionId: 'parent-1',
    })).rejects.toSatisfy((e: unknown) => isStoreFailure(e, 'invalid-request'));

    expect(await sessionRow(queries, 's1')).toMatchObject({ displayName: 'Good title', compressCount: 1 });
  });

  it('migrates a v3 database in place: rows intact, snapshot columns present and empty', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'strata-title-migrate-'));
    dirs.push(dir);
    const dbPath = join(dir, 'strata.sqlite3');
    const schemaUrl = new URL('../../src/store/workers/schema.mjs', import.meta.url).href;
    const schema = await import(schemaUrl) as { SCHEMA_V1: string; SCHEMA_V2: string; SCHEMA_V3: string };
    const raw = new DatabaseSync(dbPath);
    raw.exec(schema.SCHEMA_V1);
    raw.exec(schema.SCHEMA_V2);
    raw.exec(schema.SCHEMA_V3);
    raw.exec('PRAGMA user_version = 3');
    raw.prepare(`INSERT INTO session_stats
      (session_id, compress_count, computable_count, incomplete_count, gross_sum, summary_sum, net_sum, last_completed_at, meter_versions)
      VALUES ('legacy', 1, 1, 0, 100, 30, 70, 500, '[1]')`).run();
    raw.prepare(`INSERT INTO source_session
      (session_id, log_identity, target_seq, covered_seq, read_offset, indexer_version, status, attempt_count, lease_epoch, updated_at)
      VALUES ('legacy', 'identity-legacy', 6, 6, 7, 1, 'ready', 0, 0, 1000)`).run();
    raw.close();

    const store = await openStore({ dbPath, readWorkers: 1 });
    stores.push(store);
    const info = await store.read<{ userVersion: number }>({ op: 'diagnostics' });
    expect(info.userVersion).toBe(4);

    const repo = new IndexRepository(store);
    const queries = new StatsQueryRepository(store);
    expect(await sessionRow(queries, 'legacy')).toMatchObject({
      compressCount: 1, netSum: 70, displayName: null, displayKind: null, displayParentSessionId: null,
    });

    const applied = await repo.recordTitleSnapshot({
      sessionId: 'legacy', name: 'Legacy title', sessionKind: 'session', parentSessionId: null,
    });
    expect(applied).toMatchObject({ applied: true });
    expect(await sessionRow(queries, 'legacy')).toMatchObject({ displayName: 'Legacy title' });
  });
});
