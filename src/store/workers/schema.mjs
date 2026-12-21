export const SCHEMA_VERSION = 4;

export const SCHEMA_V1 = `
CREATE TABLE IF NOT EXISTS anchor_state (
  session_id TEXT PRIMARY KEY,
  snapshot_json TEXT NOT NULL,
  record_version INTEGER NOT NULL,
  saved_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS source_session (
  session_id TEXT PRIMARY KEY,
  log_identity TEXT,
  target_seq INTEGER,
  covered_seq INTEGER NOT NULL DEFAULT -1,
  read_offset INTEGER NOT NULL DEFAULT 0,
  indexer_version INTEGER NOT NULL DEFAULT 0,
  last_indexed_at INTEGER,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','indexing','ready','failed','retry_wait','source_unavailable')),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER,
  last_error_code TEXT,
  last_error_text TEXT,
  lease_owner TEXT,
  lease_epoch INTEGER NOT NULL DEFAULT 0,
  lease_until INTEGER,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS open_compaction (
  session_id TEXT NOT NULL,
  compaction_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  phase TEXT NOT NULL,
  start_seq INTEGER NOT NULL,
  started_at INTEGER NOT NULL,
  gross_tokens INTEGER,
  summary_tokens INTEGER,
  meter_version INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, compaction_id, kind)
);

CREATE TABLE IF NOT EXISTS compaction_fact (
  session_id TEXT NOT NULL,
  compaction_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind = 'compress'),
  start_seq INTEGER NOT NULL,
  end_seq INTEGER NOT NULL,
  completed_at INTEGER NOT NULL,
  gross_tokens INTEGER,
  summary_tokens INTEGER,
  net_tokens INTEGER GENERATED ALWAYS AS (
    CASE WHEN gross_tokens IS NULL OR summary_tokens IS NULL THEN NULL
         ELSE gross_tokens - summary_tokens END
  ) STORED,
  meter_version INTEGER NOT NULL,
  recorded_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, compaction_id, kind),
  CHECK (end_seq >= start_seq)
);

CREATE TABLE IF NOT EXISTS session_stats (
  session_id TEXT PRIMARY KEY,
  compress_count INTEGER NOT NULL DEFAULT 0,
  computable_count INTEGER NOT NULL DEFAULT 0,
  incomplete_count INTEGER NOT NULL DEFAULT 0,
  gross_sum INTEGER,
  summary_sum INTEGER,
  net_sum INTEGER,
  last_completed_at INTEGER,
  meter_versions TEXT NOT NULL DEFAULT '[]'
);

CREATE TABLE IF NOT EXISTS store_rollup (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  covered_count INTEGER NOT NULL DEFAULT 0,
  pending_count INTEGER NOT NULL DEFAULT 0,
  failed_count INTEGER NOT NULL DEFAULT 0,
  unavailable_count INTEGER NOT NULL DEFAULT 0,
  compress_count INTEGER NOT NULL DEFAULT 0,
  computable_count INTEGER NOT NULL DEFAULT 0,
  incomplete_count INTEGER NOT NULL DEFAULT 0,
  gross_sum INTEGER,
  summary_sum INTEGER,
  net_sum INTEGER,
  last_completed_at INTEGER,
  initialized INTEGER NOT NULL DEFAULT 0,
  read_model_stale INTEGER NOT NULL DEFAULT 0,
  last_updated INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS store_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS source_claim ON source_session(status, next_attempt_at);
CREATE INDEX IF NOT EXISTS stats_net ON session_stats(net_sum DESC, session_id);
CREATE INDEX IF NOT EXISTS stats_count ON session_stats(compress_count DESC, session_id);
CREATE INDEX IF NOT EXISTS stats_recent ON session_stats(last_completed_at DESC, session_id);
CREATE INDEX IF NOT EXISTS facts_time ON compaction_fact(completed_at, session_id, compaction_id);
CREATE INDEX IF NOT EXISTS facts_session_time ON compaction_fact(session_id, completed_at, compaction_id);
INSERT OR IGNORE INTO store_rollup(id, last_updated) VALUES (1, 0);
`;

/**
 * v2: one-time legacy anchor handoff. Staged rows are deliberately separate
 * from anchor_state; until the import marker is active the live repository
 * treats both as absent and the scheduler stays volatile.
 */
export const SCHEMA_V2 = `
CREATE TABLE IF NOT EXISTS anchor_import_staging (
  session_id TEXT PRIMARY KEY,
  snapshot_json TEXT NOT NULL,
  record_version INTEGER NOT NULL DEFAULT 1,
  saved_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
`;

/**
 * v3: a committed data revision shared by every reader. The trigger advances
 * it in the same transaction as any rollup/read-model update, so pagination
 * cursors can never silently continue against a different snapshot.
 */
export const SCHEMA_V3 = `
INSERT OR IGNORE INTO store_meta(key, value) VALUES('stats_revision', '0');
CREATE TRIGGER IF NOT EXISTS stats_revision_after_rollup
AFTER UPDATE ON store_rollup
BEGIN
  UPDATE store_meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'stats_revision';
END;
`;

/**
 * v4: display-name snapshot on each session_stats row (name, kind, parent
 * reference). Captured at index time so deleting a session log cannot blank
 * the statistics board titles; display-only, never a source of facts.
 */
export const SCHEMA_V4 = `
ALTER TABLE session_stats ADD COLUMN display_name TEXT;
ALTER TABLE session_stats ADD COLUMN display_kind TEXT CHECK (display_kind IN ('session', 'subagent'));
ALTER TABLE session_stats ADD COLUMN display_parent_session_id TEXT;
`;

export function classifySqliteError(error) {
  const message = error instanceof Error ? error.message : String(error);
  const lower = message.toLowerCase();
  if (lower.includes('file is not a database') || lower.includes('malformed') || lower.includes('not a database')) {
    return { code: 'corrupt', retryable: false, detail: message };
  }
  if (lower.includes('database or disk is full') || lower.includes('disk i/o error')) {
    return { code: 'disk-full', retryable: true, detail: message };
  }
  if (lower.includes('readonly') || lower.includes('read-only')) {
    return { code: 'readonly', retryable: true, detail: message };
  }
  if (lower.includes('locked') || lower.includes('busy')) {
    return { code: 'busy', retryable: true, detail: message };
  }
  return { code: 'unavailable', retryable: false, detail: message };
}
