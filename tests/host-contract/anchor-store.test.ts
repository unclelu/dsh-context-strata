/**
 * AnchorStore 契约测试：
 * 用**真**宿主 storage 服务 + json 后端（从安装路径动态加载，项目不引
 * 宿主依赖）验证单元描述符合法、per-record roundtrip、并发写不丢、
 * NaN↔null 编码、坏记录/版本不符丢弃、服务缺失降级与 dispose flush。
 *
 * 另含不依赖宿主的纯函数断言（守卫六条、快照捕获/还原、单元名规则反证）。
 * 临时根目录建在系统 tmp 下并在用例结束清理（AGENTS.md：临时测试用完即删）。
 */
import { describe, expect, it } from 'vitest';

// @ts-ignore -- 项目 lib 无 Node 类型面，node:* 仅运行时存在
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
// @ts-ignore
import { tmpdir } from 'node:os';
// @ts-ignore
import { join } from 'node:path';

import { DEFAULT_PLUGIN_CONFIG, type PluginConfig } from '../../src/config.js';
import type { SessionRuntime } from '../../src/core/scheduler.js';
import { mintCalibrateTokens, mintStepTokens } from '../../src/core/types.js';
import {
  acceptSnapshot,
  ANCHOR_TABLE,
  ANCHOR_UNIT_NAME,
  AnchorStore,
  captureSnapshot,
  parseSnapshot,
  runtimeFromSnapshot,
} from '../../src/host/anchor-store.js';
import { loadHostModule } from './harness.js';

const CONFIG: PluginConfig = { ...DEFAULT_PLUGIN_CONFIG, growthMeasurement: 'anchor' };

/** Minimal runtime fixture with an established anchor chain (numbers small for readability). */
function runtimeWith(over: Partial<Omit<SessionRuntime, 'stepBaselineTokens'>> & { stepBaselineTokens?: number } = {}): SessionRuntime {
  const { stepBaselineTokens = 10_000, ...rest } = over;
  return {
    stepBaselineTokens: mintStepTokens(stepBaselineTokens),
    lastNudgeStep: 2,
    defer: { streak: 0 },
    configSnapshot: Object.freeze({ ...CONFIG }),
    incrementsCursor: { modelStepsCompleted: 4, compressCompleted: 0, nativeCompressCompleted: 0 },
    anchorGrowthTokens: 49_000,
    anchorPrevStepTokens: mintStepTokens(10_000),
    anchorPrevTotalTokens: mintCalibrateTokens(30_000),
    anchorPrevKind: 'usage',
    anchorPrevLogRevision: 9,
    anchorLastRho: 1.2,
    anchorFlipCount: 0,
    ...rest,
  };
}

const ZERO_COUNTS = { modelStepsCompleted: 4, compressCompleted: 0, nativeCompressCompleted: 0 };

async function mountStorage(root: string): Promise<any> {
  const cordis = await loadHostModule('cordis/lib/index.js');
  const storageMod = await loadHostModule('dsh-storage/lib/index.js');
  const jsonMod = await loadHostModule('dsh-storage-json/lib/index.js');
  const ctx = new cordis.Context();
  await ctx.plugin(storageMod.default ?? storageMod.Storage);
  await ctx.plugin(jsonMod.default ?? jsonMod, { root });
  return ctx;
}

async function withStorage(
  fn: (ctx: any, root: string) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'strata-anchor-'));
  const ctx = await mountStorage(root);
  try {
    await fn(ctx, root);
  } finally {
    try { await ctx.dispose?.(); } catch { /* best effort teardown */ }
    await rm(root, { recursive: true, force: true });
  }
}

function recordPath(root: string, sessionId: string): string {
  return join(root, ANCHOR_UNIT_NAME, ANCHOR_TABLE, `${sessionId}.json`);
}

describe('AnchorStore × 真 storage 后端', () => {
  it('per-record roundtrip：写后新实例读回，NaN 哨兵落 null', async () => {
    await withStorage(async (ctx, root) => {
      const store = new AnchorStore(ctx, CONFIG, { debounceMs: 5 });
      store.save('session-a', runtimeWith({
        stepBaselineTokens: Number.NaN,
        anchorGrowthTokens: Number.NaN,
        anchorResyncPending: true,
        deferSkipArmed: true,
      }), { immediate: true });
      await store.flush();
      await store.close();

      const fresh = new AnchorStore(ctx, CONFIG, { debounceMs: 5 });
      const snap = await fresh.loadOnce('session-a');
      expect(snap).toBeDefined();
      expect(snap?.stepBaselineTokens).toBeNull();
      expect(snap?.anchorGrowthTokens).toBeNull();
      expect(snap?.anchorPrevTotalTokens).toBe(30_000);
      expect(snap?.anchorPrevKind).toBe('usage');
      expect(snap?.logRevision).toBe(9);
      expect(snap?.anchorResyncPending).toBe(true);
      expect(snap?.deferSkipArmed).toBe(true);
      expect(snap?.cursor).toEqual(ZERO_COUNTS);
      await fresh.close();

      // 磁盘上的 per-record 文档形状：{version, record}，NaN 落 null。
      const doc = JSON.parse(await readFile(recordPath(root, 'session-a'), 'utf8'));
      expect(doc.version).toBe(1);
      expect(doc.record.stepBaselineTokens).toBeNull();
      expect(doc.record.anchorGrowthTokens).toBeNull();
    });
  });

  it('并发写不丢：两会话各自防抖写排空后都能读回', async () => {
    await withStorage(async (ctx) => {
      const store = new AnchorStore(ctx, CONFIG, { debounceMs: 5 });
      store.save('session-a', runtimeWith({ lastNudgeStep: 3 }));
      store.save('session-b', runtimeWith({ lastNudgeStep: 4 }));
      await store.flush();
      await store.close();

      const fresh = new AnchorStore(ctx, CONFIG, { debounceMs: 5 });
      expect((await fresh.loadOnce('session-a'))?.lastNudgeStep).toBe(3);
      expect((await fresh.loadOnce('session-b'))?.lastNudgeStep).toBe(4);
      await fresh.close();
    });
  });

  it('dispose 时 flush 落盘（防抖窗口内的写不丢）', async () => {
    await withStorage(async (ctx) => {
      const store = new AnchorStore(ctx, CONFIG, { debounceMs: 10_000 });
      store.save('session-a', runtimeWith({ lastNudgeStep: 7 }));
      await store.close(); // 先 flush 再 close
      const fresh = new AnchorStore(ctx, CONFIG, { debounceMs: 5 });
      expect((await fresh.loadOnce('session-a'))?.lastNudgeStep).toBe(7);
      await fresh.close();
    });
  });

  it('坏记录 / 版本不符逐类按缺失读，不炸', async () => {
    await withStorage(async (ctx, root) => {
      const tableDir = join(root, ANCHOR_UNIT_NAME, ANCHOR_TABLE);
      await mkdir(tableDir, { recursive: true });
      await writeFile(join(tableDir, 'session-stale-stamp.json'), JSON.stringify({
        version: 2,
        record: { v: 1, savedAt: 1 },
      }));
      await writeFile(join(tableDir, 'session-extra-field.json'), JSON.stringify({
        version: 1,
        record: { ...captureSnapshot(runtimeWith(), 1), extra: true },
      }));
      await writeFile(join(tableDir, 'session-missing-field.json'), JSON.stringify({
        version: 1,
        record: { v: 1, savedAt: 1 },
      }));
      await writeFile(join(tableDir, 'session-good.json'), JSON.stringify({
        version: 1,
        record: captureSnapshot(runtimeWith(), 1),
      }));

      const store = new AnchorStore(ctx, CONFIG, { debounceMs: 5 });
      expect(await store.loadOnce('session-stale-stamp')).toBeUndefined();
      expect(await store.loadOnce('session-extra-field')).toBeUndefined();
      expect(await store.loadOnce('session-missing-field')).toBeUndefined();
      expect(await store.loadOnce('session-good')).toBeDefined();
      await store.close();
    });
  });

  it('反证：连字符单元名被后端拒绝（malformed-medium）——故用 dsh_context_strata', async () => {
    await withStorage(async (ctx) => {
      const kv = ctx.storage.backend.get('json').kv;
      await expect(kv.open({
        name: 'dsh-context-strata',
        version: 1,
        tables: [ANCHOR_TABLE],
        hasGlobal: false,
        layout: 'per-record',
      })).rejects.toThrow(/malformed-medium|invalid unit name/);
      // 合法名可开
      const unit = await kv.open({
        name: ANCHOR_UNIT_NAME,
        version: 1,
        tables: [ANCHOR_TABLE],
        hasGlobal: false,
        layout: 'per-record',
      });
      await unit.close();
    });
  });
});

describe('AnchorStore 降级面', () => {
  it('storage 服务缺失：load 返回 undefined，save/flush/close 不抛且只告警一次', async () => {
    const cordis = await loadHostModule('cordis/lib/index.js');
    const ctx = new cordis.Context();
    const warnings: string[] = [];
    const store = new AnchorStore(ctx, CONFIG, { debounceMs: 5, onWarn: (m) => warnings.push(m) });
    expect(await store.loadOnce('session-a')).toBeUndefined();
    store.save('session-a', runtimeWith());
    await store.flush();
    await store.close();
    expect(warnings.length).toBe(1);
    expect(warnings[0]).toContain('no-storage');
    await ctx.dispose?.();
  });
});

describe('快照纯函数（捕获/还原/守卫）', () => {
  it('独立紧急档已删除：旧快照携带 emergencySuppressArmed 仍可解析，新快照不写该字段', () => {
    const captured = captureSnapshot(runtimeWith(), 1);
    expect('emergencySuppressArmed' in captured).toBe(false);
    const parsed = parseSnapshot({ ...captured, emergencySuppressArmed: true } as never);
    expect(parsed).toBeDefined();
    const restored = runtimeFromSnapshot(parsed!, CONFIG, 1000);
    expect('emergencySuppressArmed' in restored).toBe(false);
  });

  it('捕获 → 还原保持字段与品牌（NaN 往返）', () => {
    const runtime = runtimeWith({ stepBaselineTokens: Number.NaN, anchorGrowthTokens: Number.NaN });
    const snap = captureSnapshot(runtime, 123);
    expect(snap.stepBaselineTokens).toBeNull();
    expect(snap.v).toBe(1);
    expect(snap.savedAt).toBe(123);
    const restored = runtimeFromSnapshot(snap, CONFIG, 500);
    expect(Number.isNaN(restored.stepBaselineTokens)).toBe(true);
    expect(Number.isNaN(restored.anchorGrowthTokens)).toBe(true);
    expect(restored.anchorPrevTotalTokens).toBe(30_000);
    expect(restored.anchorPrevLogRevision).toBe(9);
    expect(restored.deferSkipArmed).toBeUndefined();
    expect(restored.incrementsCursor).toEqual(ZERO_COUNTS);
    expect(restored.configSnapshot).not.toBe(CONFIG);
    expect(Object.isFrozen(restored.configSnapshot)).toBe(true);
  });

  it('schema：v 不符、数值 NaN、多余字段、缺必填字段一律丢弃', () => {
    const good = captureSnapshot(runtimeWith(), 1);
    expect(parseSnapshot(good)).toBeDefined();
    expect(parseSnapshot({ ...good, v: 2 })).toBeUndefined();
    expect(parseSnapshot({ ...good, lastNudgeStep: Number.NaN })).toBeUndefined();
    expect(parseSnapshot({ ...good, extra: 1 })).toBeUndefined();
    expect(parseSnapshot({ v: 1, savedAt: 1 })).toBeUndefined();
    expect(parseSnapshot(undefined)).toBeUndefined();
  });

  it('守卫：prev 三字段不同时存在 → 拒绝', () => {
    const snap = captureSnapshot(runtimeWith({ anchorPrevTotalTokens: undefined }), 1);
    expect(acceptSnapshot(snap, null, ZERO_COUNTS)).toBe(false);
  });

  it('守卫：cursor 超过当次投影计数（日志被截断）→ 拒绝', () => {
    const snap = captureSnapshot(runtimeWith(), 1);
    expect(acceptSnapshot(snap, null, { ...ZERO_COUNTS, modelStepsCompleted: 2 })).toBe(false);
    expect(acceptSnapshot(snap, null, { ...ZERO_COUNTS, compressCompleted: -1 })).toBe(false);
  });

  it('守卫：冷却不可推进（lastNudgeStep 超过当前步数）→ 拒绝', () => {
    const snap = captureSnapshot(runtimeWith({ lastNudgeStep: 99 }), 1);
    expect(acceptSnapshot(snap, null, ZERO_COUNTS)).toBe(false);
  });

  it('守卫：revision 倒退 → 拒绝；样本缺失时跳过 revision 条', () => {
    const snap = captureSnapshot(runtimeWith(), 1);
    expect(acceptSnapshot(snap, { total: mintCalibrateTokens(1), kind: 'usage', logRevision: 3 }, ZERO_COUNTS)).toBe(false);
    expect(acceptSnapshot(snap, undefined, ZERO_COUNTS)).toBe(true);
  });
});

describe('AnchorStore 只缓存成功', () => {
  /** 伪造 storage hub：open 行为可注入计数，loadAll 返回一条真快照记录。 */
  function fakeCtx(open: () => Promise<unknown>) {
    return {
      get: (name: string) =>
        name === 'storage'
          ? { backend: { get: () => ({ kv: { open } }) } }
          : undefined,
    };
  }

  function fakeUnit(loadAll: () => Promise<unknown>) {
    return {
      loadAll,
      putRecord: async () => undefined,
      close: async () => undefined,
    };
  }

  const goodLoadAll = async () => ({
    tables: { [ANCHOR_TABLE]: { 'session-a': captureSnapshot(runtimeWith(), 1) } },
  });

  it('open 首次抛错 → loadOnce 降级 undefined；再次 loadOnce 重试 open 并成功（失败不进缓存）', async () => {
    let opens = 0;
    const ctx = fakeCtx(async () => {
      opens += 1;
      if (opens === 1) throw new Error('transient open failure');
      return fakeUnit(goodLoadAll);
    });
    const warnings: string[] = [];
    const store = new AnchorStore(ctx, CONFIG, { onWarn: (m) => warnings.push(m) });
    expect(await store.loadOnce('session-a')).toBeUndefined();
    const snap = await store.loadOnce('session-a');
    expect(snap).toBeDefined();
    expect(snap?.lastNudgeStep).toBe(2);
    expect(opens).toBe(2);
    expect(warnings.length).toBe(1);
    await store.close();
  });

  it('loadAll 首次抛错 → 不缓存负结果，再次 loadOnce 重试成功', async () => {
    let loads = 0;
    const ctx = fakeCtx(async () => fakeUnit(async () => {
      loads += 1;
      if (loads === 1) throw new Error('transient read failure');
      return goodLoadAll();
    }));
    const store = new AnchorStore(ctx, CONFIG, { onWarn: () => undefined });
    expect(await store.loadOnce('session-a')).toBeUndefined();
    expect((await store.loadOnce('session-a'))?.lastNudgeStep).toBe(2);
    expect(loads).toBe(2);
    await store.close();
  });

  it('成功打开后保持缓存：多次 loadOnce 只 open 一次', async () => {
    let opens = 0;
    const ctx = fakeCtx(async () => {
      opens += 1;
      return fakeUnit(goodLoadAll);
    });
    const store = new AnchorStore(ctx, CONFIG, { onWarn: () => undefined });
    await store.loadOnce('session-a');
    await store.loadOnce('session-a');
    await store.loadOnce('session-b');
    expect(opens).toBe(1);
    await store.close();
  });
});
