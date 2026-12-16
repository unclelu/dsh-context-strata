/**
 * warn-once 共享告警机制（2026-12-16 审计 C-MINOR-6）：调度/注入路径的
 * 失败吞没点统一经此告警——同键只报一次（防故障期刷屏），默认出口前缀
 * `[dsh-context-strata]`，告警面自身失败不得反噬调用方。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWarnOnce } from '../../src/host/warn-once.js';

describe('createWarnOnce', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('同键只发一次，不同键各自发', () => {
    const seen: string[] = [];
    const warn = createWarnOnce((m) => seen.push(m));
    warn('alpha', new Error('boom'));
    warn('alpha', new Error('boom again'));
    warn('beta', new Error('other'));
    expect(seen).toEqual(['alpha: boom', 'beta: other']);
  });

  it('非 Error 值经 String 化', () => {
    const seen: string[] = [];
    const warn = createWarnOnce((m) => seen.push(m));
    warn('gamma', 'plain failure');
    warn('delta', 42);
    expect(seen).toEqual(['gamma: plain failure', 'delta: 42']);
  });

  it('sink 抛错被吞，warnOnce 本身不抛', () => {
    const warn = createWarnOnce(() => { throw new Error('sink broke'); });
    expect(() => warn('epsilon', new Error('x'))).not.toThrow();
  });

  it('缺省 sink 走 console.warn 带前缀', () => {
    const g = globalThis as unknown as { console: { warn: (m: string) => void } };
    const spy = vi.spyOn(g.console, 'warn').mockImplementation(() => undefined);
    const warn = createWarnOnce();
    warn('zeta', new Error('default sink'));
    expect(spy).toHaveBeenCalledTimes(1);
    expect(String(spy.mock.calls[0][0])).toContain('[dsh-context-strata] zeta: default sink');
  });
});
