/**
 * Task 8 红测 — 纯事务构建器（设计 §5.2/§5.3/§8.1/§9）。
 *
 * 锁定定案：
 * - id 只经注入工厂（唯一铸造出口仍是 adapter `mintStrataCompactionId`，编排层绑定；
 *   txbuilder 本身纯函数、零熵、零宿主 import）；
 * - 双区间按落盘序**倒序**产出（后区间先落盘，前区间 replace 不移位后区间 span）；
 * - 四连形状逐字段：start{compactionId,turn} / summary{+shadowedRange,shadowedSeqs,
 *   shadowedTokenCount,provider,model} / checkpoint{content,sourceEventSeqs 全覆盖,
 *   surfaceOp replace} / end 同 start；无 rawOutput/llmStreamCall；
 * - `sourceEventSeqs` 定案 **shadowed-only**（= span 全节点 seq，§5.2/§9.3 字面；
 *   纯构建无宿主 base-seq 面，原生拼法需预测未落盘批内 seq）；
 * - topic 标题行定案：`# {topic.trim()}\n\n{summary}` 单文本块同入 summary 与检查点
 *   content；空白 topic 不加行；summary 原样保留；
 * - `turn` = 快照 openTurn（两轮间 null）；`shadowedTokenCount` = span 块 tokens 和
 *   （gross 口径，§5.3）；summaryTokens = 核心 `estimateNodeTokens(组装文本)`，
 *   net = gross − summaryTokens（不钳位，摘要长于源时可为负）；
 * - route 双缺失（快照无 route 或 provider/model 空白）→ 纯构建前置抛
 *   `TxBuildError{NO_ROUTE, retryable:false}`，工厂不被调用（不铸无主 id）。
 */
import { describe, expect, it } from 'vitest';
import {
  TxBuildError,
  buildTransactions,
  type TransactionPayload,
} from '../../src/core/txbuilder.js';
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
  const historyBlocks = specs.map((s, i) => ({
    id: `h${i}` as `h${number}`,
    kind: s.kind,
    seqs: [...s.seqs],
    tokens: s.tokens,
    tier: 0,
    shadowed: false,
  }));
  return {
    generation: 0,
    surfaceBlocks,
    historyBlocks,
    bridge: new Map(surfaceBlocks.map((b, i) => [b.id, [historyBlocks[i].id]])),
    meter: { stepTokens: mintStepTokens(specs.reduce((sum, s) => sum + s.tokens, 0)) },
    lock: {},
    openTurn: opts.openTurn === undefined ? 7 : opts.openTurn,
    counts: { modelStepsCompleted: 0, compressCompleted: 0, nativeCompressCompleted: 0 },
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
    expect(p1.summaryTokens).toBe(16); // ceil(64/4)
    expect(p1.netTokens).toBe(394);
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
      content: [{ type: 'text', text: 'B'.repeat(64) }],
      sourceEventSeqs: [14, 15, 16, 17],
      surfaceOp: { op: 'replace', startSeq: 14, endSeq: 17 },
    });
    expect(p1.events.summary).not.toHaveProperty('rawOutput');
    expect(p1.events.summary).not.toHaveProperty('llmStreamCall');

    // ---- range 0：b0..b2，seqs [10..13]，tokens 120+180+90=390；topic 标题行
    const text0 = `# Alpha\n\n${'A'.repeat(80)}`;
    expect(p0.turn).toBe(7);
    expect(p0.shadowedTokenCount).toBe(390);
    expect(p0.grossTokens).toBe(390);
    expect(p0.summaryTokens).toBe(Math.ceil(text0.length / 4));
    expect(p0.netTokens).toBe(390 - Math.ceil(text0.length / 4));
    expect(p0.events.summary.summary).toEqual([{ type: 'text', text: text0 }]);
    expect(p0.events.checkpoint.content).toEqual([{ type: 'text', text: text0 }]);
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
    expect((byIndex.get(0) as TransactionPayload).events.checkpoint.content).toEqual([
      { type: 'text', text: ' keep spaces ' },
    ]);
    expect((byIndex.get(1) as TransactionPayload).events.checkpoint.content).toEqual([
      { type: 'text', text: 'plain' },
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
