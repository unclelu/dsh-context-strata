// Manual store maintenance: whole-database VACUUM reclaim + WAL checkpoint
// merge + statistics refresh, executed as one request on the writer
// connection in autocommit (VACUUM cannot run inside a transaction). A
// VACUUM failure is hard and propagates (classified at the runtime
// boundary); checkpoint, optimize and the last-maintenance record write are
// soft steps reported in the result instead of failing it.

function failure(code, message, retryable = false) {
  const error = new Error(message);
  error.storeCode = code;
  error.retryable = retryable;
  return error;
}

function setMeta(db, key, value) {
  db.prepare(`INSERT INTO store_meta(key, value) VALUES(?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(key, value);
}

function readCounts(db) {
  const scalar = (sql) => {
    const row = db.prepare(sql).get();
    if (!row) throw failure('unavailable', 'maintenance pragma returned no row: ' + sql);
    return Number(Object.values(row)[0]);
  };
  return {
    pageCount: scalar('PRAGMA page_count'),
    freelistCount: scalar('PRAGMA freelist_count'),
    pageSize: scalar('PRAGMA page_size'),
  };
}

/** Manual maintenance command. Returns { handled: false } for other repositories. */
export function handleMaintenanceRequest(db, request, writer) {
  if (request.op !== 'maintenance') return { handled: false };
  if (!writer) throw failure('readonly', 'maintenance requires the writer worker');

  const startedAt = Date.now();
  const before = readCounts(db);
  const beforeBytes = before.pageCount * before.pageSize;

  let vacuum;
  let afterBytes = beforeBytes;
  let freedPages = 0;
  if (before.freelistCount === 0) {
    vacuum = 'skipped-clean';
  } else {
    db.exec('VACUUM');
    vacuum = 'done';
    const after = readCounts(db);
    afterBytes = after.pageCount * after.pageSize;
    freedPages = before.freelistCount;
  }

  let checkpoint = 'merged';
  try {
    const row = db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get();
    if (Number(Object.values(row)[0]) !== 0) checkpoint = 'busy';
  } catch {
    checkpoint = 'failed';
  }

  let optimize = 'done';
  try {
    db.exec('PRAGMA optimize');
  } catch {
    optimize = 'failed';
  }

  const durationMs = Math.max(0, Date.now() - startedAt);
  const freedBytes = beforeBytes - afterBytes;

  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      setMeta(db, 'maintenance.last_at', new Date().toISOString());
      setMeta(db, 'maintenance.last_freed_bytes', String(freedBytes));
      setMeta(db, 'maintenance.last_duration_ms', String(durationMs));
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* best-effort */ }
      throw error;
    }
  } catch {
    // Recording is best-effort: the receipt stands; the next page load may
    // still show the previous record.
  }

  return {
    handled: true,
    value: { vacuum, checkpoint, optimize, beforeBytes, afterBytes, freedBytes, freedPages, durationMs },
  };
}
