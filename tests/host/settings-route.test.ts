/**
 * 压缩总开关 settings 路由与 stats 响应注入的契约测试：只验证写开关的
 * 幂等/回显/错误映射与 stats 三类成功响应的 compressionEnabled 注入，
 * 不经过真实配置编辑器或浏览器。
 */
import { describe, expect, it } from 'vitest';
import {
  SETTINGS_ROUTE_PATH,
  registerSettingsRoute,
  settingsErrorResponseSchema,
  settingsSuccessResponseSchema,
  type SettingsRouteDeps,
} from '../../src/host/settings-route.js';
import {
  STATS_ROUTE_PATH,
  registerStatsRoutes,
} from '../../src/host/stats-route.js';
import type { StatsFetchRouteLike } from '../../src/host/route-common.js';
import { StatsInvalidationHub } from '../../src/host/stats-events.js';
import {
  statsFactsResponseRequiredSchema,
  statsPageResponseRequiredSchema,
  statsSessionsResponseRequiredSchema,
  type StatsWireResponse,
} from '../../src/contract/stats-schema.js';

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

const postSettings = (body: unknown): Request =>
  new Request(`http://127.0.0.1${SETTINGS_ROUTE_PATH}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });

/** 假配置编辑器：把 change 的结果交给 apply 落地（模拟宿主 reconcile 后引用新值）。 */
function fakeEditor(apply: (next: Record<string, unknown>) => void) {
  const calls: Array<{ entry: unknown; current: Record<string, unknown>; next: Record<string, unknown> }> = [];
  const editor = {
    async edit(
      entry: unknown,
      change: (current: Record<string, unknown>, inherited: Record<string, unknown>) => Record<string, unknown>,
    ): Promise<void> {
      const current: Record<string, unknown> = { theme: 'dark', compressionEnabled: true, growthTokens: 50000 };
      const next = change(current, {});
      calls.push({ entry, current, next });
      apply(next);
    },
  };
  return { calls, editor };
}

async function setup(deps: Omit<SettingsRouteDeps, 'readGrowthLive'> & { readGrowthLive?: () => number }) {
  const { ctx, routes } = fakeRoutes();
  const full: SettingsRouteDeps = { readGrowthLive: () => 50000, ...deps };
  const off = await registerSettingsRoute(ctx, full);
  return { routes, off, route: routes.get(SETTINGS_ROUTE_PATH)! };
}

describe('compression settings route', () => {
  it('registers an exact buffered POST route, is disposable, and skips when the host capability is absent', async () => {
    const entry = { id: 'strata' };
    const { calls, editor } = fakeEditor(() => {});
    const { routes, off } = await setup({
      getEntry: () => entry,
      getEditor: () => editor,
      readLive: () => true,
    });
    expect(off).toBeTypeOf('function');
    expect(routes.get(SETTINGS_ROUTE_PATH)).toMatchObject({ methods: ['POST'], requestBody: 'buffered' });
    await off!();
    await off!();
    expect(routes.size).toBe(0);
    expect(calls).toHaveLength(0);
    expect(await registerSettingsRoute({}, {
      getEntry: () => entry, getEditor: () => editor, readLive: () => true, readGrowthLive: () => 50000,
    })).toBeUndefined();
  });

  it('treats a same-value write as an idempotent no-op without calling edit', async () => {
    const { calls, editor } = fakeEditor(() => { throw new Error('edit must not run'); });
    const { route, off } = await setup({
      getEntry: () => ({ id: 'strata' }),
      getEditor: () => editor,
      readLive: () => true,
    });
    const response = await route.fetch(postSettings({ contractVersion: 1, compressionEnabled: true }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      contractVersion: 1, status: 'ok', compressionEnabled: true, growthTokens: 50000, changed: false,
    });
    expect(calls).toHaveLength(0);
    await off!();

    // 无编辑器面时同值请求同样幂等成功（无需写配置）。
    const noEditor = await setup({
      getEntry: () => undefined,
      getEditor: () => undefined,
      readLive: () => false,
    });
    const off2 = await noEditor.route.fetch(postSettings({ compressionEnabled: false }));
    expect(off2.status).toBe(200);
    expect(await off2.json()).toEqual({
      contractVersion: 1, status: 'ok', compressionEnabled: false, growthTokens: 50000, changed: false,
    });
    await noEditor.off!();
  });

  it('writes through the editor once and echoes the live value read back after the edit', async () => {
    const entry = { id: 'strata' };
    let refValue = true;
    const { calls, editor } = fakeEditor((next) => { refValue = next.compressionEnabled === true; });
    const { route, off } = await setup({
      getEntry: () => entry,
      getEditor: () => editor,
      readLive: () => refValue,
      readRefValue: () => refValue,
    });
    const response = await route.fetch(postSettings({ contractVersion: 1, compressionEnabled: false }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      contractVersion: 1, status: 'ok', compressionEnabled: false, growthTokens: 50000, changed: true,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.entry).toBe(entry);
    // change 必须保留既有键，只覆写目标键。
    expect(calls[0]!.next).toEqual({ theme: 'dark', compressionEnabled: false, growthTokens: 50000 });
    await off!();
  });

  it('echoes the ref value rather than the requested value when the post-edit readback diverges', async () => {
    let refValue = true;
    const { editor } = fakeEditor(() => { /* reconcile 后 live 仍未翻转 */ });
    const { route, off } = await setup({
      getEntry: () => ({ id: 'strata' }),
      getEditor: () => editor,
      readLive: () => true,
      readRefValue: () => refValue,
    });
    const response = await route.fetch(postSettings({ compressionEnabled: false }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      contractVersion: 1, status: 'ok', compressionEnabled: true, growthTokens: 50000, changed: false,
    });
    refValue = false;
    await off!();
  });

  it('常量回退模式（无 readRefValue）回显已落盘目标值且 changed=true', async () => {
    const { calls, editor } = fakeEditor(() => { /* 常量闭包无实读源，live 不随 edit 变 */ });
    const { route, off } = await setup({
      getEntry: () => ({ id: 'strata' }),
      getEditor: () => editor,
      readLive: () => true,
    });
    const response = await route.fetch(postSettings({ contractVersion: 1, compressionEnabled: false }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      contractVersion: 1, status: 'ok', compressionEnabled: false, growthTokens: 50000, changed: true,
    });
    expect(calls).toHaveLength(1);
    await off!();
  });

  it('双键 patch：只给 growthTokens 时只写该键，响应双键回显', async () => {
    let refGrowth = 50000;
    const { calls, editor } = fakeEditor((next) => { refGrowth = next.growthTokens as number; });
    const { route, off } = await setup({
      getEntry: () => ({ id: 'strata' }),
      getEditor: () => editor,
      readLive: () => true,
      readRefValue: () => true,
      readGrowthLive: () => refGrowth,
      readGrowthRefValue: () => refGrowth,
    });
    const response = await route.fetch(postSettings({ growthTokens: 80000 }));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toEqual({
      contractVersion: 1, status: 'ok', compressionEnabled: true, growthTokens: 80000, changed: true,
    });
    expect(settingsSuccessResponseSchema.parse(body)).toEqual(body);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.next).toEqual({ theme: 'dark', compressionEnabled: true, growthTokens: 80000 });
    await off!();
  });

  it('双键 patch：两键同给时一次 edit 合并写入两键', async () => {
    let refEnabled = true;
    let refGrowth = 50000;
    const { calls, editor } = fakeEditor((next) => {
      refEnabled = next.compressionEnabled === true;
      refGrowth = next.growthTokens as number;
    });
    const { route, off } = await setup({
      getEntry: () => ({ id: 'strata' }),
      getEditor: () => editor,
      readLive: () => refEnabled,
      readRefValue: () => refEnabled,
      readGrowthLive: () => refGrowth,
      readGrowthRefValue: () => refGrowth,
    });
    const response = await route.fetch(postSettings({ compressionEnabled: false, growthTokens: 120000 }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      contractVersion: 1, status: 'ok', compressionEnabled: false, growthTokens: 120000, changed: true,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.next).toEqual({ theme: 'dark', compressionEnabled: false, growthTokens: 120000 });
    await off!();
  });

  it('双键 patch：两键皆与现值相同则幂等不写', async () => {
    const { calls, editor } = fakeEditor(() => { throw new Error('edit must not run'); });
    const { route, off } = await setup({
      getEntry: () => ({ id: 'strata' }),
      getEditor: () => editor,
      readLive: () => true,
      readGrowthLive: () => 50000,
    });
    const response = await route.fetch(postSettings({ compressionEnabled: true, growthTokens: 50000 }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      contractVersion: 1, status: 'ok', compressionEnabled: true, growthTokens: 50000, changed: false,
    });
    expect(calls).toHaveLength(0);
    await off!();
  });

  it('双键 patch：growthTokens 越界/非整数/非数一律 400 且不写', async () => {
    const { calls, editor } = fakeEditor(() => { throw new Error('edit must not run'); });
    const { route, off } = await setup({
      getEntry: () => ({ id: 'strata' }),
      getEditor: () => editor,
      readLive: () => true,
      readGrowthLive: () => 50000,
    });
    for (const bad of [4999, 1000001, 50000.5, -5, 0]) {
      const response = await route.fetch(postSettings({ growthTokens: bad }));
      expect(response.status, `growthTokens=${bad}`).toBe(400);
      const body = await response.json();
      expect(body).toMatchObject({ error: { code: 'INVALID_REQUEST' } });
      expect((body as { error: { message: string } }).error.message).toContain('5k–1000k');
    }
    for (const bad of ['50000', null, true]) {
      const response = await route.fetch(postSettings({ growthTokens: bad }));
      expect(response.status, `growthTokens=${String(bad)}`).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: 'INVALID_REQUEST' } });
    }
    expect(calls).toHaveLength(0);
    await off!();
  });

  it('双键 patch：常量回退只给 growthTokens 时回显目标值且 changed=true', async () => {
    const { calls, editor } = fakeEditor(() => { /* 无实读源 */ });
    const { route, off } = await setup({
      getEntry: () => ({ id: 'strata' }),
      getEditor: () => editor,
      readLive: () => true,
      readGrowthLive: () => 50000,
    });
    const response = await route.fetch(postSettings({ growthTokens: 80000 }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      contractVersion: 1, status: 'ok', compressionEnabled: true, growthTokens: 80000, changed: true,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.next).toEqual({ theme: 'dark', compressionEnabled: true, growthTokens: 80000 });
    // 成功 schema 双键必填：缺 growthTokens 的旧形态被拒绝。
    expect(settingsSuccessResponseSchema.safeParse({
      contractVersion: 1, status: 'ok', compressionEnabled: true, changed: true,
    }).success).toBe(false);
    await off!();
  });

  it('edit 期间请求被中止时回 499 而非 CONFIG_EDIT_REJECTED', async () => {
    const ctrl = new AbortController();
    const editor = {
      async edit(): Promise<void> {
        ctrl.abort();
        const err = new Error('aborted');
        err.name = 'AbortError';
        throw err;
      },
    };
    const { route, off } = await setup({
      getEntry: () => ({ id: 'strata' }),
      getEditor: () => editor,
      readLive: () => true,
    });
    const request = new Request(`http://127.0.0.1${SETTINGS_ROUTE_PATH}`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ compressionEnabled: false }), signal: ctrl.signal,
    });
    const response = await route.fetch(request);
    expect(response.status).toBe(499);
    await off!();
  });

  it('dispose 等待在途 edit 收敛后才卸载完成', async () => {
    let releaseEdit: () => void = () => {};
    const editGate = new Promise<void>((resolve) => { releaseEdit = resolve; });
    let editEntered = false;
    const editor = {
      async edit(): Promise<void> {
        editEntered = true;
        await editGate;
      },
    };
    const { route, off } = await setup({
      getEntry: () => ({ id: 'strata' }),
      getEditor: () => editor,
      readLive: () => true,
    });
    const fetchPromise = route.fetch(postSettings({ compressionEnabled: false }));
    for (let i = 0; i < 50 && !editEntered; i += 1) await Promise.resolve();
    expect(editEntered).toBe(true);
    let disposed = false;
    const offPromise = off!().then(() => { disposed = true; });
    await Promise.resolve();
    expect(disposed).toBe(false);
    releaseEdit();
    const response = await fetchPromise;
    expect(response.status).toBe(200);
    await offPromise;
    expect(disposed).toBe(true);
  });

  it('drainMs 可配：预算耗尽后 dispose 不再等待在途 edit', async () => {
    let releaseEdit: () => void = () => {};
    const editGate = new Promise<void>((resolve) => { releaseEdit = resolve; });
    let editEntered = false;
    const editor = {
      async edit(): Promise<void> {
        editEntered = true;
        await editGate;
      },
    };
    const { route, off } = await setup({
      getEntry: () => ({ id: 'strata' }),
      getEditor: () => editor,
      readLive: () => true,
      drainMs: 30,
    });
    const fetchPromise = route.fetch(postSettings({ compressionEnabled: false }));
    for (let i = 0; i < 50 && !editEntered; i += 1) await Promise.resolve();
    expect(editEntered).toBe(true);
    const started = Date.now();
    await off!();
    expect(Date.now() - started).toBeLessThan(500);
    releaseEdit();
    await fetchPromise;
  });

  it('maps a missing entry or editor to 409 CONFIG_UNAVAILABLE', async () => {
    for (const deps of [
      { getEntry: () => undefined, getEditor: () => ({ async edit() {} }), readLive: () => true },
      { getEntry: () => ({ id: 'x' }), getEditor: () => undefined, readLive: () => true },
    ] as SettingsRouteDeps[]) {
      const { route, off } = await setup(deps);
      const response = await route.fetch(postSettings({ compressionEnabled: false }));
      expect(response.status).toBe(409);
      const body = await response.json();
      expect(body).toMatchObject({
        contractVersion: 1, status: 'error',
        error: { code: 'CONFIG_UNAVAILABLE', retryable: false },
      });
      expect(settingsErrorResponseSchema.parse(body)).toEqual(body);
      await off!();
    }
  });

  it('maps an editor rejection to 409 CONFIG_EDIT_REJECTED carrying the host message', async () => {
    const editor = { async edit(): Promise<void> { throw new Error('profile locked by another writer'); } };
    const { route, off } = await setup({
      getEntry: () => ({ id: 'strata' }),
      getEditor: () => editor,
      readLive: () => true,
    });
    const response = await route.fetch(postSettings({ compressionEnabled: false }));
    expect(response.status).toBe(409);
    const body = await response.json();
    expect(body).toMatchObject({
      contractVersion: 1, status: 'error', error: { code: 'CONFIG_EDIT_REJECTED', retryable: false },
    });
    expect((body as { error: { message: string } }).error.message).toContain('profile locked by another writer');
    expect(settingsErrorResponseSchema.parse(body)).toEqual(body);
    await off!();
  });

  it('rejects malformed JSON, missing/non-boolean fields and extra keys with 400 INVALID_REQUEST', async () => {
    const { route, off } = await setup({
      getEntry: () => ({ id: 'strata' }),
      getEditor: () => ({ async edit() { throw new Error('must not run'); } }),
      readLive: () => true,
    });
    const badBodies: Request[] = [
      new Request(`http://127.0.0.1${SETTINGS_ROUTE_PATH}`, { method: 'POST', body: '{' }),
      postSettings({}),
      postSettings({ compressionEnabled: 'false' }),
      postSettings({ compressionEnabled: true, unexpected: 1 }),
      postSettings({ contractVersion: 2, compressionEnabled: false }),
    ];
    for (const request of badBodies) {
      const response = await route.fetch(request);
      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body).toMatchObject({
        contractVersion: 1, status: 'error', error: { code: 'INVALID_REQUEST', retryable: false },
      });
      expect(settingsErrorResponseSchema.parse(body)).toEqual(body);
    }
    await off!();
  });

  it('rejects non-POST and post-disposal requests', async () => {
    const { route, off } = await setup({
      getEntry: () => ({ id: 'strata' }),
      getEditor: () => ({ async edit() {} }),
      readLive: () => true,
    });
    const get = await route.fetch(new Request(`http://127.0.0.1${SETTINGS_ROUTE_PATH}`));
    expect(get.status).toBe(405);
    const getBody = await get.json();
    expect(getBody).toMatchObject({ status: 'error', error: { code: 'METHOD_NOT_ALLOWED', retryable: false } });
    expect(settingsErrorResponseSchema.parse(getBody)).toEqual(getBody);
    await off!();
    const afterClose = await route.fetch(postSettings({ compressionEnabled: false }));
    expect(afterClose.status).toBe(409);
    expect(await afterClose.json()).toMatchObject({ error: { code: 'CONFIG_UNAVAILABLE' } });
  });
});

describe('stats compressionEnabled injection', () => {
  const emptyProgress = { coveredCount: 0, pendingCount: 0, failedCount: 0, unavailableCount: 0 };
  const page = {
    contractVersion: 1, status: 'ok', kind: 'page', availability: 'initializing',
    dataVersion: null, observedAt: 1, meterVersions: [], rollup: null,
    progress: emptyProgress, sessions: [], nextSessionsCursor: null, unavailable: null,
  } as unknown as StatsWireResponse;
  const sessions = {
    contractVersion: 1, status: 'ok', kind: 'sessions', availability: 'ready',
    dataVersion: 'v1', observedAt: 1, sessions: [], nextCursor: null, unavailable: null,
  } as unknown as StatsWireResponse;
  const facts = {
    contractVersion: 1, status: 'ok', kind: 'facts', availability: 'initializing',
    dataVersion: null, observedAt: 1, facts: [], nextCursor: null, unavailable: null,
  } as unknown as StatsWireResponse;
  const summary = {
    contractVersion: 1, status: 'ok', kind: 'summary',
    summary: { state: 'missing', text: null, message: 'gone', retryable: false },
  } as unknown as StatsWireResponse;
  const failure = {
    contractVersion: 1, status: 'error', error: { code: 'invalid-request', message: 'no', retryable: false },
  } as unknown as StatsWireResponse;

  const postStats = (): Request =>
    new Request(`http://127.0.0.1${STATS_ROUTE_PATH}`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ contractVersion: 1, kind: 'page' }),
    });

  async function setupStats(
    reply: StatsWireResponse,
    readCompressionEnabled?: () => boolean,
    readGrowthTokens?: () => number,
  ) {
    const { ctx, routes } = fakeRoutes();
    const off = await registerStatsRoutes(ctx, {
      hub: new StatsInvalidationHub(),
      reader: { async read() { return reply; } },
      ...(readCompressionEnabled !== undefined ? { readCompressionEnabled } : {}),
      ...(readGrowthTokens !== undefined ? { readGrowthTokens } : {}),
    });
    return { off, route: routes.get(STATS_ROUTE_PATH)! };
  }

  it('injects both live settings into page/sessions/facts successes and keeps summary/error untouched', async () => {
    for (const [reply, schema] of [
      [page, statsPageResponseRequiredSchema],
      [sessions, statsSessionsResponseRequiredSchema],
      [facts, statsFactsResponseRequiredSchema],
    ] as const) {
      const { route, off } = await setupStats(reply, () => false, () => 50000);
      const response = await route.fetch(postStats());
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body).toMatchObject({ compressionEnabled: false, growthTokens: 50000 });
      expect(schema.parse(body)).toEqual(body);
      await off!();
    }
    for (const reply of [summary, failure]) {
      const { route, off } = await setupStats(reply, () => false, () => 50000);
      const response = await route.fetch(postStats());
      const body = await response.json();
      expect(body).not.toHaveProperty('compressionEnabled');
      expect(body).not.toHaveProperty('growthTokens');
      await off!();
    }
  });

  it('injects neither key when only one live reader is wired, keeping the 200 lean shape', async () => {
    for (const setup of [
      () => setupStats(page, () => true),
      () => setupStats(page, undefined, () => 50000),
    ]) {
      const { route, off } = await setup();
      const response = await route.fetch(postStats());
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body).not.toHaveProperty('compressionEnabled');
      expect(body).not.toHaveProperty('growthTokens');
      await off!();
    }
  });

  it('fails through the existing 503 path when the growth reader leaves the finite-positive domain', async () => {
    const { route, off } = await setupStats(page, () => true, () => -1);
    const response = await route.fetch(postStats());
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      contractVersion: 1, status: 'error', error: { code: 'unavailable', retryable: true },
    });
    await off!();
  });

  it('omits the field entirely when no live reader is wired, preserving the lean-stack shape', async () => {
    const { route, off } = await setupStats(page);
    const response = await route.fetch(postStats());
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).not.toHaveProperty('compressionEnabled');
    expect(body).not.toHaveProperty('growthTokens');
    await off!();
  });

  it('fails through the existing 503 path when a hooked response violates the required contract', async () => {
    const malformed = {
      contractVersion: 1, status: 'ok', kind: 'page', availability: 'initializing',
      dataVersion: null, observedAt: 1, meterVersions: [], rollup: null,
      progress: null, sessions: [], nextSessionsCursor: null, unavailable: null,
    } as unknown as StatsWireResponse;
    const { route, off } = await setupStats(malformed, () => true, () => 50000);
    const response = await route.fetch(postStats());
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      contractVersion: 1, status: 'error', error: { code: 'unavailable', retryable: true },
    });
    await off!();
  });

  it('required schemas demand both live keys while the optional wire schema accepts both shapes', () => {
    expect(statsPageResponseRequiredSchema.safeParse(page).success).toBe(false);
    expect(statsPageResponseRequiredSchema.safeParse({ ...page, compressionEnabled: true }).success).toBe(false);
    expect(statsPageResponseRequiredSchema.safeParse({ ...page, growthTokens: 50000 }).success).toBe(false);
    expect(statsPageResponseRequiredSchema.safeParse({
      ...page, compressionEnabled: true, growthTokens: 50000,
    }).success).toBe(true);
    expect(statsSessionsResponseRequiredSchema.safeParse({
      ...sessions, compressionEnabled: false, growthTokens: 50000,
    }).success).toBe(true);
    expect(statsFactsResponseRequiredSchema.safeParse({
      ...facts, compressionEnabled: true, growthTokens: 50000,
    }).success).toBe(true);
  });
});
