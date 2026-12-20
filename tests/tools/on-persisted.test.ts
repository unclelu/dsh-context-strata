/**
 * onPersisted 持久化提示面（工具层锁行为）：
 *
 * - 三个写工具（context_compress / context_retire / context_rewrite）只有
 *   appendBatch 成功后才调用一次 onPersisted(sessionId)；
 * - appendBatch 失败、选择器 pruner 在场、整调用入参失败、零 applied（无落盘）
 *   时都不调用；
 * - 回调抛错不改变已提交回执：与正常回调的回执深度相等（回执只由落盘结果决定）。
 *
 * 保留「提示不改回执」的边界：此处只验证工具层 try/catch，不涉及产品实现。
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
import {
  createContextCompressTool,
  type ContextCompressValue,
} from '../../src/tools/compress.js';
import {
  createContextRetireTool,
  type ContextRetireValue,
} from '../../src/tools/retire.js';
import {
  createContextRewriteTool,
  type ContextRewriteValue,
} from '../../src/tools/rewrite.js';

const bid = (n: number): SurfaceBlockId => `b${n}` as SurfaceBlockId;
const hid = (n: number): HistoryBlockId => `h${n}` as HistoryBlockId;

const cfg = (): PluginConfig => ({
  ...DEFAULT_PLUGIN_CONFIG,
  preserveRecentBlocks: 1,
  promptLocale: 'en',
});

const session = { id: 'sess-1', header: {} } as any;
const exec = {
  agent: { session, options: { provider: 'agent-prov', model: 'agent-model' } },
  session,
};

interface BlockSpec {
  kind: BlockKind;
  seqs: number[];
  tokens?: number;
  retired?: boolean;
  sourceSeqs?: number[];
  originHistoryIds?: HistoryBlockId[];
}

function makeSnap(
  specs: BlockSpec[],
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
  };
  if (opts.route !== null) {
    snap.route = opts.route ?? { provider: 'route-prov', model: 'route-model' };
  }
  return snap;
}

/** 压缩面：b0 user[1] / b1 assistant[2,3] / b2 user[4] / b3 assistant[5] / b4 user[6] */
function cleanSnap(): Snapshot {
  return makeSnap([
    { kind: 'user', seqs: [1] },
    { kind: 'assistant', seqs: [2, 3] },
    { kind: 'user', seqs: [4] },
    { kind: 'assistant', seqs: [5] },
    { kind: 'user', seqs: [6] },
  ]);
}

/** 压缩双区间落盘后：range1 检查点(203) → b1，range0 检查点(207) → b0 */
function compressPostSnap(): Snapshot {
  return makeSnap([
    { kind: 'checkpoint', seqs: [207], tokens: 50 },
    { kind: 'checkpoint', seqs: [203], tokens: 50 },
    { kind: 'user', seqs: [6], tokens: 100 },
  ]);
}

/** 生命周期面：b0 退休检查点[10] / b1 检查点[11] / b2 检查点[12] / b3 user[13] */
function toolSnap(): Snapshot {
  return makeSnap([
    { kind: 'checkpoint', seqs: [10], tokens: 20, retired: true, sourceSeqs: [8], originHistoryIds: [hid(0), hid(1)] },
    { kind: 'checkpoint', seqs: [11], tokens: 100, sourceSeqs: [7], originHistoryIds: [hid(2)] },
    { kind: 'checkpoint', seqs: [12], tokens: 100, sourceSeqs: [9], originHistoryIds: [hid(3)] },
    { kind: 'user', seqs: [13], tokens: 50 },
  ]);
}

/** 单 applied 落盘后：检查点(203) 落 b0 */
function postSnapSingle(): Snapshot {
  return makeSnap([
    { kind: 'checkpoint', seqs: [203], tokens: 20 },
    { kind: 'user', seqs: [13], tokens: 50 },
  ]);
}

/** rewrite 全覆盖原文面：seq11/12 现状各 500 字符 */
function rewriteTexts(): Map<number, string> {
  return new Map([
    [1, 'u1'], [2, 'u2'], [7, 'a7'], [8, 'orig summary'],
    [9, 'a9'], [10, 'ptr'], [11, 'c'.repeat(500)], [12, 'd'.repeat(500)], [13, 'u13'],
  ]);
}

class FakeAdapter {
  snapshots: Array<Snapshot | (SnapshotResult & { ok: false })> = [];
  snapshotIndex = 0;
  selectorPresent = false;
  appendCalls: Array<readonly unknown[]> = [];
  appendResult: AppendResult | undefined;
  originTexts: ReadonlyMap<number, string> | undefined;
  callOrder: string[] = [];

  getSnapshot(): SnapshotResult {
    this.callOrder.push('getSnapshot');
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
    return this.originTexts;
  }
}

type ToolName = 'compress' | 'retire' | 'rewrite';

interface Scenario {
  adapter: FakeAdapter;
  args: unknown;
  run: () => Promise<ContextCompressValue | ContextRetireValue | ContextRewriteValue>;
}

function makeScenario(kind: ToolName, onPersisted?: (sessionId: string) => void): Scenario {
  const adapter = new FakeAdapter();
  let n = 0;
  const mintCompactionId = () => `strata:c${++n}`;
  const store = new SessionRuntimeStore();
  if (kind === 'compress') {
    adapter.snapshots = [cleanSnap(), compressPostSnap()];
    const tool = createContextCompressTool({
      adapter: adapter as any,
      store,
      config: cfg(),
      mintCompactionId,
      ...(onPersisted !== undefined ? { onPersisted } : {}),
    });
    return {
      adapter,
      args: {
        ranges: [
          { fromBlock: 'b0', toBlock: 'b1', topic: 'Done topic', summary: 's'.repeat(200) },
          { fromBlock: 'b2', toBlock: 'b3', summary: 't'.repeat(200) },
        ],
      },
      run: () =>
        tool.execute(
          {
            ranges: [
              { fromBlock: 'b0', toBlock: 'b1', topic: 'Done topic', summary: 's'.repeat(200) },
              { fromBlock: 'b2', toBlock: 'b3', summary: 't'.repeat(200) },
            ],
          },
          exec,
        ) as Promise<ContextCompressValue>,
    };
  }
  if (kind === 'retire') {
    adapter.snapshots = [toolSnap(), postSnapSingle()];
    const tool = createContextRetireTool({
      adapter: adapter as any,
      store,
      config: cfg(),
      mintCompactionId,
      ...(onPersisted !== undefined ? { onPersisted } : {}),
    });
    return {
      adapter,
      args: { items: [{ block: 'b1' }] },
      run: () => tool.execute({ items: [{ block: 'b1' }] }, exec) as Promise<ContextRetireValue>,
    };
  }
  adapter.originTexts = rewriteTexts();
  adapter.snapshots = [toolSnap(), toolSnap(), postSnapSingle()];
  const tool = createContextRewriteTool({
    adapter: adapter as any,
    store,
    config: cfg(),
    mintCompactionId,
    ...(onPersisted !== undefined ? { onPersisted } : {}),
  });
  return {
    adapter,
    args: { items: [{ block: 'b1', summary: 'x'.repeat(100) }] },
    run: () =>
      tool.execute({ items: [{ block: 'b1', summary: 'x'.repeat(100) }] }, exec) as Promise<ContextRewriteValue>,
  };
}

const TOOLS: ToolName[] = ['compress', 'retire', 'rewrite'];

describe.each(TOOLS)('onPersisted：%s', (kind) => {
  it('落盘成功 → onPersisted 恰一次、入参为 session id，且在 appendBatch 之后调用', async () => {
    const observed: string[] = [];
    const scenarioAdapter = new FakeAdapter();
    let m = 0;
    const mint = () => `strata:c${++m}`;
    const store = new SessionRuntimeStore();
    const onPersisted = (id: string) => {
      observed.push(`onPersisted:${id}`);
    };
    const appendSpy = scenarioAdapter.appendBatch.bind(scenarioAdapter);
    scenarioAdapter.appendBatch = (s: unknown, inputs: readonly unknown[]) => {
      observed.push('appendBatch');
      return appendSpy(s, inputs);
    };
    scenarioAdapter.snapshots =
      kind === 'compress'
        ? [cleanSnap(), compressPostSnap()]
        : kind === 'retire'
          ? [toolSnap(), postSnapSingle()]
          : [toolSnap(), toolSnap(), postSnapSingle()];
    if (kind === 'rewrite') scenarioAdapter.originTexts = rewriteTexts();
    const created =
      kind === 'compress'
        ? createContextCompressTool({
            adapter: scenarioAdapter as any,
            store,
            config: cfg(),
            mintCompactionId: mint,
            onPersisted,
          })
        : kind === 'retire'
          ? createContextRetireTool({
              adapter: scenarioAdapter as any,
              store,
              config: cfg(),
              mintCompactionId: mint,
              onPersisted,
            })
          : createContextRewriteTool({
              adapter: scenarioAdapter as any,
              store,
              config: cfg(),
              mintCompactionId: mint,
              onPersisted,
            });
    const args =
      kind === 'compress'
        ? { ranges: [{ fromBlock: 'b0', toBlock: 'b1', summary: 's'.repeat(200) }, { fromBlock: 'b2', toBlock: 'b3', summary: 't'.repeat(200) }] }
        : kind === 'retire'
          ? { items: [{ block: 'b1' }] }
          : { items: [{ block: 'b1', summary: 'x'.repeat(100) }] };
    const value = (await created.execute(args, exec)) as { ok: boolean };
    expect(value.ok).toBe(true);
    expect(scenarioAdapter.appendCalls).toHaveLength(1);
    expect(observed).toEqual(['appendBatch', 'onPersisted:sess-1']);
  });

  it('appendBatch 失败 → onPersisted 零调用、回执保持失败', async () => {
    let calls = 0;
    const scenario = makeScenario(kind, () => {
      calls += 1;
    });
    scenario.adapter.appendResult = {
      ok: false,
      code: 'APPEND_FAILED',
      detail: 'host rejected',
      retryable: true,
    };
    const value = (await scenario.run()) as { ok: boolean; code?: string };
    expect(value.ok).toBe(false);
    expect(value.code).toBe('APPEND_FAILED');
    expect(scenario.adapter.appendCalls).toHaveLength(1);
    expect(calls).toBe(0);
  });

  it('落盘前门失败（选择器 pruner 在场）→ onPersisted 零调用、零 append', async () => {
    let calls = 0;
    const scenario = makeScenario(kind, () => {
      calls += 1;
    });
    scenario.adapter.selectorPresent = true;
    const value = (await scenario.run()) as { ok: boolean; code?: string };
    expect(value.ok).toBe(false);
    expect(value.code).toBe('SELECTOR_PRUNER_PRESENT');
    expect(scenario.adapter.appendCalls).toHaveLength(0);
    expect(calls).toBe(0);
  });

  it('回调抛错 → 不改变已提交回执（与正常回调回执深度相等、ok:true）', async () => {
    const normal = makeScenario(kind, () => {});
    const baseline = (await normal.run()) as unknown as Record<string, unknown>;
    expect(baseline.ok).toBe(true);
    expect(baseline.visible).toBe(true);
    const throwing = makeScenario(kind, () => {
      throw new Error('hint exploded');
    });
    let thrownValue: Record<string, unknown> | undefined;
    await expect(
      (async () => {
        thrownValue = (await throwing.run()) as unknown as Record<string, unknown>;
      })(),
    ).resolves.toBeUndefined();
    expect(thrownValue).toEqual(baseline);
    // 落盘动作未被吞掉：仍然只落盘一次。
    expect(normal.adapter.appendCalls).toHaveLength(1);
    expect(throwing.adapter.appendCalls).toHaveLength(1);
  });
});

describe('onPersisted：零落盘分支不调用', () => {
  it('compress 入参非法（ranges 为空）→ 不调用', async () => {
    let calls = 0;
    const adapter = new FakeAdapter();
    const tool = createContextCompressTool({
      adapter: adapter as any,
      store: new SessionRuntimeStore(),
      config: cfg(),
      mintCompactionId: () => 'strata:c1',
      onPersisted: () => {
        calls += 1;
      },
    });
    const value = (await tool.execute({ ranges: [] }, exec)) as ContextCompressValue;
    expect(value.ok).toBe(false);
    expect(calls).toBe(0);
    expect(adapter.appendCalls).toHaveLength(0);
  });

  it('retire 零 applied（无落盘）→ 不调用', async () => {
    let calls = 0;
    const adapter = new FakeAdapter();
    adapter.snapshots = [toolSnap(), postSnapSingle()];
    const tool = createContextRetireTool({
      adapter: adapter as any,
      store: new SessionRuntimeStore(),
      config: cfg(),
      mintCompactionId: () => 'strata:c1',
      onPersisted: () => {
        calls += 1;
      },
    });
    const value = (await tool.execute({ items: [{ block: 'b3' }] }, exec)) as ContextRetireValue;
    expect(value.ok).toBe(false);
    expect(adapter.appendCalls).toHaveLength(0);
    expect(calls).toBe(0);
  });

  it('rewrite 零 applied（summary 不够短）→ 不调用', async () => {
    let calls = 0;
    const adapter = new FakeAdapter();
    adapter.originTexts = rewriteTexts();
    adapter.snapshots = [toolSnap(), toolSnap(), postSnapSingle()];
    const tool = createContextRewriteTool({
      adapter: adapter as any,
      store: new SessionRuntimeStore(),
      config: cfg(),
      mintCompactionId: () => 'strata:c1',
      onPersisted: () => {
        calls += 1;
      },
    });
    const value = (await tool.execute(
      { items: [{ block: 'b1', summary: 'x'.repeat(600) }] },
      exec,
    )) as ContextRewriteValue;
    expect(value.ok).toBe(false);
    expect(adapter.appendCalls).toHaveLength(0);
    expect(calls).toBe(0);
  });
});
