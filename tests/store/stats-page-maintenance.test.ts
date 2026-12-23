import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openStore } from '../../src/store/store-client.js';

/**
 * The page snapshot carries storage maintenance state read inside the same
 * snapshot: PRAGMA sizes plus the last-maintenance meta triple. Any corrupt
 * or partial meta degrades the whole lastMaintenance group to null, and a
 * broken size read omits the field — the page read itself never fails for it.
 */

type StatsHandler = (db: DatabaseSync, request: Record<string, unknown>) =>
  { handled: boolean; value?: any };

const dirs: string[] = [];
const dbs: DatabaseSync[] = [];
const stores: Awaited<ReturnType<typeof openStore>>[] = [];

afterEach(async () => {
  for (const db of dbs.splice(0)) db.close();
  for (const store of stores.splice(0)) await store.close().catch(() => undefined);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function loadHandler(): Promise<StatsHandler> {
  const url = new URL('../../src/store/workers/stats-queries.mjs', import.meta.url).href;
  return ((await import(url)) as { handleStatsRequest: StatsHandler }).handleStatsRequest;
}

async function openDb() {
  const dir = mkdtempSync(join(tmpdir(), 'strata-page-maintenance-'));
  dirs.push(dir);
  const dbPath = join(dir, 'strata.sqlite3');
  const store = await openStore({ dbPath, readWorkers: 1 });
  stores.push(store);
  const db = new DatabaseSync(dbPath);
  dbs.push(db);
  return db;
}

function setMeta(db: DatabaseSync, entries: Record<string, string>) {
  const stmt = db.prepare('INSERT INTO store_meta(key, value) VALUES (?, ?)');
  for (const [key, value] of Object.entries(entries)) stmt.run(key, value);
}

async function pageMaintenance(db: DatabaseSync) {
  const handler = await loadHandler();
  const result = handler(db, { op: 'statsPage', limit: 10 });
  expect(result.handled).toBe(true);
  return result.value?.maintenance;
}

const VALID_META = {
  'maintenance.last_at': '2026-12-23T08:30:00.000Z',
  'maintenance.last_freed_bytes': '2048',
  'maintenance.last_duration_ms': '37',
};

describe('stats page maintenance snapshot', () => {
  it('reports PRAGMA sizes with lastMaintenance null before any maintenance ran', async () => {
    const db = await openDb();
    const maintenance = await pageMaintenance(db);
    const pageSize = Number(Object.values(db.prepare('PRAGMA page_size').get() as object)[0]);
    const pageCount = Number(Object.values(db.prepare('PRAGMA page_count').get() as object)[0]);
    expect(maintenance.pageCount).toBe(pageCount);
    expect(maintenance.pageCount).toBeGreaterThan(0);
    expect(maintenance.dbBytes).toBe(pageCount * pageSize);
    expect(Number.isSafeInteger(maintenance.freelistPages)).toBe(true);
    expect(maintenance.freelistPages).toBeGreaterThanOrEqual(0);
    expect(maintenance.lastMaintenance).toBeNull();
  });

  it('parses the stored meta triple into the lastMaintenance group', async () => {
    const db = await openDb();
    setMeta(db, VALID_META);
    expect((await pageMaintenance(db)).lastMaintenance).toEqual({
      at: Date.parse(VALID_META['maintenance.last_at']),
      freedBytes: 2048,
      durationMs: 37,
    });
  });

  it('accepts a negative freedBytes record as stored', async () => {
    const db = await openDb();
    setMeta(db, { ...VALID_META, 'maintenance.last_freed_bytes': '-512' });
    expect((await pageMaintenance(db)).lastMaintenance?.freedBytes).toBe(-512);
  });

  it('degrades a corrupt or partial meta group to null without failing the page', async () => {
    const cases: Record<string, string>[] = [
      { ...VALID_META, 'maintenance.last_freed_bytes': 'abc' },
      { ...VALID_META, 'maintenance.last_duration_ms': '-5' },
      { ...VALID_META, 'maintenance.last_duration_ms': '1.5' },
      { ...VALID_META, 'maintenance.last_at': 'not-a-date' },
      { 'maintenance.last_at': VALID_META['maintenance.last_at'] },
      { ...VALID_META, 'maintenance.last_freed_bytes': '9007199254740993' },
    ];
    for (const entries of cases) {
      const db = await openDb();
      setMeta(db, entries);
      const maintenance = await pageMaintenance(db);
      expect(maintenance.pageCount, JSON.stringify(entries)).toBeGreaterThan(0);
      expect(maintenance.lastMaintenance, JSON.stringify(entries)).toBeNull();
    }
  });

  it('keeps maintenance off the sessions snapshot (page-only field)', async () => {
    const db = await openDb();
    setMeta(db, VALID_META);
    const handler = await loadHandler();
    const result = handler(db, { op: 'statsSessions', sort: 'net', limit: 10 });
    expect(result.handled).toBe(true);
    expect('maintenance' in result.value).toBe(false);
  });
});
