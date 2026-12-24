/**
 * side-map 重建契约测试。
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
 *   回执，永不残缺。
 * - 注册面：installStrata 经共用 `when` 出口注册两工具——父/fork/subagent
 *   会话 resolve 声明集均含 `context_retrieve`/`context_search`（结构修复后
 *   子会话同权，when 恒放行；核查走 resolve+definitions）。
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_PLUGIN_CONFIG } from '../../src/config.js';
import { mintStepTokens } from '../../src/core/types.js';
import { buildSideMap, reduceEvents } from '../../src/core/projection.js';
import {
  HostAdapter,
  translateSessionEvent,
  type SnapshotResult,
} from '../../src/host/adapter.js';
import { PROJECTION_STATE_VERSION, PROJECTION_UNIT_KEY } from '../../src/host/projection-unit.js';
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
  loadHostModule,
  probeLog,
  toolCallStream,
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

const USER_ORIG = 'SIDEMAP-orig-user-alpha needle-sm';
const SUMMARY_TEXT = 'SIDEMAP summary zeta-marker';

/** 种子：system + header + turn0（ex1 将被压，ex2 存活）+ turn/end，返回 ex1 seqs。 */
function seedSession(session: any, host: HostBundle) {
  appendSystem(session);
  appendRequestHeader(session);
  append1(session, ['turn/start', { turn: 0 }]);
  const ex1 = appendExchange(session, host, {
    turn: 0, step: 1, userText: USER_ORIG, assistantText: LONG_TEXT,
  });
  const ex2 = appendExchange(session, host, {
    turn: 0, step: 2, userText: 'SIDEMAP-live-user', assistantText: 'SIDEMAP-live-assistant',
  });
  append1(session, ['turn/end', { turn: 0 }]);
  return { ex1, ex2 };
}

describe('side-map rebuild over real sessions (不变量)', () => {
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
        compactionId: 'sidemap-tx-1',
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
      const texts = await adapter.getOriginTexts(session);
      expect(texts).toBeDefined();
      expect(texts?.get(ex1.userSeq)).toBe(USER_ORIG);
      expect(texts?.get(ex1.assistantSeq)).toBe(LONG_TEXT);

      // 纯核心 buildSideMap 对日志译文流的逐块拼接与原文逐字一致（出口断言）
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
      probeLog('side-map verbatim rebuild incl shadowed originals; hN stable across real transaction');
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
        compactionId: 'sidemap-tx-2',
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
      probeLog('tools over real adapter: shadowed retrieve verbatim; search annotates state');
    } finally {
      await dispose();
    }
  });

  it('heal 不可达（无 registry 的 stub 上下文）→ 仍 INDEX_REBUILDING 结构化回执（fail-closed）', async () => {
    const host: HostBundle = await loadHost();
    const { session } = await createProbeSession('t9-rebuilding');
    seedSession(session, host);

    // stub handle：stateOf 直出 reducer 全量折叠（绕过 unit apply 捕获）；
    // ctx 无 sessionProjections 注册表 → heal 重注册不可达 → fail-closed。
    const stubHandle = {
      stateOf: () =>
        reduceEvents(session.snapshotEvents().map((e: any) => translateSessionEvent(e))),
    };
    const adapter = new HostAdapter({} as never, stubHandle as never);
    expect(asSnap(adapter.getSnapshot(session)).historyBlocks.length).toBeGreaterThan(0);
    expect(await adapter.getOriginTexts(session)).toBeUndefined();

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
    probeLog('rebuilding receipt locked when origin capture unavailable');
  });
});

describe('unconditional registration (subagent included after structural fix)', () => {
  it('getAll 声明集：父/fork/subagent 三作用域均含 context_retrieve + context_search', async () => {
    const host: HostBundle = await loadHost();
    const stack = await createAgentStack(host, { label: 't9-when' });
    let installation!: Awaited<ReturnType<typeof installStrata>>;
    try {
      installation = await installStrata(stack.ctx, { ...DEFAULT_PLUGIN_CONFIG, promptLocale: 'en' });
      const parent = stack.agent;
      parent.followup(host.createUserMessage({
        source: { kind: 'user' }, content: [{ type: 'text', text: 't9 when probe parent' }],
      }));
      await parent.whenIdle();

      const parentEvents = parent.session.snapshotEvents();
      // alpha.1 起 agents.create 只启空白 Session（非空 seed 被拒，升级指南
      // agent-factory-start）：seeded 数据改走 sessionData.create +
      // agents.createFromData。
      const forkData = await stack.ctx.sessionData.create(
        host.SessionId(`t9-when-fork-${Date.now()}`),
        { isSeeded: true },
        { seed: parentEvents, inheritedEventCount: parentEvents.length },
      );
      const forkHandle = await stack.ctx.agents.createFromData(forkData, {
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

      // 0.3.0-rc.1：resolve()/definitions() 已移除——声明集走 getAll(agent)。
      const namesFor = (agent: unknown): string[] =>
        stack.ctx.tools.getAll(agent).map((d: any) => d.name) as string[];

      for (const name of [CONTEXT_RETRIEVE_TOOL_NAME, CONTEXT_SEARCH_TOOL_NAME]) {
        expect(namesFor(parent), `parent:${name}`).toContain(name);
        expect(namesFor(childAgent), `fork:${name}`).toContain(name);
        expect(namesFor(subAgent), `subagent:${name}`).toContain(name);
      }
      probeLog('unconditional visibility: parent+fork+subagent all contain retrieve/search');
      await forkHandle.dispose?.();
      await subHandle.dispose?.();
    } finally {
      await installation?.dispose();
      await stack.dispose();
    }
  });

  it('真实子 agent 投递：agents.create 子会话经 handlePreStep 越线后 nudge 落入该子会话', async () => {
    const host: HostBundle = await loadHost();
    const stack = await createAgentStack(host, { label: 't9-sub-deliver' });
    try {
      const inst = await installStrata(stack.ctx, {
        ...DEFAULT_PLUGIN_CONFIG, promptLocale: 'en', growthTokens: 50, nudgeCooldownSteps: 2,
        minCandidateTokens: 1, minNudgeTokens: 1, preserveRecentBlocks: 0,
      });
      const parent = stack.agent;
      const subHandle = await stack.ctx.agents.create({
        sessionId: host.SessionId(`t9-sub-deliver-${Date.now()}`),
        meta: { origin: 'subagent', parentSession: parent.session.id, delegationDepth: 1 },
        agentOptions: { provider: PROBE_PROVIDER, model: PROBE_MODEL },
      });
      const subAgent = subHandle.agent;
      const subSession = subAgent.session;
      expect(subSession.header.origin).toBe('subagent');

      // 首观：建 runtime 基线（步进口径），存量不回溯
      appendExchange(subSession, host, { turn: 0, step: 1, userText: LONG_TEXT, assistantText: LONG_TEXT });
      await inst.handlePreStep({ agent: { session: subSession }, step: 10 } as never, async (p: unknown) => p);
      expect(inst.store.get(String(subSession.id))).toBeDefined();

      // 再灌越线增量 → 次轮 pre-step 发出 nudge 到该子会话 surface
      appendExchange(subSession, host, { turn: 0, step: 2, userText: LONG_TEXT, assistantText: LONG_TEXT });
      await inst.handlePreStep({ agent: { session: subSession }, step: 11 } as never, async (p: unknown) => p);
      // 注入先落 agent inbox（投递落点语义）：驱动该子 agent 的真实 loop 再跑一步，
      // 提醒才 spliced 进子会话正规事件（不可用 sessions.create 无活 agent 冒充）。
      (subAgent as any).followup?.(host.createUserMessage({
        source: { kind: 'user' }, content: [{ type: 'text', text: 'continue work' }],
      }));
      await (subAgent as any).whenIdle?.();
      const events: any[] = subSession.snapshotEvents();
      const nudges = events.filter((e) => e.type === 'user/message' && e.data?.source?.kind === 'strata-nudge');
      expect(nudges.length).toBeGreaterThanOrEqual(1);
      const text = nudges.map((e) => JSON.stringify(e.data?.content ?? '')).join('\n');
      // 新提醒形态不含工具名（纪律归常驻 section）：以标题标记验投递
      expect(text).toContain('Context growth reminder');
      // 真实子会话（origin='subagent'）的提醒必带续接事实行
      expect(text).toContain('Subagents compress on the spot too');
      expect(text).toContain('whether the final report is near does not matter');
      probeLog('[fix] subagent nudge delivered into real sub session surface, count=', nudges.length);
      await subHandle.dispose?.();
      await inst.dispose();
    } finally {
      await stack.dispose();
    }
  });

  it('子会话收尾：prepare(meta origin=subagent)→enter→announce 后 detach 发射清调度态', async () => {
    const host: HostBundle = await loadHost();
    const stack = await createAgentStack(host, { label: 't9-sub-dispose' });
    try {
      const inst = await installStrata(stack.ctx, { ...DEFAULT_PLUGIN_CONFIG, promptLocale: 'en' });
      // 0.3.0-rc.1：prepare(id, {meta}) 已移除——先 sessionData.create(id, meta)
      // 建数据，再 prepare(data, {mode:'create'}) 同步构造，flush 后 enter/announce。
      const subData = await stack.ctx.sessionData.create(host.SessionId(`t9-sub-dispose-${Date.now()}`), {
        origin: 'subagent', parentSession: stack.agent.session.id, delegationDepth: 1,
      });
      const prepared = stack.ctx.sessions.prepare(subData, { mode: 'create' });
      await subData.flush();
      const detach = stack.ctx.sessions.enter(prepared);
      stack.ctx.sessions.announce(prepared);
      expect(prepared.header.origin).toBe('subagent');
      const id = String(prepared.id);
      await inst.handlePreStep({ agent: { session: prepared }, step: 1 } as never, async (p: unknown) => p);
      expect(inst.store.get(id)).toBeDefined();
      detach();
      expect(inst.store.get(id)).toBeUndefined();
      probeLog('[fix] subagent session detach emission reclaims scheduling state');
      await inst.dispose();
    } finally {
      await stack.dispose();
    }
  });
});

/**
 * 行播种后 heal-on-incomplete（重建完成 = 冷重放返回）。
 * 以 sessionData 状态注册表 `restoreFromCheckpoint(session, 行@中段 seq)` 播种
 * （0.3.0-rc.1，旧 registry.hydrate 已删除）：行内状态经 schema 解析 + 后缀
 * 折叠安装，前缀 apply 被跳过（宿主 restore 语义）。
 * 播种后、修复前：捕获面缺前缀 → 工具 INDEX_REBUILDING；修复后 adapter 在
 * `getOriginTexts` 内释放注册并同 unit 重注册触发全量重折，捕获完整。
 */
async function makeHydratedSetup(label: string) {
  const host: HostBundle = await loadHost();
  const { ctx, dispose } = await createMeterStack(host);
  const { session } = await createProbeSession(label);
  const { ex1 } = seedSession(session, host);
  appendOurTransaction(session, host, {
        compactionId: 'sidemap-tx-heal',
    shadowedSeqs: [ex1.userSeq, ex1.assistantSeq],
    turn: null,
    summaryText: SUMMARY_TEXT,
  });
  const adapter = new HostAdapter(ctx);
  await adapter.registerProjectionUnit();
  // 注册后、任何 stateOf 触碰前 hydrate：strata unit 行播种（中段 seq 行）
  const events = session.snapshotEvents();
  const coreEvents = events.map((e: any) => translateSessionEvent(e));
  const midIdx = events.findIndex((e: any) => e.seq === ex1.assistantSeq);
  expect(midIdx).toBeGreaterThan(0);
  const midState = JSON.parse(
    JSON.stringify(reduceEvents(coreEvents.slice(0, midIdx + 1))),
  ) as unknown;
  // 0.3.0-rc.1：registry.hydrate 已删除——经 sessionData 状态注册表
  // restoreFromCheckpoint 播种（读模式 open 恢复存储行的同一路径）。
  (ctx as any).sessionData.states.restoreFromCheckpoint(session, {
    [PROJECTION_UNIT_KEY]: {
      ver: PROJECTION_STATE_VERSION,
      seq: events[midIdx].seq,
      val: midState,
    },
  });
  return { host, ctx, adapter, session, ex1, dispose };
}

function hydratedDeps(adapter: HostAdapter) {
  return {
    adapter,
    store: new SessionRuntimeStore(),
    config: { ...DEFAULT_PLUGIN_CONFIG, promptLocale: 'en' as const },
  };
}

describe('heal-on-incomplete over hydrate-seeded sessions', () => {
  it('行播种后 retrieve/search 经 heal 全量重折逐字成功（含已压原文与摘要）', async () => {
    const s = await makeHydratedSetup('t9-heal');
    try {
      const snap = asSnap(s.adapter.getSnapshot(s.session));
      expect(snap.historyBlocks.length).toBeGreaterThan(0);
      const hUser = snap.historyBlocks.find((b) => b.seqs.includes(s.ex1.userSeq))!.id;
      const hSummary = snap.historyBlocks.find((b) => b.kind === 'checkpoint')!.id;

      const deps = hydratedDeps(s.adapter);
      const retrieveTool = createContextRetrieveTool(deps);
      const searchTool = createContextSearchTool(deps);
      const exec = { agent: { session: s.session }, session: s.session } as never;

      const rv = (await retrieveTool.execute({ ref: hUser }, exec)) as ContextRetrieveValue;
      expect(rv.ok, JSON.stringify(rv)).toBe(true);
      expect(rv.content).toBe(USER_ORIG);
      expect(rv.shadowed).toBe(true);

      const sv = (await searchTool.execute({ query: 'needle-sm' }, exec)) as ContextSearchValue;
      expect(sv.ok, JSON.stringify(sv)).toBe(true);
      expect(sv.hits?.[0]).toMatchObject({ historyRef: hUser, surfaceRef: null, shadowed: true });

      const sv2 = (await searchTool.execute({ query: 'zeta-marker' }, exec)) as ContextSearchValue;
      expect(sv2.hits?.[0]).toMatchObject({ historyRef: hSummary, surfaceRef: 'b0', shadowed: false });
      probeLog('[fix] hydrate-seeded session healed: verbatim retrieve/search after refold');
    } finally {
      await s.dispose();
    }
  });

  it('heal 后新增事件继续增量捕获完整（后缀 apply 路径回归）', async () => {
    const s = await makeHydratedSetup('t9-heal-late');
    try {
      const deps = hydratedDeps(s.adapter);
      const retrieveTool = createContextRetrieveTool(deps);
      const exec = { agent: { session: s.session }, session: s.session } as never;

      // 先触发 heal（任一读工具调用），再追加新轮事件
      const first = (await retrieveTool.execute({ ref: 'h0' }, exec)) as ContextRetrieveValue;
      expect(first.ok, JSON.stringify(first)).toBe(true);

      append1(s.session, ['turn/start', { turn: 1 }]);
      const ex3 = appendExchange(s.session, s.host, {
        turn: 1, step: 1, userText: 'SIDEMAP-late-user', assistantText: 'SIDEMAP-late-asst',
      });
      append1(s.session, ['turn/end', { turn: 1 }]);

      const snap = asSnap(s.adapter.getSnapshot(s.session));
      const hLate = snap.historyBlocks.find((b) => b.seqs.includes(ex3.userSeq))!.id;
      const rv = (await retrieveTool.execute({ ref: hLate }, exec)) as ContextRetrieveValue;
      expect(rv.ok, JSON.stringify(rv)).toBe(true);
      expect(rv.content).toBe('SIDEMAP-late-user');

      const texts = await s.adapter.getOriginTexts(s.session);
      expect(texts).toBeDefined();
      for (const hb of snap.historyBlocks) {
        for (const seq of hb.seqs) expect(texts?.has(seq), `${hb.id}@${seq}`).toBe(true);
      }
      probeLog('[fix] post-heal appends keep incremental capture complete');
    } finally {
      await s.dispose();
    }
  });

  it('heal 在途时 NOT_REGISTERED detail 为 rebuilding 文案；未注册本态文案不变', async () => {
    const s = await makeHydratedSetup('t10-heal-window');
    try {
      // 未注册本态（新 adapter 从未 register）：原文案锁定
      const fresh = new HostAdapter(s.ctx);
      const unreg = fresh.getSnapshot(s.session) as { ok: false; code: string; detail: string };
      expect(unreg.ok).toBe(false);
      expect(unreg.code).toBe('PROJECTION_NOT_REGISTERED');
      expect(unreg.detail).toBe('projection unit not registered; call registerProjectionUnit() first');

      // heal 窗口确定性触发：getOriginTexts 同步段即进 #heal（handle 同步置空、
      // 单飞标记同步在飞），不等 await 立即读快照/落盘面——无时序竞态。
      const flight = s.adapter.getOriginTexts(s.session);
      const duringSnap = s.adapter.getSnapshot(s.session) as { ok: false; code: string; detail: string };
      expect(duringSnap.ok).toBe(false);
      expect(duringSnap.code).toBe('PROJECTION_NOT_REGISTERED');
      expect(duringSnap.detail).toBe('projection index rebuilding; retry shortly');
      const duringAppend = s.adapter.appendBatch(s.session, []) as { ok: false; code: string; detail: string };
      expect(duringAppend.ok).toBe(false);
      expect(duringAppend.code).toBe('PROJECTION_NOT_REGISTERED');
      expect(duringAppend.detail).toBe('projection index rebuilding; retry shortly');

      await flight;
      // 成功面无 ok 字段（既有 asSnap 口径）：heal 完成后快照恢复可读
      expect(asSnap(s.adapter.getSnapshot(s.session)).historyBlocks.length).toBeGreaterThan(0);
      probeLog('[fix] heal-window NOT_REGISTERED detail distinguished; unregistered wording unchanged');
    } finally {
      await s.dispose();
    }
  });
});

describe('output schema vs host dispatch validation', () => {
  it('validateJsonSchemaValue 对真实回执恒零违规（nextOffset=null / 数值、surfaceRef null/有值）', async () => {
    const { host, adapter, dispose } = await makeAdapterOnMeterStack();
    try {
      const toolsMod: any = await loadHostModule('dsh-tools/lib/index.js');
      expect(typeof toolsMod.validateJsonSchemaValue).toBe('function');
      const validate = toolsMod.validateJsonSchemaValue as (
        schema: unknown, value: unknown,
      ) => string[];

      const { session } = await createProbeSession('t9-schema');
      const { ex1 } = seedSession(session, host);
      appendOurTransaction(session, host, {
        compactionId: 'sidemap-tx-schema',
        shadowedSeqs: [ex1.userSeq, ex1.assistantSeq],
        turn: null,
        summaryText: SUMMARY_TEXT,
      });
      const snap = asSnap(adapter.getSnapshot(session));
      const hUser = snap.historyBlocks.find((b) => b.seqs.includes(ex1.userSeq))!.id;
      const hAsst = snap.historyBlocks.find((b) => b.seqs.includes(ex1.assistantSeq))!.id;

      const deps = hydratedDeps(adapter);
      const retrieveTool = createContextRetrieveTool(deps);
      const searchTool = createContextSearchTool(deps);
      const exec = { agent: { session }, session } as never;

      // 非截断：nextOffset=null（单类型 number schema 必违规的构型）
      const rvSmall = (await retrieveTool.execute({ ref: hUser }, exec)) as ContextRetrieveValue;
      expect(rvSmall.ok).toBe(true);
      expect(rvSmall.nextOffset).toBeNull();
      expect(validate(retrieveTool.output.schema, rvSmall)).toEqual([]);

      // 截断：nextOffset 为数值
      const rvBig = (await retrieveTool.execute({ ref: hAsst, limit: 50 }, exec)) as ContextRetrieveValue;
      expect(rvBig.ok).toBe(true);
      expect(rvBig.nextOffset).toBe(50);
      expect(validate(retrieveTool.output.schema, rvBig)).toEqual([]);

      // search：surfaceRef null（已压）与 'b0'（摘要存活）双构型
      const svNull = (await searchTool.execute({ query: 'needle-sm' }, exec)) as ContextSearchValue;
      expect(svNull.hits?.[0].surfaceRef).toBeNull();
      expect(validate(searchTool.output.schema, svNull)).toEqual([]);
      const svB0 = (await searchTool.execute({ query: 'zeta-marker' }, exec)) as ContextSearchValue;
      expect(svB0.hits?.[0].surfaceRef).toBe('b0');
      expect(validate(searchTool.output.schema, svB0)).toEqual([]);
      probeLog('[fix] host value validation clean for null-valued receipt fields');
    } finally {
      await dispose();
    }
  });

  it('真实 dispatch：非截断 retrieve 经宿主管线执行无 ToolOutputError、回执达模型', async () => {
    const host: HostBundle = await loadHost();
    const stack = await createAgentStack(host, {
      label: 't9-dispatch',
      genForCall: (n: number) =>
        n === 1 ? toolCallStream('c1', CONTEXT_RETRIEVE_TOOL_NAME, { ref: 'h0' }) : undefined,
    });
    let installation!: Awaited<ReturnType<typeof installStrata>>;
    try {
      installation = await installStrata(stack.ctx, { ...DEFAULT_PLUGIN_CONFIG, promptLocale: 'en' });
      const agent = stack.agent;
      agent.followup(host.createUserMessage({
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'DISPATCH-USER-TEXT-42' }],
      }));
      await agent.whenIdle();

      expect(stack.calls.length).toBeGreaterThanOrEqual(2);
      const second = stack.calls[1].messages.join('\n');
      // 次调用消息含用户原消息（标记出现 1 次）+ 工具回执正文（再出现）；
      // dispatch 输出校验拒绝时宿主以错误结果替代、标记仅剩原消息 1 次
      const markerCount = second.split('DISPATCH-USER-TEXT-42').length - 1;
      expect(markerCount).toBeGreaterThanOrEqual(2);
      expect(second).not.toContain('ToolOutputError');
      expect(second).not.toContain('must be a number');
      probeLog('[fix] real dispatch of non-truncated retrieve reaches model cleanly');
    } finally {
      await installation?.dispose();
      await stack.dispose();
    }
  });
});

describe('session/disposed wiring', () => {
  it('session/disposed 订阅接线：事件 → store 两表回收，后续同 id 调用重建', async () => {
    const host: HostBundle = await loadHost();
    const stack = await createAgentStack(host, { label: 't9-disposed' });
    try {
      const handlers = new Map<string, (session: any) => void>();
      const origOn = stack.ctx.on.bind(stack.ctx);
      stack.ctx.on = (name: string, cb: (session: any) => void, ...rest: unknown[]) => {
        if (name === 'session/disposed') handlers.set(name, cb);
        return origOn(name, cb, ...rest);
      };

      const inst = await installStrata(stack.ctx, { ...DEFAULT_PLUGIN_CONFIG, promptLocale: 'en' });
      inst.store.getOrCreate('sess-disp-1', inst.config, mintStepTokens(0), 1);
      inst.store.setOriginIndex('sess-disp-1', { texts: new Map([[1, 'x']]), ready: true });
      expect(inst.store.get('sess-disp-1')).toBeDefined();
      expect(inst.store.isOriginIndexReady('sess-disp-1')).toBe(true);

      const handler = handlers.get('session/disposed');
      expect(handler).toBeDefined();
      handler!({ id: 'sess-disp-1' });
      expect(inst.store.get('sess-disp-1')).toBeUndefined();
      expect(inst.store.getOriginIndex('sess-disp-1')).toBeUndefined();

      const rebuilt = inst.store.getOrCreate('sess-disp-1', inst.config, mintStepTokens(0), 1);
      expect(rebuilt).toBeDefined();
      await inst.dispose();
      probeLog('[fix] session/disposed subscription reclaims both store tables');
    } finally {
      await stack.dispose();
    }
  });

  it('真实发射：SessionStore 公开原语入场后真实 detach 触发 session/disposed 清两表（不手动调用 handler）', async () => {
    const host: HostBundle = await loadHost();
    const stack = await createAgentStack(host, { label: 't9-disposed-real' });
    try {
      const inst = await installStrata(stack.ctx, { ...DEFAULT_PLUGIN_CONFIG, promptLocale: 'en' });
      // 真实入场序列（与生产装配同原语）：sessionData.create → prepare(data)
      // → flush → enter → announce（0.3.0-rc.1 构造消费可写 Session 数据）。
      // 注：agent.dispose 不 detach 会话条目（实测会话仍 live 在 store），
      // 故真实销毁走 enter 返回的 detach disposer → detachEntered → emitDisposed。
      const realData = await stack.ctx.sessionData.create(host.SessionId(`t9-disposed-real-${Date.now()}`));
      const prepared = stack.ctx.sessions.prepare(realData, { mode: 'create' });
      await realData.flush();
      const detach = stack.ctx.sessions.enter(prepared);
      stack.ctx.sessions.announce(prepared);
      const id = String(prepared.id);
      expect(stack.ctx.sessions.get(prepared.id)).toBe(prepared);

      // 前置条件：两表有该会话条目（建态方式与直调轮同口径，本用例只验发射面）。
      inst.store.getOrCreate(id, inst.config, mintStepTokens(0), 1);
      inst.store.setOriginIndex(id, { texts: new Map([[1, 'x']]), ready: true });
      expect(inst.store.get(id)).toBeDefined();
      expect(inst.store.getOriginIndex(id)).toBeDefined();
      probeLog('[fix] pre-detach tables populated', id, 'originReady=', inst.store.isOriginIndexReady(id));

      // 真实销毁：detach disposer 同步进 SessionStore.detachEntered 发射
      // session/disposed（载荷为真实 Session 对象）；本用例不触 handler 本身。
      detach();
      probeLog('[fix] after detach live=', String(stack.ctx.sessions.get(prepared.id)), 'runtime=', String(inst.store.get(id)), 'origin=', String(inst.store.getOriginIndex(id)));
      expect(stack.ctx.sessions.get(prepared.id)).toBeUndefined();
      expect(inst.store.get(id)).toBeUndefined();
      expect(inst.store.getOriginIndex(id)).toBeUndefined();

      const rebuilt = inst.store.getOrCreate(id, inst.config, mintStepTokens(0), 1);
      expect(rebuilt).toBeDefined();
      await inst.dispose();
      probeLog('[fix] real session/disposed emission reclaims both store tables');
    } finally {
      await stack.dispose();
    }
  });
});
