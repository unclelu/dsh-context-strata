/**
 * 手动维护路由契约测试：只验证宿主单飞、存储失败码全映射、严格请求体与
 * 关闭 drain 收敛，不经过真实存储 Worker 或浏览器。
 */
import { describe, expect, it, vi } from 'vitest';
import {
  MAINTENANCE_ROUTE_PATH,
  registerMaintenanceRoute,
  maintenanceErrorResponseSchema,
  maintenanceSuccessResponseSchema,
  type MaintenanceRouteDeps,
} from '../../src/host/maintenance-route.js';
import type { StatsFetchRouteLike } from '../../src/host/route-common.js';
import { StoreFailureError, type StoreFailureCode } from '../../src/store/worker-protocol.js';
import type { MaintenanceResult } from '../../src/store/worker-protocol.js';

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

const post = (body: unknown): Request =>
  new Request(`http://127.0.0.1${MAINTENANCE_ROUTE_PATH}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });

const RESULT: MaintenanceResult = {
  vacuum: 'done',
  checkpoint: 'merged',
  optimize: 'done',
  beforeBytes: 10_000,
  afterBytes: 6_000,
  freedBytes: 4_000,
  freedPages: 1,
  durationMs: 37,
};

async function setup(deps: MaintenanceRouteDeps) {
  const { ctx, routes } = fakeRoutes();
  const off = await registerMaintenanceRoute(ctx, deps);
  return { routes, off, route: routes.get(MAINTENANCE_ROUTE_PATH)! };
}

async function readJson(response: Response) {
  return JSON.parse(await response.text());
}

describe('maintenance host route', () => {
  it('registers an exact buffered POST route, is disposable, and skips when the host capability is absent', async () => {
    const { routes, off } = await setup({ runMaintenance: async () => RESULT });
    expect(off).toBeTypeOf('function');
    expect(routes.get(MAINTENANCE_ROUTE_PATH)).toMatchObject({ methods: ['POST'], requestBody: 'buffered' });
    await off!();
    await off!();
    expect(routes.size).toBe(0);
    expect(await registerMaintenanceRoute({}, { runMaintenance: async () => RESULT })).toBeUndefined();
  });

  it('rejects non-POST and malformed strict bodies with INVALID_REQUEST', async () => {
    const runMaintenance = vi.fn(async () => RESULT);
    const { route } = await setup({ runMaintenance });
    const get = await route.fetch(new Request(`http://127.0.0.1${MAINTENANCE_ROUTE_PATH}`));
    expect(get.status).toBe(405);
    expect(await readJson(get)).toMatchObject({ status: 'error', error: { code: 'METHOD_NOT_ALLOWED', retryable: false } });

    for (const body of [{}, { contractVersion: 2 }, { contractVersion: 1, extra: true }, { contractVersion: '1' }, null, [1]]) {
      const response = await route.fetch(post(body));
      expect(response.status, JSON.stringify(body)).toBe(400);
      const payload = await readJson(response);
      expect(maintenanceErrorResponseSchema.safeParse(payload).success).toBe(true);
      expect(payload.error).toMatchObject({ code: 'INVALID_REQUEST', retryable: false });
    }
    const notJson = await route.fetch(new Request(`http://127.0.0.1${MAINTENANCE_ROUTE_PATH}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{nope',
    }));
    expect(notJson.status).toBe(400);
    expect(runMaintenance).not.toHaveBeenCalled();
  });

  it('returns the full maintenance result shape on success', async () => {
    const { route } = await setup({ runMaintenance: async () => RESULT });
    const response = await route.fetch(post({ contractVersion: 1 }));
    expect(response.status).toBe(200);
    const payload = await readJson(response);
    expect(maintenanceSuccessResponseSchema.safeParse(payload).success).toBe(true);
    expect(payload).toEqual({ contractVersion: 1, status: 'ok', ...RESULT });
  });

  it('maps every store failure code per the host mapping table', async () => {
    const cases: Array<{ code: StoreFailureCode; host: string; retryable: boolean }> = [
      { code: 'busy', host: 'STORE_BUSY', retryable: true },
      { code: 'disk-full', host: 'STORE_DISK_FULL', retryable: false },
      { code: 'readonly', host: 'STORE_UNAVAILABLE', retryable: false },
      { code: 'schema-newer', host: 'STORE_UNAVAILABLE', retryable: false },
      { code: 'corrupt', host: 'STORE_UNAVAILABLE', retryable: false },
      { code: 'worker-exited', host: 'STORE_UNAVAILABLE', retryable: true },
      { code: 'closed', host: 'STORE_UNAVAILABLE', retryable: true },
      { code: 'unavailable', host: 'STORE_UNAVAILABLE', retryable: true },
      { code: 'network-path', host: 'STORE_FAILED', retryable: false },
      { code: 'invalid-request', host: 'STORE_FAILED', retryable: false },
      { code: 'lease-lost', host: 'STORE_FAILED', retryable: false },
      { code: 'base-changed', host: 'STORE_FAILED', retryable: false },
      { code: 'stale-read-model', host: 'STORE_FAILED', retryable: false },
    ];
    for (const { code, host, retryable } of cases) {
      const { route } = await setup({
        runMaintenance: async () => {
          throw new StoreFailureError({ code, retryable: true, detail: `detail-${code}` });
        },
      });
      const response = await route.fetch(post({ contractVersion: 1 }));
      expect(response.status, code).toBe(409);
      const payload = await readJson(response);
      expect(payload.error.code, code).toBe(host);
      expect(payload.error.retryable, code).toBe(retryable);
      expect(payload.error.message, code).toContain(`detail-${code}`);
      expect(maintenanceErrorResponseSchema.safeParse(payload).success).toBe(true);
    }
    const { route } = await setup({
      runMaintenance: async () => { throw new Error('boom'); },
    });
    const response = await route.fetch(post({ contractVersion: 1 }));
    expect(response.status).toBe(409);
    expect(await readJson(response)).toMatchObject({
      status: 'error', error: { code: 'STORE_FAILED', retryable: false },
    });
  });

  it('single-flights concurrent requests: the second gets MAINTENANCE_IN_PROGRESS', async () => {
    let release!: (value: MaintenanceResult) => void;
    const gate = new Promise<MaintenanceResult>((resolve) => { release = resolve; });
    const runMaintenance = vi.fn(() => gate);
    const { route } = await setup({ runMaintenance });

    const first = route.fetch(post({ contractVersion: 1 }));
    // 等第一发越过同步段进入挂起状态
    await vi.waitFor(() => expect(runMaintenance).toHaveBeenCalledTimes(1));
    const second = await route.fetch(post({ contractVersion: 1 }));
    expect(second.status).toBe(409);
    expect(await readJson(second)).toMatchObject({
      status: 'error', error: { code: 'MAINTENANCE_IN_PROGRESS', retryable: true },
    });
    expect(runMaintenance).toHaveBeenCalledTimes(1);

    release(RESULT);
    const firstResponse = await first;
    expect(firstResponse.status).toBe(200);

    // 单飞释放后可再次执行
    runMaintenance.mockResolvedValue(RESULT);
    const third = await route.fetch(post({ contractVersion: 1 }));
    expect(third.status).toBe(200);
    expect(runMaintenance).toHaveBeenCalledTimes(2);
  });

  it('releases the single-flight gate on store failure so a retry can run', async () => {
    const runMaintenance = vi.fn()
      .mockRejectedValueOnce(new StoreFailureError({ code: 'busy', retryable: true, detail: 'locked' }))
      .mockResolvedValue(RESULT);
    const { route } = await setup({ runMaintenance });
    const first = await route.fetch(post({ contractVersion: 1 }));
    expect(first.status).toBe(409);
    const second = await route.fetch(post({ contractVersion: 1 }));
    expect(second.status).toBe(200);
  });

  it('drains an in-flight maintenance within the drain window on dispose', async () => {
    let release!: (value: MaintenanceResult) => void;
    const gate = new Promise<MaintenanceResult>((resolve) => { release = resolve; });
    const order: string[] = [];
    let started = false;
    const { route, off } = await setup({
      runMaintenance: () => {
        started = true;
        return gate.then((value) => { order.push('maintenance-settled'); return value; });
      },
      drainMs: 5000,
    });
    const inFlight = route.fetch(post({ contractVersion: 1 }));
    // 等请求越过关闭检查并真正下发维护后才开始卸载（卸载时它必须被等到）。
    await vi.waitFor(() => expect(started).toBe(true));
    const disposing = off!().then(() => { order.push('disposed'); });
    await new Promise((resolve) => setTimeout(resolve, 30));
    release(RESULT);
    expect((await inFlight).status).toBe(200);
    await disposing;
    expect(order).toEqual(['maintenance-settled', 'disposed']);
  });

  it('dispose timeout does not hang forever and later requests read as closing', async () => {
    let release!: (value: MaintenanceResult) => void;
    const gate = new Promise<MaintenanceResult>((resolve) => { release = resolve; });
    const runMaintenance = vi.fn(() => gate);
    const { route, off } = await setup({ runMaintenance, drainMs: 30 });
    const inFlight = route.fetch(post({ contractVersion: 1 }));
    await vi.waitFor(() => expect(runMaintenance).toHaveBeenCalledTimes(1));
    const started = Date.now();
    await off!();
    expect(Date.now() - started).toBeLessThan(2000);
    const late = await route.fetch(post({ contractVersion: 1 }));
    expect(late.status).toBe(409);
    expect(await readJson(late)).toMatchObject({
      status: 'error', error: { code: 'STORE_UNAVAILABLE', retryable: false },
    });
    release(RESULT);
    expect((await inFlight).status).toBe(200);
  });
});
