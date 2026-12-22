import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session';
import type { LogRecord } from '../../src/core/compression-log.js';
import { meterTransaction } from '../../src/core/txbuilder.js';
import { IndexCoordinator, COMPRESSION_INDEXER_VERSION } from '../../src/indexing/coordinator.js';
import { sessionLogIdentity } from '../../src/ports/session-log-source.js';
import type {
  SessionLogHandle,
  SessionLogPersistence,
  SessionLogSnapshot,
} from '../../src/ports/session-log-source.js';
import { IndexRepository } from '../../src/store/index-repository.js';
import { StatsQueryRepository } from '../../src/store/stats-queries.js';
import { openStore } from '../../src/store/store-client.js';

const dirs: string[] = [];
const stores: Awaited<ReturnType<typeof openStore>>[] = [];
const coordinators: IndexCoordinator[] = [];

afterEach(async () => {
  for (const c of coordinators.splice(0).reverse()) await c.stop().catch(() => undefined);
  for (const s of stores.splice(0).reverse()) await s.close().catch(() => undefined);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function named(name: string, message = 'detail'): Error {
  const error = new Error(message);
  error.name = name;
  return error;
}

function abortError(): Error {
  const error = new Error('aborted');
  error.name = 'AbortError';
  return error;
}

function header(id = 's1', createdAt = 1_700_000_000_000): SessionHeader {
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

type StoredSession = { header: SessionHeader; events: LogRecord[]; eventCountOverride?: number };

/** 可注入延迟、缺失、暂时/永久错误与会话改写的只读内存日志；每个打开句柄有独立调用计数。 */
class FakeSessionLogs implements SessionLogPersistence {
  readonly sessions = new Map<string, StoredSession>();
  readonly openErrors = new Map<string, unknown>();
  readonly reads: Array<{ id: string; call: number; offset: number | undefined; length: number | undefined }> = [];
  listError: unknown;
  openError: unknown;
  openCalls = 0;
  readCalls = 0;
  readError: ((id: string, call: number, offset: number | undefined) => unknown) | undefined;
  readHook: ((
    id: string,
    call: number,
    offset: number | undefined,
    signal: AbortSignal | undefined,
  ) => Promise<LogRecord[] | undefined> | LogRecord[] | undefined) | undefined;

  constructor(id = 's1') {
    this.sessions.set(id, { header: header(id), events: [] });
  }

  add(id: string, next: LogRecord[]): void {
    const session = this.sessions.get(id);
    if (!session) throw new Error(`unknown test session ${id}`);
    session.events.push(...next);
  }

  async list(options?: { signal?: AbortSignal }): Promise<readonly SessionLogSnapshot[]> {
    if (options?.signal?.aborted) throw abortError();
    if (this.listError !== undefined) throw this.listError;
    return [...this.sessions.entries()].map(([id, session]) => ({
      header: session.header,
      revision: session.events.length,
      eventCount: session.eventCountOverride ?? session.events.length,
    }));
  }

  async stat(id: string, options?: { signal?: AbortSignal }): Promise<SessionLogSnapshot | undefined> {
    if (options?.signal?.aborted) throw abortError();
    if (this.openError !== undefined) throw this.openError;
    const session = this.sessions.get(id);
    if (!session) throw named('SessionPersistenceNotFoundError', `missing ${id}`);
    return { header: session.header, revision: session.events.length, eventCount: session.eventCountOverride ?? session.events.length };
  }

  async open(id: string, _access: 'read', options?: { signal?: AbortSignal }): Promise<SessionLogHandle> {
    this.openCalls += 1;
    if (options?.signal?.aborted) throw abortError();
    if (this.openError !== undefined) throw this.openError;
    if (this.openErrors.has(id)) throw this.openErrors.get(id);
    const session = this.sessions.get(id);
    if (!session) throw named('SessionPersistenceNotFoundError', `missing ${id}`);
    let call = 0;
    return {
      id,
      header: session.header,
      read: async (offset, length, readOptions) => {
        call += 1;
        this.readCalls += 1;
        this.reads.push({ id, call, offset, length });
        const signal = readOptions?.signal;
        if (signal?.aborted) throw abortError();
        const injected = this.readError?.(id, call, offset);
        if (injected !== undefined) throw injected;
        const override = await this.readHook?.(id, call, offset, signal);
        if (signal?.aborted) throw abortError();
        if (override !== undefined) return { events: override as unknown as SessionEvent[] };
        const start = offset ?? 0;
        const end = length === undefined ? undefined : start + length;
        return { events: session.events.slice(start, end) as unknown as SessionEvent[] };
      },
      close: async () => undefined,
    };
  }
}

function fakeClock(start = 10_000) {
  let value = start;
  return {
    now: () => value,
    set: (next: number) => { value = next; },
    advance: (ms: number) => { value += ms; },
  };
}

async function database(readWorkers = 1) {
  const dir = mkdtempSync(join(tmpdir(), 'strata-coordinator-'));
  dirs.push(dir);
  const dbPath = join(dir, 'strata.sqlite3');
  const store = await openStore({ dbPath, readWorkers });
  stores.push(store);
  return { dbPath, store, repo: new IndexRepository(store) };
}

function makeCoordinator(logs: FakeSessionLogs, repo: IndexRepository, clock: ReturnType<typeof fakeClock>, overrides: Partial<ConstructorParameters<typeof IndexCoordinator>[0]> = {}) {
  const coordinator = new IndexCoordinator({
    repository: repo,
    logSource: logs,
    owner: 'owner-test',
    now: clock.now,
    leaseMs: 1000,
    batchSize: 10,
    discoveryIntervalMs: 60_000,
    idlePollMs: 20,
    baseBackoffMs: 100,
    maxBackoffMs: 400,
    ...overrides,
  });
  coordinators.push(coordinator);
  return coordinator;
}

async function drain(coordinator: IndexCoordinator, rounds = 20): Promise<number> {
  let count = 0;
  while (count < rounds && await coordinator.runOnce()) count += 1;
  return count;
}

async function waitFor(predicate: () => Promise<boolean>, timeoutMs = 8000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('timed out waiting for background indexing');
}

describe('IndexCoordinator with real SQLite and real worker boundaries', () => {
  it('indexes once, resumes appended batches from the committed offset, keeps open attempts across pending commits, and never duplicates facts', async () => {
    const { repo } = await database();
    const logs = new FakeSessionLogs();
    logs.add('s1', records('strata:one', 0, 100, 1000));
    const clock = fakeClock(10_000);
    const coordinator = makeCoordinator(logs, repo, clock, { batchSize: 2 });

    expect(await coordinator.runOnce({ discover: true })).toBe(true);
    let row = await repo.source('s1');
    expect(row).toMatchObject({
      status: 'ready', coveredSeq: 3, targetSeq: 3, readOffset: 4,
      indexerVersion: COMPRESSION_INDEXER_VERSION, lastErrorCode: null,
    });
    expect(await repo.facts('s1')).toEqual([expect.objectContaining({ compactionId: 'strata:one', grossTokens: 100 })]);

    const second = records('strata:two', 4, 200, 2000);
    logs.add('s1', second);
    logs.reads.length = 0;
    coordinator.notifyPersisted('s1', { priority: true });

    expect(await coordinator.runOnce()).toBe(true);
    row = await repo.source('s1');
    expect(row).toMatchObject({ status: 'pending', coveredSeq: 5, targetSeq: 7, readOffset: 6, indexerVersion: COMPRESSION_INDEXER_VERSION });
    expect(await repo.facts('s1')).toHaveLength(1);
    expect(await repo.sessionStats('s1')).toMatchObject({ compressCount: 1, grossSum: 100 });

    expect(await coordinator.runOnce()).toBe(true);
    row = await repo.source('s1');
    expect(row).toMatchObject({ status: 'pending', coveredSeq: 7, targetSeq: 7, readOffset: 8 });
    expect(await repo.facts('s1')).toHaveLength(2);

    expect(await coordinator.runOnce()).toBe(true);
    row = await repo.source('s1');
    expect(row).toMatchObject({ status: 'ready', coveredSeq: 7, targetSeq: 7, readOffset: 8 });

    expect(logs.reads.map((read) => [read.offset, read.length])).toEqual([[4, 2], [6, 2], [8, 2]]);
    const expectedSummary = meterTransaction(100, CHECKPOINT_TEXT).summaryTokens;
    const expectedSecondSummary = meterTransaction(200, CHECKPOINT_TEXT).summaryTokens;
    expect(await repo.sessionStats('s1')).toMatchObject({
      compressCount: 2, computableCount: 2, grossSum: 300,
      summarySum: expectedSummary + expectedSecondSummary, netSum: 300 - expectedSummary - expectedSecondSummary,
    });
    expect(await repo.rollup()).toMatchObject({ coveredCount: 1, pendingCount: 0, compressCount: 2, netSum: 300 - expectedSummary - expectedSecondSummary });
  });

  it('resumes an unfinished compaction from the leased open state after a later hint', async () => {
    const { repo } = await database();
    const logs = new FakeSessionLogs();
    const first = records('strata:one', 0, 100, 1000);
    const second = records('strata:two', 4, 200, 2000);
    logs.add('s1', [...first, ...second.slice(0, 2)]);
    const clock = fakeClock(10_000);
    const coordinator = makeCoordinator(logs, repo, clock);

    expect(await coordinator.runOnce({ discover: true })).toBe(true);
    expect(await repo.source('s1')).toMatchObject({ status: 'ready', coveredSeq: 5, targetSeq: 5, readOffset: 6 });
    expect(await repo.facts('s1')).toEqual([expect.objectContaining({ compactionId: 'strata:one' })]);

    logs.add('s1', second.slice(2));
    logs.reads.length = 0;
    coordinator.notifyPersisted('s1', { priority: true });
    expect(await coordinator.runOnce()).toBe(true);
    expect(logs.reads.map((read) => [read.offset, read.length])).toEqual([[6, 10]]);
    expect(await repo.source('s1')).toMatchObject({ status: 'ready', coveredSeq: 7, targetSeq: 7, readOffset: 8 });
    const facts = await repo.facts('s1');
    expect(facts.map((fact) => fact.compactionId).sort()).toEqual(['strata:one', 'strata:two']);
    expect(facts.find((fact) => fact.compactionId === 'strata:two')).toMatchObject({ grossTokens: 200, startSeq: 4, endSeq: 7 });
  });

  it('does not steal an active lease but takes over an expired one without losing progress semantics', async () => {
    const { repo } = await database();
    const logs = new FakeSessionLogs();
    logs.add('s1', records('strata:one'));
    const identity = sessionLogIdentity(header('s1'));
    const clock = fakeClock(10_000);
    await repo.registerSource({ sessionId: 's1', logIdentity: identity, targetSeq: 3, now: 10_000 });
    const crashed = await repo.claim({ sessionId: 's1', owner: 'crashed-owner', now: 10_000, leaseMs: 100 });
    expect(crashed).not.toBeNull();
    const successor = makeCoordinator(logs, repo, clock, { owner: 'successor', leaseMs: 100 });

    successor.notifyPersisted('s1', { priority: true });
    // stat 能看到会话，但来源正被活跃租约持有；此时不抢占且不写任何事实。
    expect(await successor.runOnce()).toBe(false);
    expect(logs.openCalls).toBe(0);
    expect((await repo.source('s1'))?.leaseOwner).toBe('crashed-owner');
    expect(await repo.facts('s1')).toEqual([]);

    clock.set(10_100);
    expect(await successor.runOnce()).toBe(true);
    const row = await repo.source('s1');
    expect(row).toMatchObject({ status: 'ready', coveredSeq: 3, targetSeq: 3 });
    expect(row?.leaseOwner).toBeNull();
    expect(await repo.facts('s1')).toEqual([expect.objectContaining({ compactionId: 'strata:one' })]);
  });

  it('requires repeated missing confirmations, marks unavailable without deleting facts, then resumes on reappearance', async () => {
    const { repo } = await database();
    const logs = new FakeSessionLogs();
    logs.add('s1', records('strata:one'));
    const clock = fakeClock(10_000);
    const coordinator = makeCoordinator(logs, repo, clock, { missingConfirmations: 3, baseBackoffMs: 100 });

    expect(await coordinator.runOnce({ discover: true })).toBe(true);
    expect(await repo.facts('s1')).toHaveLength(1);

    // stat 仍能看到元数据，但真正打开读取时确认日志已缺失：只有 open 失败。
    logs.openErrors.set('s1', named('SessionPersistenceNotFoundError', 'log vanished'));
    coordinator.notifyPersisted('s1', { priority: true });
    expect(await coordinator.runOnce()).toBe(true);
    let row = await repo.source('s1');
    expect(row).toMatchObject({ status: 'retry_wait', lastErrorCode: 'log-missing', lastErrorText: 'log-missing', attemptCount: 2 });
    expect(row?.nextAttemptAt).toBe(clock.now() + 100);
    expect(await repo.facts('s1')).toHaveLength(1);

    clock.set(row!.nextAttemptAt!);
    expect(await coordinator.runOnce()).toBe(true);
    row = await repo.source('s1');
    expect(row).toMatchObject({ status: 'retry_wait', lastErrorCode: 'log-missing', attemptCount: 3 });
    expect(row?.nextAttemptAt).toBe(clock.now() + 200);

    clock.set(row!.nextAttemptAt!);
    expect(await coordinator.runOnce()).toBe(true);
    row = await repo.source('s1');
    expect(row).toMatchObject({ status: 'source_unavailable', lastErrorCode: 'log-missing', attemptCount: 4 });
    expect(row?.nextAttemptAt).toBeNull();
    expect(await repo.facts('s1')).toHaveLength(1);
    expect(await repo.rollup()).toMatchObject({ unavailableCount: 1, coveredCount: 0, compressCount: 1 });

    logs.openErrors.delete('s1');
    coordinator.notifyPersisted('s1', { priority: true });
    expect(await coordinator.runOnce()).toBe(true);
    row = await repo.source('s1');
    expect(row).toMatchObject({ status: 'ready', coveredSeq: 3, targetSeq: 3, lastErrorCode: null });
    expect(await repo.facts('s1')).toEqual([expect.objectContaining({ compactionId: 'strata:one' })]);
  });

  it('marks malformed logs failed while retaining prior facts, ignores automatic hints, and only rechecks on explicit retry', async () => {
    const { repo } = await database();
    const logs = new FakeSessionLogs();
    logs.add('s1', records('strata:one'));
    const clock = fakeClock(10_000);
    const coordinator = makeCoordinator(logs, repo, clock);

    expect(await coordinator.runOnce({ discover: true })).toBe(true);
    logs.add('s1', [
      { seq: 4, time: 3000, type: 'compaction/start', data: { compactionId: 'strata:bad', turn: 1 } },
      {
        seq: 5, time: 3001, type: 'compaction/summary',
        data: { compactionId: 'strata:missing-start', turn: 1, shadowedSeqs: [1], shadowedTokenCount: 50 },
      },
    ]);
    coordinator.notifyPersisted('s1', { priority: true });
    expect(await coordinator.runOnce()).toBe(true);
    let row = await repo.source('s1');
    expect(row).toMatchObject({ status: 'failed', coveredSeq: 3, readOffset: 4, lastErrorCode: 'malformed-compaction-log' });
    expect(row?.lastErrorText).toBe('malformed-compaction-log');
    expect(await repo.facts('s1')).toEqual([expect.objectContaining({ compactionId: 'strata:one' })]);
    expect(await repo.rollup()).toMatchObject({ failedCount: 1, coveredCount: 0, compressCount: 1 });
    const opensBeforeHint = logs.openCalls;

    coordinator.notifyPersisted('s1', { priority: true });
    expect(await coordinator.runOnce()).toBe(false);
    expect(logs.openCalls).toBe(opensBeforeHint);
    row = await repo.source('s1');
    expect(row?.status).toBe('failed');
    expect(await repo.facts('s1')).toHaveLength(1);

    // 修复同一身份下的坏段落后，只有显式重试才重新认领。
    const session = logs.sessions.get('s1')!;
    session.events = [...records('strata:one'), ...records('strata:two', 4, 200, 4000)];
    await coordinator.retry('s1');
    expect(await coordinator.runOnce()).toBe(true);
    row = await repo.source('s1');
    expect(row).toMatchObject({ status: 'ready', coveredSeq: 7, targetSeq: 7, lastErrorCode: null });
    expect((await repo.facts('s1')).map((fact) => fact.compactionId).sort()).toEqual(['strata:one', 'strata:two']);
  });

  it('retries temporary failures with capped exponential backoff and recovers without losing prior batches', async () => {
    const { repo } = await database();
    const logs = new FakeSessionLogs();
    logs.add('s1', records('strata:one'));
    const clock = fakeClock(10_000);
    const coordinator = makeCoordinator(logs, repo, clock, { baseBackoffMs: 100, maxBackoffMs: 400 });
    let failures = 4;
    logs.readError = () => {
      if (failures > 0) {
        failures -= 1;
        return named('Error', 'transient disk read failure');
      }
      return undefined;
    };

    expect(await coordinator.runOnce({ discover: true })).toBe(true);
    let row = await repo.source('s1');
    expect(row).toMatchObject({ status: 'retry_wait', lastErrorCode: 'log-read-failed:Error', attemptCount: 1 });
    expect(row?.nextAttemptAt).toBe(clock.now() + 100);
    expect(await repo.facts('s1')).toEqual([]);

    for (const expectedDelay of [200, 400, 400]) {
      row = await repo.source('s1');
      clock.set(row!.nextAttemptAt!);
      expect(await coordinator.runOnce()).toBe(true);
      row = await repo.source('s1');
      expect(row?.status).toBe('retry_wait');
      expect(row?.nextAttemptAt).toBe(clock.now() + expectedDelay);
    }
    expect(await repo.facts('s1')).toEqual([]);

    clock.set((await repo.source('s1'))!.nextAttemptAt!);
    expect(await coordinator.runOnce()).toBe(true);
    row = await repo.source('s1');
    expect(row).toMatchObject({ status: 'ready', coveredSeq: 3, lastErrorCode: null });
    expect(await repo.facts('s1')).toEqual([expect.objectContaining({ compactionId: 'strata:one' })]);
  });

  it('aborts an in-flight read on stop, waits for it, and lets another instance take over the expired lease', async () => {
    const { repo } = await database();
    const logs = new FakeSessionLogs();
    logs.add('s1', records('strata:one'));
    const clock = fakeClock(10_000);
    let markStarted!: () => void;
    const readStarted = new Promise<void>((resolve) => { markStarted = resolve; });
    let blockReads = true;
    logs.readHook = async (_id, _call, _offset, signal) => {
      if (!blockReads) return undefined;
      markStarted();
      await new Promise<void>((_resolve, reject) => {
        const onAbort = () => reject(abortError());
        if (signal?.aborted) onAbort();
        else signal?.addEventListener('abort', onAbort, { once: true });
      });
      return undefined;
    };
    const first = makeCoordinator(logs, repo, clock, { owner: 'first', leaseMs: 100, idlePollMs: 1000 });
    first.start();
    await readStarted;
    await first.stop();
    expect(first.running).toBe(false);

    let row = await repo.source('s1');
    expect(row).toMatchObject({ status: 'indexing', leaseOwner: 'first' });
    expect(await repo.facts('s1')).toEqual([]);

    blockReads = false;
    clock.set((row!.leaseUntil ?? clock.now()) + 1);
    const second = makeCoordinator(logs, repo, clock, { owner: 'second', leaseMs: 100 });
    expect(await second.runOnce({ discover: true })).toBe(true);
    row = await repo.source('s1');
    expect(row).toMatchObject({ status: 'ready', coveredSeq: 3, targetSeq: 3 });
    expect(row?.leaseOwner).toBeNull();
    expect(await repo.facts('s1')).toEqual([expect.objectContaining({ compactionId: 'strata:one' })]);
  });

  it('concurrently running coordinators on the same database produce each fact once', async () => {
    const { repo } = await database(2);
    const logs = new FakeSessionLogs();
    logs.add('s1', records('strata:one', 0, 100, 1000));
    const clock = fakeClock(10_000);
    const a = makeCoordinator(logs, repo, clock, { owner: 'a', batchSize: 10 });
    const b = makeCoordinator(logs, repo, clock, { owner: 'b', batchSize: 10 });
    // 第二份压缩在首批索引之后才出现，两个实例都可能收到提示。
    a.start();
    b.start();
    await waitFor(async () => (await repo.source('s1'))?.status === 'ready');
    const second = records('strata:two', 4, 200, 2000);
    logs.add('s1', second);
    a.notifyPersisted('s1', { priority: true });
    b.notifyPersisted('s1', { priority: true });
    await waitFor(async () => {
      const row = await repo.source('s1');
      return row?.status === 'ready' && row.coveredSeq === 7 && (await repo.facts('s1')).length === 2;
    });
    await a.stop();
    await b.stop();
    expect((await repo.facts('s1')).map((fact) => fact.compactionId).sort()).toEqual(['strata:one', 'strata:two']);
    expect(await repo.rollup()).toMatchObject({ coveredCount: 1, pendingCount: 0, compressCount: 2, grossSum: 300 });
  });

  it('rebuilds atomically when the header identity changes, removing stale facts and resetting in-memory cursor state', async () => {
    const { repo } = await database();
    const logs = new FakeSessionLogs();
    logs.add('s1', records('strata:old', 0, 100, 1000));
    const clock = fakeClock(10_000);
    const coordinator = makeCoordinator(logs, repo, clock);
    expect(await coordinator.runOnce({ discover: true })).toBe(true);
    expect(await repo.facts('s1')).toEqual([expect.objectContaining({ compactionId: 'strata:old' })]);

    const session = logs.sessions.get('s1')!;
    session.header = header('s1', 1_800_000_000_000);
    session.events = records('strata:new', 0, 300, 5000);
    // 同一个协调器实例只通过下一次名单补查看到新身份，不依赖内存里的旧身份标记。
    expect(await coordinator.runOnce({ discover: true })).toBe(true);
    const row = await repo.source('s1');
    expect(row).toMatchObject({ status: 'ready', coveredSeq: 3, targetSeq: 3, readOffset: 4, indexerVersion: COMPRESSION_INDEXER_VERSION });
    const facts = await repo.facts('s1');
    expect(facts).toEqual([expect.objectContaining({ compactionId: 'strata:new', grossTokens: 300 })]);
    expect(await repo.sessionStats('s1')).toMatchObject({ compressCount: 1, grossSum: 300 });
  });

  it('replaces when a stale snapshot target overstates the log, so ready never claims progress it did not read', async () => {
    const { repo } = await database();
    const logs = new FakeSessionLogs();
    logs.add('s1', records('strata:one', 0, 100, 1000));
    const clock = fakeClock(10_000);
    const coordinator = makeCoordinator(logs, repo, clock);
    expect(await coordinator.runOnce({ discover: true })).toBe(true);
    expect(await repo.source('s1')).toMatchObject({ status: 'ready', coveredSeq: 3, targetSeq: 3 });

    logs.sessions.get('s1')!.eventCountOverride = 10;
    coordinator.notifyPersisted('s1', { priority: true });
    expect(await coordinator.runOnce()).toBe(true);
    const row = await repo.source('s1');
    expect(row).toMatchObject({ status: 'ready', coveredSeq: 3, targetSeq: 3, readOffset: 4 });
    expect(await repo.facts('s1')).toEqual([expect.objectContaining({ compactionId: 'strata:one' })]);
  });

  it('restarts an append as one atomic replacement when the first read is not contiguous with committed coverage', async () => {
    const { repo } = await database();
    const logs = new FakeSessionLogs();
    logs.add('s1', records('strata:one', 0, 100, 1000));
    const clock = fakeClock(10_000);
    const coordinator = makeCoordinator(logs, repo, clock);
    expect(await coordinator.runOnce({ discover: true })).toBe(true);

    const second = records('strata:two', 4, 200, 2000);
    logs.add('s1', second);
    let tampered = false;
    logs.readHook = (_id, _call, offset) => {
      if (!tampered && offset === 4) {
        tampered = true;
        return [{ ...second[0]!, seq: 99 }];
      }
      return undefined;
    };
    logs.reads.length = 0;
    coordinator.notifyPersisted('s1', { priority: true });
    expect(await coordinator.runOnce()).toBe(true);
    const row = await repo.source('s1');
    expect(row).toMatchObject({ status: 'ready', coveredSeq: 7, targetSeq: 7, readOffset: 8 });
    expect((await repo.facts('s1')).map((fact) => fact.compactionId).sort()).toEqual(['strata:one', 'strata:two']);
    // 第一次读到了不连续页，随后确实从 0 重建并一次原子替换。
    expect(logs.reads[0]).toMatchObject({ offset: 4 });
    expect(logs.reads.some((read) => read.offset === 0 && read.call > 1)).toBe(true);
  });

  it('keeps historical rows when discovery fails, then rechecks the same identities when listing recovers', async () => {
    const { repo } = await database();
    const logs = new FakeSessionLogs();
    logs.add('s1', records('strata:one'));
    const clock = fakeClock(10_000);
    const coordinator = makeCoordinator(logs, repo, clock);
    expect(await coordinator.runOnce({ discover: true })).toBe(true);
    expect(await repo.facts('s1')).toHaveLength(1);

    logs.listError = named('SessionHandleClosedError', 'list temporarily unavailable');
    await expect(coordinator.runOnce({ discover: true })).resolves.toBe(false);
    expect(await repo.facts('s1')).toHaveLength(1);
    expect(await repo.source('s1')).toMatchObject({ status: 'ready' });

    logs.listError = undefined;
    clock.advance(2000);
    await coordinator.runOnce({ discover: true });
    expect(await repo.facts('s1')).toHaveLength(1);
  });

  it('snapshots the resolved identity into the index commit', async () => {
    const { store, repo } = await database();
    const logs = new FakeSessionLogs();
    logs.add('s1', records('strata:one'));
    const clock = fakeClock(10_000);
    const coordinator = makeCoordinator(logs, repo, clock, {
      resolveSessionIdentity: async () => ({ sessionKind: 'session', name: '快照标题', parentSessionId: null }),
    });
    expect(await coordinator.runOnce({ discover: true })).toBe(true);
    expect(await repo.facts('s1')).toHaveLength(1);

    const queries = new StatsQueryRepository(store);
    const page = await queries.page(10);
    expect(page.sessions).toContainEqual(expect.objectContaining({
      sessionId: 's1', displayName: '快照标题', displayKind: 'session', displayParentSessionId: null,
    }));
  });

  it('keeps indexing when identity resolution fails', async () => {
    const { store, repo } = await database();
    const logs = new FakeSessionLogs();
    logs.add('s1', records('strata:one'));
    const clock = fakeClock(10_000);
    const coordinator = makeCoordinator(logs, repo, clock, {
      resolveSessionIdentity: async () => { throw new Error('projection unavailable'); },
    });
    expect(await coordinator.runOnce({ discover: true })).toBe(true);
    expect(await repo.facts('s1')).toHaveLength(1);

    const queries = new StatsQueryRepository(store);
    const page = await queries.page(10);
    expect(page.sessions).toContainEqual(expect.objectContaining({
      sessionId: 's1', displayName: null, displayKind: null,
    }));
  });
});
