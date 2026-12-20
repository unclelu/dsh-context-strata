import { describe, expect, it, vi } from 'vitest';
import {
  createSessionIdentityResolver,
  createSessionTitleResolver,
} from '../../src/stats/session-title-resolver.js';

function logHarness(events: unknown[], errors: { open?: unknown; read?: unknown } = {}) {
  const calls = { open: [] as any[], read: [] as any[], close: vi.fn(async () => undefined) };
  const persistence = {
    list: vi.fn(async () => []),
    stat: vi.fn(async () => ({ header: { id: 's1' }, revision: 1 } as any)),
    open: vi.fn(async (...args: any[]) => {
      calls.open.push(args);
      if (errors.open) throw errors.open;
      return {
        id: 's1',
        header: { id: 's1' },
        async read(...readArgs: any[]) {
          calls.read.push(readArgs);
          if (errors.read) throw errors.read;
          return { events };
        },
        close: calls.close,
      };
    }),
  };
  return { persistence, calls };
}

describe('会话榜的显示标题解析', () => {
  it('优先使用运行中会话的 title 投影，不碰持久化日志', async () => {
    const live = { id: 's1', title: '投影之外的字段不能冒充标题' };
    const getProjections = vi.fn((_session: unknown, keys: readonly string[]) => ({
      values: { [keys[0]!]: '排查市场分发页重启后卡在补齐中' },
    }));
    const log = logHarness([]);
    const resolver = createSessionTitleResolver({
      sessions: { list: () => [live, { id: 'other' }] },
      sessionProjections: { getProjections },
      sessionPersistence: log.persistence,
    });
    await expect(resolver('s1')).resolves.toBe('排查市场分发页重启后卡在补齐中');
    expect(getProjections).toHaveBeenCalledWith(live, ['title']);
    expect(log.persistence.stat).not.toHaveBeenCalled();
    expect(log.calls.open).toHaveLength(0);
  });

  it('冷会话先读持久化 title 缓存，命中后不再扫描日志', async () => {
    const header = { id: 's1', formatVersion: 2 };
    const stat = vi.fn(async () => ({ header, revision: 1 }));
    const getProjectionsFromCache = vi.fn(() => ({ values: { title: '缓存中的会话名' } }));
    const log = logHarness([]);
    log.persistence.stat.mockResolvedValue({ header, revision: 1 } as any);
    const resolver = createSessionTitleResolver({
      sessions: { list: () => [] },
      sessionProjections: { getProjectionsFromCache },
      sessionPersistence: { ...log.persistence, stat },
    });
    await expect(resolver('s1')).resolves.toBe('缓存中的会话名');
    expect(stat).toHaveBeenCalledWith('s1');
    expect(getProjectionsFromCache).toHaveBeenCalledWith(header, ['title'], { acceptLowerFormatVersion: true });
    expect(log.calls.open).toHaveLength(0);
  });

  it('缓存没有 title 时只读扫描原始日志，同名事件后写覆盖前写，空标题不猜造', async () => {
    const log = logHarness([
      { type: 'session/title', data: { title: '自动生成的旧标题' } },
      { type: 'user/message', data: { title: '不是标题事件' } },
      { type: 'session/title', data: { title: '用户重命名后的标题' } },
    ]);
    const resolver = createSessionTitleResolver({
      sessions: { list: () => [] },
      sessionProjections: {
        getProjectionsFromCache: () => ({ values: {} }),
      },
      sessionPersistence: log.persistence,
    });
    await expect(resolver('s1')).resolves.toBe('用户重命名后的标题');
    expect(log.calls.open).toEqual([['s1', 'read', undefined]]);
    expect(log.calls.read).toHaveLength(1);
    expect(log.calls.close).toHaveBeenCalledTimes(1);

    for (const events of [
      [],
      [{ type: 'session/title', data: { title: '先有标题' } }, { type: 'session/title', data: { title: '   ' } }],
      [{ type: 'session/title', data: { title: 42 } }],
      [{ type: 'session/title', data: null }],
    ]) {
      const { persistence } = logHarness(events);
      await expect(createSessionTitleResolver({ sessionPersistence: persistence })('s1')).resolves.toBeNull();
    }
  });

  it('实时投影或缓存读取异常时逐级降级，显式 title:null 视为权威空值', async () => {
    const log = logHarness([
      { type: 'session/title', data: { title: '日志里的标题' } },
    ]);
    const getProjections = vi.fn(() => { throw new Error('live projection unavailable'); });
    const resolver = createSessionTitleResolver({
      sessions: { list: () => [{ id: 's1' }] },
      sessionProjections: {
        getProjections,
        getProjectionsFromCache: () => { throw new Error('cache format mismatch'); },
      },
      sessionPersistence: log.persistence,
    });
    await expect(resolver('s1')).resolves.toBe('日志里的标题');
    expect(getProjections).toHaveBeenCalledTimes(1);
    expect(log.calls.close).toHaveBeenCalledTimes(1);

    const noFallback = logHarness([{ type: 'session/title', data: { title: '更早的标题' } }]);
    const liveNoTitle = createSessionTitleResolver({
      sessions: { list: () => [{ id: 's1' }] },
      sessionProjections: { getProjections: () => ({ values: { title: null } }) },
      sessionPersistence: noFallback.persistence,
    });
    await expect(liveNoTitle('s1')).resolves.toBeNull();
    expect(noFallback.persistence.stat).not.toHaveBeenCalled();

    const cachedNoTitle = createSessionTitleResolver({
      sessions: { list: () => [] },
      sessionProjections: { getProjectionsFromCache: () => ({ values: { title: null } }) },
      sessionPersistence: noFallback.persistence,
    });
    await expect(cachedNoTitle('s1')).resolves.toBeNull();
    expect(noFallback.calls.open).toHaveLength(0);
  });

  it('任何失败都只降级为无标题，不抛错、不猜用 ID；读失败也关闭已打开句柄', async () => {
    const corrupt = Object.assign(new Error('corrupt'), { name: 'SessionPersistenceCorruptionError' });
    const failedOpen = logHarness([], { open: corrupt });
    await expect(createSessionTitleResolver({ sessionPersistence: failedOpen.persistence })('s1')).resolves.toBeNull();
    expect(failedOpen.calls.close).not.toHaveBeenCalled();

    const failedRead = logHarness([], { read: new Error('io offline') });
    await expect(createSessionTitleResolver({ sessionPersistence: failedRead.persistence })('s1')).resolves.toBeNull();
    expect(failedRead.calls.close).toHaveBeenCalledTimes(1);

    const statDown = logHarness([]);
    const persistence = { ...statDown.persistence, stat: vi.fn(async () => { throw new Error('index inaccessible'); }) };
    await expect(createSessionTitleResolver({
      sessions: { list: () => { throw new Error('session registry gone'); } },
      sessionPersistence: persistence,
    })('s1')).resolves.toBeNull();

    for (const ctx of [null, undefined, 42, {}, { sessions: { list: () => null } }]) {
      await expect(createSessionTitleResolver(ctx)('s1')).resolves.toBeNull();
    }
  });

  it('日志 stat 缺失或关闭失败不影响返回，标题不来自会话 ID 或工作区', async () => {
    const missing = logHarness([]);
    missing.persistence.stat.mockResolvedValue(undefined as any);
    await expect(createSessionTitleResolver({ sessionPersistence: missing.persistence })('s1')).resolves.toBeNull();
    expect(missing.calls.open).toHaveLength(0);

    const closeFails = logHarness([{ type: 'session/title', data: { title: '真实标题' } }]);
    closeFails.calls.close.mockRejectedValue(new Error('close failed'));
    const resolver = createSessionTitleResolver({
      sessionProjections: { getProjectionsFromCache: () => ({ values: {} }) },
      sessionPersistence: closeFails.persistence,
    });
    await expect(resolver('s1')).resolves.toBe('真实标题');
    expect(closeFails.calls.close).toHaveBeenCalledTimes(1);
  });
});

describe('会话榜的标题与子代理身份解析', () => {
  it('普通会话使用 title 投影，side/rewind 即使有 parentSession 也不标成子代理', async () => {
    for (const origin of [undefined, 'side', 'rewind']) {
      const live = {
        id: 's1',
        header: { origin, ...(origin === undefined ? {} : { parentSession: 'parent-side' }) },
      };
      const getProjections = vi.fn((_session: unknown, _keys: readonly string[]) => ({
        values: { title: '主会话标题', subagent: null },
      }));
      const log = logHarness([]);
      const resolve = createSessionIdentityResolver({
        sessions: { list: () => [live] },
        sessionProjections: { getProjections },
        sessionPersistence: log.persistence,
      });
      await expect(resolve('s1')).resolves.toEqual({
        sessionKind: 'session', name: '主会话标题', parentSessionId: null,
      });
      expect(getProjections).toHaveBeenCalledWith(live, ['title', 'subagent']);
      expect(log.persistence.stat).not.toHaveBeenCalled();
    }
  });

  it('子代理用直播 subagent.label 作标题，不用 title，也不丢父会话 ID', async () => {
    const live = {
      id: 'child',
      header: { origin: 'subagent', parentSession: 'parent-1', delegationDepth: 1 },
    };
    const getProjections = vi.fn((_session: unknown, keys: readonly string[]) => ({
      values: {
        [keys[0]!]: '子代理自己的会话标题',
        [keys[1]!]: { mode: 'continuable', label: '编写真实多进程与崩溃恢复验收', seq: 4 },
      },
    }));
    const log = logHarness([]);
    const resolve = createSessionIdentityResolver({
      sessions: { list: () => [live] },
      sessionProjections: { getProjections },
      sessionPersistence: log.persistence,
    });
    await expect(resolve('child')).resolves.toEqual({
      sessionKind: 'subagent',
      name: '编写真实多进程与崩溃恢复验收',
      parentSessionId: 'parent-1',
    });
    expect(log.persistence.stat).not.toHaveBeenCalled();
    expect(log.calls.open).toHaveLength(0);
  });

  it('冷子代理读取缓存 label；缓存无身份时扫描日志，显示标签并容忍旧的 title', async () => {
    const header = { id: 'child', origin: 'subagent', parentSession: 'parent-1' };
    const getProjectionsFromCache = vi.fn(() => ({
      values: { title: '不要用这个标题', subagent: { mode: 'one-shot', label: '缓存里的子代理标签', seq: 2 } },
    }));
    const log = logHarness([]);
    log.persistence.stat.mockResolvedValue({ header, revision: 1 } as any);
    const cached = createSessionIdentityResolver({
      sessions: { list: () => [] },
      sessionProjections: { getProjectionsFromCache },
      sessionPersistence: log.persistence,
    });
    await expect(cached('child')).resolves.toEqual({
      sessionKind: 'subagent', name: '缓存里的子代理标签', parentSessionId: 'parent-1',
    });
    expect(getProjectionsFromCache).toHaveBeenCalledWith(header, ['title', 'subagent'], { acceptLowerFormatVersion: true });
    expect(log.calls.open).toHaveLength(0);

    const scanned = logHarness([
      { type: 'subagent/descriptor', data: { version: 3, mode: 'continuable', provider: 'spawn', label: '旧标签' } },
      { type: 'session/title', data: { title: '子代理标题不是创建标签' } },
      { type: 'subagent/descriptor', data: { version: 3, mode: 'one-shot', provider: 'spawn', label: '日志里最后的有效标签' } },
    ]);
    scanned.persistence.stat.mockResolvedValue({ header, revision: 1 } as any);
    const fromLog = createSessionIdentityResolver({
      sessions: { list: () => [] },
      sessionProjections: { getProjectionsFromCache: () => ({ values: {} }) },
      sessionPersistence: scanned.persistence,
    });
    await expect(fromLog('child')).resolves.toEqual({
      sessionKind: 'subagent', name: '日志里最后的有效标签', parentSessionId: 'parent-1',
    });
    expect(scanned.calls.close).toHaveBeenCalledTimes(1);
  });

  it('直播显式 subagent:null 是权威空标签，不回退日志；坏描述符重置旧标签', async () => {
    const live = { id: 'child', header: { origin: 'subagent', parentSession: 'parent-1' } };
    const log = logHarness([
      { type: 'subagent/descriptor', data: { version: 3, mode: 'one-shot', provider: 'spawn', label: '不该被读到的旧标签' } },
    ]);
    const resolve = createSessionIdentityResolver({
      sessions: { list: () => [live] },
      sessionProjections: { getProjections: () => ({ values: { title: null, subagent: null } }) },
      sessionPersistence: log.persistence,
    });
    await expect(resolve('child')).resolves.toEqual({
      sessionKind: 'subagent', name: null, parentSessionId: 'parent-1',
    });
    expect(log.persistence.stat).not.toHaveBeenCalled();
    expect(log.calls.open).toHaveLength(0);

    for (const bad of [
      { version: 2, mode: 'continuable', provider: 'spawn', label: '旧格式' },
      { version: 3, mode: 'continuable', provider: 'spawn', label: 42 },
      { version: 3, mode: 'unknown', provider: 'spawn', label: '坏模式' },
      { version: 3, mode: 'one-shot', label: '缺 provider' },
    ]) {
      const events = [
        { type: 'subagent/descriptor', data: { version: 3, mode: 'continuable', provider: 'spawn', label: '有效旧标签' } },
        { type: 'subagent/descriptor', data: bad },
      ];
      const badLog = logHarness(events);
      badLog.persistence.stat.mockResolvedValue({ header: live.header, revision: 1 } as any);
      await expect(createSessionIdentityResolver({
        sessionProjections: { getProjectionsFromCache: () => ({ values: {} }) },
        sessionPersistence: badLog.persistence,
      })('child')).resolves.toEqual({
        sessionKind: 'subagent', name: null, parentSessionId: 'parent-1',
      });
    }
  });
});
