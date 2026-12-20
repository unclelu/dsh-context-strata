/**
 * 只读压缩视图模型（core 纯派生）红测。
 *
 * 锁定定案：
 * - totals/counts 只从快照派生（表面块和自算、非有限记 0；候选块和按命中求和）；
 * - 块状态优先级 retired>candidate>standing>protected；
 * - 逐笔计量：块齐精确覆盖求和，否则回退台账 shadowedTokenCount，皆无归 null；
 *   summary 沿谱系定位现行检查点文本经单一 meterTransaction 计量；
 * - 命中候选 = surface 检查点块（expand 超集）；直接命中优先、同级取锚 seq 最大；
 *   命中块为退休指针时下探直命中祖先取文本（retire 原行见原摘要）；restore 后
 *   surface 无命中则该行脱落累计；
 * - 累计仅 kind∈{compress,缺省} 且 net 非 null 行；不可计算行只数该集合；
 * - 输出逐层冻结；台账倒序（新在前）由 builder 给出，client 不重排。
 */
import { describe, expect, it } from 'vitest';
import {
  buildCompressionView,
  emptyCompressionView,
  type CompressionView,
} from '../../src/core/viewmodel.js';
import { buildTransactions } from '../../src/core/txbuilder.js';
import {
  mintStepTokens,
  type BlockKind,
  type CompressTransactionRecord,
  type HistoryBlock,
  type HistoryBlockId,
  type LockState,
  type Snapshot,
  type SnapshotCounts,
  type SurfaceBlock,
  type SurfaceBlockId,
} from '../../src/core/types.js';

const b = (n: number): SurfaceBlockId => `b${n}` as SurfaceBlockId;
const h = (n: number): HistoryBlockId => `h${n}` as HistoryBlockId;

function surf(
  id: SurfaceBlockId,
  kind: BlockKind,
  seqs: number[],
  tokens: number,
  extra?: Partial<SurfaceBlock>,
): SurfaceBlock {
  return { id, kind, seqs, tokens, tier: kind === 'checkpoint' ? 1 : 0, ...extra };
}
function hist(
  id: HistoryBlockId,
  kind: BlockKind,
  seqs: number[],
  tokens: number,
  shadowed = false,
): HistoryBlock {
  return { id, kind, seqs, tokens, tier: kind === 'checkpoint' ? 1 : 0, shadowed };
}
function row(
  p: Partial<CompressTransactionRecord> & Pick<CompressTransactionRecord, 'compactionId'>,
): CompressTransactionRecord {
  return { origin: 'plugin', shadowedSeqs: [], endSeq: 0, ...p };
}
function makeSnap(p: {
  surface?: SurfaceBlock[];
  history?: HistoryBlock[];
  txs?: CompressTransactionRecord[];
  counts?: Partial<SnapshotCounts>;
  lock?: LockState;
  route?: Snapshot['route'];
}): Snapshot {
  return {
    generation: 0,
    surfaceBlocks: p.surface ?? [],
    historyBlocks: p.history ?? [],
    bridge: new Map(),
    meter: { stepTokens: mintStepTokens(0) },
    lock: p.lock ?? {},
    openTurn: null,
    counts: {
      modelStepsCompleted: 0,
      compressCompleted: 0,
      nativeCompressCompleted: 0,
      toolCalls: {},
      ...(p.counts ?? {}),
    },
    compressTransactions: p.txs ?? [],
    ...(p.route !== undefined ? { route: p.route } : {}),
  };
}
function view(p: {
  snap: Snapshot;
  texts?: Map<number, string>;
  candidates?: SurfaceBlockId[];
  sources?: Record<string, readonly number[]>;
}): CompressionView {
  return buildCompressionView({
    snapshot: p.snap,
    texts: p.texts ?? new Map(),
    candidateIds: new Set(p.candidates ?? []),
    checkpointSources: p.sources ?? {},
  });
}

describe('totals / counts / 块状态', () => {
  it('首屏三问数据源：块和求和（非有限记 0）、计数直数、状态优先级全覆盖', () => {
    const snap = makeSnap({
      surface: [
        surf(b(0), 'user', [1], 100),
        surf(b(1), 'checkpoint', [10], 8, { retired: true }),
        surf(b(2), 'user', [2], 50),
        surf(b(3), 'standing', [3], 70),
        surf(b(4), 'standing', [4], 80),
        surf(b(5), 'user', [5], Number.NaN),
        surf(b(6), 'checkpoint', [11], 9),
      ],
      history: [
        hist(h(0), 'user', [1], 100, true),
        hist(h(1), 'user', [2], 50),
        hist(h(2), 'checkpoint', [10], 8, true),
      ],
      counts: {
        compressCompleted: 7,
        nativeCompressCompleted: 3,
        toolCalls: { context_compress: 11, context_retrieve: 4, other_tool: 5 },
      },
      lock: { active: { compactionId: 'strata:inflight-1', seq: 99 } },
    });
    const v = view({
      snap,
      candidates: [b(1), b(2), b(3)],
      texts: new Map([
        [1, 'raw user text'],
        [10, 'PTR'],
        [11, 'CP TEXT'],
      ]),
    });
    expect(v.schemaVersion).toBe(1);
    expect(v.totals).toEqual({
      surfaceTokens: 317,
      candidateTokens: 128,
      surfaceBlockCount: 7,
      checkpointCount: 2,
      historyBlockCount: 3,
      shadowedBlockCount: 2,
    });
    expect(v.counts).toEqual({
      compressCompleted: 7,
      nativeCompressCompleted: 3,
      toolCallTotal: 20,
      lockActive: true,
    });
    expect(v.blocks.map((x) => x.status)).toEqual([
      'protected',
      'retired',
      'candidate',
      'candidate',
      'standing',
      'protected',
      'protected',
    ]);
    // 摘要文本只检查点行可达；非检查点块即使文本已覆盖亦恒 null
    expect(v.blocks[0]?.summaryText).toBeNull();
    expect(v.blocks[1]?.summaryText).toBe('PTR');
    expect(v.blocks[6]?.summaryText).toBe('CP TEXT');
  });

  it('lockActive 只认 active（orphanStart 不算正在压缩）', () => {
    const v = view({
      snap: makeSnap({ lock: { orphanStart: { compactionId: 'x', seq: 3 } } }),
    });
    expect(v.counts.lockActive).toBe(false);
  });
});

describe('逐笔计量与谱系定位', () => {
  it('负净省如实呈现：gross 块齐求和、summary 按现行文本、net 不钳位', () => {
    const v = view({
      snap: makeSnap({
        surface: [surf(b(2), 'checkpoint', [9], 25)],
        history: [hist(h(0), 'user', [1], 10, true)],
        txs: [row({ compactionId: 'strata:neg-1', shadowedSeqs: [1], endSeq: 12 })],
      }),
      texts: new Map([[9, 'x'.repeat(400)]]),
      sources: { '9': [1] },
    });
    const t = v.transactions[0];
    expect(t).toMatchObject({
      grossTokens: 10,
      summaryTokens: 100,
      netTokens: -90,
      summaryText: 'x'.repeat(400),
      checkpointBlockId: b(2),
      kind: 'compress',
    });
  });

  it('块不齐回退台账 shadowedTokenCount（不取超集块整和）', () => {
    const v = view({
      snap: makeSnap({
        surface: [surf(b(2), 'checkpoint', [9], 25)],
        history: [hist(h(0), 'user', [1, 2, 3], 999, true)],
        txs: [
          row({ compactionId: 'strata:fb-1', shadowedSeqs: [1, 2], shadowedTokenCount: 777, endSeq: 12 }),
        ],
      }),
      texts: new Map([[9, 'abcd']]),
      sources: { '9': [1, 2] },
    });
    expect(v.transactions[0]?.grossTokens).toBe(777);
  });

  it('块不齐且无回退值：gross/net 归 null 并记不可计算', () => {
    const v = view({
      snap: makeSnap({
        surface: [surf(b(2), 'checkpoint', [9], 25)],
        history: [hist(h(0), 'user', [1, 2, 3], 999, true)],
        txs: [row({ compactionId: 'strata:fb-2', shadowedSeqs: [1, 2], endSeq: 12 })],
      }),
      texts: new Map([[9, 'abcd']]),
      sources: { '9': [1, 2] },
    });
    expect(v.transactions[0]).toMatchObject({ grossTokens: null, netTokens: null });
    expect(v.uncomputableRows).toBe(1);
    expect(v.cumulativeNetTokens).toBeNull();
  });

  it('retire 后原 compress 行命中已退休原块文本（下探直命中祖先，非指针文本）', () => {
    const v = view({
      snap: makeSnap({
        surface: [
          surf(b(0), 'user', [5], 50),
          surf(b(1), 'user', [6], 60),
          surf(b(2), 'checkpoint', [21], 5, { retired: true }),
        ],
        history: [
          hist(h(0), 'user', [5], 50, true),
          hist(h(1), 'user', [6], 60, true),
          hist(h(2), 'checkpoint', [20], 7, true),
          hist(h(3), 'checkpoint', [21], 5, true),
        ],
        txs: [row({ compactionId: 'strata:orig-1', shadowedSeqs: [5, 6], endSeq: 22 })],
      }),
      texts: new Map([
        [20, 'ORIGINAL SUMMARY TEXT'],
        [21, 'retire pointer text'],
      ]),
      sources: { '20': [5, 6], '21': [20] },
    });
    const t = v.transactions[0];
    expect(t?.summaryText).toBe('ORIGINAL SUMMARY TEXT');
    expect(t?.checkpointBlockId).toBe(h(2));
    expect(t).toMatchObject({ grossTokens: 110, summaryTokens: 6, netTokens: 104 });
  });

  it('rewrite 后继链：原行命中现行后继块（展开命中取现行文本）', () => {
    const v = view({
      snap: makeSnap({
        surface: [surf(b(5), 'checkpoint', [30], 3)],
        history: [
          hist(h(0), 'user', [1], 10, true),
          hist(h(1), 'user', [2], 20, true),
          hist(h(2), 'checkpoint', [10], 4, true),
        ],
        txs: [row({ compactionId: 'strata:orig-2', shadowedSeqs: [1, 2], endSeq: 31 })],
      }),
      texts: new Map([
        [10, 'OLD TEXT'],
        [30, 'REWRITTEN'],
      ]),
      sources: { '10': [1, 2], '30': [10] },
    });
    const t = v.transactions[0];
    expect(t?.summaryText).toBe('REWRITTEN');
    expect(t?.checkpointBlockId).toBe(b(5));
    expect(t?.netTokens).toBe(27);
  });

  it('同级多命中取锚 seq 最大者；直接命中优先于展开命中（不论 seq 大小）', () => {
    const tie = view({
      snap: makeSnap({
        surface: [
          surf(b(1), 'checkpoint', [10], 4),
          surf(b(9), 'checkpoint', [40], 4),
        ],
        history: [hist(h(0), 'user', [1], 10, true), hist(h(1), 'user', [2], 10, true)],
        txs: [row({ compactionId: 'strata:tie-1', shadowedSeqs: [1, 2], endSeq: 41 })],
      }),
      texts: new Map([
        [10, 'FIRST'],
        [40, 'SECOND'],
      ]),
      sources: { '10': [1, 2], '40': [1, 2] },
    });
    expect(tie.transactions[0]?.checkpointBlockId).toBe(b(9));
    expect(tie.transactions[0]?.summaryText).toBe('SECOND');

    const direct = view({
      snap: makeSnap({
        surface: [
          surf(b(3), 'checkpoint', [15], 4),
          surf(b(7), 'checkpoint', [50], 4),
        ],
        history: [
          hist(h(0), 'user', [1], 10, true),
          hist(h(1), 'user', [2], 10, true),
          hist(h(2), 'checkpoint', [60], 4, true),
        ],
        txs: [row({ compactionId: 'strata:tie-2', shadowedSeqs: [1, 2], endSeq: 51 })],
      }),
      texts: new Map([
        [15, 'DIRECT'],
        [50, 'EXPANDED'],
      ]),
      sources: { '15': [1, 2], '50': [60], '60': [1, 2] },
    });
    expect(direct.transactions[0]?.checkpointBlockId).toBe(b(3));
    expect(direct.transactions[0]?.summaryText).toBe('DIRECT');
  });

  it('原生行超集命中：来源含事务杂 seq 仍直接命中', () => {
    const v = view({
      snap: makeSnap({
        surface: [surf(b(2), 'checkpoint', [9], 25)],
        history: [hist(h(0), 'user', [3], 50, true)],
        txs: [
          row({
            compactionId: 'native-9',
            origin: 'native',
            shadowedSeqs: [3],
            shadowedTokenCount: 55,
            endSeq: 11,
          }),
        ],
      }),
      texts: new Map([[9, 'NATIVE SUMMARY']]),
      sources: { '9': [7, 8, 3] },
    });
    const t = v.transactions[0];
    expect(t?.summaryText).toBe('NATIVE SUMMARY');
    expect(t?.checkpointBlockId).toBe(b(2));
    expect(t?.origin).toBe('native');
    expect(t?.kind).toBe('compress');
  });

  it('多笔同指一块：两行同显现行文本，累计按行计（不去重）', () => {
    const v = view({
      snap: makeSnap({
        surface: [surf(b(4), 'checkpoint', [40], 4)],
        history: [hist(h(0), 'user', [1], 100, true), hist(h(1), 'user', [2], 100, true)],
        txs: [
          row({ compactionId: 'strata:share-1', shadowedSeqs: [1, 2], endSeq: 51 }),
          row({ compactionId: 'strata:share-2', shadowedSeqs: [1, 2], endSeq: 52 }),
        ],
      }),
      texts: new Map([[40, 'SHARED']]),
      sources: { '40': [1, 2] },
    });
    expect(v.transactions.map((t) => t.checkpointBlockId)).toEqual([b(4), b(4)]);
    expect(v.transactions.map((t) => t.summaryText)).toEqual(['SHARED', 'SHARED']);
    expect(v.cumulativeNetTokens).toBe(396);
  });

  it('来源映射缺条目：展开截断无命中归 null（不捏造）', () => {
    const v = view({
      snap: makeSnap({
        surface: [surf(b(2), 'checkpoint', [9], 25)],
        history: [hist(h(0), 'user', [1], 80, true)],
        txs: [row({ compactionId: 'strata:miss-1', shadowedSeqs: [1], endSeq: 12 })],
      }),
      texts: new Map([[9, 'SOME SUMMARY']]),
      sources: {},
    });
    expect(v.transactions[0]).toMatchObject({
      summaryText: null,
      summaryTokens: null,
      netTokens: null,
      checkpointBlockId: null,
    });
  });

  it('restore 后原文复活、surface 无检查点：该行无命中脱落累计', () => {
    const v = view({
      snap: makeSnap({
        surface: [surf(b(0), 'user', [1], 40), surf(b(1), 'user', [2], 40)],
        history: [
          hist(h(0), 'user', [1], 40),
          hist(h(1), 'user', [2], 40),
          hist(h(2), 'checkpoint', [10], 4, true),
        ],
        txs: [row({ compactionId: 'strata:gone-1', shadowedSeqs: [1, 2], endSeq: 12 })],
      }),
      texts: new Map([[10, 'OLD SUMMARY']]),
      sources: { '10': [1, 2] },
    });
    expect(v.transactions[0]).toMatchObject({ summaryText: null, checkpointBlockId: null });
    expect(v.cumulativeNetTokens).toBeNull();
    expect(v.uncomputableRows).toBe(1);
  });

  it('文本未覆盖：定位命中但文本缺失时块号照给、文本与 summary 归 null 且 textsPending', () => {
    const base = makeSnap({
      surface: [surf(b(2), 'checkpoint', [9], 25)],
      history: [hist(h(0), 'user', [1], 80, true), hist(h(1), 'checkpoint', [9], 25, true)],
      txs: [row({ compactionId: 'strata:pend-1', shadowedSeqs: [1], endSeq: 12 })],
    });
    const pending = view({ snap: base, texts: new Map(), sources: { '9': [1] } });
    expect(pending.textsPending).toBe(true);
    expect(pending.transactions[0]).toMatchObject({
      checkpointBlockId: b(2),
      summaryText: null,
      summaryTokens: null,
      netTokens: null,
    });

    const covered = view({
      snap: base,
      texts: new Map([
        [1, 'raw one'],
        [9, 'SUMMARY TEXT'],
      ]),
      sources: { '9': [1] },
    });
    expect(covered.textsPending).toBe(false);
    expect(covered.transactions[0]).toMatchObject({
      summaryText: 'SUMMARY TEXT',
      grossTokens: 80,
      summaryTokens: 3,
      netTokens: 77,
    });
  });

  it('展开超限归 null 不挂死；自环来源防环终止', () => {
    const manyHist: HistoryBlock[] = [];
    for (let i = 1; i <= 3000; i++) manyHist.push(hist(h(i), 'user', [i], 1, true));
    const wide = view({
      snap: makeSnap({
        surface: [surf(b(0), 'checkpoint', [9000], 4)],
        history: manyHist,
        txs: [row({ compactionId: 'strata:wide-1', shadowedSeqs: [1], endSeq: 9001 })],
      }),
      texts: new Map([[9000, 'WIDE SUMMARY']]),
      sources: { '9000': Array.from({ length: 3000 }, (_, i) => i + 1) },
    });
    expect(wide.transactions[0]).toMatchObject({ summaryText: null, checkpointBlockId: null });

    const loop = view({
      snap: makeSnap({
        surface: [surf(b(0), 'checkpoint', [10], 4)],
        history: [hist(h(0), 'user', [77], 5, true)],
        txs: [row({ compactionId: 'strata:loop-1', shadowedSeqs: [77], endSeq: 11 })],
      }),
      texts: new Map([[10, 'LOOP SUMMARY']]),
      sources: { '10': [10] },
    });
    expect(loop.transactions[0]).toMatchObject({ summaryText: null, checkpointBlockId: null });
  });
});

describe('累计口径与结构', () => {
  it('累计只计 compress（含缺省 kind）可计算行；retire/rewrite/restore 与 null 行不入', () => {
    const v = view({
      snap: makeSnap({
        surface: [
          surf(b(101), 'checkpoint', [101], 2),
          surf(b(102), 'checkpoint', [102], 2),
          surf(b(103), 'checkpoint', [103], 2),
          surf(b(104), 'checkpoint', [104], 2),
        ],
        history: [
          hist(h(1), 'user', [1], 200, true),
          hist(h(2), 'user', [2], 100, true),
          hist(h(3), 'user', [3], 500, true),
          hist(h(4), 'user', [4], 500, true),
          hist(h(5), 'user', [5], 500, true),
          hist(h(6), 'user', [6], 100, true),
        ],
        txs: [
          row({ compactionId: 'strata:k1-1', kind: 'compress', shadowedSeqs: [1], endSeq: 201 }),
          row({ compactionId: 'strata:k2-1', shadowedSeqs: [2], endSeq: 202 }),
          row({ compactionId: 'strata:retire:k3', kind: 'retire', shadowedSeqs: [3], endSeq: 203 }),
          row({ compactionId: 'strata:rewrite:k4', kind: 'rewrite', shadowedSeqs: [4], endSeq: 204 }),
          row({ compactionId: 'strata:restore:k5', kind: 'restore', shadowedSeqs: [5], endSeq: 205 }),
          row({ compactionId: 'strata:k6-1', kind: 'compress', shadowedSeqs: [6], endSeq: 206 }),
        ],
      }),
      texts: new Map([
        [101, 'x'.repeat(40)],
        [102, 'x'.repeat(40)],
        [103, ''],
        [104, ''],
      ]),
      sources: { '101': [1], '102': [2], '103': [3], '104': [4] },
    });
    // 190 (200-10) + 90 (100-10) = 280；retire/rewrite 各净 500 不入；第 6 行无命中不可计算
    expect(v.cumulativeNetTokens).toBe(280);
    expect(v.uncomputableRows).toBe(1);
    // 倒序新在前
    expect(v.transactions.map((t) => t.endSeq)).toEqual([206, 205, 204, 203, 202, 201]);
    expect(v.transactions.map((t) => t.kind)).toEqual([
      'compress',
      'restore',
      'rewrite',
      'retire',
      'compress',
      'compress',
    ]);
  });

  it('台账全量保留进累计：60 行全在且求和（依赖取消截断）', () => {
    const surface: SurfaceBlock[] = [];
    const history: HistoryBlock[] = [];
    const txs: CompressTransactionRecord[] = [];
    const texts = new Map<number, string>();
    const sources: Record<string, number[]> = {};
    for (let i = 1; i <= 60; i++) {
      surface.push(surf(b(100 + i), 'checkpoint', [100 + i], 1));
      history.push(hist(h(i), 'user', [i], 100, true));
      txs.push(row({ compactionId: `strata:bulk${i}-1`, shadowedSeqs: [i], endSeq: 200 + i }));
      texts.set(100 + i, 'abcd');
      sources[String(100 + i)] = [i];
    }
    const v = view({ snap: makeSnap({ surface, history, txs }), texts, sources });
    expect(v.transactions).toHaveLength(60);
    expect(v.cumulativeNetTokens).toBe(60 * 99);
    expect(v.uncomputableRows).toBe(0);
  });

  it('零台账空视图同形且逐层冻结', () => {
    const v = view({ snap: makeSnap({}) });
    expect(v).toEqual(emptyCompressionView());
    expect(Object.isFrozen(v)).toBe(true);
    expect(Object.isFrozen(v.totals)).toBe(true);
    expect(Object.isFrozen(v.counts)).toBe(true);
    expect(Object.isFrozen(v.blocks)).toBe(true);
    expect(Object.isFrozen(v.transactions)).toBe(true);
  });

  it('落盘对拍：同夹具下 txbuilder 回执三数与视图逐笔逐字一致', () => {
    const SUMMARY = 'pair summary text for metering parity check';
    const snap = makeSnap({
      surface: [
        surf(b(0), 'user', [1], 600),
        surf(b(1), 'user', [2], 400),
        surf(b(2), 'checkpoint', [10], 5),
      ],
      history: [hist(h(0), 'user', [1], 600, true), hist(h(1), 'user', [2], 400, true)],
      txs: [
        row({
          compactionId: 'strata:pair-1',
          shadowedSeqs: [1, 2],
          shadowedTokenCount: 1000,
          endSeq: 11,
        }),
      ],
      route: { provider: 'p', model: 'm' },
    });
    const payload = buildTransactions(
      snap,
      [{ fromBlock: b(0), toBlock: b(1), summary: SUMMARY }],
      { mintCompactionId: () => 'strata:pair-1' },
    )[0];
    const v = view({
      snap,
      texts: new Map([[10, SUMMARY]]),
      sources: { '10': [1, 2] },
    });
    const t = v.transactions[0];
    expect(payload).toBeDefined();
    expect(t?.grossTokens).toBe(payload?.grossTokens);
    expect(t?.summaryTokens).toBe(payload?.summaryTokens);
    expect(t?.netTokens).toBe(payload?.netTokens);
  });
});
