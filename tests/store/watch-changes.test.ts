/**
 * StoreClient.watchChanges ← 读 Worker 的 PRAGMA data_version 提示。
 *
 * 锁定：
 * - 写 Worker 提交后，读 Worker 的 data_version 变化触发 watchChanges 监听器；
 * - 通知不带任何事实载荷（监听器零参数），只是失效提示；
 * - 单个监听器抛错被隔离，不阻断其他监听器；监听器可在通知中退订；
 * - 退订后不再收到；close 后 watchChanges 返回 noop、不再触发；
 * - 同一读 Worker 自己的读取不改变 data_version，不产生通知；
 * - 多个读 Worker 各自的变化提示都汇入同一 watchChanges 面。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openStore, type StoreClient } from '../../src/store/store-client.js';

const dirs: string[] = [];
const stores: StoreClient[] = [];

function tempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'strata-watch-'));
  dirs.push(dir);
  return join(dir, 'strata.sqlite3');
}

function anchorSnapshot(savedAt: number): string {
  return JSON.stringify({
    v: 1,
    savedAt,
    stepBaselineTokens: 100,
    lastNudgeStep: 3,
    deferStreak: 0,
    anchorGrowthTokens: 10,
    anchorResyncPending: false,
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

afterEach(async () => {
  for (const store of stores.splice(0)) {
    try {
      await store.close();
    } catch {
      /* already closed by the test */
    }
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('StoreClient.watchChanges（data_version 提示面）', () => {
  it('写 Worker 提交 → 读 Worker data_version 变化 → 监听器零参数收到通知；抛错监听器被隔离；退订生效', async () => {
    const dbPath = tempDbPath();
    const store = await openStore({ dbPath, readWorkers: 1, readWatchIntervalMs: 5 });
    stores.push(store);

    const received: unknown[][] = [];
    const throwing: unknown[][] = [];
    const surviving: unknown[][] = [];
    store.watchChanges((...args: unknown[]) => {
      received.push(args);
    });
    store.watchChanges((...args: unknown[]) => {
      throwing.push(args);
      throw new Error('listener exploded');
    });
    const offSurviving = store.watchChanges((...args: unknown[]) => {
      surviving.push(args);
    });

    // 启动后无写入：不应有虚假通知。
    await sleep(60);
    expect(received).toEqual([]);
    expect(surviving).toEqual([]);

    // 同一读 Worker 自己的读取不改变 data_version。
    await store.read({ op: 'diagnostics' });
    await sleep(60);
    expect(received).toEqual([]);

    // 写 Worker 提交 → 读 Worker 轮询到 data_version 变化。
    await store.write({ op: 'anchorWrite', sessionId: 'watch-1', snapshotJson: anchorSnapshot(1000) });
    await waitFor(() => received.length >= 1 && surviving.length >= 1);
    expect(throwing.length).toBeGreaterThanOrEqual(1);
    for (const args of [...received, ...throwing, ...surviving]) {
      expect(args).toEqual([]);
      expect(args.length).toBe(0);
    }

    // 退订后不再收到；抛错监听器仍注册也不影响退订判定。
    const before = received.length;
    const beforeThrowing = throwing.length;
    const beforeSurviving = surviving.length;
    offSurviving();
    await store.write({ op: 'anchorWrite', sessionId: 'watch-1', snapshotJson: anchorSnapshot(2000) });
    // 第二次提交会先触达仍注册的抛错监听器；等到它再收到一次后再观察退订者。
    await waitFor(() => throwing.length > beforeThrowing);
    await sleep(60);
    expect(received.length).toBeGreaterThan(before);
    expect(surviving.length).toBe(beforeSurviving);
  });

  it('close 后 watchChanges 返回 noop、不再触发；关闭前已有监听器也不被调用', async () => {
    const dbPath = tempDbPath();
    const store = await openStore({ dbPath, readWorkers: 1, readWatchIntervalMs: 5 });
    stores.push(store);
    let calls = 0;
    store.watchChanges(() => {
      calls += 1;
    });
    await store.write({ op: 'anchorWrite', sessionId: 'watch-close', snapshotJson: anchorSnapshot(3000) });
    await waitFor(() => calls >= 1);
    await store.close();
    const countAtClose = calls;
    const off = store.watchChanges(() => {
      calls += 1;
    });
    expect(typeof off).toBe('function');
    expect(() => off()).not.toThrow();
    await sleep(60);
    expect(calls).toBe(countAtClose);
    await expect(store.write({ op: 'anchorWrite', sessionId: 'watch-close', snapshotJson: anchorSnapshot(4000) })).rejects.toMatchObject({
      code: 'closed',
    });
  });

  it('多个读 Worker（2 个）各自的 data_version 提示都汇入同一 watchChanges 监听面且不带载荷', async () => {
    const dbPath = tempDbPath();
    const store = await openStore({ dbPath, readWorkers: 2, readWatchIntervalMs: 5 });
    stores.push(store);
    const received: unknown[][] = [];
    store.watchChanges((...args: unknown[]) => {
      received.push(args);
    });
    await sleep(60);
    expect(received).toEqual([]);
    await store.write({ op: 'anchorWrite', sessionId: 'watch-multi', snapshotJson: anchorSnapshot(5000) });
    // 两个读 Worker 都观察到写 Worker 的提交（每个至少一次提示）。
    await waitFor(() => received.length >= 2);
    for (const args of received) expect(args).toEqual([]);
  });
});
