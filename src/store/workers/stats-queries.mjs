/**
 * Read-only statistics queries. They run only on a read Worker connection
 * (query_only=ON) and never touch session logs, anchors or index leases.
 * Every public query reads the revision and its rows from one snapshot.
 */

export const STATS_MAX_LIMIT = 100;
export const STATS_SORTS = Object.freeze(['net', 'count', 'recent']);

function invalid(message) {
  const error = new Error(message);
  error.storeCode = 'invalid-request';
  error.retryable = false;
  return error;
}

function safeInt(value, label, { allowNull = false, min = 0 } = {}) {
  if (allowNull && value === null) return null;
  if (!Number.isSafeInteger(value) || value < min) {
    throw invalid(`${label} must be ${allowNull ? 'null or ' : ''}a safe integer >= ${min}`);
  }
  return value;
}

function limitOf(value) {
  const limit = safeInt(value, 'limit', { min: 1 });
  if (limit > STATS_MAX_LIMIT) throw invalid(`limit must be <= ${STATS_MAX_LIMIT}`);
  return limit;
}

function readSnapshot(db, fn) {
  db.exec('BEGIN');
  try {
    const value = fn();
    db.exec('COMMIT');
    return value;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* original error wins */ }
    throw error;
  }
}

function revisionOf(db) {
  const row = db.prepare("SELECT value FROM store_meta WHERE key = 'stats_revision'").get();
  const revision = row ? Number(row.value) : 0;
  if (!Number.isSafeInteger(revision) || revision < 0) {
    throw new Error('stored stats revision is outside the safe integer range');
  }
  return revision;
}

function checkedInteger(value, label) {
  if (!Number.isSafeInteger(value)) throw new Error(`${label} is outside the safe integer range`);
  return value;
}

function nullableChecked(value, label) {
  return value === null ? null : checkedInteger(value, label);
}

function parseMetaInteger(text) {
  if (typeof text !== 'string' || !/^-?\d+$/.test(text)) return null;
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : null;
}

/**
 * Storage maintenance state for the page snapshot: PRAGMA sizes plus the
 * last-maintenance meta triple. Best-effort by contract — any broken read
 * omits the field, and a corrupt or partial meta group degrades the whole
 * lastMaintenance to null; the page read itself never fails for this.
 */
function maintenanceSnapshot(db) {
  try {
    const scalar = (sql) => {
      const row = db.prepare(sql).get();
      return row ? Number(Object.values(row)[0]) : NaN;
    };
    const pageCount = scalar('PRAGMA page_count');
    const freelistPages = scalar('PRAGMA freelist_count');
    const pageSize = scalar('PRAGMA page_size');
    if (!Number.isSafeInteger(pageCount) || pageCount <= 0) return undefined;
    if (!Number.isSafeInteger(freelistPages) || freelistPages < 0) return undefined;
    if (!Number.isSafeInteger(pageSize) || pageSize <= 0) return undefined;
    const dbBytes = pageCount * pageSize;
    if (!Number.isSafeInteger(dbBytes)) return undefined;
    let lastMaintenance = null;
    const meta = (key) => db.prepare('SELECT value FROM store_meta WHERE key = ?').get(key)?.value;
    const atText = meta('maintenance.last_at');
    const freedText = meta('maintenance.last_freed_bytes');
    const durationText = meta('maintenance.last_duration_ms');
    if (atText !== undefined && freedText !== undefined && durationText !== undefined) {
      const at = typeof atText === 'string' ? Date.parse(atText) : NaN;
      const freedBytes = parseMetaInteger(freedText);
      const durationMs = parseMetaInteger(durationText);
      if (Number.isSafeInteger(at) && at >= 0 && freedBytes !== null && durationMs !== null && durationMs >= 0) {
        lastMaintenance = { at, freedBytes, durationMs };
      }
    }
    return { dbBytes, freelistPages, pageCount, lastMaintenance };
  } catch {
    return undefined;
  }
}

function rollupFromRow(row) {
  if (!row) throw new Error('store_rollup row is missing');
  return {
    coveredCount: checkedInteger(row.covered_count, 'coveredCount'),
    pendingCount: checkedInteger(row.pending_count, 'pendingCount'),
    failedCount: checkedInteger(row.failed_count, 'failedCount'),
    unavailableCount: checkedInteger(row.unavailable_count, 'unavailableCount'),
    compressCount: checkedInteger(row.compress_count, 'compressCount'),
    computableCount: checkedInteger(row.computable_count, 'computableCount'),
    incompleteCount: checkedInteger(row.incomplete_count, 'incompleteCount'),
    grossSum: nullableChecked(row.gross_sum, 'grossSum'),
    summarySum: nullableChecked(row.summary_sum, 'summarySum'),
    netSum: nullableChecked(row.net_sum, 'netSum'),
    lastCompletedAt: nullableChecked(row.last_completed_at, 'lastCompletedAt'),
    lastUpdated: checkedInteger(row.last_updated, 'lastUpdated'),
    readModelStale: row.read_model_stale === 1,
  };
}

function versionsFromText(text) {
  let parsed;
  try { parsed = JSON.parse(text); } catch { throw new Error('stored meter versions are not JSON'); }
  if (!Array.isArray(parsed) || parsed.some((value) => !Number.isSafeInteger(value) || value < 1)) {
    throw new Error('stored meter versions are invalid');
  }
  return parsed;
}

function snapshotText(value, label) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') throw new Error(`${label} is not text`);
  return value;
}

function sessionFromRow(row) {
  return {
    sessionId: row.session_id,
    compressCount: checkedInteger(row.compress_count, 'session compressCount'),
    computableCount: checkedInteger(row.computable_count, 'session computableCount'),
    incompleteCount: checkedInteger(row.incomplete_count, 'session incompleteCount'),
    grossSum: nullableChecked(row.gross_sum, 'session grossSum'),
    summarySum: nullableChecked(row.summary_sum, 'session summarySum'),
    netSum: nullableChecked(row.net_sum, 'session netSum'),
    lastCompletedAt: nullableChecked(row.last_completed_at, 'session lastCompletedAt'),
    meterVersions: versionsFromText(row.meter_versions),
    displayName: snapshotText(row.display_name, 'displayName'),
    displayKind: snapshotText(row.display_kind, 'displayKind'),
    displayParentSessionId: snapshotText(row.display_parent_session_id, 'displayParentSessionId'),
  };
}

function factFromRow(row) {
  return {
    sessionId: row.session_id,
    compactionId: row.compaction_id,
    kind: row.kind,
    startSeq: checkedInteger(row.start_seq, 'fact startSeq'),
    endSeq: checkedInteger(row.end_seq, 'fact endSeq'),
    completedAt: checkedInteger(row.completed_at, 'fact completedAt'),
    recordedAt: checkedInteger(row.recorded_at, 'fact recordedAt'),
    grossTokens: nullableChecked(row.gross_tokens, 'fact grossTokens'),
    summaryTokens: nullableChecked(row.summary_tokens, 'fact summaryTokens'),
    netTokens: nullableChecked(row.net_tokens, 'fact netTokens'),
    meterVersion: checkedInteger(row.meter_version, 'fact meterVersion'),
  };
}

function allMeterVersions(db) {
  const versions = new Set();
  for (const row of db.prepare('SELECT meter_versions FROM session_stats').all()) {
    for (const version of versionsFromText(row.meter_versions)) versions.add(version);
  }
  return [...versions].sort((a, b) => a - b);
}

const SORT_COLUMNS = Object.freeze({
  net: 'net_sum',
  count: 'compress_count',
  recent: 'last_completed_at',
});

function sessionsStatements(db, request) {
  const sort = request.sort;
  if (!STATS_SORTS.includes(sort)) throw invalid(`sort must be one of ${STATS_SORTS.join(', ')}`);
  const column = SORT_COLUMNS[sort];
  const limit = limitOf(request.limit);
  const order = `${column} DESC, session_id ASC`;
  // 单行面（同 factsStatement 的 sessionId 清理式）：有值则每条语句前置主键等值，
  // 参数前置 sessionId，主键面 O(1) 命中一行。
  const sessionId = request.sessionId === undefined || request.sessionId === null
    ? null
    : request.sessionId;
  if (sessionId !== null
    && (typeof sessionId !== 'string' || sessionId.length === 0 || sessionId.includes('\0'))) {
    throw invalid('sessionId must be a non-empty string or null');
  }
  const withId = (statement) => sessionId === null
    ? statement
    : {
        ...statement,
        sql: statement.sql.includes(' WHERE ')
          ? statement.sql
              .replace(' WHERE ', ' WHERE session_id = ? AND (')
              .replace(' ORDER BY ', ') ORDER BY ')
          : statement.sql.replace(' ORDER BY ', ' WHERE session_id = ? ORDER BY '),
        params: [sessionId, ...statement.params],
      };
  const select = (where) => ({
    sql: `SELECT * FROM session_stats ${where ? `WHERE ${where}` : ''} ORDER BY ${order} LIMIT ?`,
  });
  if (request.after === undefined || request.after === null) {
    return [withId({ ...select(''), params: [limit] })];
  }
  const after = request.after;
  if (!after || typeof after !== 'object' || typeof after.sessionId !== 'string' || after.sessionId.length === 0) {
    throw invalid('after must identify the last session');
  }
  const value = sort === 'count'
    ? safeInt(after.value, 'after.value')
    : safeInt(after.value, 'after.value', { allowNull: true, min: Number.MIN_SAFE_INTEGER });
  if (value === null) {
    return [withId({ ...select(`${column} IS NULL AND session_id > ?`), params: [after.sessionId, limit] })];
  }
  // Equal sort values form one ascending-id block between the strictly
  // smaller values and (for nullable columns) the NULL tail. Querying each
  // block separately keeps every statement on a real index range.
  const statements = [
    { ...select(`${column} < ?`), params: [value, limit] },
    { ...select(`${column} = ? AND session_id > ?`), params: [value, after.sessionId, limit] },
  ];
  if (sort !== 'count') {
    statements.push({ ...select(`${column} IS NULL`), params: [limit] });
  }
  return statements.map(withId);
}

function factsStatement(db, request) {
  const limit = limitOf(request.limit);
  const from = request.from === undefined || request.from === null ? null : safeInt(request.from, 'from');
  const to = request.to === undefined || request.to === null ? null : safeInt(request.to, 'to');
  if (from !== null && to !== null && from > to) throw invalid('from must be <= to');
  const sessionId = request.sessionId === undefined || request.sessionId === null
    ? null
    : request.sessionId;
  if (sessionId !== null && (typeof sessionId !== 'string' || sessionId.length === 0 || sessionId.includes('\0'))) {
    throw invalid('sessionId must be a non-empty string or null');
  }
  const clauses = [];
  const params = [];
  if (sessionId !== null) {
    clauses.push('session_id = ?');
    params.push(sessionId);
  }
  if (from !== null) {
    clauses.push('completed_at >= ?');
    params.push(from);
  }
  if (to !== null) {
    clauses.push('completed_at <= ?');
    params.push(to);
  }
  if (request.after !== undefined && request.after !== null) {
    const after = request.after;
    if (!after || typeof after !== 'object' || typeof after.compactionId !== 'string'
      || after.compactionId.length === 0 || typeof after.sessionId !== 'string' || after.sessionId.length === 0) {
      throw invalid('after must identify the last fact');
    }
    const completedAt = safeInt(after.completedAt, 'after.completedAt');
    if (sessionId !== null) {
      clauses.push('(completed_at, compaction_id) < (?, ?)');
      params.push(completedAt, after.compactionId);
    } else {
      clauses.push('(completed_at, session_id, compaction_id) < (?, ?, ?)');
      params.push(completedAt, after.sessionId, after.compactionId);
    }
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  // 明细倒序（最近在最上面）：ORDER BY 与 after 谓词同向，下一页取「更早」一行；
  // 趋势聚合在客户端按日自排序，与该顺序无关。两索引均可反向扫描。
  const order = sessionId !== null
    ? 'completed_at DESC, compaction_id DESC'
    : 'completed_at DESC, session_id DESC, compaction_id DESC';
  const sql = `SELECT * FROM compaction_fact ${where} ORDER BY ${order} LIMIT ?`;
  params.push(limit);
  return { sql, params };
}

function statsPage(db, request) {
  const limit = limitOf(request.limit);
  return readSnapshot(db, () => {
    const row = db.prepare('SELECT * FROM store_rollup WHERE id = 1').get();
    const rollup = rollupFromRow(row);
    const version = revisionOf(db);
    // 与默认排序（最近完成）一致的第一页；ORDER BY 与 stats_recent 索引、sessions 排序口径相同。
    const sessions = db.prepare(
      'SELECT * FROM session_stats ORDER BY last_completed_at DESC, session_id ASC LIMIT ?',
    ).all(limit).map(sessionFromRow);
    const maintenance = maintenanceSnapshot(db);
    return {
      revision: version,
      rollup,
      initialized: row.initialized === 1,
      meterVersions: allMeterVersions(db),
      sessions,
      ...(maintenance !== undefined ? { maintenance } : {}),
    };
  });
}

function statsSessions(db, request) {
  const statements = sessionsStatements(db, request);
  let remaining = limitOf(request.limit);
  return readSnapshot(db, () => {
    const revision = revisionOf(db);
    const availability = readAvailability(db);
    const sessions = [];
    for (const statement of statements) {
      if (remaining === 0) break;
      const params = statement.params.slice(0, -1);
      const rows = db.prepare(statement.sql).all(...params, remaining);
      sessions.push(...rows.map(sessionFromRow));
      remaining -= rows.length;
    }
    return { revision, ...availability, sessions };
  });
}

function statsFacts(db, request) {
  const statement = factsStatement(db, request);
  return readSnapshot(db, () => ({
    revision: revisionOf(db),
    ...readAvailability(db),
    facts: db.prepare(statement.sql).all(...statement.params).map(factFromRow),
  }));
}

function readAvailability(db) {
  const row = db.prepare('SELECT initialized, read_model_stale FROM store_rollup WHERE id = 1').get();
  if (!row) throw new Error('store_rollup row is missing');
  return { initialized: row.initialized === 1, readModelStale: row.read_model_stale === 1 };
}

/** Pure SQL-shape inspection used by query-plan tests; returns no stored data. */
export function statsQueryPlan(db) {
  const plan = (sql, params = []) => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params).map((row) => row.detail);
  const statements = (items) => items.flatMap((statement, index) =>
    plan(statement.sql, statement.params).map((detail) => `[${index}] ${detail}`));
  const sessions = (sort) => statements(sessionsStatements(db, { sort, limit: 2 }));
  const facts = factsStatement(db, { limit: 2 });
  const factsBySession = factsStatement(db, { sessionId: 's1', limit: 2 });
  const netNextValue = statements(sessionsStatements(db, { sort: 'net', limit: 2, after: { value: 10, sessionId: 's3' } }));
  const netNextNull = statements(sessionsStatements(db, { sort: 'net', limit: 2, after: { value: null, sessionId: 's2' } }));
  const countNext = statements(sessionsStatements(db, { sort: 'count', limit: 2, after: { value: 1, sessionId: 's2' } }));
  const recentNext = statements(sessionsStatements(db, { sort: 'recent', limit: 2, after: { value: 400, sessionId: 's2' } }));
  const factsNext = factsStatement(db, { limit: 2, after: { completedAt: 400, sessionId: 's3', compactionId: 'strata:f3' } });
  const factsBySessionNext = factsStatement(db, {
    sessionId: 's1', limit: 2, after: { completedAt: 500, sessionId: 's1', compactionId: 'strata:f1a' },
  });
  const sessionsById = statements(sessionsStatements(db, { sort: 'net', limit: 1, sessionId: 's1' }));
  return {
    rollup: plan('SELECT * FROM store_rollup WHERE id = 1'),
    revision: plan("SELECT value FROM store_meta WHERE key = 'stats_revision'"),
    net: sessions('net'),
    netNextValue,
    netNextNull,
    count: sessions('count'),
    countNext,
    recent: sessions('recent'),
    recentNext,
    sessionsById,
    facts: plan(facts.sql, facts.params),
    factsNext: plan(factsNext.sql, factsNext.params),
    factsBySession: plan(factsBySession.sql, factsBySession.params),
    factsBySessionNext: plan(factsBySessionNext.sql, factsBySessionNext.params),
  };
}

export function handleStatsRequest(db, request) {
  switch (request.op) {
    case 'statsPage': return { handled: true, value: statsPage(db, request) };
    case 'statsSessions': return { handled: true, value: statsSessions(db, request) };
    case 'statsFacts': return { handled: true, value: statsFacts(db, request) };
    default: return { handled: false };
  }
}
