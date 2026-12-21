/**
 * Corrupt-store recovery contract: only a `corrupt` open failure may quarantine
 * the main database and its existing -wal/-shm sidecars, the moved bytes must
 * survive unchanged, and a failed quarantine must never create a fresh store.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  StoreFailureError,
  isStoreFailure,
  type StoreClient,
  type StoreFailure,
} from '../../src/store/store-client.js';
import {
  StoreRecoveryFailureError,
  openStoreWithRecovery,
  type CorruptStoreRecovery,
} from '../../src/store/recovery.js';

const dirs: string[] = [];
const stores: StoreClient[] = [];

function tempDb(): { dir: string; dbPath: string } {
  const dir = mkdtempSync(join(tmpdir(), 'strata-recovery-'));
  dirs.push(dir);
  return { dir, dbPath: join(dir, 'strata.sqlite3') };
}

afterEach(async () => {
  for (const store of stores.splice(0)) await store.close().catch(() => undefined);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const FIXED_NOW = 1_700_000_000_000;
const FIXED_NONCE = 'fixednonce';
const FIXED_SUFFIX = `.corrupt-${FIXED_NOW}-${FIXED_NONCE}`;

function writeCorruptFamily(dbPath: string): {
  main: Buffer;
  wal: Buffer;
  shm: Buffer;
} {
  const main = Buffer.from('this is not an SQLite database', 'utf8');
  const wal = Buffer.from('original-wal-bytes-preserved', 'utf8');
  const shm = Buffer.from('original-shm-bytes-preserved', 'utf8');
  writeFileSync(dbPath, main);
  writeFileSync(`${dbPath}-wal`, wal);
  writeFileSync(`${dbPath}-shm`, shm);
  return { main, wal, shm };
}

function recoveryOf(result: { recovery?: CorruptStoreRecovery }): CorruptStoreRecovery {
  expect(result.recovery).toBeDefined();
  return result.recovery!;
}

describe('corrupt store recovery', () => {
  it('quarantines main/-wal/-shm without changing bytes, creates a fresh store, and reopens normally next time', async () => {
    const { dir, dbPath } = tempDb();
    const original = writeCorruptFamily(dbPath);

    const first = await openStoreWithRecovery(
      { dbPath, readWorkers: 1 },
      { now: () => FIXED_NOW, nonce: () => FIXED_NONCE },
    );
    stores.push(first.store);
    const recovery = recoveryOf(first);
    expect(isStoreFailure(recovery.originalError, 'corrupt')).toBe(true);
    expect(recovery.originalError.retryable).toBe(false);
    const expectedDiagnostics = [
      `${dbPath}${FIXED_SUFFIX}`,
      `${dbPath}-wal${FIXED_SUFFIX}`,
      `${dbPath}-shm${FIXED_SUFFIX}`,
    ];
    expect(recovery.diagnostics).toEqual(expectedDiagnostics);
    expect(recovery.files.map((file) => file.role)).toEqual(['main', 'wal', 'shm']);
    expect(recovery.files.map((file) => file.originalPath)).toEqual([
      dbPath,
      `${dbPath}-wal`,
      `${dbPath}-shm`,
    ]);
    for (const diagnostic of expectedDiagnostics) expect(existsSync(diagnostic)).toBe(true);
    expect(readFileSync(expectedDiagnostics[0]!).equals(original.main)).toBe(true);
    expect(readFileSync(expectedDiagnostics[1]!).equals(original.wal)).toBe(true);
    expect(readFileSync(expectedDiagnostics[2]!).equals(original.shm)).toBe(true);

    // The original path now holds a fresh SQLite database, not the old bytes.
    expect(readFileSync(dbPath).subarray(0, 16).toString('utf8')).toBe('SQLite format 3\0');
    expect(readFileSync(dbPath).equals(original.main)).toBe(false);
    const info = await first.store.read<{ userVersion: number; tables: string[] }>({ op: 'diagnostics' });
    expect(info.userVersion).toBe(4);
    expect(info.tables).toEqual(expect.arrayContaining(['anchor_state', 'anchor_import_staging']));

    // Closing and opening again is an ordinary open: no new diagnostics, no recovery.
    await first.store.close();
    stores.pop();
    const diagnosticsOnDisk = readdirSync(dir)
      .filter((name) => name.includes('.corrupt-'))
      .sort();
    expect(diagnosticsOnDisk).toEqual(expectedDiagnostics.map((path) => path.slice(dir.length + 1)).sort());

    const second = await openStoreWithRecovery(
      { dbPath, readWorkers: 1 },
      { now: () => FIXED_NOW, nonce: () => 'should-not-appear' },
    );
    stores.push(second.store);
    expect(second.recovery).toBeUndefined();
    expect(existsSync(`${dbPath}.corrupt-${FIXED_NOW}-should-not-appear`)).toBe(false);
    expect(
      readdirSync(dir)
        .filter((name) => name.includes('.corrupt-'))
        .sort(),
    ).toEqual(diagnosticsOnDisk);
    await second.store.write({
      op: 'anchorWrite',
      sessionId: 'after-recovery',
      snapshotJson: JSON.stringify({ v: 1, savedAt: 2 }),
    });
    expect(await second.store.read({ op: 'anchorRead', sessionId: 'after-recovery' })).toContain('"savedAt":2');
  });

  it('never overwrites an existing diagnostic path; it picks a fresh nonce and moves all three files together', async () => {
    const { dbPath } = tempDb();
    const original = writeCorruptFamily(dbPath);
    const occupied = `${dbPath}.corrupt-${FIXED_NOW}-taken`;
    writeFileSync(occupied, 'existing-diagnostic-keep', 'utf8');
    const nonces = ['taken', 'fresh'];
    let index = 0;
    const result = await openStoreWithRecovery(
      { dbPath, readWorkers: 1 },
      { now: () => FIXED_NOW, nonce: () => nonces[index++] ?? 'extra' },
    );
    stores.push(result.store);
    const recovery = recoveryOf(result);
    expect(readFileSync(occupied, 'utf8')).toBe('existing-diagnostic-keep');
    const suffix = `.corrupt-${FIXED_NOW}-fresh`;
    expect(recovery.diagnostics).toEqual([
      `${dbPath}${suffix}`,
      `${dbPath}-wal${suffix}`,
      `${dbPath}-shm${suffix}`,
    ]);
    expect(readFileSync(recovery.diagnostics[0]!).equals(original.main)).toBe(true);
    expect(readFileSync(recovery.diagnostics[1]!).equals(original.wal)).toBe(true);
    expect(readFileSync(recovery.diagnostics[2]!).equals(original.shm)).toBe(true);
  });

  it('rethrows transient and non-corrupt store failures unchanged without touching any file', async () => {
    const failures: StoreFailure[] = [
      { code: 'busy', retryable: true, detail: 'database is locked' },
      { code: 'readonly', retryable: true, detail: 'attempt to write a readonly database' },
      { code: 'disk-full', retryable: true, detail: 'database or disk is full' },
      { code: 'unavailable', retryable: false, detail: 'unable to open database file' },
      { code: 'schema-newer', retryable: false, detail: 'database schema 99 needs a newer plugin' },
    ];
    for (const failure of failures) {
      const { dir, dbPath } = tempDb();
      const original = writeCorruptFamily(dbPath);
      const expected = new StoreFailureError(failure);
      let calls = 0;
      await expect(
        openStoreWithRecovery(
          { dbPath, readWorkers: 1 },
          {
            openStore: async () => {
              calls += 1;
              throw expected;
            },
            now: () => FIXED_NOW,
            nonce: () => FIXED_NONCE,
          },
        ),
      ).rejects.toBe(expected);
      expect(calls).toBe(1);
      expect(readdirSync(dir).sort()).toEqual([
        'strata.sqlite3',
        'strata.sqlite3-shm',
        'strata.sqlite3-wal',
      ]);
      expect(readFileSync(dbPath).equals(original.main)).toBe(true);
      expect(readFileSync(`${dbPath}-wal`).equals(original.wal)).toBe(true);
      expect(readFileSync(`${dbPath}-shm`).equals(original.shm)).toBe(true);
    }
  });

  it('a real schema-newer open failure leaves the database bytes and directory untouched', async () => {
    const { dir, dbPath } = tempDb();
    const raw = new DatabaseSync(dbPath);
    raw.exec('PRAGMA user_version = 99');
    raw.close();
    const before = readFileSync(dbPath);
    const entriesBefore = readdirSync(dir).sort();
    let caught: unknown;
    try {
      await openStoreWithRecovery({ dbPath, readWorkers: 1 });
    } catch (error) {
      caught = error;
    }
    expect(isStoreFailure(caught, 'schema-newer')).toBe(true);
    expect(readFileSync(dbPath).equals(before)).toBe(true);
    expect(readdirSync(dir).sort()).toEqual(entriesBefore);
    expect(existsSync(`${dbPath}${FIXED_SUFFIX}`)).toBe(false);
  });

  it('quarantine failure keeps the corrupt files in place, creates no fresh database, and preserves the original error', async () => {
    const { dir, dbPath } = tempDb();
    const original = writeCorruptFamily(dbPath);
    const occupied = `${dbPath}${FIXED_SUFFIX}`;
    writeFileSync(occupied, 'occupied-diagnostic-do-not-overwrite', 'utf8');
    let caught: unknown;
    try {
      await openStoreWithRecovery(
        { dbPath, readWorkers: 1 },
        { now: () => FIXED_NOW, nonce: () => FIXED_NONCE, maxAttempts: 1 },
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(StoreRecoveryFailureError);
    expect(isStoreFailure(caught, 'corrupt')).toBe(true);
    const recoveryError = caught as StoreRecoveryFailureError;
    expect(isStoreFailure(recoveryError.originalError, 'corrupt')).toBe(true);
    expect(recoveryError.message).toContain('quarantine');
    expect(recoveryError.message).toContain(recoveryError.originalError.message);
    expect(readFileSync(dbPath).equals(original.main)).toBe(true);
    expect(readFileSync(`${dbPath}-wal`).equals(original.wal)).toBe(true);
    expect(readFileSync(`${dbPath}-shm`).equals(original.shm)).toBe(true);
    expect(readFileSync(occupied, 'utf8')).toBe('occupied-diagnostic-do-not-overwrite');
    expect(readdirSync(dir)).toHaveLength(4);
    expect(readdirSync(dir).filter((name) => name.includes('.corrupt-'))).toHaveLength(1);
  });
});
