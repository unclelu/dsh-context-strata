/**
 * Task 5 红测 — `context_retire` 编排（设计 §8.1–§8.4；P2 实施 Task 5）。
 *
 * 锁定：
 * - 整调用失败通道：NO_SESSION / SELECTOR_PRUNER_PRESENT（快照前拒）/
 *   INVALID_ITEMS 四格 / 快照失败透传 / LOCKED·ORPHAN_START / NO_ROUTE 与
 *   INVALID_COMPACTION_ID 的 TxBuildError 透传 / append 失败不冒充 applied /
 *   意外 → LIFECYCLE_INTERNAL_ERROR；整调用失败时三列恒空、顶层码代之（§8.3）；
 * - 三列部分成功（D5）：applied+noop+failed 同批呈现、ok 仅当 failures 为空、
 *   一次 appendBatch、results 按入参序且 compactionId/newBlockId 按倒序载荷
 *   位置正确回映射（seqs[i*4+2]）；
 * - 原文面前置解析（§8.2）：含 restore 项时 adapter getOriginTexts 调用序在
 *   最终快照之前；解析不可得时 restore 逐项 INDEX_REBUILDING 而同批 retire
 *   照常 applied；纯 retire 批次跳过解析（零调用）；
 * - restore 成功：原文逐字还原（索引行剥除）+ originHistoryIds 索引行再生；
 * - 落盘后新块号定位失败降级 null 不推翻成功；exclusive（不声明
 *   isConcurrencySafe）；缺省工厂时 id 带 strata:retire: 种类段（kind 透传）。
 *
 * stub adapter 以队列快照模拟「覆盖快照/最终快照/落盘后快照」多段取快照，
 * 镜像 tests/core/compress.test.ts 的 FakeAdapter 范式。
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_PLUGIN_CONFIG, type PluginConfig } from '../../src/config.js';
import type { AppendResult, SnapshotResult } from '../../src/host/adapter.js';
import { createSessionRuntime, decide } from '../../src/core/scheduler.js';
import {
  SELECTOR_PRUNER_PRESENT_CODE,
} from '../../src/host/adapter.js';
import type {
  BlockKind,
  HistoryBlockId,
  Snapshot,
  SnapshotRoute,
  SurfaceBlockId,
} from '../../src/core/types.js';
import { mintStepTokens } from '../../src/core/types.js';
import { SessionRuntimeStore } from '../../src/runtime.js';
import {
  CONTEXT_RETIRE_TOOL_NAME,
  INVALID_ITEMS_CODE,
  LIFECYCLE_INTERNAL_ERROR_CODE,
  createContextRetireTool,
  type ContextRetireValue,
} from '../../src/tools/retire.js';
import {
  CONTEXT_REWRITE_TOOL_NAME,
  createContextRewriteTool,
  type ContextRewriteValue,
} from '../../src/tools/rewrite.js';

const bid = (n: number): SurfaceBlockId => `b${n}` as SurfaceBlockId;
const hid = (n: number): HistoryBlockId => `h${n}` as HistoryBlockId;

const cfg = (patch: Partial<PluginConfig> = {}): PluginConfig => ({
  ...DEFAULT_PLUGIN_CONFIG,
  preserveRecentBlocks: 1,
  promptLocale: 'en',
  ...patch,
});

interface SnapSpec {
  kind: BlockKind;
  seqs: number[];
  tokens?: number;
  retired?: boolean;
  sourceSeqs?: number[];
  originHistoryIds?: HistoryBlockId[];
}

function makeSnap(
  specs: SnapSpec[],
  opts: { route?: SnapshotRoute | null } = {},
): Snapshot {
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
  const snap: Snapshot = {
    generation: 0,
    surfaceBlocks,
    historyBlocks: [...historyBlocks, ...extraHistory()],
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
  };
  if (opts.route !== null) {
    snap.route = opts.route ?? { provider: 'route-prov', model: 'route-model' };
  }
  return snap;
}

/** 原文历史块（restore 源文 seq 1/2/7/8/9 的宿主面） */
function extraHistory() {
  return [
    { id: hid(0), kind: 'user' as BlockKind, seqs: [1], tokens: 10, tier: 0, shadowed: true },
    { id: hid(1), kind: 'user' as BlockKind, seqs: [2], tokens: 10, tier: 0, shadowed: true },
    { id: hid(2), kind: 'assistant' as BlockKind, seqs: [7], tokens: 10, tier: 0, shadowed: true },
    { id: hid(3), kind: 'assistant' as BlockKind, seqs: [9], tokens: 10, tier: 0, shadowed: true },
    { id: hid(8), kind: 'user' as BlockKind, seqs: [8], tokens: 10, tier: 0, shadowed: true },
  ];
}

/** 标准面：b0 退休检查点[10](源 seq8,溯源 h0,h1) / b1 检查点[11](源 7,h2) / b2 检查点[12](源 9,h3,最新) / b3 user[13] */
function toolSnap(opts: { route?: SnapshotRoute | null } = {}): Snapshot {
  return makeSnap([
    { kind: 'checkpoint', seqs: [10], tokens: 20, retired: true, sourceSeqs: [8], originHistoryIds: [hid(0), hid(1)] },
    { kind: 'checkpoint', seqs: [11], tokens: 100, sourceSeqs: [7], originHistoryIds: [hid(2)] },
    { kind: 'checkpoint', seqs: [12], tokens: 100, sourceSeqs: [9], originHistoryIds: [hid(3)] },
    { kind: 'user', seqs: [13], tokens: 50 },
  ], opts);
}

/** 单 applied 落盘后：检查点(seq203) 落 b0 */
function postSnapSingle(): Snapshot {
  return makeSnap([
    { kind: 'checkpoint', seqs: [203], tokens: 20 },
    { kind: 'user', seqs: [13], tokens: 50 },
  ]);
}

/** 双 applied 落盘后：payload 倒序 pos0 检查点(seq203)→b1、pos1(seq207)→b0 */
function postSnapDouble(): Snapshot {
  return makeSnap([
    { kind: 'checkpoint', seqs: [207], tokens: 20 },
    { kind: 'checkpoint', seqs: [203], tokens: 20 },
    { kind: 'user', seqs: [13], tokens: 50 },
  ]);
}

/** 全覆盖原文面（history seqs 1,2,7,8,9,10,11,12,13 齐备） */
function fullTexts(): Map<number, string> {
  return new Map([
    [1, 'u1'], [2, 'u2'], [7, 'a7'], [8, 'orig summary\n\n[originals: h9 · context_retrieve]'],
    [9, 'a9'], [10, 'ptr'], [11, 's11'], [12, 's12'], [13, 'u13'],
  ]);
}

const session = { id: 'sess-1', header: {} } as any;
const exec = {
  agent: { session, options: { provider: 'agent-prov', model: 'agent-model' } },
  session,
};

class FakeAdapter {
  snapshots: Array<Snapshot | (SnapshotResult & { ok: false })> = [];
  snapshotIndex = 0;
  getSnapshotCalls = 0;
  selectorPresent = false;
  appendCalls: Array<readonly unknown[]> = [];
  appendResult: AppendResult | undefined;
  originTexts: ReadonlyMap<number, string> | undefined;
  getOriginTextsCalls = 0;
  callOrder: string[] = [];
  snapshotThrow: Error | undefined;

  getSnapshot(): SnapshotResult {
    this.callOrder.push('getSnapshot');
    this.getSnapshotCalls += 1;
    if (this.snapshotThrow !== undefined) throw this.snapshotThrow;
    const i = Math.min(this.snapshotIndex, this.snapshots.length - 1);
    this.snapshotIndex += 1;
    return this.snapshots[i] as SnapshotResult;
  }

  appendBatch(_s: unknown, inputs: readonly unknown[]): AppendResult {
    this.callOrder.push('appendBatch');
    this.appendCalls.push(inputs);
    if (this.appendResult !== undefined) return this.appendResult;
    return { ok: true, seqs: inputs.map((_, i) => 201 + i) };
  }

  isSelectorPrunerPresent(): boolean {
    return this.selectorPresent;
  }

  async getOriginTexts(): Promise<ReadonlyMap<number, string> | undefined> {
    this.callOrder.push('getOriginTexts');
    this.getOriginTextsCalls += 1;
    return this.originTexts;
  }
}

function makeTool(
  adapter: FakeAdapter,
  opts: { mintCompactionId?: () => string; useDefaultMint?: boolean } = {},
) {
  let n = 0;
  const deps: Record<string, unknown> = {
    adapter: adapter as any,
    store: new SessionRuntimeStore(),
    config: cfg(),
  };
  if (opts.useDefaultMint !== true) {
    // useDefaultMint 时不注入工厂 → 工具缺省绑定 adapter 唯一铸造出口
    deps.mintCompactionId = opts.mintCompactionId ?? (() => `strata:c${++n}`);
  }
  const tool = createContextRetireTool(deps as any);
  return { tool };
}

const run = (
  tool: ReturnType<typeof createContextRetireTool>,
  args: unknown,
  execCtx: unknown = exec,
): Promise<ContextRetireValue> =>
  tool.execute(args, execCtx) as Promise<ContextRetireValue>;

describe('工具声明（§8 并发口径 + 注册面）', () => {
  it('名为 context_retire，exclusive（isConcurrencySafe 不为 true），output 三列恒在声明', () => {
    const { tool } = makeTool(new FakeAdapter());
    expect(tool.name).toBe(CONTEXT_RETIRE_TOOL_NAME);
    expect(tool.name).toBe('context_retire');
    expect((tool as { isConcurrencySafe?: unknown }).isConcurrencySafe).not.toBe(true);
    expect(tool.output.schema.required).toEqual(
      expect.arrayContaining(['text', 'visible', 'ok', 'warnings', 'results', 'noops', 'failures']),
    );
    expect(typeof tool.output.render).toBe('function');
    expect(typeof tool.execute).toBe('function');
  });

  it('缺省工厂：落盘 id 带 strata:retire: 种类段（kind 按项透传至 adapter 铸造出口）', async () => {
    const adapter = new FakeAdapter();
    adapter.snapshots = [toolSnap(), postSnapSingle()];
    const { tool } = makeTool(adapter, { useDefaultMint: true });
    const value = await run(tool, { items: [{ block: 'b1' }] });
    expect(value.ok).toBe(true);
    expect(value.results[0].compactionId).toMatch(/^strata:retire:/);
  });
});

describe('整调用失败通道（三列恒空、顶层码代之）', () => {
  it('无 session → NO_SESSION（retryable=false）', async () => {
    const adapter = new FakeAdapter();
    const { tool } = makeTool(adapter);
    const value = await run(tool, { items: [{ block: 'b1' }] }, {});
    expect(value).toMatchObject({
      ok: false, code: 'NO_SESSION', retryable: false, results: [], noops: [], failures: [],
    });
    expect(adapter.getSnapshotCalls).toBe(0);
  });

  it('选择器 pruner 在场 → SELECTOR_PRUNER_PRESENT（快照前拒，零落盘）', async () => {
    const adapter = new FakeAdapter();
    adapter.selectorPresent = true;
    const { tool } = makeTool(adapter);
    const value = await run(tool, { items: [{ block: 'b1' }] });
    expect(value.code).toBe(SELECTOR_PRUNER_PRESENT_CODE);
    expect(value.retryable).toBe(false);
    expect(value.results).toEqual([]);
    expect(adapter.getSnapshotCalls).toBe(0);
    expect(adapter.appendCalls).toHaveLength(0);
  });

  it('结构层四格 → INVALID_ITEMS（retryable=true）：args 非对象/items 缺失/空数组/项非对象', async () => {
    const cases: unknown[] = [null, {}, { items: [] }, { items: ['b1'] }];
    for (const args of cases) {
      const adapter = new FakeAdapter();
      const { tool } = makeTool(adapter);
      const value = await run(tool, args);
      expect(value).toMatchObject({
        ok: false, code: INVALID_ITEMS_CODE, retryable: true, results: [], noops: [], failures: [],
      });
      expect(adapter.appendCalls).toHaveLength(0);
    }
  });

  it('快照结构化失败透传（PROJECTION_NOT_REGISTERED 同码同 retryable）', async () => {
    const adapter = new FakeAdapter();
    adapter.snapshots = [{ ok: false, code: 'PROJECTION_NOT_REGISTERED', detail: 'no projection', retryable: false }];
    const { tool } = makeTool(adapter);
    const value = await run(tool, { items: [{ block: 'b1' }] });
    expect(value).toMatchObject({
      ok: false, code: 'PROJECTION_NOT_REGISTERED', retryable: false, results: [], noops: [], failures: [],
    });
    expect(adapter.appendCalls).toHaveLength(0);
  });

  it('最终快照锁占用 → LOCKED（retryable=true，零落盘）', async () => {
    const adapter = new FakeAdapter();
    const snap = toolSnap();
    snap.lock = { active: { compactionId: 'strata:x', seq: 9 } };
    adapter.snapshots = [snap];
    const { tool } = makeTool(adapter);
    const value = await run(tool, { items: [{ block: 'b1' }] });
    expect(value).toMatchObject({ ok: false, code: 'LOCKED', retryable: true, results: [] });
    expect(adapter.appendCalls).toHaveLength(0);
  });

  it('孤儿 start 锁 → ORPHAN_START（retryable=false，零落盘）', async () => {
    const adapter = new FakeAdapter();
    const snap = toolSnap();
    snap.lock = { orphanStart: { compactionId: 'strata:y', seq: 9 } };
    adapter.snapshots = [snap];
    const { tool } = makeTool(adapter);
    const value = await run(tool, { items: [{ block: 'b1' }] });
    expect(value).toMatchObject({ ok: false, code: 'ORPHAN_START', retryable: false, results: [] });
    expect(adapter.appendCalls).toHaveLength(0);
  });

  it('无 route → TxBuildError NO_ROUTE 按码透传（retryable=false，零落盘、不吞成内部错误）', async () => {
    const adapter = new FakeAdapter();
    adapter.snapshots = [toolSnap({ route: null })];
    const { tool } = makeTool(adapter);
    const value = await run(tool, { items: [{ block: 'b1' }] });
    expect(value.code).toBe('NO_ROUTE');
    expect(value.retryable).toBe(false);
    expect(value.results).toEqual([]);
    expect(adapter.appendCalls).toHaveLength(0);
  });

  it('空 id 工厂 → INVALID_COMPACTION_ID 按码透传（零落盘）', async () => {
    const adapter = new FakeAdapter();
    adapter.snapshots = [toolSnap()];
    const { tool } = makeTool(adapter, { mintCompactionId: () => '' });
    const value = await run(tool, { items: [{ block: 'b1' }] });
    expect(value.code).toBe('INVALID_COMPACTION_ID');
    expect(value.retryable).toBe(false);
    expect(adapter.appendCalls).toHaveLength(0);
  });

  it('appendBatch 结构化失败 → 顶层透传（results 空，不冒充 applied）', async () => {
    const adapter = new FakeAdapter();
    adapter.snapshots = [toolSnap()];
    adapter.appendResult = { ok: false, code: 'APPEND_FAILED', detail: 'host rejected', retryable: true };
    const { tool } = makeTool(adapter);
    const value = await run(tool, { items: [{ block: 'b1' }] });
    expect(value).toMatchObject({
      ok: false, code: 'APPEND_FAILED', retryable: true, results: [], noops: [], failures: [],
    });
    expect(adapter.appendCalls).toHaveLength(1);
  });

  it('编排意外（快照抛错）→ LIFECYCLE_INTERNAL_ERROR（retryable=false，detail 带原始信息）', async () => {
    const adapter = new FakeAdapter();
    adapter.snapshotThrow = new Error('boom-snapshot');
    const { tool } = makeTool(adapter);
    const value = await run(tool, { items: [{ block: 'b1' }] });
    expect(value.code).toBe(LIFECYCLE_INTERNAL_ERROR_CODE);
    expect(value.retryable).toBe(false);
    expect(value.detail).toContain('boom-snapshot');
    expect(value.results).toEqual([]);
  });
});

describe('三列部分成功与落盘编排（§8.3）', () => {
  it('混合批：applied+两 noop+failed 三列同现、ok=false、一次落盘、文本行同信息量', async () => {
    const adapter = new FakeAdapter();
    adapter.snapshots = [toolSnap(), toolSnap(), postSnapSingle()];
    const { tool } = makeTool(adapter);
    const value = await run(tool, {
      items: [
        { block: 'b1' },
        { block: 'b0', action: 'retire' },
        { block: 'b3', action: 'retire' },
        { block: 'b2', action: 'restore' },
      ],
    });
    expect(value.ok).toBe(false);
    expect(value.code).toBeUndefined();
    expect(value.results).toHaveLength(1);
    expect(value.results[0]).toMatchObject({
      itemIndex: 0, action: 'retire', blockId: 'b1', outcome: 'applied',
      compactionId: 'strata:c1', newBlockId: 'b0', grossTokens: 100, historyRefs: ['h2'],
    });
    expect(value.results[0].identity).toContain('b1');
    expect(value.results[0].netTokens).toBe(value.results[0].grossTokens - value.results[0].summaryTokens);
    expect(value.noops.map((n) => [n.itemIndex, n.code])).toEqual([[1, 'ALREADY_RETIRED'], [3, 'NOT_RETIRED']]);
    expect(value.failures).toHaveLength(1);
    expect(value.failures[0]).toMatchObject({ itemIndex: 2, code: 'NOT_CHECKPOINT', retryable: false });
    expect(adapter.appendCalls).toHaveLength(1);
    expect(adapter.appendCalls[0]).toHaveLength(4);
    expect(value.text).toContain('item 0 -> b0 compaction strata:c1 gross 100');
    expect(value.text).toContain('item 1 noop ALREADY_RETIRED');
    expect(value.text).toContain('- item 2 NOT_CHECKPOINT');
    expect(value.text).toContain('item 3 noop NOT_RETIRED');
    expect(value.warnings).toEqual([]);
  });

  it('全 applied：最新检查点可 retire（D2）、倒序载荷回映射（铸号序与 seqs 位置同源）、纯 retire 零解析调用', async () => {
    const adapter = new FakeAdapter();
    adapter.snapshots = [toolSnap(), postSnapDouble()];
    const { tool } = makeTool(adapter);
    const value = await run(tool, { items: [{ block: 'b1' }, { block: 'b2' }] });
    expect(value.ok).toBe(true);
    expect(value.text).toContain('context_retire ok: 2 applied, 0 noop, 0 failed');
    // 载荷倒序：b2（pos0）先铸号 c1、检查点 seq203→b1；b1（pos1）铸号 c2、seq207→b0
    expect(value.results.map((r) => [r.itemIndex, r.compactionId, r.newBlockId])).toEqual([
      [0, 'strata:c2', 'b0'],
      [1, 'strata:c1', 'b1'],
    ]);
    expect(adapter.getOriginTextsCalls).toBe(0);
    expect(adapter.appendCalls).toHaveLength(1);
    expect(adapter.appendCalls[0]).toHaveLength(8);
  });

  it('applied 为空（全 noop）→ ok=true 且零落盘（appendBatch 零调用）', async () => {
    const adapter = new FakeAdapter();
    adapter.snapshots = [toolSnap()];
    const { tool } = makeTool(adapter);
    const value = await run(tool, { items: [{ block: 'b0', action: 'retire' }] });
    expect(value.ok).toBe(true);
    expect(value.results).toEqual([]);
    expect(value.noops).toHaveLength(1);
    expect(adapter.appendCalls).toHaveLength(0);
  });

  it('落盘后重取快照失败 → newBlockId 降级 null，不推翻成功', async () => {
    const adapter = new FakeAdapter();
    adapter.snapshots = [toolSnap(), { ok: false, code: 'PROJECTION_NOT_REGISTERED', detail: 'gone', retryable: false }];
    const { tool } = makeTool(adapter);
    const value = await run(tool, { items: [{ block: 'b1' }] });
    expect(value.ok).toBe(true);
    expect(value.results[0].newBlockId).toBeNull();
  });
});

describe('restore 原文面前置解析（§8.2 顺序契约）', () => {
  it('解析在最终快照之前调用；解析不可得 → restore 逐项 INDEX_REBUILDING、同批 retire 照常 applied', async () => {
    const adapter = new FakeAdapter();
    adapter.originTexts = undefined;
    adapter.snapshots = [toolSnap(), toolSnap(), postSnapSingle()];
    const { tool } = makeTool(adapter);
    const value = await run(tool, {
      items: [
        { block: 'b0', action: 'restore' },
        { block: 'b1' },
      ],
    });
    expect(value.ok).toBe(false);
    expect(value.failures).toHaveLength(1);
    expect(value.failures[0]).toMatchObject({ itemIndex: 0, code: 'INDEX_REBUILDING', retryable: true });
    expect(value.results).toHaveLength(1);
    expect(value.results[0]).toMatchObject({ itemIndex: 1, action: 'retire' });
    expect(adapter.appendCalls).toHaveLength(1);
    const firstOrigin = adapter.callOrder.indexOf('getOriginTexts');
    const lastSnapshot = adapter.callOrder.lastIndexOf('getSnapshot');
    expect(firstOrigin).toBeGreaterThanOrEqual(0);
    expect(firstOrigin).toBeLessThan(lastSnapshot);
    expect(adapter.getOriginTextsCalls).toBe(1);
  });

  it('restore 成功：源文逐字还原（旧索引行剥除）+ originHistoryIds 索引行再生', async () => {
    const adapter = new FakeAdapter();
    adapter.originTexts = fullTexts();
    adapter.snapshots = [toolSnap(), toolSnap(), postSnapSingle()];
    const { tool } = makeTool(adapter);
    const value = await run(tool, { items: [{ block: 'b0', action: 'restore' }] });
    expect(value.ok).toBe(true);
    expect(value.results).toHaveLength(1);
    expect(value.results[0]).toMatchObject({
      itemIndex: 0, action: 'restore', blockId: 'b0', historyRefs: ['h0', 'h1'],
    });
    const wire = JSON.stringify(adapter.appendCalls[0]);
    expect(wire).toContain('orig summary');
    expect(wire).toContain('[originals: h0..h1 · context_retrieve]');
    expect(wire).not.toContain('h9');
    const firstOrigin = adapter.callOrder.indexOf('getOriginTexts');
    const lastSnapshot = adapter.callOrder.lastIndexOf('getSnapshot');
    expect(firstOrigin).toBeLessThan(lastSnapshot);
  });
});

// ---------------------------------------------------------------------------
// Task 7：context_rewrite 编排（spec §8.2/§8.4；规划分支已随 Task 4 落盘，
// 本段只锁工具层：恒先解析后快照、三列部分成功、G6 警告通道进回执、整调用
// 失败三列空、exclusive 声明、缺省工厂 rewrite 种类段）。
// ---------------------------------------------------------------------------

/** rewrite 全覆盖原文面：seq11/12 现状各 500 字符（供「须短于现状」判定） */
function rewriteTexts(): Map<number, string> {
  const m = fullTexts();
  m.set(11, 'c'.repeat(500));
  m.set(12, 'd'.repeat(500));
  return m;
}

function makeRewriteTool(
  adapter: FakeAdapter,
  opts: { useDefaultMint?: boolean } = {},
) {
  let n = 0;
  const deps: Record<string, unknown> = {
    adapter: adapter as any,
    store: new SessionRuntimeStore(),
    config: cfg(),
  };
  if (opts.useDefaultMint !== true) {
    deps.mintCompactionId = () => `strata:c${++n}`;
  }
  return { tool: createContextRewriteTool(deps as any) };
}

const runRewrite = (
  tool: ReturnType<typeof createContextRewriteTool>,
  args: unknown,
  execCtx: unknown = exec,
): Promise<ContextRewriteValue> =>
  tool.execute(args, execCtx) as Promise<ContextRewriteValue>;

describe('Task 7 context_rewrite：工具声明', () => {
  it('名为 context_rewrite、exclusive、items 必填 block+summary、描述含 R9 的 search 定位句', () => {
    const { tool } = makeRewriteTool(new FakeAdapter());
    expect(tool.name).toBe(CONTEXT_REWRITE_TOOL_NAME);
    expect(tool.name).toBe('context_rewrite');
    expect((tool as { isConcurrencySafe?: unknown }).isConcurrencySafe).not.toBe(true);
    const params = tool.parameters as any;
    expect(params.properties.items.items.required).toEqual(['block', 'summary']);
    expect(tool.description).toContain('context_search');
    expect(tool.output.schema.required).toEqual(
      expect.arrayContaining(['text', 'visible', 'ok', 'warnings', 'results', 'noops', 'failures']),
    );
  });

  it('缺省工厂：落盘 id 带 strata:rewrite: 种类段', async () => {
    const adapter = new FakeAdapter();
    adapter.originTexts = rewriteTexts();
    adapter.snapshots = [toolSnap(), toolSnap(), postSnapSingle()];
    const { tool } = makeRewriteTool(adapter, { useDefaultMint: true });
    const value = await runRewrite(tool, { items: [{ block: 'b1', summary: 'x'.repeat(100) }] });
    expect(value.ok).toBe(true);
    expect(value.results[0].compactionId).toMatch(/^strata:rewrite:/);
  });
});

describe('Task 7 context_rewrite：恒先解析后快照（§8.2 顺序契约）', () => {
  it('恒先解析：纯 rewrite 批 getOriginTexts 在最终快照之前恰一次（覆盖快照→解析→最终快照）', async () => {
    const adapter = new FakeAdapter();
    adapter.originTexts = rewriteTexts();
    adapter.snapshots = [toolSnap(), toolSnap(), postSnapSingle()];
    const { tool } = makeRewriteTool(adapter);
    const value = await runRewrite(tool, { items: [{ block: 'b1', summary: 'x'.repeat(100) }] });
    expect(value.ok).toBe(true);
    expect(adapter.getOriginTextsCalls).toBe(1);
    expect(adapter.callOrder.indexOf('getOriginTexts')).toBeLessThan(adapter.callOrder.lastIndexOf('getSnapshot'));
    expect(adapter.appendCalls).toHaveLength(1);
  });

  it('单 seq 原文缺失只逐项 INDEX_REBUILDING，同批其余 rewrite 项照常 applied', async () => {
    const adapter = new FakeAdapter();
    const coverage = toolSnap();
    coverage.historyBlocks = coverage.historyBlocks.filter((h) => !h.seqs.includes(11));
    const texts = rewriteTexts();
    texts.delete(11);
    adapter.originTexts = texts;
    adapter.snapshots = [coverage, toolSnap(), postSnapSingle()];
    const { tool } = makeRewriteTool(adapter);
    const value = await runRewrite(tool, {
      items: [
        { block: 'b1', summary: 'x'.repeat(100) },
        { block: 'b2', summary: 'y'.repeat(100) },
      ],
    });
    expect(value.failures).toHaveLength(1);
    expect(value.failures[0]).toMatchObject({ itemIndex: 0, code: 'INDEX_REBUILDING', retryable: true });
    expect(value.results).toHaveLength(1);
    expect(value.results[0]).toMatchObject({ itemIndex: 1, action: 'rewrite' });
    expect(adapter.appendCalls).toHaveLength(1);
  });

  it('原文面整体不可得（undefined）：合格项 INDEX_REBUILDING、资格失败仍先行 NOT_CHECKPOINT、零落盘', async () => {
    const adapter = new FakeAdapter();
    adapter.originTexts = undefined;
    adapter.snapshots = [toolSnap(), toolSnap()];
    const { tool } = makeRewriteTool(adapter);
    const value = await runRewrite(tool, {
      items: [
        { block: 'b1', summary: 'x'.repeat(100) },
        { block: 'b3', summary: 'x'.repeat(100) },
      ],
    });
    expect(value.failures.map((f) => f.code)).toEqual(['INDEX_REBUILDING', 'NOT_CHECKPOINT']);
    expect(value.results).toEqual([]);
    expect(adapter.appendCalls).toHaveLength(0);
    expect(adapter.getOriginTextsCalls).toBe(1);
  });
});

describe('Task 7 context_rewrite：三列部分成功与警告通道', () => {
  it('混合批：applied+failed 同现、最新检查点 REWRITE_NOT_SHORTER 明示 compress 面不可达、一次落盘', async () => {
    const adapter = new FakeAdapter();
    adapter.originTexts = rewriteTexts();
    adapter.snapshots = [toolSnap(), toolSnap(), postSnapSingle()];
    const { tool } = makeRewriteTool(adapter);
    const value = await runRewrite(tool, {
      items: [
        { block: 'b1', summary: 'x'.repeat(100) },
        { block: 'b2', summary: 'e'.repeat(600) },
        { block: 'b3', summary: 'x'.repeat(100) },
      ],
    });
    expect(value.ok).toBe(false);
    expect(value.results).toHaveLength(1);
    expect(value.results[0]).toMatchObject({ itemIndex: 0, action: 'rewrite', blockId: 'b1', outcome: 'applied' });
    expect(value.failures.map((f) => [f.itemIndex, f.code])).toEqual([
      [1, 'REWRITE_NOT_SHORTER'],
      [2, 'NOT_CHECKPOINT'],
    ]);
    expect(value.failures[0].detail).toContain('该块为最新检查点');
    expect(value.failures[0].detail).toContain('compress 面不可达');
    expect(adapter.appendCalls).toHaveLength(1);
    expect(value.text).toContain('item 0 -> b0 compaction');
    expect(value.text).toContain('- item 1 REWRITE_NOT_SHORTER');
    expect(value.text).toContain('- item 2 NOT_CHECKPOINT');
  });

  it('相同文本 → UNCHANGED noop（零落盘）；空文本 → EMPTY_SUMMARY 逐项失败', async () => {
    const adapter = new FakeAdapter();
    adapter.originTexts = rewriteTexts();
    adapter.snapshots = [toolSnap(), toolSnap()];
    const { tool } = makeRewriteTool(adapter);
    const value = await runRewrite(tool, {
      items: [
        { block: 'b1', summary: 'c'.repeat(500) },
        { block: 'b2', summary: '   ' },
      ],
    });
    expect(value.noops.map((n) => [n.itemIndex, n.code])).toEqual([[0, 'UNCHANGED']]);
    expect(value.failures[0]).toMatchObject({ itemIndex: 1, code: 'EMPTY_SUMMARY', retryable: true });
    expect(value.results).toEqual([]);
    expect(adapter.appendCalls).toHaveLength(0);
    expect(value.text).toContain('item 0 noop UNCHANGED');
  });

  it('G6 警告带：放行且警告进回执顶层 warnings、文本含警告行（tokens100→下限50，40 字符在警告带）', async () => {
    const adapter = new FakeAdapter();
    adapter.originTexts = rewriteTexts();
    adapter.snapshots = [toolSnap(), toolSnap(), postSnapSingle()];
    const { tool } = makeRewriteTool(adapter);
    const value = await runRewrite(tool, { items: [{ block: 'b1', summary: 'x'.repeat(40) }] });
    expect(value.ok).toBe(true);
    expect(value.results).toHaveLength(1);
    expect(value.warnings).toHaveLength(1);
    expect(value.warnings[0]).toMatchObject({ rangeIndex: 0, gate: 'G6', code: 'SUMMARY_NEAR_FLOOR' });
    expect(value.text).toContain('warning item 0 G6 SUMMARY_NEAR_FLOOR');
  });

  it('提交文本的旧索引行被剥除、落盘检查点再生溯源索引行（h2），不带入参伪造的 h9', async () => {
    const adapter = new FakeAdapter();
    adapter.originTexts = rewriteTexts();
    adapter.snapshots = [toolSnap(), toolSnap(), postSnapSingle()];
    const { tool } = makeRewriteTool(adapter);
    const value = await runRewrite(tool, {
      items: [{ block: 'b1', summary: `${'x'.repeat(100)}\n\n[originals: h9 · context_retrieve]` }],
    });
    expect(value.ok).toBe(true);
    expect(value.results[0].historyRefs).toEqual(['h2']);
    const wire = JSON.stringify(adapter.appendCalls[0]);
    expect(wire).toContain('x'.repeat(100));
    expect(wire).toContain('[originals: h2 · context_retrieve]');
    expect(wire).not.toContain('h9');
  });
});

describe('Task 7 context_rewrite：整调用失败通道（三列恒空）', () => {
  it('无 session → NO_SESSION（快照/解析零调用）', async () => {
    const adapter = new FakeAdapter();
    const { tool } = makeRewriteTool(adapter);
    const value = await runRewrite(tool, { items: [{ block: 'b1', summary: 'x'.repeat(100) }] }, {});
    expect(value).toMatchObject({
      ok: false, code: 'NO_SESSION', retryable: false, results: [], noops: [], failures: [],
    });
    expect(adapter.getSnapshotCalls).toBe(0);
    expect(adapter.getOriginTextsCalls).toBe(0);
  });

  it('结构层非法 → INVALID_ITEMS（解析零调用：结构层先于原文面解析）', async () => {
    const adapter = new FakeAdapter();
    const { tool } = makeRewriteTool(adapter);
    const value = await runRewrite(tool, {});
    expect(value).toMatchObject({
      ok: false, code: INVALID_ITEMS_CODE, retryable: true, results: [], noops: [], failures: [],
    });
    expect(adapter.getOriginTextsCalls).toBe(0);
    expect(adapter.appendCalls).toHaveLength(0);
  });

  it('最终快照锁占用 → LOCKED（retryable=true，零落盘）', async () => {
    const adapter = new FakeAdapter();
    adapter.originTexts = rewriteTexts();
    const fin = toolSnap();
    fin.lock = { active: { compactionId: 'strata:x', seq: 9 } };
    adapter.snapshots = [toolSnap(), fin];
    const { tool } = makeRewriteTool(adapter);
    const value = await runRewrite(tool, { items: [{ block: 'b1', summary: 'x'.repeat(100) }] });
    expect(value).toMatchObject({ ok: false, code: 'LOCKED', retryable: true, results: [] });
    expect(adapter.appendCalls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Task 8（§9.2 端到端）：lifecycle 落盘计数经投影差分进入 decide 插件
// compress 消费分支。装配模板 = adapter.test I-2（decide 增量消费）；触发源
// 换为真实 retire 工具落盘：投影对全部 `strata:` 事务计入 compressCompleted
// （reducer 结算口径，§9.2），故落盘后计数差分恰为 applied 笔数——本例以
// 落盘回执 results 长度驱动 counts 差分，并原样复刻 index.ts 入口 M-1 差分式。
// ---------------------------------------------------------------------------

describe('Task 8 §9.2：lifecycle 落盘计数 → decide 插件 compress 消费分支', () => {
  it('retire 落盘 1 笔 → 差分 compressCompleted=1 → 清 streak/pending、arm 抑制窗、重锚基线', async () => {
    const adapter = new FakeAdapter();
    adapter.snapshots = [toolSnap(), postSnapSingle()];
    const { tool } = makeTool(adapter);
    const value = await run(tool, { items: [{ block: 'b1' }] });
    expect(value.ok).toBe(true);
    expect(adapter.appendCalls).toHaveLength(1);
    expect(value.results).toHaveLength(1);

    const config = cfg();
    const pre = toolSnap();
    const post = toolSnap();
    // 投影结算口径（§9.2）：lifecycle 事务与 compress 同计 compressCompleted，
    // 落盘后累计计数 = 落盘前 + applied 笔数。
    post.counts = { ...pre.counts, compressCompleted: pre.counts.compressCompleted + value.results.length };
    const runtime = {
      ...createSessionRuntime(config, mintStepTokens(10_000), 10),
      stepBaselineTokens: mintStepTokens(8_000),
      defer: { streak: 2, pending: { step: 9, turn: 0 } },
      incrementsCursor: {
        modelStepsCompleted: pre.counts.modelStepsCompleted,
        compressCompleted: pre.counts.compressCompleted,
        nativeCompressCompleted: pre.counts.nativeCompressCompleted,
      },
    };
    // index.ts M-1 差分式（原样复刻）：
    const increments = {
      modelStepsCompleted: Math.max(0, post.counts.modelStepsCompleted - runtime.incrementsCursor.modelStepsCompleted),
      compressCompleted: Math.max(0, post.counts.compressCompleted - runtime.incrementsCursor.compressCompleted),
      nativeCompressCompleted: Math.max(0, post.counts.nativeCompressCompleted - runtime.incrementsCursor.nativeCompressCompleted),
    };
    expect(increments.compressCompleted).toBe(1);

    const consumed = decide(post, runtime, config, 11, { increments });
    expect(consumed.newRuntime.defer.streak).toBe(0);
    expect(consumed.newRuntime.defer.pending).toBeUndefined();
    expect(consumed.newRuntime.emergencySuppressArmed).toBe(true);
    expect(consumed.newRuntime.stepBaselineTokens).toBe(post.meter.stepTokens);

    // 判别力对照：同运行时零增量不得误清（消费确由差分触发而非 decide 恒清）。
    const untouched = decide(post, runtime, config, 11, { increments: { compressCompleted: 0 } });
    expect(untouched.newRuntime.defer.streak).toBe(2);
    expect(untouched.newRuntime.defer.pending).toEqual({ step: 9, turn: 0 });
    expect(untouched.newRuntime.stepBaselineTokens).toBe(mintStepTokens(8_000));
  });
});
