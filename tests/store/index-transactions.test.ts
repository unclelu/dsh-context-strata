import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore, isStoreFailure } from '../../src/store/store-client.js';
import { IndexRepository, type CommitBatch, type FactCandidate } from '../../src/store/index-repository.js';

const dirs: string[] = [];
const stores: Awaited<ReturnType<typeof openStore>>[] = [];
async function twoStores() {
  const dir = mkdtempSync(join(tmpdir(), 'strata-index-'));
  dirs.push(dir);
  const dbPath = join(dir, 'strata.sqlite3');
  const a = await openStore({ dbPath, readWorkers: 1 });
  const b = await openStore({ dbPath, readWorkers: 1 });
  stores.push(a, b);
  return { dbPath, a: new IndexRepository(a), b: new IndexRepository(b) };
}
afterEach(async () => {
  for (const s of stores.splice(0)) await s.close().catch(() => undefined);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function fact(id: string, gross = 100, summary = 30, completedAt = 500, version = 1): FactCandidate {
  return { compactionId: id, kind: 'compress', startSeq: 1, endSeq: 4, completedAt, recordedAt: completedAt, grossTokens: gross, summaryTokens: summary, netTokens: gross - summary, meterVersion: version };
}

async function registered(repo: IndexRepository, id = 's1', identity = 'identity-1', targetSeq = 6, now = 1000) {
  await repo.registerSource({ sessionId: id, logIdentity: identity, targetSeq, now });
  const lease = await repo.claim({ sessionId: id, owner: 'owner-a', now, leaseMs: 200 });
  if (!lease) throw new Error('expected claim');
  return lease;
}

function batch(lease: Awaited<ReturnType<typeof registered>>, overrides: Partial<CommitBatch> = {}): CommitBatch {
  return {
    lease: { sessionId: lease.sessionId, owner: lease.owner, epoch: lease.epoch },
    now: lease.claimedAt + 1, baseline: lease.baseline,
    mode: 'append', logIdentity: 'identity-1', targetSeq: 6, coveredSeq: 6, readOffset: 7, indexerVersion: 1,
    facts: [fact('strata:one')], open: [],
    outcome: { status: 'ready' },
    ...overrides,
  };
}

describe('lease and index transactions on real Workers', () => {
  it('allows one contender, renews before expiry, lets another take over, and advances other sessions independently', async () => {
    const { a, b } = await twoStores();
    await Promise.all([
      a.registerSource({ sessionId: 's1', logIdentity: 'identity-1', targetSeq: 6, now: 1000 }),
      b.registerSource({ sessionId: 's1', logIdentity: 'identity-1', targetSeq: 6, now: 1000 }),
    ]);
    const [la, lb] = await Promise.all([
      a.claim({ sessionId: 's1', owner: 'owner-a', now: 1000, leaseMs: 200 }),
      b.claim({ sessionId: 's1', owner: 'owner-b', now: 1000, leaseMs: 200 }),
    ]);
    expect([la, lb].filter(Boolean)).toHaveLength(1);
    const first = la ?? lb!;
    const firstRepo = la ? a : b;
    const secondRepo = la ? b : a;
    expect(await firstRepo.renewLease({ sessionId: 's1', owner: first.owner, epoch: first.epoch, now: 1100, until: 1300 })).toBe(true);
    expect(await firstRepo.renewLease({ sessionId: 's1', owner: first.owner, epoch: first.epoch, now: 1300, until: 1500 })).toBe(false);
    const takeover = await secondRepo.claim({ sessionId: 's1', owner: 'owner-b', now: 1300, leaseMs: 100 });
    expect(takeover).toMatchObject({ owner: 'owner-b', epoch: first.epoch + 1 });
    await expect(firstRepo.commitBatch(batch(first))).rejects.toSatisfy((e: unknown) => isStoreFailure(e, 'lease-lost'));
    const ok = await secondRepo.commitBatch(batch(takeover!, { lease: { sessionId: 's1', owner: 'owner-b', epoch: takeover!.epoch } }));
    expect(ok.applied).toBe(true);

    await a.registerSource({ sessionId: 's2', logIdentity: 'identity-2', targetSeq: 3, now: 1400 });
    const other = await a.claim({ sessionId: 's2', owner: 'owner-a', now: 1400, leaseMs: 100 });
    expect(other?.sessionId).toBe('s2');
  });

  it('appends with idempotent replay, grows back to pending, and replaces a session atomically', async () => {
    const { a } = await twoStores();
    let lease = await registered(a, 's1', 'identity-1', 10);
    await a.commitBatch(batch(lease, { targetSeq: 10, coveredSeq: 6, readOffset: 7, outcome: { status: 'pending' } }));
    expect(await a.sessionStats('s1')).toMatchObject({ compressCount: 1, computableCount: 1, grossSum: 100, summarySum: 30, netSum: 70 });
    expect(await a.source('s1')).toMatchObject({ status: 'pending', coveredSeq: 6, readOffset: 7 });

    await a.requestRecheck({ sessionId: 's1', now: 1100, reason: 'log-appended', targetSeq: 10 });
    lease = (await a.claim({ sessionId: 's1', owner: 'owner-a', now: 1100, leaseMs: 200 }))!;
    expect(lease.baseline).toMatchObject({ coveredSeq: 6, readOffset: 7, indexerVersion: 1 });
    await a.commitBatch(batch(lease, {
      now: 1101, targetSeq: 10, coveredSeq: 10, readOffset: 11,
      facts: [fact('strata:one'), fact('strata:two', 50, 10, 600)],
    }));
    expect(await a.sessionStats('s1')).toMatchObject({ compressCount: 2, grossSum: 150, netSum: 110, lastCompletedAt: 600 });
    expect(await a.facts('s1')).toHaveLength(2);

    await a.requestRecheck({ sessionId: 's1', now: 1200, reason: 'log-appended', targetSeq: 14 });
    lease = (await a.claim({ sessionId: 's1', owner: 'owner-a', now: 1200, leaseMs: 200 }))!;
    await a.commitBatch(batch(lease, {
      now: 1201, targetSeq: 14, coveredSeq: 14, readOffset: 15,
      facts: [fact('strata:three', 20, 5, 700)], outcome: { status: 'pending' },
    }));
    expect(await a.sessionStats('s1')).toMatchObject({ compressCount: 3, grossSum: 170 });

    await a.requestRecheck({ sessionId: 's1', now: 1300, reason: 'log-appended', targetSeq: 14 });
    lease = (await a.claim({ sessionId: 's1', owner: 'owner-a', now: 1300, leaseMs: 200 }))!;
    await expect(a.commitBatch(batch(lease, {
      now: 1301, mode: 'replace', indexerVersion: 2, logIdentity: 'identity-1',
      facts: [fact('strata:one-v2', 90, 20, 800, 2)],
      targetSeq: 14, coveredSeq: 6, outcome: { status: 'ready' },
    }))).rejects.toSatisfy((e: unknown) => isStoreFailure(e, 'invalid-request'));
    expect(await a.facts('s1')).toHaveLength(3);
    expect(await a.source('s1')).toMatchObject({ status: 'indexing', leaseOwner: 'owner-a', leaseEpoch: lease.epoch });

    await a.requestRecheck({ sessionId: 's1', now: 1400, reason: 'version-upgrade', targetSeq: 14 });
    lease = (await a.claim({ sessionId: 's1', owner: 'owner-a', now: 1400, leaseMs: 200 }))!;
    await a.commitBatch(batch(lease, {
      now: 1401, mode: 'replace', indexerVersion: 2, logIdentity: 'identity-1',
      facts: [fact('strata:one-v2', 90, 20, 800, 2)],
    }));
    expect(await a.facts('s1')).toEqual([expect.objectContaining({ compactionId: 'strata:one-v2', meterVersion: 2 })]);
    expect(await a.sessionStats('s1')).toMatchObject({ compressCount: 1, netSum: 70, meterVersions: [2] });
  });

  it('rejects append identity/version drift and out-of-bounds progress without changing history', async () => {
    const { a } = await twoStores();
    const lease = await registered(a);
    await a.commitBatch(batch(lease));
    for (const bad of [
      { logIdentity: 'identity-other' },
      { indexerVersion: 2 },
      { coveredSeq: 3 },
      { readOffset: -1 },
      { targetSeq: null, outcome: { status: 'ready' as const } },
    ]) {
      await a.requestRecheck({ sessionId: 's1', now: 1100, reason: 'retry-check', targetSeq: 6 });
      const l = (await a.claim({ sessionId: 's1', owner: 'owner-a', now: 1100, leaseMs: 200 }))!;
      await expect(a.commitBatch(batch(l, bad as Partial<CommitBatch>))).rejects.toBeInstanceOf(Error);
      expect(await a.facts('s1')).toHaveLength(1);
      expect(await a.sessionStats('s1')).toMatchObject({ compressCount: 1, grossSum: 100 });
    }
  });

  it('settles retry, blocked failures and unavailable sources with leases, keeping facts and honest coverage counts', async () => {
    const { a } = await twoStores();
    let lease = await registered(a, 's1');
    await a.commitBatch(batch(lease));
    await a.registerSource({ sessionId: 's2', logIdentity: 'identity-2', targetSeq: 2, now: 1000 });
    await a.registerSource({ sessionId: 's3', logIdentity: 'identity-3', targetSeq: 2, now: 1000 });
    expect(await a.rollup()).toMatchObject({ coveredCount: 1, pendingCount: 2, failedCount: 0, unavailableCount: 0, compressCount: 1 });
    lease = (await a.claim({ sessionId: 's2', owner: 'owner-a', now: 1000, leaseMs: 200 }))!;
    await a.settleWithoutBatch({ lease: { sessionId: 's2', owner: 'owner-a', epoch: lease.epoch }, now: 1001, outcome: { status: 'retry_wait', nextAttemptAt: 1500, errorCode: 'busy', errorText: 'temporarily busy' } });
    expect(await a.source('s2')).toMatchObject({ status: 'retry_wait', nextAttemptAt: 1500, lastErrorCode: 'busy' });
    expect(await a.claim({ sessionId: 's2', owner: 'owner-a', now: 1499, leaseMs: 200 })).toBeNull();
    expect(await a.claim({ sessionId: 's3', owner: 'owner-a', now: 1000, leaseMs: 200 })).not.toBeNull();
    const l3 = (await a.source('s3'))!;
    expect(l3.status).toBe('indexing');
    await expect(a.settleWithoutBatch({ lease: { sessionId: 's3', owner: 'owner-a', epoch: l3.leaseEpoch }, now: 1001, outcome: { status: 'failed', errorCode: 'malformed', errorText: 'bad record' } }))
      .resolves.toMatchObject({ applied: true });
    expect(await a.rollup()).toMatchObject({ coveredCount: 1, pendingCount: 1, failedCount: 1, unavailableCount: 0, compressCount: 1 });
    expect(await a.claim({ sessionId: 's3', owner: 'owner-b', now: 5000, leaseMs: 200 })).toBeNull();
    await a.requestRecheck({ sessionId: 's3', now: 6000, reason: 'identity-changed', logIdentity: 'identity-3b' });
    const l3b = (await a.claim({ sessionId: 's3', owner: 'owner-b', now: 6000, leaseMs: 200 }))!;
    await a.settleWithoutBatch({ lease: { sessionId: 's3', owner: 'owner-b', epoch: l3b.epoch }, now: 6001, outcome: { status: 'source_unavailable', errorCode: 'missing', errorText: 'source gone' } });
    expect(await a.rollup()).toMatchObject({ coveredCount: 1, pendingCount: 1, failedCount: 0, unavailableCount: 1, compressCount: 1 });
    expect(await a.facts('s1')).toHaveLength(1);
  });

  it('rolls back an overflowing batch explicitly instead of rounding or partially committing', async () => {
    const { a } = await twoStores();
    const lease = await registered(a);
    await expect(a.commitBatch(batch(lease, {
      facts: [fact('strata:huge', Number.MAX_SAFE_INTEGER, 0), fact('strata:one', 1, 0)],
    }))).rejects.toSatisfy((e: unknown) => isStoreFailure(e));
    expect(await a.facts('s1')).toEqual([]);
    expect(await a.sessionStats('s1')).toBeNull();
    expect(await a.rollup()).toMatchObject({ compressCount: 0, grossSum: null });
  });

  it('rechecks a ready source when the same identity reports a shorter or unknown log end, then rebuilds away excess facts', async () => {
    const { a } = await twoStores();
    const lease = await registered(a, 's1', 'identity-1', 6);
    await a.commitBatch(batch(lease));
    await a.registerSource({ sessionId: 's1', logIdentity: 'identity-1', targetSeq: 3, now: 1100 });
    expect(await a.source('s1')).toMatchObject({ status: 'pending', targetSeq: 3, coveredSeq: 6 });
    expect(await a.rollup()).toMatchObject({ coveredCount: 0, pendingCount: 1, compressCount: 1 });
    const rebuild = (await a.claim({ sessionId: 's1', owner: 'owner-a', now: 1100, leaseMs: 200 }))!;
    expect(rebuild.baseline).toMatchObject({ targetSeq: 3, coveredSeq: 6, readOffset: 7 });
    await a.commitBatch(batch(rebuild, {
      now: 1101, mode: 'replace', targetSeq: 3, coveredSeq: 3, readOffset: 4, facts: [],
    }));
    expect(await a.facts('s1')).toEqual([]);
    expect(await a.sessionStats('s1')).toMatchObject({ compressCount: 0, grossSum: null });
    expect(await a.rollup()).toMatchObject({ coveredCount: 1, pendingCount: 0, compressCount: 0 });

    await a.registerSource({ sessionId: 's1', logIdentity: 'identity-1', targetSeq: null, now: 1200 });
    expect(await a.source('s1')).toMatchObject({ status: 'pending', targetSeq: null, coveredSeq: 3 });
    expect(await a.rollup()).toMatchObject({ coveredCount: 0, pendingCount: 1 });
  });
});
