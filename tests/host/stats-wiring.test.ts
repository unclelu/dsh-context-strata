/**
 * installStrata 装配级接线与失败降级（精简 fake ctx + 真实装配/真实 SQLite）：
 *
 * 1. 读 Worker data_version → StoreClient.watchChanges → statsEvents.invalidate；
 * 2. 三个写工具的 onPersisted 与宿主 session/event 都接到
 *    IndexCoordinator.notifyPersisted(正确的 priority 标志)，回调抛错只告警、
 *    不改变已提交工具回执；
 * 3. 降级：旧锚定导入 blocked 不建 AnchorGateway 但统计可用；库文件损坏时
 *    统计读服务明确报 unavailable、协调器不启动、易失工具仍注册；投影注册
 *    失败时关闭已开库并释放生命周期槽位；持久化端口缺失/不完整不启动协调器。
 *
 * 只覆盖装配接线；coordinator 内部调度与工具编排分别由
 * tests/store/coordinator-loop.test.ts、tests/tools/on-persisted.test.ts 锁定。
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SessionHeader } from '@deepseek-ai/dsh-session';
import type { BlockKind, HistoryBlockId, Snapshot, SurfaceBlockId } from '../../src/core/types.js';
import { mintStepTokens } from '../../src/core/types.js';

const mockState = vi.hoisted(() => ({
  captured: undefined as unknown,
  openError: undefined as unknown,
}));

vi.mock('../../src/store/store-client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/store/store-client.js')>();
  return {
    ...actual,
    openStore: async (options: Parameters<typeof actual.openStore>[0]) => {
      if (mockState.openError !== undefined) throw mockState.openError;
      const store = await actual.openStore(options);
      mockState.captured = store;
      return store;
    },
  };
});

import {
  HostAdapter,
  type AppendResult as AppendResultType,
  type SnapshotResult as SnapshotResultType,
} from '../../src/host/adapter.js';
import { installStrata, type StrataInstallation } from '../../src/index.js';
import { StatsInvalidationHub } from '../../src/host/stats-events.js';
import { StoreClient, StoreFailureError } from '../../src/store/store-client.js';
import { STATS_ROUTE_PATH } from '../../src/host/stats-route.js';
import { SETTINGS_ROUTE_PATH } from '../../src/host/settings-route.js';
import { MAINTENANCE_ROUTE_PATH } from '../../src/host/maintenance-route.js';

// ---------------------------------------------------------------------------
// 精简 fake ctx：只实现 installStrata 探测的服务面。
// ---------------------------------------------------------------------------

interface FakeRouteLike {
  readonly path: string;
  readonly methods: readonly string[];
  readonly requestBody: string;
  fetch(request: Request): Promise<Response>;
}

interface FakeCtxOptions {
  persistence?: unknown;
  projectionsFail?: boolean;
}

function makeFakeCtx(options: FakeCtxOptions = {}) {
  const handlers = new Map<string, Set<(...args: any[]) => void>>();
  const routes = new Map<string, FakeRouteLike>();
  const tools = new Map<string, any>();
  const sections: unknown[] = [];
  const ctx: any = {
    sessionProjections: {
      register: vi.fn(async (definition: any) => {
        if (options.projectionsFail === true) throw new Error('projection exploded');
        return { key: definition.key, dispose: vi.fn(async () => undefined) };
      }),
    },
    connection: {
      fetch: {
        register(route: FakeRouteLike) {
          routes.set(route.path, route);
          return () => {
            routes.delete(route.path);
          };
        },
      },
    },
    on(event: string, cb: (...args: any[]) => void) {
      let set = handlers.get(event);
      if (set === undefined) {
        set = new Set();
        handlers.set(event, set);
      }
      set.add(cb);
      return () => {
        set!.delete(cb);
      };
    },
    systemPrompt: {
      section(content: unknown) {
        sections.push(content);
        return () => undefined;
      },
    },
    tools: {
      register(tool: any) {
        tools.set(tool.name, tool);
        return () => {
          tools.delete(tool.name);
        };
      },
    },
  };
  if (options.persistence !== undefined) ctx.sessionPersistence = options.persistence;
  return {
    ctx,
    handlers,
    routes,
    tools,
    sections,
    emit(event: string, payload: unknown): void {
      for (const cb of [...(handlers.get(event) ?? [])]) cb(payload);
    },
  };
}

// ---------------------------------------------------------------------------
// 生命周期清理与通用等待。
// ---------------------------------------------------------------------------

const dirs: string[] = [];
const active: StrataInstallation[] = [];

function tempStorePath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'strata-wiring-'));
  dirs.push(dir);
  return join(dir, 'strata.sqlite3');
}

afterEach(async () => {
  for (const inst of active.splice(0).reverse()) {
    await inst.dispose().catch(() => undefined);
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  mockState.captured = undefined;
  mockState.openError = undefined;
  vi.restoreAllMocks();
});

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function anchorSnapshot(savedAt: number): string {
  return JSON.stringify({
    v: 1,
    savedAt,
    stepBaselineTokens: 100,
    lastNudgeStep: 3,
    deferStreak: 0,
    anchorGrowthTokens: 10,
  });
}

async function statsPage(routes: Map<string, FakeRouteLike>): Promise<any> {
  const route = routes.get(STATS_ROUTE_PATH);
  expect(route).toBeDefined();
  const response = await route!.fetch(
    new Request(`http://127.0.0.1${STATS_ROUTE_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ contractVersion: 1, kind: 'page' }),
    }),
  );
  expect(response.status).toBe(200);
  return await response.json();
}

// ---------------------------------------------------------------------------
// 工具用 fake adapter 快照面（真实工具通过安装时抓到的 adapter 对象调用）。
// ---------------------------------------------------------------------------

const bid = (n: number): SurfaceBlockId => `b${n}` as SurfaceBlockId;
const hid = (n: number): HistoryBlockId => `h${n}` as HistoryBlockId;

interface BlockSpec {
  kind: BlockKind;
  seqs: number[];
  tokens?: number;
  retired?: boolean;
  sourceSeqs?: number[];
  originHistoryIds?: HistoryBlockId[];
}

function makeSnap(specs: BlockSpec[]): Snapshot {
  const surfaceBlocks = specs.map((s, i) => ({
    id: bid(i),
    kind: s.kind,
    seqs: [...s.seqs],
    tokens: s.tokens ?? 100,
    tier: 0,
    ...(s.retired !== undefined ? { retired: s.retired } : {}),
    ...(s.sourceSeqs !== undefined ? { sourceSeqs: [...s.sourceSeqs] } : {}),
    ...(s.originHistoryIds !== undefined ? { originHistoryIds: [...s.originHistoryIds] } : {}),
  }));
  const historyBlocks = specs.map((s, i) => ({
    id: hid(10 + i),
    kind: s.kind,
    seqs: [...s.seqs],
    tokens: s.tokens ?? 100,
    tier: 0,
    shadowed: false,
  }));
  return {
    generation: 0,
    surfaceBlocks,
    historyBlocks,
    bridge: new Map([
      [bid(0), [hid(8)]],
      [bid(1), [hid(2)]],
      [bid(2), [hid(3)]],
      [bid(3), [hid(7)]],
    ]),
    meter: { stepTokens: mintStepTokens(specs.reduce((sum, s) => sum + (s.tokens ?? 100), 0)) },
    lock: {},
    openTurn: 4,
    counts: { modelStepsCompleted: 0, compressCompleted: 0, nativeCompressCompleted: 0, toolCalls: {} },
    compressTransactions: [],
    route: { provider: 'route-prov', model: 'route-model' },
  };
}

function cleanSnap(): Snapshot {
  return makeSnap([
    { kind: 'user', seqs: [1] },
    { kind: 'assistant', seqs: [2, 3] },
    { kind: 'user', seqs: [4] },
    { kind: 'assistant', seqs: [5] },
    { kind: 'user', seqs: [6] },
  ]);
}

function compressPostSnap(): Snapshot {
  return makeSnap([
    { kind: 'checkpoint', seqs: [207], tokens: 50 },
    { kind: 'checkpoint', seqs: [203], tokens: 50 },
    { kind: 'user', seqs: [6], tokens: 100 },
  ]);
}

function toolSnap(): Snapshot {
  return makeSnap([
    { kind: 'checkpoint', seqs: [10], tokens: 20, retired: true, sourceSeqs: [8], originHistoryIds: [hid(0), hid(1)] },
    { kind: 'checkpoint', seqs: [11], tokens: 100, sourceSeqs: [7], originHistoryIds: [hid(2)] },
    { kind: 'checkpoint', seqs: [12], tokens: 100, sourceSeqs: [9], originHistoryIds: [hid(3)] },
    { kind: 'user', seqs: [13], tokens: 50 },
  ]);
}

function postSnapSingle(): Snapshot {
  return makeSnap([
    { kind: 'checkpoint', seqs: [203], tokens: 20 },
    { kind: 'user', seqs: [13], tokens: 50 },
  ]);
}

function rewriteTexts(): Map<number, string> {
  return new Map([
    [1, 'u1'], [2, 'u2'], [7, 'a7'], [8, 'orig summary'],
    [9, 'a9'], [10, 'ptr'], [11, 'c'.repeat(500)], [12, 'd'.repeat(500)], [13, 'u13'],
  ]);
}

class FakeAdapter {
  snapshots: Array<Snapshot | (SnapshotResultType & { ok: false })> = [];
  snapshotIndex = 0;
  selectorPresent = false;
  appendCalls: Array<readonly unknown[]> = [];
  appendResult: AppendResultType | undefined;
  originTexts: ReadonlyMap<number, string> | undefined;

  getSnapshot(): SnapshotResultType {
    const i = Math.min(this.snapshotIndex, this.snapshots.length - 1);
    this.snapshotIndex += 1;
    return this.snapshots[i] as SnapshotResultType;
  }

  appendBatch(_s: unknown, inputs: readonly unknown[]): AppendResultType {
    this.appendCalls.push(inputs);
    if (this.appendResult !== undefined) return this.appendResult;
    return { ok: true, seqs: inputs.map((_, i) => 201 + i) };
  }

  isSelectorPrunerPresent(): boolean {
    return this.selectorPresent;
  }

  async getOriginTexts(): Promise<ReadonlyMap<number, string> | undefined> {
    return this.originTexts;
  }
}

/** 把安装得到的真实 HostAdapter 实例的方法面替换成 fake 快照实现。 */
function bindAdapter(inst: StrataInstallation, fake: FakeAdapter): void {
  const adapter = inst.adapter as any;
  adapter.getSnapshot = fake.getSnapshot.bind(fake);
  adapter.appendBatch = fake.appendBatch.bind(fake);
  adapter.isSelectorPrunerPresent = fake.isSelectorPrunerPresent.bind(fake);
  adapter.getOriginTexts = fake.getOriginTexts.bind(fake);
}

function toolExec(sessionId: string) {
  const session = { id: sessionId, header: {} as SessionHeader };
  return { agent: { session, options: { provider: 'agent-prov', model: 'agent-model' } }, session };
}

const COMPRESS_ARGS = {
  ranges: [
    { fromBlock: 'b0', toBlock: 'b1', summary: 's'.repeat(200) },
    { fromBlock: 'b2', toBlock: 'b3', summary: 't'.repeat(200) },
  ],
};

// ---------------------------------------------------------------------------
// 1. data_version → watchChanges → statsEvents.invalidate 装配接线
// ---------------------------------------------------------------------------

describe('installStrata：统计失效接线', () => {
  it('StoreClient 写提交触发 data_version → watchChanges → statsEvents.invalidate（真实装配）', async () => {
    const { ctx } = makeFakeCtx();
    const inst = await installStrata(ctx, { storePath: tempStorePath() });
    active.push(inst);
    const client = mockState.captured as StoreClient;
    expect(client).toBeInstanceOf(StoreClient);
    expect(inst.statsEvents.closed).toBe(false);
    const before = inst.statsEvents.version;
    await client.write({ op: 'anchorWrite', sessionId: 'wire-watch', snapshotJson: anchorSnapshot(1000) });
    await waitFor(() => inst.statsEvents.version > before);
    expect(inst.statsEvents.version).toBeGreaterThan(before);
    await inst.dispose();
    active.pop();
    expect(inst.statsEvents.closed).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 2. onPersisted / session/event → coordinator.notifyPersisted 接线
// ---------------------------------------------------------------------------

describe('installStrata：持久化提示接线', () => {
  it('三工具成功落盘以 priority:true 通知协调器；session/event 以 priority:false 通知非空 id；通知抛错不改回执', async () => {
    const { ctx, tools, emit, routes } = makeFakeCtx({
      persistence: {
        list: async () => [],
        stat: async () => undefined,
        open: async () => {
          throw new Error('unused in hint wiring test');
        },
      },
    });
    const inst = await installStrata(ctx, {
      storePath: tempStorePath(),
      preserveRecentBlocks: 1,
      promptLocale: 'en',
    });
    active.push(inst);
    expect(inst.indexCoordinator).toBeDefined();
    expect(routes.has(STATS_ROUTE_PATH)).toBe(true);
    const notifySpy = vi.spyOn(inst.indexCoordinator!, 'notifyPersisted');
    const compressTool = tools.get('context_compress');
    const retireTool = tools.get('context_retire');
    const rewriteTool = tools.get('context_rewrite');
    expect(compressTool).toBeDefined();
    expect(retireTool).toBeDefined();
    expect(rewriteTool).toBeDefined();

    // context_compress 成功 → priority:true
    const compressAdapter = new FakeAdapter();
    compressAdapter.snapshots = [cleanSnap(), compressPostSnap()];
    bindAdapter(inst, compressAdapter);
    const compressValue = await compressTool.execute(COMPRESS_ARGS, toolExec('sess-wire'));
    expect(compressValue.ok).toBe(true);
    expect(notifySpy).toHaveBeenCalledTimes(1);
    expect(notifySpy).toHaveBeenLastCalledWith('sess-wire', { priority: true });

    // context_retire 成功 → priority:true
    const retireAdapter = new FakeAdapter();
    retireAdapter.snapshots = [toolSnap(), postSnapSingle()];
    bindAdapter(inst, retireAdapter);
    const retireValue = await retireTool.execute({ items: [{ block: 'b1' }] }, toolExec('sess-wire'));
    expect(retireValue.ok).toBe(true);
    expect(notifySpy).toHaveBeenCalledTimes(2);
    expect(notifySpy).toHaveBeenLastCalledWith('sess-wire', { priority: true });

    // context_rewrite 成功 → priority:true
    const rewriteAdapter = new FakeAdapter();
    rewriteAdapter.originTexts = rewriteTexts();
    rewriteAdapter.snapshots = [toolSnap(), toolSnap(), postSnapSingle()];
    bindAdapter(inst, rewriteAdapter);
    const rewriteValue = await rewriteTool.execute(
      { items: [{ block: 'b1', summary: 'x'.repeat(100) }] },
      toolExec('sess-wire'),
    );
    expect(rewriteValue.ok).toBe(true);
    expect(notifySpy).toHaveBeenCalledTimes(3);
    expect(notifySpy).toHaveBeenLastCalledWith('sess-wire', { priority: true });

    // 落盘失败（选择器 pruner 在场）→ 不通知
    const failingAdapter = new FakeAdapter();
    failingAdapter.selectorPresent = true;
    bindAdapter(inst, failingAdapter);
    const failedValue = await compressTool.execute(COMPRESS_ARGS, toolExec('sess-wire'));
    expect(failedValue.ok).toBe(false);
    expect(notifySpy).toHaveBeenCalledTimes(3);

    // 宿主 session/event：非空 id（字符串化）→ priority:false；空/缺失 id 不通知
    emit('session/event', { id: 'host-session-1' });
    expect(notifySpy).toHaveBeenCalledTimes(4);
    expect(notifySpy).toHaveBeenLastCalledWith('host-session-1', { priority: false });
    emit('session/event', { id: 42 });
    expect(notifySpy).toHaveBeenCalledTimes(5);
    expect(notifySpy).toHaveBeenLastCalledWith('42', { priority: false });
    emit('session/event', null);
    emit('session/event', undefined);
    emit('session/event', {});
    emit('session/event', { id: null });
    emit('session/event', { id: undefined });
    expect(notifySpy).toHaveBeenCalledTimes(5);

    // 通知抛错：只告警 index.hint，不回滚/改写已提交工具回执
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    notifySpy.mockImplementationOnce(() => {
      throw new Error('hint exploded');
    });
    const throwingAdapter = new FakeAdapter();
    throwingAdapter.snapshots = [cleanSnap(), compressPostSnap()];
    bindAdapter(inst, throwingAdapter);
    const valueWhileThrowing = await compressTool.execute(COMPRESS_ARGS, toolExec('sess-wire'));
    expect(valueWhileThrowing.ok).toBe(true);
    expect(valueWhileThrowing.visible).toBe(true);
    expect(valueWhileThrowing.results).toHaveLength(2);
    for (const result of valueWhileThrowing.results) {
      expect(result.newBlockId).toBeTruthy();
    }
    expect(notifySpy).toHaveBeenCalledTimes(6);
    expect(throwingAdapter.appendCalls).toHaveLength(1);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('index.hint'));

    // 装配层同样不让提示异常逃逸：宿主 session/event 下抛错也被吞掉并告警。
    notifySpy.mockImplementationOnce(() => {
      throw new Error('host hint exploded');
    });
    expect(() => emit('session/event', { id: 'host-session-2' })).not.toThrow();
    expect(notifySpy).toHaveBeenCalledTimes(7);

    // dispose 后事件退订：再发 session/event 不再触达协调器。
    await inst.dispose();
    active.pop();
    emit('session/event', { id: 'after-dispose' });
    expect(notifySpy).toHaveBeenCalledTimes(7);
  });
});

// ---------------------------------------------------------------------------
// 3. 安装失败/降级
// ---------------------------------------------------------------------------

describe('installStrata：失败降级', () => {
  it('旧锚定导入 blocked → 不建 AnchorGateway，但存储/统计读服务/工具仍可用', async () => {
    const dshHome = process.env.DSH_HOME;
    expect(dshHome).toBeTruthy();
    const legacyDir = join(dshHome!, 'storages', 'dsh_context_strata', 'anchor');
    mkdirSync(legacyDir, { recursive: true });
    const badFile = join(legacyDir, 'bad.json');
    writeFileSync(badFile, JSON.stringify({ version: 1, record: { v: 1 } }), 'utf8');
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const { ctx, routes, tools } = makeFakeCtx();
      const inst = await installStrata(ctx, { storePath: tempStorePath() });
      active.push(inst);
      expect(inst.anchorStore).toBeUndefined();
      expect(inst.indexCoordinator).toBeUndefined();
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('anchor.import'));
      expect(inst.statsEvents.closed).toBe(false);
      expect(tools.has('context_compress')).toBe(true);
      const page = await statsPage(routes);
      expect(page).toMatchObject({
        status: 'ok',
        kind: 'page',
        availability: 'initializing',
        unavailable: null,
        sessions: [],
      });
    } finally {
      rmSync(join(dshHome!, 'storages'), { recursive: true, force: true });
    }
  });

  it('库文件损坏 → 隔离主库及 wal/shm、重建空库重开，装配获得 StoreClient/AnchorGateway/IndexCoordinator 且第二次打开正常', async () => {
    const storePath = tempStorePath();
    const persistence = {
      list: async () => [],
      stat: async () => undefined,
      open: async () => {
        throw new Error('unused');
      },
    };
    // 先写入一条正常锚定记录，证明重建后的库确实从头开始而不是恢复旧库。
    const first = await installStrata(makeFakeCtx().ctx, { storePath });
    active.push(first);
    const firstClient = mockState.captured as StoreClient;
    expect(firstClient).toBeInstanceOf(StoreClient);
    await firstClient.write({ op: 'anchorWrite', sessionId: 'session-corrupt', snapshotJson: anchorSnapshot(1000) });
    expect(await firstClient.read({ op: 'anchorRead', sessionId: 'session-corrupt' })).toContain('1000');
    await first.dispose();
    active.pop();

    const corruptBytes = Buffer.from('this is not a sqlite database', 'utf8');
    const walBytes = Buffer.from('original-wal-bytes-preserved', 'utf8');
    const shmBytes = Buffer.from('original-shm-bytes-preserved', 'utf8');
    writeFileSync(storePath, corruptBytes);
    writeFileSync(`${storePath}-wal`, walBytes);
    writeFileSync(`${storePath}-shm`, shmBytes);

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { ctx, routes, tools } = makeFakeCtx({ persistence });
    const inst = await installStrata(ctx, { storePath });
    active.push(inst);
    expect(inst.anchorStore).toBeDefined();
    expect(inst.indexCoordinator).toBeDefined();
    expect(inst.storeRecovery).toBeDefined();
    expect(tools.has('context_status')).toBe(true);
    expect(tools.has('context_compress')).toBe(true);
    expect(routes.has(STATS_ROUTE_PATH)).toBe(true);

    const diagnostics = inst.storeRecovery!.diagnostics;
    expect(diagnostics).toHaveLength(3);
    const suffix = /\.corrupt-\d+-[A-Za-z0-9_-]+$/.exec(diagnostics[0]!)?.[0];
    expect(suffix).toBeTruthy();
    expect(diagnostics).toEqual([
      `${storePath}${suffix}`,
      `${storePath}-wal${suffix}`,
      `${storePath}-shm${suffix}`,
    ]);
    for (const diagnostic of diagnostics) expect(existsSync(diagnostic)).toBe(true);
    expect(readFileSync(diagnostics[0]!).equals(corruptBytes)).toBe(true);
    expect(readFileSync(diagnostics[1]!).equals(walBytes)).toBe(true);
    expect(readFileSync(diagnostics[2]!).equals(shmBytes)).toBe(true);
    expect(inst.storeRecovery!.originalError).toMatchObject({ code: 'corrupt', retryable: false });
    expect(String(inst.storeRecovery!.originalError.message)).toContain('corrupt:');
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('store.corrupt'));
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining(diagnostics[0]!));

    // 新库可读：统计路由走真实 StoreClient，旧锚定记录不存在（从头开始）。
    const page = await statsPage(routes);
    expect(page).toMatchObject({
      status: 'ok',
      kind: 'page',
      availability: 'initializing',
      unavailable: null,
    });
    const agent = {
      ctx: {
        effect(fn: () => unknown) {
          fn();
          return () => undefined;
        },
      },
    };
    const handle = inst.anchorStore!.acquire(agent, 'session-corrupt');
    expect(handle).toBeDefined();
    expect(await handle!.load()).toBeUndefined();

    // dispose 释放槽位；第二次打开正常，不再产生诊断文件。
    await inst.dispose();
    active.pop();
    const { ctx: ctx2, routes: routes2 } = makeFakeCtx({ persistence });
    const reopened = await installStrata(ctx2, { storePath });
    active.push(reopened);
    expect(reopened.anchorStore).toBeDefined();
    expect(reopened.indexCoordinator).toBeDefined();
    expect(reopened.storeRecovery).toBeUndefined();
    expect(readdirSync(dirname(storePath)).filter((name) => name.includes('.corrupt-'))).toHaveLength(3);
    const healthy = await statsPage(routes2);
    expect(healthy).toMatchObject({
      status: 'ok',
      kind: 'page',
      availability: 'initializing',
      unavailable: null,
    });
  });

  it('schema-newer 与临时错误不隔离、不改文件、不重建库；仍降级为 unavailable 并保留原始错误', async () => {
    const schemaPath = tempStorePath();
    const raw = new DatabaseSync(schemaPath);
    raw.exec('PRAGMA user_version = 99');
    raw.close();
    const schemaBefore = readFileSync(schemaPath);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { ctx, routes } = makeFakeCtx();
    const schemaInst = await installStrata(ctx, { storePath: schemaPath });
    active.push(schemaInst);
    expect(schemaInst.anchorStore).toBeUndefined();
    expect(schemaInst.indexCoordinator).toBeUndefined();
    expect(schemaInst.storeRecovery).toBeUndefined();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('schema-newer'));
    expect(readFileSync(schemaPath).equals(schemaBefore)).toBe(true);
    expect(readdirSync(dirname(schemaPath)).filter((name) => name.includes('.corrupt-'))).toEqual([]);
    const schemaPage = await statsPage(routes);
    expect(schemaPage).toMatchObject({
      status: 'ok',
      kind: 'page',
      availability: 'unavailable',
      dataVersion: null,
      rollup: null,
      sessions: [],
      nextSessionsCursor: null,
    });
    expect(schemaPage.unavailable).toMatchObject({ code: 'unavailable', retryable: true });
    expect(String(schemaPage.unavailable.message)).toContain('统计库当前不可用');

    // transient（busy）打开失败：同样不隔离、不触碰文件。
    const transientPath = tempStorePath();
    const mainBytes = Buffer.from('keep-busy-main', 'utf8');
    const walBytes = Buffer.from('keep-busy-wal', 'utf8');
    const shmBytes = Buffer.from('keep-busy-shm', 'utf8');
    writeFileSync(transientPath, mainBytes);
    writeFileSync(`${transientPath}-wal`, walBytes);
    writeFileSync(`${transientPath}-shm`, shmBytes);
    mockState.openError = new StoreFailureError({ code: 'busy', retryable: true, detail: 'database is locked' });
    const { ctx: busyCtx, routes: busyRoutes } = makeFakeCtx();
    const busyInst = await installStrata(busyCtx, { storePath: transientPath });
    active.push(busyInst);
    expect(busyInst.anchorStore).toBeUndefined();
    expect(busyInst.storeRecovery).toBeUndefined();
    expect(readFileSync(transientPath).equals(mainBytes)).toBe(true);
    expect(readFileSync(`${transientPath}-wal`).equals(walBytes)).toBe(true);
    expect(readFileSync(`${transientPath}-shm`).equals(shmBytes)).toBe(true);
    expect(readdirSync(dirname(transientPath)).filter((name) => name.includes('.corrupt-'))).toEqual([]);
    const busyPage = await statsPage(busyRoutes);
    expect(busyPage).toMatchObject({
      status: 'ok',
      kind: 'page',
      availability: 'unavailable',
      dataVersion: null,
      rollup: null,
      sessions: [],
      nextSessionsCursor: null,
    });
    expect(busyPage.unavailable).toMatchObject({ code: 'unavailable', retryable: true });
  });

  it('隔离失败 → 保持 unavailable、不建新库、不移动损坏 sidecar，并保留原始错误上下文', async () => {
    const storePath = tempStorePath();
    const walBytes = Buffer.from('keep-wal-on-failed-quarantine', 'utf8');
    const shmBytes = Buffer.from('keep-shm-on-failed-quarantine', 'utf8');
    writeFileSync(`${storePath}-wal`, walBytes);
    writeFileSync(`${storePath}-shm`, shmBytes);
    // openStore 报 corrupt，但主库缺失，隔离前置校验失败 → 不得新建空库。
    mockState.openError = new StoreFailureError({
      code: 'corrupt',
      retryable: false,
      detail: 'file is not a database (simulated)',
    });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { ctx, routes, tools } = makeFakeCtx();
    const inst = await installStrata(ctx, { storePath });
    active.push(inst);
    expect(inst.anchorStore).toBeUndefined();
    expect(inst.indexCoordinator).toBeUndefined();
    expect(inst.storeRecovery).toBeUndefined();
    expect(existsSync(storePath)).toBe(false);
    expect(readFileSync(`${storePath}-wal`).equals(walBytes)).toBe(true);
    expect(readFileSync(`${storePath}-shm`).equals(shmBytes)).toBe(true);
    expect(readdirSync(dirname(storePath)).filter((name) => name.includes('.corrupt-'))).toEqual([]);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('anchor.open'));
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('file is not a database (simulated)'));
    expect(tools.has('context_status')).toBe(true);
    const page = await statsPage(routes);
    expect(page).toMatchObject({
      status: 'ok',
      kind: 'page',
      availability: 'unavailable',
      dataVersion: null,
      rollup: null,
      sessions: [],
      nextSessionsCursor: null,
    });
    expect(page.unavailable).toMatchObject({ code: 'unavailable', retryable: true });
    expect(String(page.unavailable.message)).toContain('统计库当前不可用');
  });

  it('adapter.registerProjectionUnit 失败 → 关闭已开 StoreClient、关闭统计 hub、不注册路由/工具、释放槽位可重装', async () => {
    const storePath = tempStorePath();
    const registerSpy = vi
      .spyOn(HostAdapter.prototype, 'registerProjectionUnit')
      .mockRejectedValueOnce(new Error('projection exploded'));
    const closeSpy = vi.spyOn(StoreClient.prototype, 'close');
    const hubCloseSpy = vi.spyOn(StatsInvalidationHub.prototype, 'close');
    const { ctx, routes, tools, emit } = makeFakeCtx();
    await expect(installStrata(ctx, { storePath })).rejects.toThrow('projection exploded');
    expect(closeSpy).toHaveBeenCalled();
    expect(hubCloseSpy).toHaveBeenCalled();
    expect(routes.size).toBe(0);
    expect(tools.size).toBe(0);
    // 失败注入在 adapter 方法本身，投影定义尚未提交给宿主注册表。
    expect(ctx.sessionProjections.register).not.toHaveBeenCalled();
    // 事件未注册（失败早于接线）。
    expect(() => emit('session/event', { id: 'never' })).not.toThrow();

    // 恢复后同一路径再次安装成功：证明 lifecycle 槽位已释放、不会挂起。
    registerSpy.mockRestore();
    const recovered = await installStrata(ctx, { storePath });
    active.push(recovered);
    expect(recovered.anchorStore).toBeDefined();
    expect(recovered.statsEvents.closed).toBe(false);
    // 统计 POST、事件 SSE、压缩开关 POST 与手动维护 POST 四条路由都随重装恢复。
    expect(routes.size).toBe(4);
    expect(routes.has(STATS_ROUTE_PATH)).toBe(true);
    expect(routes.has(SETTINGS_ROUTE_PATH)).toBe(true);
    expect(routes.has(MAINTENANCE_ROUTE_PATH)).toBe(true);
    expect(tools.size).toBeGreaterThan(0);
  });

  it('持久化端口缺失或不完整（缺 stat/open）→ 不启动索引协调器，其余装配正常', async () => {
    // 缺失 sessionPersistence
    const first = makeFakeCtx();
    const inst1 = await installStrata(first.ctx, { storePath: tempStorePath() });
    active.push(inst1);
    expect(inst1.indexCoordinator).toBeUndefined();
    expect(inst1.anchorStore).toBeDefined();
    expect(first.tools.has('context_compress')).toBe(true);
    await inst1.dispose();
    active.pop();

    // 只有 list，缺 stat/open
    const second = makeFakeCtx({
      persistence: {
        list: async () => [],
      },
    });
    const inst2 = await installStrata(second.ctx, { storePath: tempStorePath() });
    active.push(inst2);
    expect(inst2.indexCoordinator).toBeUndefined();
    expect(inst2.anchorStore).toBeDefined();
    expect(second.tools.has('context_rewrite')).toBe(true);
    // 无协调器时写工具照常落盘（不会因提示通道缺失而阻断），且没有 session/event 接线报错。
    const adapter = new FakeAdapter();
    adapter.snapshots = [toolSnap(), postSnapSingle()];
    bindAdapter(inst2, adapter);
    const value = await second.tools
      .get('context_retire')
      .execute({ items: [{ block: 'b1' }] }, toolExec('sess-no-coordinator'));
    expect(value.ok).toBe(true);
    expect(() => second.emit('session/event', { id: 'sess-no-coordinator' })).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// 4. 读池失效后的装配行为：统计 unavailable，但压缩与取回仍可用（工具只依赖 adapter/易失店）
// ---------------------------------------------------------------------------

describe('installStrata：读池失效后的工具/统计行为', () => {
  it('终止全部读 Worker 后统计报 worker-exited，压缩落盘与 context_retrieve 取回仍成功', async () => {
    const { ctx, routes, tools } = makeFakeCtx();
    const inst = await installStrata(ctx, {
      storePath: tempStorePath(),
      preserveRecentBlocks: 1,
      promptLocale: 'en',
    });
    active.push(inst);
    const client = mockState.captured as StoreClient;
    expect(client).toBeInstanceOf(StoreClient);
    // 先确认健康时统计可用。
    const healthy = await statsPage(routes);
    expect(healthy.status).toBe('ok');
    expect(healthy.availability).not.toBe('unavailable');

    await client.terminateReaders();
    const dead = await statsPage(routes);
    expect(dead).toMatchObject({
      status: 'ok',
      kind: 'page',
      availability: 'unavailable',
      dataVersion: null,
      rollup: null,
      sessions: [],
      unavailable: { code: 'worker-exited', retryable: true },
    });

    // 读池死掉不影响压缩工具编排：快照来自 adapter，落盘 / 易失 runtime 不依赖读 Worker。
    const compressAdapter = new FakeAdapter();
    compressAdapter.snapshots = [cleanSnap(), compressPostSnap()];
    bindAdapter(inst, compressAdapter);
    const compressed = await tools
      .get('context_compress')
      .execute(COMPRESS_ARGS, toolExec('sess-dead-readers'));
    expect(compressed.ok).toBe(true);
    expect(compressed.visible).toBe(true);
    expect(compressed.results).toHaveLength(2);
    expect(compressAdapter.appendCalls).toHaveLength(1);

    // 取回：原文面来自 adapter.getOriginTexts + 易失 runtime 索引。
    const retrieveAdapter = new FakeAdapter();
    retrieveAdapter.snapshots = [makeSnap([{ kind: 'user', seqs: [1], tokens: 10 }])];
    retrieveAdapter.originTexts = new Map([[1, 'alpha text from dead-pool session']]);
    bindAdapter(inst, retrieveAdapter);
    const retrieved = await tools
      .get('context_retrieve')
      .execute({ ref: 'h10' }, toolExec('sess-dead-readers'));
    expect(retrieved.ok).toBe(true);
    expect(retrieved.visible).toBe(true);
    expect(retrieved.content).toBe('alpha text from dead-pool session');

    // store 仍处于"写者活、读者死"状态：dispose 可正常收尾。
    await inst.dispose();
    active.pop();
  });
});

describe('installStrata：会话标题与历史摘要的生产接线', () => {
  it('page 用宿主实时 title 投影显示会话名，POST summary 只读宿主持久化并返回当时正文', async () => {
    const { IndexRepository } = await import('../../src/store/index-repository.js');
    const events = [
      {
        type: 'user/message',
        data: {
          role: 'user',
          content: [{ type: 'text', text: '这条压缩检查点里的原文摘要' }],
          source: { kind: 'compact-checkpoint', compactionId: 'strata:wire-1' },
        },
      },
    ];
    const open = vi.fn(async (_id: string, _mode: string, options?: { signal?: AbortSignal }) => {
      void options;
      return {
        id: 'wire-session', header: { id: 'wire-session' },
        read: vi.fn(async () => ({ events })),
        close: vi.fn(async () => undefined),
      };
    });
    const harness = makeFakeCtx({
      persistence: {
        list: vi.fn(async () => []),
        stat: vi.fn(async () => undefined),
        open,
      },
    });
    harness.ctx.sessions = { list: () => [{ id: 'wire-session' }] };
    harness.ctx.sessionProjections.getProjections = vi.fn(() => ({
      values: { title: '查看市场分发情况' },
    }));
    const inst = await installStrata(harness.ctx, { storePath: tempStorePath() });
    active.push(inst);
    const repo = new IndexRepository(mockState.captured as StoreClient);
    const identity = 'identity-wire-session';
    await repo.registerSource({ sessionId: 'wire-session', logIdentity: identity, targetSeq: 100, now: 1_000 });
    const lease = await repo.claim({ sessionId: 'wire-session', owner: 'wiring-test', now: 1_000, leaseMs: 10_000 });
    expect(lease).toBeDefined();
    await repo.commitBatch({
      lease: { sessionId: lease!.sessionId, owner: lease!.owner, epoch: lease!.epoch },
      now: 1_001, baseline: lease!.baseline, mode: 'append', logIdentity: identity,
      targetSeq: 100, coveredSeq: 100, readOffset: 101, indexerVersion: 1,
      facts: [{
        compactionId: 'strata:wire-1', kind: 'compress', startSeq: 10, endSeq: 11,
        completedAt: 2_000, recordedAt: 2_000, grossTokens: 100, summaryTokens: 20,
        netTokens: 80, meterVersion: 1,
      }],
      open: [], outcome: { status: 'ready' },
    });
    const route = harness.routes.get(STATS_ROUTE_PATH)!;
    const post = (body: unknown) => route.fetch(new Request(`http://127.0.0.1${STATS_ROUTE_PATH}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    }));
    const pageResponse = await post({ contractVersion: 1, kind: 'page' });
    expect(pageResponse.status).toBe(200);
    const page = await pageResponse.json() as any;
    expect(page.sessions).toContainEqual(expect.objectContaining({
      sessionId: 'wire-session', name: '查看市场分发情况', netSum: 80,
    }));

    // 页面数据读取本不应读取历史正文。
    expect(open).not.toHaveBeenCalled();
    const summaryResponse = await post({
      contractVersion: 1, kind: 'summary', sessionId: 'wire-session', compactionId: 'strata:wire-1',
    });
    expect(summaryResponse.status).toBe(200);
    expect(await summaryResponse.json()).toEqual({
      contractVersion: 1, status: 'ok', kind: 'summary',
      summary: { state: 'available', text: '这条压缩检查点里的原文摘要', message: null, retryable: false },
    });
    expect(open).toHaveBeenCalledTimes(1);
    expect(open.mock.calls[0]![0]).toBe('wire-session');
    expect(open.mock.calls[0]![1]).toBe('read');
    expect(open.mock.calls[0]![2]?.signal).toBeInstanceOf(AbortSignal);
    await inst.dispose();
    active.pop();
  });
});
