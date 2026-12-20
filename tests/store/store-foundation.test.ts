import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openStore, isStoreFailure } from '../../src/store/store-client.js';

const dirs: string[] = [];
const stores: Awaited<ReturnType<typeof openStore>>[] = [];

function tempDb(): string {
  const dir = mkdtempSync(join(tmpdir(), 'strata-store-'));
  dirs.push(dir);
  return join(dir, 'strata.sqlite3');
}

afterEach(async () => {
  for (const store of stores.splice(0)) await store.close().catch(() => undefined);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('SQLite store foundation', () => {
  it('opens a real WAL database in a worker and creates the domain schema', async () => {
    const dbPath = tempDb();
    const store = await openStore({ dbPath, readWorkers: 1 });
    stores.push(store);

    const info = await store.read<{
      userVersion: number;
      journalMode: string;
      foreignKeys: number;
      queryOnly: number;
      tables: string[];
    }>({ op: 'diagnostics' });

    expect(readFileSync(dbPath).subarray(0, 16).toString('utf8')).toBe('SQLite format 3\0');
    expect(info.userVersion).toBe(3);
    expect(info.journalMode.toLowerCase()).toBe('wal');
    expect(info.foreignKeys).toBe(1);
    expect(info.queryOnly).toBe(1);
    expect(info.tables).toEqual(expect.arrayContaining([
      'anchor_state',
      'source_session',
      'open_compaction',
      'compaction_fact',
      'session_stats',
      'store_rollup',
      'store_meta',
      'anchor_import_staging',
    ]));
  });

  it('migrates a v1 database in place without losing existing rows', async () => {
    const dbPath = tempDb();
    const raw = new DatabaseSync(dbPath);
    // Build the exact v1 schema by importing the worker's frozen DDL, then
    // stamp it as v1 (as a pre-T3 installation would look on disk).
    const schemaUrl = new URL('../../src/store/workers/schema.mjs', import.meta.url).href;
    const v1 = (await import(schemaUrl)).SCHEMA_V1 as string;
    raw.exec(v1);
    raw.exec('PRAGMA user_version = 1');
    raw.prepare('INSERT INTO store_meta(key, value) VALUES(?, ?)').run('existing', 'keep');
    raw.close();

    const store = await openStore({ dbPath, readWorkers: 1 });
    stores.push(store);
    const info = await store.read<{ userVersion: number; tables: string[] }>({ op: 'diagnostics' });
    expect(info.userVersion).toBe(3);
    expect(info.tables).toContain('anchor_import_staging');
    expect(await store.read({ op: 'anchorImportStatus' })).toMatchObject({ state: 'pending', stagedCount: 0 });
    await store.close();
    stores.length = 0;
    const reread = new DatabaseSync(dbPath, { readOnly: true });
    expect(reread.prepare('SELECT value FROM store_meta WHERE key = ?').get('existing')).toEqual({ value: 'keep' });
    reread.close();
  });

  it('refuses a newer schema without modifying it', async () => {
    const dbPath = tempDb();
    const raw = new DatabaseSync(dbPath);
    raw.exec('PRAGMA user_version=99');
    raw.close();

    await expect(openStore({ dbPath, readWorkers: 1 })).rejects.toSatisfy(
      (error: unknown) => isStoreFailure(error, 'schema-newer'),
    );
    const reread = new DatabaseSync(dbPath);
    expect((reread.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(99);
    reread.close();
  });

  it('identifies a corrupt file and leaves its bytes untouched', async () => {
    const dbPath = tempDb();
    const junk = Buffer.from('this is not an SQLite database');
    writeFileSync(dbPath, junk);

    await expect(openStore({ dbPath, readWorkers: 1 })).rejects.toSatisfy(
      (error: unknown) => isStoreFailure(error, 'corrupt'),
    );
    expect(readFileSync(dbPath).equals(junk)).toBe(true);
  });
});
