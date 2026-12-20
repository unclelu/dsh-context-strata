#!/usr/bin/env node
/**
 * Repeatable benchmark for the single SQLite statistics store.
 *
 * It seeds real rows through IndexRepository (writer Worker), then measures
 * StatsReadService reads (reader Workers) through the built dist/ modules.
 * Temporary databases default to the OS temp directory and are removed on exit.
 */
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import {
  availableParallelism,
  arch,
  cpus,
  freemem,
  platform,
  release,
  tmpdir,
  totalmem,
  type as osType,
  version as osVersion,
} from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { openStore } from '../dist/store/store-client.js';
import { IndexRepository } from '../dist/store/index-repository.js';
import { StatsQueryRepository } from '../dist/store/stats-queries.js';
import { statsQueryPlan } from '../dist/store/workers/stats-queries.mjs';
import { StatsReadService } from '../dist/stats/read-service.js';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const PROJECT_ROOT = resolve(dirname(SCRIPT_PATH), '..');
const EVIDENCE_ROOT = resolve(PROJECT_ROOT, 'evidence');
const COLD_PREFIX = '__BENCH_COLD_RESULT__ ';

const TIMESTAMP_BASE = 1_700_000_000_000;
const TIMESTAMP_STEP_MS = 1_000;
const GROSS_BASE = 4_096;
const GROSS_MOD = 8_192;
const SUMMARY_BASE = 512;
const SUMMARY_MOD = 2_048;
const METER_VERSION = 1;
const PAGE_LIMIT = 20;
const SESSION_LIMIT = 20;
const FACTS_LIMIT = 100;
const RANGE_START_FRACTION = 0.25;
const RANGE_WINDOW_FACTS = 1_000;
const PERCENTILE_METHOD = 'nearest-rank: sorted[ceil(p/100*n)-1]';
const SEED_LEASE_MS = 600_000;
const BACKGROUND_LEASE_MS = 120_000;

const DEFAULT_OPTIONS = Object.freeze({
  sessions: 10_000,
  facts: 100_000,
  samples: 101,
  warmup: 5,
  coldSamples: 7,
  writeSamples: 101,
  writeBatchFacts: 5,
  writeSessions: 4,
  readWorkers: 2,
  timeoutSec: 900,
  coldTimeoutSec: 60,
  opTimeoutMs: 30_000,
  maxRssMb: 1_536,
  out: null,
});

const USAGE = `Usage:
  node scripts/bench-single-store.mjs [options]

Core options:
  --sessions <n>            sessions to seed (default ${DEFAULT_OPTIONS.sessions})
  --facts <n>               facts to seed in total (default ${DEFAULT_OPTIONS.facts})
  --out <path>              optional JSON evidence path (must be under the OS temp dir or project evidence/)

Measurement options:
  --samples <n>             hot read samples per scenario (default ${DEFAULT_OPTIONS.samples})
  --warmup <n>              hot read warmup rounds per scenario (default ${DEFAULT_OPTIONS.warmup})
  --cold-samples <n>        fresh child-process cold samples per kind (default ${DEFAULT_OPTIONS.coldSamples})
  --write-samples <n>       read samples per scenario while writes run (default ${DEFAULT_OPTIONS.writeSamples})
  --write-batch-facts <n>   facts appended per background commitBatch (default ${DEFAULT_OPTIONS.writeBatchFacts})
  --write-sessions <n>      seeded sessions used by the background writer (default ${DEFAULT_OPTIONS.writeSessions})
  --read-workers <n>        StoreClient reader Workers, 1..8 (default ${DEFAULT_OPTIONS.readWorkers})

Safety options:
  --timeout-sec <n>         overall run budget in seconds (default ${DEFAULT_OPTIONS.timeoutSec})
  --cold-timeout-sec <n>    timeout per fresh child process (default ${DEFAULT_OPTIONS.coldTimeoutSec})
  --op-timeout-ms <n>       timeout per worker operation/read (default ${DEFAULT_OPTIONS.opTimeoutMs})
  --max-rss-mb <n>          abort when observed RSS exceeds this many MiB (default ${DEFAULT_OPTIONS.maxRssMb})

Examples:
  node scripts/bench-single-store.mjs --out evidence/bench-single-store-baseline.json
  node scripts/bench-single-store.mjs --sessions 100000 --facts 1000000 --timeout-sec 1800
  node scripts/bench-single-store.mjs --sessions 10000 --facts 1000000 --out evidence/bench-single-store-10x-facts.json
`;

class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
  }
}

class ResourceLimitError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'ResourceLimitError';
    this.details = details;
  }
}

const INT_FLAGS = Object.freeze({
  '--sessions': { key: 'sessions', min: 1 },
  '--facts': { key: 'facts', min: 0 },
  '--samples': { key: 'samples', min: 1 },
  '--warmup': { key: 'warmup', min: 0 },
  '--cold-samples': { key: 'coldSamples', min: 0 },
  '--write-samples': { key: 'writeSamples', min: 1 },
  '--write-batch-facts': { key: 'writeBatchFacts', min: 1 },
  '--write-sessions': { key: 'writeSessions', min: 1 },
  '--read-workers': { key: 'readWorkers', min: 1, max: 8 },
  '--timeout-sec': { key: 'timeoutSec', min: 1 },
  '--cold-timeout-sec': { key: 'coldTimeoutSec', min: 1 },
  '--op-timeout-ms': { key: 'opTimeoutMs', min: 100 },
  '--max-rss-mb': { key: 'maxRssMb', min: 64 },
});

function parseIntegerText(text, label, { min = 0, max } = {}) {
  if (typeof text !== 'string' || !/^\d+$/.test(text)) {
    throw new UsageError(`${label} must be an integer`);
  }
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < min || (max !== undefined && value > max)) {
    const range = max === undefined ? `>= ${min}` : `between ${min} and ${max}`;
    throw new UsageError(`${label} must be a safe integer ${range}`);
  }
  return value;
}

function parseCli(argv) {
  if (argv[0] === '--internal-cold') {
    const dbPath = argv[1];
    const coldKind = argv[2];
    if (!dbPath || !coldKind) throw new UsageError('internal cold mode requires dbPath and kind');
    const parseNullable = (text) => (text === undefined || text === '' ? null : Number(text));
    const coldFrom = parseNullable(argv[3]);
    const coldTo = parseNullable(argv[4]);
    if ((coldFrom !== null && !Number.isSafeInteger(coldFrom)) || (coldTo !== null && !Number.isSafeInteger(coldTo))) {
      throw new UsageError('internal cold mode received invalid timestamps');
    }
    return { internalCold: true, dbPath, coldKind, coldFrom, coldTo };
  }
  const options = { ...DEFAULT_OPTIONS };
  for (let i = 0; i < argv.length; i++) {
    let raw = argv[i];
    let value;
    if (raw === '--help' || raw === '-h') return { help: true };
    if (raw.startsWith('--') && raw.includes('=')) {
      const at = raw.indexOf('=');
      value = raw.slice(at + 1);
      raw = raw.slice(0, at);
    }
    if (raw === '--out') {
      if (value === undefined) {
        if (i + 1 >= argv.length) throw new UsageError('--out requires a path');
        value = argv[++i];
      }
      if (value.length === 0) throw new UsageError('--out requires a non-empty path');
      options.out = value;
      continue;
    }
    const spec = INT_FLAGS[raw];
    if (!spec) throw new UsageError(`unknown option: ${raw}`);
    if (value === undefined) {
      if (i + 1 >= argv.length) throw new UsageError(`${raw} requires a value`);
      value = argv[++i];
    }
    options[spec.key] = parseIntegerText(value, raw, { min: spec.min, max: spec.max });
  }
  return options;
}

function round(value, digits = 3) {
  if (value === null || value === undefined || !Number.isFinite(value)) return value;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function errorMessage(error) {
  if (error instanceof Error && error.message) return error.message;
  return String(error);
}

function errorDetails(error) {
  if (!(error instanceof Error)) return { name: 'Error', message: String(error) };
  return {
    name: error.name,
    message: error.message,
    ...(typeof error.code === 'string' ? { code: error.code } : {}),
    ...(typeof error.storeCode === 'string' ? { storeCode: error.storeCode } : {}),
    ...(typeof error.detail === 'string' ? { detail: error.detail } : {}),
  };
}

function summarize(valuesMs, { includeSamples = true } = {}) {
  if (valuesMs.length === 0) {
    return { count: 0, p50: null, p95: null, p99: null, min: null, max: null, mean: null };
  }
  const sorted = [...valuesMs].sort((a, b) => a - b);
  const percentile = (p) => {
    const rank = Math.ceil((p / 100) * sorted.length);
    const index = Math.min(sorted.length - 1, Math.max(0, rank - 1));
    return sorted[index];
  };
  const total = valuesMs.reduce((sum, value) => sum + value, 0);
  return {
    count: valuesMs.length,
    p50: round(percentile(50)),
    p95: round(percentile(95)),
    p99: round(percentile(99)),
    min: round(sorted[0]),
    max: round(sorted[sorted.length - 1]),
    mean: round(total / valuesMs.length),
    ...(includeSamples ? { samplesMs: valuesMs.map((value) => round(value)) } : {}),
  };
}

function formatMs(value) {
  return value === null || value === undefined ? 'n/a' : `${Number(value).toFixed(3)} ms`;
}

function formatMiB(bytes) {
  if (bytes === null || bytes === undefined) return 'n/a';
  return `${(bytes / (1024 * 1024)).toFixed(3)} MiB`;
}

function formatPct(value) {
  if (value === null || value === undefined || !Number.isFinite(value)) return 'n/a';
  const sign = value >= 0 ? '+' : '';
  return `${sign}${value.toFixed(1)}%`;
}

function withTimeout(promise, timeoutMs, label) {
  const ms = Math.max(1, Math.floor(timeoutMs));
  return new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      rejectPromise(new Error(`${label} timed out after ${ms} ms`));
    }, ms);
    Promise.resolve(promise).then(
      (value) => {
        clearTimeout(timer);
        resolvePromise(value);
      },
      (error) => {
        clearTimeout(timer);
        rejectPromise(error);
      },
    );
  });
}

async function readWithDeadline(service, request, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`stats read timed out after ${timeoutMs} ms`));
  }, Math.max(1, Math.floor(timeoutMs)));
  try {
    return await service.read(request, { signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

class ResourceGuard {
  constructor(options, startedAt) {
    this.startedAt = startedAt;
    this.timeoutMs = options.timeoutSec * 1000;
    this.deadline = startedAt + this.timeoutMs;
    this.maxRssBytes = options.maxRssMb * 1024 * 1024;
    this.maxRssMb = options.maxRssMb;
    this.peakRssBytes = 0;
    this.peakAt = 'start';
  }

  remainingMs() {
    return Math.max(0, this.deadline - performance.now());
  }

  sampleRss(stage) {
    const rss = process.memoryUsage().rss;
    if (rss > this.peakRssBytes) {
      this.peakRssBytes = rss;
      this.peakAt = stage;
    }
    return rss;
  }

  check(stage) {
    const now = performance.now();
    const rss = this.sampleRss(stage);
    if (now > this.deadline) {
      throw new ResourceLimitError(
        `time budget ${this.timeoutMs} ms exceeded during ${stage}`,
        { stage, elapsedMs: round(now - this.startedAt), timeoutMs: this.timeoutMs },
      );
    }
    if (rss > this.maxRssBytes) {
      throw new ResourceLimitError(
        `observed RSS ${formatMiB(rss)} exceeded ${this.maxRssMb} MiB limit during ${stage}`,
        { stage, rssBytes: rss, maxRssBytes: this.maxRssBytes },
      );
    }
  }
}

function sqliteVersion() {
  const db = new DatabaseSync(':memory:');
  try {
    return String(db.prepare('SELECT sqlite_version() AS version').get().version);
  } finally {
    db.close();
  }
}

function collectEnvironment() {
  const cpuList = cpus();
  return {
    machine: {
      platform: platform(),
      osType: osType(),
      osRelease: release(),
      osVersion: typeof osVersion === 'function' ? osVersion() : null,
      arch: arch(),
      cpuModel: cpuList[0]?.model ?? null,
      logicalCpus: cpuList.length,
      availableParallelism: availableParallelism(),
      totalMemoryBytes: totalmem(),
      freeMemoryBytesAtStart: freemem(),
    },
    runtime: {
      node: process.version,
      v8: process.versions.v8,
      sqlite: sqliteVersion(),
    },
  };
}

function sessionIdAt(index) {
  return `sess-${String(index + 1).padStart(6, '0')}`;
}

function factsPerSessionAt(index, base, remainder) {
  return base + (index < remainder ? 1 : 0);
}

function factsBefore(index, base, remainder) {
  return index * base + Math.min(index, remainder);
}

function makeFacts(sessionIndex, firstFactIndex, count, firstOrdinal) {
  const sessionId = sessionIdAt(sessionIndex);
  const facts = [];
  let grossSum = 0;
  let summarySum = 0;
  for (let k = 0; k < count; k++) {
    const factIndex = firstFactIndex + k;
    const ordinal = firstOrdinal + k;
    const grossTokens = GROSS_BASE + ((sessionIndex * 131 + factIndex * 977) % GROSS_MOD);
    const summaryTokens = SUMMARY_BASE + ((sessionIndex * 67 + factIndex * 211) % SUMMARY_MOD);
    const netTokens = grossTokens - summaryTokens;
    const completedAt = TIMESTAMP_BASE + ordinal * TIMESTAMP_STEP_MS;
    facts.push({
      compactionId: `strata:bench:${sessionId}:${factIndex}`,
      kind: 'compress',
      startSeq: 1 + factIndex * 2,
      endSeq: 2 + factIndex * 2,
      completedAt,
      recordedAt: completedAt,
      grossTokens,
      summaryTokens,
      netTokens,
      meterVersion: METER_VERSION,
    });
    grossSum += grossTokens;
    summarySum += summaryTokens;
  }
  return { facts, grossSum, summarySum, netSum: grossSum - summarySum };
}

async function seedDataset({ repo, options, guard, state, onProgress }) {
  const base = Math.floor(options.facts / options.sessions);
  const remainder = options.facts % options.sessions;
  const totals = { grossSum: 0, summarySum: 0, netSum: 0 };
  const commitLatencies = [];
  let registerSourceMs = 0;
  let claimMs = 0;
  let commitBatchMs = 0;
  let nextOrdinal = 0;
  const started = performance.now();
  const progressEvery = Math.max(1, Math.floor(options.sessions / 10));

  for (let s = 0; s < options.sessions; s++) {
    guard.check('seed');
    const sessionId = sessionIdAt(s);
    const logIdentity = `log-bench-${sessionId}`;
    const count = factsPerSessionAt(s, base, remainder);
    const now = Date.now();

    let t = performance.now();
    await withTimeout(
      repo.registerSource({ sessionId, logIdentity, targetSeq: count, now }),
      options.opTimeoutMs,
      `seed.registerSource(${sessionId})`,
    );
    registerSourceMs += performance.now() - t;

    t = performance.now();
    const lease = await withTimeout(
      repo.claim({ sessionId, owner: 'bench-seed', now, leaseMs: SEED_LEASE_MS }),
      options.opTimeoutMs,
      `seed.claim(${sessionId})`,
    );
    claimMs += performance.now() - t;
    if (!lease) throw new Error(`seed claim returned null for ${sessionId}`);

    const made = makeFacts(s, 0, count, nextOrdinal);
    guard.check('seed:before-commit');

    t = performance.now();
    const result = await withTimeout(
      repo.commitBatch({
        lease: { sessionId: lease.sessionId, owner: lease.owner, epoch: lease.epoch },
        now: Math.max(now, Date.now()),
        baseline: lease.baseline,
        mode: 'append',
        logIdentity,
        targetSeq: count,
        coveredSeq: count,
        readOffset: count + 1,
        indexerVersion: 1,
        facts: made.facts,
        open: [],
        outcome: { status: 'ready' },
      }),
      options.opTimeoutMs,
      `seed.commitBatch(${sessionId})`,
    );
    const commitElapsed = performance.now() - t;
    commitBatchMs += commitElapsed;
    commitLatencies.push(commitElapsed);
    if (!result.applied || result.factsInserted !== count) {
      throw new Error(`seed commit verification failed for ${sessionId}: inserted ${result.factsInserted}, expected ${count}`);
    }

    nextOrdinal += count;
    totals.grossSum += made.grossSum;
    totals.summarySum += made.summarySum;
    totals.netSum += made.netSum;
    state.seededSessions = s + 1;
    state.seededFacts = nextOrdinal;
    guard.check('seed:after-commit');

    if ((s + 1) % progressEvery === 0 || s + 1 === options.sessions) {
      onProgress?.({
        seededSessions: s + 1,
        sessions: options.sessions,
        seededFacts: nextOrdinal,
        elapsedMs: performance.now() - started,
        rssBytes: guard.peakRssBytes,
      });
    }
  }

  const totalMs = performance.now() - started;
  return {
    sessions: options.sessions,
    batches: options.sessions,
    factsCommitted: nextOrdinal,
    workerCalls: options.sessions * 3,
    totals,
    timing: {
      totalMs: round(totalMs),
      avgPerSessionMs: round(totalMs / options.sessions),
      registerSourceMs: round(registerSourceMs),
      claimMs: round(claimMs),
      commitBatchMs: round(commitBatchMs),
      commitBatchLatencyMs: summarize(commitLatencies, { includeSamples: true }),
    },
  };
}

function fileBytes(path) {
  try {
    return statSync(path).size;
  } catch (error) {
    if (error?.code === 'ENOENT') return 0;
    throw error;
  }
}

function collectStorageFiles(dbPath) {
  const dbBytes = fileBytes(dbPath);
  const walBytes = fileBytes(`${dbPath}-wal`);
  const shmBytes = fileBytes(`${dbPath}-shm`);
  return { dbBytes, walBytes, shmBytes, totalBytes: dbBytes + walBytes + shmBytes };
}

function collectStorageWithPragmas(dbPath) {
  let pragmas = {};
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const scalar = (sql) => Object.values(db.prepare(sql).get())[0];
    pragmas = {
      pageSize: scalar('PRAGMA page_size'),
      pageCount: scalar('PRAGMA page_count'),
      freelistCount: scalar('PRAGMA freelist_count'),
      journalMode: scalar('PRAGMA journal_mode'),
      encoding: scalar('PRAGMA encoding'),
    };
  } catch (error) {
    pragmas = { error: errorMessage(error) };
  } finally {
    db.close();
  }
  return { ...collectStorageFiles(dbPath), pragmas };
}

function collectDbCounts(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const scalar = (sql) => db.prepare(sql).get().n;
    const rollup = db.prepare(`SELECT covered_count, pending_count, failed_count, unavailable_count,
      compress_count, computable_count, incomplete_count, gross_sum, summary_sum, net_sum,
      last_completed_at, read_model_stale FROM store_rollup WHERE id = 1`).get();
    return {
      sessions: scalar('SELECT COUNT(*) AS n FROM session_stats'),
      facts: scalar('SELECT COUNT(*) AS n FROM compaction_fact'),
      sourceSessions: scalar('SELECT COUNT(*) AS n FROM source_session'),
      readySources: scalar("SELECT COUNT(*) AS n FROM source_session WHERE status = 'ready'"),
      rollup: {
        coveredCount: rollup.covered_count,
        pendingCount: rollup.pending_count,
        failedCount: rollup.failed_count,
        unavailableCount: rollup.unavailable_count,
        compressCount: rollup.compress_count,
        computableCount: rollup.computable_count,
        incompleteCount: rollup.incomplete_count,
        grossSum: rollup.gross_sum,
        summarySum: rollup.summary_sum,
        netSum: rollup.net_sum,
        lastCompletedAt: rollup.last_completed_at,
        readModelStale: rollup.read_model_stale === 1,
      },
    };
  } finally {
    db.close();
  }
}

const PAGINATION_PLAN_KEYS = Object.freeze([
  'net', 'netNextValue', 'netNextNull', 'count', 'countNext', 'recent', 'recentNext',
  'facts', 'factsNext', 'factsBySession', 'factsBySessionNext',
]);

function isBareTableScan(detail) {
  return /^SCAN\s/i.test(detail) && !/\bUSING (?:COVERING )?INDEX\b/i.test(detail);
}

function isOrderedIndexScan(detail) {
  return /^SCAN\s/i.test(detail) && /\bUSING (?:COVERING )?INDEX\b/i.test(detail);
}

function stripPlanPrefix(detail) {
  return detail.replace(/^\[\d+\]\s*/, '');
}

function collectExplain(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const plans = statsQueryPlan(db);
    const explain = (sql, params = []) =>
      db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params).map((row) => row.detail);
    const supplementalPage = {
      meterVersions: explain('SELECT meter_versions FROM session_stats'),
      topSessions: explain('SELECT * FROM session_stats ORDER BY net_sum DESC, session_id ASC LIMIT ?', [PAGE_LIMIT]),
    };
    const entries = Object.entries(plans).flatMap(([key, lines]) =>
      lines.map((line) => ({ key, detail: stripPlanPrefix(line) })));
    const paginationEntries = entries.filter((entry) => PAGINATION_PLAN_KEYS.includes(entry.key));
    const paginationBareTableScans = paginationEntries.filter((entry) => isBareTableScan(entry.detail));
    const paginationOrderedIndexScans = paginationEntries.filter((entry) => isOrderedIndexScan(entry.detail));
    const paginationIndexSearches = paginationEntries.filter((entry) => /^SEARCH\s/i.test(entry.detail));
    const coveringIndexUses = entries.filter((entry) => /USING COVERING INDEX/i.test(entry.detail));
    const tempSortUses = entries.filter((entry) => /USE TEMP B-TREE/i.test(entry.detail));
    const firstPageKeys = ['net', 'count', 'recent', 'facts'];
    const firstPageEntries = paginationEntries.filter((entry) => firstPageKeys.includes(entry.key));
    const firstPageBareScans = firstPageEntries.filter((entry) => isBareTableScan(entry.detail));
    const firstPageNonCoveringIndexScans = paginationEntries.filter((entry) =>
      isOrderedIndexScan(entry.detail) && !/USING COVERING INDEX/i.test(entry.detail));
    const conclusion = [
      `Across ${PAGINATION_PLAN_KEYS.length} statsQueryPlan pagination plan families, `
        + `${paginationBareTableScans.length} bare table scan(s) (SCAN <table> without an index) were found.`,
      `First-page ordered queries use SCAN ... USING INDEX (index-order scans, bounded by LIMIT): `
        + `${paginationOrderedIndexScans.map((entry) => `${entry.key}: ${entry.detail}`).join('; ') || 'none'}.`,
      `Continuation/filtered queries use ${paginationIndexSearches.length} SEARCH plan line(s) on stats_net/stats_count/stats_recent/facts_time/facts_session_time ranges.`,
      coveringIndexUses.length === 0
        ? 'No plan line uses USING COVERING INDEX (all paginated first-page SELECT * statements still fetch table columns after the index scan).'
        : `Covering index plan lines: ${coveringIndexUses.map((entry) => `${entry.key}: ${entry.detail}`).join('; ')}.`,
      tempSortUses.length === 0
        ? 'No plan line uses USE TEMP B-TREE for ORDER BY.'
        : `Temporary B-tree sort plan lines: ${tempSortUses.map((entry) => `${entry.key}: ${entry.detail}`).join('; ')}.`,
      `Supplemental page-path check: SELECT meter_versions FROM session_stats is a bare full-table scan (${supplementalPage.meterVersions.join('; ')}); it is not one of the paginated list statements in statsQueryPlan.`,
    ].join(' ');
    return {
      source: 'dist/store/workers/stats-queries.mjs#statsQueryPlan(db) and supplemental EXPLAIN QUERY PLAN on the seeded SQLite database (read-only DatabaseSync connection)',
      plans,
      assessment: {
        paginationPlanKeys: PAGINATION_PLAN_KEYS,
        paginationBareTableScans,
        firstPageBareTableScans: firstPageBareScans,
        paginationOrderedIndexScans,
        firstPageNonCoveringIndexScans,
        paginationIndexSearches,
        coveringIndexUses,
        tempSortUses,
        conclusion,
      },
      supplementalPage: {
        ...supplementalPage,
        assessment: {
          meterVersionsBareTableScan: supplementalPage.meterVersions.some(isBareTableScan),
          topSessionsOrderedIndexScan: supplementalPage.topSessions.some(isOrderedIndexScan),
        },
      },
    };
  } finally {
    db.close();
  }
}

function buildScenarios(options) {
  const base = Math.floor(options.facts / options.sessions);
  const remainder = options.facts % options.sessions;
  const rangeStartOrdinal = Math.floor(options.facts * RANGE_START_FRACTION);
  const rangeFrom = TIMESTAMP_BASE + rangeStartOrdinal * TIMESTAMP_STEP_MS;
  const rangeTo = rangeFrom + (RANGE_WINDOW_FACTS - 1) * TIMESTAMP_STEP_MS;
  const factsInRange = Math.max(0, Math.min(options.facts, rangeStartOrdinal + RANGE_WINDOW_FACTS) - rangeStartOrdinal);
  const selectedIndex = Math.min(options.sessions - 1, Math.floor(options.sessions * 0.6));
  const selectedCount = factsPerSessionAt(selectedIndex, base, remainder);
  const selectedBefore = factsBefore(selectedIndex, base, remainder);
  const sessionFrom = selectedCount > 0 ? TIMESTAMP_BASE + selectedBefore * TIMESTAMP_STEP_MS : undefined;
  const sessionTo = selectedCount > 0
    ? sessionFrom + (selectedCount - 1) * TIMESTAMP_STEP_MS
    : undefined;
  const sessionId = sessionIdAt(selectedIndex);

  const defs = [
    {
      name: 'page',
      request: { contractVersion: 1, kind: 'page', limit: PAGE_LIMIT },
    },
    {
      name: 'sessionsNet',
      request: { contractVersion: 1, kind: 'sessions', sort: 'net', limit: SESSION_LIMIT },
    },
    {
      name: 'sessionsCount',
      request: { contractVersion: 1, kind: 'sessions', sort: 'count', limit: SESSION_LIMIT },
    },
    {
      name: 'sessionsRecent',
      request: { contractVersion: 1, kind: 'sessions', sort: 'recent', limit: SESSION_LIMIT },
    },
    {
      name: 'factsRange',
      request: {
        contractVersion: 1, kind: 'facts', from: rangeFrom, to: rangeTo, limit: FACTS_LIMIT,
      },
    },
    {
      name: 'factsBySession',
      request: {
        contractVersion: 1,
        kind: 'facts',
        sessionId,
        ...(sessionFrom === undefined ? {} : { from: sessionFrom, to: sessionTo }),
        limit: FACTS_LIMIT,
      },
    },
  ];
  const expectedRows = {
    page: Math.min(PAGE_LIMIT, options.sessions),
    sessionsNet: Math.min(SESSION_LIMIT, options.sessions),
    sessionsCount: Math.min(SESSION_LIMIT, options.sessions),
    sessionsRecent: Math.min(SESSION_LIMIT, options.sessions),
    factsRange: Math.min(FACTS_LIMIT, factsInRange),
    factsBySession: Math.min(FACTS_LIMIT, selectedCount),
  };
  return {
    defs,
    expectedRows,
    shape: {
      sessions: options.sessions,
      factsRequested: options.facts,
      perSession: {
        base: base,
        remainder: remainder,
        min: base,
        max: base + (remainder > 0 ? 1 : 0),
      },
      factsPerSession: options.facts === 0 ? '0 for every session' : `${base}${remainder > 0 ? ` (+1 for first ${remainder} sessions)` : ' for every session'}`,
      idFormats: {
        sessionId: 'sess-<six-digit 1-based index>',
        logIdentity: 'log-bench-<sessionId>',
        compactionId: 'strata:bench:<sessionId>:<zero-based fact index within session>',
      },
      factShape: {
        kind: 'compress',
        meterVersion: METER_VERSION,
        endSeq: 'startSeq + 1',
        startSeq: '1 + 2 * factIndexWithinSession',
        grossTokens: `${GROSS_BASE} + ((sessionIndex * 131 + factIndex * 977) % ${GROSS_MOD})`,
        summaryTokens: `${SUMMARY_BASE} + ((sessionIndex * 67 + factIndex * 211) % ${SUMMARY_MOD})`,
        netTokens: 'grossTokens - summaryTokens (always computable; gross > summary)',
        recordedAt: 'completedAt',
        completedAt: `${TIMESTAMP_BASE} + globalFactOrdinal * ${TIMESTAMP_STEP_MS}`,
        globalFactOrdinal: 'facts are numbered 0..facts-1 in session order (first session first)',
        timestampRange: options.facts === 0 ? null : {
          from: TIMESTAMP_BASE,
          to: TIMESTAMP_BASE + (options.facts - 1) * TIMESTAMP_STEP_MS,
        },
      },
      queries: {
        page: { limit: PAGE_LIMIT },
        sessionsTop: { sort: ['net', 'count', 'recent'], limit: SESSION_LIMIT },
        factsRange: {
          from: rangeFrom, to: rangeTo, limit: FACTS_LIMIT,
          startOrdinal: rangeStartOrdinal,
          factsInWindow: factsInRange,
          expectedRows: expectedRows.factsRange,
          note: '1000-second window beginning at the 25% ordinal of the seeded fact timeline',
        },
        factsBySession: {
          sessionIndex: selectedIndex,
          sessionId,
          from: sessionFrom ?? null,
          to: sessionTo ?? null,
          limit: FACTS_LIMIT,
          initialFactsForSession: selectedCount,
          expectedRows: expectedRows.factsBySession,
        },
      },
    },
  };
}

function rowCountOf(response) {
  if (response.kind === 'facts') return response.facts.length;
  return response.sessions.length;
}

function assertReadyResponse(def, response, expectedRows) {
  if (!response || response.contractVersion !== 1 || response.status !== 'ok'
    || response.availability !== 'ready' || response.kind !== def.request.kind || response.unavailable !== null) {
    const state = response && typeof response === 'object'
      ? `status=${response.status} availability=${response.availability} kind=${response.kind} unavailable=${JSON.stringify(response.unavailable ?? null)} error=${JSON.stringify(response.error ?? null)}`
      : String(response);
    throw new Error(`unexpected stats response for ${def.name}: ${state}`);
  }
  const rows = rowCountOf(response);
  const limit = def.request.limit ?? 20;
  if (rows > limit) throw new Error(`stats response for ${def.name} returned ${rows} rows, above limit ${limit}`);
  if (expectedRows !== null && expectedRows !== undefined && rows !== expectedRows) {
    throw new Error(`stats response for ${def.name} returned ${rows} rows, expected ${expectedRows}`);
  }
  if (def.name === 'page' && !response.rollup) throw new Error('ready page response has no rollup');
  return rows;
}

function verifySeededPage(response, scenarios, options, seed) {
  const expectedRows = scenarios.expectedRows.page;
  assertReadyResponse(scenarios.defs.find((def) => def.name === 'page'), response, expectedRows);
  const expectedRollup = {
    coveredCount: options.sessions,
    pendingCount: 0,
    failedCount: 0,
    unavailableCount: 0,
    compressCount: options.facts,
    computableCount: options.facts,
    incompleteCount: 0,
    grossSum: options.facts > 0 ? seed.totals.grossSum : null,
    summarySum: options.facts > 0 ? seed.totals.summarySum : null,
    netSum: options.facts > 0 ? seed.totals.netSum : null,
    lastCompletedAt: options.facts > 0
      ? TIMESTAMP_BASE + (options.facts - 1) * TIMESTAMP_STEP_MS
      : null,
  };
  const mismatches = [];
  for (const [key, expected] of Object.entries(expectedRollup)) {
    if (response.rollup[key] !== expected) {
      mismatches.push(`${key}: actual=${response.rollup[key]} expected=${expected}`);
    }
  }
  if (mismatches.length > 0) {
    throw new Error(`seeded stats page rollup mismatch: ${mismatches.join('; ')}`);
  }
  const expectedMeterVersions = options.facts > 0 ? [METER_VERSION] : [];
  if (JSON.stringify(response.meterVersions) !== JSON.stringify(expectedMeterVersions)) {
    throw new Error(`seeded stats page meterVersions mismatch: ${JSON.stringify(response.meterVersions)}`);
  }
  return {
    expectedRollup,
    actualRollup: response.rollup,
    expectedRows,
    rowsReturned: response.sessions.length,
    meterVersions: response.meterVersions,
    dataVersion: response.dataVersion,
    matched: true,
  };
}

async function runReadPhase({
  service,
  defs,
  expectedRows = null,
  samples,
  warmup,
  guard,
  phaseLabel,
  timeoutMs,
  collectRecords = false,
}) {
  const latencies = Object.fromEntries(defs.map((def) => [def.name, []]));
  const rowValues = Object.fromEntries(defs.map((def) => [def.name, new Set()]));
  const records = [];
  const readOne = async (def, phase) => {
    guard.check(phase);
    const start = performance.now();
    const response = await readWithDeadline(service, def.request, timeoutMs);
    const end = performance.now();
    const expected = expectedRows ? expectedRows[def.name] : null;
    const rows = assertReadyResponse(def, response, expected);
    latencies[def.name].push(end - start);
    rowValues[def.name].add(rows);
    if (collectRecords) {
      records.push({ scenario: def.name, startMs: start, endMs: end, latencyMs: end - start, rows });
    }
  };

  for (let round = 0; round < warmup; round++) {
    for (const def of defs) await readOne(def, `${phaseLabel}:warmup`);
  }
  for (let sample = 0; sample < samples; sample++) {
    for (const def of defs) await readOne(def, `${phaseLabel}:sample`);
  }

  const scenarioReports = {};
  for (const def of defs) {
    const values = [...rowValues[def.name]];
    scenarioReports[def.name] = {
      request: def.request,
      rowsExpected: expectedRows ? expectedRows[def.name] : null,
      rowsPerRead: values.length === 1 ? values[0] : values.sort((a, b) => a - b),
      latencyMs: summarize(latencies[def.name], { includeSamples: true }),
    };
  }
  return {
    summary: {
      samplesPerScenario: samples,
      warmupRounds: warmup,
      percentileMethod: PERCENTILE_METHOD,
      scenarios: scenarioReports,
    },
    records,
  };
}

function parseColdOutput(stdout) {
  for (const line of String(stdout).split(/\r?\n/)) {
    if (line.startsWith(COLD_PREFIX)) {
      try {
        return JSON.parse(line.slice(COLD_PREFIX.length));
      } catch {
        return null;
      }
    }
  }
  return null;
}

function coldRequest(kind, from, to) {
  if (kind === 'page') return { contractVersion: 1, kind: 'page', limit: PAGE_LIMIT };
  if (kind === 'sessions') {
    return { contractVersion: 1, kind: 'sessions', sort: 'net', limit: SESSION_LIMIT };
  }
  if (kind === 'facts') {
    return {
      contractVersion: 1,
      kind: 'facts',
      limit: FACTS_LIMIT,
      ...(from === null ? {} : { from }),
      ...(to === null ? {} : { to }),
    };
  }
  throw new UsageError(`unknown cold kind: ${kind}`);
}

async function runInternalCold(cli) {
  const started = performance.now();
  let store = null;
  try {
    const request = coldRequest(cli.coldKind, cli.coldFrom, cli.coldTo);
    const envTimeout = Number(process.env.STRATA_BENCH_OP_TIMEOUT_MS);
    const opTimeoutMs = Number.isSafeInteger(envTimeout) && envTimeout >= 100
      ? envTimeout
      : DEFAULT_OPTIONS.opTimeoutMs;
    const openStart = performance.now();
    store = await openStore({ dbPath: cli.dbPath, readWorkers: 1 });
    const openMs = performance.now() - openStart;
    const service = new StatsReadService(store);
    const readStart = performance.now();
    const response = await readWithDeadline(service, request, opTimeoutMs);
    const firstReadMs = performance.now() - readStart;
    if (!response || response.status !== 'ok' || response.availability !== 'ready'
      || response.kind !== request.kind || response.unavailable !== null) {
      throw new Error(`cold read was not ready: status=${response?.status} availability=${response?.availability} kind=${response?.kind} unavailable=${JSON.stringify(response?.unavailable ?? null)}`);
    }
    const rowCount = response.kind === 'facts' ? response.facts.length : response.sessions.length;
    const closeStart = performance.now();
    await store.close();
    store = null;
    const closeMs = performance.now() - closeStart;
    const totalChildMs = performance.now() - started;
    process.stdout.write(`${COLD_PREFIX}${JSON.stringify({
      ok: true,
      kind: cli.coldKind,
      openMs: round(openMs),
      firstReadMs: round(firstReadMs),
      openPlusReadMs: round(openMs + firstReadMs),
      closeMs: round(closeMs),
      totalChildMs: round(totalChildMs),
      rowCount,
      dataVersion: response.dataVersion,
    })}\n`);
  } catch (error) {
    try {
      await store?.close();
    } catch {
      // The original error wins.
    }
    process.stdout.write(`${COLD_PREFIX}${JSON.stringify({
      ok: false,
      kind: cli.coldKind,
      error: errorMessage(error),
      totalChildMs: round(performance.now() - started),
    })}\n`);
    process.exitCode = 1;
  }
}

async function runColdPhase({ dbPath, options, scenarios, guard }) {
  if (options.coldSamples === 0) {
    return { skipped: true, reason: '--cold-samples 0', kinds: {} };
  }
  const common = {
    definition: 'Each sample is a fresh Node child process that opens a new StoreClient (one writer + one reader Worker) and issues its first StatsReadService read. wallMs = parent spawnSync wall through child exit (includes Node startup/imports and close); openPlusReadMs = openStore + first read inside the child, excluding outer process startup and close.',
    sampleCountPerKind: options.coldSamples,
    percentileMethod: PERCENTILE_METHOD,
  };
  const kinds = {};
  const definitions = [
    {
      kind: 'page',
      request: scenarios.defs.find((def) => def.name === 'page').request,
      from: null,
      to: null,
    },
    {
      kind: 'sessions',
      request: scenarios.defs.find((def) => def.name === 'sessionsNet').request,
      from: null,
      to: null,
    },
    {
      kind: 'facts',
      request: scenarios.defs.find((def) => def.name === 'factsRange').request,
      from: scenarios.defs.find((def) => def.name === 'factsRange').request.from,
      to: scenarios.defs.find((def) => def.name === 'factsRange').request.to,
    },
  ];
  for (const item of definitions) {
    const runs = [];
    for (let sample = 0; sample < options.coldSamples; sample++) {
      guard.check(`cold:${item.kind}`);
      const remaining = guard.remainingMs();
      if (remaining < 250) {
        throw new ResourceLimitError(`overall time budget left only ${Math.round(remaining)} ms before cold:${item.kind} sample ${sample + 1}`, {
          stage: `cold:${item.kind}`,
        });
      }
      const childTimeoutMs = Math.min(options.coldTimeoutSec * 1000, remaining);
      const args = [
        SCRIPT_PATH,
        '--internal-cold',
        dbPath,
        item.kind,
        item.from === null || item.from === undefined ? '' : String(item.from),
        item.to === null || item.to === undefined ? '' : String(item.to),
      ];
      const started = performance.now();
      const result = spawnSync(process.execPath, args, {
        encoding: 'utf8',
        timeout: Math.max(1, Math.floor(childTimeoutMs)),
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
        env: { ...process.env, STRATA_BENCH_OP_TIMEOUT_MS: String(options.opTimeoutMs) },
      });
      const wallMs = performance.now() - started;
      if (result.error) {
        if (result.error.code === 'ETIMEDOUT') {
          throw new Error(`cold child (${item.kind}) timed out after ${Math.round(childTimeoutMs)} ms`);
        }
        throw new Error(`cold child (${item.kind}) failed: ${result.error.message}`);
      }
      const parsed = parseColdOutput(result.stdout);
      if (result.status !== 0 || !parsed?.ok) {
        const detail = parsed?.error ?? (String(result.stderr ?? '').trim().slice(-1000) || 'no child diagnostic');
        throw new Error(`cold child (${item.kind}) exit=${result.status} signal=${result.signal}: ${detail}`);
      }
      runs.push({
        wallMs: round(wallMs),
        openMs: parsed.openMs,
        firstReadMs: parsed.firstReadMs,
        openPlusReadMs: parsed.openPlusReadMs,
        closeMs: parsed.closeMs,
        childTotalMs: parsed.totalChildMs,
        rows: parsed.rowCount,
        dataVersion: parsed.dataVersion,
      });
      guard.check(`cold:${item.kind}:after`);
    }
    const pick = (key) => runs.map((run) => run[key]);
    kinds[item.kind] = {
      request: item.request,
      runs,
      wallMs: summarize(pick('wallMs'), { includeSamples: false }),
      openMs: summarize(pick('openMs'), { includeSamples: false }),
      firstReadMs: summarize(pick('firstReadMs'), { includeSamples: false }),
      openPlusReadMs: summarize(pick('openPlusReadMs'), { includeSamples: false }),
      closeMs: summarize(pick('closeMs'), { includeSamples: false }),
      childTotalMs: summarize(pick('childTotalMs'), { includeSamples: false }),
      rowCounts: [...new Set(pick('rows'))],
    };
  }
  return { ...common, skipped: false, kinds };
}

async function runConcurrentPhase({
  repo,
  service,
  defs,
  options,
  guard,
  scenarios,
  idleSummary,
}) {
  const base = scenarios.shape.perSession.base;
  const remainder = scenarios.shape.perSession.remainder;
  const writerCount = Math.min(options.writeSessions, options.sessions);
  const states = [];
  for (let k = 0; k < writerCount; k++) {
    const sessionIndex = options.sessions - writerCount + k;
    const count = factsPerSessionAt(sessionIndex, base, remainder);
    const sessionId = sessionIdAt(sessionIndex);
    states.push({
      sessionIndex,
      sessionId,
      logIdentity: `log-bench-${sessionId}`,
      targetSeq: count,
      nextFactIndex: count,
      successfulBatches: 0,
    });
  }

  let nextOrdinal = options.facts;
  const writeStats = {
    batchesStarted: 0,
    batchesCompleted: 0,
    factsInserted: 0,
    failures: 0,
    error: null,
    commitLatenciesMs: [],
    ops: [],
    commitIntervals: [],
    appended: { grossSum: 0, summarySum: 0, netSum: 0 },
  };
  let stop = false;
  let signalFirstCommit;
  let firstCommitSignaled = false;
  const firstCommitStarted = new Promise((resolvePromise) => { signalFirstCommit = resolvePromise; });
  const writeWindowStart = performance.now();

  const background = (async () => {
    let cursor = 0;
    while (!stop) {
      const state = states[cursor % states.length];
      cursor++;
      const batchFacts = options.writeBatchFacts;
      const targetSeq = state.targetSeq + batchFacts;
      const logIdentity = state.logIdentity;
      const made = makeFacts(state.sessionIndex, state.nextFactIndex, batchFacts, nextOrdinal);
      nextOrdinal += batchFacts;
      try {
        guard.check('background-write');
        writeStats.batchesStarted++;
        const now = Date.now();
        const registerStart = performance.now();
        await withTimeout(
          repo.registerSource({ sessionId: state.sessionId, logIdentity, targetSeq, now }),
          options.opTimeoutMs,
          `background.registerSource(${state.sessionId})`,
        );
        const registerEnd = performance.now();
        writeStats.ops.push({ op: 'registerSource', start: registerStart, end: registerEnd });

        const claimStart = performance.now();
        const lease = await withTimeout(
          repo.claim({
            sessionId: state.sessionId,
            owner: 'bench-background-writer',
            now,
            leaseMs: BACKGROUND_LEASE_MS,
          }),
          options.opTimeoutMs,
          `background.claim(${state.sessionId})`,
        );
        const claimEnd = performance.now();
        writeStats.ops.push({ op: 'claim', start: claimStart, end: claimEnd });
        if (!lease) throw new Error(`background writer lease unavailable for ${state.sessionId}`);

        if (!firstCommitSignaled) {
          firstCommitSignaled = true;
          signalFirstCommit();
        }

        const commitStart = performance.now();
        const result = await withTimeout(
          repo.commitBatch({
            lease: { sessionId: lease.sessionId, owner: lease.owner, epoch: lease.epoch },
            now: Math.max(now, Date.now()),
            baseline: lease.baseline,
            mode: 'append',
            logIdentity,
            targetSeq,
            coveredSeq: targetSeq,
            readOffset: targetSeq + 1,
            indexerVersion: 1,
            facts: made.facts,
            open: [],
            outcome: { status: 'ready' },
          }),
          options.opTimeoutMs,
          `background.commitBatch(${state.sessionId})`,
        );
        const commitEnd = performance.now();
        writeStats.ops.push({ op: 'commitBatch', start: commitStart, end: commitEnd });
        writeStats.commitIntervals.push({ start: commitStart, end: commitEnd });
        if (!result.applied || result.factsInserted !== batchFacts) {
          throw new Error(`background commit verification failed for ${state.sessionId}: inserted ${result.factsInserted}, expected ${batchFacts}`);
        }
        state.targetSeq = targetSeq;
        state.nextFactIndex += batchFacts;
        state.successfulBatches++;
        writeStats.batchesCompleted++;
        writeStats.factsInserted += result.factsInserted;
        writeStats.commitLatenciesMs.push(commitEnd - commitStart);
        writeStats.appended.grossSum += made.grossSum;
        writeStats.appended.summarySum += made.summarySum;
        writeStats.appended.netSum += made.netSum;
      } catch (error) {
        writeStats.failures++;
        writeStats.error = errorMessage(error);
        stop = true;
        break;
      }
    }
  })();

  await Promise.race([firstCommitStarted, background]);
  if (writeStats.error) throw new Error(`background write failed before reads: ${writeStats.error}`);

  let readResult = null;
  let readError = null;
  try {
    readResult = await runReadPhase({
      service,
      defs,
      expectedRows: null,
      samples: options.writeSamples,
      warmup: 0,
      guard,
      phaseLabel: 'concurrent-read',
      timeoutMs: options.opTimeoutMs,
      collectRecords: true,
    });
  } catch (error) {
    readError = error;
  }
  stop = true;
  await background;
  const writeWindowEnd = performance.now();
  if (readError) throw readError;
  if (writeStats.error) throw new Error(`background write failed: ${writeStats.error}`);

  const records = readResult.records;
  const intersects = (range, intervals) =>
    intervals.some((interval) => interval.start < range.endMs && interval.end > range.startMs);
  const readStart = Math.min(...records.map((record) => record.startMs));
  const readEnd = Math.max(...records.map((record) => record.endMs));
  const overlap = {
    readSamples: records.length,
    readSamplesOverlappingAnyWriteOp: records.filter((record) => intersects(record, writeStats.ops)).length,
    readSamplesOverlappingCommitBatch: records.filter((record) => intersects(record, writeStats.commitIntervals)).length,
    readWindowMs: round(readEnd - readStart),
    writeWindowMs: round(writeWindowEnd - writeWindowStart),
    writeOpsRecorded: writeStats.ops.length,
    commitBatchIntervalsRecorded: writeStats.commitIntervals.length,
  };
  if (overlap.readSamplesOverlappingCommitBatch === 0) {
    throw new Error('no read sample overlapped a real commitBatch interval; concurrent-write measurement is invalid');
  }

  const comparison = {};
  for (const def of defs) {
    const idle = idleSummary.scenarios[def.name].latencyMs;
    const busy = readResult.summary.scenarios[def.name].latencyMs;
    const deltaMs = {};
    const relativeIncreasePct = {};
    for (const percentile of ['p50', 'p95', 'p99']) {
      deltaMs[percentile] = round(busy[percentile] - idle[percentile]);
      relativeIncreasePct[percentile] = idle[percentile] > 0
        ? round(((busy[percentile] - idle[percentile]) / idle[percentile]) * 100, 2)
        : null;
    }
    comparison[def.name] = {
      idle: { p50: idle.p50, p95: idle.p95, p99: idle.p99 },
      busy: { p50: busy.p50, p95: busy.p95, p99: busy.p99 },
      deltaMs,
      relativeIncreasePct,
    };
  }

  const writes = {
    writerSessions: states.map((state) => state.sessionId),
    writerSessionCount: states.length,
    factsPerBatch: options.writeBatchFacts,
    batchesStarted: writeStats.batchesStarted,
    batchesCompleted: writeStats.batchesCompleted,
    factsInserted: writeStats.factsInserted,
    failures: writeStats.failures,
    appendsUseMode: 'append',
    writeWindowMs: round(writeWindowEnd - writeWindowStart),
    throughputBatchesPerSec: round(writeStats.batchesCompleted / ((writeWindowEnd - writeWindowStart) / 1000)),
    commitBatchLatencyMs: summarize(writeStats.commitLatenciesMs, { includeSamples: true }),
    appendedTotals: { ...writeStats.appended },
    overlap,
  };
  return {
    writes,
    reads: {
      samplesPerScenario: options.writeSamples,
      warmupRounds: 0,
      percentileMethod: PERCENTILE_METHOD,
      scenarios: readResult.summary.scenarios,
    },
    comparison,
    appendedTotals: { ...writeStats.appended },
  };
}

function validateOutPath(out, scriptPath) {
  const evidenceRoot = resolve(dirname(scriptPath), '..', 'evidence');
  const tempRoot = resolve(tmpdir());
  const target = resolve(out);
  const isInside = (parent, child) => {
    const rel = relative(parent, child);
    if (rel === '') return true;
    const normalized = process.platform === 'win32' ? rel.toLowerCase() : rel;
    return normalized !== '' && !normalized.startsWith('..') && !isAbsolute(rel);
  };
  if (!isInside(tempRoot, target) && !isInside(evidenceRoot, target)) {
    throw new UsageError(`--out must be under the OS temp directory (${tempRoot}) or project evidence directory (${evidenceRoot}); got ${target}`);
  }
  return target;
}

function printHumanSummary(report) {
  const lines = [];
  lines.push('=== SQLite single-store benchmark ===');
  lines.push(`status: ${report.status}${report.failure ? ` (${report.failure.kind}: ${report.failure.message})` : ''}`);
  lines.push(`duration: ${(report.durationMs / 1000).toFixed(3)} s`);
  if (report.evidencePath) lines.push(`evidence: ${report.evidencePath}`);
  if (report.environment) {
    const machine = report.environment.machine;
    const runtime = report.environment.runtime;
    lines.push(`machine: ${machine.cpuModel ?? 'unknown CPU'} | ${machine.logicalCpus} logical CPUs | ${(machine.totalMemoryBytes / (1024 ** 3)).toFixed(2)} GiB RAM | ${machine.osType} ${machine.osVersion ?? machine.osRelease} (${machine.platform}/${machine.arch})`);
    lines.push(`runtime: Node ${runtime.node} | SQLite ${runtime.sqlite} | V8 ${runtime.v8}`);
  }
  if (report.dataset) {
    const shape = report.dataset.shape;
    lines.push(`dataset requested: ${shape.sessions} sessions / ${shape.factsRequested} facts | per-session facts: ${shape.factsPerSession}`);
    const verification = report.dataset.verification;
    if (verification) {
      lines.push(`dataset verified: session_stats=${verification.sessions} compaction_fact=${verification.facts} ready_sources=${verification.readySources} | stats page rollup covered=${verification.statsPage?.actualRollup?.coveredCount} compress=${verification.statsPage?.actualRollup?.compressCount} net=${verification.statsPage?.actualRollup?.netSum}`);
    }
  }
  if (report.seeding) {
    const timing = report.seeding.timing;
    const commit = timing.commitBatchLatencyMs;
    lines.push(`seed: total=${formatMs(timing.totalMs)} (registerSource=${formatMs(timing.registerSourceMs)}, claim=${formatMs(timing.claimMs)}, commitBatch=${formatMs(timing.commitBatchMs)}) | ${report.seeding.batches} batches / ${report.seeding.factsCommitted} facts | commit p50=${formatMs(commit.p50)} p95=${formatMs(commit.p95)} p99=${formatMs(commit.p99)} (n=${commit.count})`);
  }
  if (report.storage?.afterSeed) {
    const s = report.storage.afterSeed;
    lines.push(`storage while open after seed: db=${formatMiB(s.dbBytes)} (${s.dbBytes} B) wal=${formatMiB(s.walBytes)} (${s.walBytes} B) shm=${formatMiB(s.shmBytes)} (${s.shmBytes} B) | page_size=${s.pragmas?.pageSize} page_count=${s.pragmas?.pageCount} journal=${s.pragmas?.journalMode}`);
  }
  if (report.storage?.afterClose) {
    const s = report.storage.afterClose;
    lines.push(`storage after close: db=${formatMiB(s.dbBytes)} (${s.dbBytes} B) wal=${formatMiB(s.walBytes)} (${s.walBytes} B) shm=${formatMiB(s.shmBytes)} (${s.shmBytes} B)`);
  }
  if (report.explain) {
    lines.push('EXPLAIN QUERY PLAN (real SQLite plans):');
    lines.push(`  ${report.explain.assessment.conclusion}`);
    lines.push(`  supplemental page meterVersions: ${report.explain.supplementalPage.meterVersions.join('; ')}`);
    lines.push(`  supplemental page topSessions: ${report.explain.supplementalPage.topSessions.join('; ')}`);
  }
  if (report.hot) {
    lines.push(`hot cached reads idle (n=${report.hot.samplesPerScenario}/scenario, ${report.hot.percentileMethod}):`);
    for (const [name, scenario] of Object.entries(report.hot.scenarios)) {
      const lat = scenario.latencyMs;
      lines.push(`  ${name.padEnd(16)} rows=${JSON.stringify(scenario.rowsPerRead)} p50=${formatMs(lat.p50)} p95=${formatMs(lat.p95)} p99=${formatMs(lat.p99)}`);
    }
  }
  if (report.cold) {
    if (report.cold.skipped) {
      lines.push(`cold: skipped (${report.cold.reason})`);
    } else {
      lines.push(`cold start (fresh child process + new StoreClient; n=${report.cold.sampleCountPerKind}/kind):`);
      for (const [kind, item] of Object.entries(report.cold.kinds)) {
        lines.push(`  ${kind.padEnd(9)} wall p50=${formatMs(item.wallMs.p50)} p95=${formatMs(item.wallMs.p95)} p99=${formatMs(item.wallMs.p99)} | open p50=${formatMs(item.openMs.p50)} | firstRead p50=${formatMs(item.firstReadMs.p50)} p95=${formatMs(item.firstReadMs.p95)} | open+firstRead p50=${formatMs(item.openPlusReadMs.p50)}`);
      }
    }
  }
  if (report.concurrent) {
    const c = report.concurrent;
    const w = c.writes;
    const commit = w.commitBatchLatencyMs;
    lines.push(`concurrent background writes (real IndexRepository): ${w.batchesCompleted} batches / ${w.factsInserted} appended facts over ${formatMs(w.writeWindowMs)} (${w.throughputBatchesPerSec} batches/s) | ${w.writerSessionCount} writer session(s) x ${w.factsPerBatch} facts | commit p50=${formatMs(commit.p50)} p95=${formatMs(commit.p95)} p99=${formatMs(commit.p99)} failures=${w.failures}`);
    lines.push(`  overlap: read samples overlapping any pending write op=${w.overlap.readSamplesOverlappingAnyWriteOp}/${w.overlap.readSamples}; overlapping real commitBatch=${w.overlap.readSamplesOverlappingCommitBatch}/${w.overlap.readSamples}`);
    lines.push(`  reads idle -> busy (p50/p95/p99, ms) and relative increase:`);
    for (const [name, item] of Object.entries(c.comparison)) {
      const idle = item.idle;
      const busy = item.busy;
      const pct = item.relativeIncreasePct;
      lines.push(`    ${name.padEnd(16)} ${idle.p50}/${idle.p95}/${idle.p99} -> ${busy.p50}/${busy.p95}/${busy.p99} | delta ${item.deltaMs.p50}/${item.deltaMs.p95}/${item.deltaMs.p99} ms | ${formatPct(pct.p50)}/${formatPct(pct.p95)}/${formatPct(pct.p99)}`);
    }
    if (c.verification) {
      lines.push(`  final verification: DB sessions=${c.verification.db.sessions} facts=${c.verification.db.facts} ready_sources=${c.verification.db.readySources} | page rollup compress=${c.verification.rollup.compressCount} net=${c.verification.rollup.netSum} | matched=${c.verification.matched}`);
    }
  }
  if (report.memory) {
    lines.push(`memory: peak observed RSS=${formatMiB(report.memory.peakRssBytes)} (${report.memory.peakRssBytes} B, at ${report.memory.peakAt}), limit=${report.memory.maxRssLimitMb} MiB, resourceUsage.maxRSS=${report.memory.resourceUsageMaxRssKb ?? 'n/a'} KiB`);
  }
  if (report.cleanup) {
    lines.push(`cleanup: temp removed=${report.cleanup.removed}${report.cleanup.error ? ` error=${report.cleanup.error}` : ''}`);
  }
  if (report.limitations?.length) {
    lines.push('limitations:');
    for (const limitation of report.limitations) lines.push(`  - ${limitation}`);
  }
  process.stdout.write(`${lines.join('\n')}\n`);
}

function baseLimitations() {
  return [
    'Each invocation measures one dataset; 10x-sessions and 10x-facts are separate invocations (for example --sessions 100000 --facts 1000000, or --sessions 10000 --facts 1000000). A timeout or RSS guard failure is recorded as status=failed/resource-limit rather than reported as a completed measurement.',
    'Background writes are real IndexRepository appends into seeded sessions through one StoreClient writer Worker; concurrent means real read-Worker reads overlapping those write operations, not multiple writers or multiple OS processes.',
    'Hot read timings include Worker IPC, SQL execution and StatsReadService contract validation (zod); they exclude human display and network transport. StatsQueryRepository is directly sanity-checked, but the reported hot/cold/concurrent latency path is StatsReadService.',
    'All seeded facts are computable (gross/summary non-null, meterVersion=1, kind=compress, endSeq=startSeq+1); incomplete/null-token and multi-version cases are not represented in these distributions.',
    'The stats page path additionally scans session_stats for meter_versions (shown in supplementalPage), so page latency can grow with session count even though the paginated sessions/facts statements have no bare table scan.',
    'Cold wallMs includes fresh Node startup/imports and StoreClient close; openPlusReadMs excludes outer process startup and close. Cold children read the DB after background idle reads and before background writes; hot idle numbers are collected before cold children open the DB.',
    'Latency samples use nearest-rank percentiles; with small sample counts p99 is close to the observed maximum. Results are single-machine observations, not a service-level guarantee.',
  ];
}

async function runBenchmark(options, processStartedAt) {
  const report = {
    schemaVersion: 1,
    tool: 'bench-single-store',
    status: 'running',
    startedAt: new Date().toISOString(),
    finishedAt: null,
    durationMs: null,
    argv: process.argv.slice(2),
    options: { ...options, out: options.out === null ? null : resolve(options.out) },
    phase: 'init',
    environment: null,
    dataset: null,
    seeding: null,
    storage: { afterSeed: null, afterClose: null },
    rawRepositorySanity: null,
    explain: null,
    hot: null,
    cold: null,
    concurrent: null,
    memory: null,
    cleanup: null,
    failure: null,
    limitations: baseLimitations(),
  };

  let exitCode = 0;
  let guard = null;
  let workDir = null;
  let dbPath = null;
  let store = null;
  const state = { seededSessions: 0, seededFacts: 0 };

  try {
    if (options.out !== null) {
      report.evidencePath = validateOutPath(options.out, SCRIPT_PATH);
    }
    guard = new ResourceGuard(options, processStartedAt);
    report.environment = collectEnvironment();
    report.phase = 'temp';
    guard.check('init');
    workDir = mkdtempSync(join(tmpdir(), 'strata-bench-'));
    report.tempDir = workDir;
    dbPath = join(workDir, 'bench.sqlite3');
    report.phase = 'openStore';
    guard.check('openStore');
    store = await withTimeout(
      openStore({ dbPath, readWorkers: options.readWorkers }),
      options.opTimeoutMs,
      'openStore',
    );
    const repo = new IndexRepository(store);

    report.phase = 'seed';
    guard.check('seed');
    const seed = await seedDataset({
      repo,
      options,
      guard,
      state,
      onProgress: (progress) => {
        process.stderr.write(`[bench] seeded ${progress.seededSessions}/${progress.sessions} sessions, ${progress.seededFacts} facts in ${(progress.elapsedMs / 1000).toFixed(1)} s (rss ${formatMiB(progress.rssBytes)})\n`);
      },
    });
    report.seeding = seed;
    report.dataset = {
      shape: buildScenarios(options).shape,
      verification: null,
    };

    report.phase = 'verify-seeded';
    guard.check('verify-seeded');
    const dbCountsAfterSeed = collectDbCounts(dbPath);
    if (dbCountsAfterSeed.sessions !== options.sessions
      || dbCountsAfterSeed.facts !== options.facts
      || dbCountsAfterSeed.readySources !== options.sessions
      || dbCountsAfterSeed.sourceSessions !== options.sessions
      || dbCountsAfterSeed.rollup.readModelStale) {
      throw new Error(`seeded database verification failed: ${JSON.stringify(dbCountsAfterSeed)}`);
    }
    report.dataset.verification = { ...dbCountsAfterSeed, statsPage: null };
    report.storage.afterSeed = collectStorageWithPragmas(dbPath);
    report.explain = collectExplain(dbPath);

    const scenarios = buildScenarios(options);
    const service = new StatsReadService(store);
    const rawRepository = new StatsQueryRepository(store);
    const pageDef = scenarios.defs.find((def) => def.name === 'page');
    const initialPage = await readWithDeadline(service, pageDef.request, options.opTimeoutMs);
    report.dataset.verification.statsPage = verifySeededPage(initialPage, scenarios, options, seed);

    const rawPage = await withTimeout(
      rawRepository.page(PAGE_LIMIT),
      options.opTimeoutMs,
      'StatsQueryRepository.page',
    );
    const rawMatched = rawPage.rollup.coveredCount === initialPage.rollup.coveredCount
      && rawPage.rollup.compressCount === initialPage.rollup.compressCount
      && rawPage.rollup.netSum === initialPage.rollup.netSum
      && rawPage.sessions.length === initialPage.sessions.length;
    if (!rawMatched) throw new Error('StatsQueryRepository.page result differs from StatsReadService page result');
    report.rawRepositorySanity = {
      used: true,
      method: 'StatsQueryRepository.page(20) over the real StoreClient read Worker',
      revision: rawPage.revision,
      sessionsReturned: rawPage.sessions.length,
      rollup: rawPage.rollup,
      matchedStatsReadService: true,
    };

    report.phase = 'hot-idle';
    guard.check('hot-idle');
    const hot = await runReadPhase({
      service,
      defs: scenarios.defs,
      expectedRows: scenarios.expectedRows,
      samples: options.samples,
      warmup: options.warmup,
      guard,
      phaseLabel: 'hot-idle',
      timeoutMs: options.opTimeoutMs,
    });
    report.hot = hot.summary;

    report.phase = 'cold';
    guard.check('cold');
    report.cold = await runColdPhase({ dbPath, options, scenarios, guard });

    report.phase = 'concurrent';
    guard.check('concurrent');
    const concurrent = await runConcurrentPhase({
      repo,
      service,
      defs: scenarios.defs,
      options,
      guard,
      scenarios,
      idleSummary: report.hot,
    });
    report.concurrent = concurrent;

    report.phase = 'verify-final';
    guard.check('verify-final');
    const finalDb = collectDbCounts(dbPath);
    const finalPage = await readWithDeadline(service, pageDef.request, options.opTimeoutMs);
    assertReadyResponse(pageDef, finalPage, scenarios.expectedRows.page);
    const finalExpected = {
      sessions: options.sessions,
      facts: options.facts + concurrent.writes.factsInserted,
      grossSum: seed.totals.grossSum + concurrent.appendedTotals.grossSum,
      summarySum: seed.totals.summarySum + concurrent.appendedTotals.summarySum,
      netSum: seed.totals.netSum + concurrent.appendedTotals.netSum,
    };
    finalExpected.grossSum = finalExpected.facts > 0 ? finalExpected.grossSum : null;
    finalExpected.summarySum = finalExpected.facts > 0 ? finalExpected.summarySum : null;
    finalExpected.netSum = finalExpected.facts > 0 ? finalExpected.netSum : null;
    const finalMatched = finalDb.sessions === finalExpected.sessions
      && finalDb.facts === finalExpected.facts
      && finalDb.readySources === finalExpected.sessions
      && finalPage.rollup.coveredCount === finalExpected.sessions
      && finalPage.rollup.compressCount === finalExpected.facts
      && finalPage.rollup.grossSum === finalExpected.grossSum
      && finalPage.rollup.summarySum === finalExpected.summarySum
      && finalPage.rollup.netSum === finalExpected.netSum;
    report.concurrent.verification = {
      expected: finalExpected,
      db: finalDb,
      rollup: finalPage.rollup,
      matched: finalMatched,
    };
    if (!finalMatched) {
      throw new Error(`final verification failed after concurrent writes: ${JSON.stringify(report.concurrent.verification)}`);
    }

    report.status = 'ok';
  } catch (error) {
    report.status = 'failed';
    const resourceLimited = error instanceof ResourceLimitError;
    report.failure = {
      kind: resourceLimited ? 'resource-limit' : (error instanceof UsageError ? 'usage' : 'error'),
      ...errorDetails(error),
      phase: report.phase,
      state: { ...state },
      ...(resourceLimited ? { details: error.details } : {}),
    };
    exitCode = 1;
  } finally {
    if (store) {
      try {
        await withTimeout(store.close(), options.opTimeoutMs, 'store.close');
        store = null;
      } catch (error) {
        report.cleanupErrors = [...(report.cleanupErrors ?? []), `store.close: ${errorMessage(error)}`];
        exitCode = 1;
        if (report.status === 'ok') {
          report.status = 'failed';
          report.failure = { kind: 'error', ...errorDetails(error), phase: 'close' };
        }
      }
    }
    if (dbPath && existsSync(dirname(dbPath))) {
      try {
        report.storage.afterClose = collectStorageFiles(dbPath);
      } catch (error) {
        report.cleanupErrors = [...(report.cleanupErrors ?? []), `storage.afterClose: ${errorMessage(error)}`];
      }
    }
    if (workDir) {
      let removeError = null;
      try {
        rmSync(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      } catch (error) {
        removeError = errorMessage(error);
      }
      const removed = !existsSync(workDir);
      report.cleanup = { removed, ...(removeError ? { error: removeError } : {}) };
      if (!removed) {
        exitCode = 1;
        if (report.status === 'ok') {
          report.status = 'failed';
          report.failure = {
            kind: 'error',
            name: 'CleanupError',
            message: removeError ?? 'temporary directory still exists after cleanup',
            phase: 'cleanup',
          };
        }
      }
    }
    if (guard) {
      const current = process.memoryUsage();
      guard.sampleRss('final');
      const resourceUsage = process.resourceUsage();
      report.memory = {
        maxRssLimitMb: options.maxRssMb,
        peakRssBytes: guard.peakRssBytes,
        peakAt: guard.peakAt,
        finalRssBytes: current.rss,
        heapUsedBytes: current.heapUsed,
        heapTotalBytes: current.heapTotal,
        externalBytes: current.external,
        resourceUsageMaxRssKb: resourceUsage.maxRSS ?? null,
      };
    }
    report.finishedAt = new Date().toISOString();
    report.durationMs = round(performance.now() - processStartedAt);
    report.phase = 'done';
  }

  if (options.out !== null && report.evidencePath) {
    try {
      const outPath = report.evidencePath;
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
      report.evidencePath = outPath;
    } catch (error) {
      process.stderr.write(`[bench] failed to write --out evidence: ${errorMessage(error)}\n`);
      exitCode = 1;
    }
  }

  printHumanSummary(report);
  return exitCode;
}

async function main() {
  const processStartedAt = performance.now();
  let cli;
  try {
    cli = parseCli(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${errorMessage(error)}\n\n${USAGE}`);
    return 2;
  }
  if (cli.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (cli.internalCold) {
    await runInternalCold(cli);
    return process.exitCode ?? 0;
  }
  return runBenchmark(cli, processStartedAt);
}

main().then((code) => {
  process.exitCode = code;
}).catch((error) => {
  process.stderr.write(`[bench] fatal: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exitCode = 2;
});
