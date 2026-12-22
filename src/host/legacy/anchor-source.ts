import { readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseSnapshot, type PersistedAnchorSnapshot } from '../../core/anchor-snapshot.js';

/**
 * Isolated read-only adapter for the retired storage-json anchor layout.
 * Production code outside the legacy importer must not import this module.
 * rc.4 per-record documents live at
 * `<storages>/dsh_context_strata/anchor/<sessionId>.json` and have the shape
 * `{ version: 1, record: <PersistedAnchorSnapshot> }`.
 */
export const LEGACY_ANCHOR_UNIT = 'dsh_context_strata';
export const LEGACY_ANCHOR_TABLE = 'anchor';
export const LEGACY_ANCHOR_UNIT_VERSION = 1;
const SAFE_KEY = /^[A-Za-z0-9_-]+$/;

export type LegacyAnchorFile = {
  sourcePath: string;
  /** Relative path inside the backup archive. */
  archiveName: string;
  kind: 'record' | 'whole-unit';
};

export type LegacyAnchorRecord = {
  sessionId: string;
  snapshot: PersistedAnchorSnapshot;
  /** Canonical strict parsed value; this is the exact JSON staged in SQLite. */
  snapshotJson: string;
  sourcePath: string;
};

export type LegacyAnchorProblem = {
  sourcePath: string;
  code: 'read-failed' | 'invalid-document' | 'unsupported-version' | 'invalid-record' | 'invalid-session-id' | 'duplicate-session';
  detail: string;
};

export type LegacyAnchorInspection = {
  ok: boolean;
  /** Unique dedicated legacy files that belong to this plugin. */
  files: LegacyAnchorFile[];
  /** Non-empty only when the whole batch passed strict validation. */
  records: LegacyAnchorRecord[];
  problems: LegacyAnchorProblem[];
};

export type LegacyAnchorSourceOptions = {
  storagesRoot?: string;
  dshHome?: string;
  env?: Record<string, string | undefined>;
};

export function resolveDshHome(
  dshHome?: string,
  env: Record<string, string | undefined> = process.env,
): string {
  if (typeof dshHome === 'string' && dshHome.trim().length > 0) return resolve(dshHome.trim());
  const configured = env.DSH_HOME;
  return resolve(typeof configured === 'string' && configured.trim().length > 0
    ? configured.trim() : join(homedir(), '.dsh'));
}

export function resolveLegacyStoragesRoot(options: LegacyAnchorSourceOptions = {}): string {
  return options.storagesRoot !== undefined
    ? resolve(options.storagesRoot)
    : join(resolveDshHome(options.dshHome, options.env), 'storages');
}

export function resolveLegacyAnchorBackupRoot(options: LegacyAnchorSourceOptions = {}): string {
  return join(resolveDshHome(options.dshHome, options.env), 'backup', 'dsh-context-strata');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function exists(path: string): boolean {
  try {
    statSync(path);
    return true;
  } catch {
    return false;
  }
}

function readDocument(path: string, files: LegacyAnchorFile[], problems: LegacyAnchorProblem[]): unknown | undefined {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as unknown;
  } catch (error) {
    problems.push({
      sourcePath: path,
      code: 'read-failed',
      detail: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}

function validateSessionId(path: string, sessionId: string, files: LegacyAnchorFile[], problems: LegacyAnchorProblem[]): boolean {
  if (sessionId.length === 0 || sessionId.length > 512 || sessionId.includes('\0') || !SAFE_KEY.test(sessionId)) {
    problems.push({
      sourcePath: path,
      code: 'invalid-session-id',
      detail: `legacy anchor key is not an importable session id: ${JSON.stringify(sessionId)}`,
    });
    return false;
  }
  return true;
}

function pushRecord(
  path: string,
  sessionId: string,
  raw: unknown,
  files: LegacyAnchorFile[],
  records: LegacyAnchorRecord[],
  problems: LegacyAnchorProblem[],
  seen: Map<string, string>,
): void {
  if (!validateSessionId(path, sessionId, files, problems)) return;
  const duplicate = seen.get(sessionId.toLowerCase());
  if (duplicate !== undefined) {
    problems.push({
      sourcePath: path,
      code: 'duplicate-session',
      detail: `legacy anchor session ${sessionId} duplicates ${duplicate}`,
    });
    return;
  }
  seen.set(sessionId.toLowerCase(), path);
  const snapshot = parseSnapshot(raw);
  if (snapshot === undefined) {
    problems.push({
      sourcePath: path,
      code: 'invalid-record',
      detail: `legacy anchor record for session ${sessionId} failed strict snapshot validation`,
    });
    return;
  }
  records.push({ sessionId, snapshot, snapshotJson: JSON.stringify(snapshot), sourcePath: path });
}

function inspectPerRecord(
  storagesRoot: string,
  tableDir: string,
  files: LegacyAnchorFile[],
  records: LegacyAnchorRecord[],
  problems: LegacyAnchorProblem[],
): void {
  let entries;
  try {
    entries = readdirSync(tableDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  } catch (error) {
    problems.push({
      sourcePath: tableDir,
      code: 'read-failed',
      detail: error instanceof Error ? error.message : String(error),
    });
    return;
  }
  const seen = new Map<string, string>();
  for (const entry of entries) {
    if (!entry.name.endsWith('.json')) continue;
    const sessionId = entry.name.slice(0, -'.json'.length);
    if (!SAFE_KEY.test(sessionId)) continue;
    const sourcePath = join(tableDir, entry.name);
    files.push({ sourcePath, archiveName: `${LEGACY_ANCHOR_TABLE}/${entry.name}`, kind: 'record' });
    const document = readDocument(sourcePath, files, problems);
    if (document === undefined) continue;
    if (!isPlainObject(document) || typeof document.version !== 'number') {
      problems.push({ sourcePath, code: 'invalid-document', detail: `legacy anchor document for ${sessionId} has no version stamp` });
      continue;
    }
    if (document.version !== LEGACY_ANCHOR_UNIT_VERSION) {
      problems.push({
        sourcePath,
        code: 'unsupported-version',
        detail: `legacy anchor document version ${document.version} is not supported`,
      });
      continue;
    }
    if (!Object.prototype.hasOwnProperty.call(document, 'record')) {
      problems.push({ sourcePath, code: 'invalid-document', detail: `legacy anchor document for ${sessionId} has no record` });
      continue;
    }
    pushRecord(sourcePath, sessionId, document.record, files, records, problems, seen);
  }
  // storagesRoot is intentionally not dereferenced beyond the dedicated
  // unit/table tree: sibling units in the shared storages directory are foreign.
  void storagesRoot;
}

function inspectWholeUnit(
  unitPath: string,
  files: LegacyAnchorFile[],
  records: LegacyAnchorRecord[],
  problems: LegacyAnchorProblem[],
): void {
  let text: string;
  try {
    text = readFileSync(unitPath, 'utf8');
  } catch (error) {
    problems.push({
      sourcePath: unitPath,
      code: 'read-failed',
      detail: error instanceof Error ? error.message : String(error),
    });
    return;
  }
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch {
    problems.push({
      sourcePath: unitPath,
      code: 'invalid-document',
      detail: 'dedicated legacy anchor unit file is not valid JSON',
    });
    return;
  }
  if (!isPlainObject(document) || !isPlainObject(document.unit)) {
    problems.push({ sourcePath: unitPath, code: 'invalid-document', detail: 'legacy anchor unit has no unit header' });
    return;
  }
  // A well-formed whole-unit file for another unit is foreign. Never archive,
  // move, or reject our handoff because of somebody else's file.
  if (document.unit.name !== LEGACY_ANCHOR_UNIT) return;
  if (document.unit.version !== LEGACY_ANCHOR_UNIT_VERSION) {
    problems.push({
      sourcePath: unitPath,
      code: 'unsupported-version',
      detail: `legacy anchor unit version ${String(document.unit.version)} is not supported`,
    });
    return;
  }
  if (!isPlainObject(document.tables)) {
    problems.push({ sourcePath: unitPath, code: 'invalid-document', detail: 'legacy anchor unit has no tables map' });
    return;
  }
  const table = document.tables[LEGACY_ANCHOR_TABLE];
  if (table === undefined) return;
  if (!isPlainObject(table)) {
    problems.push({ sourcePath: unitPath, code: 'invalid-document', detail: 'legacy anchor table is not an object' });
    return;
  }
  const entries = Object.entries(table);
  if (entries.length === 0) return;
  files.push({ sourcePath: unitPath, archiveName: `${LEGACY_ANCHOR_UNIT}.json`, kind: 'whole-unit' });
  const seen = new Map<string, string>();
  for (const [sessionId, raw] of entries) {
    pushRecord(unitPath, sessionId, raw, files, records, problems, seen);
  }
}

/**
 * Inspect every legacy record belonging to this plugin. A missing namespace
 * or a fresh-install marker yields an empty successful inspection. Any bad
 * record/file makes `ok` false and withholds the records (all-or-nothing).
 */
export function inspectLegacyAnchors(options: LegacyAnchorSourceOptions = {}): LegacyAnchorInspection {
  const storagesRoot = resolveLegacyStoragesRoot(options);
  const unitDir = join(storagesRoot, LEGACY_ANCHOR_UNIT);
  const tableDir = join(unitDir, LEGACY_ANCHOR_TABLE);
  const wholeUnitPath = join(storagesRoot, `${LEGACY_ANCHOR_UNIT}.json`);
  const files: LegacyAnchorFile[] = [];
  const records: LegacyAnchorRecord[] = [];
  const problems: LegacyAnchorProblem[] = [];

  if (exists(tableDir)) {
    inspectPerRecord(storagesRoot, tableDir, files, records, problems);
  } else if (exists(unitDir)) {
    // The host created the unit container but no anchor table directory.
    // It has no records; the old whole-unit bootstrap is only consulted when
    // no current per-record state exists at all.
    let entries: string[] | undefined;
    try { entries = readdirSync(unitDir); } catch { entries = undefined; }
    const hasNewTreeState = entries !== undefined && entries.some((name) => name === LEGACY_ANCHOR_TABLE);
    if (!hasNewTreeState && exists(wholeUnitPath)) {
      inspectWholeUnit(wholeUnitPath, files, records, problems);
    }
  } else if (exists(wholeUnitPath)) {
    inspectWholeUnit(wholeUnitPath, files, records, problems);
  }

  const ok = problems.length === 0;
  return { ok, files, records: ok ? records : [], problems };
}
