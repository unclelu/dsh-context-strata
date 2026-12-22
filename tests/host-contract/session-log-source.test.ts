import { describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  appendOurTransaction,
  appendExchange,
  append1,
  createProbeSession,
  loadHost,
  loadHostModule,
} from './harness.js';
import {
  LogSourceError,
  classifySessionLogError,
  createSessionLogSource,
  sessionLogIdentity,
  type SessionLogHandle,
  type SessionLogPersistence,
  type SessionLogSnapshot,
} from '../../src/ports/session-log-source.js';
import type { SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session';
import { foldLogPage } from '../../src/indexing/scan.js';
import { METER_VERSION, meterTransaction } from '../../src/core/txbuilder.js';

function header(overrides: Partial<SessionHeader> = {}): SessionHeader {
  return {
    version: 4,
    id: 'session-1',
    createdAt: 1_700_000_000_000,
    cwd: 'D:\\work\\project',
    isSeeded: false,
    ...overrides,
  } as SessionHeader;
}

function named(name: string, message = 'detail'): Error {
  const error = new Error(message);
  error.name = name;
  return error;
}

describe('session log source port', () => {
  it('builds a versioned stable identity from only the canonical immutable header', () => {
    const a = { ...header(), extra: { z: 1, a: [true, null, { y: 2, x: 3 }] } } as unknown as SessionHeader;
    const reordered = Object.fromEntries(Object.entries(a).reverse()) as unknown as SessionHeader;
    const b = header({ cwd: 'D:\\other', createdAt: 1_700_000_000_001 });
    const idA = sessionLogIdentity(a);
    const idB = sessionLogIdentity(b);
    expect(idA).toMatch(/^v1:sha256:[0-9a-f]{64}$/);
    expect(sessionLogIdentity(reordered)).toBe(idA);
    expect(idB).not.toBe(idA);
    expect(sessionLogIdentity(header())).not.toBe(sessionLogIdentity(header({ isSeeded: true })));
    expect(sessionLogIdentity(header())).toMatch(/^v1:sha256:[0-9a-f]{64}$/);
  });

  it('separates explicit missing, retryable temporary, and unintelligible format failures', () => {
    expect(classifySessionLogError(named('SessionPersistenceNotFoundError'))).toMatchObject({ kind: 'missing', code: 'log-missing' });
    expect(classifySessionLogError(named('SessionPersistenceCorruptionError'))).toMatchObject({ kind: 'unintelligible', code: 'log-corrupt' });
    expect(classifySessionLogError(named('SessionFormatUnsupportedError'))).toMatchObject({ kind: 'unintelligible', code: 'log-format-unsupported' });
    expect(classifySessionLogError(named('SessionHandleClosedError'))).toMatchObject({ kind: 'temporary' });
    expect(classifySessionLogError(named('SessionAlreadyOwnedError'))).toMatchObject({ kind: 'temporary' });
    expect(classifySessionLogError(named('Error', 'disk busy')).kind).toBe('temporary');
    expect(classifySessionLogError(new LogSourceError('unintelligible', 'kept', 'x'))).toMatchObject({ kind: 'unintelligible', code: 'kept' });
  });

  it('normalizes list/stat/open/read failures while forwarding read options and close', async () => {
    const events: SessionEvent[] = [];
    let closed = 0;
    let seenSignal: AbortSignal | undefined;
    const raw: SessionLogPersistence = {
      async list() { return []; },
      async stat(): Promise<SessionLogSnapshot | undefined> { return { header: header(), revision: 'r1', eventCount: 0 }; },
      async open(): Promise<SessionLogHandle> {
        return {
          id: 'session-1', header: header(),
          async read(offset, length, options) {
            seenSignal = options?.signal;
            if (offset === 99) throw named('SessionPersistenceCorruptionError', 'bad frame');
            return { events };
          },
          async close() { closed += 1; },
        };
      },
    };
    const source = createSessionLogSource(raw);
    expect(await source.list()).toEqual([]);
    expect(await source.stat('session-1')).toMatchObject({ eventCount: 0 });
    const handle = await source.open('session-1', 'read');
    const abort = new AbortController();
    expect(await handle.read(0, 10, { signal: abort.signal })).toEqual({ events: [] });
    expect(seenSignal).toBe(abort.signal);
    await expect(handle.read(99)).rejects.toMatchObject({ name: 'LogSourceError', kind: 'unintelligible', code: 'log-corrupt' });
    await expect(handle.read(99)).rejects.toBeInstanceOf(LogSourceError);
    await handle.close();
    expect(closed).toBe(1);
  });

  it('maps backend-not-found and list failures without leaking raw exception classes', async () => {
    const raw: SessionLogPersistence = {
      async list() { throw named('SessionHandleClosedError'); },
      async stat() { throw named('SessionPersistenceNotFoundError'); },
      async open() { throw named('SessionFormatUnsupportedError'); },
    };
    const source = createSessionLogSource(raw);
    await expect(source.list()).rejects.toMatchObject({ kind: 'temporary', code: 'log-read-failed:SessionHandleClosedError' });
    await expect(source.stat('x')).rejects.toMatchObject({ kind: 'missing', code: 'log-missing' });
    await expect(source.open('x', 'read')).rejects.toMatchObject({ kind: 'unintelligible', code: 'log-format-unsupported' });
  });
});

describe('rc.4 JSONL persistence through the read-only port', () => {
  it('coexists with a live writer, reads appended segments by event offset, keeps header identity fixed, and closes idempotently', async () => {
    const { Context } = await loadHost();
    const jsonl = await loadHostModule('dsh-session-persistence-jsonl/lib/index.js');
    const dir = await mkdtemp(join(tmpdir(), 'strata-real-log-'));
    const ctx = new Context();
    let writer: any;
    try {
      await ctx.plugin(jsonl, { root: dir, compression: 'none' });
      const persistence = ctx.sessionPersistence;
      const realHeader = header({ id: 'real-session' as any, createdAt: 1_700_000_000_000, cwd: dir });
      writer = await persistence.create(realHeader);
      const events = [
        { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
        { type: 'step/start', seq: 1, time: 2, data: { turn: 1, step: 1 } },
        { type: 'step/end', seq: 2, time: 3, data: { turn: 1, step: 1 } },
        { type: 'turn/end', seq: 3, time: 4, data: { turn: 1, reason: { kind: 'completed' } } },
      ];
      // 真正落盘第一批；写句柄仍打开时由只读端口并存读取。
      await writer.append(events.slice(0, 2));
      const source = createSessionLogSource(persistence);
      const listed = await source.list();
      expect(listed.map((item) => item.header.id)).toContain('real-session');
      const stat = await source.stat('real-session');
      // rc.4 JSONL 的 metadata 快照不承诺 eventCount；协调器必须把缺失当未知并从日志实读终点。
      expect(stat?.header.id).toBe('real-session');
      expect(stat?.eventCount === undefined || stat?.eventCount === 2).toBe(true);
      const reader = await source.open('real-session', 'read');
      const storedHeader = reader.header;
      // 宿主会补全不可变 header（例如 delegationDepth: 0）；来源身份必须取存储头，不能取未规范化的创建入参。
      expect(reader.header).toEqual(storedHeader);
      expect(stat?.header).toEqual(storedHeader);
      const identity = sessionLogIdentity(reader.header);
      expect((await reader.read(0, 1)).events.map((event) => [event.seq, event.type])).toEqual([[0, 'turn/start']]);
      expect((await reader.read(1, 10)).events.map((event) => event.seq)).toEqual([1]);
      expect((await reader.read(2, 10)).events).toEqual([]);

      // 写句柄继续追加后，已有的读句柄与新开读句柄都能从指定偏移读到新片段。
      await writer.append(events.slice(2));
      expect((await reader.read(2, 10)).events.map((event) => event.seq)).toEqual([2, 3]);
      const fresh = await source.open('real-session', 'read');
      expect(fresh.header).toEqual(storedHeader);
      expect(sessionLogIdentity(fresh.header)).toBe(identity);
      expect((await fresh.read(0, 20)).events.map((event) => event.type)).toEqual(events.map((event) => event.type));
      await fresh.close();
      await reader.close();
      await reader.close(); // close 幂等

      // 关闭后重新挂载同一 root（进程重启的等价物），身份仍只由不可变 header 决定。
      await writer.close();
      writer = undefined;
      await ctx.fiber.dispose();
      const reopened = new Context();
      try {
        await reopened.plugin(jsonl, { root: dir, compression: 'none' });
        const reopenedSource = createSessionLogSource(reopened.sessionPersistence);
        const handle = await reopenedSource.open('real-session', 'read');
        expect(sessionLogIdentity(handle.header)).toBe(identity);
        expect((await handle.read(0, 100)).events).toHaveLength(4);
        await handle.close();

        // rc.4 的 stat 对不存在返回 undefined；真正打开读取才以明确缺失拒绝。
        await expect(reopenedSource.stat('not-a-session')).resolves.toBeUndefined();
        await expect(reopenedSource.open('not-a-session', 'read')).rejects.toMatchObject({ kind: 'missing', code: 'log-missing' });

        // 真实损坏日志：原文件头不是合法帧，分类为不可理解格式，不伪装成缺失或可重试暂时失败。
        const location = (await (reopened.sessionPersistence as any).stat('real-session'))?.location as { path?: string } | undefined;
        expect(location?.path).toBeTruthy();
        await writeFile(location!.path!, '{not-json', 'utf8');
        const corrupt = await readFile(location!.path!, 'utf8');
        expect(corrupt).toBe('{not-json');
        await expect(reopenedSource.open('real-session', 'read')).rejects.toMatchObject({ kind: 'unintelligible' });
      } finally {
        await reopened.fiber.dispose();
      }
    } finally {
      if (writer) await writer.close().catch(() => undefined);
      await ctx.fiber.dispose().catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('reads host-committed compression events from JSONL and folds the same meter fact as core', async () => {
    const { Context } = await loadHost();
    const jsonl = await loadHostModule('dsh-session-persistence-jsonl/lib/index.js');
    const dir = await mkdtemp(join(tmpdir(), 'strata-real-compaction-'));
    const probe = await createProbeSession('real-compaction');
    const ctx = new Context();
    let writer: any;
    try {
      // 由真实 rc.4 Session 提交四连事件，再原样写入真实 JSONL；不使用手写压缩夹具。
      // 从合法的 seq 0 开始写可持久化事件；探针的 turn:0 系统消息不属于 v4 日志格式。
      append1(probe.session, ['turn/start', { turn: 1 }]);
      const exchange = appendExchange(probe.session, probe.host, {
        turn: 1, step: 1, userText: 'persisted history user', assistantText: 'persisted history answer',
      });
      const summaryText = 'real persisted summary\n\n[originals: h1..h2 · context_retrieve]';
      const committed = appendOurTransaction(probe.session, probe.host, {
        compactionId: 'strata:real-1',
        shadowedSeqs: [exchange.userSeq, exchange.assistantSeq],
        turn: 1,
        summaryText,
        checkpointText: summaryText,
        shadowedTokenCount: 100,
      });
      // JSONL 句柄要求从 seq 0 起整段连续写入，因此持久化本次会话的完整日志。
      const sessionEvents = probe.session.snapshotEvents();
      await ctx.plugin(jsonl, { root: dir, compression: 'none' });
      const persistence = ctx.sessionPersistence;
      writer = await persistence.create(header({
        id: 'real-compaction' as any,
        createdAt: 1_700_000_000_000,
        cwd: dir,
      }));
      const persistedEvents = JSON.parse(JSON.stringify(sessionEvents));
      for (const event of persistedEvents) {
        // 探针消息未分配宿主运行时 id；持久化读取校验要求真实日志里的每条消息都有 id。
        if (event.type === 'user/message' && !event.data?.id) event.data.id = `persisted-msg-${event.seq}`;
        if (event.type === 'assistant/message' && !event.data?.message?.id) {
          event.data.message.id = `persisted-msg-${event.seq}`;
        }
      }
      await writer.append(persistedEvents);
      await writer.close();
      writer = undefined;

      const reopened = new Context();
      let handle: SessionLogHandle | undefined;
      try {
        await reopened.plugin(jsonl, { root: dir, compression: 'none' });
        const source = createSessionLogSource(reopened.sessionPersistence);
        handle = await source.open('real-compaction', 'read');
        const page = await handle.read(0, 100);
        expect(page.events.slice(-committed.length).map((event) => event.type))
          .toEqual(committed.map((event) => event.type));
        const folded = foldLogPage(page.events, { open: [], coveredSeq: -1 });
        const expected = meterTransaction(100, summaryText);
        expect(folded.open).toEqual([]);
        expect(folded.coveredSeq).toBe(committed.at(-1).seq);
        expect(folded.facts).toEqual([{
          compactionId: 'strata:real-1',
          kind: 'compress',
          startSeq: committed[0].seq,
          endSeq: committed.at(-1).seq,
          completedAt: committed.at(-1).time,
          recordedAt: committed.at(-1).time,
          grossTokens: 100,
          summaryTokens: expected.summaryTokens,
          netTokens: expected.netTokens,
          meterVersion: METER_VERSION,
        }]);
      } finally {
        if (handle) await handle.close();
        await reopened.fiber.dispose();
      }
    } finally {
      if (writer) await writer.close().catch(() => undefined);
      await ctx.fiber.dispose().catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    }
  });
});
