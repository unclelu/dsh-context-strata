/**
 * Task 9 红测 — `context_retrieve` / `context_search` 工具编排 + `buildSideMap`
 * 纯构建（设计 §8.3/§8.4/§8.5、§10；Task 9 M4 出口）。
 *
 * 锁定：
 * - `buildSideMap(events): Map<hN, string>` 纯构建：逐块原文与日志原文逐字一致
 *   （多节点块按节点原文直连拼接，无自造分隔符）；hN 与快照 historyBlocks 同号
 *   （分段单源）；压后 hN 不变（append-origin 只增不改，检查点取新号）；
 *   既有 seq→text 索引改名 `buildSeqTextMap` 行为不变（含 node0 system）。
 * - retrieve：hN 直取逐字原文（含已压/shadowed 块）；bN 仅当存活且 bridge 唯一
 *   映射时受理并标注实际 hN，否则 `DUAL_NAMESPACE_REF` 结构化拒绝指引改用 hN；
 *   未知 hN → `HISTORY_BLOCK_NOT_FOUND`（retrieve 侧码，与 G9 `UNKNOWN_BLOCK` 分立）；
 *   回执带截断标志/总长/nextOffset；入参非法 → `INVALID_RETRIEVE_ARGS`。
 * - search：子串扫全部原文块 + 摘要块；回执含 hN、片段（上下文截断）、shadowed
 *   状态、`bN|null`（逆 bridge）、occurrences；超限截断并标注；空查询 →
 *   `INVALID_SEARCH_ARGS`。
 * - 重建期（§10）：adapter 原文面缺失/覆盖不全且 runtime 无就绪索引 →
 *   `INDEX_REBUILDING`（retryable=true），永不返回残缺结果；adapter 就绪时
 *   写通 runtime 索引，后续 adapter 面缺失可由已就绪索引服务。
 * - 并发声明（§8 首段）：两工具 parallel-safe（`isConcurrencySafe: true`，
 *   与 compress exclusive 刻意不声明成对）；只读永不落盘（stub appendBatch
 *   计数锁定）；NO_SESSION 复用 compress 口径、subagent 标记走正常路径
 *   （结构修复翻面）；快照失败按码透传；编排意外 → `RETRIEVE_INTERNAL_ERROR` /
 *   `SEARCH_INTERNAL_ERROR`（retryable=false，裸异常不越界，M-7 口径）。
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_PLUGIN_CONFIG, type PluginConfig } from '../../src/config.js';
import {
  buildSeqTextMap,
  buildSideMap,
  reduceEvents,
} from '../../src/core/projection.js';
import { buildSnapshot } from '../../src/core/snapshot.js';
import type {
  HistoryBlockId,
  Snapshot,
  SurfaceBlockId,
} from '../../src/core/types.js';
import { mintStepTokens } from '../../src/core/types.js';
import { SessionRuntimeStore } from '../../src/runtime.js';
import {
  CONTEXT_RETRIEVE_TOOL_NAME,
  CONTEXT_SEARCH_TOOL_NAME,
  DEFAULT_RETRIEVE_LIMIT_CHARS,
  HISTORY_BLOCK_NOT_FOUND_CODE,
  createContextRetrieveTool,
  createContextSearchTool,
  type ContextRetrieveValue,
  type ContextSearchValue,
} from '../../src/tools/retrieve.js';
import type { SnapshotResult } from '../../src/host/adapter.js';
import {
  makeAssistant,
  makeReplaceCheckpoint,
  makeSystem,
  makeToolResult,
  makeUser,
} from '../fixtures/fake-events.js';

const cfg = (patch: Partial<PluginConfig> = {}): PluginConfig => ({
  ...DEFAULT_PLUGIN_CONFIG,
  promptLocale: 'en',
  ...patch,
});

/** 标准场景（压后）：h0 user[1] / h1 assistant[2,3] 已压，h2 user[4] 活，h3 assistant[5] 活，h4 checkpoint[6]。 */
function scenarioEvents() {
  return [
    makeSystem(0, 'SYS-HEAD'),
    makeUser(1, 'ORIGINAL user alpha needle-123'),
    makeAssistant(2, 'assistant reply beta'),
    makeToolResult(3, 'tool output gamma'),
    makeUser(4, 'live user delta needle-123'),
    makeAssistant(5, 'live assistant epsilon'),
    makeReplaceCheckpoint(6, 'strata:tx1', [1, 2, 3], 'SUMMARY with zeta-marker inside'),
  ];
}

function scenarioEventsPre() {
  return scenarioEvents().slice(0, 6);
}

function snapOf(events: ReturnType<typeof scenarioEvents>): Snapshot {
  return buildSnapshot(reduceEvents(events), { stepTokens: mintStepTokens(100) });
}

function seqTextsOf(events: ReturnType<typeof scenarioEvents>): Map<number, string> {
  return new Map(Object.entries(buildSeqTextMap(events)).map(([k, v]) => [Number(k), v]));
}

const LONG = '0123456789'.repeat(1000); // 10000 字符，周期 10

function longEvents() {
  return [
    makeSystem(0, 'SYS-HEAD'),
    makeUser(1, LONG),
    makeAssistant(2, 'tail-a'),
  ];
}

const session = { id: 'sess-1', header: {} } as any;
const exec = { agent: { session }, session };

class StubAdapter {
  snapshotResult: SnapshotResult;
  texts: ReadonlyMap<number, string> | undefined;
  throwOnSnapshot = false;
  appendCalls = 0;
  snapshotCalls = 0;

  constructor(snapshotResult: SnapshotResult, texts?: ReadonlyMap<number, string>) {
    this.snapshotResult = snapshotResult;
    this.texts = texts;
  }

  getSnapshot(): SnapshotResult {
    this.snapshotCalls += 1;
    if (this.throwOnSnapshot) throw new Error('boom-snapshot');
    return this.snapshotResult;
  }

  getOriginTexts(): ReadonlyMap<number, string> | undefined {
    return this.texts;
  }

  appendBatch(): never {
    this.appendCalls += 1;
    throw new Error('read tools must never append');
  }
}

function makeRetrieve(
  adapter: StubAdapter,
  store = new SessionRuntimeStore(),
): { tool: ReturnType<typeof createContextRetrieveTool>; store: SessionRuntimeStore } {
  const tool = createContextRetrieveTool({ adapter: adapter as any, store, config: cfg() });
  return { tool, store };
}

function makeSearch(
  adapter: StubAdapter,
  store = new SessionRuntimeStore(),
): { tool: ReturnType<typeof createContextSearchTool>; store: SessionRuntimeStore } {
  const tool = createContextSearchTool({ adapter: adapter as any, store, config: cfg() });
  return { tool, store };
}

const runRetrieve = (
  tool: ReturnType<typeof createContextRetrieveTool>,
  args: unknown,
  ex: unknown = exec,
): Promise<ContextRetrieveValue> => tool.execute(args, ex) as Promise<ContextRetrieveValue>;

const runSearch = (
  tool: ReturnType<typeof createContextSearchTool>,
  args: unknown,
  ex: unknown = exec,
): Promise<ContextSearchValue> => tool.execute(args, ex) as Promise<ContextSearchValue>;

describe('buildSideMap 纯构建（Map<hN, 原文>，§8.3/§10）', () => {
  it('逐块逐字原文：多节点块直连拼接，检查点块可取，system 头不入块号', () => {
    const events = scenarioEvents();
    const map = buildSideMap(events);

    expect(map.get('h0' as HistoryBlockId)).toBe('ORIGINAL user alpha needle-123');
    // assistant[2] + tool-result[3] 同属 h1：原文直连（不插入自造分隔符）
    expect(map.get('h1' as HistoryBlockId)).toBe('assistant reply beta' + 'tool output gamma');
    expect(map.get('h2' as HistoryBlockId)).toBe('live user delta needle-123');
    expect(map.get('h4' as HistoryBlockId)).toBe('SUMMARY with zeta-marker inside');
    expect([...map.keys()]).toEqual(['h0', 'h1', 'h2', 'h3', 'h4']);
    expect([...map.values()].some((v) => v.includes('SYS-HEAD'))).toBe(false);
    expect(map instanceof Map).toBe(true);
  });

  it('hN 与快照 historyBlocks 逐块对齐（分段单源锁定）', () => {
    const events = scenarioEvents();
    const snap = snapOf(events);
    const seqTexts = seqTextsOf(events);
    const map = buildSideMap(events);

    for (const hb of snap.historyBlocks) {
      const expected = hb.seqs.map((s) => seqTexts.get(s) ?? '').join('');
      expect(map.get(hb.id), hb.id).toBe(expected);
    }
  });

  it('压后 hN 不变：压前 h0..h3 原文逐字在压后同号命中，仅新增检查点 h4', () => {
    const pre = scenarioEventsPre();
    const post = scenarioEvents();
    const preMap = buildSideMap(pre);
    const postMap = buildSideMap(post);

    for (const id of ['h0', 'h1', 'h2', 'h3'] as HistoryBlockId[]) {
      expect(postMap.get(id), id).toBe(preMap.get(id));
    }
    expect(preMap.has('h4' as HistoryBlockId)).toBe(false);
    expect(postMap.get('h4' as HistoryBlockId)).toBe('SUMMARY with zeta-marker inside');
    // 快照侧同号（历史块号终身稳定，side-map 与快照同源）
    const preSnap = snapOf(pre);
    const postSnap = snapOf(post);
    for (let i = 0; i < preSnap.historyBlocks.length; i++) {
      expect(postSnap.historyBlocks[i].id).toBe(preSnap.historyBlocks[i].id);
      expect(postSnap.historyBlocks[i].seqs).toEqual(preSnap.historyBlocks[i].seqs);
    }
  });

  it('buildSeqTextMap 保留既有 seq→text 口径（含 node0 system 与被压节点）', () => {
    const events = scenarioEvents();
    const seqTexts = buildSeqTextMap(events);

    expect(seqTexts[0]).toBe('SYS-HEAD');
    expect(seqTexts[1]).toBe('ORIGINAL user alpha needle-123');
    expect(seqTexts[3]).toBe('tool output gamma');
    expect(seqTexts[6]).toBe('SUMMARY with zeta-marker inside');
  });
});

describe('工具声明（§8 并发口径 + 注册面）', () => {
  it('两工具均 parallel-safe（isConcurrencySafe 函数恒真），声明齐全，与 compress exclusive 成对', () => {
    const adapter = new StubAdapter(snapOf(scenarioEvents()), seqTextsOf(scenarioEvents()));
    const { tool: retrieve } = makeRetrieve(adapter);
    const { tool: search } = makeSearch(adapter);

    expect(retrieve.name).toBe(CONTEXT_RETRIEVE_TOOL_NAME);
    expect(retrieve.name).toBe('context_retrieve');
    // 0.3.0-rc.1 起 isConcurrencySafe 为 (args) => boolean 函数签名（宿主逐次调用）
    expect((retrieve.isConcurrencySafe as (args: unknown) => boolean)({})).toBe(true);
    expect(search.name).toBe(CONTEXT_SEARCH_TOOL_NAME);
    expect(search.name).toBe('context_search');
    expect((search.isConcurrencySafe as (args: unknown) => boolean)({})).toBe(true);
    for (const tool of [retrieve, search]) {
      expect(tool.output.schema.required).toEqual(
        expect.arrayContaining(['text', 'visible', 'ok']),
      );
      expect(typeof tool.output.render).toBe('function');
      expect(typeof tool.execute).toBe('function');
    }
  });

  it('可空字段 schema 以 oneOf 联合声明（nextOffset 数|null、hits.surfaceRef 字|null）；新码常量字面锁定', () => {
    const adapter = new StubAdapter(snapOf(scenarioEvents()), seqTextsOf(scenarioEvents()));
    const { tool: retrieve } = makeRetrieve(adapter);
    const { tool: search } = makeSearch(adapter);

    // Critical-1：宿主 dispatch 对回执值逐值校验（pipeline），null 对单类型 number 必违规；
    // type 数组注册期即被拒——合法联合写法为 exact-one oneOf（≥2 分支）
    expect(HISTORY_BLOCK_NOT_FOUND_CODE).toBe('HISTORY_BLOCK_NOT_FOUND');
    const rProps = (retrieve.output.schema.properties ?? {}) as Record<string, unknown>;
    expect(rProps.nextOffset).toEqual({ oneOf: [{ type: 'number' }, { type: 'null' }] });
    const sProps = (search.output.schema.properties ?? {}) as Record<string, any>;
    expect(sProps.hits?.type).toBe('array');
    expect(sProps.hits?.items?.properties?.surfaceRef).toEqual({
      oneOf: [{ type: 'string' }, { type: 'null' }],
    });
  });
});

describe('context_retrieve 取回（§8.3）', () => {
  it('hN 直取已压块逐字原文：回执带 shadowed 标记、总长、未截断', async () => {
    const events = scenarioEvents();
    const adapter = new StubAdapter(snapOf(events), seqTextsOf(events));
    const { tool } = makeRetrieve(adapter);

    const value = await runRetrieve(tool, { ref: 'h0' });
    expect(value.ok).toBe(true);
    expect(value.visible).toBe(true);
    expect(value.content).toBe('ORIGINAL user alpha needle-123');
    expect(value.content).toBe(buildSideMap(events).get('h0' as HistoryBlockId));
    expect(value.resolvedRef).toBe('h0');
    expect(value.shadowed).toBe(true);
    expect(value.kind).toBe('user');
    expect(value.totalChars).toBe('ORIGINAL user alpha needle-123'.length);
    expect(value.truncated).toBe(false);
    expect(value.nextOffset).toBeNull();
    expect(value.offset).toBe(0);
    expect(value.text).toContain('ORIGINAL user alpha needle-123');
    expect(adapter.appendCalls).toBe(0);
  });

  it('bN 存活且唯一映射时受理并标注实际 hN', async () => {
    const events = scenarioEvents();
    const adapter = new StubAdapter(snapOf(events), seqTextsOf(events));
    const { tool } = makeRetrieve(adapter);

    const value = await runRetrieve(tool, { ref: 'b1' });
    expect(value.ok).toBe(true);
    expect(value.ref).toBe('b1');
    expect(value.resolvedRef).toBe('h2');
    expect(value.content).toBe('live user delta needle-123');
    expect(value.shadowed).toBe(false);
    expect(value.text).toContain('h2');
  });

  it('Minor-1：b0（检查点表面块）唯一映射摘要 hN 时受理并标注', async () => {
    const events = scenarioEvents();
    const adapter = new StubAdapter(snapOf(events), seqTextsOf(events));
    const { tool } = makeRetrieve(adapter);

    const value = await runRetrieve(tool, { ref: 'b0' });
    expect(value.ok).toBe(true);
    expect(value.ref).toBe('b0');
    expect(value.resolvedRef).toBe('h4');
    expect(value.kind).toBe('checkpoint');
    expect(value.content).toBe('SUMMARY with zeta-marker inside');
    expect(value.text).toContain('b0 resolved to h4');
  });

  it('bN 不存活（压后旧表面块号/越界）→ DUAL_NAMESPACE_REF 结构化拒绝并指引 hN', async () => {
    const events = scenarioEvents();
    const adapter = new StubAdapter(snapOf(events), seqTextsOf(events));
    const { tool } = makeRetrieve(adapter);

    const value = await runRetrieve(tool, { ref: 'b9' });
    expect(value.ok).toBe(false);
    expect(value.code).toBe('DUAL_NAMESPACE_REF');
    expect(value.retryable).toBe(true);
    expect(value.content).toBeUndefined();
    expect(value.detail).toContain('hN');
  });

  it('bN 存活但映射多块（bridge 非唯一）→ DUAL_NAMESPACE_REF', async () => {
    const events = scenarioEvents();
    const snap = snapOf(events);
    const clone: Snapshot = { ...snap, bridge: new Map(snap.bridge) };
    (clone.bridge as Map<SurfaceBlockId, HistoryBlockId[]>).set('b1', ['h2', 'h3']);
    const adapter = new StubAdapter(clone, seqTextsOf(events));
    const { tool } = makeRetrieve(adapter);

    const value = await runRetrieve(tool, { ref: 'b1' });
    expect(value.ok).toBe(false);
    expect(value.code).toBe('DUAL_NAMESPACE_REF');
    expect(value.retryable).toBe(true);
    expect(value.detail).toContain('h2');
  });

  it('未知 hN → HISTORY_BLOCK_NOT_FOUND（retryable=false，与 G9 UNKNOWN_BLOCK 分立）；畸形/缺失 ref → INVALID_RETRIEVE_ARGS', async () => {
    const events = scenarioEvents();
    const adapter = new StubAdapter(snapOf(events), seqTextsOf(events));
    const { tool } = makeRetrieve(adapter);

    const unknown = await runRetrieve(tool, { ref: 'h99' });
    expect(unknown.ok).toBe(false);
    expect(unknown.code).toBe('HISTORY_BLOCK_NOT_FOUND');
    expect(unknown.code).toBe(HISTORY_BLOCK_NOT_FOUND_CODE);
    expect(unknown.retryable).toBe(false);
    expect(unknown.detail).toContain('h0..h4');

    for (const args of [{ ref: 'x1' }, { ref: '' }, {}, { ref: 3 }, null]) {
      const value = await runRetrieve(tool, args);
      expect(value.ok, JSON.stringify(args)).toBe(false);
      expect(value.code).toBe('INVALID_RETRIEVE_ARGS');
      expect(value.retryable).toBe(true);
    }
  });

  it('快照失败按码透传（PROJECTION_NOT_REGISTERED 原样）', async () => {
    const adapter = new StubAdapter({
      ok: false,
      code: 'PROJECTION_NOT_REGISTERED',
      detail: 'not registered',
      retryable: true,
    });
    const { tool } = makeRetrieve(adapter);

    const value = await runRetrieve(tool, { ref: 'h0' });
    expect(value.ok).toBe(false);
    expect(value.code).toBe('PROJECTION_NOT_REGISTERED');
    expect(value.retryable).toBe(true);
  });
});

describe('context_retrieve 分页（§8.3 offset/limit 与 mode head|tail|window）', () => {
  function longSetup() {
    const events = longEvents();
    const adapter = new StubAdapter(snapOf(events), seqTextsOf(events));
    const { tool } = makeRetrieve(adapter);
    return { tool, adapter };
  }

  it('缺省形态：超默认窗时取头部默认窗并标注截断 + nextOffset', async () => {
    const { tool } = longSetup();
    const value = await runRetrieve(tool, { ref: 'h0' });

    expect(value.ok).toBe(true);
    expect(value.totalChars).toBe(10000);
    expect(value.content).toBe(LONG.slice(0, DEFAULT_RETRIEVE_LIMIT_CHARS));
    expect(value.truncated).toBe(true);
    expect(value.nextOffset).toBe(DEFAULT_RETRIEVE_LIMIT_CHARS);
    expect(value.offset).toBe(0);
  });

  it('mode head limit：取首窗；mode tail limit：取尾窗（offset 回报窗口起点）', async () => {
    const { tool } = longSetup();

    const head = await runRetrieve(tool, { ref: 'h0', mode: 'head', limit: 100 });
    expect(head.content).toBe(LONG.slice(0, 100));
    expect(head.offset).toBe(0);
    expect(head.truncated).toBe(true);
    expect(head.nextOffset).toBe(100);

    const tail = await runRetrieve(tool, { ref: 'h0', mode: 'tail', limit: 100 });
    expect(tail.content).toBe(LONG.slice(-100));
    expect(tail.offset).toBe(9900);
    expect(tail.truncated).toBe(true);
    expect(tail.nextOffset).toBeNull();
  });

  it('mode window 与裸 offset/limit 等价；窗尾抵总长时 nextOffset=null', async () => {
    const { tool } = longSetup();

    const win = await runRetrieve(tool, { ref: 'h0', mode: 'window', offset: 9900, limit: 200 });
    expect(win.content).toBe(LONG.slice(9900));
    expect(win.content).toHaveLength(100);
    expect(win.nextOffset).toBeNull();

    const bare = await runRetrieve(tool, { ref: 'h0', offset: 10, limit: 5 });
    expect(bare.content).toBe('01234');
    expect(bare.offset).toBe(10);
    expect(bare.nextOffset).toBe(15);
  });

  it('offset 恰达总长：空窗成功；offset 超总长 → INVALID_RETRIEVE_ARGS（detail 带总长）', async () => {
    const { tool } = longSetup();

    const eof = await runRetrieve(tool, { ref: 'h0', offset: 10000, limit: 10 });
    expect(eof.ok).toBe(true);
    expect(eof.content).toBe('');
    expect(eof.totalChars).toBe(10000);

    const over = await runRetrieve(tool, { ref: 'h0', offset: 10001, limit: 10 });
    expect(over.ok).toBe(false);
    expect(over.code).toBe('INVALID_RETRIEVE_ARGS');
    expect(over.retryable).toBe(true);
    expect(over.detail).toContain('10000');
  });

  it('非法分页入参逐项拒：limit 0/负/小数、offset 负、mode 非法、head/tail 带 offset', async () => {
    const { tool } = longSetup();
    const badArgs: Array<Record<string, unknown>> = [
      { ref: 'h0', limit: 0 },
      { ref: 'h0', limit: -1 },
      { ref: 'h0', limit: 1.5 },
      { ref: 'h0', offset: -1 },
      { ref: 'h0', offset: 2.5 },
      { ref: 'h0', mode: 'middle' },
      { ref: 'h0', mode: 'head', offset: 5 },
      { ref: 'h0', mode: 'tail', offset: 5 },
    ];
    for (const args of badArgs) {
      const value = await runRetrieve(tool, args);
      expect(value.ok, JSON.stringify(args)).toBe(false);
      expect(value.code).toBe('INVALID_RETRIEVE_ARGS');
      expect(value.retryable).toBe(true);
    }
  });
});

describe('重建期回执与 runtime 索引持有（§10）', () => {
  it('adapter 原文面缺失且 runtime 无索引 → INDEX_REBUILDING（retryable=true，永不残缺）', async () => {
    const events = scenarioEvents();
    const adapter = new StubAdapter(snapOf(events), undefined);
    const { tool } = makeRetrieve(adapter);
    const { tool: search } = makeSearch(adapter);

    const rv = await runRetrieve(tool, { ref: 'h0' });
    expect(rv.ok).toBe(false);
    expect(rv.code).toBe('INDEX_REBUILDING');
    expect(rv.retryable).toBe(true);
    expect(rv.content).toBeUndefined();

    const sv = await runSearch(search, { query: 'needle' });
    expect(sv.ok).toBe(false);
    expect(sv.code).toBe('INDEX_REBUILDING');
    expect(sv.retryable).toBe(true);
    expect(sv.hits).toBeUndefined();
  });

  it('adapter 就绪时写通 runtime 索引；adapter 面随后缺失时由已就绪索引继续服务', async () => {
    const events = scenarioEvents();
    const adapter = new StubAdapter(snapOf(events), seqTextsOf(events));
    const store = new SessionRuntimeStore();
    const { tool } = makeRetrieve(adapter, store);

    const first = await runRetrieve(tool, { ref: 'h0' });
    expect(first.ok).toBe(true);
    expect(store.isOriginIndexReady('sess-1')).toBe(true);
    expect(store.getOriginIndex('sess-1')?.texts.get(1)).toBe('ORIGINAL user alpha needle-123');

    adapter.texts = undefined;
    const second = await runRetrieve(tool, { ref: 'h0' });
    expect(second.ok).toBe(true);
    expect(second.content).toBe('ORIGINAL user alpha needle-123');
  });

  it('adapter 原文覆盖不全（缺历史 seq）→ INDEX_REBUILDING，不返回残缺结果', async () => {
    const events = scenarioEvents();
    const partial = seqTextsOf(events);
    partial.delete(4);
    const adapter = new StubAdapter(snapOf(events), partial);
    const { tool } = makeRetrieve(adapter);

    const value = await runRetrieve(tool, { ref: 'h0' });
    expect(value.ok).toBe(false);
    expect(value.code).toBe('INDEX_REBUILDING');
    expect(value.content).toBeUndefined();
  });

  it('runtime 索引持有：set/get/isReady 语义 + dispose/clear 清理（与 scheduler 态同生命周期）', () => {
    const store = new SessionRuntimeStore();
    expect(store.getOriginIndex('s1')).toBeUndefined();
    expect(store.isOriginIndexReady('s1')).toBe(false);

    const texts = new Map<number, string>([[1, 'x']]);
    store.setOriginIndex('s1', { texts, ready: true });
    expect(store.isOriginIndexReady('s1')).toBe(true);
    expect(store.getOriginIndex('s1')?.texts).toBe(texts);

    store.setOriginIndex('s1', { texts, ready: false });
    expect(store.isOriginIndexReady('s1')).toBe(false);

    store.setOriginIndex('s1', { texts, ready: true });
    store.dispose('s1');
    expect(store.getOriginIndex('s1')).toBeUndefined();

    store.setOriginIndex('s2', { texts, ready: true });
    store.clear();
    expect(store.getOriginIndex('s2')).toBeUndefined();
    expect(store.isOriginIndexReady('s2')).toBe(false);
  });
});

describe('context_search（§8.4）', () => {
  it('命中已压原文块：标注 shadowed=true、surfaceRef=null、kind 与片段', async () => {
    const events = scenarioEvents();
    const adapter = new StubAdapter(snapOf(events), seqTextsOf(events));
    const { tool } = makeSearch(adapter);

    const value = await runSearch(tool, { query: 'needle-123' });
    expect(value.ok).toBe(true);
    expect(value.truncated).toBe(false);
    expect(value.hits).toHaveLength(2);

    const [h0hit, h2hit] = value.hits ?? [];
    expect(h0hit).toMatchObject({
      historyRef: 'h0',
      surfaceRef: null,
      shadowed: true,
      kind: 'user',
    });
    expect(h0hit.snippet).toContain('needle-123');
    expect(h2hit).toMatchObject({
      historyRef: 'h2',
      surfaceRef: 'b1',
      shadowed: false,
      kind: 'user',
    });
    expect(adapter.appendCalls).toBe(0);
  });

  it('命中摘要（检查点）块：surfaceRef 为其存活表面块号，shadowed=false', async () => {
    const events = scenarioEvents();
    const adapter = new StubAdapter(snapOf(events), seqTextsOf(events));
    const { tool } = makeSearch(adapter);

    const value = await runSearch(tool, { query: 'zeta-marker' });
    expect(value.ok).toBe(true);
    expect(value.hits).toHaveLength(1);
    expect(value.hits?.[0]).toMatchObject({
      historyRef: 'h4',
      surfaceRef: 'b0',
      shadowed: false,
      kind: 'checkpoint',
    });
  });

  it('无命中：ok 空命中不截断；occurrences 计数多次命中', async () => {
    const events = [
      makeSystem(0, 'SYS'),
      makeUser(1, 'aa needle aa needle end'),
      makeAssistant(2, 'plain reply'),
    ];
    const adapter = new StubAdapter(snapOf(events), seqTextsOf(events));
    const { tool } = makeSearch(adapter);

    const none = await runSearch(tool, { query: 'zzz-not-present' });
    expect(none.ok).toBe(true);
    expect(none.hits).toEqual([]);
    expect(none.truncated).toBe(false);

    const some = await runSearch(tool, { query: 'needle' });
    expect(some.hits).toHaveLength(1);
    expect(some.hits?.[0].occurrences).toBe(2);
  });

  it('Minor-2：occurrences 为非重叠计数（split 语义：aaaa/aa → 2 而非重叠 3）', async () => {
    const events = [
      makeSystem(0, 'SYS'),
      makeUser(1, 'aaaa'),
      makeAssistant(2, 'plain reply'),
    ];
    const adapter = new StubAdapter(snapOf(events), seqTextsOf(events));
    const { tool } = makeSearch(adapter);

    const value = await runSearch(tool, { query: 'aa' });
    expect(value.ok).toBe(true);
    expect(value.hits).toHaveLength(1);
    expect(value.hits?.[0].occurrences).toBe(2);
  });

  it('空查询/非法 limit → INVALID_SEARCH_ARGS；limit 超限截断并标注', async () => {
    const events = scenarioEvents();
    const adapter = new StubAdapter(snapOf(events), seqTextsOf(events));
    const { tool } = makeSearch(adapter);

    for (const args of [{ query: '' }, { query: '   ' }, {}, { query: 'x', limit: 0 }]) {
      const value = await runSearch(tool, args);
      expect(value.ok, JSON.stringify(args)).toBe(false);
      expect(value.code).toBe('INVALID_SEARCH_ARGS');
      expect(value.retryable).toBe(true);
    }

    const limited = await runSearch(tool, { query: 'needle-123', limit: 1 });
    expect(limited.ok).toBe(true);
    expect(limited.hits).toHaveLength(1);
    expect(limited.hits?.[0].historyRef).toBe('h0');
    expect(limited.truncated).toBe(true);
  });

  it('长块命中片段上下文截断（两侧省略号，长度受限，含查询词）', async () => {
    const events = [
      makeSystem(0, 'SYS'),
      makeUser(1, 'a'.repeat(500) + 'FINDME' + 'b'.repeat(500)),
      makeAssistant(2, 'plain'),
    ];
    const adapter = new StubAdapter(snapOf(events), seqTextsOf(events));
    const { tool } = makeSearch(adapter);

    const value = await runSearch(tool, { query: 'FINDME' });
    expect(value.hits).toHaveLength(1);
    const snippet = value.hits?.[0].snippet ?? '';
    expect(snippet).toContain('FINDME');
    expect(snippet.startsWith('…')).toBe(true);
    expect(snippet.endsWith('…')).toBe(true);
    expect(snippet.length).toBeLessThanOrEqual('FINDME'.length + 80 + 2);
  });
});

describe('两工具共用防御面（session/内部错误，compress 口径）', () => {
  it('无 session → NO_SESSION（retryable=false）；subagent 标记会话走正常路径（结构修复翻面）', async () => {
    const events = scenarioEvents();
    const adapter = new StubAdapter(snapOf(events), seqTextsOf(events));
    const { tool: retrieve } = makeRetrieve(adapter);
    const { tool: search } = makeSearch(adapter);

    const rNo = await runRetrieve(retrieve, { ref: 'h0' }, {});
    expect(rNo.ok).toBe(false);
    expect(rNo.code).toBe('NO_SESSION');
    expect(rNo.retryable).toBe(false);
    const sNo = await runSearch(search, { query: 'x' }, {});
    expect(sNo.code).toBe('NO_SESSION');

    const subSession = { id: 'sess-1', header: { origin: 'subagent', delegationDepth: 1 } } as any;
    const subExec = { agent: { session: subSession }, session: subSession };
    const rSub = await runRetrieve(retrieve, { ref: 'h0' }, subExec);
    expect(rSub.ok).toBe(true);
    expect(rSub.visible).toBe(true);
    expect(rSub.content).toContain('ORIGINAL user alpha');
    const sSub = await runSearch(search, { query: 'needle-123' }, subExec);
    expect(sSub.ok).toBe(true);
    expect(sSub.visible).toBe(true);
    expect(sSub.hits?.length).toBeGreaterThanOrEqual(1);
    expect(adapter.appendCalls).toBe(0);
  });

  it('编排意外（快照面抛错）→ RETRIEVE_INTERNAL_ERROR / SEARCH_INTERNAL_ERROR 结构化回执，不穿透', async () => {
    const events = scenarioEvents();
    const adapter = new StubAdapter(snapOf(events), seqTextsOf(events));
    adapter.throwOnSnapshot = true;
    const { tool: retrieve } = makeRetrieve(adapter);
    const { tool: search } = makeSearch(adapter);

    const rv = await runRetrieve(retrieve, { ref: 'h0' });
    expect(rv.ok).toBe(false);
    expect(rv.code).toBe('RETRIEVE_INTERNAL_ERROR');
    expect(rv.retryable).toBe(false);
    expect(rv.detail).toContain('boom-snapshot');

    const sv = await runSearch(search, { query: 'x' });
    expect(sv.ok).toBe(false);
    expect(sv.code).toBe('SEARCH_INTERNAL_ERROR');
    expect(sv.retryable).toBe(false);
  });
});
