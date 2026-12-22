import { afterEach, describe, expect, it } from 'vitest';
// @ts-ignore -- Node runtime types are supplied by @types/node
import { mkdtempSync, rmSync } from 'node:fs';
// @ts-ignore
import { tmpdir } from 'node:os';
// @ts-ignore
import { join } from 'node:path';
// @ts-ignore
import { DatabaseSync } from 'node:sqlite';
import { openStore, isStoreFailure, type StoreClient } from '../../src/store/store-client.js';
import { AnchorRepository } from '../../src/store/anchor-repository.js';
import { AnchorImportRepository } from '../../src/store/anchor-import-repository.js';
import { captureSnapshot } from '../../src/core/anchor-snapshot.js';
import { DEFAULT_PLUGIN_CONFIG } from '../../src/config.js';
import { runtimeFromSnapshot } from '../../src/core/anchor-snapshot.js';

const dirs: string[] = [];
const stores: StoreClient[] = [];
function tempDb(): string {
  const dir = mkdtempSync(join(tmpdir(), 'strata-anchor-repo-'));
  dirs.push(dir);
  return join(dir, 'strata.sqlite3');
}
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close().catch(() => undefined);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function runtime(step: number, nan = false) {
  return runtimeFromSnapshot({
    v: 1, savedAt: 1, stepBaselineTokens: nan ? null : 10_000, lastNudgeStep: step,
    deferStreak: 2, anchorGrowthTokens: nan ? null : 49_000, anchorResyncPending: true,
  }, DEFAULT_PLUGIN_CONFIG, 10_000);
}

describe('AnchorRepository × real WAL store', () => {
  it('roundtrips strict snapshots, increments record_version, and survives reopen', async () => {
    const dbPath = tempDb();
    let store = await openStore({ dbPath, readWorkers: 1 });
    stores.push(store);
    await new AnchorImportRepository(store).activateEmpty();
    let repo = new AnchorRepository(store);
    expect(await repo.load('session-a')).toBeUndefined();
    const snap = captureSnapshot(runtime(7, true), 1234);
    await repo.save('session-a', snap);
    expect(await repo.load('session-a')).toEqual(snap);
    await repo.save('session-a', captureSnapshot(runtime(8), 1235));
    expect(await repo.load('session-a')).toMatchObject({ lastNudgeStep: 8, savedAt: 1235, anchorGrowthTokens: 49_000 });
    // A different session is independent.
    await repo.save('session-b', captureSnapshot(runtime(9), 1236));
    expect((await repo.load('session-a'))?.lastNudgeStep).toBe(8);
    await store.close();
    stores.length = 0;
    store = await openStore({ dbPath, readWorkers: 1 });
    stores.push(store);
    repo = new AnchorRepository(store);
    expect(await repo.load('session-a')).toMatchObject({ lastNudgeStep: 8, savedAt: 1235 });
    expect(await repo.load('session-b')).toMatchObject({ lastNudgeStep: 9 });
    const raw = new DatabaseSync(dbPath, { readOnly: true });
    const rows = raw.prepare('SELECT session_id, record_version, saved_at FROM anchor_state ORDER BY session_id').all();
    raw.close();
    expect(rows).toEqual([
      { session_id: 'session-a', record_version: 2, saved_at: 1235 },
      { session_id: 'session-b', record_version: 1, saved_at: 1236 },
    ]);
  });

  it('read workers reject anchor writes; malformed persisted rows read as absent', async () => {
    const dbPath = tempDb();
    const store = await openStore({ dbPath, readWorkers: 1 });
    stores.push(store);
    await new AnchorImportRepository(store).activateEmpty();
    await expect(store.read({ op: 'anchorWrite', sessionId: 'x', snapshotJson: '{"v":1,"savedAt":1}' }))
      .rejects.toSatisfy((error: unknown) => isStoreFailure(error, 'readonly'));
    await expect(store.write({ op: 'anchorWrite', sessionId: '', snapshotJson: '{"v":1,"savedAt":1}' }))
      .rejects.toSatisfy((error: unknown) => isStoreFailure(error, 'invalid-request'));
    await expect(store.write({ op: 'anchorWrite', sessionId: 'x', snapshotJson: 'not json' }))
      .rejects.toSatisfy((error: unknown) => isStoreFailure(error, 'invalid-request'));
    const repo = new AnchorRepository(store);
    const raw = new DatabaseSync(dbPath);
    raw.prepare('INSERT INTO anchor_state(session_id,snapshot_json,record_version,saved_at,updated_at) VALUES(?,?,1,1,1)')
      .run('bad-version', JSON.stringify({ v: 2, savedAt: 1 }));
    raw.prepare('INSERT INTO anchor_state(session_id,snapshot_json,record_version,saved_at,updated_at) VALUES(?,?,1,1,1)')
      .run('extra-field', JSON.stringify({ ...captureSnapshot(runtime(1), 1), unexpected: true }));
    raw.prepare('INSERT INTO anchor_state(session_id,snapshot_json,record_version,saved_at,updated_at) VALUES(?,?,1,1,1)')
      .run('unparseable', '{');
    raw.close();
    expect(await repo.load('bad-version')).toBeUndefined();
    expect(await repo.load('extra-field')).toBeUndefined();
    expect(await repo.load('unparseable')).toBeUndefined();
  });
});
