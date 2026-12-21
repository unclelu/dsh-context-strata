import {
  contributionOfFacts,
  addTotals,
} from '../../core/stats-model.mjs';

const MAX = Number.MAX_SAFE_INTEGER;
const STATUSES = new Set(['pending', 'indexing', 'ready', 'failed', 'retry_wait', 'source_unavailable']);
const OUTCOMES = new Set(['ready', 'pending', 'retry_wait', 'failed', 'source_unavailable']);

function failure(code, message, retryable = false) {
  const error = new Error(message);
  error.storeCode = code;
  error.code = code;
  error.retryable = retryable;
  return error;
}

function invalid(message) {
  return failure('invalid-request', message);
}

function safe(value, label, { allowNull = false, min = 0 } = {}) {
  if (allowNull && value === null) return null;
  if (!Number.isSafeInteger(value) || value < min) {
    throw invalid(`${label} must be ${allowNull ? 'null or ' : ''}a safe integer >= ${min}`);
  }
  return value;
}

function text(value, label) {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\0')) throw invalid(`${label} must be a non-empty string`);
  return value;
}

function nullableText(value, label) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.includes('\0')) throw invalid(`${label} must be a string or null`);
  return value;
}

class ReadModelMismatch extends Error {}

function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* original error wins */ }
    throw error;
  }
}

function sourceFromRow(row) {
  if (!row) return null;
  return {
    sessionId: row.session_id,
    logIdentity: row.log_identity,
    targetSeq: row.target_seq,
    coveredSeq: row.covered_seq,
    readOffset: row.read_offset,
    indexerVersion: row.indexer_version,
    lastIndexedAt: row.last_indexed_at,
    status: row.status,
    attemptCount: row.attempt_count,
    nextAttemptAt: row.next_attempt_at,
    lastErrorCode: row.last_error_code,
    lastErrorText: row.last_error_text,
    leaseOwner: row.lease_owner,
    leaseEpoch: row.lease_epoch,
    leaseUntil: row.lease_until,
    updatedAt: row.updated_at,
  };
}

function factFromRow(row) {
  return {
    compactionId: row.compaction_id,
    kind: row.kind,
    startSeq: row.start_seq,
    endSeq: row.end_seq,
    completedAt: row.completed_at,
    grossTokens: row.gross_tokens,
    summaryTokens: row.summary_tokens,
    netTokens: row.net_tokens,
    meterVersion: row.meter_version,
    recordedAt: row.recorded_at,
  };
}

function openFromRow(row) {
  return {
    compactionId: row.compaction_id,
    kind: row.kind,
    phase: row.phase,
    startSeq: row.start_seq,
    startedAt: row.started_at,
    grossTokens: row.gross_tokens,
    summaryTokens: row.summary_tokens,
    meterVersion: row.meter_version,
    updatedAt: row.updated_at,
  };
}

function statsFromRow(row) {
  if (!row) return null;
  let versions;
  try { versions = JSON.parse(row.meter_versions); } catch { throw new ReadModelMismatch('meter_versions is not JSON'); }
  if (!Array.isArray(versions)) throw new ReadModelMismatch('meter_versions is not an array');
  return {
    compressCount: row.compress_count,
    computableCount: row.computable_count,
    incompleteCount: row.incomplete_count,
    grossSum: row.gross_sum,
    summarySum: row.summary_sum,
    netSum: row.net_sum,
    lastCompletedAt: row.last_completed_at,
    meterVersions: versions,
  };
}

function statsTargetFromRow(row) {
  if (!row) return null;
  return {
    compressCount: row.compress_count,
    computableCount: row.computable_count,
    incompleteCount: row.incomplete_count,
    grossSum: row.gross_sum,
    summarySum: row.summary_sum,
    netSum: row.net_sum,
    lastCompletedAt: row.last_completed_at,
  };
}

function emptyStats() {
  return {
    compressCount: 0, computableCount: 0, incompleteCount: 0,
    grossSum: null, summarySum: null, netSum: null, lastCompletedAt: null, meterVersions: [],
  };
}

function rollupFromRow(row) {
  return {
    coveredCount: row.covered_count,
    pendingCount: row.pending_count,
    failedCount: row.failed_count,
    unavailableCount: row.unavailable_count,
    compressCount: row.compress_count,
    computableCount: row.computable_count,
    incompleteCount: row.incomplete_count,
    grossSum: row.gross_sum,
    summarySum: row.summary_sum,
    netSum: row.net_sum,
    lastCompletedAt: row.last_completed_at,
    initialized: row.initialized === 1,
    readModelStale: row.read_model_stale === 1,
    lastUpdated: row.last_updated,
  };
}

function readSource(db, sessionId) {
  return db.prepare('SELECT * FROM source_session WHERE session_id = ?').get(sessionId);
}

function readRollup(db) {
  return db.prepare('SELECT * FROM store_rollup WHERE id = 1').get();
}

function readFacts(db, sessionId) {
  return db.prepare('SELECT * FROM compaction_fact WHERE session_id = ? ORDER BY completed_at, compaction_id').all(sessionId).map(factFromRow);
}

function readOpen(db, sessionId) {
  return db.prepare('SELECT * FROM open_compaction WHERE session_id = ? ORDER BY compaction_id, kind').all(sessionId).map(openFromRow);
}

function statusCounts(db) {
  const counts = { covered: 0, pending: 0, failed: 0, unavailable: 0 };
  for (const row of db.prepare('SELECT status, COUNT(*) AS n FROM source_session GROUP BY status').all()) {
    if (row.status === 'ready' || row.status === 'indexing') counts.covered += row.n;
    else if (row.status === 'failed') counts.failed += row.n;
    else if (row.status === 'source_unavailable') counts.unavailable += row.n;
    else if (row.status === 'pending' || row.status === 'retry_wait') counts.pending += row.n;
  }
  return counts;
}

function statusDelta(before, after) {
  if (before === after) return { covered: 0, pending: 0, failed: 0, unavailable: 0 };
  const kind = (status) => (status === 'ready' || status === 'indexing') ? 'covered' : status === 'failed' ? 'failed'
    : status === 'source_unavailable' ? 'unavailable' : 'pending';
  const delta = { covered: 0, pending: 0, failed: 0, unavailable: 0 };
  if (before !== null) delta[kind(before)] -= 1;
  delta[kind(after)] += 1;
  return delta;
}

function requireWritable(db) {
  if (readRollup(db).read_model_stale === 1) throw failure('stale-read-model', 'derived read models are stale; repair is required');
}

function totalsPart(stats) {
  return {
    compressCount: stats.compressCount,
    computableCount: stats.computableCount,
    incompleteCount: stats.incompleteCount,
    grossSum: stats.grossSum,
    summarySum: stats.summarySum,
    netSum: stats.netSum,
    lastCompletedAt: stats.lastCompletedAt,
  };
}

function sameTotals(a, b) {
  if (!a || !b) return a === b;
  return a.compressCount === b.compressCount
    && a.computableCount === b.computableCount
    && a.incompleteCount === b.incompleteCount
    && a.grossSum === b.grossSum
    && a.summarySum === b.summarySum
    && a.netSum === b.netSum
    && a.lastCompletedAt === b.lastCompletedAt;
}

function sameVersions(a, b) {
  return a.length === b.length && a.every((value, i) => value === b[i]);
}

function validateTitleSnapshot(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object') throw invalid('titleSnapshot must be an object');
  const { name, sessionKind, parentSessionId } = value;
  if (typeof name !== 'string' || name.length === 0 || name.length > 2048 || name.includes('\0')) {
    throw invalid('titleSnapshot.name must be a non-empty string of at most 2048 characters without NUL');
  }
  if (sessionKind !== 'session' && sessionKind !== 'subagent') {
    throw invalid('titleSnapshot.sessionKind must be session or subagent');
  }
  if (sessionKind === 'session') {
    if (parentSessionId !== null && parentSessionId !== undefined) {
      throw invalid('titleSnapshot.parentSessionId must be null for a session');
    }
    return { name, sessionKind, parentSessionId: null };
  }
  if (typeof parentSessionId !== 'string' || parentSessionId.length === 0 || parentSessionId.length > 512 || parentSessionId.includes('\0')) {
    throw invalid('titleSnapshot.parentSessionId must be a non-empty string of at most 512 characters without NUL for a subagent');
  }
  return { name, sessionKind, parentSessionId };
}

function writeStats(db, sessionId, stats, titleSnapshot = null) {
  // A null snapshot on conflict keeps the stored display columns (COALESCE);
  // a provided snapshot overwrites them (later write wins).
  db.prepare(`INSERT INTO session_stats
    (session_id, compress_count, computable_count, incomplete_count, gross_sum, summary_sum, net_sum, last_completed_at, meter_versions,
     display_name, display_kind, display_parent_session_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(session_id) DO UPDATE SET
      compress_count=excluded.compress_count, computable_count=excluded.computable_count,
      incomplete_count=excluded.incomplete_count, gross_sum=excluded.gross_sum,
      summary_sum=excluded.summary_sum, net_sum=excluded.net_sum,
      last_completed_at=excluded.last_completed_at, meter_versions=excluded.meter_versions,
      display_name=COALESCE(excluded.display_name, session_stats.display_name),
      display_kind=COALESCE(excluded.display_kind, session_stats.display_kind),
      display_parent_session_id=COALESCE(excluded.display_parent_session_id, session_stats.display_parent_session_id)`)
    .run(sessionId, stats.compressCount, stats.computableCount, stats.incompleteCount,
      stats.grossSum, stats.summarySum, stats.netSum, stats.lastCompletedAt, JSON.stringify(stats.meterVersions),
      titleSnapshot?.name ?? null, titleSnapshot?.sessionKind ?? null, titleSnapshot?.parentSessionId ?? null);
}

function deleteStats(db, sessionId) {
  db.prepare('DELETE FROM session_stats WHERE session_id = ?').run(sessionId);
}

function rollupTarget(db) {
  const rollup = readRollup(db);
  const counts = statusCounts(db);
  let totals = emptyStats();
  for (const row of db.prepare('SELECT * FROM session_stats ORDER BY session_id').all()) {
    const stats = statsFromRow(row);
    totals = addTotals(totalsPart(totals), totalsPart(stats));
  }
  return {
    coveredCount: counts.covered,
    pendingCount: counts.pending,
    failedCount: counts.failed,
    unavailableCount: counts.unavailable,
    ...totals,
    initialized: rollup.initialized,
    readModelStale: false,
  };
}

function writeRollup(db, target, now, { initialize = true } = {}) {
  const old = readRollup(db);
  db.prepare(`UPDATE store_rollup SET
    covered_count=?, pending_count=?, failed_count=?, unavailable_count=?,
    compress_count=?, computable_count=?, incomplete_count=?,
    gross_sum=?, summary_sum=?, net_sum=?, last_completed_at=?,
    initialized=?, read_model_stale=0, last_updated=? WHERE id=1`)
    .run(target.coveredCount, target.pendingCount, target.failedCount, target.unavailableCount,
      target.compressCount, target.computableCount, target.incompleteCount,
      target.grossSum, target.summarySum, target.netSum, target.lastCompletedAt,
      initialize ? 1 : old.initialized, now);
}

function sameRollup(a, b) {
  return a.coveredCount === b.coveredCount && a.pendingCount === b.pendingCount
    && a.failedCount === b.failedCount && a.unavailableCount === b.unavailableCount
    && sameTotals(a, b);
}

function applyExpectedRollup(db, oldRollup, oldSession, expectedSession, oldStatus, newStatus, now, sessionId) {
  const oldTotals = oldSession ? totalsPart(oldSession) : emptyStats();
  const nextTotals = expectedSession ? totalsPart(expectedSession) : emptyStats();
  const checked = (value, label) => {
    if (!Number.isSafeInteger(value)) throw new RangeError(`${label} is outside the safe integer range`);
    return value;
  };
  const counts = statusDelta(oldStatus, newStatus);
  const oldComputable = oldTotals.computableCount;
  const nextComputable = nextTotals.computableCount;
  const expectedComputable = checked(oldRollup.computable_count - oldComputable + nextComputable, 'computableCount');
  const oldGross = oldComputable === 0 ? 0 : oldTotals.grossSum;
  const oldSummary = oldComputable === 0 ? 0 : oldTotals.summarySum;
  const oldNet = oldComputable === 0 ? 0 : oldTotals.netSum;
  const nextGross = nextComputable === 0 ? 0 : nextTotals.grossSum;
  const nextSummary = nextComputable === 0 ? 0 : nextTotals.summarySum;
  const nextNet = nextComputable === 0 ? 0 : nextTotals.netSum;
  const expected = {
    coveredCount: oldRollup.covered_count + counts.covered,
    pendingCount: oldRollup.pending_count + counts.pending,
    failedCount: oldRollup.failed_count + counts.failed,
    unavailableCount: oldRollup.unavailable_count + counts.unavailable,
    compressCount: checked(oldRollup.compress_count - oldTotals.compressCount + nextTotals.compressCount, 'compressCount'),
    computableCount: expectedComputable,
    incompleteCount: checked(oldRollup.incomplete_count - oldTotals.incompleteCount + nextTotals.incompleteCount, 'incompleteCount'),
    grossSum: expectedComputable === 0 ? null : checked(oldRollup.gross_sum - oldGross + nextGross, 'grossSum'),
    summarySum: expectedComputable === 0 ? null : checked(oldRollup.summary_sum - oldSummary + nextSummary, 'summarySum'),
    netSum: expectedComputable === 0 ? null : checked(oldRollup.net_sum - oldNet + nextNet, 'netSum'),
    lastCompletedAt: null,
  };
  // MAX is not additive. Recompute it from the other session rows plus the
  // expected replacement row, never from the possibly stale old rollup value.
  const otherLatest = db.prepare('SELECT MAX(last_completed_at) AS latest FROM session_stats WHERE session_id <> ?')
    .get(sessionId).latest;
  void oldSession;
  expected.lastCompletedAt = maxLatest(otherLatest, expectedSession?.lastCompletedAt ?? null);
  const target = rollupTarget(db);
  if (!sameRollup(expected, target)) {
    throw new ReadModelMismatch('rollup differs from expected old row plus contribution delta');
  }
  return expected;
}

function maxLatest(a, b) {
  if (a === null || a === undefined) return b === null || b === undefined ? null : b;
  if (b === null || b === undefined) return a;
  return Math.max(a, b);
}

function markStale(db, now) {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('UPDATE store_rollup SET read_model_stale = 1, last_updated = ? WHERE id = 1').run(now);
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* preserve */ }
    throw error;
  }
}

function validateFact(value, sessionId) {
  if (!value || typeof value !== 'object') throw invalid('fact must be an object');
  const fact = {
    compactionId: text(value.compactionId, 'fact.compactionId'),
    kind: value.kind,
    startSeq: safe(value.startSeq, 'fact.startSeq'),
    endSeq: safe(value.endSeq, 'fact.endSeq'),
    completedAt: safe(value.completedAt, 'fact.completedAt'),
    grossTokens: safe(value.grossTokens, 'fact.grossTokens', { allowNull: true }),
    summaryTokens: safe(value.summaryTokens, 'fact.summaryTokens', { allowNull: true }),
    meterVersion: safe(value.meterVersion, 'fact.meterVersion', { min: 1 }),
    recordedAt: safe(value.recordedAt, 'fact.recordedAt'),
  };
  if (fact.kind !== 'compress') throw invalid('only compress facts are stored');
  if (fact.endSeq < fact.startSeq) throw invalid('fact.endSeq must be >= fact.startSeq');
  if (value.netTokens !== null && value.netTokens !== undefined) {
    const expected = fact.grossTokens === null || fact.summaryTokens === null ? null : fact.grossTokens - fact.summaryTokens;
    if (!Number.isSafeInteger(value.netTokens) || value.netTokens !== expected) throw invalid('fact.netTokens must equal the derived unclamped difference');
  }
  void sessionId;
  return fact;
}

function validateOpen(value) {
  if (!value || typeof value !== 'object') throw invalid('open compaction must be an object');
  if (value.kind !== 'compress') throw invalid('only compress attempts are open');
  if (!['started', 'summary', 'checkpoint'].includes(value.phase)) throw invalid('invalid open compaction phase');
  return {
    compactionId: text(value.compactionId, 'open.compactionId'),
    kind: 'compress',
    phase: value.phase,
    startSeq: safe(value.startSeq, 'open.startSeq'),
    startedAt: safe(value.startedAt, 'open.startedAt'),
    grossTokens: safe(value.grossTokens, 'open.grossTokens', { allowNull: true }),
    summaryTokens: safe(value.summaryTokens, 'open.summaryTokens', { allowNull: true }),
    meterVersion: safe(value.meterVersion, 'open.meterVersion', { allowNull: true, min: 1 }),
    updatedAt: safe(value.updatedAt, 'open.updatedAt'),
  };
}

function normalizeOutcome(outcome, coveredSeq, targetSeq) {
  if (!outcome || typeof outcome !== 'object' || !OUTCOMES.has(outcome.status)) throw invalid('unknown source outcome');
  const nextAttemptAt = outcome.nextAttemptAt === undefined ? null : safe(outcome.nextAttemptAt, 'outcome.nextAttemptAt', { allowNull: true });
  if (outcome.status === 'ready' && (targetSeq === null || coveredSeq !== targetSeq)) {
    throw invalid('ready requires coveredSeq to equal a known targetSeq');
  }
  if (outcome.status === 'retry_wait' && nextAttemptAt === null) throw invalid('retry_wait requires nextAttemptAt');
  if (!['ready', 'pending', 'retry_wait'].includes(outcome.status) && !nullableText(outcome.errorCode, 'outcome.errorCode')) {
    throw invalid(`${outcome.status} requires errorCode`);
  }
  return {
    status: outcome.status,
    nextAttemptAt: outcome.status === 'retry_wait' ? nextAttemptAt : null,
    errorCode: ['ready', 'pending'].includes(outcome.status) ? null : nullableText(outcome.errorCode, 'outcome.errorCode'),
    errorText: ['ready', 'pending'].includes(outcome.status) ? null : nullableText(outcome.errorText, 'outcome.errorText'),
  };
}

function validateLeaseShape(lease) {
  if (!lease || typeof lease !== 'object') throw invalid('lease is required');
  return {
    sessionId: text(lease.sessionId, 'lease.sessionId'),
    owner: text(lease.owner, 'lease.owner'),
    epoch: safe(lease.epoch, 'lease.epoch', { min: 1 }),
  };
}

function requireLease(row, lease, now) {
  if (!row || row.status !== 'indexing' || row.lease_owner !== lease.owner
    || row.lease_epoch !== lease.epoch || row.lease_until === null || row.lease_until <= now) {
    throw failure('lease-lost', 'lease owner, epoch, or validity no longer matches');
  }
}

function sameBaseline(row, baseline) {
  return baseline && row.log_identity === baseline.logIdentity
    && row.target_seq === baseline.targetSeq && row.covered_seq === baseline.coveredSeq
    && row.read_offset === baseline.readOffset && row.indexer_version === baseline.indexerVersion;
}

function updateSourceOutcome(db, row, outcome, lease, now, { incrementAttempt = true } = {}) {
  const ready = outcome.status === 'ready';
  const stillIndexing = outcome.status === 'indexing';
  db.prepare(`UPDATE source_session SET
    status=?, lease_owner=?, lease_until=?, next_attempt_at=?, last_error_code=?, last_error_text=?,
    attempt_count=?, last_indexed_at=?, updated_at=? WHERE session_id=?`)
    .run(outcome.status,
      stillIndexing ? lease.owner : null,
      stillIndexing ? row.lease_until : null,
      outcome.nextAttemptAt, outcome.errorCode, outcome.errorText,
      row.attempt_count + (incrementAttempt ? 1 : 0),
      ready ? now : row.last_indexed_at,
      now, row.session_id);
}

function handleClaim(db, request) {
  const sessionId = text(request.sessionId, 'sessionId');
  const owner = text(request.owner, 'owner');
  const now = safe(request.now, 'now');
  const leaseMs = safe(request.leaseMs, 'leaseMs', { min: 1 });
  const until = safe(now + leaseMs, 'leaseUntil', { min: 1 });
  return transaction(db, () => {
    requireWritable(db);
    const row = readSource(db, sessionId);
    if (!row) return null;
    const due = row.status === 'pending'
      || (row.status === 'retry_wait' && (row.next_attempt_at === null || row.next_attempt_at <= now))
      || (row.status === 'indexing' && row.lease_until !== null && row.lease_until <= now);
    if (!due) return null;
    const epoch = row.lease_epoch + 1;
    db.prepare(`UPDATE source_session SET status='indexing', lease_owner=?, lease_epoch=?, lease_until=?, updated_at=? WHERE session_id=?`)
      .run(owner, epoch, until, now, sessionId);
    if (row.status !== 'indexing') {
      db.prepare('UPDATE store_rollup SET covered_count=covered_count+1, pending_count=pending_count-1, last_updated=? WHERE id=1').run(now);
    }
    return {
      sessionId, owner, epoch, claimedAt: now, leaseUntil: until,
      baseline: {
        logIdentity: row.log_identity,
        targetSeq: row.target_seq,
        coveredSeq: row.covered_seq,
        readOffset: row.read_offset,
        indexerVersion: row.indexer_version,
      },
      open: readOpen(db, sessionId),
    };
  });
}

function handleRenew(db, request) {
  const lease = validateLeaseShape(request);
  const now = safe(request.now, 'now');
  const until = safe(request.until, 'until');
  return transaction(db, () => {
    requireWritable(db);
    const row = readSource(db, lease.sessionId);
    try { requireLease(row, lease, now); } catch (error) { if (error.storeCode === 'lease-lost') return false; throw error; }
    if (until <= now || until <= row.lease_until) return false;
    db.prepare('UPDATE source_session SET lease_until=?, updated_at=? WHERE session_id=?').run(until, now, lease.sessionId);
    return true;
  });
}

function handleRegister(db, request) {
  const sessionId = text(request.sessionId, 'sessionId');
  const logIdentity = text(request.logIdentity, 'logIdentity');
  const targetSeq = safe(request.targetSeq, 'targetSeq', { allowNull: true, min: -1 });
  const now = safe(request.now, 'now');
  return transaction(db, () => {
    requireWritable(db);
    const old = readSource(db, sessionId);
    if (!old) {
      db.prepare(`INSERT INTO source_session
        (session_id, log_identity, target_seq, covered_seq, read_offset, indexer_version, status, attempt_count, lease_epoch, updated_at)
        VALUES (?, ?, ?, -1, 0, 0, 'pending', 0, 0, ?)`)
        .run(sessionId, logIdentity, targetSeq, now);
      const counts = statusDelta(null, 'pending');
      const rollup = readRollup(db);
      db.prepare('UPDATE store_rollup SET pending_count=pending_count+?, last_updated=? WHERE id=1').run(counts.pending, now);
      void rollup;
    } else if (old.log_identity !== logIdentity) {
      // 身份已变，旧游标与旧索引口径不再属于这份日志；保留旧事实直到原子 replace 提交。
      db.prepare(`UPDATE source_session SET log_identity=?, target_seq=?, status='pending',
        covered_seq=-1, read_offset=0, indexer_version=0,
        lease_owner=NULL, lease_until=NULL, next_attempt_at=NULL, last_error_code=NULL, last_error_text=NULL, updated_at=?
        WHERE session_id=?`).run(logIdentity, targetSeq, now, sessionId);
      if (old.status === 'ready' || old.status === 'indexing') db.prepare('UPDATE store_rollup SET covered_count=covered_count-1, pending_count=pending_count+1, last_updated=? WHERE id=1').run(now);
      else if (old.status === 'failed') db.prepare('UPDATE store_rollup SET failed_count=failed_count-1, pending_count=pending_count+1, last_updated=? WHERE id=1').run(now);
      else if (old.status === 'source_unavailable') db.prepare('UPDATE store_rollup SET unavailable_count=unavailable_count-1, pending_count=pending_count+1, last_updated=? WHERE id=1').run(now);
    } else {
      let status = old.status;
      // A ready cursor is only trustworthy when the same identity still ends
      // at the covered event. A shorter or unknown end means the old tail may
      // no longer exist; force a fresh claim so the coordinator rebuilds it.
      if (status === 'ready' && targetSeq !== old.covered_seq) status = 'pending';
      db.prepare('UPDATE source_session SET target_seq=?, status=?, updated_at=? WHERE session_id=?').run(targetSeq, status, now, sessionId);
      if (status !== old.status) {
        db.prepare('UPDATE store_rollup SET covered_count=covered_count-1, pending_count=pending_count+1, last_updated=? WHERE id=1').run(now);
      }
    }
    return sourceFromRow(readSource(db, sessionId));
  });
}

function handleRequestRecheck(db, request) {
  const sessionId = text(request.sessionId, 'sessionId');
  const now = safe(request.now, 'now');
  const targetSeq = request.targetSeq === undefined ? undefined : safe(request.targetSeq, 'targetSeq', { allowNull: true, min: -1 });
  const logIdentity = request.logIdentity === undefined ? undefined : text(request.logIdentity, 'logIdentity');
  return transaction(db, () => {
    const old = readSource(db, sessionId);
    if (!old) throw invalid('source is not registered');
    if (readRollup(db).read_model_stale === 1) return sourceFromRow(old);
    const identity = logIdentity ?? old.log_identity;
    const target = targetSeq === undefined ? old.target_seq : targetSeq;
    if (identity !== old.log_identity) {
      // 身份变化必须从头重建；旧事实保留到 replace 提交时整体替换。
      db.prepare(`UPDATE source_session SET log_identity=?, target_seq=?, status='pending',
        covered_seq=-1, read_offset=0, indexer_version=0,
        lease_owner=NULL, lease_until=NULL, next_attempt_at=NULL, last_error_code=NULL, last_error_text=NULL, updated_at=?
        WHERE session_id=?`).run(identity, target, now, sessionId);
    } else {
      db.prepare(`UPDATE source_session SET log_identity=?, target_seq=?, status='pending',
        lease_owner=NULL, lease_until=NULL, next_attempt_at=NULL, last_error_code=NULL, last_error_text=NULL, updated_at=?
        WHERE session_id=?`).run(identity, target, now, sessionId);
    }
    if (old.status === 'ready' || old.status === 'indexing') {
      db.prepare('UPDATE store_rollup SET covered_count=covered_count-1, pending_count=pending_count+1, last_updated=? WHERE id=1').run(now);
    } else if (old.status === 'failed') {
      db.prepare('UPDATE store_rollup SET failed_count=failed_count-1, pending_count=pending_count+1, last_updated=? WHERE id=1').run(now);
    } else if (old.status === 'source_unavailable') {
      db.prepare('UPDATE store_rollup SET unavailable_count=unavailable_count-1, pending_count=pending_count+1, last_updated=? WHERE id=1').run(now);
    }
    return sourceFromRow(readSource(db, sessionId));
  });
}

function existingFactMatches(row, fact) {
  return row.compaction_id === fact.compactionId && row.kind === fact.kind
    && row.start_seq === fact.startSeq && row.end_seq === fact.endSeq
    && row.completed_at === fact.completedAt && row.gross_tokens === fact.grossTokens
    && row.summary_tokens === fact.summaryTokens && row.meter_version === fact.meterVersion
    && row.recorded_at === fact.recordedAt;
}

function insertFact(db, sessionId, fact) {
  db.prepare(`INSERT INTO compaction_fact
    (session_id, compaction_id, kind, start_seq, end_seq, completed_at, gross_tokens, summary_tokens, meter_version, recorded_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(sessionId, fact.compactionId, fact.kind, fact.startSeq, fact.endSeq, fact.completedAt,
      fact.grossTokens, fact.summaryTokens, fact.meterVersion, fact.recordedAt);
}

function versionUnion(versions, facts) {
  return [...new Set([...versions, ...facts.map((fact) => fact.meterVersion)])].sort((a, b) => a - b);
}

function handleCommit(db, request) {
  const lease = validateLeaseShape(request.lease);
  const now = safe(request.now, 'now');
  const baseline = request.baseline;
  if (!baseline || typeof baseline !== 'object') throw invalid('baseline is required');
  const mode = request.mode;
  if (mode !== 'append' && mode !== 'replace') throw invalid('mode must be append or replace');
  const logIdentity = text(request.logIdentity, 'logIdentity');
  const targetSeq = safe(request.targetSeq, 'targetSeq', { allowNull: true, min: -1 });
  const coveredSeq = safe(request.coveredSeq, 'coveredSeq', { min: -1 });
  const readOffset = safe(request.readOffset, 'readOffset');
  const indexerVersion = safe(request.indexerVersion, 'indexerVersion');
  if (!Array.isArray(request.facts) || !Array.isArray(request.open)) throw invalid('facts and open must be arrays');
  const facts = request.facts.map((fact) => validateFact(fact, lease.sessionId));
  if (new Set(facts.map((fact) => fact.compactionId)).size !== facts.length) throw invalid('a batch cannot contain duplicate fact ids');
  const open = request.open.map(validateOpen);
  if (new Set(open.map((entry) => entry.compactionId)).size !== open.length) throw invalid('a batch cannot contain duplicate open ids');
  if (targetSeq !== null && coveredSeq > targetSeq) throw invalid('coveredSeq cannot exceed targetSeq');
  const outcome = normalizeOutcome(request.outcome, coveredSeq, targetSeq);
  const titleSnapshot = validateTitleSnapshot(request.titleSnapshot);
  if (mode === 'append') {
    if (logIdentity !== baseline.logIdentity
      || (baseline.indexerVersion !== 0 && indexerVersion !== baseline.indexerVersion)) {
      throw failure('base-changed', 'append cannot change identity or indexer version; use an atomic replace');
    }
    if (coveredSeq < baseline.coveredSeq) throw invalid('append cannot move coveredSeq backwards');
    if (targetSeq !== null && baseline.targetSeq !== null && targetSeq < baseline.targetSeq) throw invalid('append cannot shrink targetSeq');
  }

  let stale = false;
  try {
    const result = transaction(db, () => {
      requireWritable(db);
      const row = readSource(db, lease.sessionId);
      requireLease(row, lease, now);
      if (!sameBaseline(row, baseline)) throw invalid('batch baseline does not match the leased source row');
      const oldSession = statsFromRow(db.prepare('SELECT * FROM session_stats WHERE session_id = ?').get(lease.sessionId)) ?? emptyStats();
      const oldRollup = readRollup(db);

      const inserted = [];
      if (mode === 'replace') {
        db.prepare('DELETE FROM compaction_fact WHERE session_id = ?').run(lease.sessionId);
        for (const fact of facts) {
          insertFact(db, lease.sessionId, fact);
          inserted.push(fact);
        }
      } else {
        for (const fact of facts) {
          const existing = db.prepare('SELECT * FROM compaction_fact WHERE session_id = ? AND compaction_id = ? AND kind = ?')
            .get(lease.sessionId, fact.compactionId, fact.kind);
          if (existing) {
            if (!existingFactMatches(existing, fact)) throw failure('base-changed', `fact ${fact.compactionId} conflicts with its stored unique-key value`);
          } else {
            insertFact(db, lease.sessionId, fact);
            inserted.push(fact);
          }
        }
      }

      db.prepare('DELETE FROM open_compaction WHERE session_id = ?').run(lease.sessionId);
      for (const entry of open) {
        db.prepare(`INSERT INTO open_compaction
          (session_id, compaction_id, kind, phase, start_seq, started_at, gross_tokens, summary_tokens, meter_version, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(lease.sessionId, entry.compactionId, entry.kind, entry.phase, entry.startSeq, entry.startedAt,
            entry.grossTokens, entry.summaryTokens, entry.meterVersion, entry.updatedAt);
      }

      const actualSession = contributionOfFacts(readFacts(db, lease.sessionId));
      let expectedSession;
      if (mode === 'replace') {
        expectedSession = contributionOfFacts(facts);
      } else {
        const delta = contributionOfFacts(inserted);
        const added = addTotals(totalsPart(oldSession), totalsPart(delta));
        expectedSession = {
          ...added,
          meterVersions: versionUnion(oldSession.meterVersions, inserted),
        };
      }
      if (!sameTotals(expectedSession, actualSession) || !sameVersions(expectedSession.meterVersions, actualSession.meterVersions)) {
        throw new ReadModelMismatch('facts contribution differs from expected session totals');
      }

      db.prepare(`UPDATE source_session SET log_identity=?, target_seq=?, covered_seq=?, read_offset=?, indexer_version=?, updated_at=?
        WHERE session_id=?`).run(logIdentity, targetSeq, coveredSeq, readOffset, indexerVersion, now, lease.sessionId);
      const updatedRow = readSource(db, lease.sessionId);
      updateSourceOutcome(db, updatedRow, outcome, lease, now);
      writeStats(db, lease.sessionId, expectedSession, titleSnapshot);
      const expectedRollup = applyExpectedRollup(db, oldRollup, oldSession, expectedSession, 'indexing', outcome.status, now, lease.sessionId);
      writeRollup(db, expectedRollup, now);
      return {
        applied: true,
        sessionId: lease.sessionId,
        mode,
        factsInserted: inserted.length,
        factsTotal: readFacts(db, lease.sessionId).length,
        epoch: lease.epoch,
        status: outcome.status,
      };
    });
    return result;
  } catch (error) {
    if (error instanceof ReadModelMismatch) stale = true;
    else throw error;
  }
  if (stale) {
    markStale(db, now);
    throw failure('stale-read-model', 'derived read models failed reconciliation; the batch was rolled back and writes are blocked');
  }
}

function handleSettle(db, request) {
  const lease = validateLeaseShape(request.lease);
  const now = safe(request.now, 'now');
  const outcome = normalizeOutcome(request.outcome, -1, -1);
  if (outcome.status === 'ready') {
    // ready without a batch is only valid for an already exhausted, known source.
  }
  return transaction(db, () => {
    requireWritable(db);
    const row = readSource(db, lease.sessionId);
    requireLease(row, lease, now);
    if (outcome.status === 'ready' && (row.target_seq === null || row.covered_seq !== row.target_seq)) {
      throw invalid('settle ready requires the source endpoint to be covered');
    }
    const oldRollup = readRollup(db);
    const oldSession = statsFromRow(db.prepare('SELECT * FROM session_stats WHERE session_id = ?').get(lease.sessionId));
    updateSourceOutcome(db, row, outcome, lease, now);
    const expectedRollup = applyExpectedRollup(db, oldRollup, oldSession, oldSession, 'indexing', outcome.status, now, lease.sessionId);
    writeRollup(db, expectedRollup, now);
    return { applied: true, sessionId: lease.sessionId, status: outcome.status };
  });
}

function handleRepair(db, request) {
  const now = safe(request.now, 'now');
  return transaction(db, () => {
    // A source with no compressions still owns a zero-valued stats row. Keep
    // every known source (and any fact-only legacy row) across reconciliation.
    const sessions = db.prepare(`SELECT session_id FROM source_session
      UNION SELECT DISTINCT session_id FROM compaction_fact
      ORDER BY session_id`).all();
    // Title snapshots are display-only captured state, not derivable from
    // facts; carry them across the rebuild so repair never blanks titles.
    const snapshots = new Map(db.prepare(
      'SELECT session_id, display_name, display_kind, display_parent_session_id FROM session_stats').all()
      .filter((row) => row.display_name !== null)
      .map((row) => [row.session_id, {
        name: row.display_name, sessionKind: row.display_kind, parentSessionId: row.display_parent_session_id,
      }]));
    db.prepare('DELETE FROM session_stats').run();
    let facts = 0;
    for (const { session_id: sessionId } of sessions) {
      const rows = readFacts(db, sessionId);
      facts += rows.length;
      writeStats(db, sessionId, contributionOfFacts(rows), snapshots.get(sessionId) ?? null);
    }
    const old = readRollup(db);
    const counts = statusCounts(db);
    const target = rollupTarget(db);
    writeRollup(db, { ...target, ...counts }, now);
    void old;
    return { repaired: true, sessions: sessions.length, facts };
  });
}

function handleRecordTitleSnapshot(db, request) {
  const sessionId = text(request.sessionId, 'sessionId');
  const snapshot = validateTitleSnapshot({
    name: request.name, sessionKind: request.sessionKind, parentSessionId: request.parentSessionId,
  });
  return transaction(db, () => {
    requireWritable(db);
    const result = db.prepare(`UPDATE session_stats
      SET display_name=?, display_kind=?, display_parent_session_id=? WHERE session_id=?`)
      .run(snapshot.name, snapshot.sessionKind, snapshot.parentSessionId, sessionId);
    return { applied: result.changes > 0, sessionId };
  });
}

export function handleIndexRequest(db, request, writer) {
  const op = request.op;
  const reads = new Set(['source', 'facts', 'sessionStats', 'rollup']);
  const writes = new Set(['registerSource', 'requestRecheck', 'claim', 'renewLease', 'commitBatch', 'settleWithoutBatch', 'repairReadModel', 'recordTitleSnapshot']);
  if (!reads.has(op) && !writes.has(op)) return { handled: false };
  if (writes.has(op) && !writer) throw failure('readonly', 'index writes require the writer worker');
  try {
    switch (op) {
      case 'source': {
        const row = readSource(db, text(request.sessionId, 'sessionId'));
        return { handled: true, value: row ? sourceFromRow(row) : null };
      }
      case 'facts': return { handled: true, value: readFacts(db, text(request.sessionId, 'sessionId')) };
      case 'sessionStats': return { handled: true, value: statsFromRow(db.prepare('SELECT * FROM session_stats WHERE session_id = ?').get(text(request.sessionId, 'sessionId'))) };
      case 'rollup': return { handled: true, value: rollupFromRow(readRollup(db)) };
      case 'registerSource': return { handled: true, value: handleRegister(db, request) };
      case 'requestRecheck': return { handled: true, value: handleRequestRecheck(db, request) };
      case 'claim': return { handled: true, value: handleClaim(db, request) };
      case 'renewLease': return { handled: true, value: handleRenew(db, request) };
      case 'commitBatch': return { handled: true, value: handleCommit(db, request) };
      case 'settleWithoutBatch': return { handled: true, value: handleSettle(db, request) };
      case 'repairReadModel': return { handled: true, value: handleRepair(db, request) };
      case 'recordTitleSnapshot': return { handled: true, value: handleRecordTitleSnapshot(db, request) };
      default: return { handled: false };
    }
  } catch (error) {
    if (error instanceof RangeError) throw invalid(error.message);
    throw error;
  }
}
