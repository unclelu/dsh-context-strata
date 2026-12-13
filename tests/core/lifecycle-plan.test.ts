/**
 * P2 Task 4（+ rewrite 分支，spec §4.1–§4.5）— lifecycle 纯规划红测。
 *
 * 锁定：资格表 retire/restore（及 rewrite 资格级）逐格；指针 refs 三级
 * （originHistoryIds → bridge → 空）与指针文本 ≥50 字符；restore 逐字还原
 * （剥索引行比较）+ refs 历史反查回退（禁 bridge.get(指针块号)）；判定优先级
 * 组合（非法 action 先于 noop、expectSeq 失配先于资格、重复先于歧义、
 * NOT_RETIRED noop 先于 INDEX_REBUILDING）；失败回显（blockId/action 可解析
 * 才回显、已解析 detail 尾附 blockIdentity）；import 图纪律（spec §3）。
 */
// @ts-ignore -- no Node types in project lib; node:fs exists at runtime only
import { readFileSync } from 'node:fs';
// @ts-ignore -- no Node types in project lib; node:path exists at runtime only
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { blockIdentity } from '../../src/core/identity.js';
import {
  RETIRED_POINTER_BASE,
  planLifecycle,
  type LifecycleRawItem,
} from '../../src/core/lifecycle.js';
import { reduceEvents } from '../../src/core/projection.js';
import { buildSnapshot } from '../../src/core/snapshot.js';
import { stripRetrievalIndexSuffix } from '../../src/core/txbuilder.js';
import {
  mintStepTokens,
  type Snapshot,
  type SurfaceBlockId,
} from '../../src/core/types.js';
import {
  makeAssistant,
  makeReplaceCheckpoint,
  makeStanding,
  makeUnknown,
  makeUser,
} from '../fixtures/fake-events.js';

const bid = (n: number): SurfaceBlockId => `b${n}` as SurfaceBlockId;

// 项目 lib 无 Node 类型：按 tests/core/seqref-discipline.test.ts 先例从 globalThis 取 process
const CWD = (globalThis as { process?: { cwd(): string } }).process?.cwd() ?? '.';

function snapshotOf(events: Parameters<typeof reduceEvents>[0]): Snapshot {
  return buildSnapshot(
    reduceEvents(events),
    { stepTokens: mintStepTokens(123), contextWindow: 200000 },
    { provider: 'p1', model: 'm1' },
  );
}

/**
 * 快照 A：表面 = [退休指针(seq6), 检查点C(seq8, 最新非退休), standing(seq9), unknown(seq10)]。
 * history: h0 user1, h1 asst2, h2 ckptA3, h3 user4, h4 ckptB5, h5 ptr6, h6 user7, h7 ckptC8, h8 stand9, h9 unk10。
 * 指针块 origin = [h0,h1,h3]（经 ckptB→ckptA 传递）、sourceSeqs=[5]、bridge=[h5]。
 */
function makeSnapA(): Snapshot {
  return snapshotOf([
    makeUser(1, 'user one text'),
    makeAssistant(2, 'assistant two text'),
    makeReplaceCheckpoint(3, 'c1', [1, 2], 'sum alpha'),
    makeUser(4, 'user four text'),
    makeReplaceCheckpoint(5, 'c2', [3, 4], 'sum beta\n\n[originals: h0..h2 · context_retrieve]', [3, 4]),
    makeReplaceCheckpoint(6, 'strata:retire:r1', [5], 'retired pointer text', [5]),
    makeUser(7, 'user seven text'),
    makeReplaceCheckpoint(8, 'c3', [7], 'sum gamma'),
    makeStanding(9, 'standing text here', 'sk1'),
    makeUnknown(10, 'mystery node text'),
  ]);
}

/**
 * 快照 B：表面 = [检查点B(seq5, 最新非退休), user(seq6)]。
 * 指针前身 ckptB origin=[h0,h1,h3]、bridge=[h4]。
 */
function makeSnapB(): Snapshot {
  return snapshotOf([
    makeUser(1, 'user one text'),
    makeAssistant(2, 'assistant two text'),
    makeReplaceCheckpoint(3, 'c1', [1, 2], 'sum alpha'),
    makeUser(4, 'user four text'),
    makeReplaceCheckpoint(5, 'c2', [3, 4], 'sum beta\n\n[originals: h0..h2 · context_retrieve]', [3, 4]),
    makeUser(6, 'user six text'),
  ]);
}

/**
 * 快照 C：表面 = [检查点A(seq3, 非最新), 检查点B(seq5, 最新)]，供 rewrite 指引分流。
 * ckptA origin=[h0,h1] bridge=[h2]；ckptB origin=[h3] bridge=[h4]。
 */
function makeSnapC(): Snapshot {
  return snapshotOf([
    makeUser(1, 'user one text'),
    makeAssistant(2, 'assistant two text'),
    makeReplaceCheckpoint(3, 'c1', [1, 2], 'sum alpha'),
    makeUser(4, 'user four text'),
    makeReplaceCheckpoint(5, 'c2', [4], 'sum beta'),
  ]);
}

function cloneSnap(snap: Snapshot): Snapshot {
  return {
    ...snap,
    surfaceBlocks: snap.surfaceBlocks.map((b) => ({
      ...b,
      seqs: [...b.seqs],
      ...(b.sourceSeqs ? { sourceSeqs: [...b.sourceSeqs] } : {}),
      ...(b.originHistoryIds ? { originHistoryIds: [...b.originHistoryIds] } : {}),
    })),
    bridge: new Map([...snap.bridge].map(([k, v]) => [k, [...v]])),
  };
}

const bySeq = (snap: Snapshot, seq: number) => snap.surfaceBlocks.find((b) => b.seqs.includes(seq))!;
const byKind = (snap: Snapshot, kind: string) => snap.surfaceBlocks.find((b) => b.kind === kind)!;

describe('资格表 retire/restore 两列（spec §4.1）', () => {
  it('非退休检查点：retire→applied 指针，restore→noop NOT_RETIRED', () => {
    const snap = makeSnapB();
    const ck = bySeq(snap, 5);
    const plan = planLifecycle(snap, [
      { block: ck.id, action: 'retire' },
      { block: ck.id, action: 'restore' },
    ]);
    // 同批同块：第二项先撞 DUPLICATE——分开两批验 noop 口径
    expect(plan.applied.map((a) => a.action)).toEqual(['retire']);
    expect(plan.failures[0].code).toBe('DUPLICATE_TARGET');

    const solo = planLifecycle(snap, [{ block: ck.id, action: 'restore' }]);
    expect(solo.applied).toEqual([]);
    expect(solo.noops).toEqual([
      { itemIndex: 0, action: 'restore', blockId: ck.id, outcome: 'noop', code: 'NOT_RETIRED', reason: expect.any(String) },
    ]);
    expect(solo.failures).toEqual([]);
  });

  it('退休检查点：retire→noop ALREADY_RETIRED，restore→applied', () => {
    const snap = makeSnapA();
    const ptr = bySeq(snap, 6);
    expect(ptr.retired).toBe(true);
    const t = planLifecycle(snap, [{ block: ptr.id, action: 'retire' }]);
    expect(t.noops).toHaveLength(1);
    expect(t.noops[0].code).toBe('ALREADY_RETIRED');
    expect(t.applied).toEqual([]);

    const texts = new Map<number, string>([[5, 'sum beta\n\n[originals: h0..h2 · context_retrieve]']]);
    const r = planLifecycle(snap, [{ block: ptr.id, action: 'restore' }], { texts });
    expect(r.applied).toHaveLength(1);
    expect(r.applied[0].action).toBe('restore');
  });

  it('standing 块：retire/restore 均拒 NOT_CHECKPOINT(retryable=false)', () => {
    const snap = makeSnapA();
    const st = byKind(snap, 'standing');
    const plan = planLifecycle(snap, [
      { block: st.id, action: 'retire' },
      { block: st.id, action: 'restore' },
    ]);
    expect(plan.failures.map((f) => [f.code, f.retryable])).toEqual([
      ['NOT_CHECKPOINT', false],
      ['DUPLICATE_TARGET', true],
    ]);
    const solo = planLifecycle(snap, [{ block: st.id, action: 'restore' }]);
    expect(solo.failures[0].code).toBe('NOT_CHECKPOINT');
    expect(solo.failures[0].detail).toContain(blockIdentity(st));
  });

  it('user 块：拒 NOT_CHECKPOINT 且指引改用 context_compress', () => {
    const snap = makeSnapB();
    const u = bySeq(snap, 6);
    const plan = planLifecycle(snap, [{ block: u.id, action: 'retire' }]);
    expect(plan.failures[0].code).toBe('NOT_CHECKPOINT');
    expect(plan.failures[0].detail).toContain('context_compress');
    expect(plan.failures[0].detail).toContain(blockIdentity(u));
  });

  it('unknown 块：拒 NOT_CHECKPOINT 明示会话形状不受支持、不指引 compress', () => {
    const snap = makeSnapA();
    const unk = byKind(snap, 'unknown');
    const plan = planLifecycle(snap, [{ block: unk.id, action: 'restore' }]);
    expect(plan.failures[0].code).toBe('NOT_CHECKPOINT');
    expect(plan.failures[0].detail).toContain('当前会话形状不受支持');
    expect(plan.failures[0].detail).not.toContain('context_compress');
  });
});

describe('retire 指针文本与 refs 三级（spec §4.4(a)）', () => {
  it('一级 originHistoryIds：指针行逐字、双文本同文、≥50 字符', () => {
    const snap = makeSnapB();
    const ck = bySeq(snap, 5);
    expect(ck.originHistoryIds).toEqual(['h0', 'h1', 'h3']);
    const plan = planLifecycle(snap, [{ block: ck.id, action: 'retire' }]);
    const a = plan.applied[0];
    const expected = `${RETIRED_POINTER_BASE} [originals: h0..h1, h3 · context_retrieve]`;
    expect(a.summaryText).toBe(expected);
    expect(a.checkpointText).toBe(expected);
    expect(a.summaryText.length).toBeGreaterThanOrEqual(50);
    expect([...a.historyBlockIds]).toEqual(['h0', 'h1', 'h3']);
    expect(a.block.id).toBe(ck.id);
  });

  it('二级 bridge 回退（溯源缺失时）：refs 取桥一跳集合', () => {
    const snap = cloneSnap(makeSnapB());
    const ck = bySeq(snap, 5);
    delete ck.originHistoryIds;
    const plan = planLifecycle(snap, [{ block: ck.id, action: 'retire' }]);
    const a = plan.applied[0];
    expect(a.checkpointText).toBe(`${RETIRED_POINTER_BASE} [originals: h4 · context_retrieve]`);
    expect([...a.historyBlockIds]).toEqual(['h4']);
  });

  it('三级皆空：省略 [originals: …] 尾段、指针仍 ≥50 字符、refs 如实为空', () => {
    const snap = cloneSnap(makeSnapB());
    const ck = bySeq(snap, 5);
    delete ck.originHistoryIds;
    (snap.bridge as Map<SurfaceBlockId, unknown>).delete(ck.id);
    const plan = planLifecycle(snap, [{ block: ck.id, action: 'retire' }]);
    const a = plan.applied[0];
    expect(a.checkpointText).toBe(RETIRED_POINTER_BASE);
    expect(a.checkpointText).not.toContain('[originals:');
    expect(a.checkpointText.length).toBeGreaterThanOrEqual(50);
    expect([...a.historyBlockIds]).toEqual([]);
  });
});

describe('restore 文本与 refs 回退（spec §4.4(c)）', () => {
  const texts5 = new Map<number, string>([[5, 'sum beta\n\n[originals: h0..h2 · context_retrieve]']]);

  it('逐字还原：剥源索引行得基文本、按传递溯源重拼索引行', () => {
    const snap = makeSnapA();
    const ptr = bySeq(snap, 6);
    expect(ptr.sourceSeqs).toEqual([5]);
    const plan = planLifecycle(snap, [{ block: ptr.id, action: 'restore' }], { texts: texts5 });
    const a = plan.applied[0];
    expect(a.summaryText).toBe('sum beta');
    expect(a.checkpointText).toBe('sum beta\n\n[originals: h0..h1, h3 · context_retrieve]');
    expect(stripRetrievalIndexSuffix(a.checkpointText)).toBe(a.summaryText);
    expect([...a.historyBlockIds]).toEqual(['h0', 'h1', 'h3']);
  });

  it('溯源为空时回退历史反查（指向被恢复摘要块 h4，而非指针自身 h5）', () => {
    const snap = cloneSnap(makeSnapA());
    const ptr = bySeq(snap, 6);
    delete ptr.originHistoryIds;
    const plan = planLifecycle(snap, [{ block: ptr.id, action: 'restore' }], { texts: texts5 });
    const a = plan.applied[0];
    expect([...a.historyBlockIds]).toEqual(['h4']);
    expect(a.checkpointText).toBe('sum beta\n\n[originals: h4 · context_retrieve]');
  });

  it('texts 不可得：逐项 INDEX_REBUILDING(retryable=true)，同批 retire 仍 applied', () => {
    const snap = makeSnapA();
    const ptr = bySeq(snap, 6);
    const ckC = bySeq(snap, 8);
    const plan = planLifecycle(snap, [
      { block: ptr.id, action: 'restore' },
      { block: ckC.id, action: 'retire' },
    ]);
    expect(plan.failures).toHaveLength(1);
    expect(plan.failures[0]).toMatchObject({ itemIndex: 0, code: 'INDEX_REBUILDING', retryable: true });
    expect(plan.applied.map((a) => a.itemIndex)).toEqual([1]);
  });

  it('texts 有映射但缺目标 seq：同 INDEX_REBUILDING', () => {
    const snap = makeSnapA();
    const ptr = bySeq(snap, 6);
    const plan = planLifecycle(snap, [{ block: ptr.id, action: 'restore' }], {
      texts: new Map([[999, 'unrelated']]),
    });
    expect(plan.failures[0].code).toBe('INDEX_REBUILDING');
    expect(plan.applied).toEqual([]);
  });
});

describe('判定优先级组合与失败回显（spec §4.5/§8.3）', () => {
  it('组合1：已退休块 + 非法 action → INVALID_ITEM 先行（不产 noop）', () => {
    const snap = makeSnapA();
    const ptr = bySeq(snap, 6);
    const plan = planLifecycle(snap, [{ block: ptr.id, action: 'zap' }]);
    expect(plan.failures).toHaveLength(1);
    expect(plan.failures[0]).toMatchObject({ code: 'INVALID_ITEM', retryable: true, action: null, blockId: ptr.id });
    expect(plan.noops).toEqual([]);
  });

  it('组合2：standing 块 + expectSeq 失配 → RANGE_IDENTITY_MISMATCH 先于资格', () => {
    const snap = makeSnapA();
    const st = byKind(snap, 'standing');
    const plan = planLifecycle(snap, [{ block: st.id, action: 'retire', expectSeq: 424242 }]);
    expect(plan.failures[0].code).toBe('RANGE_IDENTITY_MISMATCH');
    expect(plan.failures[0].retryable).toBe(true);
    expect(plan.failures[0].detail).toContain('424242');
    expect(plan.failures[0].detail).toContain(blockIdentity(st));
  });

  it('组合3：歧义块首项 AMBIGUOUS_TARGET、次项 DUPLICATE_TARGET（重复级先于歧义级）', () => {
    const snap = cloneSnap(makeSnapB());
    const ckId = bySeq(snap, 5).id;
    snap.surfaceBlocks.push({ id: bid(9), kind: 'user', seqs: [5], tokens: 1, tier: 0 });
    const plan = planLifecycle(snap, [
      { block: ckId, action: 'retire' },
      { block: ckId, action: 'retire' },
    ]);
    expect(plan.failures.map((f) => [f.itemIndex, f.code, f.retryable])).toEqual([
      [0, 'AMBIGUOUS_TARGET', false],
      [1, 'DUPLICATE_TARGET', true],
    ]);
    expect(plan.failures[0].detail).toContain(blockIdentity(bySeq(snap, 5)));
  });

  it('组合4：未退休 restore + texts 不可得 → noop NOT_RETIRED（先于 INDEX_REBUILDING）', () => {
    const snap = makeSnapB();
    const ck = bySeq(snap, 5);
    const plan = planLifecycle(snap, [{ block: ck.id, action: 'restore' }]);
    expect(plan.noops[0].code).toBe('NOT_RETIRED');
    expect(plan.failures).toEqual([]);
  });

  it('DUPLICATE_TARGET 只拒后到项：首项正常 applied', () => {
    const snap = makeSnapB();
    const ck = bySeq(snap, 5);
    const plan = planLifecycle(snap, [
      { block: ck.id, action: 'retire' },
      { block: ck.id, action: 'retire' },
    ]);
    expect(plan.applied.map((a) => a.itemIndex)).toEqual([0]);
    expect(plan.failures).toHaveLength(1);
    expect(plan.failures[0]).toMatchObject({ itemIndex: 1, code: 'DUPLICATE_TARGET', retryable: true, blockId: ck.id });
  });

  it('expectSeq 命中块节点 seq 时放行；失配 detail 含身份三元组与入参值', () => {
    const snap = makeSnapB();
    const ck = bySeq(snap, 5);
    const ok = planLifecycle(snap, [{ block: ck.id, action: 'retire', expectSeq: 5 }]);
    expect(ok.applied).toHaveLength(1);
    const bad = planLifecycle(snap, [{ block: ck.id, action: 'retire', expectSeq: 777 }]);
    expect(bad.failures[0].detail).toContain('777');
    expect(bad.failures[0].detail).toContain(blockIdentity(ck));
  });

  it('回显规则：block 非字符串→blockId null；action 非法→action null；畸形/不存在块→STALE_REF', () => {
    const snap = makeSnapB();
    const ck = bySeq(snap, 5);
    const a = planLifecycle(snap, [{ block: 42 as unknown as SurfaceBlockId, action: 'retire' }]);
    expect(a.failures[0]).toMatchObject({ code: 'INVALID_ITEM', blockId: null, action: 'retire' });
    const b = planLifecycle(snap, [{ block: 'nope' as unknown as SurfaceBlockId, action: 'retire' }]);
    expect(b.failures[0]).toMatchObject({ code: 'STALE_REF', retryable: true, blockId: null, action: 'retire' });
    const c = planLifecycle(snap, [{ block: 'b99', action: 'retire' }]);
    expect(c.failures[0]).toMatchObject({ code: 'STALE_REF', retryable: true, blockId: 'b99' });
    const d = planLifecycle(snap, [{ block: ck.id, action: 'retire', expectSeq: -1 }]);
    expect(d.failures[0]).toMatchObject({ code: 'INVALID_ITEM', retryable: true, blockId: ck.id, action: 'retire' });
    const e = planLifecycle(snap, [{ block: ck.id, action: 'retire', expectSeq: 1.5 }]);
    expect(e.failures[0].code).toBe('INVALID_ITEM');
  });

  it('warnings retire/restore 恒空数组', () => {
    const snap = makeSnapB();
    const ck = bySeq(snap, 5);
    const plan = planLifecycle(snap, [{ block: ck.id, action: 'retire' }]);
    expect(plan.warnings).toEqual([]);
  });
});

describe('rewrite 分支（spec §4.4(b)/§4.5 6–9 级，随 Task 4 一并落盘）', () => {
  const withTokens = (snap: Snapshot, seq: number, tokens: number): Snapshot => {
    const c = cloneSnap(snap);
    const b = bySeq(c, seq);
    (b as { tokens: number }).tokens = tokens;
    return c;
  };

  it('EMPTY_SUMMARY：空白/非字符串/缺失（资格通过后判，retryable=true）', () => {
    const snap = makeSnapC();
    const a = bySeq(snap, 3);
    for (const summary of ['   ', 42, undefined]) {
      const plan = planLifecycle(snap, [{ block: a.id, action: 'rewrite', summary }]);
      expect(plan.failures[0]).toMatchObject({ code: 'EMPTY_SUMMARY', retryable: true });
      expect(plan.applied).toEqual([]);
    }
  });

  it('UNCHANGED noop：仅索引行差异亦判相同（剥行后 trim 比较）', () => {
    const snap = makeSnapC();
    const a = bySeq(snap, 3);
    const texts = new Map<number, string>([[3, 'body text here\n\n[originals: h0..h1 · context_retrieve]']]);
    const plan = planLifecycle(snap, [
      { block: a.id, action: 'rewrite', summary: 'body text here\n\n[originals: h9 · context_retrieve]' },
    ], { texts });
    expect(plan.noops).toHaveLength(1);
    expect(plan.noops[0].code).toBe('UNCHANGED');
    expect(plan.applied).toEqual([]);
  });

  it('REWRITE_NOT_SHORTER：非最新指引 context_compress、最新明示不可达', () => {
    const snap = makeSnapC();
    const a = bySeq(snap, 3); // 非最新
    const b = bySeq(snap, 5); // 最新
    const texts = new Map<number, string>([[3, 'c'.repeat(200)], [5, 'd'.repeat(200)]]);
    const pA = planLifecycle(snap, [{ block: a.id, action: 'rewrite', summary: 'e'.repeat(200) }], { texts });
    expect(pA.failures[0]).toMatchObject({ code: 'REWRITE_NOT_SHORTER', retryable: true });
    expect(pA.failures[0].detail).toContain('context_compress');
    const pB = planLifecycle(snap, [{ block: b.id, action: 'rewrite', summary: 'e'.repeat(200) }], { texts });
    expect(pB.failures[0].code).toBe('REWRITE_NOT_SHORTER');
    expect(pB.failures[0].detail).toContain('该块为最新检查点');
    expect(pB.failures[0].detail).toContain('compress 面不可达');
  });

  it('G6 三分：低于下限硬拒 SUMMARY_BELOW_FLOOR；警告带放行+SUMMARY_NEAR_FLOOR', () => {
    // tokens 2500 → sourceCharsEst=10000, floor=max(50, ceil(2500*4*0.01))=100, 警告下沿 65
    const snap = withTokens(makeSnapC(), 3, 2500);
    const a = bySeq(snap, 3);
    const texts = new Map<number, string>([[3, 'c'.repeat(500)]]);
    const below = planLifecycle(snap, [{ block: a.id, action: 'rewrite', summary: 'x'.repeat(60) }], { texts });
    expect(below.failures[0]).toMatchObject({ code: 'SUMMARY_BELOW_FLOOR', retryable: true });
    expect(below.applied).toEqual([]);

    const near = planLifecycle(snap, [{ block: a.id, action: 'rewrite', summary: 'x'.repeat(80) }], { texts });
    expect(near.applied).toHaveLength(1);
    expect(near.warnings).toHaveLength(1);
    expect(near.warnings[0]).toMatchObject({ rangeIndex: 0, gate: 'G6', code: 'SUMMARY_NEAR_FLOOR' });
  });

  it('长于源量：放行+SUMMARY_LONGER_THAN_SOURCE 警告', () => {
    // tokens 100 → est=400, floor=max(50,4)=50
    const snap = withTokens(makeSnapC(), 3, 100);
    const a = bySeq(snap, 3);
    const texts = new Map<number, string>([[3, 'c'.repeat(1000)]]);
    const plan = planLifecycle(snap, [{ block: a.id, action: 'rewrite', summary: 'e'.repeat(500) }], { texts });
    expect(plan.applied).toHaveLength(1);
    expect(plan.warnings).toHaveLength(1);
    expect(plan.warnings[0]).toMatchObject({ rangeIndex: 0, gate: 'G6', code: 'SUMMARY_LONGER_THAN_SOURCE' });
  });

  it('applied 文本：summaryText=剥行 trim 提交文本，checkpointText 拼溯源索引行', () => {
    const snap = makeSnapC();
    const a = bySeq(snap, 3);
    const texts = new Map<number, string>([[3, 'c'.repeat(500)]]);
    const body = 'shorter body text that still clears the minimum summary floor';
    const plan = planLifecycle(snap, [
      { block: a.id, action: 'rewrite', summary: `${body}\n\n[originals: h9 · context_retrieve]` },
    ], { texts });
    const item = plan.applied[0];
    expect(item.summaryText).toBe(body);
    expect(item.checkpointText).toBe(`${body}\n\n[originals: h0..h1 · context_retrieve]`);
    expect([...item.historyBlockIds]).toEqual(['h0', 'h1']);
    expect(item.action).toBe('rewrite');
  });

  it('优先级：退休块+空文本→IS_RETIRED 先行；standing+空文本→NOT_CHECKPOINT；texts 不可得先于 UNCHANGED', () => {
    const snapA = makeSnapA();
    const ptr = bySeq(snapA, 6);
    const p1 = planLifecycle(snapA, [{ block: ptr.id, action: 'rewrite', summary: '' }]);
    expect(p1.failures[0]).toMatchObject({ code: 'IS_RETIRED', retryable: false });
    const st = byKind(snapA, 'standing');
    const p2 = planLifecycle(snapA, [{ block: st.id, action: 'rewrite', summary: '' }]);
    expect(p2.failures[0].code).toBe('NOT_CHECKPOINT');

    const snapC = makeSnapC();
    const a = bySeq(snapC, 3);
    const p3 = planLifecycle(snapC, [{ block: a.id, action: 'rewrite', summary: 'anything' }]);
    expect(p3.failures[0]).toMatchObject({ code: 'INDEX_REBUILDING', retryable: true });
    expect(p3.noops).toEqual([]);
  });

  it('tool 路由：tool=rewrite 时项内 action 缺省即 rewrite；action=retire 混入→INVALID_ITEM', () => {
    const snap = makeSnapC();
    const a = bySeq(snap, 3);
    const texts = new Map<number, string>([[3, 'c'.repeat(500)]]);
    const ok = planLifecycle(snap, [{ block: a.id, summary: 'x'.repeat(80) }], { tool: 'rewrite', texts });
    // tokens 为真构建值（短文本计量）→下限 50，80 字符在『不短于现状?』外——现状 500 字符，80<500 且 ≥50 下限×0.65 → applied
    expect(ok.applied).toHaveLength(1);
    expect(ok.applied[0].action).toBe('rewrite');
    const bad = planLifecycle(snap, [{ block: a.id, action: 'retire', summary: 'x'.repeat(80) }], { tool: 'rewrite', texts });
    expect(bad.failures[0]).toMatchObject({ code: 'INVALID_ITEM', action: 'retire' });
    expect(bad.applied).toEqual([]);
  });

  it('tool 路由：tool=retire 时 action 缺省即 retire；action=rewrite 混入→INVALID_ITEM 回显 rewrite；restore 合法', () => {
    const snap = makeSnapA();
    const fresh = snap.surfaceBlocks.find((b) => b.kind === 'checkpoint' && !b.retired);
    expect(fresh).toBeDefined();
    const ok = planLifecycle(snap, [{ block: fresh!.id }], { tool: 'retire' });
    expect(ok.applied).toHaveLength(1);
    expect(ok.applied[0].action).toBe('retire');
    const bad = planLifecycle(snap, [{ block: fresh!.id, action: 'rewrite' }], { tool: 'retire' });
    expect(bad.failures[0]).toMatchObject({ code: 'INVALID_ITEM', action: 'rewrite' });
    expect(bad.applied).toEqual([]);
    const ptr = bySeq(snap, 6);
    const ptrTexts = new Map<number, string>((ptr.sourceSeqs ?? []).map((s) => [s, 'original summary text']));
    const restored = planLifecycle(snap, [{ block: ptr.id, action: 'restore' }], { tool: 'retire', texts: ptrTexts });
    expect(restored.applied).toHaveLength(1);
    expect(restored.applied[0].action).toBe('restore');
  });
});

describe('import 图纪律（spec §3：lifecycle 仅限纯层三模块 + gates 类型面）', () => {
  it('lifecycle.ts 的 import 仅限 types/txbuilder/identity 与 gates 类型导入', () => {
    const src = readFileSync(join(CWD, 'src/core/lifecycle.ts'), 'utf8');
    const specs = [...src.matchAll(/from\s+'([^']+)'/g)].map((m) => m[1]);
    expect(specs.length).toBeGreaterThan(0);
    for (const s of specs) {
      expect(['./types.js', './txbuilder.js', './identity.js', './gates.js']).toContain(s);
    }
    expect(src).not.toContain('tools/');
    expect(src).not.toContain('host/');
    // gates 仅类型导入：唯一的 gates import 语句须以 import type 开头
    const gatesImport = src.match(/import\s+(type\s+)?\{[^}]*\}\s+from\s+'\.\/gates\.js'/);
    expect(gatesImport).not.toBeNull();
    expect(gatesImport![1]).toBe('type ');
  });
});
