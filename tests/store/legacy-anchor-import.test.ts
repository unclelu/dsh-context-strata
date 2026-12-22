import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore, isStoreFailure, type StoreClient } from '../../src/store/store-client.js';
import { AnchorRepository } from '../../src/store/anchor-repository.js';
import { AnchorImportRepository } from '../../src/store/anchor-import-repository.js';
import { parseSnapshot, type PersistedAnchorSnapshot } from '../../src/core/anchor-snapshot.js';
import {
  importLegacyAnchorsOnce,
  type LegacyAnchorImportResult,
} from '../../src/host/legacy/anchor-importer.js';
import { readPendingArchive } from '../../src/host/legacy/anchor-archive.js';

const dirs: string[] = [];
const stores: StoreClient[] = [];

function workspace() {
  const root = mkdtempSync(join(tmpdir(), 'strata-legacy-import-'));
  dirs.push(root);
  return {
    root,
    dbPath: join(root, 'strata.sqlite3'),
    storagesRoot: join(root, 'storages'),
    backupRoot: join(root, 'backup'),
  };
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const store of stores.splice(0)) await store.close().catch(() => undefined);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function open(dbPath: string): Promise<StoreClient> {
  const store = await openStore({ dbPath, readWorkers: 2 });
  stores.push(store);
  return store;
}

function snap(lastNudgeStep: number): PersistedAnchorSnapshot {
  return {
    v: 1,
    savedAt: 100 + lastNudgeStep,
    stepBaselineTokens: 10_000,
    lastNudgeStep,
    deferStreak: 2,
    anchorGrowthTokens: 49_000,
    anchorResyncPending: true,
  };
}

function writeLegacy(storagesRoot: string, sessionId: string, raw: unknown): string {
  const dir = join(storagesRoot, 'dsh_context_strata', 'anchor');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${sessionId}.json`);
  writeFileSync(path, JSON.stringify(raw));
  return path;
}

function writeRecord(storagesRoot: string, sessionId: string, value: unknown): string {
  return writeLegacy(storagesRoot, sessionId, { version: 1, record: value });
}

function imported(result: LegacyAnchorImportResult) {
  expect(result.status).toBe('imported');
  if (result.status !== 'imported') throw new Error(`expected imported, got ${result.status}`);
  return result;
}

describe('legacy anchor handoff × real SQLite/WAL store', () => {
  it('treats a stage refused because another process just activated the import as already active', async () => {
    const { dbPath, storagesRoot, backupRoot } = workspace();
    const store = await open(dbPath);
    writeRecord(storagesRoot, 'legacy-race', snap(1));
    await new AnchorImportRepository(store).activateEmpty();
    // Simulate the losing process having observed the state before the
    // winner's finalize committed. Its real stage write is then refused.
    vi.spyOn(AnchorImportRepository.prototype, 'status').mockResolvedValueOnce({
      state: 'pending', stagedCount: 0, receipt: null,
    });
    const result = await importLegacyAnchorsOnce({ store, storagesRoot, backupRoot });
    expect(result).toMatchObject({
      status: 'already-active', imported: null, receipt: { mode: 'no-legacy-records' },
    });
  });

  it('keeps committed staging invisible until finalize and rejects readonly/duplicate writes', async () => {
    const { dbPath } = workspace();
    const store = await open(dbPath);
    const imports = new AnchorImportRepository(store);
    const anchors = new AnchorRepository(store);
    const seed = snap(1);
    await store.write({ op: 'anchorWrite', sessionId: 'stale', snapshotJson: JSON.stringify(seed) });
    const incoming = snap(2);

    await imports.stage([{ sessionId: 'legacy-a', snapshotJson: JSON.stringify(incoming) }]);
    expect(await imports.status()).toMatchObject({ state: 'staging', stagedCount: 1 });
    expect(await anchors.load('legacy-a')).toBeUndefined();
    expect(await anchors.load('stale')).toBeUndefined();
    await anchors.save('during-staging', snap(3));
    expect(await store.read({ op: 'anchorRead', sessionId: 'during-staging' })).toBeNull();

    // A rejected restage rolls back without clobbering the previously committed staging.
    await expect(imports.stage([
      { sessionId: 'Upper', snapshotJson: JSON.stringify(incoming) },
      { sessionId: 'upper', snapshotJson: JSON.stringify(incoming) },
    ])).rejects.toSatisfy((error: unknown) => isStoreFailure(error, 'invalid-request'));
    expect(await imports.staged()).toEqual([
      { sessionId: 'legacy-a', snapshotJson: JSON.stringify(incoming), savedAt: incoming.savedAt },
    ]);
    await expect(store.read({ op: 'anchorImportStage', records: [] }))
      .rejects.toSatisfy((error: unknown) => isStoreFailure(error, 'readonly'));
    await expect(store.read({ op: 'anchorImportFinalize', receiptJson: '{}' }))
      .rejects.toSatisfy((error: unknown) => isStoreFailure(error, 'readonly'));
    await expect(store.read({ op: 'anchorImportActivateEmpty' }))
      .rejects.toSatisfy((error: unknown) => isStoreFailure(error, 'readonly'));

    await imports.finalize({ mode: 'test' });
    expect(await imports.status()).toEqual({ state: 'active', stagedCount: 0, receipt: { mode: 'test' } });
    expect(await anchors.load('legacy-a')).toEqual(incoming);
    // Finalize replaces the live table with exactly the staged batch; rows
    // written before activation are never mixed into the imported state.
    expect(await anchors.load('stale')).toBeUndefined();
    expect(await anchors.load('during-staging')).toBeUndefined();
  });

  it('imports all legacy records, archives originals, and never falls back when old files reappear', async () => {
    const { dbPath, storagesRoot, backupRoot } = workspace();
    const store = await open(dbPath);
    const first = snap(1);
    const second = snap(2);
    const pathA = writeRecord(storagesRoot, 'session-a', first);
    const pathB = writeRecord(storagesRoot, 'session-b', second);
    const originalA = readFileSync(pathA);
    const originalB = readFileSync(pathB);

    const result = imported(await importLegacyAnchorsOnce({
      store, storagesRoot, backupRoot, now: () => 1234,
    }));
    expect(result.imported).toBe(2);
    expect(result.batchId).toMatch(/[A-Za-z0-9_-]+/);
    expect(await new AnchorImportRepository(store).status()).toMatchObject({
      state: 'active', stagedCount: 0, receipt: { imported: 2, batchId: result.batchId },
    });
    expect(existsSync(pathA)).toBe(false);
    expect(existsSync(pathB)).toBe(false);
    const final = join(backupRoot, 'archives', result.batchId);
    expect(result.archiveDir).toBe(final);
    expect(existsSync(join(final, 'anchor', 'session-a.json'))).toBe(true);
    expect(existsSync(join(final, 'anchor', 'session-b.json'))).toBe(true);
    expect(readFileSync(join(final, 'anchor', 'session-a.json')).equals(originalA)).toBe(true);
    expect(readFileSync(join(final, 'anchor', 'session-b.json')).equals(originalB)).toBe(true);
    expect(readPendingArchive(backupRoot)).toBeUndefined();
    expect(existsSync(join(backupRoot, '.work', result.batchId))).toBe(false);

    const anchors = new AnchorRepository(store);
    expect(await anchors.load('session-a')).toEqual(first);
    expect(await anchors.load('session-b')).toEqual(second);

    // An old file recreated after active is ignored and left untouched.
    const replacement = snap(99);
    const reappeared = writeRecord(storagesRoot, 'session-a', replacement);
    const again = await importLegacyAnchorsOnce({ store, storagesRoot, backupRoot });
    expect(again).toMatchObject({ status: 'already-active', imported: 2 });
    expect(await anchors.load('session-a')).toEqual(first);
    expect(JSON.parse(readFileSync(reappeared, 'utf8')).record).toEqual(replacement);

    // New writes own the live table and survive a reopen.
    const updated = snap(8);
    await anchors.save('session-a', updated);
    await store.close();
    stores.length = 0;
    const reopened = await open(dbPath);
    expect(await new AnchorRepository(reopened).load('session-a')).toEqual(updated);
    expect(await new AnchorRepository(reopened).load('session-b')).toEqual(second);
  });

  it('blocks the whole batch on one bad legacy record and keeps every original untouched', async () => {
    const { dbPath, storagesRoot, backupRoot } = workspace();
    const store = await open(dbPath);
    const good = writeRecord(storagesRoot, 'good', snap(4));
    const bad = writeRecord(storagesRoot, 'bad', { v: 1 });
    const goodBytes = readFileSync(good);
    const badBytes = readFileSync(bad);

    const refused = await importLegacyAnchorsOnce({ store, storagesRoot, backupRoot });
    expect(refused).toMatchObject({ status: 'blocked', code: 'invalid-legacy-records' });
    if (refused.status !== 'blocked') throw new Error('expected blocked');
    expect(refused.problems).toEqual([
      expect.objectContaining({ sourcePath: bad, code: 'invalid-record' }),
    ]);
    expect(await new AnchorImportRepository(store).status()).toEqual({
      state: 'pending', stagedCount: 0, receipt: null,
    });
    expect(await store.read({ op: 'anchorRead', sessionId: 'good' })).toBeNull();
    expect(readFileSync(good).equals(goodBytes)).toBe(true);
    expect(readFileSync(bad).equals(badBytes)).toBe(true);
    expect(existsSync(backupRoot)).toBe(false);

    writeFileSync(bad, JSON.stringify({ version: 1, record: snap(5) }));
    expect(imported(await importLegacyAnchorsOnce({ store, storagesRoot, backupRoot })).imported).toBe(2);
    expect(await new AnchorRepository(store).load('good')).toEqual(snap(4));
    expect(await new AnchorRepository(store).load('bad')).toEqual(snap(5));
  });

  it('rolls back moved originals on failure, keeps staging inactive, and resumes from the manifest', async () => {
    const { dbPath, storagesRoot, backupRoot } = workspace();
    const store = await open(dbPath);
    const pathA = writeRecord(storagesRoot, 'session-a', snap(1));
    const pathB = writeRecord(storagesRoot, 'session-b', snap(2));
    const bytesA = readFileSync(pathA);
    const bytesB = readFileSync(pathB);
    let injected = false;

    const interrupted = await importLegacyAnchorsOnce({
      store, storagesRoot, backupRoot,
      hooks: {
        onStep(step, info) {
          if (step === 'after-move' && info.moved === 1 && !injected) {
            injected = true;
            throw new Error('simulated restart after first move');
          }
        },
      },
    });
    expect(interrupted).toMatchObject({ status: 'blocked', code: 'archive-failed' });
    expect(injected).toBe(true);
    expect(await new AnchorImportRepository(store).status()).toMatchObject({
      state: 'staging', stagedCount: 2, receipt: null,
    });
    // Committed staging is still not a live anchor surface.
    expect(await new AnchorRepository(store).load('session-a')).toBeUndefined();
    const pending = readPendingArchive(backupRoot);
    expect(pending).toBeDefined();
    expect(pending?.entries.map((entry) => entry.archiveName)).toEqual([
      'anchor/session-a.json', 'anchor/session-b.json',
    ]);
    // The first moved original was rolled back; both remain available to retry.
    expect(readFileSync(pathA).equals(bytesA)).toBe(true);
    expect(readFileSync(pathB).equals(bytesB)).toBe(true);
    const final = join(backupRoot, 'archives', pending!.batchId);
    expect(existsSync(join(final, 'anchor', 'session-a.json'))).toBe(true);
    expect(existsSync(join(final, 'anchor', 'session-b.json'))).toBe(true);

    const resumed = imported(await importLegacyAnchorsOnce({ store, storagesRoot, backupRoot }));
    expect(resumed.batchId).toBe(pending!.batchId);
    expect(resumed.imported).toBe(2);
    expect(readPendingArchive(backupRoot)).toBeUndefined();
    expect(existsSync(pathA)).toBe(false);
    expect(existsSync(pathB)).toBe(false);
    expect(await new AnchorRepository(store).load('session-a')).toEqual(snap(1));
    expect(await new AnchorRepository(store).load('session-b')).toEqual(snap(2));
  });

  it('activates a fresh install only when no legacy records or staging exist', async () => {
    const { dbPath, storagesRoot, backupRoot } = workspace();
    const store = await open(dbPath);
    expect(await importLegacyAnchorsOnce({ store, storagesRoot, backupRoot }))
      .toEqual({ status: 'activated-empty' });
    expect(await new AnchorImportRepository(store).status()).toMatchObject({ state: 'active', stagedCount: 0 });
    expect(await importLegacyAnchorsOnce({ store, storagesRoot, backupRoot }))
      .toMatchObject({ status: 'already-active', imported: null });
    expect(existsSync(backupRoot)).toBe(false);

    const anchors = new AnchorRepository(store);
    await anchors.save('new-session', snap(3));
    expect(parseSnapshot(JSON.parse(await store.read<string>({
      op: 'anchorRead', sessionId: 'new-session',
    })))).toEqual(snap(3));
  });
});
