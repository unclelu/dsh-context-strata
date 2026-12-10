/**
 * Task 9 — side-map 重建契约测试（设计 §8.3/§8.4、§10；M4 出口）。
 *
 * 真实宿主会话（harness，无真实模型调用）：
 * - adapter 在投影 unit `apply` 折叠期捕获节点原文形成易失 side-map
 *   （`getOriginTexts` 只读动作），冷重放后逐字可恢复（含已被真实四连
 *   事务压掉的原文）；`buildSideMap`（纯核心）对译文事件流的逐块拼接
 *   与日志原文逐字一致，且与快照 historyBlocks 同号对齐。
 * - 压后 hN 不变：压缩前后同一原文 seq 的历史块号一致（真实
 *   `appendOurTransaction` 落盘路径）。
 * - 工具面直打真实 adapter：shadowed 原文经 `context_retrieve` 逐字取回；
 *   `context_search` 对已压块标注 shadowed + surfaceRef=null，对摘要块
 *   标注存活表面块号。
 * - 重建期：stub handle 绕过 apply 捕获（状态直出无原文索引）→
 *   `getOriginTexts` 为 undefined → 工具回 `INDEX_REBUILDING` 结构化
 *   回执，永不残缺（§10）。
 * - 注册面：installStrata 经共用 `when` 出口注册两工具——父/fork 会话
 *   resolve 声明集含 `context_retrieve`/`context_search`，subagent 排除
 *   （验收走 resolve+definitions，`tools.get()` 不应用 when，见 LESSONS）。
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_PLUGIN_CONFIG } from '../../src/config.js';
import { buildSideMap, reduceEvents } from '../../src/core/projection.js';
import {
  HostAdapter,
  translateSessionEvent,
  type SnapshotResult,
} from '../../src/host/adapter.js';
import { installStrata } from '../../src/index.js';
import { SessionRuntimeStore } from '../../src/runtime.js';
import {
  CONTEXT_RETRIEVE_TOOL_NAME,
  CONTEXT_SEARCH_TOOL_NAME,
  createContextRetrieveTool,
  createContextSearchTool,
  type ContextRetrieveValue,
  type ContextSearchValue,
} from '../../src/tools/retrieve.js';
import {
  LONG_TEXT,
  append1,
  appendExchange,
  appendOurTransaction,
  appendRequestHeader,
  appendSystem,
  createAgentStack,
  createMeterStack,
  createProbeSession,
  loadHost,
  probeLog,
  PROBE_MODEL,
  PROBE_PROVIDER,
  type HostBundle,
} from './harness.js';

const isFailure = (r: SnapshotResult): boolean => (r as { ok?: boolean }).ok === false;
const asSnap = (r: SnapshotResult) => {
  if (isFailure(r)) throw new Error(`expected snapshot, got failure ${JSON.stringify(r)}`);
  return r as Exclude<SnapshotResult, { ok: false }>;
};

async function makeAdapterOnMeterStack() {
  const host: HostBundle = await loadHost();
  const { ctx, dispose } = await createMeterStack(host);
  const adapter = new HostAdapter(ctx);
  await adapter.registerProjectionUnit();
  return { host, ctx, adapter, dispose };
}

const USER_ORIG = 'SM1-orig-user-alpha needle-sm';
const SUMMARY_TEXT = 'SM1 summary zeta-marker';

/** 种子：system + header + turn0（ex1 将被压，ex2 存活）+ turn/end，返回 ex1 seqs。 */
function seedSession(session: any, host: HostBundle) {
  appendSystem(session);
  appendRequestHeader(session);
  append1(session, ['turn/start', { turn: 0 }]);
  const ex1 = appendExchange(session, host, {
    turn: 0, step: 1, userText: USER_ORIG, assistantText: LONG_TEXT,
  });
  const ex2 = appendExchange(session, host, {
    turn: 0, step: 2, userText: 'SM1-live-user', assistantText: 'SM1-live-assistant',
  });
  append1(session, ['turn/end', { turn: 0 }]);
  return { ex1, ex2 };
}

describe('side-map rebuild over real sessions (§10 不变量 + M4 出口)', () => {
  it('真实四连事务压后：adapter 原文捕获逐字恢复 shadowed 原文，hN 压后不变', async () => {
    const { host, adapter, dispose } = await makeAdapterOnMeterStack();
    try {
      const { session } = await createProbeSession('t9-sidemap');
      const { ex1 } = seedSession(session, host);

      const snapPre = asSnap(adapter.getSnapshot(session));
      const hUserPre = snapPre.historyBlocks.find((b) => b.seqs.includes(ex1.userSeq))?.id;
      const hAsstPre = snapPre.historyBlocks.find((b) => b.seqs.includes(ex1.assistantSeq))?.id;
      expect(hUserPre).toBeDefined();
      expect(hAsstPre).toBeDefined();

      appendOurTransaction(session, host, {
        compactionId: 'sm1-tx-1',
        shadowedSeqs: [ex1.userSeq, ex1.assistantSeq],
        turn: null,
        summaryText: SUMMARY_TEXT,
      });

      const snapPost = asSnap(adapter.getSnapshot(session));
      const hUserPost = snapPost.historyBlocks.find((b) => b.seqs.includes(ex1.userSeq));
      const hAsstPost = snapPost.historyBlocks.find((b) => b.seqs.includes(ex1.assistantSeq));
      // hN 终身稳定：同一原文 seq 压后同号；被压块保留并标记 shadowed
      expect(hUserPost?.id).toBe(hUserPre);
      expect(hAsstPost?.id).toBe(hAsstPre);
      expect(hUserPost?.shadowed).toBe(true);
      const summaryBlock = snapPost.historyBlocks.find((b) => b.kind === 'checkpoint');
      expect(summaryBlock).toBeDefined();

      // adapter 易失捕获：真实折叠期原文逐字（含已 shadow 的两条）
      const texts = adapter.getOriginTexts(session);
      expect(texts).toBeDefined();
      expect(texts?.get(ex1.userSeq)).toBe(USER_ORIG);
      expect(texts?.get(ex1.assistantSeq)).toBe(LONG_TEXT);

      // 纯核心 buildSideMap 对日志译文流的逐块拼接与原文逐字一致（M4 出口断言）
      const coreEvents = session.snapshotEvents().map((e: any) => translateSessionEvent(e));
      const sideMap = buildSideMap(coreEvents);
      expect(sideMap.get(hUserPre!)).toBe(USER_ORIG);
      expect(sideMap.get(hAsstPre!)).toBe(LONG_TEXT);
      expect(sideMap.get(summaryBlock!.id)).toBe(SUMMARY_TEXT);
      // 与快照 historyBlocks 逐块同号对齐（分段单源）
      for (const hb of snapPost.historyBlocks) {
        const expected = hb.seqs.map((s) => texts?.get(s) ?? '').join('');
        expect(sideMap.get(hb.id), hb.id).toBe(expected);
      }
      probeLog('[T9] side-map verbatim rebuild incl shadowed originals; hN stable across real transaction');
    } finally {
      await dispose();
    }
  });

  it('工具直打真实 adapter：retrieve 取回 shadowed 原文逐字；search 标注已压/摘要块', async () => {
    const { host, adapter, dispose } = await makeAdapterOnMeterStack();
    try {
      const { session } = await createProbeSession('t9-tools');
      const { ex1 } = seedSession(session, host);
      appendOurTransaction(session, host, {
        compactionId: 'sm1-tx-2',
        shadowedSeqs: [ex1.userSeq, ex1.assistantSeq],
        turn: null,
        summaryText: SUMMARY_TEXT,
      });

      const snapPost = asSnap(adapter.getSnapshot(session));
      const hUser = snapPost.historyBlocks.find((b) => b.seqs.includes(ex1.userSeq))!.id;
      const hSummary = snapPost.historyBlocks.find((b) => b.kind === 'checkpoint')!.id;

      const deps = {
        adapter,
        store: new SessionRuntimeStore(),
        config: { ...DEFAULT_PLUGIN_CONFIG, promptLocale: 'en' as const },
      };
      const retrieveTool = createContextRetrieveTool(deps);
      const searchTool = createContextSearchTool(deps);
      const exec = { agent: { session }, session } as never;

      const rv = (await retrieveTool.execute({ ref: hUser }, exec)) as ContextRetrieveValue;
      expect(rv.ok).toBe(true);
      expect(rv.content).toBe(USER_ORIG);
      expect(rv.shadowed).toBe(true);
      expect(rv.resolvedRef).toBe(hUser);

      const sv = (await searchTool.execute({ query: 'needle-sm' }, exec)) as ContextSearchValue;
      expect(sv.ok).toBe(true);
      expect(sv.hits).toHaveLength(1);
      expect(sv.hits?.[0]).toMatchObject({
        historyRef: hUser,
        surfaceRef: null,
        shadowed: true,
      });

      const sv2 = (await searchTool.execute({ query: 'zeta-marker' }, exec)) as ContextSearchValue;
      expect(sv2.hits).toHaveLength(1);
      expect(sv2.hits?.[0]).toMatchObject({
        historyRef: hSummary,
        surfaceRef: 'b0',
        shadowed: false,
      });
      probeLog('[T9] tools over real adapter: shadowed retrieve verbatim; search annotates state');
    } finally {
      await dispose();
    }
  });

  it('重建期：捕获面不可得（stub handle 直出状态）→ INDEX_REBUILDING 结构化回执', async () => {
    const { host, ctx, dispose } = await makeAdapterOnMeterStack();
    try {
      const { session } = await createProbeSession('t9-rebuilding');
      seedSession(session, host);

      // stub handle：stateOf 直出 reducer 全量折叠（绕过 unit apply 捕获），
      // 模拟 checkpoint 恢复前缀/冷启动未走完一遍 apply 的重建中态。
      const stubHandle = {
        stateOf: () =>
          reduceEvents(session.snapshotEvents().map((e: any) => translateSessionEvent(e))),
      };
      const adapter = new HostAdapter(ctx, stubHandle as never);
      expect(asSnap(adapter.getSnapshot(session)).historyBlocks.length).toBeGreaterThan(0);
      expect(adapter.getOriginTexts(session)).toBeUndefined();

      const retrieveTool = createContextRetrieveTool({
        adapter,
        store: new SessionRuntimeStore(),
        config: { ...DEFAULT_PLUGIN_CONFIG, promptLocale: 'en' },
      });
      const exec = { agent: { session }, session } as never;
      const rv = (await retrieveTool.execute({ ref: 'h0' }, exec)) as ContextRetrieveValue;
      expect(rv.ok).toBe(false);
      expect(rv.code).toBe('INDEX_REBUILDING');
      expect(rv.retryable).toBe(true);
      expect(rv.content).toBeUndefined();
      probeLog('[T9] rebuilding receipt locked when origin capture unavailable');
    } finally {
      await dispose();
    }
  });
});

describe('registration via shared when exit (subagent hidden, fork visible)', () => {
  it('resolve 声明集：父/fork 含 context_retrieve + context_search，subagent 双双排除', async () => {
    const host: HostBundle = await loadHost();
    const stack = await createAgentStack(host, { label: 't9-when' });
    try {
      await installStrata(stack.ctx, { ...DEFAULT_PLUGIN_CONFIG, promptLocale: 'en' });
      const parent = stack.agent;
      parent.followup(host.createUserMessage({
        source: { kind: 'user' }, content: [{ type: 'text', text: 't9 when probe parent' }],
      }));
      await parent.whenIdle();

      const parentEvents = parent.session.snapshotEvents();
      const forkHandle = await stack.ctx.agents.create({
        sessionId: host.SessionId(`t9-when-fork-${Date.now()}`),
        seed: parentEvents,
        meta: { isSeeded: true },
        inheritedEventCount: parentEvents.length,
        agentOptions: { provider: PROBE_PROVIDER, model: PROBE_MODEL },
      });
      const childAgent = forkHandle.agent;
      expect(childAgent.session.header.isSeeded).toBe(true);

      const subHandle = await stack.ctx.agents.create({
        sessionId: host.SessionId(`t9-when-sub-${Date.now()}`),
        meta: { origin: 'subagent', parentSession: parent.session.id, delegationDepth: 1 },
        agentOptions: { provider: PROBE_PROVIDER, model: PROBE_MODEL },
      });
      const subAgent = subHandle.agent;
      expect(subAgent.session.header.origin).toBe('subagent');

      const namesFor = async (agent: unknown): Promise<string[]> => {
        const toolSet = await stack.ctx.tools.resolve({
          agent,
          modelSelection: { provider: PROBE_PROVIDER, model: PROBE_MODEL },
          signal: { throwIfAborted() { /* probe */ } },
        });
        try {
          return stack.ctx.tools.definitions(agent, toolSet).map((d: any) => d.name) as string[];
        } finally {
          toolSet.dispose?.();
        }
      };

      for (const name of [CONTEXT_RETRIEVE_TOOL_NAME, CONTEXT_SEARCH_TOOL_NAME]) {
        expect(await namesFor(parent), `parent:${name}`).toContain(name);
        expect(await namesFor(childAgent), `fork:${name}`).toContain(name);
        expect(await namesFor(subAgent), `subagent:${name}`).not.toContain(name);
      }
      probeLog('[T9] when-gated visibility: parent+fork contain retrieve/search, subagent excludes both');
      await forkHandle.dispose?.();
      await subHandle.dispose?.();
    } finally {
      await stack.dispose();
    }
  });
});
