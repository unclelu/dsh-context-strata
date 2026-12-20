/**
 * 压缩视图 Connection Fetch 只读路由契约（先于实现落盘）。
 *
 * 路由由插件自己经 rc.4 公开扩展面 `ctx.connection.fetch.register` 挂到现有
 * 共享 API 通道（精确路径、POST、buffered），host 负责 owner 鉴权；本测试锁
 * 注册形状、请求校验、会话解析、ready/pending/error 三态与 disposer 释放。
 */
import { describe, expect, it } from 'vitest';
import { emptyCompressionView, type CompressionView } from '../../src/core/viewmodel.js';
import type { CompressionViewReadResult } from '../../src/host/adapter.js';
import {
  COMPRESSION_VIEW_ROUTE_PATH,
  registerCompressionViewRoute,
  type ConnectionFetchRouteLike,
  type ViewRouteContextLike,
} from '../../src/host/view-route.js';

interface Captured {
  registerCalls: number;
  route?: ConnectionFetchRouteLike;
  disposeCalls: number;
}

function makeRoute(result: CompressionViewReadResult | (() => Promise<CompressionViewReadResult>)) {
  const session = { id: 's1' };
  const seen: unknown[] = [];
  const adapter = {
    readCompressionView: async (target: unknown): Promise<CompressionViewReadResult> => {
      seen.push(target);
      return typeof result === 'function' ? result() : result;
    },
  };
  const captured: Captured = { registerCalls: 0, disposeCalls: 0 };
  const ctx: ViewRouteContextLike = {
    connection: {
      fetch: {
        register: (route: ConnectionFetchRouteLike) => {
          captured.registerCalls += 1;
          captured.route = route;
          return async () => {
            captured.disposeCalls += 1;
          };
        },
      },
    },
    sessions: {
      get: (id: unknown) => (id === 's1' ? session : undefined),
    },
  };
  const cleanup = registerCompressionViewRoute(ctx, adapter);
  return { cleanup, captured, seen, session };
}

function request(body: unknown, init: RequestInit = {}): Request {
  return new Request(`http://127.0.0.1:3080${COMPRESSION_VIEW_ROUTE_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    ...init,
  });
}

async function bodyOf(response: Response): Promise<any> {
  return response.json() as Promise<any>;
}

describe('compression view Connection Fetch route registration', () => {
  it('注册精确只读 POST 路由（buffered）并返回可 await 的 disposer', async () => {
    const { cleanup, captured } = makeRoute({ status: 'pending' });
    expect(captured.registerCalls).toBe(1);
    const route = captured.route;
    expect(route).toBeDefined();
    expect(route?.path).toBe('/api/context-strata/view');
    expect(route?.path.startsWith('/api/')).toBe(true);
    expect(route?.methods).toEqual(['POST']);
    expect(route?.requestBody).toBe('buffered');
    expect(typeof route?.fetch).toBe('function');
    expect(typeof cleanup).toBe('function');
    await cleanup?.();
    expect(captured.disposeCalls).toBe(1);
  });

  it('缺少 connection.fetch.register 或 sessions.get 时跳过注册（工具面仍可装配）', () => {
    const adapter = { readCompressionView: async (): Promise<CompressionViewReadResult> => ({ status: 'pending' }) };
    expect(registerCompressionViewRoute({}, adapter)).toBeUndefined();
    expect(registerCompressionViewRoute({ sessions: { get: () => undefined } }, adapter)).toBeUndefined();
    expect(registerCompressionViewRoute({
      connection: { fetch: { register: () => async () => undefined } },
    }, adapter)).toBeUndefined();
  });
});

describe('compression view route responses', () => {
  it('ready：200 + 完整视图 JSON，无缓存、不泄露旧投影帧', async () => {
    const view: CompressionView = emptyCompressionView();
    const { captured, seen, session } = makeRoute({ status: 'ready', view });
    const response = await captured.route!.fetch(request({ sessionId: 's1' }));
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await bodyOf(response)).toEqual({ status: 'ready', view });
    expect(seen).toEqual([session]);
  });

  it('pending：200 + 明确 pending 状态，不携带残缺 view', async () => {
    const { captured } = makeRoute({ status: 'pending' });
    const response = await captured.route!.fetch(request({ sessionId: 's1' }));
    expect(response.status).toBe(200);
    expect(await bodyOf(response)).toEqual({ status: 'pending' });
  });

  it('adapter error：503 + 结构化错误，保留 code/retryable', async () => {
    const { captured } = makeRoute({
      status: 'error',
      code: 'VIEW_REBUILD_FAILED',
      message: '压缩视图重建失败，请重试',
      retryable: true,
    });
    const response = await captured.route!.fetch(request({ sessionId: 's1' }));
    expect(response.status).toBe(503);
    expect(await bodyOf(response)).toEqual({
      status: 'error',
      error: {
        code: 'VIEW_REBUILD_FAILED',
        message: '压缩视图重建失败，请重试',
        retryable: true,
      },
    });
  });

  it('adapter 意外抛错：映射 503 VIEW_READ_FAILED，不向浏览器抛裸异常', async () => {
    const { captured } = makeRoute(async () => {
      throw new Error('boom');
    });
    const response = await captured.route!.fetch(request({ sessionId: 's1' }));
    expect(response.status).toBe(503);
    const payload = await bodyOf(response);
    expect(payload.status).toBe('error');
    expect(payload.error).toMatchObject({ code: 'VIEW_READ_FAILED', retryable: true });
    expect(payload.error.message).not.toContain('boom');
  });

  it('非法请求：非 JSON / 缺 sessionId / sessionId 非字符串 → 400 INVALID_REQUEST', async () => {
    const { captured } = makeRoute({ status: 'pending' });
    const route = captured.route!;
    const raw = new Request(`http://127.0.0.1:3080${COMPRESSION_VIEW_ROUTE_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{not json',
    });
    for (const req of [raw, request({}), request({ sessionId: '' }), request({ sessionId: 7 })]) {
      const response = await route.fetch(req);
      expect(response.status).toBe(400);
      expect(await bodyOf(response)).toMatchObject({
        status: 'error',
        error: { code: 'INVALID_REQUEST', retryable: false },
      });
    }
  });

  it('会话不存在/尚未加载：404 SESSION_NOT_FOUND（可重试），不进入 adapter', async () => {
    const { captured, seen } = makeRoute({ status: 'pending' });
    const response = await captured.route!.fetch(request({ sessionId: 'missing' }));
    expect(response.status).toBe(404);
    expect(await bodyOf(response)).toMatchObject({
      status: 'error',
      error: { code: 'SESSION_NOT_FOUND', retryable: true },
    });
    expect(seen).toEqual([]);
  });

  it('非 POST 直接调用 handler：405 METHOD_NOT_ALLOWED，带 Allow: POST', async () => {
    const { captured } = makeRoute({ status: 'pending' });
    const response = await captured.route!.fetch(request({ sessionId: 's1' }, { method: 'GET', body: undefined }));
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('POST');
    expect(await bodyOf(response)).toMatchObject({
      status: 'error',
      error: { code: 'METHOD_NOT_ALLOWED', retryable: false },
    });
  });
});
