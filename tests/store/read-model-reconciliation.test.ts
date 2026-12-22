import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openStore, isStoreFailure } from '../../src/store/store-client.js';
import { IndexRepository, type CommitBatch, type FactCandidate } from '../../src/store/index-repository.js';
import { IndexCoordinator } from '../../src/indexing/coordinator.js';
import type { SessionLogPersistence } from '../../src/ports/session-log-source.js';

const dirs: string[] = [];
const stores: Awaited<ReturnType<typeof openStore>>[] = [];
afterEach(async () => {
  for (const s of stores.splice(0)) await s.close().catch(() => undefined);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const fact = (id: string, gross = 100, summary = 30): FactCandidate => ({
  compactionId: id, kind: 'compress', startSeq: 1, endSeq: 4, completedAt: 500, recordedAt: 500,
  grossTokens: gross, summaryTokens: summary, netTokens: gross - summary, meterVersion: 1,
});

const missingLog = async (): Promise<never> => {
  const error = new Error('missing log');
  error.name = 'SessionPersistenceNotFoundError';
  throw error;
};
const logs: SessionLogPersistence = {
  list: async () => [],
  stat: missingLog,
  open: missingLog as SessionLogPersistence['open'],
};

async function committedFact() {
  const dir = mkdtempSync(join(tmpdir(), 'strata-reconcile-auto-'));
  dirs.push(dir);
  const dbPath = join(dir, 'strata.sqlite3');
  const store = await openStore({ dbPath, readWorkers: 1 });
  stores.push(store);
  const repo = new IndexRepository(store);
  await repo.registerSource({ sessionId: 's1', logIdentity: 'identity-1', targetSeq: 6, now: 1000 });
  const lease = (await repo.claim({ sessionId: 's1', owner: 'owner-a', now: 1000, leaseMs: 200 }))!;
  await repo.commitBatch({
    lease: { sessionId: 's1', owner: 'owner-a', epoch: lease.epoch }, now: 1001, baseline: lease.baseline,
    mode: 'append', logIdentity: 'identity-1', targetSeq: 6, coveredSeq: 6, readOffset: 7, indexerVersion: 1,
    facts: [fact('strata:one')], open: [], outcome: { status: 'ready' },
  });
  return { dbPath, repo };
}

describe('read model reconciliation', () => {
  it('blocks writes on a corrupted session row, then repairs from facts before allowing progress', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'strata-reconcile-'));
    dirs.push(dir);
    const dbPath = join(dir, 'strata.sqlite3');
    const store = await openStore({ dbPath, readWorkers: 1 });
    stores.push(store);
    const repo = new IndexRepository(store);
    await repo.registerSource({ sessionId: 's1', logIdentity: 'identity-1', targetSeq: 6, now: 1000 });
    let lease = (await repo.claim({ sessionId: 's1', owner: 'owner-a', now: 1000, leaseMs: 200 }))!;
    const makeBatch = (l: typeof lease, facts: FactCandidate[], overrides: Partial<CommitBatch> = {}): CommitBatch => ({
      lease: { sessionId: l.sessionId, owner: l.owner, epoch: l.epoch }, now: 1001, baseline: l.baseline,
      mode: 'append', logIdentity: 'identity-1', targetSeq: 6, coveredSeq: 6, readOffset: 7, indexerVersion: 1,
      facts, open: [], outcome: { status: 'ready' }, ...overrides,
    });
    await repo.commitBatch(makeBatch(lease, [fact('strata:one')]));

    const raw = new DatabaseSync(dbPath);
    raw.exec("UPDATE session_stats SET compress_count = 99, gross_sum = 999 WHERE session_id = 's1'");
    raw.close();

    await repo.requestRecheck({ sessionId: 's1', now: 1100, reason: 'log-appended', targetSeq: 8 });
    lease = (await repo.claim({ sessionId: 's1', owner: 'owner-a', now: 1100, leaseMs: 200 }))!;
    await expect(repo.commitBatch(makeBatch(lease, [fact('strata:two')], { coveredSeq: 8, targetSeq: 8, readOffset: 9 })))
      .rejects.toSatisfy((e: unknown) => isStoreFailure(e, 'stale-read-model'));
    expect(await repo.facts('s1')).toEqual([expect.objectContaining({ compactionId: 'strata:one' })]);
    expect(await repo.sessionStats('s1')).toMatchObject({ compressCount: 99, grossSum: 999 });
    expect(await repo.rollup()).toMatchObject({ readModelStale: true, compressCount: 1 });
    await repo.requestRecheck({ sessionId: 's1', now: 1200, reason: 'retry' });
    await expect(repo.claim({ sessionId: 's1', owner: 'owner-a', now: 1200, leaseMs: 200 }))
      .rejects.toSatisfy((e: unknown) => isStoreFailure(e, 'stale-read-model'));

    const repaired = await repo.repairReadModel({ now: 1250 });
    expect(repaired).toMatchObject({ repaired: true, sessions: 1, facts: 1 });
    expect(await repo.sessionStats('s1')).toMatchObject({ compressCount: 1, grossSum: 100, netSum: 70 });
    expect(await repo.rollup()).toMatchObject({ readModelStale: false, initialized: true, compressCount: 1, coveredCount: 1, grossSum: 100 });
    await repo.requestRecheck({ sessionId: 's1', now: 1300, reason: 'log-appended', targetSeq: 8 });
    lease = (await repo.claim({ sessionId: 's1', owner: 'owner-a', now: 1300, leaseMs: 200 }))!;
    await repo.commitBatch(makeBatch(lease, [fact('strata:two')], { now: 1301, coveredSeq: 8, targetSeq: 8, readOffset: 9 }));
    expect(await repo.facts('s1')).toHaveLength(2);
    expect(await repo.sessionStats('s1')).toMatchObject({ compressCount: 2, grossSum: 200, netSum: 140 });
  });

  it('detects a corrupted rollup and repairs it without changing facts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'strata-reconcile-r-'));
    dirs.push(dir);
    const dbPath = join(dir, 'strata.sqlite3');
    const store = await openStore({ dbPath, readWorkers: 1 });
    stores.push(store);
    const repo = new IndexRepository(store);
    await repo.registerSource({ sessionId: 's1', logIdentity: 'identity-1', targetSeq: 6, now: 1000 });
    let lease = (await repo.claim({ sessionId: 's1', owner: 'owner-a', now: 1000, leaseMs: 200 }))!;
    await repo.commitBatch({
      lease: { sessionId: 's1', owner: 'owner-a', epoch: lease.epoch }, now: 1001, baseline: lease.baseline,
      mode: 'append', logIdentity: 'identity-1', targetSeq: 6, coveredSeq: 6, readOffset: 7, indexerVersion: 1,
      facts: [fact('strata:one')], open: [], outcome: { status: 'ready' },
    });
    const raw = new DatabaseSync(dbPath);
    raw.exec("UPDATE store_rollup SET gross_sum = 4, covered_count = 7 WHERE id = 1");
    raw.close();
    await repo.requestRecheck({ sessionId: 's1', now: 1100, reason: 'log-appended', targetSeq: 8 });
    lease = (await repo.claim({ sessionId: 's1', owner: 'owner-a', now: 1100, leaseMs: 200 }))!;
    await expect(repo.commitBatch({
      lease: { sessionId: 's1', owner: 'owner-a', epoch: lease.epoch }, now: 1101, baseline: lease.baseline,
      mode: 'append', logIdentity: 'identity-1', targetSeq: 8, coveredSeq: 8, readOffset: 9, indexerVersion: 1,
      facts: [fact('strata:two')], open: [], outcome: { status: 'ready' },
    })).rejects.toSatisfy((e: unknown) => isStoreFailure(e, 'stale-read-model'));
    expect(await repo.facts('s1')).toHaveLength(1);
    // Recheck moved ready→pending and claim pending→indexing (which still owns
    // coverage), returning the count to its corrupt starting point. The
    // unrelated corrupted gross_sum value is preserved until repair.
    expect(await repo.rollup()).toMatchObject({ readModelStale: true, coveredCount: 7, grossSum: 4 });
    await repo.repairReadModel({ now: 1200 });
    expect(await repo.rollup()).toMatchObject({ readModelStale: false, coveredCount: 1, grossSum: 100, compressCount: 1 });
  });

  it('repairs a stale read model on coordinator startup without waiting for a write, and keeps zero-fact sessions', async () => {
    const { dbPath, repo } = await committedFact();
    await repo.registerSource({ sessionId: 's-empty', logIdentity: 'identity-empty', targetSeq: 0, now: 1000 });
    const raw = new DatabaseSync(dbPath);
    raw.exec("UPDATE session_stats SET compress_count = 99, gross_sum = 999 WHERE session_id = 's1'");
    raw.exec('UPDATE store_rollup SET read_model_stale = 1, gross_sum = 999 WHERE id = 1');
    raw.close();
    let invalidated = 0;
    const coordinator = new IndexCoordinator({
      repository: repo, logSource: logs, owner: 'owner-auto-startup', now: () => 2000,
      discoveryIntervalMs: 10_000, idlePollMs: 10, onInvalidated: () => { invalidated += 1; },
    });
    try {
      coordinator.start();
      const deadline = Date.now() + 1500;
      while ((await repo.rollup()).readModelStale && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(await repo.rollup()).toMatchObject({ readModelStale: false, compressCount: 1, grossSum: 100, pendingCount: 1 });
      expect(await repo.sessionStats('s1')).toMatchObject({ compressCount: 1, grossSum: 100, netSum: 70 });
      expect(await repo.sessionStats('s-empty')).toMatchObject({ compressCount: 0, grossSum: null, netSum: null });
      expect(invalidated).toBeGreaterThanOrEqual(1);
    } finally {
      await coordinator.stop();
    }
  });

  it('repairs and retries a write that reports stale-read-model, then lets indexing continue', async () => {
    const { dbPath, repo } = await committedFact();
    const raw = new DatabaseSync(dbPath);
    raw.exec("UPDATE session_stats SET compress_count = 99, gross_sum = 999 WHERE session_id = 's1'");
    raw.exec('UPDATE store_rollup SET read_model_stale = 1 WHERE id = 1');
    raw.close();
    let invalidated = 0;
    const coordinator = new IndexCoordinator({
      repository: repo, logSource: logs, owner: 'owner-auto-write', now: () => 2000,
      onInvalidated: () => { invalidated += 1; },
    });
    coordinator.notifyPersisted('s1');
    await expect(coordinator.runOnce()).resolves.toBe(false);
    expect(await repo.rollup()).toMatchObject({ readModelStale: false, compressCount: 1, grossSum: 100 });
    expect(await repo.sessionStats('s1')).toMatchObject({ compressCount: 1, grossSum: 100, netSum: 70 });
    expect(invalidated).toBeGreaterThanOrEqual(1);
  });
});
