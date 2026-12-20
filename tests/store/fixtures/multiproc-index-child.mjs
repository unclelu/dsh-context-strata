/**
 * 真实 OS 子进程：打开同一个本地 SQLite 的 StoreClient / IndexRepository /
 * IndexCoordinator，通过 Node IPC 接收控制命令并回报实际 Worker 读写结果。
 *
 * 日志来自进程内 MemoryLog；每个子进程拥有自己的 StoreClient（写 Worker +
 * 只读 Worker）、IndexCoordinator 实例和 watchChanges 监听器。
 */
import { openStore } from '../../../dist/store/store-client.js';
import { IndexRepository } from '../../../dist/store/index-repository.js';
import { IndexCoordinator } from '../../../dist/indexing/coordinator.js';
import { MemoryLog } from './test-log.mjs';

const config = JSON.parse(process.argv[2] ?? '{}');
const log = new MemoryLog(config.sessions ?? {});
let store;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function send(message) {
  if (typeof process.send === 'function') process.send(message);
}

async function main() {
  store = await openStore({
    dbPath: config.dbPath,
    readWorkers: 1,
    readWatchIntervalMs: config.readWatchIntervalMs ?? 5,
  });
  const baseRepo = new IndexRepository(store);
  const watch = { notifications: 0, nonZeroArgNotifications: 0, lastAt: null };
  store.watchChanges((...args) => {
    watch.notifications += 1;
    if (args.length !== 0) watch.nonZeroArgNotifications += 1;
    watch.lastAt = Date.now();
  });
  const callLog = [];
  const repoView = {};
  for (const name of [
    'registerSource', 'requestRecheck', 'claim', 'renewLease',
    'commitBatch', 'settleWithoutBatch', 'source',
  ]) {
    repoView[name] = (...args) => baseRepo[name](...args);
  }
  repoView.claim = async (input) => {
    const lease = await baseRepo.claim(input);
    callLog.push({
      op: 'claim',
      at: Date.now(),
      sessionId: input.sessionId,
      owner: input.owner,
      now: input.now,
      result: lease ? { epoch: lease.epoch, leaseUntil: lease.leaseUntil, owner: lease.owner } : null,
    });
    return lease;
  };
  repoView.commitBatch = async (input) => {
    const result = await baseRepo.commitBatch(input);
    callLog.push({
      op: 'commitBatch',
      at: Date.now(),
      sessionId: input.lease.sessionId,
      owner: input.lease.owner,
      epoch: input.lease.epoch,
      mode: input.mode,
      facts: input.facts.length,
      result: {
        factsInserted: result.factsInserted,
        factsTotal: result.factsTotal,
        epoch: result.epoch,
        status: result.status,
      },
    });
    return result;
  };
  const coordinator = new IndexCoordinator({
    repository: repoView,
    logSource: log,
    owner: config.owner,
    now: () => Date.now(),
    leaseMs: config.leaseMs ?? 2_500,
    batchSize: config.batchSize ?? 4,
    discoveryIntervalMs: 60_000,
    idlePollMs: config.idlePollMs ?? 10,
    baseBackoffMs: 20,
    maxBackoffMs: 100,
    missingConfirmations: 1,
  });

  async function readiness(expectedFacts) {
    const rows = {};
    for (const [id, expected] of Object.entries(expectedFacts)) {
      const row = await baseRepo.source(id);
      const facts = await baseRepo.facts(id);
      rows[id] = { row, facts };
      if (!row || row.status !== 'ready' || facts.length !== expected) return { ready: false, rows };
    }
    return { ready: true, rows };
  }

  async function snapshot(sessionIds) {
    const sources = {};
    const facts = {};
    const stats = {};
    for (const id of sessionIds) {
      sources[id] = await baseRepo.source(id);
      facts[id] = await baseRepo.facts(id);
      stats[id] = await baseRepo.sessionStats(id);
    }
    return {
      pid: process.pid,
      owner: config.owner,
      sources,
      facts,
      stats,
      rollup: await baseRepo.rollup(),
      watch: { ...watch },
    };
  }

  async function drain(expectedFacts, timeoutMs) {
    const started = Date.now();
    const from = callLog.length;
    let rounds = 0;
    let workedCount = 0;
    let done = false;
    while (Date.now() - started < timeoutMs) {
      const state = await readiness(expectedFacts);
      if (state.ready) {
        done = true;
        break;
      }
      const worked = await coordinator.runOnce({ discover: true });
      rounds += 1;
      if (worked) workedCount += 1;
      await sleep(worked ? 1 : 5);
    }
    return {
      done,
      timeout: !done,
      rounds,
      workedCount,
      elapsedMs: Date.now() - started,
      events: callLog.slice(from),
      watch: { ...watch },
    };
  }

  async function handle(message) {
    switch (message.cmd) {
      case 'drain': {
        const result = await drain(message.expectedFacts, message.timeoutMs ?? 15_000);
        return {
          ...result,
          snapshot: await snapshot(message.querySessions ?? Array.from(log.sessions.keys())),
        };
      }
      case 'addAndIndex': {
        log.addSession(message.sessionId, message.spec);
        const expected = { [message.sessionId]: message.spec.compactions ?? 0 };
        const result = await drain(expected, message.timeoutMs ?? 10_000);
        return {
          ...result,
          snapshot: await snapshot(message.querySessions ?? Array.from(log.sessions.keys())),
        };
      }
      case 'query':
        return { snapshot: await snapshot(message.sessions) };
      case 'claimOnce': {
        const lease = await repoView.claim({
          sessionId: message.sessionId,
          owner: config.owner,
          now: Date.now(),
          leaseMs: message.leaseMs ?? 1_000,
        });
        return {
          lease,
          source: await baseRepo.source(message.sessionId),
          event: callLog[callLog.length - 1],
        };
      }
      case 'shutdown': {
        const result = { pid: process.pid, watch: { ...watch } };
        await store.close();
        store = undefined;
        setTimeout(() => process.exit(0), 20);
        return result;
      }
      default:
        throw new Error(`unknown multiprocess command: ${String(message.cmd)}`);
    }
  }

  process.on('message', (message) => {
    if (!message || message.type !== 'request') return;
    void handle(message).then(
      (result) => send({ type: 'response', id: message.id, ok: true, result }),
      (error) => send({
        type: 'response',
        id: message.id,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined,
      }),
    );
  });
  send({ type: 'ready', pid: process.pid, owner: config.owner });
}

main().catch(async (error) => {
  try { await store?.close(); } catch { /* keep original error */ }
  send({
    type: 'fatal',
    pid: process.pid,
    error: error instanceof Error ? error.message : String(error),
    stack: error instanceof Error ? error.stack : undefined,
  });
  setTimeout(() => process.exit(98), 20);
});
