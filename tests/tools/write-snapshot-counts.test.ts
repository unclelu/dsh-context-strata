/**
 * Characterization — 三写工具 `getSnapshot` 调用次数矩阵（结构重构阶段 0 锁网）。
 *
 * 在未改代码上钉住现行快照计数，后续助手抽取/工厂化（append 后段助手、
 * lifecycle-execute 工厂）必须保持逐格一致：
 * - compress 成功 1+1（前+后）；后快照仅成功落盘路径取，门失败/append 失败时 0；
 * - retire 纯批 1+1；含 action==='restore' 批 2+1（覆盖快照在原文解析之前，
 *   严格谓词逐字比对），invalid-action 项不触发覆盖快照仍 1+1；
 * - rewrite 恒 2+1（覆盖快照恒定在前），失败路径无后快照。
 *
 * stub adapter 与快照构造镜像 tests/tools/lifecycle.test.ts 与
 * tests/core/compress.test.ts 的既有范式（队列快照 + 计数）。
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_PLUGIN_CONFIG, type PluginConfig } from '../../src/config.js';
import type { AppendResult, SnapshotResult } from '../../src/host/adapter.js';
import type {
  BlockKind,
  HistoryBlockId,
  Snapshot,
  SnapshotRoute,
  SurfaceBlockId,
} from '../../src/core/types.js';
import { mintStepTokens } from '../../src/core/types.js';
import { SessionRuntimeStore } from '../../src/runtime.js';
import { createContextCompressTool } from '../../src/tools/compress.js';
import { createContextRetireTool } from '../../src/tools/retire.js';
import { createContextRewriteTool } from '../../src/tools/rewrite.js';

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
  opts: { route?: SnapshotRoute | null; withBridge?: boolean; withExtraHistory?: boolean } = {},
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
    historyBlocks: opts.withExtraHistory === false ? historyBlocks : [...historyBlocks, ...extraHistory()],
    bridge: opts.withBridge === false
      ? new Map(surfaceBlocks.map((b, i) => [b.id, [historyBlocks[i].id]]))
      : new Map([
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

/** 原文历史块（restore 源文 seq 1/2/7/8/9 的宿主面，同 lifecycle.test.ts） */
function extraHistory() {
  return [
    { id: hid(0), kind: 'user' as BlockKind, seqs: [1], tokens: 10, tier: 0, shadowed: true },
    { id: hid(1), kind: 'user' as BlockKind, seqs: [2], tokens: 10, tier: 0, shadowed: true },
    { id: hid(2), kind: 'assistant' as BlockKind, seqs: [7], tokens: 10, tier: 0, shadowed: true },
    { id: hid(3), kind: 'assistant' as BlockKind, seqs: [9], tokens: 10, tier: 0, shadowed: true },
    { id: hid(8), kind: 'user' as BlockKind, seqs: [8], tokens: 10, tier: 0, shadowed: true },
  ];
}

/** lifecycle 标准面：b0 退休检查点[10] / b1 检查点[11] / b2 检查点[12](最新) / b3 user[13] */
function toolSnap(): Snapshot {
  return makeSnap([
    { kind: 'checkpoint', seqs: [10], tokens: 20, retired: true, sourceSeqs: [8], originHistoryIds: [hid(0), hid(1)] },
    { kind: 'checkpoint', seqs: [11], tokens: 100, sourceSeqs: [7], originHistoryIds: [hid(2)] },
    { kind: 'checkpoint', seqs: [12], tokens: 100, sourceSeqs: [9], originHistoryIds: [hid(3)] },
    { kind: 'user', seqs: [13], tokens: 50 },
  ]);
}

/** compress 标准面：b0 user[1] / b1 assistant[2,3] / b2 user[4] / b3 assistant[5] / b4 user[6](尾) */
function cleanSnap(): Snapshot {
  return makeSnap([
    { kind: 'user', seqs: [1] },
    { kind: 'assistant', seqs: [2, 3] },
    { kind: 'user', seqs: [4] },
    { kind: 'assistant', seqs: [5] },
    { kind: 'user', seqs: [6] },
  ], { withBridge: false, withExtraHistory: false });
}

function postSnapSingle(): Snapshot {
  return makeSnap([
    { kind: 'checkpoint', seqs: [203], tokens: 20 },
    { kind: 'user', seqs: [13], tokens: 50 },
  ]);
}

function compressPostSnap(): Snapshot {
  return makeSnap([
    { kind: 'checkpoint', seqs: [207], tokens: 50 },
    { kind: 'checkpoint', seqs: [203], tokens: 50 },
    { kind: 'user', seqs: [6], tokens: 100 },
  ], { withBridge: false, withExtraHistory: false });
}

function fullTexts(): Map<number, string> {
  return new Map([
    [1, 'u1'], [2, 'u2'], [7, 'a7'], [8, 'orig summary\n\n[originals: h9 · context_retrieve]'],
    [9, 'a9'], [10, 'ptr'], [11, 's11'], [12, 's12'], [13, 'u13'],
  ]);
}

function rewriteTexts(): Map<number, string> {
  const m = fullTexts();
  m.set(11, 'c'.repeat(500));
  m.set(12, 'd'.repeat(500));
  return m;
}

const session = { id: 'sess-1', header: {} } as any;
const exec = {
  agent: { session, options: { provider: 'agent-prov', model: 'agent-model' } },
  session,
};

class CountingAdapter {
  snapshots: Array<Snapshot | (SnapshotResult & { ok: false })> = [];
  snapshotIndex = 0;
  getSnapshotCalls = 0;
  selectorPresent = false;
  appendCalls: Array<readonly unknown[]> = [];
  appendResult: AppendResult | undefined;
  originTexts: ReadonlyMap<number, string> | undefined;
  getOriginTextsCalls = 0;

  getSnapshot(): SnapshotResult {
    this.getSnapshotCalls += 1;
    const i = Math.min(this.snapshotIndex, this.snapshots.length - 1);
    this.snapshotIndex += 1;
    return this.snapshots[i] as SnapshotResult;
  }

  appendBatch(_s: unknown, inputs: readonly unknown[]): AppendResult {
    this.appendCalls.push(inputs);
    if (this.appendResult !== undefined) return this.appendResult;
    return { ok: true, seqs: inputs.map((_, i) => 201 + i) };
  }

  isSelectorPrunerPresent(): boolean {
    return this.selectorPresent;
  }

  async getOriginTexts(): Promise<ReadonlyMap<number, string> | undefined> {
    this.getOriginTextsCalls += 1;
    return this.originTexts;
  }
}

function makeTool(adapter: CountingAdapter, create: (deps: any) => any) {
  let n = 0;
  return create({
    adapter,
    store: new SessionRuntimeStore(),
    config: cfg(),
    mintCompactionId: () => `strata:c${++n}`,
  });
}

const makeCompress = (a: CountingAdapter) => makeTool(a, (d) => createContextCompressTool(d));
const makeRetire = (a: CountingAdapter) => makeTool(a, (d) => createContextRetireTool(d));
const makeRewrite = (a: CountingAdapter) => makeTool(a, (d) => createContextRewriteTool(d));

describe('context_compress 快照计数', () => {
  it('成功落盘：1+1（前快照走门与构建，后快照定位新块号）', async () => {
    const adapter = new CountingAdapter();
    adapter.snapshots = [cleanSnap(), compressPostSnap()];
    const tool = makeCompress(adapter);
    const value = await tool.execute(
      { ranges: [{ fromBlock: 'b0', toBlock: 'b1', summary: 's'.repeat(200) }] },
      exec,
    );
    expect(value.ok).toBe(true);
    expect(adapter.getSnapshotCalls).toBe(2);
    expect(adapter.appendCalls).toHaveLength(1);
  });

  it('门失败（引用不存在块）：仅前快照，后快照 0，零落盘', async () => {
    const adapter = new CountingAdapter();
    adapter.snapshots = [cleanSnap()];
    const tool = makeCompress(adapter);
    const value = await tool.execute(
      { ranges: [{ fromBlock: 'b0', toBlock: 'b9', summary: 's'.repeat(200) }] },
      exec,
    );
    expect(value.ok).toBe(false);
    expect(value.code).toBeUndefined();
    expect(value.failures?.[0]?.code).toBe('STALE_REF');
    expect(adapter.getSnapshotCalls).toBe(1);
    expect(adapter.appendCalls).toHaveLength(0);
  });

  it('append 结构化失败：仅前快照，后快照 0', async () => {
    const adapter = new CountingAdapter();
    adapter.snapshots = [cleanSnap()];
    adapter.appendResult = { ok: false, code: 'APPEND_FAILED', detail: 'host rejected', retryable: true };
    const tool = makeCompress(adapter);
    const value = await tool.execute(
      { ranges: [{ fromBlock: 'b0', toBlock: 'b1', summary: 's'.repeat(200) }] },
      exec,
    );
    expect(value.ok).toBe(false);
    expect(adapter.getSnapshotCalls).toBe(1);
    expect(adapter.appendCalls).toHaveLength(1);
  });
});

describe('context_retire 快照计数', () => {
  it('纯 retire 批次：1+1，原文解析零调用', async () => {
    const adapter = new CountingAdapter();
    adapter.snapshots = [toolSnap(), postSnapSingle()];
    const tool = makeRetire(adapter);
    const value = await tool.execute({ items: [{ block: 'b1' }] }, exec);
    expect(value.ok).toBe(true);
    expect(adapter.getSnapshotCalls).toBe(2);
    expect(adapter.getOriginTextsCalls).toBe(0);
  });

  it("含 action==='restore' 批：2+1（覆盖快照 + 解析 + 后快照）", async () => {
    const adapter = new CountingAdapter();
    adapter.originTexts = fullTexts();
    adapter.snapshots = [toolSnap(), toolSnap(), postSnapSingle()];
    const tool = makeRetire(adapter);
    const value = await tool.execute({ items: [{ block: 'b0', action: 'restore' }] }, exec);
    expect(value.ok).toBe(true);
    expect(adapter.getSnapshotCalls).toBe(3);
    expect(adapter.getOriginTextsCalls).toBe(1);
  });

  it('含 invalid-action 的批次：逐项失败且不触发覆盖快照，仍 1+1', async () => {
    const adapter = new CountingAdapter();
    adapter.snapshots = [toolSnap(), postSnapSingle()];
    const tool = makeRetire(adapter);
    const value = await tool.execute(
      { items: [{ block: 'b1' }, { block: 'b2', action: 'bogus' }] },
      exec,
    );
    expect(value.results).toHaveLength(1);
    expect(value.failures).toHaveLength(1);
    expect(value.failures[0]).toMatchObject({ itemIndex: 1, code: 'INVALID_ITEM' });
    expect(adapter.getSnapshotCalls).toBe(2);
    expect(adapter.getOriginTextsCalls).toBe(0);
  });

  it('append 结构化失败：仅前快照，后快照 0', async () => {
    const adapter = new CountingAdapter();
    adapter.snapshots = [toolSnap()];
    adapter.appendResult = { ok: false, code: 'APPEND_FAILED', detail: 'host rejected', retryable: true };
    const tool = makeRetire(adapter);
    const value = await tool.execute({ items: [{ block: 'b1' }] }, exec);
    expect(value.ok).toBe(false);
    expect(adapter.getSnapshotCalls).toBe(1);
    expect(adapter.appendCalls).toHaveLength(1);
  });
});

describe('context_rewrite 快照计数', () => {
  it('成功落盘：恒 2+1（覆盖快照 + 工作快照 + 后快照），解析恰一次', async () => {
    const adapter = new CountingAdapter();
    adapter.originTexts = rewriteTexts();
    adapter.snapshots = [toolSnap(), toolSnap(), postSnapSingle()];
    const tool = makeRewrite(adapter);
    const value = await tool.execute({ items: [{ block: 'b1', summary: 'x'.repeat(100) }] }, exec);
    expect(value.ok).toBe(true);
    expect(adapter.getSnapshotCalls).toBe(3);
    expect(adapter.getOriginTextsCalls).toBe(1);
  });

  it('原文不可得零落盘：覆盖+工作两快照，后快照 0', async () => {
    const adapter = new CountingAdapter();
    adapter.originTexts = undefined;
    adapter.snapshots = [toolSnap(), toolSnap()];
    const tool = makeRewrite(adapter);
    const value = await tool.execute({ items: [{ block: 'b1', summary: 'x'.repeat(100) }] }, exec);
    expect(value.ok).toBe(false);
    expect(adapter.getSnapshotCalls).toBe(2);
    expect(adapter.appendCalls).toHaveLength(0);
  });
});
