/**
 * Task 6 — HostAdapter 五动作契约测试（设计 §4.2）+ 七项既往义务探针落地。
 *
 * 真实宿主模块（harness 装配）+ FakeLlm（零真实模型调用）：
 * - 五动作：getSnapshot（step/calibrate 双口径、route 单源）/ appendBatch（锁门
 *   LOCKED/ORPHAN_START）/ injectNudge（S5 落点语义、strata-nudge source）/
 *   getRoute（快照单源）/ registerProjectionUnit（stateOf 读取面）。
 * - M1：锚点缺失 → adapter 捕获结构化 GateResult（stub handle 直抛
 *   ProjectionAnchorError 锁定catch 路径；reducer 层抛错由 core 测试锁定）。
 * - M4：块 tokens == 宿主 estimateMessage(deriveEventMessage(node)) 口径，
 *   非 ceil(len/4) 占位（判别用例：8 字符文本 宿主 10 vs 占位 2）。
 * - M5：未知宿主节点 type 译文为 nodeKind:'unknown'（翻译契约直测 + 真实
 *   developer/checkpoint 分流）。
 * - M-1：计数器贯通（reducer 累计 → Snapshot.counts → 入口游标差分 → decide
 *   增量恰一次消费；真实 agent 栈多步驱动，中间态由观察者监听采样）。
 * - M-2：投递步排除（S5 落点：pre-step 投递次步可见，投递步的模型步完成
 *   不记 defer；中间态 streak 采样判别）。
 * - I-2：nativeCompressCompleted 只重锚基线、不清 streak/pending。
 * - 义务 7：fork 子会话（isSeeded）投影重放与父一致、工具可见；subagent
 *   会话（origin:'subagent'）检测可靠 → 工具隐藏 + pre-step 跳过（定案）。
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_PLUGIN_CONFIG, type PluginConfig } from '../../src/config.js';
import { ProjectionAnchorError, STRATA_COMPACTION_ID_PREFIX } from '../../src/core/projection.js';
import { createSessionRuntime, decide } from '../../src/core/scheduler.js';
import {
  HostAdapter,
  mintStrataCompactionId,
  translateSessionEvent,
  type SnapshotResult,
} from '../../src/host/adapter.js';
import { STRATA_SECTION_NAME, STRATA_SECTION_ORDER } from '../../src/prompt/section.js';
import { ContextStrata, installStrata } from '../../src/index.js';
import { createContextStatusTool, strataToolRegistrationOptions } from '../../src/tools/status.js';
import {
  append1,
  appendExchange,
  appendOurTransaction,
  appendRequestHeader,
  appendSystem,
  buildFourConnected,
  createAgentStack,
  createMeterStack,
  createProbeSession,
  loadHost,
  loadHostModule,
  PROBE_MODEL,
  PROBE_PROVIDER,
  makeProbeToolDef,
  probeLog,
  seqOf,
  toolCallStream,
  type HostBundle,
} from './harness.js';

const isFailure = (r: SnapshotResult): boolean => (r as { ok?: boolean }).ok === false;
const asSnap = (r: SnapshotResult) => {
  if (isFailure(r)) throw new Error(`expected snapshot, got failure ${JSON.stringify(r)}`);
  return r as Exclude<SnapshotResult, { ok: false }>;
};

async function makeAdapterOnMeterStack() {
  const host: HostBundle = await loadHost();
  const { ctx, meter, dispose } = await createMeterStack(host);
  const adapter = new HostAdapter(ctx);
  await adapter.registerProjectionUnit();
  return { host, ctx, meter, adapter, dispose };
}

describe('HostAdapter five actions (meter stack, detached sessions)', () => {
  it('getSnapshot: blocks/meter/route/counts; M4 host-caliber block tokens; calibrate uses measure()', async () => {
    const { host, adapter, meter, dispose } = await makeAdapterOnMeterStack();
    try {
      const { session } = await createProbeSession('t6-basic');
      appendSystem(session);
      appendRequestHeader(session);
      append1(session, ['turn/start', { turn: 0 }]);
      appendExchange(session, host, { turn: 0, step: 1, userText: 'aaaaaaaa', assistantText: 'reply-one' });
      appendExchange(session, host, { turn: 0, step: 2, userText: 'second question here', assistantText: 'reply-two' });
      append1(session, ['turn/end', { turn: 0 }]);

      const snap = asSnap(adapter.getSnapshot(session, { options: { provider: 'agent-p', model: 'agent-m' } } as never));
      expect(snap.generation).toBe(0);
      expect(snap.openTurn).toBeNull();
      expect(snap.lock).toEqual({});
      // route 单源：requestHeader 优先于 agent.options
      expect(snap.route).toEqual({ provider: 'probe-provider', model: 'probe-model' });
      expect(adapter.getRoute(session, { options: { provider: 'agent-p', model: 'agent-m' } } as never)).toEqual(snap.route);
      // M-1 计数：两次 assistant/message = 2 个模型步完成
      expect(snap.counts.modelStepsCompleted).toBe(2);
      expect(snap.counts.compressCompleted).toBe(0);
      expect(snap.counts.nativeCompressCompleted).toBe(0);

      // M4：块 tokens 与宿主 estimateMessage(deriveEventMessage(node)) 逐块一致
      const sessionMod = await loadHostModule('dsh-session/lib/index.js');
      const bySeq = new Map<number, any>(session.snapshotEvents().map((e: any) => [e.seq as number, e]));
      for (const block of snap.surfaceBlocks) {
        const expected = block.seqs.reduce((sum: number, seq: number) => {
          const msg = sessionMod.deriveEventMessage(bySeq.get(seq));
          return sum + (msg ? meter.estimateMessage(msg) : 0);
        }, 0);
        expect(block.tokens).toBe(expected);
      }
      // 判别：8 字符 'aaaaaaaa' 宿主口径 = ceil(8/4)+块开销4+角色开销4 = 10，占位口径 = 2
      const firstUserBlock = snap.surfaceBlocks.find((b) => b.seqs.length === 1 && b.kind === 'user');
      expect(firstUserBlock?.tokens).toBe(10);

      // calibrate 意图：总量取全量 measure()
      const calibrated = asSnap(adapter.getSnapshot(session, undefined, 'calibrate'));
      expect(calibrated.meter.totalTokens).toBe(meter.measure(session).totalTokens);
      probeLog('[T6] getSnapshot ok: blocks=', snap.surfaceBlocks.map((b) => `${b.id}:${b.kind}:${b.tokens}`).join(' '),
        'meter=', snap.meter.totalTokens, 'calibrated=', calibrated.meter.totalTokens);
    } finally {
      await dispose();
    }
  });

  it('getRoute: 无 header 时回落 agent.options；双缺失为 null', async () => {
    const { adapter, dispose } = await makeAdapterOnMeterStack();
    try {
      const { session } = await createProbeSession('t6-route');
      appendSystem(session);
      append1(session, ['user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }, { surfaceOp: 'append' }]);
      expect(adapter.getRoute(session, { options: { provider: 'agent-p', model: 'agent-m' } } as never))
        .toEqual({ provider: 'agent-p', model: 'agent-m' });
      expect(adapter.getRoute(session)).toBeNull();
      expect(asSnap(adapter.getSnapshot(session)).route).toBeUndefined();
    } finally {
      await dispose();
    }
  });

  it('appendBatch: 空闲批量落盘；LOCKED / ORPHAN_START 锁门拒绝且零落盘', async () => {
    const { host, adapter, dispose } = await makeAdapterOnMeterStack();
    try {
      const { session } = await createProbeSession('t6-lock');
      appendSystem(session);
      appendExchange(session, host, { turn: 0, step: 1, userText: 'lock probe user', assistantText: 'lock probe reply' });

      const free = adapter.appendBatch(session, [
        ['user/message', host.createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'free batch' }] }), { surfaceOp: 'append' }],
      ] as never);
      expect(free.ok).toBe(true);

      // 在途事务（start 未闭合）-> LOCKED
      const txId = host.CompactionId('t6-locked-tx');
      append1(session, ['compaction/start', { compactionId: txId, turn: 0 }]);
      const seqBefore = session.seq;
      const locked = adapter.appendBatch(session, [
        ['user/message', host.createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'must not land' }] }), { surfaceOp: 'append' }],
      ] as never);
      expect(locked).toMatchObject({ ok: false, code: 'LOCKED' });
      expect(session.seq).toBe(seqBefore);

      // turn 关闭后未闭合 start -> ORPHAN_START（G4）
      append1(session, ['turn/end', { turn: 0 }]);
      const orphan = adapter.appendBatch(session, [
        ['user/message', host.createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'also must not land' }] }), { surfaceOp: 'append' }],
      ] as never);
      expect(orphan).toMatchObject({ ok: false, code: 'ORPHAN_START' });
      expect(session.seq).toBe(seqBefore + 1); // 仅 turn/end 落盘
    } finally {
      await dispose();
    }
  });

  it('计数贯通：本插件事务计 compressCompleted、原生计 nativeCompressCompleted、失败事务不计数', async () => {
    const { host, adapter, dispose } = await makeAdapterOnMeterStack();
    try {
      const { session } = await createProbeSession('t6-counts');
      appendSystem(session);
      const ex1 = appendExchange(session, host, { turn: 0, step: 1, userText: 'count user one', assistantText: 'count reply one' });
      const ex2 = appendExchange(session, host, { turn: 0, step: 2, userText: 'count user two', assistantText: 'count reply two' });

      // 本插件前缀事务（经 appendBatch 落盘）
      const pluginId = mintStrataCompactionId();
      expect(pluginId.startsWith(STRATA_COMPACTION_ID_PREFIX)).toBe(true);
      const landed = adapter.appendBatch(session, buildFourConnected({
        host, compactionId: pluginId, shadowedSeqs: [ex1.userSeq, ex1.assistantSeq], baseSeq: session.seq, turn: null, summaryText: 'plugin summary',
      }) as never);
      expect(landed.ok).toBe(true);
      let snap = asSnap(adapter.getSnapshot(session));
      expect(snap.counts.compressCompleted).toBe(1);
      expect(snap.counts.nativeCompressCompleted).toBe(0);
      expect(snap.compressTransactions.at(-1)).toMatchObject({ compactionId: pluginId, origin: 'plugin' });

      // 原生事务（裸 UUID，session.append 直写模拟原生引擎）
      appendOurTransaction(session, host, {
        compactionId: '9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d',
        shadowedSeqs: [ex2.userSeq, ex2.assistantSeq],
        turn: null,
        summaryText: 'native summary',
        variant: 'native',
      });
      snap = asSnap(adapter.getSnapshot(session));
      expect(snap.counts.compressCompleted).toBe(1);
      expect(snap.counts.nativeCompressCompleted).toBe(1);
      expect(snap.compressTransactions.at(-1)?.origin).toBe('native');

      // 失败事务（error-end 自闭）不计数
      const failId = host.CompactionId('t6-failed-tx');
      append1(session, ['compaction/start', { compactionId: failId, turn: null }]);
      append1(session, ['compaction/end', { compactionId: failId, turn: null, error: { code: 'probe-fail' } }]);
      snap = asSnap(adapter.getSnapshot(session));
      expect(snap.counts.compressCompleted).toBe(1);
      expect(snap.counts.nativeCompressCompleted).toBe(1);
      expect(snap.lock).toEqual({});
      probeLog('[T6] counts after plugin+native+failed:', JSON.stringify(snap.counts));
    } finally {
      await dispose();
    }
  });

  it('M1: 投影锚点缺失穿过 adapter 时回结构化 GateResult（非错误块表）', async () => {
    const { ctx, dispose } = await makeAdapterOnMeterStack();
    try {
      const { session } = await createProbeSession('t6-anchor');
      appendSystem(session);
      const stubHandle = {
        stateOf: () => { throw new ProjectionAnchorError(9, 99, 98); },
      } as never;
      const adapter = new HostAdapter(ctx, stubHandle);
      const res = adapter.getSnapshot(session);
      expect(res).toMatchObject({ ok: false, code: 'PROJECTION_ANCHOR_MISSING', retryable: false });
      expect((res as any).surfaceBlocks).toBeUndefined();
      const batch = adapter.appendBatch(session, [] as never);
      expect(batch).toMatchObject({ ok: false, code: 'PROJECTION_ANCHOR_MISSING' });
    } finally {
      await dispose();
    }
  });

  it('Minor-B(Task7): session.append 抛 ProjectionAnchorError 直调 appendBatch 归 PROJECTION_ANCHOR_MISSING', async () => {
    const { host, adapter, dispose } = await makeAdapterOnMeterStack();
    try {
      const { session } = await createProbeSession('t7-append-anchor');
      appendSystem(session);
      // stub 写口：锁门放行（真实 handle、无锁）后 session.append 抛投影锚点错误，
      // 锁定 Minor-3 对称归类（adapter 第二段 catch）不回退为 APPEND_FAILED/裸抛。
      (session as any).append = () => { throw new ProjectionAnchorError(9, 99, 98); };
      const res = adapter.appendBatch(session, [
        ['user/message', host.createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'must not land' }] }), { surfaceOp: 'append' }],
      ] as never);
      expect(res).toMatchObject({ ok: false, code: 'PROJECTION_ANCHOR_MISSING', retryable: false });
    } finally {
      await dispose();
    }
  });

  it('M5: 翻译契约——未知节点 type → unknown，已知分流（developer/checkpoint/tool-result）正确', async () => {
    const { host, adapter, dispose } = await makeAdapterOnMeterStack();
    try {
      // 纯翻译契约（真实宿主事件形状的受控样本）
      const unknown = translateSessionEvent({
        seq: 41, type: 'vendor/message', surfaceOp: { op: 'append' },
        data: { message: { role: 'user', content: [{ type: 'text', text: 'x' }] } },
      } as never);
      expect(unknown.nodeKind).toBe('unknown');

      const toolResult = translateSessionEvent({
        seq: 42, type: 'tool/result',
        data: { turn: 0, step: 1, callId: 'c1', message: { role: 'tool', content: [{ type: 'text', text: 'r' }] } },
      } as never);
      expect(toolResult.nodeKind).toBe('tool-result');

      // 非节点事件不填 nodeKind
      const turnStart = translateSessionEvent({ seq: 43, type: 'turn/start', data: { turn: 3 } } as never);
      expect(turnStart.nodeKind).toBeUndefined();
      expect(turnStart.turn).toBe(3);

      // 真实 log 分流：developer 事件成 developer 块；检查点事件（type=user/message）走 checkpoint
      const { session } = await createProbeSession('t6-m5');
      appendSystem(session);
      append1(session, ['developer/message', { turn: 0, step: 0, message: { role: 'developer', content: [{ type: 'text', text: 'dev note' }] } }, { surfaceOp: 'append' }]);
      const ex = appendExchange(session, host, { turn: 0, step: 1, userText: 'm5 user', assistantText: 'm5 reply' });
      appendOurTransaction(session, host, {
        compactionId: 't6-m5-tx', shadowedSeqs: [ex.userSeq, ex.assistantSeq], turn: null, summaryText: 'm5 summary',
      });
      const snap = asSnap(adapter.getSnapshot(session));
      expect(snap.surfaceBlocks.map((b) => b.kind)).toContain('developer');
      expect(snap.surfaceBlocks.map((b) => b.kind)).toContain('checkpoint');
      expect(snap.surfaceBlocks.map((b) => b.kind)).not.toContain('unknown');
    } finally {
      await dispose();
    }
  });

  it('Minor-1: 无 surfaceOp 的未知消息节点同样译 unknown（派生消息放宽）', () => {
    const noOp = translateSessionEvent({
      seq: 51, type: 'vendor/message',
      data: { message: { role: 'user', content: [{ type: 'text', text: 'hello vendor' }] } },
    } as never);
    expect(noOp.nodeKind).toBe('unknown');
    expect(noOp.text).toContain('hello vendor');

    const bare = translateSessionEvent({
      seq: 52, type: 'acme/chat',
      data: { role: 'user', content: [{ type: 'text', text: 'bare text' }] },
    } as never);
    expect(bare.nodeKind).toBe('unknown');

    // 控制类事件无消息派生，仍不填 nodeKind
    const ctrl = translateSessionEvent({ seq: 53, type: 'step/start', data: { turn: 0, step: 1 } } as never);
    expect(ctrl.nodeKind).toBeUndefined();
  });

  it('Minor-7: calibrate 时 tokenMeter 缺配回 TOKEN_METER_UNAVAILABLE（step 意图不受影响）', async () => {
    const host: HostBundle = await loadHost();
    const projMod = await loadHostModule('dsh-session-projection/lib/index.js');
    const sessMod = await loadHostModule('dsh-session/lib/index.js');
    const ctx: any = new host.Context();
    await ctx.plugin(projMod.default ?? projMod.SessionProjectionRegistry);
    await ctx.plugin(sessMod.SessionStore);
    const bareAdapter = new HostAdapter(ctx);
    await bareAdapter.registerProjectionUnit();
    try {
      const session = ctx.sessions.create(host.SessionId(`t6-nometer-${Date.now()}`));
      const calibrated = bareAdapter.getSnapshot(session, undefined, 'calibrate');
      expect(isFailure(calibrated)).toBe(true);
      expect((calibrated as { code: string }).code).toBe('TOKEN_METER_UNAVAILABLE');
      const stepped = bareAdapter.getSnapshot(session);
      expect(isFailure(stepped)).toBe(false);
    } finally {
      await bareAdapter.dispose();
      await ctx.dispose?.();
    }
  });

  it('I-2: decide 消费 nativeCompressCompleted 只重锚基线（streak/pending 不变），插件 compress 才清零', async () => {
    const { host, adapter, dispose } = await makeAdapterOnMeterStack();
    try {
      const { session } = await createProbeSession('t6-i2');
      appendSystem(session);
      appendExchange(session, host, { turn: 0, step: 1, userText: 'i2 user text here', assistantText: 'i2 reply text' });
      const snap = asSnap(adapter.getSnapshot(session));
      const config: PluginConfig = { ...DEFAULT_PLUGIN_CONFIG, growthTokens: 1_000_000, emergencyPct: 0.99 };
      const rt = {
        ...createSessionRuntime(config, 10000, 10),
        baselineTokens: 8000,
        defer: { streak: 2, pending: { step: 9, turn: 0 } },
      };

      const native = decide(snap, rt, config, 11, { nativeCompressCompleted: 1 });
      expect(native.newRuntime.baselineTokens).toBe(snap.meter.totalTokens);
      expect(native.newRuntime.defer.streak).toBe(2);
      expect(native.newRuntime.defer.pending).toEqual({ step: 9, turn: 0 });

      const plugin = decide(snap, rt, config, 11, { compressCompleted: 1 });
      expect(plugin.newRuntime.defer.streak).toBe(0);
      expect(plugin.newRuntime.defer.pending).toBeUndefined();
      expect(plugin.newRuntime.baselineTokens).toBe(snap.meter.totalTokens);
    } finally {
      await dispose();
    }
  });
});

describe('injectNudge landing (S5 semantics via adapter)', () => {
  it('pre-step 投递：投递步不可见、次步可见，source 身份为 strata-nudge', async () => {
    const host: HostBundle = await loadHost();
    const stack = await createAgentStack(host, { label: 't6-inject' });
    try {
      const adapter = new HostAdapter(stack.ctx);
      await adapter.registerProjectionUnit();
      const { agent, calls } = stack;
      const MARKER = 'STRATA-NUDGE-MARKER-T6';
      let injected = false;
      agent.ctx.on('agent/pre-step', (payload: any, next: any) => {
        if (!injected && payload.step === 1) {
          injected = true;
          adapter.injectNudge(agent.session, host.createUserMessage({
            source: { kind: 'strata-nudge' },
            content: [{ type: 'text', text: MARKER }],
          }) as never);
        }
        return next(payload);
      });
      agent.followup(host.createUserMessage({
        source: { kind: 'user' }, content: [{ type: 'text', text: 'inject landing probe' }],
      }));
      await agent.whenIdle();

      expect(calls).toHaveLength(2);
      expect(calls[0].messages.join('\n')).not.toContain(MARKER);
      expect(calls[1].messages.join('\n')).toContain(MARKER);
      const markerEvent = agent.session.snapshotEvents().find((e: any) =>
        e.type === 'user/message' && e.data?.source?.kind === 'strata-nudge');
      expect(markerEvent).toBeDefined();
      probeLog('[T6-SMOKE] inject landing: step1 invisible / step2 visible, source=strata-nudge');
    } finally {
      await stack.dispose();
    }
  });
});

describe('M-1/M-2 threading integration (installStrata on agent stack)', () => {
  it('游标差分恰一次消费 + 投递步排除：中间态采样 streak 依次 0（投递步）→ 1（下一模型步）', async () => {
    const host: HostBundle = await loadHost();
    // cooldown=5（默认）：turn1 内只在 pre-step2 发出一次；冷却同时阻断
    // 「注入残留唤醒次轮 → 再发 → 再唤醒」的跨轮续链（step 跨轮重置时
    // step-lastNudgeStep 为负，冷却判定 fail-closed 不发）。
    const config: PluginConfig = {
      ...DEFAULT_PLUGIN_CONFIG, growthTokens: 1, nudgeCooldownSteps: 5, emergencyPct: 0.99, promptLocale: 'en',
    };
    const genForCall = (callNo: number) => {
      if (callNo === 1) return toolCallStream('t6-c1', 'probe_tool', {});
      if (callNo === 2) return toolCallStream('t6-c2', 'probe_tool', {});
      if (callNo === 3) return toolCallStream('t6-c3', 'probe_tool', {});
      return undefined;
    };
    const stack = await createAgentStack(host, { label: 't6-thread', genForCall });
    try {
      stack.ctx.tools.register(makeProbeToolDef('probe_tool', async () => ({ pong: 'pong' })));
      const installation = await installStrata(stack.ctx, config);
      const { agent, calls } = stack;
      const sessionId = String(agent.session.id);

      const streakByStep: Record<number, number> = {};
      stack.ctx.on('agent/pre-step', (payload: any, next: any) => {
        const rt = installation.store.get(sessionId);
        if (rt) streakByStep[payload.step] = rt.defer.streak;
        return next(payload);
      });

      agent.followup(host.createUserMessage({
        source: { kind: 'user' }, content: [{ type: 'text', text: 'threading probe start' }],
      }));
      await agent.whenIdle();

      expect(calls.length).toBeGreaterThanOrEqual(4);
      // nudge 由 pre-step2 发出 -> step3 请求可见（S5 落点 +1 步）。
      // 判别串用 nudge 提交行（静态 section 也含 context_compress 字面，必须避开）。
      const NUDGE_MARKER = 'Submit consumed ranges in one batched context_compress call.';
      const joined = calls.map((c) => c.messages.join('\n'));
      expect(joined[0]).not.toContain(NUDGE_MARKER);
      expect(joined[1]).not.toContain(NUDGE_MARKER);
      expect(joined[2]).toContain(NUDGE_MARKER);
      probeLog('[T6-SMOKE] nudge text visible from step3 request; first lines:',
        joined[2].split('\n').filter((l: string) => l.includes('context_compress') || l.includes('Blocks')).slice(0, 3).join(' | '));

      // M-2 判别：pre-step3 时（投递步=step2 的模型步刚完成）streak 仍 0；
      // pre-step4 时才记一次 defer -> 1。无排除逻辑时 pre-step3 即为 1。
      expect(streakByStep[3]).toBe(0);
      expect(streakByStep[4]).toBe(1);

      // 恰一次消费：手动连驱两轮不得重复记 defer（游标已进，增量为零；且无在途 pending）
      const before = installation.store.get(sessionId);
      expect(before?.defer.streak).toBe(1);
      await installation.handlePreStep({ agent, step: 5 } as never, async (p: unknown) => p);
      expect(installation.store.get(sessionId)?.defer.streak).toBe(1);
      await installation.handlePreStep({ agent, step: 6 } as never, async (p: unknown) => p);
      expect(installation.store.get(sessionId)?.defer.streak).toBe(1);

      // nudge source 身份落盘
      const nudges = agent.session.snapshotEvents().filter((e: any) => e.data?.source?.kind === 'strata-nudge');
      expect(nudges.length).toBeGreaterThanOrEqual(1);
    } finally {
      await stack.dispose();
    }
  });
});

describe('obligation 7: fork/subagent session policy', () => {
  it('fork 子会话投影重放与父会话一致且工具可见；subagent 会话检测可靠并隐藏工具', async () => {
    const host: HostBundle = await loadHost();
    const stack = await createAgentStack(host, { label: 't6-fork' });
    try {
      const config: PluginConfig = { ...DEFAULT_PLUGIN_CONFIG, promptLocale: 'en' };
      const installation = await installStrata(stack.ctx, config);
      const adapter = installation.adapter;
      const parent = stack.agent.session;
      // 父会话用真实 agent 轮次（fork 种子信封校验要求 assistant/message 带标识，
      // 手工 appendExchange 样本无 id 会在 fork 时被拒——探针实测）。
      stack.agent.followup(host.createUserMessage({
        source: { kind: 'user' }, content: [{ type: 'text', text: 'fork parent user' }],
      }));
      await stack.agent.whenIdle();
      const parentEvents: any[] = parent.snapshotEvents();
      const firstUser = parentEvents.find((e) => e.type === 'user/message' && e.data?.source?.kind === 'user');
      const firstAssistant = parentEvents.find((e) => e.type === 'assistant/message');
      expect(firstUser).toBeDefined();
      expect(firstAssistant).toBeDefined();
      const landed = adapter.appendBatch(parent, buildFourConnected({
        host,
        compactionId: mintStrataCompactionId(),
        shadowedSeqs: [firstUser.seq, firstAssistant.seq],
        baseSeq: parent.seq,
        turn: null,
        summaryText: 'fork parent summary',
      }) as never);
      expect(landed.ok).toBe(true);
      const parentSnap = asSnap(adapter.getSnapshot(parent));
      expect(parentSnap.counts.compressCompleted).toBe(1);

      const child = stack.ctx.sessions.fork(parent);
      expect(child.header.isSeeded).toBe(true);
      const childSnap = asSnap(adapter.getSnapshot(child));
      expect(childSnap.counts).toEqual(parentSnap.counts);
      expect(childSnap.generation).toBe(parentSnap.generation);
      expect(childSnap.surfaceBlocks.map((b) => [...b.seqs])).toEqual(parentSnap.surfaceBlocks.map((b) => [...b.seqs]));
      probeLog('[T6] fork replay parity: generation=', childSnap.generation, 'counts=', JSON.stringify(childSnap.counts));

      // subagent 风格会话（origin 头字段，真实 team 栈同型）
      const sub = stack.ctx.sessions.create(host.SessionId(`t6-sub-${Date.now()}`), {
        meta: { origin: 'subagent', parentSession: parent.id, delegationDepth: 1 },
      });
      expect(sub.header.origin).toBe('subagent');
      expect(adapter.isSubagentSession(sub)).toBe(true);
      expect(adapter.isSubagentSession(child)).toBe(false);
      expect(adapter.isSubagentSession(parent)).toBe(false);

      const statusTool = createContextStatusTool({ adapter, store: installation.store, config });

      const subValue: any = await statusTool.execute({}, { agent: { session: sub } } as never);
      expect(subValue.visible).toBe(false);

      const childValue: any = await statusTool.execute({}, { agent: { session: child } } as never);
      expect(childValue.visible).toBe(true);
      expect(childValue.text).toMatch(/unknown|[0-9]{4,}/); // 已校准压力数值或缺失面 unknown，如实呈现

      // pre-step 在 subagent 会话跳过（不建 runtime、不发 nudge）
      const nextResult = await installation.handlePreStep({ agent: { session: sub }, step: 1 } as never, async (p: unknown) => p);
      expect(nextResult).toBeDefined();
      expect(installation.store.get(String(sub.id))).toBeUndefined();

      // Minor-5：fork 子会话首观无幻影增量——继承计数被游标采纳，连续两轮 streak 不动
      const childId = String(child.id);
      await installation.handlePreStep({ agent: { session: child }, step: 1 } as never, async (p: unknown) => p);
      expect(installation.store.get(childId)?.defer.streak).toBe(0);
      await installation.handlePreStep({ agent: { session: child }, step: 2 } as never, async (p: unknown) => p);
      expect(installation.store.get(childId)?.defer.streak).toBe(0);
      expect(installation.store.get(childId)?.defer.pending).toBeUndefined();
      probeLog('[T6] subagent hidden + fork visible policy verified');
    } finally {
      await stack.dispose();
    }
  });
});

describe('conditional tool visibility (Important-1) + isSubagentSession 两臂 (Minor-5)', () => {
  it('isSubagentSession 两臂单独锁定：仅 origin / 仅 delegationDepth', () => {
    const adapter = new HostAdapter({} as never);
    expect(adapter.isSubagentSession({ id: 'a', header: { origin: 'subagent' } })).toBe(true);
    expect(adapter.isSubagentSession({ id: 'b', header: { delegationDepth: 2 } })).toBe(true);
    expect(adapter.isSubagentSession({ id: 'c', header: { origin: 'user', delegationDepth: 0 } })).toBe(false);
    expect(adapter.isSubagentSession({ id: 'd', header: { isSeeded: true } })).toBe(false);
    expect(adapter.isSubagentSession({ id: 'e' })).toBe(false);
  });

  it('when 全函数 + resolve 声明集：subagent 作用域排除 context_status，fork/父含之', async () => {
    const host: HostBundle = await loadHost();
    const stack = await createAgentStack(host, { label: 't6-when' });
    try {
      const installation = await installStrata(stack.ctx, { ...DEFAULT_PLUGIN_CONFIG, promptLocale: 'en' });
      const adapter = installation.adapter;
      const parent = stack.agent;
      parent.followup(host.createUserMessage({
        source: { kind: 'user' }, content: [{ type: 'text', text: 'when probe parent' }],
      }));
      await parent.whenIdle();
      // agentLoop.create 走 prepare 新建面，不能附着既有 fork 会话（already exists，
      // 探针实测）；seeded agent 经 agents.create 以 fork 同款 seed/meta 约束构造。
      const parentEvents = parent.session.snapshotEvents();
      const forkHandle = await stack.ctx.agents.create({
        sessionId: host.SessionId(`t6-when-fork-${Date.now()}`),
        seed: parentEvents,
        meta: { isSeeded: true },
        inheritedEventCount: parentEvents.length,
        agentOptions: { provider: PROBE_PROVIDER, model: PROBE_MODEL },
      });
      const childAgent = forkHandle.agent;
      const child = childAgent.session;
      expect(child.header.isSeeded).toBe(true);
      const subHandle = await stack.ctx.agents.create({
        sessionId: host.SessionId(`t6-when-sub-${Date.now()}`),
        meta: { origin: 'subagent', parentSession: parent.session.id, delegationDepth: 1 },
        agentOptions: { provider: PROBE_PROVIDER, model: PROBE_MODEL },
      });
      const subAgent = subHandle.agent;
      const sub = subAgent.session;
      expect(sub.header.origin).toBe('subagent');

      // when 谓词直测（全函数：无 agent/session 放行）
      const opts = strataToolRegistrationOptions(adapter);
      expect(opts.when({ agent: { session: sub } })).toBe(false);
      expect(opts.when({ agent: { session: child } })).toBe(true);
      expect(opts.when({ agent: { session: parent.session } })).toBe(true);
      expect(opts.when({})).toBe(true);
      expect(opts.when({ agent: {} })).toBe(true);

      // resolve 声明集（宿主步进准入面：context_status 真隐藏的验收面）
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
      expect(await namesFor(parent)).toContain('context_status');
      expect(await namesFor(childAgent)).toContain('context_status');
      expect(await namesFor(subAgent)).not.toContain('context_status');
      probeLog('[T6-FIX] when-gated visibility: parent+fork contain context_status, subagent excludes it');
      await forkHandle.dispose?.();
      await subHandle.dispose?.();
    } finally {
      await stack.dispose();
    }
  });

  it('Minor-2: pre-step 主体抛错不穿透监听器且 next 恰调一次', async () => {
    const host: HostBundle = await loadHost();
    const stack = await createAgentStack(host, { label: 't6-prestep-throw' });
    try {
      const installation = await installStrata(stack.ctx, { ...DEFAULT_PLUGIN_CONFIG, promptLocale: 'en' });
      (installation.adapter as any).getSnapshot = () => { throw new Error('boom-probe'); };
      let nextCalls = 0;
      const payload = { agent: { session: stack.agent.session }, step: 1 };
      const result = await installation.handlePreStep(payload as never, async (p: unknown) => {
        nextCalls += 1;
        return p;
      });
      expect(result).toBe(payload);
      expect(nextCalls).toBe(1);
      expect(installation.store.get(String(stack.agent.session.id))).toBeUndefined();
      probeLog('[T6-FIX] pre-step body throw swallowed, next called exactly once');
    } finally {
      await stack.dispose();
    }
  });
});

describe('section registration (S12 定案值复核)', () => {
  it('installStrata 注册 strata:context-policy@700（行为面验证），dispose 后移除', async () => {
    const host: HostBundle = await loadHost();
    const stack = await createAgentStack(host, { label: 't6-sec' });
    try {
      expect(STRATA_SECTION_NAME).toBe('strata:context-policy');
      expect(STRATA_SECTION_ORDER).toBe(700);
      const installation = await installStrata(stack.ctx, { ...DEFAULT_PLUGIN_CONFIG, promptLocale: 'en' });
      // 宿主 getSectionOrder 只查内置 SECTION_ORDERS 表（动态 section 不在其中，
      // dsh-system-prompt/src/index.ts:501-503 实测），注册验证走行为面：
      // 组装后的模型请求应含本插件 section 文本。
      stack.agent.followup(host.createUserMessage({
        source: { kind: 'user' }, content: [{ type: 'text', text: 'section probe one' }],
      }));
      await stack.agent.whenIdle();
      const withSection = stack.calls.map((c) => c.messages.join('\n')).join('\n');
      expect(withSection).toContain('## Context management (strata)');
      expect(withSection).toContain('context_retrieve');

      await installation.dispose();
      stack.agent.followup(host.createUserMessage({
        source: { kind: 'user' }, content: [{ type: 'text', text: 'section probe two' }],
      }));
      await stack.agent.whenIdle();
      const lastCall = stack.calls[stack.calls.length - 1].messages.join('\n');
      expect(lastCall).not.toContain('## Context management (strata)');
      probeLog('[T6] section registers at order 700 (behavioral) and dispose removes it');
    } finally {
      await stack.dispose();
    }
  });
});

describe('ContextStrata inject declaration (link install activation)', () => {
  it('声明覆盖 ctx 属性访问的全部服务面，缺一则激活期抛 without inject', () => {
    expect([...ContextStrata.inject]).toEqual(
      expect.arrayContaining(['sessionProjections', 'systemPrompt', 'tools', 'tokenMeter', 'agents']),
    );
    probeLog('[LINK] ContextStrata.inject covers sessionProjections/systemPrompt/tools/tokenMeter/agents');
  });
});
