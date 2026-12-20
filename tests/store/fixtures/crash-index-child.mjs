/**
 * 真实 OS 子进程：直接用 Node 运行构建后的 StoreClient / IndexRepository /
 * IndexCoordinator（真实 Worker + 真实 SQLite）。日志由 in-memory MemoryLog 提供，
 * 只用于精确制造崩溃时点与短租约接管，不替换任何存储或索引产品逻辑。
 *
 * argv[2] 为 JSON 配置；所有结果/标记都同步写本地临时目录文件，避免崩溃丢 stdio。
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { openStore } from '../../../dist/store/store-client.js';
import { IndexRepository } from '../../../dist/store/index-repository.js';
import { IndexCoordinator } from '../../../dist/indexing/coordinator.js';
import { MemoryLog } from './test-log.mjs';

const config = JSON.parse(process.argv[2] ?? '{}');
const probeWorkerUrl = new URL('./index-worker-probe.mjs', import.meta.url);
let store;

function writeJson(path, value) {
  if (!path) return;
  writeFileSync(path, JSON.stringify(value));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 记录 claim/commitBatch 的调用与真实结果，不改变仓库行为。 */
function makeRepoView(baseRepo, events) {
  const view = {};
  for (const name of [
    'registerSource', 'requestRecheck', 'claim', 'renewLease',
    'commitBatch', 'settleWithoutBatch', 'source',
  ]) {
    view[name] = (...args) => baseRepo[name](...args);
  }
  view.claim = async (input) => {
    const lease = await baseRepo.claim(input);
    events.push({
      op: 'claim', sessionId: input.sessionId, owner: input.owner, now: input.now,
      result: lease ? { epoch: lease.epoch, leaseUntil: lease.leaseUntil, owner: lease.owner } : null,
    });
    return lease;
  };
  view.commitBatch = async (input) => {
    const result = await baseRepo.commitBatch(input);
    events.push({
      op: 'commitBatch', sessionId: input.lease.sessionId, owner: input.lease.owner,
      epoch: input.lease.epoch, mode: input.mode, facts: input.facts.length,
      result: {
        factsInserted: result.factsInserted, factsTotal: result.factsTotal,
        epoch: result.epoch, status: result.status,
      },
    });
    return result;
  };
  return view;
}

async function snapshot(repo, sessionIds) {
  const sources = {};
  const facts = {};
  const stats = {};
  for (const id of sessionIds) {
    sources[id] = await repo.source(id);
    facts[id] = await repo.facts(id);
    stats[id] = await repo.sessionStats(id);
  }
  return { sources, facts, stats, rollup: await repo.rollup() };
}

async function readiness(repo, expectedFacts) {
  const rows = {};
  for (const [id, expected] of Object.entries(expectedFacts)) {
    const row = await repo.source(id);
    const facts = await repo.facts(id);
    rows[id] = { row, facts };
    if (!row || row.status !== 'ready' || facts.length !== expected) return { ready: false, rows };
  }
  return { ready: true, rows };
}

function makeCoordinator(logSource, repository, owner) {
  return new IndexCoordinator({
    repository,
    logSource,
    owner,
    now: () => Date.now(),
    leaseMs: config.leaseMs ?? 5_000,
    batchSize: config.batchSize ?? 4,
    discoveryIntervalMs: 60_000,
    idlePollMs: config.idlePollMs ?? 10,
    baseBackoffMs: 20,
    maxBackoffMs: 100,
    missingConfirmations: 1,
  });
}

function traceCounts(path) {
  if (!path || !existsSync(path)) return { begins: 0, commits: 0 };
  let begins = 0;
  let commits = 0;
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line) continue;
    try {
      const entry = JSON.parse(line);
      if (entry.event === 'begin') begins += 1;
      else if (entry.event === 'commit') commits += 1;
    } catch {
      // A partial trailing line can only make the observation more conservative.
    }
  }
  return { begins, commits };
}

async function main() {
  const sessions = config.sessions ?? {};
  const log = new MemoryLog(sessions);
  if (config.holdMarkerPath) {
    process.env.STRATA_HOLD_REPLY_FILE = config.holdMarkerPath;
    process.env.STRATA_HOLD_REPLY_MS = String(config.holdReplyMs ?? 1500);
  }
  if (config.tracePath) process.env.STRATA_SQL_TRACE = config.tracePath;

  const useProbe = config.holdMarkerPath !== undefined || config.tracePath !== undefined;
  store = await openStore({
    dbPath: config.dbPath,
    readWorkers: 1,
    readWatchIntervalMs: 5,
    ...(useProbe ? { workerUrl: probeWorkerUrl } : {}),
  });
  const baseRepo = new IndexRepository(store);
  const events = [];
  const repoView = makeRepoView(baseRepo, events);

  if (config.mode === 'after-read') {
    const wrappedLog = {
      list: (options) => log.list(options),
      stat: (id, options) => log.stat(id, options),
      open: async (id, access, options) => {
        const handle = await log.open(id, access, options);
        return {
          id: handle.id,
          header: handle.header,
          close: () => handle.close(),
          read: async (offset, length, readOptions) => {
            const result = await handle.read(offset, length, readOptions);
            writeJson(config.markerPath, {
              stage: 'after-log-read-before-commit',
              pid: process.pid,
              sessionId: id,
              offset: offset ?? 0,
              readEvents: result.events.length,
              at: Date.now(),
            });
            process.exit(41);
          },
        };
      },
    };
    const coordinator = makeCoordinator(wrappedLog, repoView, config.owner);
    await coordinator.runOnce({ discover: true });
  } else if (config.mode === 'before-commit') {
    repoView.commitBatch = (input) => {
      writeJson(config.markerPath, {
        stage: 'before-real-commitBatch-call',
        pid: process.pid,
        sessionId: input.lease.sessionId,
        owner: input.lease.owner,
        mode: input.mode,
        facts: input.facts.length,
        at: Date.now(),
      });
      process.exit(42);
    };
    const coordinator = makeCoordinator(log, repoView, config.owner);
    await coordinator.runOnce({ discover: true });
  } else if (config.mode === 'before-receipt') {
    const timer = setInterval(() => {
      try {
        if (!existsSync(config.holdMarkerPath)) return;
        const held = JSON.parse(readFileSync(config.holdMarkerPath, 'utf8'));
        clearInterval(timer);
        writeJson(config.markerPath, {
          stage: 'after-real-commit-before-caller-receipt',
          pid: process.pid,
          held,
          at: Date.now(),
        });
        process.exit(43);
      } catch {
        // Worker may still be writing the marker; the next tick re-reads it.
      }
    }, 1);
    const coordinator = makeCoordinator(log, repoView, config.owner);
    await coordinator.runOnce({ discover: true });
    clearInterval(timer);
  } else if (config.mode === 'timed-kill-during-commit') {
    let commitStarted = false;
    let beginsBefore = 0;
    let commitsBefore = 0;
    const finish = () => {
      const counts = traceCounts(config.tracePath);
      writeJson(config.markerPath, {
        stage: 'timed-kill-during-large-transaction',
        pid: process.pid,
        delayMs: config.killDelayMs ?? 0,
        beginsBefore,
        commitsBefore,
        begins: counts.begins,
        commits: counts.commits,
        openTransaction: counts.begins > beginsBefore && counts.commits <= commitsBefore,
        at: Date.now(),
      });
      process.exit(45);
    };
    const poll = setInterval(() => {
      if (!commitStarted) return;
      const counts = traceCounts(config.tracePath);
      if (counts.begins <= beginsBefore) return;
      clearInterval(poll);
      const delay = config.killDelayMs ?? 0;
      if (delay > 0) setTimeout(finish, delay);
      else finish();
    }, 1);
    repoView.commitBatch = (input) => {
      const counts = traceCounts(config.tracePath);
      beginsBefore = counts.begins;
      commitsBefore = counts.commits;
      commitStarted = true;
      return baseRepo.commitBatch(input);
    };
    const coordinator = makeCoordinator(log, repoView, config.owner);
    await coordinator.runOnce({ discover: true });
    clearInterval(poll);
  } else if (config.mode === 'timed-kill-after-commit') {
    repoView.commitBatch = (input) => {
      const pending = baseRepo.commitBatch(input);
      pending.then((result) => {
        const delay = config.afterCommitDelayMs ?? 20;
        setTimeout(() => {
          writeJson(config.markerPath, {
            stage: 'timed-kill-just-after-commit',
            pid: process.pid,
            delayMs: delay,
            sessionId: result.sessionId,
            mode: result.mode,
            factsInserted: result.factsInserted,
            factsTotal: result.factsTotal,
            epoch: result.epoch,
            status: result.status,
            at: Date.now(),
          });
          process.exit(46);
        }, delay);
      }, (error) => {
        writeJson(config.markerPath, {
          stage: 'commit-rejected', pid: process.pid, error: String(error), at: Date.now(),
        });
        process.exit(47);
      });
      return pending;
    };
    const coordinator = makeCoordinator(log, repoView, config.owner);
    const worked = await coordinator.runOnce({ discover: true });
    writeJson(config.returnedMarkerPath, {
      stage: 'coordinator-runOnce-returned-before-timer',
      pid: process.pid,
      worked,
      at: Date.now(),
    });
    // Deliberately stay alive until the post-commit timer kills this process.
    await new Promise(() => {});
  } else if (config.mode === 'successor') {
    const coordinator = makeCoordinator(log, repoView, config.owner);
    const sessionIds = config.sessionIds ?? Object.keys(sessions);
    const expectedFacts = config.expectedFacts
      ?? Object.fromEntries(Object.entries(sessions).map(([id, spec]) => [id, spec.compactions ?? 0]));
    let before = null;
    let replaySettled = true;
    if (config.recheck) {
      before = await snapshot(baseRepo, sessionIds);
      const primary = config.recheckSessionId ?? sessionIds[0];
      const row = before.sources[primary];
      await baseRepo.requestRecheck({
        sessionId: primary,
        now: Date.now(),
        reason: config.recheckReason ?? 'acceptance-replay',
        logIdentity: row.logIdentity,
        targetSeq: row.targetSeq,
      });
      replaySettled = false;
    }
    const started = Date.now();
    const timeoutMs = config.timeoutMs ?? 12_000;
    let attempts = 0;
    let workedCount = 0;
    let done = false;
    while (Date.now() - started < timeoutMs) {
      const state = await readiness(baseRepo, expectedFacts);
      if (state.ready && replaySettled) {
        done = true;
        break;
      }
      if (state.ready && config.recheck) {
        const primary = config.recheckSessionId ?? sessionIds[0];
        const beforeRow = before.sources[primary];
        const row = state.rows[primary].row;
        if (row.leaseEpoch > beforeRow.leaseEpoch && row.status === 'ready') {
          replaySettled = true;
          done = true;
          break;
        }
      }
      const worked = await coordinator.runOnce({ discover: true });
      attempts += 1;
      if (worked) workedCount += 1;
      await sleep(config.pollMs ?? 10);
    }
    const final = await snapshot(baseRepo, sessionIds);
    await store.close();
    store = undefined;
    writeJson(config.resultPath, {
      ok: done,
      timeout: !done,
      pid: process.pid,
      owner: config.owner,
      attempts,
      workedCount,
      elapsedMs: Date.now() - started,
      events,
      before,
      final,
    });
    return;
  } else {
    throw new Error(`unknown crash child mode: ${String(config.mode)}`);
  }
  // Reaching here means a crash boundary unexpectedly completed without exiting.
  writeJson(config.resultPath ?? config.markerPath, {
    stage: 'unexpected-clean-return',
    mode: config.mode,
    pid: process.pid,
    at: Date.now(),
  });
  process.exit(90);
}

try {
  await main();
} catch (error) {
  try {
    await store?.close();
  } catch { /* keep original error */ }
  writeJson(config.resultPath ?? config.markerPath, {
    stage: 'fixture-error',
    mode: config.mode,
    pid: process.pid,
    error: error instanceof Error ? error.message : String(error),
    stack: error instanceof Error ? error.stack : undefined,
  });
  process.exit(99);
}
