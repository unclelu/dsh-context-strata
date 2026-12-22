/**
 * 统计失效版本与 Connection 精确路由的契约测试：只验证版本通知、流清理、
 * 错误映射、取消传播和关闭顺序；不经过真实数据库或浏览器。
 */
import { describe, expect, it } from 'vitest';
import {
  STATS_EVENTS_ROUTE_PATH,
  StatsInvalidationHub,
  createStatsEventStream,
  formatStatsInvalidation,
} from '../../src/host/stats-events.js';
import {
  STATS_ROUTE_PATH,
  registerStatsRoutes,
} from '../../src/host/stats-route.js';
import type { StatsFetchRouteLike } from '../../src/host/route-common.js';
import type { StatsWireResponse } from '../../src/contract/stats-schema.js';
import { loadHostModule } from '../host-contract/harness.js';

const decoder = new TextDecoder();
const ready = {
  contractVersion: 1, status: 'ok', kind: 'page', availability: 'initializing',
  dataVersion: null, observedAt: 1, meterVersions: [], rollup: null,
  progress: null, sessions: [], nextSessionsCursor: null, unavailable: null,
} as unknown as StatsWireResponse;

async function readText(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<string> {
  const result = await reader.read();
  if (result.done) return '';
  return decoder.decode(result.value);
}

async function waitUntil(predicate: () => boolean, timeoutMs = 500): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('timed out waiting for test condition');
    await new Promise<void>((resolve) => setTimeout(resolve, 1));
  }
}

function fakeRoutes() {
  const routes = new Map<string, StatsFetchRouteLike>();
  const ctx = {
    connection: {
      fetch: {
        register(route: StatsFetchRouteLike) {
          if (routes.has(route.path)) throw new Error(`duplicate ${route.path}`);
          routes.set(route.path, route);
          return async () => { routes.delete(route.path); };
        },
      },
    },
  };
  return { ctx, routes };
}

const post = (body: unknown = { contractVersion: 1, kind: 'page' }): Request =>
  new Request(`http://127.0.0.1${STATS_ROUTE_PATH}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });

describe('statistics invalidation hub and SSE', () => {
  it('changes only its version, isolates failing subscribers, and closes idempotently', () => {
    const hub = new StatsInvalidationHub();
    const seen: number[] = [];
    let closed = 0;
    hub.subscribe({ notify: () => { throw new Error('one bad subscriber'); }, close() {} });
    const unsubscribe = hub.subscribe({ notify: () => seen.push(hub.version), close: () => { closed += 1; } });
    expect(hub.invalidate()).toBe(1);
    expect(hub.invalidate()).toBe(2);
    expect(seen).toEqual([1, 2]);
    expect(formatStatsInvalidation(2)).toBe('id: 2\nevent: invalidated\ndata: {"version":2}\n\n');
    unsubscribe();
    hub.invalidate();
    expect(seen).toEqual([1, 2]);
    expect(hub.version).toBe(3);
    hub.close();
    hub.close();
    expect(hub.closed).toBe(true);
    expect(hub.subscriberCount).toBe(0);
    // 已退订的订阅者不应再收到 close。
    expect(closed).toBe(0);
    hub.invalidate();
    expect(hub.version).toBe(3);
    hub.subscribe({ notify() {}, close() {} })();
    expect(hub.subscriberCount).toBe(0);
  });

  it('emits retry, a version-only initial frame and later invalidations, with no facts in payload', async () => {
    const hub = new StatsInvalidationHub();
    hub.invalidate();
    const stream = createStatsEventStream(hub, { heartbeatMs: 20, retryMs: 40 });
    const reader = stream.getReader();
    expect(await readText(reader)).toBe('retry: 40\n\n');
    expect(await readText(reader)).toBe(formatStatsInvalidation(1));
    expect(hub.subscriberCount).toBe(1);
    hub.invalidate();
    expect(await readText(reader)).toBe(formatStatsInvalidation(2));
    expect(await readText(reader)).toBe(': keepalive\n\n');
    await reader.cancel();
    expect(hub.subscriberCount).toBe(0);
    expect((await reader.read()).done).toBe(true);
    hub.close();
  });

  it('ends and unsubscribes on abort or hub close', async () => {
    const aborter = new AbortController();
    const hub = new StatsInvalidationHub();
    const aborted = createStatsEventStream(hub, { signal: aborter.signal });
    const abortedReader = aborted.getReader();
    expect(await readText(abortedReader)).toContain('retry:');
    expect(await readText(abortedReader)).toBe(formatStatsInvalidation(0));
    aborter.abort();
    expect((await abortedReader.read()).done).toBe(true);
    expect(hub.subscriberCount).toBe(0);

    const closedStream = createStatsEventStream(hub);
    const closedReader = closedStream.getReader();
    expect(await readText(closedReader)).toContain('retry:');
    expect(await readText(closedReader)).toBe(formatStatsInvalidation(0));
    hub.close();
    expect((await closedReader.read()).done).toBe(true);
    const afterClose = createStatsEventStream(hub).getReader();
    expect((await afterClose.read()).done).toBe(true);
    expect(hub.subscriberCount).toBe(0);
  });
});

describe('statistics Connection Fetch route', () => {
  it('mounts on the real rc.4 shared Fetch handler behind its owner gate', async () => {
    const { Context } = await loadHostModule('cordis/lib/index.js');
    const { ConnectionAuthentication, HostConnectionService } = await loadHostModule(
      'dsh-client-connection/lib/index.js',
    );
    const root = new Context();
    const fiber = root.plugin({
      name: 'strata-stats-test',
      apply(sub: any) {
        new ConnectionAuthentication(sub);
        new HostConnectionService(sub, []);
      },
    });
    await fiber.await();
    const connection = root.get('connection') as any;
    const handler = connection.createSharedFetchHandler('/api');
    const hub = new StatsInvalidationHub();
    const off = await registerStatsRoutes(root, {
      hub, reader: { async read() { return ready; } },
    });
    try {
      const owner = await handler.fetch(post(), connection.browserPeer);
      expect(owner.status).toBe(200);
      expect(await owner.json()).toEqual(ready);
      const events = await handler.fetch(new Request(`http://127.0.0.1${STATS_EVENTS_ROUTE_PATH}`), connection.browserPeer);
      expect(events.status).toBe(200);
      expect(events.headers.get('content-type')).toContain('text/event-stream');
      const reader = events.body!.getReader();
      expect(await readText(reader)).toContain('retry:');
      expect(await readText(reader)).toBe(formatStatsInvalidation(0));
      hub.invalidate();
      expect(await readText(reader)).toBe(formatStatsInvalidation(1));

      // rc.4's typed principal only enumerates owner; the transport itself
      // rejects any non-owner principal, which is the gate under test here.
      const guest = connection.createPeer({ principal: { kind: 'guest' } });
      const forbiddenPost = await handler.fetch(post(), guest);
      expect(forbiddenPost.status).toBe(403);
      const forbiddenEvents = await handler.fetch(
        new Request(`http://127.0.0.1${STATS_EVENTS_ROUTE_PATH}`), guest,
      );
      expect(forbiddenEvents.status).toBe(403);
      await guest.dispose();
      await off!();
      expect((await handler.fetch(post(), connection.browserPeer)).status).toBe(404);
      expect((await reader.read()).done).toBe(true);
    } finally {
      await off?.().catch(() => undefined);
      await fiber.dispose();
    }
  });

  it('registers exact owner routes as buffered POST and GET, and rolls back on failure', async () => {
    const { ctx, routes } = fakeRoutes();
    const hub = new StatsInvalidationHub();
    const off = await registerStatsRoutes(ctx, { reader: { async read() { return ready; } }, hub });
    expect(off).toBeTypeOf('function');
    expect([...routes.keys()].sort()).toEqual([STATS_EVENTS_ROUTE_PATH, STATS_ROUTE_PATH].sort());
    expect(routes.get(STATS_ROUTE_PATH)).toMatchObject({ methods: ['POST'], requestBody: 'buffered' });
    expect(routes.get(STATS_EVENTS_ROUTE_PATH)).toMatchObject({ methods: ['GET'], requestBody: 'buffered' });
    await off!();
    await off!();
    expect(routes.size).toBe(0);

    let count = 0;
    const failing = {
      connection: { fetch: { register() {
        if (count === 1) throw new Error('second failed');
        count += 1;
        return async () => { count -= 1; };
      } } },
    };
    await expect(registerStatsRoutes(failing, { reader: { async read() { return ready; } }, hub }))
      .rejects.toThrow('second failed');
    expect(count).toBe(0);
    expect(await registerStatsRoutes({}, { reader: { async read() { return ready; } }, hub })).toBeUndefined();
  });

  it('maps success, malformed JSON, reader contract errors and unexpected failure', async () => {
    const { ctx, routes } = fakeRoutes();
    const hub = new StatsInvalidationHub();
    let reply: StatsWireResponse | (() => Promise<StatsWireResponse>) = ready;
    const off = await registerStatsRoutes(ctx, { hub, reader: { read() {
      return typeof reply === 'function' ? reply() : Promise.resolve(reply);
    } } });
    const route = routes.get(STATS_ROUTE_PATH)!;
    const ok = await route.fetch(post());
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual(ready);
    expect((await route.fetch(new Request(`http://127.0.0.1${STATS_ROUTE_PATH}`))).status).toBe(405);
    const bad = await route.fetch(new Request(`http://127.0.0.1${STATS_ROUTE_PATH}`, { method: 'POST', body: '{' }));
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ contractVersion: 1, status: 'error', error: { code: 'INVALID_REQUEST' } });
    for (const [code, status] of [['invalid-request', 400], ['cursor-invalid', 409]] as const) {
      reply = { contractVersion: 1, status: 'error', error: { code, message: 'no', retryable: false } } as StatsWireResponse;
      const response = await route.fetch(post());
      expect(response.status).toBe(status);
      expect(await response.json()).toMatchObject({ contractVersion: 1, error: { code } });
    }
    reply = async () => { throw new Error('store unavailable'); };
    const failed = await route.fetch(post());
    expect(failed.status).toBe(503);
    expect(await failed.json()).toEqual({
      contractVersion: 1, status: 'error',
      error: { code: 'unavailable', message: 'store unavailable', retryable: true },
    });
    await off!();
  });

  it('propagates request cancellation to a pending read and answers 499', async () => {
    const { ctx, routes } = fakeRoutes();
    const hub = new StatsInvalidationHub();
    let seen: AbortSignal | undefined;
    const off = await registerStatsRoutes(ctx, { hub, reader: { read(_input, options) {
      seen = options?.signal;
      return new Promise<StatsWireResponse>((_resolve, reject) => {
        seen!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
      });
    } } });
    const aborter = new AbortController();
    const pending = routes.get(STATS_ROUTE_PATH)!.fetch(new Request(`http://127.0.0.1${STATS_ROUTE_PATH}`, {
      method: 'POST', body: '{"contractVersion":1,"kind":"page"}', signal: aborter.signal,
    }));
    await waitUntil(() => seen !== undefined);
    expect(seen!.aborted).toBe(false);
    aborter.abort();
    expect((await pending).status).toBe(499);
    expect(seen!.aborted).toBe(true);
    await off!();
  });

  it('closes routes and the hub before aborting in-flight reads, rejects new work, and bounds drain', async () => {
    const { ctx, routes } = fakeRoutes();
    const hub = new StatsInvalidationHub();
    let signalSeen: AbortSignal | undefined;
    let count = 0;
    const off = await registerStatsRoutes(ctx, {
      hub, heartbeatMs: 20, drainMs: 20,
      reader: { read(_input, options) {
        signalSeen = options?.signal;
        count += 1;
        if (count === 1) return new Promise<StatsWireResponse>(() => {});
        return new Promise<StatsWireResponse>((_resolve, reject) => {
          signalSeen!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
        });
      } },
    });
    const stats = routes.get(STATS_ROUTE_PATH)!;
    const events = routes.get(STATS_EVENTS_ROUTE_PATH)!;
    const pending = stats.fetch(post());
    await waitUntil(() => signalSeen !== undefined);
    expect(signalSeen?.aborted).toBe(false);
    const response = await events.fetch(new Request(`http://127.0.0.1${STATS_EVENTS_ROUTE_PATH}`));
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/event-stream; charset=utf-8');
    expect(response.headers.get('cache-control')).toBe('no-cache, no-transform');
    expect(response.headers.get('x-accel-buffering')).toBe('no');
    const reader = response.body!.getReader();
    expect(await readText(reader)).toContain('retry:');
    expect(await readText(reader)).toBe(formatStatsInvalidation(0));
    expect(hub.subscriberCount).toBe(1);
    await off!();
    expect(routes.size).toBe(0);
    expect(hub.closed).toBe(true);
    expect(signalSeen?.aborted).toBe(true);
    expect((await reader.read()).done).toBe(true);
    expect((await pending).status).toBe(499);
    const rejected = await stats.fetch(post());
    expect(rejected.status).toBe(503);
    expect((await rejected.json())).toMatchObject({
      contractVersion: 1, status: 'error', error: { code: 'unavailable', retryable: false },
    });
    expect((await events.fetch(new Request(`http://127.0.0.1${STATS_EVENTS_ROUTE_PATH}`))).status).toBe(503);
  });
});
