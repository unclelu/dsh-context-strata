/**
 * 读池 / 写 Worker 失效后的降级边界（真实 StoreClient Worker + 真实 SQLite）：
 *
 * - 读 Worker 全部终止：read 明确报 worker-exited（retryable），统计读服务
 *   显式报 unavailable（code worker-exited），写 Worker 仍可写；锚定网关的
 *   首次加载失败后不开放持久化（persistenceAllowed=false）、save 被忽略、
 *   seal 可完成，已落盘旧值保持原样。
 * - 写 Worker 终止：terminateWriter 显式终止后，写端的后续请求明确报
 *   closed（retryable=false，存储已关闭；在途请求由 WorkerBroker 终止流程
 *   以 closed/retryable=true 结算）。读 Worker 的读取与统计仍可用；锚定
 *   加载仍能读出旧快照，保存失败只经 onWarn 告警、不向调用方抛出、不重试
 *   （非 retryable）、不积压、不破坏旧值。不修改产品逻辑，只锁定现状。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AnchorGateway } from '../../src/host/anchor-gateway.js';
import { importLegacyAnchorsOnce } from '../../src/host/legacy/anchor-importer.js';
import { AnchorRepository } from '../../src/store/anchor-repository.js';
import { openStore, type StoreClient } from '../../src/store/store-client.js';
import { StatsReadService } from '../../src/stats/read-service.js';

const dirs: string[] = [];
const stores: StoreClient[] = [];

function tempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'strata-pool-'));
  dirs.push(dir);
  return join(dir, 'strata.sqlite3');
}

function anchorSnapshot(savedAt: number, stepBaselineTokens: number | null = 100): string {
  return JSON.stringify({
    v: 1,
    savedAt,
    stepBaselineTokens,
    lastNudgeStep: 3,
    deferStreak: 0,
    anchorGrowthTokens: 10,
  });
}

async function open(dbPath: string): Promise<StoreClient> {
  const store = await openStore({ dbPath, readWorkers: 1, readWatchIntervalMs: 10 });
  stores.push(store);
  return store;
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const PAGE_REQUEST = { contractVersion: 1, kind: 'page' } as const;

function fakeAgent() {
  const agent = {
    ctx: {
      effect: (_cb: () => unknown) => {
        /* capture nothing: tests only need the permit to be granted */
      },
    },
  };
  return agent as any;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

afterEach(async () => {
  for (const store of stores.splice(0).reverse()) {
    await store.close().catch(() => undefined);
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('读池失效（terminateReaders）', () => {
  it('read 报 worker-exited、统计 unavailable、写仍可用；锚定加载失败后不开放持久化、save 被忽略、旧值原样保留', async () => {
    const dbPath = tempDbPath();
    const store = await open(dbPath);
    const imported = await importLegacyAnchorsOnce({ store });
    expect(imported.status).toBe('activated-empty');
    const original = anchorSnapshot(1000);
    await store.write({ op: 'anchorWrite', sessionId: 'anchor-r', snapshotJson: original });

    const stats = new StatsReadService(store);
    const healthy = await stats.read(PAGE_REQUEST);
    expect(healthy.status).toBe('ok');
    expect((healthy as any).availability).not.toBe('unavailable');

    await store.terminateReaders();

    await expect(store.read({ op: 'diagnostics' })).rejects.toMatchObject({
      code: 'worker-exited',
      retryable: true,
    });
    const page = await stats.read(PAGE_REQUEST);
    expect(page).toMatchObject({
      status: 'ok',
      kind: 'page',
      availability: 'unavailable',
      dataVersion: null,
      rollup: null,
      sessions: [],
      unavailable: { code: 'worker-exited', retryable: true },
    });

    // 写 Worker 独立存活：读池死掉后仍可写。
    await expect(
      store.write({ op: 'anchorWrite', sessionId: 'anchor-r2', snapshotJson: anchorSnapshot(1100) }),
    ).resolves.toBeNull();

    const warns: Array<[string, unknown]> = [];
    const gateway = new AnchorGateway(new AnchorRepository(store), {
      debounceMs: 1,
      retryDelayMs: 5,
      maxRetries: 1,
      onWarn: (stage, error) => warns.push([stage, error]),
    });
    const handle = gateway.acquire(fakeAgent(), 'anchor-r');
    expect(handle).toBeDefined();
    // 首次加载读失败 → 不当作空库、不开放持久化写。
    expect(await handle!.load()).toBeUndefined();
    expect(handle!.persistenceAllowed).toBe(false);
    expect(warns.some(([stage]) => stage.includes('load'))).toBe(true);
    // 未获许可：save 被忽略、不积压。
    handle!.save({
      stepBaselineTokens: 999,
      lastNudgeStep: 9,
      defer: { streak: 1 },
      anchorGrowthTokens: 20,
    } as any, { immediate: true });
    expect(handle!.pendingCount).toBe(0);
    await expect(gateway.sealAll()).resolves.toBeUndefined();

    await store.close();
    stores.splice(stores.indexOf(store), 1);
    // 重新打开（读池恢复）核对：旧快照未被未许可的 save 覆盖，读池死后写入仍持久化。
    const reopened = await open(dbPath);
    const stored = await reopened.read<string | null>({ op: 'anchorRead', sessionId: 'anchor-r' });
    expect(stored).toBe(original);
    const stored2 = await reopened.read<string | null>({ op: 'anchorRead', sessionId: 'anchor-r2' });
    expect(stored2).toBe(anchorSnapshot(1100));
  });
});

describe('写 Worker 失效（terminateWriter）', () => {
  it('显式终止写 Worker 后 write 报 closed（非重试）、读与统计仍可用；锚定加载仍读旧快照，保存只告警不重试且不破坏旧值', async () => {
    const dbPath = tempDbPath();
    const store = await open(dbPath);
    const imported = await importLegacyAnchorsOnce({ store });
    expect(imported.status).toBe('activated-empty');
    const original = anchorSnapshot(1000);
    await store.write({ op: 'anchorWrite', sessionId: 'anchor-w', snapshotJson: original });

    const stats = new StatsReadService(store);
    await store.terminateWriter();

    await expect(
      store.write({ op: 'anchorWrite', sessionId: 'anchor-w', snapshotJson: anchorSnapshot(2000) }),
    ).rejects.toMatchObject({ code: 'closed', retryable: false });
    // 读 Worker 不受影响：诊断与统计仍可用。
    const diagnostics = await store.read<{ queryOnly: number }>({ op: 'diagnostics' });
    expect(diagnostics.queryOnly).toBe(1);
    const page = await stats.read(PAGE_REQUEST);
    expect(page.status).toBe('ok');
    expect((page as any).availability).not.toBe('unavailable');
    expect(await store.read<string | null>({ op: 'anchorRead', sessionId: 'anchor-w' })).toBe(original);

    const warns: Array<[string, unknown]> = [];
    const gateway = new AnchorGateway(new AnchorRepository(store), {
      debounceMs: 1,
      retryDelayMs: 10,
      maxRetries: 1,
      onWarn: (stage, error) => warns.push([stage, error]),
    });
    const handle = gateway.acquire(fakeAgent(), 'anchor-w');
    expect(handle).toBeDefined();
    const loaded = await handle!.load();
    expect(loaded).toMatchObject({ v: 1, savedAt: 1000 });
    // 读成功即开放持久化；写失败不会把加载态改回失败，也不会向调用方抛出。
    expect(handle!.persistenceAllowed).toBe(true);

    expect(() => handle!.save({
      stepBaselineTokens: 222,
      lastNudgeStep: 7,
      defer: { streak: 2 },
      anchorGrowthTokens: 33,
    } as any, { immediate: true })).not.toThrow();
    await waitFor(() => warns.filter(([stage]) => stage.includes('write')).length >= 1);
    // 写端错误为非重试（closed，retryable=false）：maxRetries=1 也不触发重试，
    // 失败值不积压、不再自动重试，调用方无异常。
    await waitFor(() => handle!.pendingCount === 0);
    await sleep(80);
    expect(warns.filter(([stage]) => stage.includes('write')).length).toBe(1);
    expect(handle!.pendingCount).toBe(0);

    // 再来一次新保存：同样只尝试一次、仍不向调用方抛出；重试计数不增长。
    const writeWarnsBefore = warns.filter(([stage]) => stage.includes('write')).length;
    handle!.save({
      stepBaselineTokens: 333,
      lastNudgeStep: 8,
      defer: { streak: 3 },
      anchorGrowthTokens: 44,
    } as any, { immediate: true });
    await waitFor(() => warns.filter(([stage]) => stage.includes('write')).length > writeWarnsBefore);
    await sleep(80);
    expect(handle!.pendingCount).toBe(0);
    const writeWarnsAfter = warns.filter(([stage]) => stage.includes('write')).length;
    expect(writeWarnsAfter - writeWarnsBefore).toBe(1);
    await expect(gateway.sealAll()).resolves.toBeUndefined();

    await store.close();
    stores.splice(stores.indexOf(store), 1);
    // 重新打开（新写 Worker）核对：旧快照仍是原值，失败的保存没有留下半写或覆盖。
    const reopened = await open(dbPath);
    const stored = await reopened.read<string | null>({ op: 'anchorRead', sessionId: 'anchor-w' });
    expect(stored).toBe(original);
    // 新写 Worker 恢复正常写入。
    await expect(
      reopened.write({ op: 'anchorWrite', sessionId: 'anchor-w', snapshotJson: anchorSnapshot(3000) }),
    ).resolves.toBeNull();
    expect(await reopened.read<string | null>({ op: 'anchorRead', sessionId: 'anchor-w' })).toBe(anchorSnapshot(3000));
  });
});

describe('Worker 自发退出（非显式 terminate）', () => {
  async function settle<T>(promise: Promise<T>, ms = 300) {
    return Promise.race([
      promise.then(
        (value) => ({ state: 'fulfilled' as const, value }),
        (error: { code?: string; retryable?: boolean }) => ({ state: 'rejected' as const, error }),
      ),
      new Promise<{ state: 'hung' }>((resolve) => setTimeout(() => resolve({ state: 'hung' }), ms)),
    ]);
  }

  it('在途请求立即失败、后续请求与 close 不再挂起', async () => {
    const dbPath = tempDbPath();
    const store = await openStore({
      dbPath,
      readWorkers: 1,
      workerUrl: new URL('./fixtures/crash-on-request-worker.mjs', import.meta.url),
    });
    stores.push(store);

    // The crash response and the subsequent requests must settle without any
    // external timeout; this race only keeps a regression from hanging CI.
    expect(await settle(store.write({ op: 'probe-crash' }))).toEqual({
      state: 'rejected',
      error: expect.objectContaining({ code: 'worker-exited', retryable: true }),
    });

    expect(await settle(store.write({ op: 'anything' }))).toEqual({
      state: 'rejected',
      error: expect.objectContaining({ code: 'closed', retryable: false }),
    });
    // The independent read pool is still alive and usable.
    expect(await settle(store.read<{ queryOnly: number }>({ op: 'diagnostics' }))).toEqual({
      state: 'fulfilled',
      value: expect.objectContaining({ queryOnly: 1 }),
    });
    expect(await settle(store.close())).toEqual({ state: 'fulfilled', value: undefined });
    stores.splice(stores.indexOf(store), 1);
  });

  it('读取 Worker 自发退出后，下一次读取立即失败而不是静默 pending', async () => {
    const dbPath = tempDbPath();
    const store = await openStore({
      dbPath,
      readWorkers: 2,
      workerUrl: new URL('./fixtures/crash-on-request-worker.mjs', import.meta.url),
    });
    stores.push(store);

    expect(await settle(store.read({ op: 'probe-crash' }))).toEqual({
      state: 'rejected',
      error: expect.objectContaining({ code: 'worker-exited', retryable: true }),
    });

    // Two readers are opened; only one received the crash probe. The round
    // robin cursor must skip the dead one and use the surviving ready Worker.
    expect(await settle(store.read({ op: 'probe-crash' }))).toEqual({
      state: 'rejected',
      error: expect.objectContaining({ code: 'worker-exited', retryable: true }),
    });
    // Both are now dead; a further read must fail synchronously from the pool.
    expect(await settle(store.read({ op: 'diagnostics' }))).toEqual({
      state: 'rejected',
      error: expect.objectContaining({ code: 'worker-exited', retryable: true }),
    });
    expect(await settle(store.close())).toEqual({ state: 'fulfilled', value: undefined });
    stores.splice(stores.indexOf(store), 1);
  });
});

describe('已取消读的单线程 Worker', () => {
  it('单飞读取消后终止并重建 reader，后续读取恢复而不是一直占用', async () => {
    const dbPath = tempDbPath();
    const store = await openStore({
      dbPath,
      readWorkers: 1,
      readWatchIntervalMs: 10,
      workerUrl: new URL('./fixtures/abort-once-read-worker.mjs', import.meta.url),
    });
    stores.push(store);

    // The first read connection never answers: its in-flight request is an
    // uninterruptible synchronous SQLite call in the Worker.
    const controller = new AbortController();
    const stalled = store.read({ op: 'diagnostics' }, { signal: controller.signal });
    await sleep(20);
    controller.abort();
    await expect(stalled).rejects.toMatchObject({ name: 'AbortError' });

    // The aborted read must release the single reader. Until its replacement
    // is ready a new read may fail fast with the retryable worker-exited code;
    // it must never sit behind the abandoned synchronous query.
    let recovered: { queryOnly: number } | undefined;
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      const probeAbort = new AbortController();
      const timer = setTimeout(() => probeAbort.abort(), 120);
      try {
        recovered = await store.read<{ queryOnly: number }>({ op: 'diagnostics' }, { signal: probeAbort.signal });
        clearTimeout(timer);
        break;
      } catch (error) {
        clearTimeout(timer);
        const code = (error as { name?: string; code?: string }).name === 'AbortError'
          ? 'AbortError'
          : (error as { code?: string }).code;
        if (code !== 'worker-exited' && code !== 'AbortError') throw error;
        await sleep(10);
      }
    }
    expect(recovered).toMatchObject({ queryOnly: 1 });

    await expect(store.close()).resolves.toBeUndefined();
    stores.splice(stores.indexOf(store), 1);
  });
});
