/**
 * IndexCoordinator start/stop 后台循环接线（真实 SQLite + 精简 fake 日志源）：
 *
 * - start() 在没有任何 notifyPersisted 的情况下按 discoveryIntervalMs 周期发现新会话；
 * - start() 幂等；stop() 结束后不再发现/提交/触发 onInvalidated，可重复调用；
 * - notifyPersisted(priority:true/false) 唤醒处于长等待的循环，立即处理追加事件并
 *   在提交结果后调用 onInvalidated（只读失效提示）。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session';
import type { LogRecord } from '../../src/core/compression-log.js';
import { IndexCoordinator } from '../../src/indexing/coordinator.js';
import type {
  SessionLogHandle,
  SessionLogPersistence,
  SessionLogSnapshot,
} from '../../src/ports/session-log-source.js';
import { IndexRepository } from '../../src/store/index-repository.js';
import { openStore } from '../../src/store/store-client.js';

const dirs: string[] = [];
const stores: Awaited<ReturnType<typeof openStore>>[] = [];
const coordinators: IndexCoordinator[] = [];

afterEach(async () => {
  for (const c of coordinators.splice(0).reverse()) await c.stop().catch(() => undefined);
  for (const s of stores.splice(0).reverse()) await s.close().catch(() => undefined);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function header(id: string, createdAt = 1_700_000_000_000): SessionHeader {
  return { version: 4, id, createdAt, cwd: 'D:\\work', isSeeded: false } as SessionHeader;
}

const CHECKPOINT_TEXT = 'summary line\n\n[originals: h1..h2 · context_retrieve]';

function records(id: string, startSeq = 0, gross = 100, time = 1000): LogRecord[] {
  return [
    { seq: startSeq, time, type: 'compaction/start', data: { compactionId: id, turn: 1 } },
    {
      seq: startSeq + 1, time: time + 1, type: 'compaction/summary',
      data: {
        compactionId: id, turn: 1,
        summary: [{ type: 'text', text: 'model summary only' }],
        shadowedRange: { startSeq: 10, endSeq: 11 },
        shadowedSeqs: [10, 11],
        shadowedTokenCount: gross,
        provider: 'p', model: 'm',
      },
    },
    {
      seq: startSeq + 2, time: time + 2, type: 'user/message',
      data: {
        role: 'user', content: [{ type: 'text', text: CHECKPOINT_TEXT }],
        source: { kind: 'compact-checkpoint', compactionId: id },
      },
      surfaceOp: { op: 'replace', startSeq: 10, endSeq: 11 },
      sourceEventSeqs: [10, 11],
    },
    { seq: startSeq + 3, time: time + 3, type: 'compaction/end', data: { compactionId: id, turn: 1 } },
  ];
}

type StoredSession = { header: SessionHeader; events: LogRecord[] };

/** 只读内存日志源；记录 list 调用次数以断言周期发现/停止。 */
class FakeSessionLogs implements SessionLogPersistence {
  readonly sessions = new Map<string, StoredSession>();
  listCalls = 0;

  constructor() {
    this.sessions.set('s1', { header: header('s1'), events: [] });
  }

  add(id: string, next: LogRecord[]): void {
    const session = this.sessions.get(id);
    if (!session) throw new Error(`unknown test session ${id}`);
    session.events.push(...next);
  }

  async list(options?: { signal?: AbortSignal }): Promise<readonly SessionLogSnapshot[]> {
    this.listCalls += 1;
    if (options?.signal?.aborted) {
      const error = new Error('aborted');
      error.name = 'AbortError';
      throw error;
    }
    return [...this.sessions.entries()].map(([id, session]) => ({
      header: session.header,
      revision: session.events.length,
      eventCount: session.events.length,
    }));
  }

  async stat(id: string, options?: { signal?: AbortSignal }): Promise<SessionLogSnapshot | undefined> {
    if (options?.signal?.aborted) {
      const error = new Error('aborted');
      error.name = 'AbortError';
      throw error;
    }
    const session = this.sessions.get(id);
    if (!session) {
      const error = new Error(`missing ${id}`);
      error.name = 'SessionPersistenceNotFoundError';
      throw error;
    }
    return { header: session.header, revision: session.events.length, eventCount: session.events.length };
  }

  async open(id: string, _access: 'read', options?: { signal?: AbortSignal }): Promise<SessionLogHandle> {
    if (options?.signal?.aborted) {
      const error = new Error('aborted');
      error.name = 'AbortError';
      throw error;
    }
    const session = this.sessions.get(id);
    if (!session) {
      const error = new Error(`missing ${id}`);
      error.name = 'SessionPersistenceNotFoundError';
      throw error;
    }
    return {
      id,
      header: session.header,
      read: async (offset, length, readOptions) => {
        if (readOptions?.signal?.aborted) {
          const error = new Error('aborted');
          error.name = 'AbortError';
          throw error;
        }
        const start = offset ?? 0;
        const end = length === undefined ? undefined : start + length;
        return { events: session.events.slice(start, end) as unknown as SessionEvent[] };
      },
      close: async () => undefined,
    };
  }
}

async function database() {
  const dir = mkdtempSync(join(tmpdir(), 'strata-coordinator-loop-'));
  dirs.push(dir);
  const dbPath = join(dir, 'strata.sqlite3');
  const store = await openStore({ dbPath, readWorkers: 1 });
  stores.push(store);
  return { repo: new IndexRepository(store) };
}

function makeCoordinator(
  logs: FakeSessionLogs,
  repo: IndexRepository,
  overrides: Partial<ConstructorParameters<typeof IndexCoordinator>[0]> = {},
): IndexCoordinator {
  const coordinator = new IndexCoordinator({
    repository: repo,
    logSource: logs,
    owner: 'owner-loop-test',
    leaseMs: 5000,
    batchSize: 10,
    discoveryIntervalMs: 40,
    idlePollMs: 10,
    baseBackoffMs: 10,
    maxBackoffMs: 40,
    ...overrides,
  });
  coordinators.push(coordinator);
  return coordinator;
}

async function waitFor(predicate: () => Promise<boolean>, timeoutMs = 4000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('timed out waiting for background indexing');
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('IndexCoordinator start/stop 后台循环', () => {
  it('无通知也周期发现新会话；onInvalidated 每次提交结果后调用；start 幂等、stop 后停止全部循环且可重复 stop', async () => {
    const { repo } = await database();
    const logs = new FakeSessionLogs();
    logs.add('s1', records('strata:one', 0, 100, 1000));
    let invalidated = 0;
    const coordinator = makeCoordinator(logs, repo, {
      discoveryIntervalMs: 40,
      idlePollMs: 10,
      onInvalidated: () => {
        invalidated += 1;
      },
    });

    // start 幂等：重复调用不产生第二条循环或重复事实。
    coordinator.start();
    coordinator.start();

    await waitFor(async () => (await repo.facts('s1')).length === 1);
    expect((await repo.source('s1'))?.status).toBe('ready');
    expect(logs.listCalls).toBeGreaterThanOrEqual(1);
    expect(invalidated).toBeGreaterThanOrEqual(1);
    const invalidatedAfterS1 = invalidated;
    await sleep(120);
    expect(await repo.facts('s1')).toHaveLength(1);
    expect(invalidated).toBe(invalidatedAfterS1);

    // 新会话仅靠周期发现出现，全程没有 notifyPersisted 调用。
    logs.sessions.set('s2', { header: header('s2', 1_700_000_001_000), events: records('strata:two', 0, 200, 2000) });
    await waitFor(async () => (await repo.facts('s2')).length === 1);
    expect((await repo.source('s2'))?.status).toBe('ready');
    expect(invalidated).toBeGreaterThan(invalidatedAfterS1);

    await coordinator.stop();
    await coordinator.stop();
    const callsAtStop = logs.listCalls;
    const invalidatedAtStop = invalidated;
    await sleep(160);
    expect(logs.listCalls).toBe(callsAtStop);
    expect(invalidated).toBe(invalidatedAtStop);
    expect(await repo.facts('s1')).toHaveLength(1);
    expect(await repo.facts('s2')).toHaveLength(1);
  });

  it('notifyPersisted(priority:true) 唤醒长等待循环立即索引追加事件并触发 onInvalidated（不依赖下一轮发现）', async () => {
    const { repo } = await database();
    const logs = new FakeSessionLogs();
    logs.add('s1', records('strata:one', 0, 100, 1000));
    let invalidated = 0;
    const coordinator = makeCoordinator(logs, repo, {
      // 发现/空闲轮询都设为长周期：只有 notifyPersisted 的唤醒能让追加事件被立即处理。
      discoveryIntervalMs: 60_000,
      idlePollMs: 60_000,
      onInvalidated: () => {
        invalidated += 1;
      },
    });
    coordinator.start();
    await waitFor(async () => (await repo.facts('s1')).length === 1);
    expect(invalidated).toBeGreaterThanOrEqual(1);
    const listCallsAtReady = logs.listCalls;
    const invalidatedAtReady = invalidated;

    const second = records('strata:two', 4, 200, 2000);
    logs.add('s1', second);
    coordinator.notifyPersisted('s1', { priority: true });
    await waitFor(async () => (await repo.facts('s1')).length === 2, 2000);
    expect((await repo.source('s1'))?.status).toBe('ready');
    expect(invalidated).toBeGreaterThan(invalidatedAtReady);
    // 唤醒处理经 stat/open/read，不是靠下一轮周期发现。
    expect(logs.listCalls).toBe(listCallsAtReady);

    await coordinator.stop();
    const invalidatedAtStop = invalidated;
    logs.add('s1', records('strata:three', 8, 300, 3000));
    await sleep(120);
    expect(await repo.facts('s1')).toHaveLength(2);
    expect(invalidated).toBe(invalidatedAtStop);
  });

  it('notifyPersisted(priority:false)（宿主 session/event 用的非优先提示）不抛错，追加事件最终仍由周期发现索引', async () => {
    const { repo } = await database();
    const logs = new FakeSessionLogs();
    logs.add('s1', records('strata:one', 0, 100, 1000));
    let invalidated = 0;
    const coordinator = makeCoordinator(logs, repo, {
      discoveryIntervalMs: 30,
      idlePollMs: 10,
      onInvalidated: () => {
        invalidated += 1;
      },
    });
    coordinator.start();
    await waitFor(async () => (await repo.facts('s1')).length === 1);
    logs.add('s1', records('strata:two', 4, 200, 2000));
    expect(() => coordinator.notifyPersisted('s1', { priority: false })).not.toThrow();
    // 非优先提示只唤醒本地队列，不调用 stat 刷新目标序号：追加事件由周期发现补齐。
    await waitFor(async () => (await repo.facts('s1')).length === 2);
    expect((await repo.source('s1'))?.status).toBe('ready');
    expect(invalidated).toBeGreaterThanOrEqual(2);
    await coordinator.stop();
  });
});
