import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openStore, isStoreFailure } from '../../src/store/store-client.js';

const dirs: string[] = [];
const stores: Awaited<ReturnType<typeof openStore>>[] = [];

function tempDb(): string {
  const dir = mkdtempSync(join(tmpdir(), 'strata-maint-'));
  dirs.push(dir);
  return join(dir, 'strata.sqlite3');
}

afterEach(async () => {
  for (const store of stores.splice(0)) await store.close().catch(() => undefined);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function churn(store: Awaited<ReturnType<typeof openStore>>, rows = 40, bodyBytes = 8192): Promise<void> {
  const body = 'x'.repeat(bodyBytes);
  for (let i = 0; i < rows; i++) {
    await store.write({
      op: 'anchorWrite',
      sessionId: `maint-churn-${i}`,
      snapshotJson: JSON.stringify({ v: 1, savedAt: Date.now(), body }),
    });
  }
}

function rawScalar(dbPath: string, sql: string): unknown {
  const raw = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = raw.prepare(sql).get() as Record<string, unknown>;
    return Object.values(row)[0];
  } finally {
    raw.close();
  }
}

/** Anchor-row fingerprint: count, total snapshot length and one sample row. */
function anchorSnapshot(dbPath: string): { count: number; len: number; sample: string | null } {
  const raw = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const agg = raw.prepare(
      "SELECT COUNT(*) AS c, COALESCE(SUM(LENGTH(snapshot_json)), 0) AS s FROM anchor_state WHERE session_id LIKE 'maint-churn-%'",
    ).get() as { c: number; s: number };
    const sample = raw.prepare("SELECT snapshot_json FROM anchor_state WHERE session_id = 'maint-churn-3'").get() as
      { snapshot_json: string } | undefined;
    return { count: Number(agg.c), len: Number(agg.s), sample: sample ? String(sample.snapshot_json) : null };
  } finally {
    raw.close();
  }
}

async function statsPageValue(dbPath: string): Promise<Record<string, unknown>> {
  const url = new URL('../../src/store/workers/stats-queries.mjs', import.meta.url).href;
  const handler = ((await import(url)) as {
    handleStatsRequest: (db: DatabaseSync, request: Record<string, unknown>) => { handled: boolean; value?: any };
  }).handleStatsRequest;
  const raw = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const result = handler(raw, { op: 'statsPage', limit: 10 });
    expect(result.handled).toBe(true);
    const value = { ...(result.value as Record<string, unknown>) };
    delete value.maintenance;
    return value;
  } finally {
    raw.close();
  }
}

describe('store maintenance (real SQLite)', () => {
  it('vacuums freelist, reports freed bytes/pages, writes meta keys and populates sqlite_stat1', async () => {
    const dbPath = tempDb();
    const store = await openStore({ dbPath, readWorkers: 1 });
    stores.push(store);
    await churn(store);

    const raw = new DatabaseSync(dbPath);
    raw.prepare('DELETE FROM anchor_state').run();
    // Fold the WAL (including the deletions) into the main file first, so
    // the on-disk main-file size is comparable across the VACUUM.
    raw.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
    raw.close();

    const sizeBefore = statSync(dbPath).size;
    const result = await store.runMaintenance();

    expect(result.vacuum).toBe('done');
    expect(result.checkpoint).toBe('merged');
    expect(result.optimize).toBe('done');
    expect(result.freedPages).toBeGreaterThan(0);
    expect(result.freedBytes).toBe(result.beforeBytes - result.afterBytes);
    expect(result.freedBytes).toBeGreaterThan(0);
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
    // Main file actually shrank by roughly the reported logical bytes.
    const sizeAfter = statSync(dbPath).size;
    expect(sizeBefore - sizeAfter).toBeGreaterThan(0);
    expect(Math.abs((sizeBefore - sizeAfter) - result.freedBytes)).toBeLessThan(64 * 1024);

    expect(rawScalar(dbPath, 'PRAGMA freelist_count')).toBe(0);
    expect(rawScalar(dbPath, 'SELECT COUNT(*) FROM sqlite_stat1')).toBeGreaterThan(0);

    const meta = new DatabaseSync(dbPath, { readOnly: true });
    const rows = meta.prepare("SELECT key, value FROM store_meta WHERE key LIKE 'maintenance.%' ORDER BY key").all() as Array<{ key: string; value: string }>;
    meta.close();
    expect(rows.map((r) => r.key)).toEqual([
      'maintenance.last_at',
      'maintenance.last_duration_ms',
      'maintenance.last_freed_bytes',
    ]);
    const freed = rows.find((r) => r.key === 'maintenance.last_freed_bytes');
    expect(freed && Number.isSafeInteger(Number(freed.value))).toBe(true);
    expect(Number(freed?.value)).toBe(result.freedBytes);
  }, 30000);

  it('skips vacuum when freelist is empty and still refreshes stats', async () => {
    const dbPath = tempDb();
    const store = await openStore({ dbPath, readWorkers: 1 });
    stores.push(store);
    await churn(store, 5, 1024);

    const result = await store.runMaintenance();
    expect(result.vacuum).toBe('skipped-clean');
    expect(result.freedBytes).toBe(0);
    expect(result.freedPages).toBe(0);
    expect(result.optimize).toBe('done');
  }, 30000);

  it('rejects maintenance on the read channel with readonly', async () => {
    const dbPath = tempDb();
    const store = await openStore({ dbPath, readWorkers: 1 });
    stores.push(store);

    await expect(store.read({ op: 'maintenance' })).rejects.toSatisfy(
      (error: unknown) => isStoreFailure(error, 'readonly'),
    );
  });

  it('fails busy without writing meta when an external write transaction holds the database', async () => {
    const dbPath = tempDb();
    const store = await openStore({ dbPath, readWorkers: 1 });
    stores.push(store);
    await churn(store, 5, 2048);
    const raw = new DatabaseSync(dbPath);
    raw.prepare("DELETE FROM anchor_state WHERE session_id IN ('maint-churn-0', 'maint-churn-1')").run();
    const snapshotBefore = anchorSnapshot(dbPath);
    expect(snapshotBefore.count).toBe(3);
    // WAL read snapshots do not block VACUUM (verified interactively); the
    // busy source VACUUM actually hits is an exclusive-lock conflict, here
    // an external writer holding RESERVED via BEGIN IMMEDIATE.
    raw.exec('BEGIN IMMEDIATE');

    try {
      await expect(store.runMaintenance()).rejects.toSatisfy(
        (error: unknown) => isStoreFailure(error, 'busy'),
      );
    } finally {
      raw.exec('ROLLBACK');
      raw.close();
    }
    expect(rawScalar(dbPath, "SELECT COUNT(*) FROM store_meta WHERE key LIKE 'maintenance.%'")).toBe(0);
    expect(anchorSnapshot(dbPath)).toEqual(snapshotBefore);
  }, 30000);

  it('keeps anchor rows and stats page identical across a vacuum', async () => {
    const dbPath = tempDb();
    const store = await openStore({ dbPath, readWorkers: 1 });
    stores.push(store);
    await churn(store, 10, 8192);

    const raw = new DatabaseSync(dbPath);
    raw.prepare(
      "DELETE FROM anchor_state WHERE session_id IN ('maint-churn-0', 'maint-churn-1', 'maint-churn-2', 'maint-churn-4', 'maint-churn-5', 'maint-churn-6', 'maint-churn-8', 'maint-churn-9')",
    ).run();
    raw.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
    raw.close();

    const before = anchorSnapshot(dbPath);
    expect(before.count).toBe(2);
    const statsBefore = await statsPageValue(dbPath);

    const result = await store.runMaintenance();
    expect(result.vacuum).toBe('done');
    expect(anchorSnapshot(dbPath)).toEqual(before);
    expect(await statsPageValue(dbPath)).toEqual(statsBefore);
  }, 60000);

  it('serves concurrent reads during maintenance and keeps aux rows intact', async () => {
    const dbPath = tempDb();
    const seed = new DatabaseSync(dbPath);
    seed.exec('PRAGMA journal_mode=WAL');
    seed.exec('CREATE TABLE maint_aux (id INTEGER PRIMARY KEY, data BLOB)');
    const insert = seed.prepare('INSERT INTO maint_aux (data) VALUES (randomblob(4096))');
    seed.exec('BEGIN');
    for (let row = 0; row < 12000; row++) insert.run();
    seed.exec('COMMIT');
    seed.prepare('DELETE FROM maint_aux WHERE id % 2 = 0').run();
    seed.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
    seed.close();

    const store = await openStore({ dbPath, readWorkers: 1 });
    stores.push(store);

    const reader = new DatabaseSync(dbPath, { readOnly: true });
    reader.exec('PRAGMA busy_timeout = 5000');
    const countStmt = reader.prepare('SELECT COUNT(*) AS c FROM maint_aux');
    const expected = Number((countStmt.get() as { c: number }).c);
    expect(expected).toBe(6000);

    const work = store.runMaintenance();
    let settled = false;
    void work.then(() => { settled = true; }, () => { settled = true; });
    let reads = 0;
    try {
      while (!settled) {
        const count = Number((countStmt.get() as { c: number }).c);
        expect(count).toBe(expected);
        reads++;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    } finally {
      reader.close();
    }

    const result = await work;
    expect(result.vacuum).toBe('done');
    expect(reads).toBeGreaterThan(0);
    expect(rawScalar(dbPath, 'SELECT COUNT(*) FROM maint_aux')).toBe(expected);
  }, 60000);
});

describe('maintenance handler step semantics (stub db)', () => {
  interface StubOptions {
    failOptimize?: boolean;
    failCheckpoint?: boolean;
    failMeta?: boolean;
    checkpointBusy?: boolean;
  }

  function stubDb(options: StubOptions = {}) {
    const state = { pageCount: 100, freelistCount: 30, pageSize: 4096 };
    const calls: string[] = [];
    const metaWrites: Array<[string, string]> = [];
    const pragmaValue = (name: string): number =>
      name === 'page_count' ? state.pageCount
        : name === 'freelist_count' ? state.freelistCount
          : state.pageSize;
    const db = {
      exec(sql: string): void {
        calls.push(sql);
        if (sql === 'VACUUM') { state.pageCount = 70; state.freelistCount = 0; }
        if (sql === 'BEGIN IMMEDIATE' && options.failMeta) throw new Error('meta begin failed');
        if (sql.includes('PRAGMA optimize') && options.failOptimize) throw new Error('optimize failed');
      },
      prepare(sql: string) {
        if (sql.startsWith('PRAGMA wal_checkpoint')) {
          return {
            get: () => {
              if (options.failCheckpoint) throw new Error('checkpoint failed');
              return { busy: options.checkpointBusy ? 1 : 0, log: 0, checkpointed: 0 };
            },
          };
        }
        if (sql.startsWith('PRAGMA ')) {
          const name = sql.slice('PRAGMA '.length).trim();
          return { get: () => ({ [name]: pragmaValue(name) }) };
        }
        if (sql.includes('INSERT INTO store_meta')) {
          return {
            run: (key: string, value: string) => {
              if (options.failMeta) throw new Error('meta write failed');
              metaWrites.push([key, value]);
            },
          };
        }
        throw new Error(`unexpected prepare: ${sql}`);
      },
    };
    return { db, calls, metaWrites };
  }

  async function loadHandler(): Promise<(db: unknown, req: unknown, writable: boolean) => { handled: boolean; value?: Record<string, unknown> }> {
    const url = new URL('../../src/store/workers/maintenance.mjs', import.meta.url).href;
    const mod = (await import(url)) as { handleMaintenanceRequest: never };
    return mod.handleMaintenanceRequest as never;
  }

  it('returns success with optimize failed when optimize throws, vacuum already effective', async () => {
    const handler = await loadHandler();
    const { db, metaWrites } = stubDb({ failOptimize: true });
    const reply = handler(db, { op: 'maintenance' }, true);
    expect(reply.handled).toBe(true);
    expect(reply.value).toMatchObject({
      vacuum: 'done',
      optimize: 'failed',
      beforeBytes: 100 * 4096,
      afterBytes: 70 * 4096,
      freedBytes: 30 * 4096,
      freedPages: 30,
    });
    expect(metaWrites.map(([k]) => k)).toEqual([
      'maintenance.last_at',
      'maintenance.last_freed_bytes',
      'maintenance.last_duration_ms',
    ]);
  });

  it('marks checkpoint busy/failed as soft step states without failing the result', async () => {
    const handler = await loadHandler();
    const busy = handler(stubDb({ checkpointBusy: true }).db, { op: 'maintenance' }, true);
    expect(busy.value).toMatchObject({ checkpoint: 'busy', vacuum: 'done' });
    const failed = handler(stubDb({ failCheckpoint: true }).db, { op: 'maintenance' }, true);
    expect(failed.value).toMatchObject({ checkpoint: 'failed', vacuum: 'done' });
  });

  it('keeps the receipt unchanged when writing meta records fails', async () => {
    const handler = await loadHandler();
    const reply = handler(stubDb({ failMeta: true }).db, { op: 'maintenance' }, true);
    expect(reply.handled).toBe(true);
    expect(reply.value).toMatchObject({ vacuum: 'done', optimize: 'done' });
  });

  it('rejects non-writer mode with readonly and ignores other ops', async () => {
    const handler = await loadHandler();
    expect(handler(stubDb().db, { op: 'diagnostics' }, true)).toEqual({ handled: false });
    expect(() => handler(stubDb().db, { op: 'maintenance' }, false)).toThrowError(
      expect.objectContaining({ storeCode: 'readonly' }),
    );
  });
});
