// Durable two-phase handoff of legacy per-record anchors. This module owns
// staging and the active marker; ordinary anchor traffic never sees staged
// rows and never mutates them.
const STATE_KEY = 'anchor_import.state';
const RECEIPT_KEY = 'anchor_import.receipt';
const MAX_ROWS = 100_000;
const MAX_JSON = 1024 * 1024;
const MAX_RECEIPT = 256 * 1024;

function failure(code, message, retryable = false) {
  const error = new Error(message);
  error.storeCode = code;
  error.retryable = retryable;
  return error;
}

function invalid(message) {
  return failure('invalid-request', message);
}

function meta(db, key) {
  const row = db.prepare('SELECT value FROM store_meta WHERE key = ?').get(key);
  return row ? row.value : undefined;
}

function setMeta(db, key, value) {
  db.prepare(`INSERT INTO store_meta(key, value) VALUES(?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(key, value);
}

function deleteMeta(db, key) {
  db.prepare('DELETE FROM store_meta WHERE key = ?').run(key);
}

function sessionIdOf(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512 || value.includes('\0')) {
    throw invalid('anchor import sessionId must be a non-empty bounded string');
  }
  return value;
}

function envelopeOf(json) {
  if (typeof json !== 'string' || json.length > MAX_JSON) throw invalid('anchor import snapshotJson must be bounded');
  let snapshot;
  try { snapshot = JSON.parse(json); } catch { throw invalid('anchor import snapshotJson is not JSON'); }
  if (snapshot === null || typeof snapshot !== 'object' || Array.isArray(snapshot)
      || snapshot.v !== 1 || typeof snapshot.savedAt !== 'number' || !Number.isFinite(snapshot.savedAt)) {
    throw invalid('anchor import snapshot envelope is invalid');
  }
  return snapshot;
}

function receiptOf(json) {
  if (typeof json !== 'string' || json.length > MAX_RECEIPT) throw invalid('anchor import receipt must be a bounded string');
  let receipt;
  try { receipt = JSON.parse(json); } catch { throw invalid('anchor import receipt is not JSON'); }
  if (receipt === null || typeof receipt !== 'object' || Array.isArray(receipt)) {
    throw invalid('anchor import receipt must be an object');
  }
  return json;
}

function stateOf(db) {
  const raw = meta(db, STATE_KEY);
  if (raw === undefined) return 'pending';
  if (raw === 'staging' || raw === 'active' || raw === 'pending') return raw;
  throw failure('corrupt', `unknown anchor import state: ${String(raw)}`);
}

function statusOf(db) {
  const state = stateOf(db);
  const row = db.prepare('SELECT COUNT(*) AS count FROM anchor_import_staging').get();
  const rawReceipt = meta(db, RECEIPT_KEY);
  let receipt = null;
  if (rawReceipt !== undefined) {
    try { receipt = JSON.parse(rawReceipt); } catch { throw failure('corrupt', 'anchor import receipt is unreadable'); }
  }
  return { state, stagedCount: Number(row.count), receipt };
}

function transaction(db, body) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const value = body();
    db.exec('COMMIT');
    return value;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* original error wins */ }
    throw error;
  }
}

/** Staged values for diagnostics and caller-side readback. Never live rows. */
export function handleAnchorImportRequest(db, request, writer) {
  if (request.op === 'anchorImportStatus') return { handled: true, value: statusOf(db) };
  if (request.op === 'anchorImportStaged') {
    const rows = db.prepare(`SELECT session_id, snapshot_json, saved_at FROM anchor_import_staging
      ORDER BY session_id`).all();
    return {
      handled: true,
      value: rows.map((row) => ({ sessionId: row.session_id, snapshotJson: row.snapshot_json, savedAt: row.saved_at })),
    };
  }
  if (!['anchorImportStage', 'anchorImportFinalize', 'anchorImportActivateEmpty'].includes(request.op)) {
    return { handled: false };
  }
  if (!writer) throw failure('readonly', 'anchor import changes require the writer worker');

  if (request.op === 'anchorImportStage') {
    if (!Array.isArray(request.records) || request.records.length > MAX_ROWS) {
      throw invalid('anchor import records must be a bounded array');
    }
    const seen = new Set();
    const records = request.records.map((record) => {
      if (record === null || typeof record !== 'object') throw invalid('anchor import record must be an object');
      const sessionId = sessionIdOf(record.sessionId);
      if (seen.has(sessionId.toLowerCase())) throw invalid(`duplicate anchor import session: ${sessionId}`);
      seen.add(sessionId.toLowerCase());
      const snapshotJson = record.snapshotJson;
      const snapshot = envelopeOf(snapshotJson);
      return { sessionId, snapshotJson, savedAt: snapshot.savedAt };
    });
    return {
      handled: true,
      value: transaction(db, () => {
        if (stateOf(db) === 'active') throw invalid('anchor import is already active');
        db.exec('DELETE FROM anchor_import_staging');
        const insert = db.prepare(`INSERT INTO anchor_import_staging
          (session_id, snapshot_json, record_version, saved_at, updated_at) VALUES (?, ?, 1, ?, ?)`);
        for (const record of records) insert.run(record.sessionId, record.snapshotJson, record.savedAt, record.savedAt);
        // Read back inside the same write transaction before publishing the
        // staging marker. Any mismatch rolls the whole stage back.
        const rows = db.prepare(`SELECT session_id, snapshot_json, saved_at FROM anchor_import_staging
          ORDER BY session_id`).all();
        const expected = [...records].sort((a, b) => (a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0));
        if (rows.length !== expected.length || rows.some((row, i) => (
          row.session_id !== expected[i].sessionId
          || row.snapshot_json !== expected[i].snapshotJson
          || row.saved_at !== expected[i].savedAt
        ))) throw failure('unavailable', 'anchor import staging readback mismatch');
        setMeta(db, STATE_KEY, 'staging');
        deleteMeta(db, RECEIPT_KEY);
        return { stagedCount: records.length };
      }),
    };
  }

  if (request.op === 'anchorImportActivateEmpty') {
    return {
      handled: true,
      value: transaction(db, () => {
        const state = stateOf(db);
        if (state === 'active') return null;
        const staged = Number(db.prepare('SELECT COUNT(*) AS count FROM anchor_import_staging').get().count);
        if (state === 'staging' || staged !== 0) {
          throw invalid('cannot activate an empty import over existing staging');
        }
        setMeta(db, STATE_KEY, 'active');
        setMeta(db, RECEIPT_KEY, JSON.stringify({ mode: 'no-legacy-records' }));
        return null;
      }),
    };
  }

  const receiptJson = receiptOf(request.receiptJson);
  return {
    handled: true,
    value: transaction(db, () => {
      const state = stateOf(db);
      if (state === 'active') return null;
      if (state !== 'staging') throw invalid('anchor import finalize requires committed staging');
      const rows = db.prepare(`SELECT session_id, snapshot_json, record_version, saved_at, updated_at
        FROM anchor_import_staging ORDER BY session_id`).all();
      if (rows.length === 0) throw invalid('anchor import staging is empty');
      // Publish the verified staged rows and the active marker atomically.
      db.exec('DELETE FROM anchor_state');
      db.prepare(`INSERT INTO anchor_state
        (session_id, snapshot_json, record_version, saved_at, updated_at)
        SELECT session_id, snapshot_json, record_version, saved_at, updated_at FROM anchor_import_staging`).run();
      const live = db.prepare(`SELECT session_id, snapshot_json, record_version, saved_at, updated_at
        FROM anchor_state ORDER BY session_id`).all();
      if (live.length !== rows.length || live.some((row, i) => (
        row.session_id !== rows[i].session_id || row.snapshot_json !== rows[i].snapshot_json
        || row.record_version !== rows[i].record_version || row.saved_at !== rows[i].saved_at
      ))) throw failure('unavailable', 'anchor import finalize readback mismatch');
      db.exec('DELETE FROM anchor_import_staging');
      setMeta(db, STATE_KEY, 'active');
      setMeta(db, RECEIPT_KEY, receiptJson);
      return null;
    }),
  };
}
