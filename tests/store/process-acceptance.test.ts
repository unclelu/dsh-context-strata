/**
 * 真实进程级验收：真实 Node OS 子进程运行构建后的 StoreClient、只读/写 Worker、
 * SQLite、IndexRepository 与 IndexCoordinator；父测试进程不替代持久层。
 *
 * 日志源是确定性的进程内 MemoryLog（测试专用的 SessionLogPersistence 端口实现），
 * 以便精确落在 read 后、commitBatch 调用前、真实提交后回执前与定时 kill。
 * 不在项目外落盘、不访问共享盘、不提交；临时目录在 tmpdir 本地且退出清理。
 */
import { fork, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { IndexRepository } from '../../src/store/index-repository.js';
import { COMPRESSION_INDEXER_VERSION } from '../../src/core/compression-log.js';
import { assertLocalStorePath, openStore } from '../../src/store/store-client.js';
import { StoreFailureError } from '../../src/store/worker-protocol.js';
import type { StoreClient } from '../../src/store/store-client.js';
import type {
  FactCandidate,
  IndexRollup,
  SessionStats,
  SourceRecord,
} from '../../src/store/index-repository.js';

const projectRoot = fileURLToPath(new URL('../../', import.meta.url));
const fixture = (name: string): string => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const crashScript = fixture('crash-index-child.mjs');
const multiScript = fixture('multiproc-index-child.mjs');

const dirs: string[] = [];
const stores: StoreClient[] = [];
const activeChildren = new Set<ChildProcess>();
const childExits = new Map<ChildProcess, Promise<unknown>>();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

afterEach(async () => {
  const live = [...activeChildren];
  for (const child of live) {
    try { child.kill('SIGKILL'); } catch { /* already gone */ }
  }
  await Promise.all(live.map(async (child) => {
    const exited = childExits.get(child);
    if (exited) await withTimeout(exited, 3_000, 'child cleanup').catch(() => undefined);
  }));
  activeChildren.clear();
  for (const store of stores.splice(0).reverse()) {
    await store.close().catch(() => undefined);
  }
  for (const dir of dirs.splice(0).reverse()) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  }
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'strata-process-'));
  dirs.push(dir);
  return dir;
}

async function openParentStore(dbPath: string, readWorkers = 1): Promise<StoreClient> {
  const store = await openStore({ dbPath, readWorkers, readWatchIntervalMs: 5 });
  stores.push(store);
  return store;
}

type RunResult = {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  pid: number;
  timedOut: boolean;
  durationMs: number;
};

/** 同步等待真实 Node 子进程退出；超时才 SIGKILL，返回真实退出码与输出。 */
async function runNodeFile(script: string, payload: Record<string, unknown>, timeoutMs = 30_000): Promise<RunResult> {
  const started = Date.now();
  const child = spawn(process.execPath, [script, JSON.stringify(payload)], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    cwd: projectRoot,
  });
  activeChildren.add(child);
  let stdout = '';
  let stderr = '';
  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => { stdout += chunk; });
  child.stderr?.on('data', (chunk: string) => { stderr += chunk; });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try { child.kill('SIGKILL'); } catch { /* already gone */ }
  }, timeoutMs);
  try {
    const { code, signal } = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (exitCode, exitSignal) => resolve({ code: exitCode, signal: exitSignal }));
    });
    return {
      code, signal, stdout, stderr, timedOut,
      pid: child.pid ?? -1,
      durationMs: Date.now() - started,
    };
  } finally {
    clearTimeout(timer);
    activeChildren.delete(child);
  }
}

function readJson<T = any>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf8')) as T;
}

function expectExit(result: RunResult, expectedCode: number): void {
  expect({
    code: result.code,
    signal: result.signal,
    timedOut: result.timedOut,
    stderr: result.stderr,
  }).toEqual({ code: expectedCode, signal: null, timedOut: false, stderr: '' });
}

function contribution(facts: FactCandidate[]): Record<string, unknown> {
  const grossSum = facts.reduce((sum, fact) => sum + (fact.grossTokens ?? 0), 0);
  const summarySum = facts.reduce((sum, fact) => sum + (fact.summaryTokens ?? 0), 0);
  return {
    compressCount: facts.length,
    computableCount: facts.length,
    incompleteCount: 0,
    grossSum,
    summarySum,
    netSum: grossSum - summarySum,
    lastCompletedAt: facts.reduce<number | null>(
      (latest, fact) => latest === null ? fact.completedAt : Math.max(latest, fact.completedAt),
      null,
    ),
    meterVersions: [...new Set(facts.map((fact) => fact.meterVersion))].sort((a, b) => a - b),
  };
}

describe('assertLocalStorePath local-only database paths', () => {
  it.each([
    ['empty', ''],
    ['whitespace', '   '],
    ['tab and newline', '\t\n'],
    ['NUL after path', 'C:\\data\\strata.sqlite3\0'],
    ['only NUL', '\0'],
    ['NUL with whitespace', '  \0  '],
  ])('rejects %s as invalid-request', (_label, dbPath) => {
    let thrown: unknown;
    try { assertLocalStorePath(dbPath); } catch (error) { thrown = error; }
    expect(thrown).toBeInstanceOf(StoreFailureError);
    expect(thrown).toMatchObject({ name: 'StoreFailureError', code: 'invalid-request', retryable: false });
  });

  it.each([
    ['Windows UNC backslashes', '\\\\server\\share\\strata.sqlite3'],
    ['UNC forward slashes', '//server/share/strata.sqlite3'],
    ['extended-length drive device', '\\\\?\\C:\\state\\strata.sqlite3'],
    ['extended UNC device', '\\\\?\\UNC\\server\\share\\x'],
    ['Win32 device namespace', '\\\\.\\C:\\state\\strata.sqlite3'],
    ['forward-slash device dot', '//./C:/state/strata.sqlite3'],
    ['forward-slash device question', '//?/C:/state/strata.sqlite3'],
  ])('rejects %s as network-path', (_label, dbPath) => {
    let thrown: unknown;
    try { assertLocalStorePath(dbPath); } catch (error) { thrown = error; }
    expect(thrown).toBeInstanceOf(StoreFailureError);
    expect(thrown).toMatchObject({ name: 'StoreFailureError', code: 'network-path', retryable: false });
  });

  it.each([
    'C:\\Users\\local\\state\\strata.sqlite3',
    'D:\\tmp\\nested\\strata.sqlite3',
    'D:/tmp/local.sqlite3',
    'state\\strata.sqlite3',
    './state/strata.sqlite3',
    'state/nested/strata.sqlite3',
    'strata.sqlite3',
  ])('accepts ordinary absolute or relative local path %s', (dbPath) => {
    expect(() => assertLocalStorePath(dbPath)).not.toThrow();
  });
});

describe('real Node process crash boundaries and successor takeover', () => {
  it.each([
    ['after-read', 41, 'after-log-read-before-commit'],
    ['before-commit', 42, 'before-real-commitBatch-call'],
  ] as const)('%s exits before any real transaction; expired-lease successor indexes once, overtake probe rejected before expiry', async (mode, exitCode, stage) => {
    const dir = tempDir();
    const dbPath = join(dir, 'strata.sqlite3');
    const markerPath = join(dir, 'marker.json');
    const resultPath = join(dir, 'successor.json');
    const owner = `crash-${mode}`;
    const successorOwner = `successor-${mode}`;
    const sessions = { s: { compactions: 2, grossStart: 100, grossStep: 100, timeStart: 1_000_000 } };
    const store = await openParentStore(dbPath);
    const repo = new IndexRepository(store);

    const crashed = await runNodeFile(crashScript, {
      dbPath, mode, owner, sessions, markerPath,
      leaseMs: 2_000, batchSize: 4,
    });
    expectExit(crashed, exitCode);
    const marker = readJson(markerPath);
    expect(marker).toMatchObject({ stage, pid: crashed.pid, sessionId: 's', at: expect.any(Number) });
    if (mode === 'after-read') {
      expect(marker).toMatchObject({ offset: 0, readEvents: 4 });
    } else {
      expect(marker).toMatchObject({ owner, mode: 'replace', facts: 2 });
    }

    const row = await repo.source('s');
    expect(row).not.toBeNull();
    expect(row).toMatchObject({
      sessionId: 's', status: 'indexing', leaseOwner: owner, leaseEpoch: 1,
      targetSeq: 7, coveredSeq: -1, readOffset: 0, indexerVersion: 0, lastIndexedAt: null,
    });
    expect(row!.leaseUntil).not.toBeNull();
    expect(row!.leaseUntil!).toBeGreaterThan(Date.now());
    // Crash before any commit: neither facts nor derived stats were partially persisted.
    expect(await repo.facts('s')).toEqual([]);
    expect(await repo.sessionStats('s')).toBeNull();
    // A live claimed/indexing source counts as covered in the rollup; it has no stats or facts yet.
    expect(await repo.rollup()).toMatchObject({ coveredCount: 1, pendingCount: 0, compressCount: 0 });

    // A live lease must reject takeover even for a different owner.
    const beforeExpiry = await repo.claim({ sessionId: 's', owner: 'probe-before-expiry', now: Date.now(), leaseMs: 200 });
    expect(beforeExpiry).toBeNull();
    const stillHeld = await repo.source('s');
    expect(stillHeld).toMatchObject({ leaseOwner: owner, leaseEpoch: 1, status: 'indexing' });

    const successor = await runNodeFile(crashScript, {
      dbPath, mode: 'successor', owner: successorOwner, sessions, resultPath,
      leaseMs: 2_500, batchSize: 4, timeoutMs: 12_000, expectedFacts: { s: 2 },
    });
    expectExit(successor, 0);
    const result = readJson(resultPath);
    expect(result).toMatchObject({
      ok: true, timeout: false, pid: successor.pid, owner: successorOwner,
    });
    expect(result.elapsedMs).toBeGreaterThan(0);
    expect(result.final.sources.s).toMatchObject({
      sessionId: 's', status: 'ready', leaseOwner: null, leaseUntil: null, leaseEpoch: 2,
      targetSeq: 7, coveredSeq: 7, readOffset: 8, indexerVersion: COMPRESSION_INDEXER_VERSION,
    });
    expect(result.final.sources.s.lastIndexedAt).toEqual(expect.any(Number));
    const facts: FactCandidate[] = result.final.facts.s;
    expect(facts.map((fact) => fact.compactionId)).toEqual(['strata:s:c1', 'strata:s:c2']);
    expect(facts.map((fact) => fact.grossTokens)).toEqual([100, 200]);
    expect(new Set(facts.map((fact) => fact.compactionId)).size).toBe(2);
    expect(result.final.stats.s).toEqual(contribution(facts));
    expect(result.final.rollup).toMatchObject({
      coveredCount: 1, pendingCount: 0, failedCount: 0, unavailableCount: 0,
      compressCount: 2, computableCount: 2, incompleteCount: 0,
      grossSum: 300, summarySum: facts.reduce((sum, fact) => sum + fact.summaryTokens!, 0),
      readModelStale: false,
    });
    expect(result.final.rollup.netSum).toBe(300 - result.final.rollup.summarySum);
    expect(result.events.some((event: any) => event.op === 'claim' && event.result?.epoch === 2)).toBe(true);
    expect(result.events.some((event: any) => event.op === 'commitBatch' && event.result.applied !== false && event.epoch === 2 && event.mode === 'replace')).toBe(true);

    // The parent process reads the exact same durable outcome through its own read Worker.
    const finalRow = await repo.source('s');
    expect(finalRow).toMatchObject({
      status: 'ready', leaseOwner: null, leaseEpoch: 2, coveredSeq: 7, readOffset: 8,
    });
    expect((await repo.facts('s')).map((fact) => fact.compactionId)).toEqual(['strata:s:c1', 'strata:s:c2']);
    expect(await repo.sessionStats('s')).toEqual(result.final.stats.s);
    expect(await repo.rollup()).toMatchObject(result.final.rollup);
  }, 30_000);

  it('exits before the caller receives a real commitBatch reply: durable facts visible immediately, replay appends zero duplicates', async () => {
    const dir = tempDir();
    const dbPath = join(dir, 'strata.sqlite3');
    const holdMarkerPath = join(dir, 'held-reply.json');
    const markerPath = join(dir, 'crash-marker.json');
    const resultPath = join(dir, 'replay.json');
    const owner = 'crash-before-receipt';
    const sessions = { s: { compactions: 3, grossStart: 100, grossStep: 100, timeStart: 1_000_000 } };
    const store = await openParentStore(dbPath);
    const repo = new IndexRepository(store);

    const crashed = await runNodeFile(crashScript, {
      dbPath, mode: 'before-receipt', owner, sessions,
      holdMarkerPath, markerPath, holdReplyMs: 2_000, leaseMs: 8_000, batchSize: 4,
    });
    expectExit(crashed, 43);
    const held = readJson(holdMarkerPath);
    expect(held).toMatchObject({
      stage: 'worker-commit-persisted-reply-withheld',
      pid: crashed.pid,
      heldAt: expect.any(Number),
      value: {
        applied: true, sessionId: 's', mode: 'replace',
        factsInserted: 3, factsTotal: 3, epoch: 1, status: 'ready',
      },
    });
    const marker = readJson(markerPath);
    expect(marker).toMatchObject({
      stage: 'after-real-commit-before-caller-receipt',
      pid: crashed.pid,
      held,
      at: expect.any(Number),
    });

    // The worker's transaction committed; the caller never got its reply, yet all reads
    // (including parent process reads) already see the complete ready facts/stats.
    const row = await repo.source('s');
    expect(row).toMatchObject({
      status: 'ready', leaseOwner: null, leaseUntil: null, leaseEpoch: 1,
      targetSeq: 11, coveredSeq: 11, readOffset: 12, lastIndexedAt: expect.any(Number),
    });
    const oldFacts = await repo.facts('s');
    expect(oldFacts.map((fact) => fact.compactionId).sort()).toEqual(['strata:s:c1', 'strata:s:c2', 'strata:s:c3']);
    expect(oldFacts.map((fact) => fact.grossTokens)).toEqual([100, 200, 300]);
    const oldFactIds = oldFacts.map((fact) => fact.compactionId).sort();
    const oldStats = await repo.sessionStats('s');
    expect(oldStats).toEqual(contribution(oldFacts));
    expect(await repo.rollup()).toMatchObject({ coveredCount: 1, pendingCount: 0, compressCount: 3, readModelStale: false });

    // A second real OS process is asked to recheck the same identity. Baseline is ready
    // at epoch 1, so it claims epoch 2 and replays the same log to EOF with an empty
    // append batch; the previously committed facts must remain exactly one copy.
    const replay = await runNodeFile(crashScript, {
      dbPath, mode: 'successor', owner: 'successor-receipt-replay', sessions, resultPath,
      leaseMs: 3_000, batchSize: 4, timeoutMs: 12_000, expectedFacts: { s: 3 }, recheck: true,
    });
    expectExit(replay, 0);
    const result = readJson(resultPath);
    expect(result).toMatchObject({ ok: true, timeout: false, pid: replay.pid, owner: 'successor-receipt-replay' });
    expect(result.before.sources.s).toMatchObject({
      status: 'ready', leaseOwner: null, leaseEpoch: 1, coveredSeq: 11, readOffset: 12,
    });
    expect(result.final.sources.s).toMatchObject({
      status: 'ready', leaseOwner: null, leaseUntil: null, leaseEpoch: 2,
      targetSeq: 11, coveredSeq: 11, readOffset: 12,
    });
    expect(result.final.facts.s.map((fact: FactCandidate) => fact.compactionId).sort()).toEqual(oldFactIds);
    expect(result.final.facts.s).toHaveLength(3);
    expect(result.final.stats.s).toEqual(oldStats);
    const replayBatch = result.events.find((event: any) => event.op === 'commitBatch' && event.epoch === 2);
    expect(replayBatch).toMatchObject({
      op: 'commitBatch', owner: 'successor-receipt-replay', epoch: 2, mode: 'append', facts: 0,
      result: { factsInserted: 0, factsTotal: 3, epoch: 2, status: 'ready' },
    });

    expect((await repo.facts('s')).map((fact) => fact.compactionId).sort()).toEqual(oldFactIds);
    expect(await repo.sessionStats('s')).toEqual(oldStats);
    expect((await repo.source('s'))).toMatchObject({ status: 'ready', leaseEpoch: 2, leaseOwner: null });
  }, 30_000);

  // Enough rows that the synchronous SQLite replacement transaction remains open for
  // several milliseconds after BEGIN IMMEDIATE; the tester never changes product code.
  const BIG_FACTS = 8_000;
  const bigBatchSize = BIG_FACTS * 4 + 1;
  const bigSessions = {
    s: { compactions: BIG_FACTS, grossStart: 100, grossStep: 1, timeStart: 1_000_000 },
  };
  const bigExpectedFacts = { s: BIG_FACTS };

  it('timer-kills during a large uncommitted transaction: SQLite rolls back all rows, expired-lease successor rebuilds once', async () => {
    const dir = tempDir();
    const dbPath = join(dir, 'strata.sqlite3');
    const tracePath = join(dir, 'sql-trace.jsonl');
    const markerPath = join(dir, 'kill-marker.json');
    const resultPath = join(dir, 'successor.json');
    const owner = 'crash-during-large-transaction';
    const store = await openParentStore(dbPath);
    const repo = new IndexRepository(store);

    const crashed = await runNodeFile(crashScript, {
      dbPath, mode: 'timed-kill-during-commit', owner, sessions: bigSessions,
      tracePath, markerPath, killDelayMs: 2, leaseMs: 4_000, batchSize: bigBatchSize,
    });
    expectExit(crashed, 45);
    const marker = readJson(markerPath);
    expect(marker).toMatchObject({
      stage: 'timed-kill-during-large-transaction',
      pid: crashed.pid,
      delayMs: 2,
      at: expect.any(Number),
    });
    // Report the real observed race in assertion messages if timing ever misses.
    expect({
      openTransaction: marker.openTransaction,
      beginsBefore: marker.beginsBefore,
      begins: marker.begins,
      commitsBefore: marker.commitsBefore,
      commits: marker.commits,
    }).toEqual({
      openTransaction: true,
      beginsBefore: marker.beginsBefore,
      begins: marker.beginsBefore + 1,
      commitsBefore: marker.commitsBefore,
      commits: marker.commitsBefore,
    });
    const traceLines = readFileSync(tracePath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    expect(traceLines.filter((line) => line.event === 'begin')).toHaveLength(marker.begins);
    expect(traceLines.filter((line) => line.event === 'commit')).toHaveLength(marker.commits);

    // Abrupt kill mid-transaction: no partial facts and no partial derived statistics.
    expect(await repo.facts('s')).toEqual([]);
    expect(await repo.sessionStats('s')).toBeNull();
    expect(await repo.source('s')).toMatchObject({
      status: 'indexing', leaseOwner: owner, leaseEpoch: 1,
      targetSeq: BIG_FACTS * 4 - 1, coveredSeq: -1, readOffset: 0, lastIndexedAt: null,
    });
    expect(await repo.rollup()).toMatchObject({ coveredCount: 1, pendingCount: 0, compressCount: 0 });

    const successor = await runNodeFile(crashScript, {
      dbPath, mode: 'successor', owner: 'successor-after-mid-kill', sessions: bigSessions,
      resultPath, expectedFacts: bigExpectedFacts, leaseMs: 5_000, batchSize: bigBatchSize,
      timeoutMs: 25_000,
    });
    expectExit(successor, 0);
    const result = readJson(resultPath);
    expect(result).toMatchObject({
      ok: true, timeout: false, pid: successor.pid, owner: 'successor-after-mid-kill',
    });
    expect(result.final.sources.s).toMatchObject({
      status: 'ready', leaseOwner: null, leaseUntil: null, leaseEpoch: 2,
      targetSeq: BIG_FACTS * 4 - 1, coveredSeq: BIG_FACTS * 4 - 1, readOffset: BIG_FACTS * 4,
    });
    const facts: FactCandidate[] = result.final.facts.s;
    expect(facts).toHaveLength(BIG_FACTS);
    expect(new Set(facts.map((fact) => fact.compactionId)).size).toBe(BIG_FACTS);
    expect(facts[0]).toMatchObject({ compactionId: 'strata:s:c1', grossTokens: 100 });
    expect(facts[facts.length - 1]).toMatchObject({
      compactionId: `strata:s:c${BIG_FACTS}`, grossTokens: 100 + BIG_FACTS - 1,
    });
    expect(result.final.stats.s).toEqual(contribution(facts));
    const grossSum = BIG_FACTS * 100 + (BIG_FACTS * (BIG_FACTS - 1)) / 2;
    expect(result.final.stats.s).toMatchObject({ grossSum, compressCount: BIG_FACTS, computableCount: BIG_FACTS });
    expect(result.final.rollup).toMatchObject({
      coveredCount: 1, pendingCount: 0, failedCount: 0, unavailableCount: 0,
      compressCount: BIG_FACTS, computableCount: BIG_FACTS, incompleteCount: 0,
      grossSum, summarySum: result.final.stats.s.summarySum, netSum: grossSum - result.final.stats.s.summarySum,
      readModelStale: false,
    });
    const successorCommit = result.events.find((event: any) => event.op === 'commitBatch');
    expect(successorCommit).toMatchObject({
      epoch: 2, mode: 'replace', facts: BIG_FACTS,
      result: { factsInserted: BIG_FACTS, factsTotal: BIG_FACTS, epoch: 2, status: 'ready' },
    });

    // Parent read connection verifies the same rebuilt durable state.
    expect(await repo.facts('s')).toHaveLength(BIG_FACTS);
    expect(await repo.sessionStats('s')).toEqual(result.final.stats.s);
    expect(await repo.rollup()).toMatchObject(result.final.rollup);
  }, 60_000);

  it('timer-kills just after a large transaction reply: committed rows remain complete/readable and another process does not duplicate them', async () => {
    const dir = tempDir();
    const dbPath = join(dir, 'strata.sqlite3');
    const markerPath = join(dir, 'kill-marker.json');
    const returnedMarkerPath = join(dir, 'run-returned.json');
    const resultPath = join(dir, 'successor.json');
    const owner = 'crash-just-after-large-commit';
    const store = await openParentStore(dbPath);
    const repo = new IndexRepository(store);

    const crashed = await runNodeFile(crashScript, {
      dbPath, mode: 'timed-kill-after-commit', owner, sessions: bigSessions,
      markerPath, returnedMarkerPath, afterCommitDelayMs: 30,
      leaseMs: 6_000, batchSize: bigBatchSize,
    });
    expectExit(crashed, 46);
    const marker = readJson(markerPath);
    expect(marker).toMatchObject({
      stage: 'timed-kill-just-after-commit',
      pid: crashed.pid,
      delayMs: 30,
      sessionId: 's',
      mode: 'replace',
      factsInserted: BIG_FACTS,
      factsTotal: BIG_FACTS,
      epoch: 1,
      status: 'ready',
      at: expect.any(Number),
    });
    const returned = readJson(returnedMarkerPath);
    expect(returned).toMatchObject({
      stage: 'coordinator-runOnce-returned-before-timer',
      pid: crashed.pid,
      worked: true,
      at: expect.any(Number),
    });
    // Timer fires after the reply; whether coordinator cleanup finished before SIGKILL
    // is not asserted (that race is intentionally unconstrained). Commit durability is.
    expect(marker.at).toBeGreaterThanOrEqual(returned.at);

    // Immediately after kill the complete committed transaction is readable.
    const row = await repo.source('s');
    expect(row).toMatchObject({
      status: 'ready', leaseOwner: null, leaseUntil: null, leaseEpoch: 1,
      targetSeq: BIG_FACTS * 4 - 1, coveredSeq: BIG_FACTS * 4 - 1, readOffset: BIG_FACTS * 4,
      lastIndexedAt: expect.any(Number),
    });
    const parentFacts = await repo.facts('s');
    expect(parentFacts).toHaveLength(BIG_FACTS);
    expect(new Set(parentFacts.map((fact) => fact.compactionId)).size).toBe(BIG_FACTS);
    const parentStats = await repo.sessionStats('s');
    if (parentStats === null) throw new Error('committed parent stats must be present');
    const parentSummarySum = parentStats.summarySum;
    if (parentSummarySum === null) throw new Error('committed parent summary sum must be computable');
    expect(parentStats).toEqual(contribution(parentFacts));
    const grossSum = BIG_FACTS * 100 + (BIG_FACTS * (BIG_FACTS - 1)) / 2;
    expect(parentStats).toMatchObject({ grossSum, compressCount: BIG_FACTS, computableCount: BIG_FACTS });
    const parentRollup = await repo.rollup();
    expect(parentRollup).toMatchObject({
      coveredCount: 1, pendingCount: 0, compressCount: BIG_FACTS, grossSum,
      netSum: grossSum - parentSummarySum, readModelStale: false,
    });

    const successor = await runNodeFile(crashScript, {
      dbPath, mode: 'successor', owner: 'successor-after-post-commit-kill', sessions: bigSessions,
      resultPath, expectedFacts: bigExpectedFacts, leaseMs: 5_000, batchSize: bigBatchSize,
      timeoutMs: 10_000,
    });
    expectExit(successor, 0);
    const result = readJson(resultPath);
    expect(result).toMatchObject({
      ok: true, timeout: false, pid: successor.pid, owner: 'successor-after-post-commit-kill',
    });
    expect(result.final.sources.s).toMatchObject({
      status: 'ready', leaseOwner: null, leaseEpoch: 1,
      targetSeq: BIG_FACTS * 4 - 1, coveredSeq: BIG_FACTS * 4 - 1, readOffset: BIG_FACTS * 4,
    });
    expect(result.final.facts.s).toHaveLength(BIG_FACTS);
    expect(new Set(result.final.facts.s.map((fact: FactCandidate) => fact.compactionId)).size).toBe(BIG_FACTS);
    expect(result.final.stats.s).toEqual(parentStats);
    expect(result.workedCount).toBe(0);
    expect(result.events).toEqual([]);
  }, 60_000);
});

type IndexChild = {
  pid: number;
  request: <T = any>(payload: Record<string, unknown>) => Promise<T>;
  shutdown: () => Promise<any>;
  output: () => string;
};

async function spawnIndexChild(config: Record<string, unknown>): Promise<IndexChild> {
  const child = fork(multiScript, [JSON.stringify(config)], {
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    windowsHide: true,
    cwd: projectRoot,
  });
  activeChildren.add(child);
  let stdout = '';
  let stderr = '';
  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => { stdout += chunk; });
  child.stderr?.on('data', (chunk: string) => { stderr += chunk; });
  const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
  let readySettled = false;
  let resolveReady!: (value: { pid: number; owner: string }) => void;
  let rejectReady!: (error: Error) => void;
  const ready = new Promise<{ pid: number; owner: string }>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  let exitInfo: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('exit', (code, signal) => {
      exitInfo = { code, signal };
      activeChildren.delete(child);
      if (!readySettled) {
        readySettled = true;
        rejectReady(new Error(`index child exited before ready (code=${code} signal=${signal})\n${stderr}`));
      }
      for (const waiter of pending.values()) {
        waiter.reject(new Error(`index child exited while awaiting reply (code=${code} signal=${signal})\n${stderr}`));
      }
      pending.clear();
      resolve(exitInfo);
    });
  });
  childExits.set(child, exited);
  child.once('error', (error) => {
    if (!readySettled) {
      readySettled = true;
      rejectReady(error);
    }
    for (const waiter of pending.values()) waiter.reject(error);
    pending.clear();
  });
  let nextId = 1;
  child.on('message', (message: any) => {
    if (!message || typeof message !== 'object') return;
    if (message.type === 'ready') {
      if (!readySettled) {
        readySettled = true;
        resolveReady({ pid: message.pid, owner: message.owner });
      }
    } else if (message.type === 'fatal') {
      const error = new Error(`index child fatal: ${message.error}\n${message.stack ?? ''}`);
      if (!readySettled) {
        readySettled = true;
        rejectReady(error);
      }
    } else if (message.type === 'response') {
      const waiter = pending.get(message.id);
      if (!waiter) return;
      pending.delete(message.id);
      if (message.ok) waiter.resolve(message.result);
      else waiter.reject(new Error(`index child request failed: ${message.error}\n${message.stack ?? ''}`));
    }
  });
  const output = (): string => `stdout:\n${stdout}\nstderr:\n${stderr}`;
  try {
    await withTimeout(ready, 10_000, 'index child ready');
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : String(error)}\n${output()}`);
  }
  if (child.pid === undefined) throw new Error(`forked child has no pid\n${output()}`);
  const pid = child.pid;
  const request = <T = any>(payload: Record<string, unknown>): Promise<T> => new Promise<T>((resolve, reject) => {
    if (exitInfo) {
      reject(new Error(`index child already exited\n${output()}`));
      return;
    }
    const id = nextId;
    nextId += 1;
    pending.set(id, { resolve, reject });
    try {
      child.send({ type: 'request', id, ...payload });
    } catch (error) {
      pending.delete(id);
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
  return {
    pid,
    request,
    output,
    shutdown: async () => {
      const result = await request({ cmd: 'shutdown' });
      const exit = await withTimeout(exited, 5_000, 'index child shutdown');
      if (exit.code !== 0 || exit.signal !== null) {
        throw new Error(`index child shutdown exit=${JSON.stringify(exit)}\n${output()}`);
      }
      return result;
    },
  };
}

describe('two real OS processes sharing one local SQLite store', () => {
  it('competes with one lease at a time, persists one copy of final facts, and each process observes the other process changes via real watchChanges/data_version', async () => {
    const dir = tempDir();
    const dbPath = join(dir, 'shared.sqlite3');
    const shared = {
      compactions: 3, grossStart: 100, grossStep: 100, timeStart: 1_000_000, readDelayMs: 400,
    };
    const common = {
      dbPath, leaseMs: 2_500, batchSize: 4, readWorkers: 1, readWatchIntervalMs: 5,
    };
    const [procA, procB] = await Promise.all([
      spawnIndexChild({
        ...common, owner: 'proc-a',
        sessions: {
          shared,
          'solo-a': { compactions: 1, grossStart: 150, grossStep: 50, timeStart: 2_000_000, readDelayMs: 20 },
        },
      }),
      spawnIndexChild({
        ...common, owner: 'proc-b',
        sessions: {
          shared,
          'solo-b': { compactions: 1, grossStart: 250, grossStep: 50, timeStart: 3_000_000, readDelayMs: 20 },
        },
      }),
    ]);
    try {
      expect(procA.pid).not.toBe(process.pid);
      expect(procB.pid).not.toBe(process.pid);
      expect(procA.pid).not.toBe(procB.pid);

      // Both real processes act on the same shared session and index their own sessions.
      // Start A first, wait until its real write transaction holds the shared lease, then
      // have B attempt a real claim through its own StoreClient while that lease is live.
      const drainAPromise = procA.request({
        cmd: 'drain', expectedFacts: { shared: 3, 'solo-a': 1 }, timeoutMs: 20_000,
      });
      let heldByA: SourceRecord | null = null;
      const holdDeadline = Date.now() + 4_000;
      while (Date.now() < holdDeadline) {
        const observed = await procB.request({ cmd: 'query', sessions: ['shared'] });
        const row = observed.snapshot.sources.shared as SourceRecord | null;
        if (row?.status === 'indexing' && row.leaseOwner === 'proc-a'
          && row.leaseUntil !== null && row.leaseUntil > Date.now()) {
          heldByA = row;
          break;
        }
        await sleep(5);
      }
      expect(heldByA).toMatchObject({ status: 'indexing', leaseOwner: 'proc-a', leaseEpoch: 1, coveredSeq: -1 });
      const deniedByB = await procB.request({ cmd: 'claimOnce', sessionId: 'shared', leaseMs: 300 });
      expect(deniedByB.lease).toBeNull();
      expect(deniedByB.event).toMatchObject({
        op: 'claim', sessionId: 'shared', owner: 'proc-b', result: null,
      });
      expect(deniedByB.source).toMatchObject({
        status: 'indexing', leaseOwner: 'proc-a', leaseEpoch: 1,
      });
      const pendingB = procB.request({
        cmd: 'drain', expectedFacts: { shared: 3, 'solo-b': 1 }, timeoutMs: 20_000,
      });
      const [drainA, resultB] = await Promise.all([drainAPromise, pendingB]);
      expect(drainA).toMatchObject({ done: true, timeout: false });
      expect(resultB).toMatchObject({ done: true, timeout: false });
      const events = [...drainA.events, deniedByB.event, ...resultB.events];
      const sharedClaims = events.filter((event: any) => event.op === 'claim' && event.sessionId === 'shared');
      const attemptsByOwner = {
        'proc-a': sharedClaims.filter((event: any) => event.owner === 'proc-a').length,
        'proc-b': sharedClaims.filter((event: any) => event.owner === 'proc-b').length,
      };
      expect(attemptsByOwner['proc-a']).toBeGreaterThan(0);
      expect(attemptsByOwner['proc-b']).toBeGreaterThan(0);
      const deniedClaims = sharedClaims.filter((event: any) => event.result === null);
      // A live lease from one PID really rejects the competing PID's claim.
      expect(deniedClaims.length).toBeGreaterThan(0);
      const winningClaims = sharedClaims.filter((event: any) => event.result !== null);
      const epochs = winningClaims.map((event: any) => event.result.epoch).sort((a: number, b: number) => a - b);
      const sharedSource = drainA.snapshot.sources.shared as SourceRecord;
      expect(epochs).toEqual(Array.from({ length: sharedSource.leaseEpoch }, (_, index) => index + 1));
      expect(winningClaims.every((event: any) => ['proc-a', 'proc-b'].includes(event.owner))).toBe(true);
      expect(winningClaims).toHaveLength(sharedSource.leaseEpoch);
      expect(sharedSource).toMatchObject({
        status: 'ready', leaseOwner: null, leaseEpoch: epochs.length,
        coveredSeq: 11, readOffset: 12, targetSeq: 11,
      });
      const sharedCommits = events.filter((event: any) => event.op === 'commitBatch' && event.sessionId === 'shared');
      expect(sharedCommits).toHaveLength(epochs.length);
      expect(sharedCommits.map((event: any) => event.epoch).sort()).toEqual(epochs);
      expect(sharedCommits.every((event: any) => event.owner === 'proc-a' || event.owner === 'proc-b')).toBe(true);
      const lastSharedCommit = sharedCommits.find((event: any) => event.epoch === sharedSource.leaseEpoch);
      expect(lastSharedCommit).toMatchObject({ result: { status: 'ready', factsTotal: 3 } });

      // Each process indexed its own different session; neither process owns the other's log.
      expect(drainA.events.some((event: any) => event.op === 'commitBatch' && event.sessionId === 'solo-a' && event.owner === 'proc-a')).toBe(true);
      expect(resultB.events.some((event: any) => event.op === 'commitBatch' && event.sessionId === 'solo-b' && event.owner === 'proc-b')).toBe(true);
      expect(events.some((event: any) => event.sessionId === 'solo-a' && event.owner !== 'proc-a')).toBe(false);
      expect(events.some((event: any) => event.sessionId === 'solo-b' && event.owner !== 'proc-b')).toBe(false);
      expect(drainA.snapshot.facts.shared.map((fact: FactCandidate) => fact.compactionId).sort()).toEqual(['strata:shared:c1', 'strata:shared:c2', 'strata:shared:c3']);
      expect(drainA.snapshot.facts.shared).toHaveLength(3);
      const initialIds: Record<string, string[]> = {
        shared: ['strata:shared:c1', 'strata:shared:c2', 'strata:shared:c3'],
        'solo-a': ['strata:solo-a:c1'],
        'solo-b': ['strata:solo-b:c1'],
      };
      const snapshotsBySession: Record<string, any> = {
        shared: drainA.snapshot,
        'solo-a': drainA.snapshot,
        'solo-b': resultB.snapshot,
      };
      for (const [id, ids] of Object.entries(initialIds)) {
        const snapshot = snapshotsBySession[id];
        expect((snapshot.facts[id] as FactCandidate[]).map((fact) => fact.compactionId).sort()).toEqual(ids);
        expect(snapshot.stats[id]).toEqual(contribution(snapshot.facts[id]));
      }
      expect(resultB.snapshot.facts.shared).toEqual(drainA.snapshot.facts.shared);
      expect(resultB.snapshot.stats.shared).toEqual(drainA.snapshot.stats.shared);
      // Initial notifications may already have arrived; they must never carry arguments.
      await sleep(120);

      const established = ['shared', 'solo-a', 'solo-b'];
      const returnedA0 = await procA.request({ cmd: 'query', sessions: established });
      const returnedB0 = await procB.request({ cmd: 'query', sessions: established });
      const watchA0 = returnedA0.snapshot.watch;
      const watchB0 = returnedB0.snapshot.watch;
      expect(watchA0.nonZeroArgNotifications).toBe(0);
      expect(watchB0.nonZeroArgNotifications).toBe(0);

      const allSessions = ['shared', 'solo-a', 'solo-b', 'delta-a', 'delta-b'];
      const deltaASpec = { compactions: 1, grossStart: 350, grossStep: 50, timeStart: 4_000_000, readDelayMs: 0 };
      const deltaBSpec = { compactions: 1, grossStart: 450, grossStep: 50, timeStart: 5_000_000, readDelayMs: 0 };
      const aAdded = await procA.request({
        cmd: 'addAndIndex', sessionId: 'delta-a', spec: deltaASpec, querySessions: allSessions,
      });
      expect(aAdded).toMatchObject({ done: true, timeout: false });
      expect(aAdded.snapshot.pid).toBe(procA.pid);

      // B is otherwise idle: the only way its watchChanges count rises is its own read
      // Worker polling PRAGMA data_version and seeing A's committed transaction.
      let seenByB: any = null;
      const deadlineB = Date.now() + 4_000;
      while (Date.now() < deadlineB) {
        const reply = await procB.request({ cmd: 'query', sessions: allSessions });
        seenByB = reply.snapshot;
        if (seenByB.watch.notifications > watchB0.notifications
          && seenByB.sources['delta-a']?.status === 'ready'
          && seenByB.facts['delta-a']?.length === 1) break;
        await sleep(20);
      }
      expect(seenByB.watch.notifications).toBeGreaterThan(watchB0.notifications);
      expect(seenByB.pid).toBe(procB.pid);
      expect(seenByB.sources['delta-a']).toMatchObject({
        status: 'ready', leaseOwner: null, coveredSeq: 3, targetSeq: 3, readOffset: 4,
      });
      expect(seenByB.facts['delta-a'].map((fact: FactCandidate) => fact.compactionId)).toEqual(['strata:delta-a:c1']);
      expect(seenByB.facts['delta-a'][0]).toMatchObject({ grossTokens: 350 });
      expect(seenByB.stats['delta-a']).toEqual(contribution(seenByB.facts['delta-a']));
      expect(seenByB.rollup).toMatchObject({
        coveredCount: 4, pendingCount: 0, failedCount: 0, unavailableCount: 0,
        compressCount: 6, computableCount: 6, grossSum: 1_350, readModelStale: false,
      });

      // Wait for A's self-observations to settle; then the symmetric cross-process check.
      await sleep(120);
      const returnedA1 = await procA.request({ cmd: 'query', sessions: allSessions });
      const watchA1 = returnedA1.snapshot.watch;
      expect(watchA1.nonZeroArgNotifications).toBe(0);
      const bAdded = await procB.request({
        cmd: 'addAndIndex', sessionId: 'delta-b', spec: deltaBSpec, querySessions: allSessions,
      });
      expect(bAdded).toMatchObject({ done: true, timeout: false });
      expect(bAdded.snapshot.pid).toBe(procB.pid);

      // A is idle now: only its read Worker noticing B's commits can raise its watch count.
      let seenByA: any = null;
      const deadlineA = Date.now() + 4_000;
      while (Date.now() < deadlineA) {
        const reply = await procA.request({ cmd: 'query', sessions: allSessions });
        seenByA = reply.snapshot;
        if (seenByA.watch.notifications > watchA1.notifications
          && seenByA.sources['delta-b']?.status === 'ready'
          && seenByA.facts['delta-b']?.length === 1) break;
        await sleep(20);
      }
      expect(seenByA.watch.notifications).toBeGreaterThan(watchA1.notifications);
      expect(seenByA.pid).toBe(procA.pid);
      expect(seenByA.sources['delta-b']).toMatchObject({
        status: 'ready', leaseOwner: null, coveredSeq: 3, targetSeq: 3, readOffset: 4,
      });
      expect(seenByA.facts['delta-b'].map((fact: FactCandidate) => fact.compactionId)).toEqual(['strata:delta-b:c1']);
      expect(seenByA.facts['delta-b'][0]).toMatchObject({ grossTokens: 450 });
      expect(seenByA.stats['delta-b']).toEqual(contribution(seenByA.facts['delta-b']));
      expect(seenByA.rollup).toMatchObject({
        coveredCount: 5, pendingCount: 0, failedCount: 0, unavailableCount: 0,
        compressCount: 7, computableCount: 7, grossSum: 1_800, readModelStale: false,
      });

      // Both PIDs independently query all five sessions through their own read Workers.
      const finalA = (await procA.request({ cmd: 'query', sessions: allSessions })).snapshot;
      const finalB = (await procB.request({ cmd: 'query', sessions: allSessions })).snapshot;
      expect(finalA.pid).toBe(procA.pid);
      expect(finalB.pid).toBe(procB.pid);
      expect(finalA.watch.nonZeroArgNotifications).toBe(0);
      expect(finalB.watch.nonZeroArgNotifications).toBe(0);
      expect(finalA.facts).toEqual(finalB.facts);
      expect(finalA.stats).toEqual(finalB.stats);
      expect(finalA.rollup).toEqual(finalB.rollup);
      expect(finalB.watch.notifications).toBeGreaterThan(watchB0.notifications);
      expect(finalA.watch.notifications).toBeGreaterThan(watchA1.notifications);

      const expectedPerSession: Record<string, { gross: number[]; summary: string[] }> = {
        shared: { gross: [100, 200, 300], summary: ['strata:shared:c1', 'strata:shared:c2', 'strata:shared:c3'] },
        'solo-a': { gross: [150], summary: ['strata:solo-a:c1'] },
        'solo-b': { gross: [250], summary: ['strata:solo-b:c1'] },
        'delta-a': { gross: [350], summary: ['strata:delta-a:c1'] },
        'delta-b': { gross: [450], summary: ['strata:delta-b:c1'] },
      };
      for (const [id, expected] of Object.entries(expectedPerSession)) {
        for (const snapshot of [finalA, finalB]) {
          expect(snapshot.sources[id]).toMatchObject({
            sessionId: id, status: 'ready', leaseOwner: null, leaseUntil: null,
          });
          const facts: FactCandidate[] = snapshot.facts[id];
          expect(facts.map((fact) => fact.compactionId).sort()).toEqual(expected.summary);
          expect(facts.map((fact) => fact.grossTokens)).toEqual(expected.gross);
          for (const fact of facts) {
            expect(fact).toMatchObject({ kind: 'compress' });
            expect(Number.isSafeInteger(fact.summaryTokens)).toBe(true);
            expect(fact.summaryTokens!).toBeGreaterThan(0);
            expect(fact.netTokens).toBe(fact.grossTokens! - fact.summaryTokens!);
          }
          expect(snapshot.stats[id]).toEqual(contribution(facts));
          expect(snapshot.stats[id]).toMatchObject({
            compressCount: facts.length, computableCount: facts.length, incompleteCount: 0,
            grossSum: expected.gross.reduce((sum, gross) => sum + gross, 0),
          });
        }
      }
      const allFacts = Object.keys(expectedPerSession).flatMap((id) => finalA.facts[id] as FactCandidate[]);
      const summarySum = allFacts.reduce((sum, fact) => sum + fact.summaryTokens!, 0);
      const lastCompletedAt = Math.max(...allFacts.map((fact) => fact.completedAt));
      const expectedRollup: Partial<IndexRollup> = {
        coveredCount: 5, pendingCount: 0, failedCount: 0, unavailableCount: 0,
        compressCount: 7, computableCount: 7, incompleteCount: 0,
        grossSum: 1_800, summarySum, netSum: 1_800 - summarySum,
        lastCompletedAt, initialized: true, readModelStale: false,
      };
      expect(finalA.rollup).toMatchObject(expectedRollup);
      expect(finalB.rollup).toMatchObject(expectedRollup);

      // Shut both real processes down cleanly and verify persistence from the parent.
      const [shutdownA, shutdownB] = await Promise.all([procA.shutdown(), procB.shutdown()]);
      expect(shutdownA).toMatchObject({ pid: procA.pid, watch: { nonZeroArgNotifications: 0 } });
      expect(shutdownB).toMatchObject({ pid: procB.pid, watch: { nonZeroArgNotifications: 0 } });
      expect(shutdownA.watch.notifications).toBeGreaterThan(0);
      expect(shutdownB.watch.notifications).toBeGreaterThan(0);

      const parentStore = await openParentStore(dbPath, 2);
      const parentRepo = new IndexRepository(parentStore);
      const parentFacts: Record<string, FactCandidate[]> = {};
      const parentStats: Record<string, SessionStats | null> = {};
      for (const id of Object.keys(expectedPerSession)) {
        parentFacts[id] = await parentRepo.facts(id);
        expect(parentFacts[id]).toEqual(finalA.facts[id]);
        parentStats[id] = await parentRepo.sessionStats(id);
        expect(parentStats[id]).toEqual(finalA.stats[id]);
        expect(await parentRepo.source(id)).toMatchObject({ status: 'ready', leaseOwner: null });
      }
      expect(await parentRepo.rollup()).toMatchObject(expectedRollup);
    } finally {
      // afterEach kills any still-running children and removes the tmp directory on failure.
    }
  }, 45_000);
});
