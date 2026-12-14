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
// @ts-ignore -- 项目 lib 无 Node 类型面，node:* 仅运行时存在（anchor-store.test 同口径）
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
// @ts-ignore
import { tmpdir } from 'node:os';
// @ts-ignore
import { join } from 'node:path';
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
  RETRIEVE_MANAGED_DIR,
  createContextRetrieveTool,
  createContextSearchTool,
  defaultRetrieveFileWriter,
  retrieveFileName,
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

// ── P3 Task 2：批量 / toFile / results / 并发（spec §4–§6）──────────────────

const WS_BASE = 'C:\\ws-root';

function makeRetrieveP3(
  adapter: StubAdapter,
  opts: {
    writeImpl?: (path: string, content: string) => Promise<void>;
    cwd?: string | undefined;
    /** true = 不注入 stub 写入器，走生产默认写入器（真 fs 用例）。 */
    realWriter?: boolean;
  } = {},
) {
  const writeCalls: Array<{ path: string; content: string }> = [];
  const store = new SessionRuntimeStore();
  const tool = createContextRetrieveTool({
    adapter: adapter as any,
    store,
    config: cfg(),
    ...(opts.realWriter === true
      ? {}
      : {
          writeFile: async (path: string, content: string) => {
            writeCalls.push({ path, content });
            await opts.writeImpl?.(path, content);
          },
        }),
    resolveWorkspaceCwd: () => opts.cwd === undefined ? WS_BASE : opts.cwd,
  } as any);
  return { tool, store, writeCalls };
}

const execWithSession = (session: any) => ({ agent: { session }, session });

describe('P3 批量结构层与部分成功（spec §5）', () => {
  it('ref 与 items 同传 / 空 items / 超 20 项 / items 非数组 / 项非对象 → 整批 INVALID 且 results 空', async () => {
    const events = scenarioEvents();
    const adapter = new StubAdapter(snapOf(events), seqTextsOf(events));
    const { tool } = makeRetrieveP3(adapter);
    const bad: unknown[] = [
      { ref: 'h0', items: [{ ref: 'h0' }] },
      { items: [] },
      { items: Array.from({ length: 21 }, () => ({ ref: 'h0' })) },
      { items: 'h0' },
      { items: [null] },
      { items: [{ ref: 'h0' }, 3] },
    ];
    for (const args of bad) {
      const value = await runRetrieve(tool, args);
      expect(value.ok, JSON.stringify(args)).toBe(false);
      expect(value.code).toBe('INVALID_RETRIEVE_ARGS');
      expect(value.retryable).toBe(true);
      expect(value.results).toEqual([]);
    }
  });

  it('批量混合结局逐项分列、部分成功不毒化、一份快照', async () => {
    const events = scenarioEvents();
    const adapter = new StubAdapter(snapOf(events), seqTextsOf(events));
    const { tool, writeCalls } = makeRetrieveP3(adapter);
    const before = adapter.snapshotCalls;
    const value = await runRetrieve(tool, {
      items: [
        { ref: 'h0' },
        { ref: 'h99' },
        { ref: 'b9' },
        { ref: 'h2', offset: 99999 },
        { ref: 'h2', mode: 'tail', limit: 3 },
      ],
    });
    expect(value.ok).toBe(false);
    expect(value.code).toBeUndefined();
    expect(value.results.map((r) => r.outcome)).toEqual(['ok', 'failed', 'failed', 'failed', 'ok']);
    expect(value.results[0].content).toBe('ORIGINAL user alpha needle-123');
    expect(value.results[0].destination).toBe('context');
    expect(value.results[1].code).toBe('HISTORY_BLOCK_NOT_FOUND');
    expect(value.results[1].resolvedRef).toBeUndefined();
    expect(value.results[2].code).toBe('DUAL_NAMESPACE_REF');
    expect(value.results[3].code).toBe('INVALID_RETRIEVE_ARGS');
    expect(value.results[3].resolvedRef).toBe('h2');
    expect(value.results[3].content).toBeUndefined();
    expect(value.results[4].content).toBe('123');
    expect(value.text).toContain('retryable=false');
    expect(adapter.snapshotCalls - before).toBe(1);
    expect(writeCalls).toEqual([]);
    expect(adapter.appendCalls).toBe(0);
  });

  it('未知字段在 execute 层忽略（单与批）', async () => {
    const events = scenarioEvents();
    const adapter = new StubAdapter(snapOf(events), seqTextsOf(events));
    const { tool } = makeRetrieveP3(adapter);
    const single = await runRetrieve(tool, { ref: 'h0', bogus: 1 });
    expect(single.ok).toBe(true);
    const batch = await runRetrieve(tool, { items: [{ ref: 'h0', bogus: 2 }] });
    expect(batch.ok).toBe(true);
    expect(batch.results[0].outcome).toBe('ok');
  });
});

describe('P3 单 ref 兼容镜像与 B-1 三码（spec §6.1）', () => {
  it('单 ref 成功：顶层旧字段不变 + destination/results 增量', async () => {
    const events = scenarioEvents();
    const adapter = new StubAdapter(snapOf(events), seqTextsOf(events));
    const { tool } = makeRetrieveP3(adapter);
    const value = await runRetrieve(tool, { ref: 'h0' });
    expect(value.ok).toBe(true);
    expect(value.content).toBe('ORIGINAL user alpha needle-123');
    expect(value.destination).toBe('context');
    expect(value.results).toHaveLength(1);
    expect(value.results[0].content).toBe(value.content);
    expect(value.results[0].resolvedRef).toBe('h0');
    expect(value.code).toBeUndefined();
    expect(value.text).toContain('ORIGINAL user alpha needle-123');
  });

  it('B-1 单 ref 失败三例：顶层三码镜像 results[0] 且文本为 rejected 单行', async () => {
    const events = scenarioEvents();
    const adapter = new StubAdapter(snapOf(events), seqTextsOf(events));
    const { tool } = makeRetrieveP3(adapter, {
      writeImpl: async () => { throw new Error('disk full'); },
    });
    const unknown = await runRetrieve(tool, { ref: 'h99' });
    expect(unknown.ok).toBe(false);
    expect(unknown.code).toBe('HISTORY_BLOCK_NOT_FOUND');
    expect(unknown.code).toBe(unknown.results[0].code);
    expect(unknown.detail).toBe(unknown.results[0].detail);
    expect(unknown.retryable).toBe(unknown.results[0].retryable);
    expect(unknown.text).toContain('context_retrieve rejected: HISTORY_BLOCK_NOT_FOUND');
    expect(unknown.results).toHaveLength(1);

    const win = await runRetrieve(tool, { ref: 'h0', offset: 99999 });
    expect(win.code).toBe('INVALID_RETRIEVE_ARGS');
    expect(win.results[0].resolvedRef).toBe('h0');
    expect(win.results[0].content).toBeUndefined();

    const wf = await runRetrieve(tool, { ref: 'h0', toFile: true });
    expect(wf.ok).toBe(false);
    expect(wf.code).toBe('TO_FILE_WRITE_FAILED');
    expect(wf.retryable).toBe(false);
    expect(wf.content).toBeUndefined();
    expect(wf.results[0].destination).toBeUndefined();
    expect(wf.text).not.toContain('ORIGINAL user alpha');
  });
});

describe('P3 toFile 落盘（spec §4，stub 写入器面）', () => {
  it('全文导出：文件名与落点、内容逐字、回执无 content', async () => {
    const events = scenarioEvents();
    const adapter = new StubAdapter(snapOf(events), seqTextsOf(events));
    const { tool, writeCalls } = makeRetrieveP3(adapter);
    const value = await runRetrieve(tool, { ref: 'h0', toFile: true });
    expect(value.ok).toBe(true);
    expect(value.destination).toBe('file');
    expect(value.content).toBeUndefined();
    expect(value.results[0].content).toBeUndefined();
    expect(writeCalls).toHaveLength(1);
    expect(writeCalls[0].path).toContain('.dsh_context_strata');
    expect(writeCalls[0].path.endsWith('sess-1-h0.txt')).toBe(true);
    expect(writeCalls[0].content).toBe('ORIGINAL user alpha needle-123');
    expect(value.writtenTo).toBe(writeCalls[0].path);
    expect(value.writtenChars).toBe('ORIGINAL user alpha needle-123'.length);
    expect(value.totalChars).toBe(value.writtenChars);
    expect(value.truncated).toBe(false);
    expect(value.text).not.toContain('ORIGINAL user alpha');
    expect(value.text).toContain(writeCalls[0].path);
    expect(adapter.appendCalls).toBe(0);
  });

  it('显式窗只写窗且文件名带起止段；bN 入参取 resolvedRef 块号', async () => {
    const adapter = new StubAdapter(snapOf(longEvents()), seqTextsOf(longEvents()));
    const { tool, writeCalls } = makeRetrieveP3(adapter);
    const win = await runRetrieve(tool, { ref: 'h0', offset: 10, limit: 5, toFile: true });
    expect(win.ok).toBe(true);
    expect(writeCalls[0].path.endsWith('sess-1-h0-10-15.txt')).toBe(true);
    expect(writeCalls[0].content).toBe('01234');
    expect(win.writtenChars).toBe(5);
    expect(win.truncated).toBe(true);
    expect(win.nextOffset).toBe(15);

    const events = scenarioEvents();
    const adapter2 = new StubAdapter(snapOf(events), seqTextsOf(events));
    const t2 = makeRetrieveP3(adapter2);
    const byB = await runRetrieve(t2.tool, { ref: 'b1', toFile: true });
    expect(byB.ok).toBe(true);
    expect(t2.writeCalls[0].path.endsWith('sess-1-h2.txt')).toBe(true);
    expect(t2.writeCalls[0].content).toBe('live user delta needle-123');
  });

  it('会话 ID 不合规 / 基为相对路径 → TO_FILE_UNAVAILABLE 且写入器零调用', async () => {
    const events = scenarioEvents();
    const adapter = new StubAdapter(snapOf(events), seqTextsOf(events));
    const { tool, writeCalls } = makeRetrieveP3(adapter);
    const badSession = { id: 'a/b', header: {} } as any;
    const v1 = await runRetrieve(tool, { ref: 'h0', toFile: true }, execWithSession(badSession));
    expect(v1.ok).toBe(false);
    expect(v1.code).toBe('TO_FILE_UNAVAILABLE');
    expect(v1.retryable).toBe(true);
    const longSession = { id: 'x'.repeat(181), header: {} } as any;
    const v2 = await runRetrieve(tool, { ref: 'h0', toFile: true }, execWithSession(longSession));
    expect(v2.code).toBe('TO_FILE_UNAVAILABLE');
    expect(writeCalls).toEqual([]);

    const rel = makeRetrieveP3(new StubAdapter(snapOf(events), seqTextsOf(events)), { cwd: 'relative/path' });
    const v3 = await runRetrieve(rel.tool, { ref: 'h0', toFile: true });
    expect(v3.code).toBe('TO_FILE_UNAVAILABLE');
    expect(rel.writeCalls).toEqual([]);
  });

  it('占键：同批同名后到拒、不占键者放行、写失败首项仍占键', async () => {
    const events = scenarioEvents();
    const mk = (writeImpl?: (p: string, c: string) => Promise<void>) =>
      makeRetrieveP3(new StubAdapter(snapOf(events), seqTextsOf(events)), { writeImpl });

    const dup = mk();
    const v1 = await runRetrieve(dup.tool, { items: [{ ref: 'h0', toFile: true }, { ref: 'h0', toFile: true }] });
    expect(v1.results.map((r) => r.outcome)).toEqual(['ok', 'failed']);
    expect(v1.results[1].code).toBe('DUPLICATE_TO_FILE_PATH');
    expect(dup.writeCalls).toHaveLength(1);

    const diffWin = mk();
    const v2 = await runRetrieve(diffWin.tool, {
      items: [{ ref: 'h0', toFile: true }, { ref: 'h0', toFile: true, limit: 5 }],
    });
    expect(v2.ok).toBe(true);
    expect(diffWin.writeCalls).toHaveLength(2);
    expect(diffWin.writeCalls[0].path).not.toBe(diffWin.writeCalls[1].path);

    const firstFailsWindow = mk();
    const v3 = await runRetrieve(firstFailsWindow.tool, {
      items: [{ ref: 'h0', toFile: true, offset: 99999 }, { ref: 'h0', toFile: true }],
    });
    expect(v3.results.map((r) => r.outcome)).toEqual(['failed', 'ok']);
    expect(firstFailsWindow.writeCalls).toHaveLength(1);

    const firstFailsWrite = mk(async () => { throw new Error('no space'); });
    const v4 = await runRetrieve(firstFailsWrite.tool, {
      items: [{ ref: 'h0', toFile: true }, { ref: 'h0', toFile: true }],
    });
    expect(v4.results[0].code).toBe('TO_FILE_WRITE_FAILED');
    expect(v4.results[1].code).toBe('DUPLICATE_TO_FILE_PATH');
    expect(firstFailsWrite.writeCalls).toHaveLength(1);

    const alias = mk();
    const v5 = await runRetrieve(alias.tool, {
      items: [{ ref: 'b1', toFile: true }, { ref: 'h2', toFile: true }],
    });
    expect(v5.results[1].code).toBe('DUPLICATE_TO_FILE_PATH');
    expect(alias.writeCalls).toHaveLength(1);
  });

  it('toFile 非布尔逐项拒；inline 项不调用写入器', async () => {
    const events = scenarioEvents();
    const adapter = new StubAdapter(snapOf(events), seqTextsOf(events));
    const { tool, writeCalls } = makeRetrieveP3(adapter);
    const bad = await runRetrieve(tool, { ref: 'h0', toFile: 'x.txt' });
    expect(bad.ok).toBe(false);
    expect(bad.code).toBe('INVALID_RETRIEVE_ARGS');
    const batch = await runRetrieve(tool, { items: [{ ref: 'h0' }, { ref: 'h2', toFile: true }] });
    expect(batch.ok).toBe(true);
    expect(writeCalls).toHaveLength(1);
  });
});

describe('P3 并发分流与声明面（spec §4.4/§5.1）', () => {
  it('isConcurrencySafe 函数形：含真值 toFile 为 false，畸形 args 为 true 不抛', async () => {
    const events = scenarioEvents();
    const adapter = new StubAdapter(snapOf(events), seqTextsOf(events));
    const { tool } = makeRetrieveP3(adapter);
    const fn = (tool as any).isConcurrencySafe as (a: unknown) => boolean;
    expect(typeof fn).toBe('function');
    expect(fn({})).toBe(true);
    expect(fn({ ref: 'h0' })).toBe(true);
    expect(fn({ ref: 'h0', toFile: true })).toBe(false);
    expect(fn({ items: [{ ref: 'h0' }, { ref: 'h1', toFile: true }] })).toBe(false);
    expect(fn(null)).toBe(true);
    expect(fn({ items: 'x' })).toBe(true);
    expect(fn(3)).toBe(true);
  });

  it('schema 形态（宽松项 + toFile 布尔声明）与输出字段、描述语义关键词', async () => {
    const events = scenarioEvents();
    const adapter = new StubAdapter(snapOf(events), seqTextsOf(events));
    const { tool } = makeRetrieveP3(adapter);
    const params = tool.parameters as any;
    expect(params.required).toBeUndefined();
    expect(params.properties.items.items.required).toBeUndefined();
    // 更正（2026-12-14 真机 P3-A）：toFile 必须声明 type:'boolean'——真机 model
    // 面参数按 schema 类型解码，未声明 type 的属性到达 execute 恒为字符串 "true"，
    // 顶层布尔开关会被 execute 自身的 typeof 校验拒（ACCEPTANCE §2.7 P3-A 行）。
    expect(params.properties.items.items.properties.toFile.type).toBe('boolean');
    expect(params.properties.toFile.type).toBe('boolean');
    const out = (tool.output.schema.properties ?? {}) as Record<string, any>;
    expect(out.results?.type).toBe('array');
    expect(out.destination?.type).toBe('string');
    expect(out.writtenTo?.type).toBe('string');
    expect(out.writtenChars?.type).toBe('number');
    expect(tool.description).toContain('items');
    expect(tool.description).toContain('.dsh_context_strata');
    expect(tool.description).toContain('context_search');
  });
});

/**
 * P3 Task 4 文案终稿（spec §7 落点三分工）：事实句在工具描述、参数规则在参数
 * 所属面只出现一次。断言为终稿字面子串（较 Task 2 的关键词断言收紧，不放宽）。
 */
describe('P3 Task 4 文案终稿（spec §7）', () => {
  const mk = () => {
    const events = scenarioEvents();
    const adapter = new StubAdapter(snapOf(events), seqTextsOf(events));
    return makeRetrieveP3(adapter);
  };

  it('retrieve 描述三事实句齐备：先搜后取、批量逐项、ok=false 看 results', () => {
    const { tool } = mk();
    const d = tool.description as string;
    expect(d).toContain('When you do not know the hN, use context_search to locate it first');
    expect(d).toContain('Batch form: pass items[]');
    expect(d).toContain('each item is judged independently and reported in results');
    expect(d).toContain('on ok=false read results per item');
  });

  it('toFile 规则句只在参数面单现（描述只给去向，不复述规则）', () => {
    const { tool } = mk();
    const d = tool.description as string;
    const params = tool.parameters as any;
    const topParam = String(params.properties.toFile.description ?? '');
    const itemParam = String(params.properties.items.items.properties.toFile.description ?? '');

    // 规则要点只在参数面出现：布尔开关、托管目录、无路径参数、显式窗写窗、覆盖自有副本
    expect(topParam).toContain('boolean switch');
    expect(topParam).toContain('.dsh_context_strata');
    expect(topParam).toContain('no path parameter');
    expect(topParam).toContain('explicit window writes that window');
    expect(topParam).toContain('overwrites only the plugin');
    // 描述侧不复述规则：不得出现参数级措辞
    expect(d).not.toContain('no path parameter');
    expect(d).not.toContain('overwrites only the plugin');
    // 参数面只出现一次（项级指向顶层，不重复整段规则）
    expect(itemParam).toContain('same rules as the top-level toFile parameter');
    expect(itemParam).not.toContain('no path parameter');
  });

  it('search 尾句扩为窄窗或落盘指向，且不复述 toFile 参数细节', () => {
    const events = scenarioEvents();
    const adapter = new StubAdapter(snapOf(events), seqTextsOf(events));
    const tool = createContextSearchTool({
      adapter: adapter as any,
      store: new SessionRuntimeStore(),
      config: cfg(),
    } as any);
    const d = tool.description as string;
    expect(d).toContain('context_retrieve on an hN for exact text');
    expect(d).toContain('narrow window or toFile');
    expect(d).not.toContain('.dsh_context_strata');
    expect(d).not.toContain('no path parameter');
  });
});

// ── P3 Task 3：默认写入器真 fs（原子替换 / 覆盖 / 托管目录零越界）────────────

const isPosix = (): boolean => (globalThis as any).process?.platform !== 'win32';

/** 临时根：系统 tmp 下唯一目录，用例内外均清理（AGENTS.md：临时测试用完即删）。 */
async function withTempRoot(fn: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'p3-retrieve-')) as string;
  try {
    await fn(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe('P3 Task 3 真 fs：默认写入器（spec §4.2 原子替换）', () => {
  it('全文导出：托管目录递归创建、内容逐字、无 .tmp 残留、根下零新增', async () => {
    await withTempRoot(async (root) => {
      const name = retrieveFileName('sess-1', 'h0', null) as string;
      const managed = join(root, RETRIEVE_MANAGED_DIR);
      const target = join(managed, name);
      await defaultRetrieveFileWriter(target, 'VERBATIM-CONTENT');

      expect(await readFile(target, 'utf8')).toBe('VERBATIM-CONTENT');
      // 根下除托管目录外零新增；托管目录内除目标文件外无 .tmp 残留
      expect(await readdir(root)).toEqual([RETRIEVE_MANAGED_DIR]);
      expect(await readdir(managed)).toEqual([name]);
      if (isPosix()) {
        expect((await stat(managed)).mode & 0o777).toBe(0o700);
        expect((await stat(target)).mode & 0o777).toBe(0o600);
      }
    });
  });

  it('同块同范围二次写更短内容：覆盖（截断）且无旧内容残余', async () => {
    await withTempRoot(async (root) => {
      const name = retrieveFileName('sess-1', 'h0', { start: 0, end: 20 }) as string;
      const managed = join(root, RETRIEVE_MANAGED_DIR);
      const target = join(managed, name);
      await defaultRetrieveFileWriter(target, 'AAAAAAAAAAAAAAAAAAAA');
      await defaultRetrieveFileWriter(target, 'BBBB');

      expect(await readFile(target, 'utf8')).toBe('BBBB');
      expect(await readdir(managed)).toEqual([name]);
    });
  });

  it('同块不同范围：两文件并存且互不覆盖', async () => {
    await withTempRoot(async (root) => {
      const a = retrieveFileName('sess-1', 'h0', { start: 0, end: 5 }) as string;
      const b = retrieveFileName('sess-1', 'h0', { start: 5, end: 10 }) as string;
      expect(a).not.toBe(b);
      const managed = join(root, RETRIEVE_MANAGED_DIR);
      await defaultRetrieveFileWriter(join(managed, a), '01234');
      await defaultRetrieveFileWriter(join(managed, b), '56789');

      expect(await readFile(join(managed, a), 'utf8')).toBe('01234');
      expect(await readFile(join(managed, b), 'utf8')).toBe('56789');
      expect((await readdir(managed)).sort()).toEqual([a, b].sort());
    });
  });

  it('rename 失败（目标为非空同名目录）：抛错、既有目标完好、无 .tmp 残留', async () => {
    await withTempRoot(async (root) => {
      const name = retrieveFileName('sess-1', 'h0', null) as string;
      const managed = join(root, RETRIEVE_MANAGED_DIR);
      const target = join(managed, name);
      // 故障注入：目标路径被非空目录占据 → rename(临时文件 → 目录) 必失败
      await mkdir(target, { recursive: true });
      await writeFile(join(target, 'keep.txt'), 'KEEP');

      await expect(defaultRetrieveFileWriter(target, 'NEW')).rejects.toThrow();

      // 既有目标内容不被破坏，且临时文件已清理（托管目录内只剩原目标目录）
      expect(await readFile(join(target, 'keep.txt'), 'utf8')).toBe('KEEP');
      expect(await readdir(managed)).toEqual([name]);
    });
  });

  it('工具面真 fs：toFile 落盘到临时根托管目录，回执 writtenTo 指向该路径且无正文', async () => {
    await withTempRoot(async (root) => {
      const events = scenarioEvents();
      const adapter = new StubAdapter(snapOf(events), seqTextsOf(events));
      const { tool } = makeRetrieveP3(adapter, { cwd: root, realWriter: true });
      const value = await runRetrieve(tool, { ref: 'h0', toFile: true });

      const expected = join(root, RETRIEVE_MANAGED_DIR, 'sess-1-h0.txt');
      expect(value.ok).toBe(true);
      expect(value.writtenTo).toBe(expected);
      expect(await readFile(expected, 'utf8')).toBe('ORIGINAL user alpha needle-123');
      expect(await readdir(root)).toEqual([RETRIEVE_MANAGED_DIR]);
      expect(await readdir(join(root, RETRIEVE_MANAGED_DIR))).toEqual(['sess-1-h0.txt']);
      expect(value.text).not.toContain('ORIGINAL user alpha');
    });
  });
});
