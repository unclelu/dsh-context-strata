import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { SCHEMA_VERSION, SCHEMA_V1, SCHEMA_V2, SCHEMA_V3, SCHEMA_V4, classifySqliteError } from './schema.mjs';
import { handleIndexRequest } from './index-transactions.mjs';
import { handleStatsRequest } from './stats-queries.mjs';
import { handleAnchorRequest } from './anchor-transactions.mjs';
import { handleAnchorImportRequest } from './anchor-import-transactions.mjs';
import { handleMaintenanceRequest } from './maintenance.mjs';

const { dbPath, mode } = workerData;
let db;
let closing = false;
let watchTimer;

function fail(error) {
  return error && typeof error.code === 'string' && typeof error.retryable === 'boolean'
    ? error
    : classifySqliteError(error);
}

function tableNames() {
  return db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all().map((row) => row.name);
}

function dispatch(request) {
  const anchored = handleAnchorRequest(db, request, mode === 'write');
  if (anchored.handled) return anchored.value;
  const indexed = handleIndexRequest(db, request, mode === 'write');
  if (indexed.handled) return indexed.value;
  const stats = handleStatsRequest(db, request);
  if (stats.handled) return stats.value;
  const maintenance = handleMaintenanceRequest(db, request, mode === 'write');
  if (maintenance.handled) return maintenance.value;
  const imported = handleAnchorImportRequest(db, request, mode === 'write');
  if (imported.handled) return imported.value;
  switch (request.op) {
    case 'diagnostics': {
      const scalar = (sql) => Object.values(db.prepare(sql).get())[0];
      return {
        userVersion: scalar('PRAGMA user_version'),
        journalMode: scalar('PRAGMA journal_mode'),
        foreignKeys: scalar('PRAGMA foreign_keys'),
        queryOnly: scalar('PRAGMA query_only'),
        tables: tableNames(),
      };
    }
    default: {
      const error = new Error(`unknown store operation: ${String(request.op)}`);
      error.storeCode = 'invalid-request';
      throw error;
    }
  }
}

try {
  if (mode === 'write') {
    mkdirSync(dirname(dbPath), { recursive: true });
    db = new DatabaseSync(dbPath);
    db.exec('PRAGMA busy_timeout = 2000');
    const version = Object.values(db.prepare('PRAGMA user_version').get())[0];
    if (version > SCHEMA_VERSION) {
      const error = new Error(`database schema ${version} needs a newer plugin (supported ${SCHEMA_VERSION})`);
      error.storeCode = 'schema-newer';
      throw error;
    }
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA synchronous = FULL');
    db.exec('PRAGMA foreign_keys = ON');
    if (version < SCHEMA_VERSION) {
      db.exec('BEGIN IMMEDIATE');
      try {
        // Another host process may have advanced the schema before this
        // writer acquired the lock; decide from the version inside the txn.
        const current = Object.values(db.prepare('PRAGMA user_version').get())[0];
        if (current > SCHEMA_VERSION) {
          const error = new Error(`database schema ${current} needs a newer plugin (supported ${SCHEMA_VERSION})`);
          error.storeCode = 'schema-newer';
          throw error;
        }
        if (current === 0) db.exec(SCHEMA_V1);
        if (current < 2) db.exec(SCHEMA_V2);
        if (current < 3) db.exec(SCHEMA_V3);
        if (current < 4) db.exec(SCHEMA_V4);
        db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
        db.exec('COMMIT');
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch { /* original error wins */ }
        throw error;
      }
    }
  } else {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 2000');
    db.exec('PRAGMA query_only = ON');
  }
  if (mode === 'read') {
    // data_version changes only when another connection commits. This is a
    // connection-local advisory probe, never a source of facts or revisions.
    const interval = Math.max(5, Math.min(Number(workerData.readWatchIntervalMs ?? 100), 60_000));
    let last = Number(Object.values(db.prepare('PRAGMA data_version').get())[0]);
    watchTimer = setInterval(() => {
      if (closing || !db) return;
      try {
        const current = Number(Object.values(db.prepare('PRAGMA data_version').get())[0]);
        if (current !== last) {
          last = current;
          parentPort.postMessage({ kind: 'data-version', version: current });
        }
      } catch {
        // A transient probe failure is not a fact. The next request or probe
        // reports the actual store error; never turn this hint into data.
      }
    }, interval);
    watchTimer.unref?.();
  }
  parentPort.postMessage({ kind: 'ready' });
} catch (error) {
  let failure;
  if (error?.storeCode === 'schema-newer') {
    failure = { code: 'schema-newer', retryable: false, detail: error.message };
  } else {
    failure = fail(error);
  }
  parentPort.postMessage({ kind: 'fatal', error: failure });
  try { db?.close(); } catch { /* startup already failed */ }
  process.exitCode = 0;
}

if (db) parentPort?.on('message', (message) => {
  if (!db || closing) return;
  if (message.kind === 'close') {
    closing = true;
    if (watchTimer) clearInterval(watchTimer);
    watchTimer = undefined;
    try {
      if (mode === 'write') db.exec('PRAGMA wal_checkpoint(PASSIVE)');
      db.close();
      db = undefined;
      parentPort.postMessage({ kind: 'reply', id: message.id, ok: true, value: null });
    } catch (error) {
      parentPort.postMessage({ kind: 'reply', id: message.id, ok: false, error: fail(error) });
    }
    return;
  }
  if (message.kind !== 'request') return;
  try {
    const value = dispatch(message.request);
    parentPort.postMessage({ kind: 'reply', id: message.id, ok: true, value });
  } catch (error) {
    if (typeof error?.storeCode === 'string') {
      parentPort.postMessage({
        kind: 'reply', id: message.id, ok: false,
        error: { code: error.storeCode, retryable: error.retryable === true, detail: error.message },
      });
    } else {
      parentPort.postMessage({ kind: 'reply', id: message.id, ok: false, error: fail(error) });
    }
  }
});
