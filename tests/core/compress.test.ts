/**
 * 红测 — `context_compress` 编排（定案）。
 *
 * 锁定：
 * - 一份快照走到底（step 意图）→ runGates → 倒序构建 → 一次 appendBatch 整批落盘；
 *   任一区间被拒 → 整批零落盘（appendBatch 零调用）；warnings 双侧消费：成功回执
 *   透出、失败回执不丢弃（独立通道，永不阻断）；
 * - route 双缺失：门过后构建前 `NO_ROUTE` 整批结构化拒（retryable=false）；
 * - 同批第二次调用：于已落盘的收缩快照上旧块号 → 引用新鲜度门 `STALE_REF` 附新鲜块表
 *   （以 stub 快照队列模拟落盘后块表迁移；真实宿主新鲜度判定归引用新鲜度门）；
 * - 入口兜底前置条件：非边缘平衡门抛错（损坏快照穿透 runGates）于工具入口被 try/catch
 *   捕获 → 结构化 `COMPRESS_INTERNAL_ERROR`（retryable=false）回执，裸异常不越界；
 *   `TxBuildError` 原码透传（NO_ROUTE 不被内部错误吞没）；
 * - 成功回执 `results` 按 rangeIndex 升序（compactionId / 落盘后新块号 / gross / net /
 *   summaryTokens）；落盘后快照失败不推翻成功，新块号降级 null；
 * - 同装双压定案：检测到 improved 选择器后 `SELECTOR_PRUNER_PRESENT`
 *   拒执行（retryable=false，落盘前、快照前），adapter 信号面 fail-open；
 * - 基线写回不在工具层：成功落盘后 runtime 对象引用与 stepBaselineTokens 不变
 *   （投影 counts 递增 + 次步 pre-step decide 游标差分消费）；
 * - 入参形态：ranges 非数组/空 → `INVALID_RANGES`（retryable=true）；无 session →
 *   `NO_SESSION`；subagent 标记会话走正常路径（结构修复翻面，无防御拒）；
 * - 工具声明：exclusive（`isConcurrencySafe` 不为 true，同批串行）。
 *
 * stub adapter 以队列快照模拟「落盘前/落盘后」两次取快照；真实宿主落盘与块号迁移
 * 由 tests/host-contract/compress-smoke.test.ts 的 FakeLlm 真会话冒烟覆盖。
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_PLUGIN_CONFIG, type PluginConfig } from '../../src/config.js';
import type { AppendResult, SnapshotResult } from '../../src/host/adapter.js';
import {
  HostAdapter,
  SELECTOR_PRUNER_PRESENT_CODE,
  SELECTOR_PRUNER_TOOL_NAME,
} from '../../src/host/adapter.js';
import { summaryFloorChars as summaryFloorCharsFromGates, type GateWarning } from '../../src/core/gates.js';
import type {
  BlockKind,
  Snapshot,
  SnapshotRoute,
  SurfaceBlockId,
} from '../../src/core/types.js';
import {
  SUMMARY_WARNING_RATE as SUMMARY_WARNING_RATE_FROM_TYPES,
  mintStepTokens,
  summaryFloorChars as summaryFloorCharsFromTypes,
} from '../../src/core/types.js';
import { estimateNodeTokens } from '../../src/core/projection.js';
import { formatHistoryRefs } from '../../src/core/txbuilder.js';
import { SessionRuntimeStore } from '../../src/runtime.js';
import {
  COMPRESS_INTERNAL_ERROR_CODE,
  CONTEXT_COMPRESS_TOOL_NAME,
  createContextCompressTool,
  type ContextCompressValue,
} from '../../src/tools/compress.js';

const bid = (n: number): SurfaceBlockId => `b${n}` as SurfaceBlockId;

const cfg = (patch: Partial<PluginConfig> = {}): PluginConfig => ({
  ...DEFAULT_PLUGIN_CONFIG,
  preserveRecentBlocks: 1,
  promptLocale: 'en',
  ...patch,
});

interface BlockSpec {
  kind: BlockKind;
  seqs: number[];
  tokens?: number;
}

function makeSnap(specs: BlockSpec[], opts: { route?: SnapshotRoute | null; openTurn?: number | null } = {}): Snapshot {
  const surfaceBlocks = specs.map((s, i) => ({
    id: bid(i),
    kind: s.kind,
    seqs: [...s.seqs],
    tokens: s.tokens ?? 100,
    tier: 0,
  }));
  const historyBlocks = specs.map((s, i) => ({
    id: `h${i}` as `h${number}`,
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
    bridge: new Map(surfaceBlocks.map((b, i) => [b.id, [historyBlocks[i].id]])),
    meter: { stepTokens: mintStepTokens(specs.reduce((sum, s) => sum + (s.tokens ?? 100), 0)) },
    lock: {},
    openTurn: opts.openTurn === undefined ? 4 : opts.openTurn,
    counts: { modelStepsCompleted: 0, compressCompleted: 0, nativeCompressCompleted: 0, toolCalls: {} },
    compressTransactions: [],
  };
  if (opts.route !== null) {
    snap.route = opts.route ?? { provider: 'route-prov', model: 'route-model' };
  }
  return snap;
}

/** 标准面：b0 user[1] / b1 assistant[2,3] / b2 user[4] / b3 assistant[5] / b4 user[6](尾,preserve=1) */
function cleanSnap(): Snapshot {
  return makeSnap([
    { kind: 'user', seqs: [1] },
    { kind: 'assistant', seqs: [2, 3] },
    { kind: 'user', seqs: [4] },
    { kind: 'assistant', seqs: [5] },
    { kind: 'user', seqs: [6] },
  ]);
}

/** 双区间落盘后：range1 检查点(seq203) 落 b1、range0 检查点(seq207) 落 b0 */
function postSnap(): Snapshot {
  return makeSnap([
    { kind: 'checkpoint', seqs: [207], tokens: 50 },
    { kind: 'checkpoint', seqs: [203], tokens: 50 },
    { kind: 'user', seqs: [6], tokens: 100 },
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
  selectorCalls = 0;
  appendCalls: Array<readonly unknown[]> = [];
  appendResult: AppendResult | undefined;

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
    this.selectorCalls += 1;
    return this.selectorPresent;
  }
}

function makeTool(adapter: FakeAdapter, store = new SessionRuntimeStore()) {
  let n = 0;
  const tool = createContextCompressTool({
    adapter: adapter as any,
    store,
    config: cfg(),
    mintCompactionId: () => `strata:c${++n}`,
  });
  return { tool, store };
}

const run = (tool: ReturnType<typeof createContextCompressTool>, args: unknown): Promise<ContextCompressValue> =>
  tool.execute(args, exec) as Promise<ContextCompressValue>;

const TWO_RANGES = [
  { fromBlock: 'b0', toBlock: 'b1', topic: 'Done topic', summary: 's'.repeat(200) },
  { fromBlock: 'b2', toBlock: 'b3', summary: 't'.repeat(200) },
];

describe('工具声明（并发口径 + 注册面）', () => {
  it('名为 context_compress，exclusive（isConcurrencySafe 不为 true），output 声明齐全', () => {
    const { tool } = makeTool(new FakeAdapter());
    expect(tool.name).toBe(CONTEXT_COMPRESS_TOOL_NAME);
    expect(tool.name).toBe('context_compress');
    expect((tool as { isConcurrencySafe?: unknown }).isConcurrencySafe).not.toBe(true);
    expect(tool.output.schema.required).toEqual(expect.arrayContaining(['text', 'visible', 'ok', 'warnings']));
    expect(typeof tool.output.render).toBe('function');
    expect(typeof tool.execute).toBe('function');
  });

  it('工具描述含静默提交与收到提醒即处理句（调用前后都不得向用户提及内部维护）', () => {
    const { tool } = makeTool(new FakeAdapter());
    expect(tool.description).toContain('Submit silently');
    expect(tool.description).toContain(
      'write no user-visible text about compression, context maintenance, summaries, or reminders before or after the call',
    );
    expect(tool.description).toContain('submit the consumed ranges immediately in this call');
    expect(tool.description).toContain('do not defer them until the end of the task');
  });

  it('工具描述含摘要目标与硬拒线句，示例数字由 summaryFloorChars(80000) 算出且与 types 定义同一函数', () => {
    const { tool } = makeTool(new FakeAdapter());
    expect(summaryFloorCharsFromGates).toBe(summaryFloorCharsFromTypes);
    const expected = ` Summary length target scales with range size: floor = max(50, ~1% of source chars) — e.g. an 80,000-token range needs >=${summaryFloorCharsFromTypes(80000)} chars for a warning-free result. Summaries below the floor but at or above ${Math.round(SUMMARY_WARNING_RATE_FROM_TYPES * 100)}% of it are accepted with a warning; below ${Math.round(SUMMARY_WARNING_RATE_FROM_TYPES * 100)}% of the floor the range is rejected.`;
    expect(tool.description).toContain(expected);
  });
});

describe('成功落盘路径（一批一快照一 appendBatch）', () => {
  it('双区间：warnings=[]、results 按序含新块号与 gross/net、一次整批落盘且倒序四连', async () => {
    const adapter = new FakeAdapter();
    adapter.snapshots = [cleanSnap(), postSnap()];
    const { tool, store } = makeTool(adapter);
    const baselineBefore = store.getOrCreate('sess-1', cfg(), mintStepTokens(12345), 0);
    expect(baselineBefore.stepBaselineTokens).toBe(12345);

    const value = await run(tool, { ranges: TWO_RANGES });

    expect(value.ok).toBe(true);
    expect(value.visible).toBe(true);
    expect(value.warnings).toEqual([]);
    expect(value.results).toHaveLength(2);
    // rangeIndex 升序回执；倒序落盘铸 id：range1=c1 先行、range0=c2
    const cp0 = `# Done topic\n\n${'s'.repeat(200)}\n\n[originals: h0..h1 · context_retrieve]`;
    const cp1 = `${'t'.repeat(200)}\n\n[originals: h2..h3 · context_retrieve]`;
    expect(value.results?.[0]).toMatchObject({
      rangeIndex: 0,
      compactionId: 'strata:c2',
      newBlockId: 'b0',
      grossTokens: 200,
      summaryTokens: estimateNodeTokens(cp0), // 计检查点实文（含索引行后缀）
      netTokens: 200 - estimateNodeTokens(cp0),
      shadowedTokenCount: 200,
      historyRefs: ['h0', 'h1'],
      summaryChars: 200, // 入参摘要 trim 长（topic 前缀不计）
      summaryFloorChars: summaryFloorCharsFromTypes(200),
    });
    expect(value.results?.[1]).toMatchObject({
      rangeIndex: 1,
      compactionId: 'strata:c1',
      newBlockId: 'b1',
      grossTokens: 200,
      summaryTokens: estimateNodeTokens(cp1),
      netTokens: 200 - estimateNodeTokens(cp1),
      shadowedTokenCount: 200,
      historyRefs: ['h2', 'h3'],
      summaryChars: 200,
      summaryFloorChars: summaryFloorCharsFromTypes(200),
    });
    expect(value.text).toContain('strata:c2');
    expect(value.text).toContain('b0');
    expect(value.text).toContain('originals h0..h1');
    expect(value.text).toContain('originals h2..h3');

    // 一次 appendBatch、8 个事件、倒序（range1 在前）
    expect(adapter.appendCalls).toHaveLength(1);
    expect(adapter.getSnapshotCalls).toBe(2); // 落盘前一份 + 落盘后重取新块号
    const inputs = adapter.appendCalls[0] as Array<[string, any, any?]>;
    expect(inputs).toHaveLength(8);
    expect(inputs.map((x) => x[0])).toEqual([
      'compaction/start', 'compaction/summary', 'user/message', 'compaction/end',
      'compaction/start', 'compaction/summary', 'user/message', 'compaction/end',
    ]);
    expect(inputs[0][1]).toEqual({ compactionId: 'strata:c1', turn: 4 });
    expect(inputs[1][1]).toMatchObject({
      compactionId: 'strata:c1',
      shadowedRange: { start: 4, end: 5 },
      shadowedSeqs: [4, 5],
      shadowedTokenCount: 200,
      provider: 'route-prov',
      model: 'route-model',
    });
    const checkpoint = inputs[2][1];
    expect(checkpoint.source).toMatchObject({ kind: 'compact-checkpoint', compactionId: 'strata:c1' });
    expect(checkpoint.content).toEqual([{ type: 'text', text: cp1 }]);
    expect(inputs[1][1].summary).toEqual([{ type: 'text', text: 't'.repeat(200) }]);
    expect(inputs[2][2]).toEqual({
      surfaceOp: { op: 'replace', startSeq: 4, endSeq: 5 },
      sourceEventSeqs: [4, 5],
    });
    expect(inputs[3][1]).toEqual({ compactionId: 'strata:c1', turn: 4 });
    // range0：topic 标题行进入两处；索引行后缀只进检查点、summary 保持纯模型文本
    expect(inputs[6][1].content).toEqual([{ type: 'text', text: cp0 }]);
    expect(inputs[5][1].summary).toEqual([{ type: 'text', text: `# Done topic\n\n${'s'.repeat(200)}` }]);

    // 基线不在工具层回写：runtime 同一对象、baseline 不变（投影 counts + 次步 decide 消费）
    expect(store.get('sess-1')).toBe(baselineBefore);
    expect(store.get('sess-1')?.stepBaselineTokens).toBe(12345);
  });

  it('回执 historyRefs 与落盘检查点索引行同源（按 compactionId 对齐，不按落盘位置）', async () => {
    const adapter = new FakeAdapter();
    adapter.snapshots = [cleanSnap(), postSnap()];
    const { tool } = makeTool(adapter);
    const value = await run(tool, { ranges: TWO_RANGES });
    expect(value.ok).toBe(true);

    const inputs = adapter.appendCalls[0] as Array<[string, any, any?]>;
    const checkpointTextByCid = new Map<string, string>();
    const summaryTextByCid = new Map<string, string>();
    for (const [type, data] of inputs) {
      if (type === 'user/message') checkpointTextByCid.set(String(data.source.compactionId), data.content[0].text);
      if (type === 'compaction/summary') summaryTextByCid.set(String(data.compactionId), data.summary[0].text);
    }
    for (const r of value.results ?? []) {
      const expectedSuffix = `[originals: ${formatHistoryRefs(r.historyRefs)} · context_retrieve]`;
      expect(checkpointTextByCid.get(r.compactionId)?.endsWith(expectedSuffix)).toBe(true);
      expect(summaryTextByCid.get(r.compactionId)).not.toContain('[originals:');
    }
  });

  it('警告-only：ok=true 且回执透出 SUMMARY_LONGER_THAN_SOURCE（rangeIndex+code），net 不钳位', async () => {
    const adapter = new FakeAdapter();
    const post = makeSnap([
      { kind: 'checkpoint', seqs: [203], tokens: 125 },
      { kind: 'assistant', seqs: [2, 3] },
      { kind: 'user', seqs: [4] },
      { kind: 'assistant', seqs: [5] },
      { kind: 'user', seqs: [6] },
    ]);
    adapter.snapshots = [cleanSnap(), post];
    const { tool } = makeTool(adapter);
    const value = await run(tool, {
      ranges: [{ fromBlock: 'b0', toBlock: 'b0', summary: 's'.repeat(500) }],
    });
    expect(value.ok).toBe(true);
    expect(value.warnings).toHaveLength(1);
    expect(value.warnings[0]).toMatchObject({
      rangeIndex: 0,
      gate: 'summary-quality',
      code: 'SUMMARY_LONGER_THAN_SOURCE',
    });
    expect(value.text).toContain('SUMMARY_LONGER_THAN_SOURCE');
    const cpWarn = `${'s'.repeat(500)}\n\n[originals: h0 · context_retrieve]`;
    expect(value.results?.[0]).toMatchObject({
      grossTokens: 100,
      summaryTokens: estimateNodeTokens(cpWarn), // 计检查点实文；摘要下限警告仍只判模型摘要 500 字
      netTokens: 100 - estimateNodeTokens(cpWarn),
      historyRefs: ['h0'],
    });
  });

  it('近失摘要（0.65 警告带内）成功：回执 warnings 含 SUMMARY_NEAR_FLOOR，summaryChars/summaryFloorChars 按 trim 长与函数值', async () => {
    // 本夹具 b0=100tok → floor=50；40 字比值 0.8 ∈ [0.65,1) 警告带放行
    // （简报原「0.6 倍」构造在 0.65 定格下属硬拒区，故按 controller 锚点折算为带内值并登记翻面）。
    const adapter = new FakeAdapter();
    const post = makeSnap([
      { kind: 'checkpoint', seqs: [203], tokens: 20 },
      { kind: 'assistant', seqs: [2, 3] },
      { kind: 'user', seqs: [4] },
      { kind: 'assistant', seqs: [5] },
      { kind: 'user', seqs: [6] },
    ]);
    adapter.snapshots = [cleanSnap(), post];
    const { tool } = makeTool(adapter);
    const value = await run(tool, {
      ranges: [{ fromBlock: 'b0', toBlock: 'b0', summary: `  ${'s'.repeat(40)}  ` }],
    });
    expect(value.ok).toBe(true);
    expect(adapter.appendCalls).toHaveLength(1);
    expect(value.warnings).toHaveLength(1);
    expect(value.warnings[0]).toMatchObject({ rangeIndex: 0, gate: 'summary-quality', code: 'SUMMARY_NEAR_FLOOR' });
    expect(value.text).toContain('SUMMARY_NEAR_FLOOR');
    expect(value.results?.[0]).toMatchObject({
      grossTokens: 100,
      summaryChars: 40, // trim 后长（两侧空格不计）
      summaryFloorChars: summaryFloorCharsFromTypes(100),
    });
  });

  it('落盘后重取快照失败：仍成功，新块号降级 null', async () => {
    const adapter = new FakeAdapter();
    adapter.snapshots = [
      cleanSnap(),
      { ok: false, code: 'PROJECTION_READ_FAILED', detail: 'boom', retryable: true },
    ];
    const { tool } = makeTool(adapter);
    const value = await run(tool, { ranges: [{ fromBlock: 'b0', toBlock: 'b1', summary: 's'.repeat(200) }] });
    expect(value.ok).toBe(true);
    expect(value.results?.[0].newBlockId).toBeNull();
    expect(value.results?.[0].compactionId).toBe('strata:c1');
  });

  it('落盘后快照畸形（含 null 块）：新块号定位降级 null，已落盘成功不推翻、不回滚', async () => {
    const adapter = new FakeAdapter();
    const malformedPost = {
      ...postSnap(),
      surfaceBlocks: [
        null,
        { id: 'b1', kind: 'checkpoint', seqs: [203], tokens: 50, tier: 0 },
      ],
    } as unknown as Snapshot;
    adapter.snapshots = [cleanSnap(), malformedPost];
    const { tool } = makeTool(adapter);
    const value = await run(tool, { ranges: [{ fromBlock: 'b0', toBlock: 'b1', summary: 's'.repeat(200) }] });
    // findNewBlockId 在 null 块上抛错也只降级该区间新块号；整批仍成功、落盘不回滚
    expect(value.ok).toBe(true);
    expect(value.code).toBeUndefined();
    expect(adapter.appendCalls).toHaveLength(1);
    expect(value.results?.[0].newBlockId).toBeNull();
    expect(value.results?.[0].compactionId).toBe('strata:c1');
  });
});

describe('整批拒绝（零落盘 + warnings 不丢）', () => {
  it('任一区间被拒：整批不落盘（appendBatch 零调用），failures 全报', async () => {
    const adapter = new FakeAdapter();
    adapter.snapshots = [cleanSnap()];
    const { tool } = makeTool(adapter);
    const value = await run(tool, {
      ranges: [
        { fromBlock: 'b0', toBlock: 'b1', summary: 's'.repeat(200) },
        { fromBlock: 'b2', toBlock: 'b2', summary: 'short' },
      ],
    });
    expect(value.ok).toBe(false);
    expect(value.visible).toBe(true);
    expect(value.failures?.some((f) => f.rangeIndex === 1 && f.code === 'SUMMARY_TOO_SHORT')).toBe(true);
    expect(value.text).toContain('SUMMARY_TOO_SHORT');
    expect(adapter.appendCalls).toHaveLength(0);
    // 整批拒绝：无成功回执字段泄漏（含新 historyRefs 不出现）
    expect(value.results).toBeUndefined();
    expect(value.text).not.toContain('originals');
  });

  it('失败侧 warnings 不丢弃：长摘要警告随整批失败回执透出', async () => {
    const adapter = new FakeAdapter();
    adapter.snapshots = [cleanSnap()];
    const { tool } = makeTool(adapter);
    const value = await run(tool, {
      ranges: [
        { fromBlock: 'b0', toBlock: 'b0', summary: 's'.repeat(500) },
        { fromBlock: 'b99', toBlock: 'b99', summary: 't'.repeat(200) },
      ],
    });
    expect(value.ok).toBe(false);
    expect(value.warnings).toHaveLength(1);
    expect(value.warnings[0]).toMatchObject({ rangeIndex: 0, code: 'SUMMARY_LONGER_THAN_SOURCE' });
    expect(value.text).toContain('SUMMARY_LONGER_THAN_SOURCE');
    expect(adapter.appendCalls).toHaveLength(0);
  });

  it('同批第二次调用（落盘后收缩块表）→ 引用新鲜度门 STALE_REF 附新鲜块表', async () => {
    const adapter = new FakeAdapter();
    adapter.snapshots = [cleanSnap(), postSnap(), postSnap()];
    const { tool } = makeTool(adapter);
    const first = await run(tool, { ranges: TWO_RANGES });
    expect(first.ok).toBe(true);
    const second = await run(tool, { ranges: TWO_RANGES });
    expect(second.ok).toBe(false);
    const stale = second.failures?.find((f) => f.code === 'STALE_REF');
    expect(stale).toBeDefined();
    expect(stale?.detail).toContain('b0:checkpoint');
    expect(second.text).toContain('STALE_REF');
    expect(adapter.appendCalls).toHaveLength(1); // 第二次零新增落盘
  });

  it('route 双缺失：门过后 NO_ROUTE 整批拒（retryable=false），warning 随行', async () => {
    const adapter = new FakeAdapter();
    adapter.snapshots = [makeSnap([
      { kind: 'user', seqs: [1] },
      { kind: 'assistant', seqs: [2, 3] },
      { kind: 'user', seqs: [4] },
      { kind: 'assistant', seqs: [5] },
      { kind: 'user', seqs: [6] },
    ], { route: null })];
    const { tool } = makeTool(adapter);
    const value = await run(tool, {
      ranges: [{ fromBlock: 'b0', toBlock: 'b0', summary: 's'.repeat(500) }],
    });
    expect(value.ok).toBe(false);
    expect(value.code).toBe('NO_ROUTE');
    expect(value.retryable).toBe(false);
    expect(value.warnings[0]?.code).toBe('SUMMARY_LONGER_THAN_SOURCE');
    expect(adapter.appendCalls).toHaveLength(0);
  });

  it('appendBatch 锁门失败透传码，warnings 不丢弃', async () => {
    const adapter = new FakeAdapter();
    adapter.snapshots = [cleanSnap()];
    adapter.appendResult = { ok: false, code: 'LOCKED', detail: 'compaction x in flight (seq 9)', retryable: true };
    const { tool } = makeTool(adapter);
    const value = await run(tool, {
      ranges: [{ fromBlock: 'b0', toBlock: 'b0', summary: 's'.repeat(500) }],
    });
    expect(value.ok).toBe(false);
    expect(value.code).toBe('LOCKED');
    expect(value.retryable).toBe(true);
    expect(value.warnings[0]?.code).toBe('SUMMARY_LONGER_THAN_SOURCE');
    expect(adapter.appendCalls).toHaveLength(1);
  });

  it('取快照失败透传结构化码，零落盘', async () => {
    const adapter = new FakeAdapter();
    adapter.snapshots = [{ ok: false, code: 'PROJECTION_NOT_REGISTERED', detail: 'not registered', retryable: true }];
    const { tool } = makeTool(adapter);
    const value = await run(tool, { ranges: [{ fromBlock: 'b0', toBlock: 'b1', summary: 's'.repeat(200) }] });
    expect(value.ok).toBe(false);
    expect(value.code).toBe('PROJECTION_NOT_REGISTERED');
    expect(adapter.appendCalls).toHaveLength(0);
  });
});

describe('入口层结构化兜底（入参形态 / 会话面）', () => {
  it('非边缘平衡门抛错穿透 runGates（损坏快照）→ COMPRESS_INTERNAL_ERROR 结构化回执，不抛裸异常', async () => {
    const adapter = new FakeAdapter();
    const broken = {
      generation: 0,
      surfaceBlocks: [null],
      historyBlocks: [],
      bridge: new Map(),
      meter: { stepTokens: mintStepTokens(0) },
      lock: {},
      openTurn: null,
      counts: { modelStepsCompleted: 0, compressCompleted: 0, nativeCompressCompleted: 0, toolCalls: {} },
      compressTransactions: [],
      route: { provider: 'p', model: 'm' },
    } as unknown as Snapshot;
    adapter.snapshots = [broken];
    const { tool } = makeTool(adapter);
    const value = await run(tool, { ranges: [{ fromBlock: 'b0', toBlock: 'b0', summary: 's'.repeat(200) }] });
    expect(value.ok).toBe(false);
    expect(value.code).toBe(COMPRESS_INTERNAL_ERROR_CODE);
    expect(value.code).toBe('COMPRESS_INTERNAL_ERROR');
    expect(value.retryable).toBe(false);
    expect(value.detail).toContain('id');
    expect(adapter.appendCalls).toHaveLength(0);
  });

  it('ranges 缺失/非数组/空 → INVALID_RANGES（retryable=true），零落盘', async () => {
    for (const args of [{}, { ranges: [] }, { ranges: 'b0..b1' }, { ranges: [null] }]) {
      const adapter = new FakeAdapter();
      adapter.snapshots = [cleanSnap()];
      const { tool } = makeTool(adapter);
      const value = await run(tool, args);
      expect(value.ok).toBe(false);
      expect(value.code).toBe('INVALID_RANGES');
      expect(value.retryable).toBe(true);
      expect(adapter.appendCalls).toHaveLength(0);
    }
  });

  it('无 session → NO_SESSION（retryable=false），不取快照不落盘', async () => {
    const adapter = new FakeAdapter();
    adapter.snapshots = [cleanSnap()];
    const { tool } = makeTool(adapter);
    const value = (await tool.execute({ ranges: TWO_RANGES }, {})) as ContextCompressValue;
    expect(value.ok).toBe(false);
    expect(value.code).toBe('NO_SESSION');
    expect(value.retryable).toBe(false);
    expect(value.warnings).toEqual([]);
    expect(adapter.getSnapshotCalls).toBe(0);
    expect(adapter.appendCalls).toHaveLength(0);
  });

  it('subagent 标记会话走正常路径 → ok（结构修复翻面：无子会话防御拒）', async () => {
    const adapter = new FakeAdapter();
    adapter.snapshots = [cleanSnap(), postSnap()];
    const { tool } = makeTool(adapter);
    const subSession = { id: 'sess-1', header: { origin: 'subagent', delegationDepth: 1 } } as any;
    const subExec = { agent: { session: subSession, options: { provider: 'agent-prov', model: 'agent-model' } }, session: subSession };
    const value = (await tool.execute({ ranges: TWO_RANGES }, subExec)) as ContextCompressValue;
    expect(value.ok).toBe(true);
    expect(value.visible).toBe(true);
    expect(adapter.appendCalls).toHaveLength(1);
  });
});

describe('同装双压（拒执行提示定案）', () => {
  it('selector pruner 在场：快照前拒执行 SELECTOR_PRUNER_PRESENT（retryable=false），零落盘', async () => {
    const adapter = new FakeAdapter();
    adapter.selectorPresent = true;
    adapter.snapshots = [cleanSnap()];
    const { tool } = makeTool(adapter);
    const value = await run(tool, { ranges: TWO_RANGES });
    expect(value.ok).toBe(false);
    expect(value.code).toBe(SELECTOR_PRUNER_PRESENT_CODE);
    expect(value.code).toBe('SELECTOR_PRUNER_PRESENT');
    expect(value.retryable).toBe(false);
    expect(value.text).toContain(SELECTOR_PRUNER_TOOL_NAME);
    expect(adapter.getSnapshotCalls).toBe(0);
    expect(adapter.appendCalls).toHaveLength(0);
  });

  it('adapter 信号面：按 agent 工具声明集检出 context_compression_retrieve；global 面补检；缺配 fail-open', () => {
    const agent = { id: 'agent-1' };
    // 0.3.0-rc.1：信号面走 getAll(agent)（definitions 已移除），桩同口径。
    const withTool = new HostAdapter({
      agents: { get: (id: string) => (id === 'sess-1' ? agent : undefined) },
      tools: { getAll: (a: unknown) => (a === agent ? [{ name: 'context_compression_retrieve' }] : []) },
    } as any);
    expect(withTool.isSelectorPrunerPresent({ id: 'sess-1' } as any)).toBe(true);

    const otherTools = new HostAdapter({
      agents: { get: () => agent },
      tools: { getAll: () => [{ name: 'context_status' }] },
    } as any);
    expect(otherTools.isSelectorPrunerPresent({ id: 'sess-1' } as any)).toBe(false);

    const globalOnly = new HostAdapter({
      agents: { get: () => agent },
      tools: { getAll: (a: unknown) => (a === undefined ? [{ name: SELECTOR_PRUNER_TOOL_NAME }] : []) },
    } as any);
    expect(globalOnly.isSelectorPrunerPresent({ id: 'sess-1' } as any)).toBe(true);

    const noToolsService = new HostAdapter({ agents: { get: () => agent } } as any);
    expect(noToolsService.isSelectorPrunerPresent({ id: 'sess-1' } as any)).toBe(false);

    const throwing = new HostAdapter({
      agents: { get: () => agent },
      tools: {
        getAll: () => {
          throw new Error('registry down');
        },
      },
    } as any);
    expect(throwing.isSelectorPrunerPresent({ id: 'sess-1' } as any)).toBe(false);
  });
});

describe('回执回显块身份（压前快照解析）', () => {
  it('成功回执逐范围带 identity/compressedBlockIds，文本回显身份且保留落盘后新块号', async () => {
    const adapter = new FakeAdapter();
    adapter.snapshots = [cleanSnap(), postSnap()];
    const { tool } = makeTool(adapter);
    const value = await run(tool, { ranges: TWO_RANGES });
    expect(value.ok).toBe(true);

    // range0 = b0(user seq1) + b1(assistant seq2,3) → 身份三元组按 seq 并集与块数
    expect(value.results?.[0].identity).toBe('b0..b1(span 1..3 nodes=3, 200 tokens, 2 blocks)');
    expect(value.results?.[0].compressedBlockIds).toEqual(['b0', 'b1']);
    expect(value.results?.[1].identity).toBe('b2..b3(span 4..5 nodes=2, 200 tokens, 2 blocks)');
    expect(value.results?.[1].compressedBlockIds).toEqual(['b2', 'b3']);

    // 新块号（落盘后）在前、身份（压前）在后：压错块时两者不一致即可见
    expect(value.text).toContain('-> b0 compaction strata:c2');
    expect(value.text).toContain('· compressed b0..b1(span 1..3 nodes=3, 200 tokens, 2 blocks)');
    expect(value.text).toContain('· compressed b2..b3(span 4..5 nodes=2, 200 tokens, 2 blocks)');
  });

  it('schema 声明 expectSeq / force 且非必填；描述说明身份校验与两级保护', () => {
    const { tool } = makeTool(new FakeAdapter());
    const schema = tool.parameters as any;
    const props = schema.properties.ranges.items.properties;
    expect(props.expectSeq).toMatchObject({ type: 'integer' });
    expect(props.force).toMatchObject({ type: 'boolean' });
    expect(schema.properties.ranges.items.required).toEqual(['fromBlock', 'toBlock', 'summary']);
    expect(tool.description).toContain('expectSeq');
    expect(tool.description).toContain('force');
    expect(tool.description).toContain('RANGE_IDENTITY_MISMATCH');
    expect(tool.description).toContain('HARD_PROTECTED');
  });
});
