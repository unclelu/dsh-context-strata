/**
 * 红测 — 纯事务构建器。
 *
 * 锁定定案：
 * - id 只经注入工厂（唯一铸造出口仍是 adapter `mintStrataCompactionId`，编排层绑定；
 *   txbuilder 本身纯函数、零熵、零宿主 import）；
 * - 双区间按落盘序**倒序**产出（后区间先落盘，前区间 replace 不移位后区间 span）；
 * - 四连形状逐字段：start{compactionId,turn} / summary{+shadowedRange,shadowedSeqs,
 *   shadowedTokenCount,provider,model} / checkpoint{content,sourceEventSeqs 全覆盖,
 *   surfaceOp replace} / end 同 start；无 rawOutput/llmStreamCall；
 * - `sourceEventSeqs` 定案 **shadowed-only**（= span 全节点 seq 字面；
 *   纯构建无宿主 base-seq 面，原生拼法需预测未落盘批内 seq）；
 * - topic 标题行定案：`# {topic.trim()}\n\n{summary}`（空白 topic 不加行；summary
 *   原样保留）构成纯模型摘要，只入 `compaction/summary` 事件；检查点 content =
 *   纯摘要 + 插件索引行后缀（双文本分流；
 *   retrieval-index-contract 已证宿主整批接受异文）；
 * - 取回定位索引：`historyBlockIds` = 快照桥对 span 的并集（history 序、去重精确
 *   集合）；显示按连续段分组（单块 hN / 连续段 hX..hY / 多段逗号连）；空桥降级
 *   不附行、事务照常落盘；
 * - `turn` = 快照 openTurn（两轮间 null）；`shadowedTokenCount` = span 块 tokens 和
 *   （gross 口径）；summaryTokens = 核心 `estimateNodeTokens(检查点实际文本)`
 *   （含索引行；摘要下限门仍只判模型入参摘要，刻意不同源），
 *   net = gross − summaryTokens（不钳位，摘要长于源时可为负）；
 * - route 双缺失（快照无 route 或 provider/model 空白）→ 纯构建前置抛
 *   `TxBuildError{NO_ROUTE, retryable:false}`，工厂不被调用（不铸无主 id）。
 */
import { describe, expect, it } from 'vitest';
import {
  TxBuildError,
  buildLifecycleTransactions,
  buildTransactions,
  formatHistoryRefs,
  historyIdsForSpan,
  meterTransaction,
  stripRetrievalIndexSuffix,
  type LifecycleTxItem,
  type TransactionPayload,
} from '../../src/core/txbuilder.js';
import { estimateNodeTokens } from '../../src/core/projection.js';
import type {
  BlockKind,
  CompressRangeInput,
  Snapshot,
  SnapshotRoute,
  SurfaceBlockId,
} from '../../src/core/types.js';
import { mintStepTokens } from '../../src/core/types.js';

const bid = (n: number): SurfaceBlockId => `b${n}` as SurfaceBlockId;

interface SnapOpts {
  openTurn?: number | null;
  route?: SnapshotRoute;
  /** 覆盖 history 块 id 列表（缺省与 surface 块 1:1 的 h0..hN）。 */
  historyIds?: string[];
  /** 覆盖桥（缺省 1:1）；键为 surface 块 id，值为其命中的 history id 列表。 */
  bridge?: ReadonlyMap<string, readonly string[]>;
}

function makeSnap(opts: SnapOpts = {}): Snapshot {
  const specs: Array<{ kind: BlockKind; seqs: number[]; tokens: number }> = [
    { kind: 'user', seqs: [10], tokens: 120 },
    { kind: 'assistant', seqs: [11, 12], tokens: 180 },
    { kind: 'user', seqs: [13], tokens: 90 },
    { kind: 'assistant', seqs: [14], tokens: 110 },
    { kind: 'user', seqs: [15], tokens: 100 },
    { kind: 'assistant', seqs: [16, 17], tokens: 200 },
    { kind: 'user', seqs: [18], tokens: 80 },
  ];
  const surfaceBlocks = specs.map((s, i) => ({
    id: bid(i),
    kind: s.kind,
    seqs: [...s.seqs],
    tokens: s.tokens,
    tier: 0,
  }));
  const historyBlocks = (opts.historyIds ?? specs.map((_, i) => `h${i}`)).map((id, i) => ({
    id: id as `h${number}`,
    kind: specs[i]?.kind ?? 'user',
    seqs: specs[i] ? [...specs[i].seqs] : [],
    tokens: specs[i]?.tokens ?? 100,
    tier: 0,
    shadowed: false,
  }));
  return {
    generation: 0,
    surfaceBlocks,
    historyBlocks,
    bridge: opts.bridge
      ? new Map([...opts.bridge.entries()].map(([k, v]) => [k as SurfaceBlockId, v.map((x) => x as `h${number}`)]))
      : new Map(surfaceBlocks.map((b, i) => [b.id, [historyBlocks[i].id]])),
    meter: { stepTokens: mintStepTokens(specs.reduce((sum, s) => sum + s.tokens, 0)) },
    lock: {},
    openTurn: opts.openTurn === undefined ? 7 : opts.openTurn,
    counts: { modelStepsCompleted: 0, compressCompleted: 0, nativeCompressCompleted: 0, toolCalls: {} },
    compressTransactions: [],
    ...(opts.route !== undefined ? { route: opts.route } : { route: { provider: 'prov-x', model: 'model-y' } }),
  };
}

const ROUTE = { provider: 'prov-x', model: 'model-y' };

function mintFactory(): { mint: () => string; calls: () => number } {
  let n = 0;
  return { mint: () => `strata:tx-${++n}`, calls: () => n };
}

const range = (from: string, to: string, summary: string, topic?: string): CompressRangeInput => ({
  fromBlock: from as SurfaceBlockId,
  toBlock: to as SurfaceBlockId,
  ...(topic !== undefined ? { topic } : {}),
  summary,
});

describe('buildTransactions 四连形状（双区间倒序落盘）', () => {
  it('双区间：倒序产出、逐字段四连、计量 gross/net、topic 标题行', () => {
    const snap = makeSnap();
    const ranges: CompressRangeInput[] = [
      range('b0', 'b2', 'A'.repeat(80), ' Alpha '),
      range('b3', 'b5', 'B'.repeat(64)),
    ];
    const { mint, calls } = mintFactory();
    const payloads = buildTransactions(snap, ranges, { mintCompactionId: mint });

    // 落盘序倒序：后区间（rangeIndex 1）先产出；工厂按倒序铸 id
    expect(payloads.map((p) => p.rangeIndex)).toEqual([1, 0]);
    expect(calls()).toBe(2);
    expect(payloads[0].compactionId).toBe('strata:tx-1');
    expect(payloads[1].compactionId).toBe('strata:tx-2');
    // 入参不被原地排序/改写（纯函数）
    expect(ranges.map((r) => r.fromBlock)).toEqual(['b0', 'b3']);

    const byIndex = new Map(payloads.map((p) => [p.rangeIndex, p] as const));
    const p0 = byIndex.get(0) as TransactionPayload;
    const p1 = byIndex.get(1) as TransactionPayload;

    // ---- range 1：b3..b5，seqs [14,15,16,17]，tokens 110+100+200=410
    expect(p1.fromBlock).toBe('b3');
    expect(p1.toBlock).toBe('b5');
    expect(p1.turn).toBe(7);
    expect(p1.shadowedSeqs).toEqual([14, 15, 16, 17]);
    expect(p1.shadowedTokenCount).toBe(410);
    expect(p1.grossTokens).toBe(410);
    const cp1 = `${'B'.repeat(64)}\n\n[originals: h3..h5 · context_retrieve]`;
    expect(p1.summaryTokens).toBe(estimateNodeTokens(cp1)); // 计检查点实文（含索引行）
    expect(p1.netTokens).toBe(410 - estimateNodeTokens(cp1));
    expect(p1.historyBlockIds).toEqual(['h3', 'h4', 'h5']);
    expect(p1.events.start).toEqual({ compactionId: 'strata:tx-1', turn: 7 });
    expect(p1.events.end).toEqual({ compactionId: 'strata:tx-1', turn: 7 });
    expect(p1.events.summary).toEqual({
      compactionId: 'strata:tx-1',
      summary: [{ type: 'text', text: 'B'.repeat(64) }],
      shadowedRange: { start: 14, end: 17 },
      shadowedSeqs: [14, 15, 16, 17],
      shadowedTokenCount: 410,
      provider: ROUTE.provider,
      model: ROUTE.model,
    });
    expect(p1.events.checkpoint).toEqual({
      content: [{ type: 'text', text: cp1 }],
      sourceEventSeqs: [14, 15, 16, 17],
      surfaceOp: { op: 'replace', startSeq: 14, endSeq: 17 },
    });
    expect(p1.events.summary).not.toHaveProperty('rawOutput');
    expect(p1.events.summary).not.toHaveProperty('llmStreamCall');

    // ---- range 0：b0..b2，seqs [10..13]，tokens 120+180+90=390；topic 标题行
    const text0 = `# Alpha\n\n${'A'.repeat(80)}`;
    const cp0 = `${text0}\n\n[originals: h0..h2 · context_retrieve]`;
    expect(p0.turn).toBe(7);
    expect(p0.shadowedTokenCount).toBe(390);
    expect(p0.grossTokens).toBe(390);
    expect(p0.summaryTokens).toBe(estimateNodeTokens(cp0));
    expect(p0.netTokens).toBe(390 - estimateNodeTokens(cp0));
    expect(p0.historyBlockIds).toEqual(['h0', 'h1', 'h2']);
    // 分流：summary 事件纯模型摘要（带 topic 标题行、无后缀）；检查点加索引行后缀
    expect(p0.events.summary.summary).toEqual([{ type: 'text', text: text0 }]);
    expect(p0.events.checkpoint.content).toEqual([{ type: 'text', text: cp0 }]);
    expect(p0.events.checkpoint.sourceEventSeqs).toEqual([10, 11, 12, 13]);
    expect(p0.events.checkpoint.surfaceOp).toEqual({ op: 'replace', startSeq: 10, endSeq: 13 });
    expect(p0.events.summary.shadowedRange).toEqual({ start: 10, end: 13 });
    // summary 与 checkpoint 内容是等值独立拷贝（宿主 createUserMessage 深冻结 content，
    // 同引用会冻住 summary 载荷，harness buildFourConnected distinct copy 定案同口径）
    expect(p0.events.summary.summary).not.toBe(p0.events.checkpoint.content);
    expect(p0.events.summary.summary[0]).not.toBe(p0.events.checkpoint.content[0]);
  });

  it('载荷数组为拷贝：改动载荷不回写快照块 seqs', () => {
    const snap = makeSnap();
    const { mint } = mintFactory();
    const payloads = buildTransactions(snap, [range('b0', 'b1', 'S'.repeat(60))], { mintCompactionId: mint });
    payloads[0].shadowedSeqs.push(999);
    payloads[0].events.checkpoint.sourceEventSeqs.push(999);
    expect(snap.surfaceBlocks[0].seqs).toEqual([10]);
    expect(snap.surfaceBlocks[1].seqs).toEqual([11, 12]);
  });

  it('空白 topic 不加标题行；topic 缺省与摘要原样', () => {
    const snap = makeSnap();
    const { mint } = mintFactory();
    const payloads = buildTransactions(
      snap,
      [range('b0', 'b0', ' keep spaces ', '   '), range('b1', 'b2', 'plain')],
      { mintCompactionId: mint },
    );
    const byIndex = new Map(payloads.map((p) => [p.rangeIndex, p] as const));
    const pA = byIndex.get(0) as TransactionPayload;
    const pB = byIndex.get(1) as TransactionPayload;
    expect(pA.events.summary.summary).toEqual([{ type: 'text', text: ' keep spaces ' }]);
    expect(pA.events.checkpoint.content).toEqual([
      { type: 'text', text: ' keep spaces \n\n[originals: h0 · context_retrieve]' },
    ]);
    expect(pB.events.summary.summary).toEqual([{ type: 'text', text: 'plain' }]);
    expect(pB.events.checkpoint.content).toEqual([
      { type: 'text', text: 'plain\n\n[originals: h1..h2 · context_retrieve]' },
    ]);
  });

  it('两轮间（openTurn=null）：start/end turn 皆 null', () => {
    const snap = makeSnap({ openTurn: null });
    const { mint } = mintFactory();
    const [p] = buildTransactions(snap, [range('b0', 'b1', 'S'.repeat(60))], { mintCompactionId: mint });
    expect(p.turn).toBeNull();
    expect(p.events.start.turn).toBeNull();
    expect(p.events.end.turn).toBeNull();
  });

  it('单区间正常构建（下标 0，工厂调用一次）', () => {
    const snap = makeSnap();
    const { mint, calls } = mintFactory();
    const payloads = buildTransactions(snap, [range('b4', 'b5', 'S'.repeat(60))], { mintCompactionId: mint });
    expect(payloads).toHaveLength(1);
    expect(payloads[0].rangeIndex).toBe(0);
    expect(calls()).toBe(1);
  });

  it('入参本身逆 surface 序：仍按 fromIndex 降序落盘（非简单逆转入参数组）', () => {
    const snap = makeSnap();
    const { mint } = mintFactory();
    // 入参已是后区间在前；简单逆转入参会得到升序——落盘序必须由 fromIndex 决定
    const payloads = buildTransactions(
      snap,
      [range('b3', 'b5', 'B'.repeat(64)), range('b0', 'b2', 'A'.repeat(80))],
      { mintCompactionId: mint },
    );
    expect(payloads.map((p) => p.rangeIndex)).toEqual([0, 1]);
    expect(payloads.map((p) => p.fromBlock)).toEqual(['b3', 'b0']);
    // fromIndex 大者先铸号（倒序落盘序），与入参下标无关
    expect(payloads[0].compactionId).toBe('strata:tx-1');
    expect(payloads[1].compactionId).toBe('strata:tx-2');
  });
});

describe('取回定位索引（historyBlockIds 派生与显示格式）', () => {
  it('formatHistoryRefs：分组、单块、无序去重与空集', () => {
    const h = (...ns: number[]) => ns.map((n) => `h${n}` as `h${number}`);
    expect(formatHistoryRefs([])).toBe('');
    expect(formatHistoryRefs(h(5))).toBe('h5');
    expect(formatHistoryRefs(h(0, 1, 2))).toBe('h0..h2');
    expect(formatHistoryRefs(h(0, 2, 3, 5))).toBe('h0, h2..h3, h5');
    // 无序 + 重复输入防御性规整（真值排序在 historyIdsForSpan，显示层再保险）
    expect(formatHistoryRefs(h(3, 0, 2, 2))).toBe('h0, h2..h3');
  });

  it('多段精确集合：间隔块不被范围吞入，集合与显示双真值', () => {
    const snap = makeSnap({
      historyIds: ['h0', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'],
      bridge: new Map<string, readonly string[]>([
        ['b0', ['h0']],
        ['b1', ['h2']],
        ['b2', ['h3', 'h5']],
      ]),
    });
    const { mint } = mintFactory();
    const [p] = buildTransactions(snap, [range('b0', 'b2', 'S'.repeat(60))], { mintCompactionId: mint });
    expect(p.historyBlockIds).toEqual(['h0', 'h2', 'h3', 'h5']);
    expect(p.events.checkpoint.content).toEqual([
      { type: 'text', text: `${'S'.repeat(60)}\n\n[originals: h0, h2..h3, h5 · context_retrieve]` },
    ]);
    expect(p.events.summary.summary).toEqual([{ type: 'text', text: 'S'.repeat(60) }]);
    // historyIdsForSpan 直测与载荷同源
    expect(historyIdsForSpan(snap, snap.surfaceBlocks.slice(0, 3))).toEqual(['h0', 'h2', 'h3', 'h5']);
  });

  it('含既有检查点块再压：集合含其自身 hN，新文本仅一条新索引行', () => {
    const snap = makeSnap();
    snap.surfaceBlocks[2] = { ...snap.surfaceBlocks[2], kind: 'checkpoint' as BlockKind };
    const { mint } = mintFactory();
    const [p] = buildTransactions(snap, [range('b1', 'b3', 'again '.repeat(10))], { mintCompactionId: mint });
    expect(p.historyBlockIds).toEqual(['h1', 'h2', 'h3']);
    const cpText = p.events.checkpoint.content[0].text;
    expect(cpText.match(/\[originals:/g)).toHaveLength(1);
    expect(cpText.endsWith('[originals: h1..h3 · context_retrieve]')).toBe(true);
  });

  it('空桥降级：无后缀、计量按纯摘要、事务照常产出不抛错', () => {
    const snap = makeSnap();
    snap.bridge = new Map();
    const { mint } = mintFactory();
    const [p] = buildTransactions(snap, [range('b0', 'b2', 'S'.repeat(60))], { mintCompactionId: mint });
    expect(p.historyBlockIds).toEqual([]);
    expect(p.events.checkpoint.content).toEqual(p.events.summary.summary);
    expect(p.events.checkpoint.content).toEqual([{ type: 'text', text: 'S'.repeat(60) }]);
    expect(p.summaryTokens).toBe(estimateNodeTokens('S'.repeat(60)));
  });

  it('计量含后缀：summaryTokens 按检查点实文计、大于纯摘要口径', () => {
    const snap = makeSnap();
    const { mint } = mintFactory();
    const [p] = buildTransactions(snap, [range('b0', 'b1', 'S'.repeat(60))], { mintCompactionId: mint });
    const cpText = p.events.checkpoint.content[0].text;
    expect(p.summaryTokens).toBe(estimateNodeTokens(cpText));
    expect(p.summaryTokens).toBeGreaterThan(estimateNodeTokens('S'.repeat(60)));
    expect(p.netTokens).toBe(p.grossTokens - p.summaryTokens);
  });
});

describe('buildTransactions 前置条件（route / 区间可解析）', () => {
  it('快照无 route：抛 TxBuildError NO_ROUTE（retryable=false），工厂零调用', () => {
    const snap = makeSnap();
    delete snap.route;
    const { mint, calls } = mintFactory();
    let err: unknown;
    try {
      buildTransactions(snap, [range('b0', 'b1', 'S'.repeat(60))], { mintCompactionId: mint });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(TxBuildError);
    expect((err as TxBuildError).code).toBe('NO_ROUTE');
    expect((err as TxBuildError).retryable).toBe(false);
    expect(calls()).toBe(0);
  });

  it('route 半缺失/空白：同样 NO_ROUTE', () => {
    const { mint, calls } = mintFactory();
    const half = makeSnap({ route: { provider: 'prov-x', model: '  ' } });
    expect(() => buildTransactions(half, [range('b0', 'b1', 'S'.repeat(60))], { mintCompactionId: mint }))
      .toThrowError(TxBuildError);
    try {
      buildTransactions(half, [range('b0', 'b1', 'S'.repeat(60))], { mintCompactionId: mint });
    } catch (e) {
      expect((e as TxBuildError).code).toBe('NO_ROUTE');
    }
    expect(calls()).toBe(0);
  });

  it('区间不可解析（块号不存在/inverted/空 span）：TxBuildError INVALID_RANGE（retryable=true），工厂零调用', () => {
    const snap = makeSnap();
    const { mint, calls } = mintFactory();
    const grab = (fn: () => unknown): TxBuildError => {
      try {
        fn();
      } catch (e) {
        return e as TxBuildError;
      }
      throw new Error('expected throw');
    };
    const e1 = grab(() => buildTransactions(snap, [range('b99', 'b99', 'S'.repeat(60))], { mintCompactionId: mint }));
    expect(e1).toBeInstanceOf(TxBuildError);
    expect(e1.code).toBe('INVALID_RANGE');
    expect(e1.retryable).toBe(true);
    const e2 = grab(() => buildTransactions(snap, [range('b2', 'b0', 'S'.repeat(60))], { mintCompactionId: mint }));
    expect(e2.code).toBe('INVALID_RANGE');
    // INVALID_RANGE 在任何铸号之前检出（前置条件全检后才进入倒序铸号循环）
    expect(calls()).toBe(0);
  });

  it('工厂返回空/非 string id：抛 INVALID_COMPACTION_ID（retryable=false）；第二区间空 id 整批原子抛错', () => {
    const snap = makeSnap();
    const grab = (fn: () => unknown): TxBuildError => {
      try {
        fn();
      } catch (e) {
        return e as TxBuildError;
      }
      throw new Error('expected throw');
    };

    // 倒序铸号：首铸（后区间 b3..b5）合法、次铸返回空 → 整批抛错，不返回部分载荷
    let n = 0;
    const mintSecondEmpty = (): string => {
      n += 1;
      return n === 2 ? '' : `strata:tx-${n}`;
    };
    const err = grab(() => buildTransactions(
      snap,
      [range('b0', 'b2', 'A'.repeat(80)), range('b3', 'b5', 'B'.repeat(64))],
      { mintCompactionId: mintSecondEmpty },
    ));
    expect(err).toBeInstanceOf(TxBuildError);
    expect(err.code).toBe('INVALID_COMPACTION_ID');
    expect(err.retryable).toBe(false);
    // 第一区间 id 已铸出（n=2）但整批在落盘前原子放弃：编排层据抛错不会调用 appendBatch
    expect(n).toBe(2);

    // 非 string 返回同样按 INVALID_COMPACTION_ID 拒
    const mintNumber = ((): string => 42 as unknown as string) as unknown as () => string;
    const err2 = grab(() => buildTransactions(
      snap,
      [range('b0', 'b1', 'S'.repeat(60))],
      { mintCompactionId: mintNumber },
    ));
    expect(err2.code).toBe('INVALID_COMPACTION_ID');
    expect(err2.retryable).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 索引后缀剥离单源
describe('stripRetrievalIndexSuffix（仅剥尾部恰一段索引行）', () => {
  it('格1 无后缀：原样返回', () => {
    expect(stripRetrievalIndexSuffix('plain summary')).toBe('plain summary');
    expect(stripRetrievalIndexSuffix('sum\n\n[other: h0 · context_retrieve]')).toBe(
      'sum\n\n[other: h0 · context_retrieve]',
    );
    expect(stripRetrievalIndexSuffix('')).toBe('');
  });

  it('格2 恰一段：剥除且正文逐字保持', () => {
    expect(stripRetrievalIndexSuffix('sum text\n\n[originals: h0..h2 · context_retrieve]')).toBe('sum text');
    expect(stripRetrievalIndexSuffix('sum\n\n[originals: h0, h2..h3, h5 · context_retrieve]')).toBe('sum');
  });

  it('格3 两段：只剥尾一段，首段保留', () => {
    const twice = 'sum\n\n[originals: h0 · context_retrieve]\n\n[originals: h1 · context_retrieve]';
    expect(stripRetrievalIndexSuffix(twice)).toBe('sum\n\n[originals: h0 · context_retrieve]');
  });

  it('格4 无 \\n\\n 前缀或非尾部形态：不剥', () => {
    expect(stripRetrievalIndexSuffix('sum [originals: h0 · context_retrieve]')).toBe(
      'sum [originals: h0 · context_retrieve]',
    );
    expect(stripRetrievalIndexSuffix('sum[originals: h0 · context_retrieve]')).toBe(
      'sum[originals: h0 · context_retrieve]',
    );
    // 索引形态不在文本尾部（其后还有正文）→ 锚尾不命中，不剥
    expect(stripRetrievalIndexSuffix('sum\n\n[originals: h0 · context_retrieve]\ntail')).toBe(
      'sum\n\n[originals: h0 · context_retrieve]\ntail',
    );
  });
});

// ---------------------------------------------------------------------------
// 单块生命周期事务构建原语
describe('buildLifecycleTransactions（单块四连与倒序落盘）', () => {
  const item = (patch: Partial<LifecycleTxItem>): LifecycleTxItem => ({
    itemIndex: 0,
    action: 'retire',
    blockId: bid(1),
    summaryText: 'pointer summary',
    checkpointText: 'pointer summary\n\n[originals: h1 · context_retrieve]',
    historyBlockIds: ['h1' as `h${number}`],
    ...patch,
  });

  it('两项按 surface 位置倒序：靠后块先落盘先铸号，rangeIndex=itemIndex', () => {
    const snap = makeSnap();
    const { mint, calls } = mintFactory();
    const payloads = buildLifecycleTransactions(snap, [
      item({ itemIndex: 0, blockId: bid(1) }),
      item({ itemIndex: 1, action: 'restore', blockId: bid(4), historyBlockIds: ['h4' as `h${number}`] }),
    ], { mintCompactionId: mint });
    expect(payloads.map((p) => p.rangeIndex)).toEqual([1, 0]);
    expect(payloads.map((p) => p.fromBlock)).toEqual(['b4', 'b1']);
    expect(payloads[0].compactionId).toBe('strata:tx-1');
    expect(payloads[1].compactionId).toBe('strata:tx-2');
    expect(calls()).toBe(2);
  });

  it('四连形状逐字段：单块 seqs/span/tokens，summary 与 checkpoint 双文本分流', () => {
    const snap = makeSnap();
    const { mint } = mintFactory();
    const src = item({});
    const [p] = buildLifecycleTransactions(snap, [src], { mintCompactionId: mint });
    // b1：seqs [11,12]，tokens 180
    expect(p.rangeIndex).toBe(0);
    expect(p.fromBlock).toBe('b1');
    expect(p.toBlock).toBe('b1');
    expect(p.turn).toBe(7);
    expect(p.shadowedSeqs).toEqual([11, 12]);
    expect(p.shadowedTokenCount).toBe(180);
    expect(p.grossTokens).toBe(180);
    expect(p.summaryTokens).toBe(estimateNodeTokens(src.checkpointText));
    expect(p.netTokens).toBe(180 - estimateNodeTokens(src.checkpointText));
    expect(p.historyBlockIds).toEqual(['h1']);
    expect(p.events.start).toEqual({ compactionId: 'strata:tx-1', turn: 7 });
    expect(p.events.end).toEqual({ compactionId: 'strata:tx-1', turn: 7 });
    expect(p.events.summary).toEqual({
      compactionId: 'strata:tx-1',
      summary: [{ type: 'text', text: 'pointer summary' }],
      shadowedRange: { start: 11, end: 12 },
      shadowedSeqs: [11, 12],
      shadowedTokenCount: 180,
      provider: ROUTE.provider,
      model: ROUTE.model,
    });
    expect(p.events.checkpoint).toEqual({
      content: [{ type: 'text', text: src.checkpointText }],
      sourceEventSeqs: [11, 12],
      surfaceOp: { op: 'replace', startSeq: 11, endSeq: 12 },
    });
    // 拷贝纪律：改动载荷不回写快照块 seqs / 调用方 historyBlockIds
    p.shadowedSeqs.push(999);
    p.historyBlockIds.push('h9' as `h${number}`);
    expect(snap.surfaceBlocks[1].seqs).toEqual([11, 12]);
    expect(src.historyBlockIds).toEqual(['h1']);
    expect(p.events.summary.summary).not.toBe(p.events.checkpoint.content);
  });

  it('netTokens 不钳位：restore 长文本可为负（如实呈现）', () => {
    const snap = makeSnap();
    const { mint } = mintFactory();
    const long = 'x'.repeat(400);
    const [p] = buildLifecycleTransactions(snap, [
      item({ action: 'restore', blockId: bid(6), summaryText: long, checkpointText: long, historyBlockIds: [] }),
    ], { mintCompactionId: mint });
    // b6 tokens 80，est(long)=100 → net=-20
    expect(p.grossTokens).toBe(80);
    expect(p.summaryTokens).toBe(estimateNodeTokens(long));
    expect(p.netTokens).toBe(80 - estimateNodeTokens(long));
    expect(p.netTokens).toBeLessThan(0);
  });

  it('无 route 抛 NO_ROUTE（retryable=false）且工厂零调用', () => {
    const snap = makeSnap();
    delete snap.route;
    const { mint, calls } = mintFactory();
    let err: unknown;
    try {
      buildLifecycleTransactions(snap, [item({})], { mintCompactionId: mint });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(TxBuildError);
    expect((err as TxBuildError).code).toBe('NO_ROUTE');
    expect((err as TxBuildError).retryable).toBe(false);
    expect(calls()).toBe(0);
  });

  it('空 id 工厂抛 INVALID_COMPACTION_ID（retryable=false）', () => {
    const snap = makeSnap();
    let err: unknown;
    try {
      buildLifecycleTransactions(snap, [item({})], { mintCompactionId: () => '' });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(TxBuildError);
    expect((err as TxBuildError).code).toBe('INVALID_COMPACTION_ID');
    expect((err as TxBuildError).retryable).toBe(false);
  });

  it('blockId 不在快照中：INVALID_RANGE（retryable=true）且铸号前检出', () => {
    const snap = makeSnap();
    const { mint, calls } = mintFactory();
    let err: unknown;
    try {
      buildLifecycleTransactions(snap, [item({ blockId: bid(99) })], { mintCompactionId: mint });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(TxBuildError);
    expect((err as TxBuildError).code).toBe('INVALID_RANGE');
    expect((err as TxBuildError).retryable).toBe(true);
    expect(calls()).toBe(0);
  });
});

/**
 * 计量三数单一公式点（只读压缩视图同源要求）：落盘侧与视图侧共用，
 * 同一 gross 数值 + 同一摘要文本必产出逐字一致的三数。
 */
describe('meterTransaction — 计量单实现', () => {
  it('正数净省：gross 原样、summary 按 ceil(len/4)、net=gross−summary', () => {
    expect(meterTransaction(1000, 'x'.repeat(40))).toEqual({
      grossTokens: 1000,
      summaryTokens: 10,
      netTokens: 990,
    });
  });

  it('负净省不钳位：摘要长于源时 net 为负', () => {
    const r = meterTransaction(10, 'x'.repeat(400));
    expect(r.grossTokens).toBe(10);
    expect(r.summaryTokens).toBe(100);
    expect(r.netTokens).toBe(-90);
  });

  it('非有限 gross 归零（与块 fold 防御同口径）', () => {
    expect(meterTransaction(NaN, 'xxxx')).toEqual({
      grossTokens: 0,
      summaryTokens: 1,
      netTokens: -1,
    });
    expect(meterTransaction(Infinity, '').grossTokens).toBe(0);
  });

  it('空摘要文本 summary=0', () => {
    expect(meterTransaction(5, '')).toEqual({ grossTokens: 5, summaryTokens: 0, netTokens: 5 });
  });
});
