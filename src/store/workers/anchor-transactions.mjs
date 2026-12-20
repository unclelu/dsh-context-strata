// Anchor snapshots are validated on the main thread by parseSnapshot before
// they reach this module. The Worker only verifies the durable envelope.
function failure(code, message, retryable = false) {
  const error = new Error(message);
  error.storeCode = code;
  error.retryable = retryable;
  return error;
}

function invalid(message) {
  return failure('invalid-request', message);
}

function sessionIdOf(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512 || value.includes('\0')) {
    throw invalid('anchor sessionId must be a non-empty string');
  }
  return value;
}

function envelopeOf(json) {
  if (typeof json !== 'string' || json.length > 1024 * 1024) throw invalid('anchor snapshotJson must be a bounded string');
  let snapshot;
  try { snapshot = JSON.parse(json); } catch { throw invalid('anchor snapshotJson is not JSON'); }
  if (snapshot === null || typeof snapshot !== 'object' || Array.isArray(snapshot)
      || snapshot.v !== 1 || typeof snapshot.savedAt !== 'number' || !Number.isFinite(snapshot.savedAt)) {
    throw invalid('anchor snapshot envelope is invalid');
  }
  return snapshot;
}

/** Durable anchor commands. Returns { handled: false } for other repositories. */
export function handleAnchorRequest(db, request, writer) {
  if (request.op === 'anchorRead') {
    const row = db.prepare('SELECT snapshot_json FROM anchor_state WHERE session_id = ?')
      .get(sessionIdOf(request.sessionId));
    return { handled: true, value: row ? row.snapshot_json : null };
  }
  if (request.op !== 'anchorWrite') return { handled: false };
  if (!writer) throw failure('readonly', 'anchor writes require the writer worker');
  const sessionId = sessionIdOf(request.sessionId);
  const snapshot = envelopeOf(request.snapshotJson);
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(`INSERT INTO anchor_state
      (session_id, snapshot_json, record_version, saved_at, updated_at)
      VALUES (?, ?, 1, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        snapshot_json = excluded.snapshot_json,
        record_version = anchor_state.record_version + 1,
        saved_at = excluded.saved_at,
        updated_at = excluded.updated_at`)
      .run(sessionId, request.snapshotJson, snapshot.savedAt, snapshot.savedAt);
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* original error wins */ }
    throw error;
  }
  return { handled: true, value: null };
}
