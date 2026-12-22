import { describe, expect, it, vi } from 'vitest';
import { createSummaryResolver } from '../../src/stats/summary-resolver.js';
import type {
  SessionLogHandle,
  SessionLogPersistence,
} from '../../src/ports/session-log-source.js';

const checkpoint = (compactionId: string, content: unknown) => ({
  type: 'user/message',
  data: { role: 'user', content, source: { kind: 'compact-checkpoint', compactionId } },
});

function fakePersistence(events: unknown[], options: {
  openError?: unknown;
  readError?: unknown;
  closeError?: unknown;
} = {}) {
  const calls = { open: [] as any[], read: [] as any[], close: [] as any[] };
  const handle: SessionLogHandle = {
    id: 's1',
    header: { id: 's1' } as any,
    async read(...args: any[]) {
      calls.read.push(args);
      if (options.readError) throw options.readError;
      return { events: events as any };
    },
    async close() {
      calls.close.push(undefined);
      if (options.closeError) throw options.closeError;
    },
  };
  const persistence: SessionLogPersistence = {
    async list() { return []; },
    async stat() { return undefined; },
    async open(...args: any[]) {
      calls.open.push(args);
      if (options.openError) throw options.openError;
      return handle;
    },
  };
  return { persistence, calls };
}

describe('按需读取历史压缩的当时摘要', () => {
  it('只从匹配 compactionId 的检查点取正文，拼接文本块，只读打开并关闭句柄', async () => {
    const { persistence, calls } = fakePersistence([
      checkpoint('other', '另一笔摘要'),
      { type: 'assistant/message', data: { content: '不是检查点' } },
      checkpoint('cp-1', [
        { type: 'text', text: '第一段原文。\n' },
        { type: 'image', text: '非文本块不能拼入' },
        { type: 'text', text: '第二段原文。' },
      ]),
      checkpoint('cp-1', '较晚的另一份同编号检查点'),
    ]);
    const resolver = createSummaryResolver(persistence);
    const ctrl = new AbortController();
    await expect(resolver('s1', 'cp-1', { signal: ctrl.signal })).resolves.toEqual({
      state: 'available', text: '第一段原文。\n第二段原文。',
    });
    expect(calls.open).toEqual([['s1', 'read', { signal: ctrl.signal }]]);
    expect(calls.read).toEqual([[undefined, undefined, { signal: ctrl.signal }]]);
    expect(calls.close).toHaveLength(1);
  });

  it('字符串正文可直接读取，空正文与找不到记录区分为 missing', async () => {
    const stringLog = fakePersistence([checkpoint('cp-1', '直接存储的字符串正文')]);
    await expect(createSummaryResolver(stringLog.persistence)('s1', 'cp-1')).resolves.toEqual({
      state: 'available', text: '直接存储的字符串正文',
    });
    expect(stringLog.calls.open).toEqual([['s1', 'read', undefined]]);
    expect(stringLog.calls.close).toHaveLength(1);

    for (const events of [
      [checkpoint('cp-1', null)],
      [checkpoint('cp-1', [])],
      [checkpoint('cp-1', [{ type: 'image' }])],
      [checkpoint('cp-1', '')],
      [checkpoint('other', '不是这一笔')],
    ]) {
      const { persistence, calls } = fakePersistence(events);
      const result = await createSummaryResolver(persistence)('s1', 'cp-1');
      expect(result).toMatchObject({ state: 'missing', retryable: false });
      expect('text' in result).toBe(false);
      expect((result as any).message).toMatch(/摘要正文|找不到/);
      expect(calls.close).toHaveLength(1);
    }
  });

  it('日志缺失、损坏和暂时失败给出不同状态与可重试性，均不改统计数据', async () => {
    const missing = Object.assign(new Error('not found'), { name: 'SessionPersistenceNotFoundError' });
    const missingResult = await createSummaryResolver(fakePersistence([], { openError: missing }).persistence)('s1', 'cp-1');
    expect(missingResult).toMatchObject({ state: 'missing', retryable: false });
    expect((missingResult as any).message).toContain('原始会话日志已移除');

    const corrupt = Object.assign(new Error('corrupt'), { name: 'SessionPersistenceCorruptionError' });
    const corruptResult = await createSummaryResolver(fakePersistence([], { readError: corrupt }).persistence)('s1', 'cp-1');
    expect(corruptResult).toMatchObject({ state: 'unavailable', retryable: false });
    expect((corruptResult as any).message).toContain('损坏或格式不受支持');

    const locked = Object.assign(new Error('busy'), { code: 'EBUSY' });
    const lockedHarness = fakePersistence([], { openError: locked });
    const lockedResult = await createSummaryResolver(lockedHarness.persistence)('s1', 'cp-1');
    expect(lockedResult).toMatchObject({ state: 'unavailable', retryable: true });
    expect((lockedResult as any).message).toContain('请稍后重试');
    expect(lockedHarness.calls.close).toHaveLength(0);

    const readFailed = Object.assign(new Error('io'), { code: 'EIO' });
    const readHarness = fakePersistence([], { readError: readFailed });
    const readResult = await createSummaryResolver(readHarness.persistence)('s1', 'cp-1');
    expect(readResult).toMatchObject({ state: 'unavailable', retryable: true });
    expect(readHarness.calls.close).toHaveLength(1);
  });

  it('匹配检查点的正文格式无法识别时如实报告不可重试，并仍关闭句柄', async () => {
    const { persistence, calls } = fakePersistence([checkpoint('cp-1', 42)]);
    const result = await createSummaryResolver(persistence)('s1', 'cp-1');
    expect(result).toMatchObject({ state: 'unavailable', retryable: false });
    expect((result as any).message).toContain('正文格式无法识别');
    expect(calls.close).toHaveLength(1);
  });

  it('关闭失败不推翻已读到的正文；已中止的请求抛 AbortError 且不打开日志', async () => {
    const harness = fakePersistence([checkpoint('cp-1', '正文读完才关闭失败')], {
      closeError: new Error('close failed'),
    });
    await expect(createSummaryResolver(harness.persistence)('s1', 'cp-1')).resolves.toEqual({
      state: 'available', text: '正文读完才关闭失败',
    });
    expect(harness.calls.close).toHaveLength(1);

    const ctrl = new AbortController();
    ctrl.abort();
    const aborted = fakePersistence([checkpoint('cp-1', '不应读取')]);
    await expect(createSummaryResolver(aborted.persistence)('s1', 'cp-1', { signal: ctrl.signal }))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(aborted.calls.open).toHaveLength(0);
  });

  it('读取期间请求被中止时拒绝结果而不是降级成可重试错误，finally 仍关闭句柄', async () => {
    const ctrl = new AbortController();
    let release!: (value: any) => void;
    const read = new Promise((resolve) => { release = resolve; });
    const close = vi.fn(async () => undefined);
    const open = vi.fn(async () => ({
      id: 's1', header: { id: 's1' } as any, read: () => read, close,
    }));
    const resolver = createSummaryResolver({ list: vi.fn(), stat: vi.fn(), open: open as any });
    const pending = resolver('s1', 'cp-1', { signal: ctrl.signal });
    await Promise.resolve();
    ctrl.abort();
    release({ events: [checkpoint('cp-1', '迟到正文')] });
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(close).toHaveBeenCalledTimes(1);
  });
});
