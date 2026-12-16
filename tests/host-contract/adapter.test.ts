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
 * - M5：节点资格由宿主 surface eligibility 定案——非 eligible 未知 type
 *   （含带 surfaceOp 者）不成节点；eligible 未知类型经谓词注入译 unknown
 *   （翻译契约直测 + 真实 developer/checkpoint 分流）。
 * - M-1：计数器贯通（reducer 累计 → Snapshot.counts → 入口游标差分 → decide
 *   增量恰一次消费；真实 agent 栈多步驱动，中间态由观察者监听采样）。
 * - M-2：投递步排除（S5 落点：pre-step 投递次步可见，投递步的模型步完成
 *   不记 defer；中间态 streak 采样判别）。
 * - I-2：nativeCompressCompleted 只重锚基线、不清 streak/pending。
 * - 义务 7（结构修复后翻面）：fork 子会话（isSeeded）投影重放与父一致、工具
 *   可见；subagent 会话（origin:'subagent'）同权——工具可见 + pre-step 正常
 *   调度（2026-12-11 用户定案反转旧排除定案）。
 */
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_PLUGIN_CONFIG, type PluginConfig } from '../../src/config.js';
import {
  emptyProjectionState,
  estimateNodeTokens,
  ProjectionAnchorError,
  reduceEvents,
  STRATA_COMPACTION_ID_PREFIX,
} from '../../src/core/projection.js';
import { createSessionRuntime, decide } from '../../src/core/scheduler.js';
import { mintCalibrateTokens, mintStepTokens, type AnchorSample, type Snapshot } from '../../src/core/types.js';
import { SessionRuntimeStore } from '../../src/runtime.js';
import {
  HostAdapter,
  mintStrataCompactionId,
  translateSessionEvent,
  type SnapshotResult,
} from '../../src/host/adapter.js';
import {
  deserializeProjectionState,
  PROJECTION_STATE_VERSION,
  PROJECTION_UNIT_KEY,
  serializeProjectionState,
} from '../../src/host/projection-unit.js';
import { STRATA_SECTION_NAME, STRATA_SECTION_ORDER } from '../../src/prompt/section.js';
import { ContextStrata, installStrata } from '../../src/index.js';
import { createContextStatusTool } from '../../src/tools/status.js';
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

      // calibrate 意图：calibrateTokens 取全量 measure()；stepTokens 两意图恒定携带且同值（双口径恒算）
      const calibrated = asSnap(adapter.getSnapshot(session, undefined, 'calibrate'));
      expect(calibrated.meter.calibrateTokens).toBe(meter.measure(session).totalTokens);
      expect(calibrated.meter.stepTokens).toBe(snap.meter.stepTokens);
      expect(snap.meter.calibrateTokens).toBeUndefined();
      // 差值断言：measure 含系统头、step 面为投影表面，两口径数值分家
      expect(Number(calibrated.meter.calibrateTokens)).toBeGreaterThan(Number(snap.meter.stepTokens));
      probeLog('[T6] getSnapshot ok: blocks=', snap.surfaceBlocks.map((b) => `${b.id}:${b.kind}:${b.tokens}`).join(' '),
        'step=', snap.meter.stepTokens, 'calibrated=', calibrated.meter.calibrateTokens);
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

  it('M5: 翻译契约——非 eligible 未知 type 不成节点，已知分流（developer/checkpoint/tool-result）正确', async () => {
    const { host, adapter, dispose } = await makeAdapterOnMeterStack();
    try {
      // 纯翻译契约（真实宿主事件形状的受控样本）：vendor/message 非 eligible，
      // 即使带 surfaceOp append 也不成节点（资格权威为宿主 eligibility）
      const unknown = translateSessionEvent({
        seq: 41, type: 'vendor/message', surfaceOp: { op: 'append' },
        data: { message: { role: 'user', content: [{ type: 'text', text: 'x' }] } },
      } as never);
      expect(unknown.nodeKind).toBeUndefined();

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

  it('standing: 宿主环境注入三类（agent-instructions/runtime-context/skill-catalog）译 standing，其余 user 保持 user', () => {
    // user/message 事件形状：data 本身即消息（content/source/role 顶层，
    // 与 deriveHostMessage 的 user 分支 return data 同口径；真实 log seq9/11 实测）
    const mk = (seq: number, kind?: string) => translateSessionEvent({
      seq, type: 'user/message',
      data: { role: 'user', content: [{ type: 'text', text: 'x' }], ...(kind !== undefined ? { source: { kind } } : {}) },
    } as never);
    expect(mk(70, 'agent-instructions').nodeKind).toBe('standing');
    expect(mk(71, 'runtime-context').nodeKind).toBe('standing');
    expect(mk(72, 'skill-catalog').nodeKind).toBe('standing');
    expect(mk(73, 'time-context').nodeKind).toBe('user');
    expect(mk(74, 'strata-nudge').nodeKind).toBe('user');
    expect(mk(75, 'user').nodeKind).toBe('user');
    expect(mk(76).nodeKind).toBe('user');
    // system/message 带 runtime-context source 不改类：standing 仅限 user/message
    //（系统头豁免依赖 kind='system'，改类会破豁免不变量）
    const sys = translateSessionEvent({
      seq: 77, type: 'system/message',
      data: { message: { role: 'system', content: [{ type: 'text', text: 's' }], source: { kind: 'runtime-context' } } },
    } as never);
    expect(sys.nodeKind).toBe('system');
  });

  it('standing 识别边界：developer/assistant 带白名单 source 不改类，source 畸形（kind 非字符串/null/数组）落 user', () => {
    const nested = (seq: number, type: string, role: string, source: unknown) => translateSessionEvent({
      seq, type,
      data: { message: { role, content: [{ type: 'text', text: 'x' }], source } },
    } as never);
    expect(nested(80, 'developer/message', 'developer', { kind: 'agent-instructions' }).nodeKind).toBe('developer');
    expect(nested(81, 'assistant/message', 'assistant', { kind: 'runtime-context' }).nodeKind).toBe('assistant');
    const bare = (seq: number, data: unknown) => translateSessionEvent({ seq, type: 'user/message', data } as never);
    const userMsg = (source: unknown) => ({ role: 'user', content: [{ type: 'text', text: 'x' }], source });
    expect(bare(82, userMsg({ kind: 42 })).nodeKind).toBe('user');
    expect(bare(83, userMsg({ kind: null })).nodeKind).toBe('user');
    expect(bare(84, userMsg(null)).nodeKind).toBe('user');
    expect(bare(85, userMsg([{ kind: 'agent-instructions' }])).nodeKind).toBe('user');
  });

  it('standing key 透传（standing 分级设计 §4.1/§4.3）：按 source.kind/form/baseline 派生，非 standing 不带键', () => {
    const tr = (seq: number, source: unknown) => translateSessionEvent({
      seq, type: 'user/message',
      data: { role: 'user', content: [{ type: 'text', text: 'x' }], source },
    } as never);
    expect(tr(90, { kind: 'runtime-context', form: 'snapshot', sections: [] }).standingKey)
      .toBe('runtime-context:snapshot');
    expect(tr(91, { kind: 'runtime-context' }).standingKey).toBe('runtime-context:unknown');
    expect(tr(92, { kind: 'runtime-context', form: 'notice', summary: 'n' }).standingKey)
      .toBe('runtime-context:notice');
    expect(tr(93, { kind: 'skill-catalog', form: 'catalog', entries: [] }).standingKey)
      .toBe('skill-catalog:catalog');
    expect(tr(94, { kind: 'agent-instructions', form: 'instructions', baseline: true }).standingKey)
      .toBe('agent-instructions:baseline');
    expect(tr(95, { kind: 'agent-instructions', form: 'instructions' }).standingKey)
      .toBe('agent-instructions:delta');
    // 白名单外 / 非 standing 分流：不派生键
    expect(tr(96, { kind: 'time-context' }).standingKey).toBeUndefined();
    expect(tr(97, { kind: 'user' }).standingKey).toBeUndefined();
    // standing 但 source 畸形（kind 非字符串）→ 判 user，不带键
    expect(tr(98, { kind: 42 }).nodeKind).toBe('user');
    expect(tr(98, { kind: 42 }).standingKey).toBeUndefined();
  });

  it('Minor-1: 非 eligible 未知类型永不译节点', () => {
    const noOp = translateSessionEvent({
      seq: 51, type: 'vendor/message',
      data: { message: { role: 'user', content: [{ type: 'text', text: 'hello vendor' }] } },
    } as never);
    expect(noOp.nodeKind).toBeUndefined();
    expect(noOp.text).not.toContain('hello vendor');

    const bare = translateSessionEvent({
      seq: 52, type: 'acme/chat',
      data: { role: 'user', content: [{ type: 'text', text: 'bare text' }] },
    } as never);
    expect(bare.nodeKind).toBeUndefined();

    // 控制类事件无消息派生，仍不填 nodeKind
    const ctrl = translateSessionEvent({ seq: 53, type: 'step/start', data: { turn: 0, step: 1 } } as never);
    expect(ctrl.nodeKind).toBeUndefined();
  });

  it('PTC dispatch 形状：tool/ptc-dispatch(-start) 不成节点（log-only，非 eligible）', () => {
    const dispatch = translateSessionEvent({
      seq: 61, type: 'tool/ptc-dispatch',
      data: {
        rootCallId: 'c1', parentCallId: 'c1', subCallId: 'c1:ptc:2', name: 'pwsh',
        arguments: { description: 'x', command: 'git remote -v' }, isError: false,
        content: [{ type: 'text', text: 'origin\thttps://example.invalid/repo.git (fetch)\n' }],
      },
    } as never);
    expect(dispatch.nodeKind).toBeUndefined();
    const dispatchStart = translateSessionEvent({
      seq: 60, type: 'tool/ptc-dispatch-start',
      data: { rootCallId: 'c1', parentCallId: 'c1', subCallId: 'c1:ptc:1', name: 'pwsh', arguments: {} },
    } as never);
    expect(dispatchStart.nodeKind).toBeUndefined();
  });

  it('工具调用译文带工具名：tool/call 与 tool/ptc-dispatch 两形都填，无名不填', () => {
    const top = translateSessionEvent({
      seq: 64, type: 'tool/call',
      data: { turn: 1, step: 2, callId: 'call-1', name: 'context_retrieve', arguments: '{"blockId":"h7"}' },
    } as never);
    expect(top.nodeKind).toBeUndefined();
    expect(top.toolName).toBe('context_retrieve');

    // PTC 预设下子调用只以 tool/ptc-dispatch 落地（tool/call 只有外层 run_code）
    const dispatch = translateSessionEvent({
      seq: 65, type: 'tool/ptc-dispatch',
      data: {
        rootCallId: 'c1', parentCallId: 'c1', subCallId: 'c1:ptc:3', name: 'context_status',
        arguments: {}, isError: false, content: [],
      },
    } as never);
    expect(dispatch.nodeKind).toBeUndefined();
    expect(dispatch.toolName).toBe('context_status');

    // start 形只记启动、与 settle 成对：不参与计数（避免一次调用记两次）
    const start = translateSessionEvent({
      seq: 66, type: 'tool/ptc-dispatch-start',
      data: { rootCallId: 'c1', parentCallId: 'c1', subCallId: 'c1:ptc:4', name: 'pwsh', arguments: {} },
    } as never);
    expect(start.toolName).toBeUndefined();

    // 无 name 的畸形调用 fail-closed：不填，不计数
    const unnamed = translateSessionEvent({
      seq: 67, type: 'tool/call', data: { turn: 1, step: 2, callId: 'c2' },
    } as never);
    expect(unnamed.toolName).toBeUndefined();
  });

  it('谓词注入：eligible 未知类型译 unknown（fail-closed 保留分支）', () => {
    const future = translateSessionEvent({
      seq: 62, type: 'vendor/message',
      data: { message: { role: 'user', content: [{ type: 'text', text: 'hello vendor' }] } },
    } as never, undefined, () => true);
    expect(future.nodeKind).toBe('unknown');
    expect(future.text).toContain('hello vendor');
  });

  it('Minor-7: calibrate 时 tokenMeter 缺配回 TOKEN_METER_UNAVAILABLE（step 意图不受影响）', async () => {
    const host: HostBundle = await loadHost();
    const projMod = await loadHostModule('dsh-session-projection/lib/index.js');
    const storeMod = await loadHostModule('dsh-session-store/lib/index.js');
    const persistedMod = await loadHostModule('dsh-session-data-persisted/lib/index.js');
    const ctx: any = new host.Context();
    // 顺序：sessionData → SessionStore → registry（0.3.0-rc.1 注入链）。
    await ctx.plugin(persistedMod.default ?? persistedMod.PersistedSessionDataService);
    await ctx.plugin(storeMod.default ?? storeMod.SessionStore);
    await ctx.plugin(projMod.default ?? projMod.SessionProjectionRegistry);
    const bareAdapter = new HostAdapter(ctx);
    await bareAdapter.registerProjectionUnit();
    try {
      const bareData = await ctx.sessionData.create(host.SessionId(`t6-nometer-${Date.now()}`));
      const session = host.Session.fromData(bareData, { mode: 'create' });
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
        ...createSessionRuntime(config, mintStepTokens(10000), 10),
        stepBaselineTokens: mintStepTokens(8000),
        defer: { streak: 2, pending: { step: 9, turn: 0 } },
      };

      const native = decide(snap, rt, config, 11, { increments: { nativeCompressCompleted: 1 } });
      expect(native.newRuntime.stepBaselineTokens).toBe(snap.meter.stepTokens);
      expect(native.newRuntime.defer.streak).toBe(2);
      expect(native.newRuntime.defer.pending).toEqual({ step: 9, turn: 0 });

      const plugin = decide(snap, rt, config, 11, { increments: { compressCompleted: 1 } });
      expect(plugin.newRuntime.defer.streak).toBe(0);
      expect(plugin.newRuntime.defer.pending).toBeUndefined();
      expect(plugin.newRuntime.stepBaselineTokens).toBe(snap.meter.stepTokens);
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
    // cooldown=5（默认）：turn1 内只在 pre-step2 发出一次；冷却以跨轮累计
    // 步数（counts.modelStepsCompleted）计、跨轮持续生效（不随轮内步号重置）。
    const config: PluginConfig = {
      ...DEFAULT_PLUGIN_CONFIG, growthTokens: 1, nudgeCooldownSteps: 5, emergencyPct: 0.99, promptLocale: 'en', minCandidateTokens: 1, minNudgeTokens: 1, preserveRecentBlocks: 0,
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
      // 判别串用 nudge 生效提示行（静态 section 也含 context_compress 字面，必须避开）。
      const NUDGE_MARKER = 'This reminder takes effect from the next step.';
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

  it('跨轮回归：第二轮 payload.step 从 1 起、累计步 ≥5 且增长达阈值时仍 emit（累计钟）', async () => {
    const host: HostBundle = await loadHost();
    const config: PluginConfig = {
      ...DEFAULT_PLUGIN_CONFIG, growthTokens: 1, nudgeCooldownSteps: 5, emergencyPct: 0.99, promptLocale: 'en', minCandidateTokens: 1, minNudgeTokens: 1, preserveRecentBlocks: 0,
    };
    const stack = await createAgentStack(host, { label: 't6-cross-turn' });
    try {
      const session = stack.agent.session;
      const sessionId = String(session.id);
      // 种子轮：真实 agent 栈跑一轮（默认回复），使累计模型步数与步进表面量立起。
      stack.agent.followup(host.createUserMessage({
        source: { kind: 'user' }, content: [{ type: 'text', text: 'cross-turn seed turn' }],
      }));
      await stack.agent.whenIdle();

      const installation = await installStrata(stack.ctx, config);
      const { adapter, store } = installation;
      const seedSnap = asSnap(adapter.getSnapshot(session));
      expect(seedSnap.counts.modelStepsCompleted).toBeGreaterThanOrEqual(1);

      // 第一轮：首呼建基线（增长为 0 不发），追加一轮交换攒出增长后以大步号 24 复呼走到首次 emit。
      // 旧接线（传 payload.step）下首次 emit 戳记 lastNudgeStep=24；累计钟（新接线）下戳记当次累计值。
      await installation.handlePreStep({ agent: { session }, step: 24 } as never, async (p: unknown) => p);
      appendExchange(session, host, {
        turn: 40, step: 24, userText: 'cross-turn round one extra user', assistantText: 'cross-turn round one extra reply',
      });
      await installation.handlePreStep({ agent: { session }, step: 24 } as never, async (p: unknown) => p);
      const first = store.get(sessionId);
      expect(first?.defer.pending).toBeDefined();

      // 新一轮：追加五轮交换使累计模型步数再进 ≥5、表面量继续增长；payload.step 从 1 起（轮内重置号）。
      for (let i = 0; i < 5; i++) {
        appendExchange(session, host, {
          turn: 41 + i, step: 1,
          userText: `cross-turn round two user ${i}`, assistantText: `cross-turn round two reply ${i}`,
        });
      }
      const beforeSecond = asSnap(adapter.getSnapshot(session));
      expect(beforeSecond.counts.modelStepsCompleted).toBeGreaterThanOrEqual(5);

      await installation.handlePreStep({ agent: { session }, step: 1 } as never, async (p: unknown) => p);
      const second = store.get(sessionId);
      // 累计钟：冷却以跨轮累计步计已过（差 ≥5）、增长达阈值 → 第二轮仍 emit（pending 重记、戳记为累计值）。
      // 旧接线（payload.step）下差值 1-24 为负、冷却永不放行 → 第二轮不发、pending 被增量消费后不重记。
      expect(second?.defer.pending).toBeDefined();
      expect(second?.lastNudgeStep).toBe(beforeSecond.counts.modelStepsCompleted);
      probeLog('[T6] cross-turn cumulative clock: second-turn emit with cumulative lastNudgeStep=',
        beforeSecond.counts.modelStepsCompleted);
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

      // 0.3.0-rc.1：SessionStore.fork 已移除——经 readonlyView().fork(at=末事件)
      // 取子数据，再以 Session.fromData 构造子会话（detached 口径本测试足够）。
      const childData = await parent.readonlyView().fork(
        host.SessionId(`t6-fork-child-${Date.now()}`),
        { at: parent.seq - 1 },
      );
      const child = host.Session.fromData(childData, { mode: 'create' });
      expect(child.header.isSeeded).toBe(true);
      const childSnap = asSnap(adapter.getSnapshot(child));
      expect(childSnap.counts).toEqual(parentSnap.counts);
      expect(childSnap.generation).toBe(parentSnap.generation);
      expect(childSnap.surfaceBlocks.map((b) => [...b.seqs])).toEqual(parentSnap.surfaceBlocks.map((b) => [...b.seqs]));
      probeLog('[T6] fork replay parity: generation=', childSnap.generation, 'counts=', JSON.stringify(childSnap.counts));

      // subagent 风格会话（origin 头字段，真实 team 栈同型）——结构修复后同权
      // 0.3.0-rc.1：SessionStore.create(id, {meta}) 已移除——sessionData.create
      // 以 (id, meta) 建头，再 Session.fromData 构造。
      const subData = await stack.ctx.sessionData.create(host.SessionId(`t6-sub-${Date.now()}`), {
        origin: 'subagent', parentSession: parent.id, delegationDepth: 1,
      });
      const sub = host.Session.fromData(subData, { mode: 'create' });
      expect(sub.header.origin).toBe('subagent');

      const statusTool = createContextStatusTool({ adapter, store: installation.store, config });

      const subValue: any = await statusTool.execute({}, { agent: { session: sub } } as never);
      expect(subValue.visible).toBe(true);
      expect(subValue.text).toMatch(/unknown|[0-9]{4,}/);
      // status 兜底建基线须以步进口径立 runtime（结构修复 Minor-3 链条前段判别）
      expect(installation.store.get(String(sub.id))?.stepBaselineTokens).toBeDefined();

      const childValue: any = await statusTool.execute({}, { agent: { session: child } } as never);
      expect(childValue.visible).toBe(true);
      expect(childValue.text).toMatch(/unknown|[0-9]{4,}/); // 已校准压力数值或缺失面 unknown，如实呈现

      // pre-step 在 subagent 会话正常调度（建 runtime；子会话同权定案）
      const nextResult = await installation.handlePreStep({ agent: { session: sub }, step: 1 } as never, async (p: unknown) => p);
      expect(nextResult).toBeDefined();
      expect(installation.store.get(String(sub.id))).toBeDefined();

      // Minor-5：fork 子会话首观无幻影增量——继承计数被游标采纳，连续两轮 streak 不动
      const childId = String(child.id);
      await installation.handlePreStep({ agent: { session: child }, step: 1 } as never, async (p: unknown) => p);
      expect(installation.store.get(childId)?.defer.streak).toBe(0);
      await installation.handlePreStep({ agent: { session: child }, step: 2 } as never, async (p: unknown) => p);
      expect(installation.store.get(childId)?.defer.streak).toBe(0);
      expect(installation.store.get(childId)?.defer.pending).toBeUndefined();
      probeLog('[T6] subagent included + fork visible policy verified');
    } finally {
      await stack.dispose();
    }
  });
});

describe('restart count parity (serialization round trip hydrate)', () => {
  it('中段行经 serialize→deserialize 往返后 hydrate 重折，counts.modelStepsCompleted 与重折前值等值（不回退、不双计）', async () => {
    const host: HostBundle = await loadHost();
    const { ctx, dispose } = await createMeterStack(host);
    try {
      const { session } = await createProbeSession('t6-restart-counts');
      appendSystem(session);
      appendRequestHeader(session);
      append1(session, ['turn/start', { turn: 0 }]);
      appendExchange(session, host, {
        turn: 0, step: 1, userText: 'restart probe user one', assistantText: 'restart probe reply one',
      });
      const ex2 = appendExchange(session, host, {
        turn: 0, step: 2, userText: 'restart probe user two', assistantText: 'restart probe reply two',
      });
      appendExchange(session, host, {
        turn: 0, step: 3, userText: 'restart probe user three', assistantText: 'restart probe reply three',
      });
      append1(session, ['turn/end', { turn: 0 }]);

      // 恢复前已观测值：全量纯重折（与快照 builder 同 reducer 的累计计数）。
      const events = session.snapshotEvents();
      const coreEvents = events.map((e: any) => translateSessionEvent(e));
      const preCounts = reduceEvents(coreEvents).modelStepsCompleted;
      expect(preCounts).toBe(3);

      const adapter = new HostAdapter(ctx);
      await adapter.registerProjectionUnit();
      // 序列化往返恢复：中段行（至 ex2 assistant 事件）状态经真实
      // serializeProjectionState→deserializeProjectionState 往返（deserialize
      // 逐字段校验 counts 等字段类型，见 projection-unit.ts）后播种进真实
      // State Map；stateOf 首触时框架以行内状态为基折叠后缀事件（宿主 restore
      // 语义，前缀 apply 被跳过），恢复值须与钉住的前值等值——回退或双重计数
      // 都会偏离 preCounts，等值断言同时排除两者。
      // 0.3.0-rc.1：registry.hydrate 已删除——播种走 sessionData 状态注册表
      // restoreFromCheckpoint（读模式 open 恢复存储行走的同一路径），rows 形状不变。
      const midIdx = events.findIndex((e: any) => e.seq === ex2.assistantSeq);
      expect(midIdx).toBeGreaterThan(0);
      const midState = deserializeProjectionState(
        serializeProjectionState(reduceEvents(coreEvents.slice(0, midIdx + 1))),
      );
      expect(midState.modelStepsCompleted).toBe(2);
      (ctx as any).sessionData.states.restoreFromCheckpoint(session, {
        [PROJECTION_UNIT_KEY]: {
          ver: PROJECTION_STATE_VERSION,
          seq: events[midIdx].seq,
          val: midState,
        },
      });

      const restored = asSnap(adapter.getSnapshot(session));
      expect(restored.counts.modelStepsCompleted).toBe(preCounts);
      probeLog('[T6] restart count parity: pre=', preCounts,
        'restored=', restored.counts.modelStepsCompleted);
      await adapter.dispose();
    } finally {
      await dispose();
    }
  });

  it('旧 ver 行与 v7 形状行被跳种子走 init：恢复值与全量重折等值且不抛', async () => {
    const host: HostBundle = await loadHost();
    const { ctx, dispose } = await createMeterStack(host);
    try {
      const { session } = await createProbeSession('t6-restart-v7-seed');
      const { session: fullSession } = await createProbeSession('t6-restart-v7-full-refold');
      const seedTranscript = (s: typeof session, h: HostBundle) => {
        appendSystem(s);
        appendRequestHeader(s);
        append1(s, ['turn/start', { turn: 0 }]);
        appendExchange(s, h, {
          turn: 0, step: 1, userText: 'restart v7 probe user one', assistantText: 'restart v7 probe reply one',
        });
        const middle = appendExchange(s, h, {
          turn: 0, step: 2, userText: 'restart v7 probe user two', assistantText: 'restart v7 probe reply two',
        });
        appendExchange(s, h, {
          turn: 0, step: 3, userText: 'restart v7 probe user three', assistantText: 'restart v7 probe reply three',
        });
        append1(s, ['turn/end', { turn: 0 }]);
        return middle;
      };
      const ex2 = seedTranscript(session, host);
      seedTranscript(fullSession, host);

      const adapter = new HostAdapter(ctx);
      await adapter.registerProjectionUnit();

      const events = session.snapshotEvents();
      const coreEvents = events.map((e: any) => translateSessionEvent(e));
      const expectedState = reduceEvents(coreEvents);
      const preCounts = expectedState.modelStepsCompleted;
      expect(preCounts).toBe(3);

      // 期望值来自未播种的真实适配器全量重折（独立会话，避免被首行缓存遮蔽）。
      const unseededSnap = asSnap(adapter.getSnapshot(fullSession));
      expect(unseededSnap.counts.modelStepsCompleted).toBe(preCounts);
      const expectedCounts = {
        modelStepsCompleted: expectedState.modelStepsCompleted,
        compressCompleted: expectedState.compressCompleted,
        nativeCompressCompleted: expectedState.nativeCompressCompleted,
        toolCalls: { ...expectedState.toolCalls },
      };
      const expectedSurfaceSeqs = unseededSnap.surfaceBlocks.map((b) => [...b.seqs]);
      expect(unseededSnap.counts).toEqual(expectedCounts);

      const midIdx = events.findIndex((e: any) => e.seq === ex2.assistantSeq);
      expect(midIdx).toBeGreaterThan(0);
      const midState = deserializeProjectionState(
        serializeProjectionState(reduceEvents(coreEvents.slice(0, midIdx + 1))),
      );
      expect(midState.modelStepsCompleted).toBe(2);

      // v7 形状样本（豁免 grep 清零）：旧键手工重塑为 flat 节点、删 chunks 键，模拟升级前的持久化行。
      // @ts-ignore -- structuredClone 运行时存在，项目 lib 无 DOM/Node 类型面
      const v7Val: any = structuredClone(midState);
      v7Val.surfaceNodes = (v7Val.surfaceChunks as unknown[]).flat(); // v7 形状样本（豁免 grep 清零）
      v7Val.historyNodes = (v7Val.historyChunks as unknown[]).flat(); // v7 形状样本（豁免 grep 清零）
      delete v7Val.surfaceChunks;
      delete v7Val.historyChunks;

      const seedAndSnap = (ver: number): Snapshot => {
        (ctx as any).sessionData.states.restoreFromCheckpoint(session, {
          [PROJECTION_UNIT_KEY]: {
            ver,
            seq: events[midIdx].seq,
            val: v7Val,
          },
        });
        return asSnap(adapter.getSnapshot(session));
      };

      // 行 A：旧 ver 7（字面）行被框架按 ver 不符跳种子，首触走 init 全量重折。
      const rowA = seedAndSnap(7);
      expect(rowA.counts).toEqual(expectedCounts);
      expect(rowA.counts.modelStepsCompleted).toBe(preCounts);
      expect(rowA.surfaceBlocks.map((b) => [...b.seqs])).toEqual(expectedSurfaceSeqs);

      // 行 B：现行 ver 但 v7 形状 val 被插件 schema 拒收而跳种子，不得抛错。
      const rowB = seedAndSnap(PROJECTION_STATE_VERSION);
      expect(rowB.counts).toEqual(expectedCounts);
      expect(rowB.counts.modelStepsCompleted).toBe(preCounts);
      expect(rowB.surfaceBlocks.map((b) => [...b.seqs])).toEqual(expectedSurfaceSeqs);

      probeLog('[T-CL3] v7 seed parity: pre=', preCounts,
        'rowA=', rowA.counts.modelStepsCompleted, 'rowB=', rowB.counts.modelStepsCompleted);
      await adapter.dispose();
    } finally {
      await dispose();
    }
  });
});

describe('tool visibility (Important-1)', () => {
  it('无条件注册 + getAll 声明集：subagent/fork/父三作用域均含 context_status', async () => {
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

      // 0.3.0-rc.1：条件激活 `when` 与 resolve()/definitions() 已移除——四工具
      // 无条件注册（旧 when 恒放行 ≡ 无条件），验收面改为根注册表 getAll(agent)
      // 声明集（原生根下列该 agent 可直调的全部条目）。
      const namesFor = (agent: unknown): string[] =>
        stack.ctx.tools.getAll(agent).map((d: any) => d.name) as string[];
      expect(namesFor(parent)).toContain('context_status');
      expect(namesFor(childAgent)).toContain('context_status');
      expect(namesFor(subAgent)).toContain('context_status');
      probeLog('[T6-FIX] unconditional visibility: parent+fork+subagent all contain context_status');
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

describe('meter caliber split + pressureRatio (structural fixes Task 2)', () => {
  it('pressureRatio: 缺配/无样本回 undefined，contextPressure 抛错收敛', async () => {
    // 缺配（无 tokenMeter 服务）：bare ctx 同 Minor-7 构造
    const host: HostBundle = await loadHost();
    const projMod = await loadHostModule('dsh-session-projection/lib/index.js');
    const storeMod = await loadHostModule('dsh-session-store/lib/index.js');
    const persistedMod = await loadHostModule('dsh-session-data-persisted/lib/index.js');
    const bareCtx: any = new host.Context();
    await bareCtx.plugin(persistedMod.default ?? persistedMod.PersistedSessionDataService);
    await bareCtx.plugin(storeMod.default ?? storeMod.SessionStore);
    await bareCtx.plugin(projMod.default ?? projMod.SessionProjectionRegistry);
    const bareAdapter = new HostAdapter(bareCtx);
    await bareAdapter.registerProjectionUnit();
    try {
      const bareData = await bareCtx.sessionData.create(host.SessionId(`t2-nometer-${Date.now()}`));
      const session = host.Session.fromData(bareData, { mode: 'create' });
      expect(bareAdapter.pressureRatio(session)).toBeUndefined();
    } finally {
      await bareAdapter.dispose();
      await bareCtx.dispose?.();
    }

    // 无样本：meter 栈探针会话无任何请求 → 无压力样本
    const { adapter, meter, dispose } = await makeAdapterOnMeterStack();
    try {
      const { session } = await createProbeSession('t2-nosample');
      appendSystem(session);
      appendExchange(session, host, { turn: 0, step: 1, userText: 'nosample user', assistantText: 'nosample reply' });
      expect(adapter.pressureRatio(session)).toBeUndefined();
      // 抛错收敛（设计 M-5：contextPressure 抛错与缺失同归 undefined）
      (meter as any).contextPressure = () => { throw new Error('probe-boom'); };
      expect(adapter.pressureRatio(session)).toBeUndefined();
      probeLog('[T2] pressureRatio faces: missing-meter/no-sample/throw all undefined');
    } finally {
      await dispose();
    }
  });

  it('calibrate: measure totalTokens 脏值/返回 null → 快照省略校准数（体内抛错仍走失败面）', async () => {
    const { host, adapter, meter, dispose } = await makeAdapterOnMeterStack();
    try {
      const { session } = await createProbeSession('t2-calib-dirty');
      appendSystem(session);
      appendExchange(session, host, { turn: 0, step: 1, userText: 'calib dirty user', assistantText: 'calib dirty reply' });
      (meter as any).measure = () => ({
        totalTokens: Number.NaN, logRevision: 1,
        baseline: { kind: 'estimated', tokens: 0 },
        surfaceTokens: 0, surfaceDeltaTokens: 0, nodes: [],
      });
      const dirty = adapter.getSnapshot(session, undefined, 'calibrate');
      expect(isFailure(dirty)).toBe(false);
      expect(asSnap(dirty).meter.calibrateTokens).toBeUndefined();
      (meter as any).measure = () => null;
      const nulled = adapter.getSnapshot(session, undefined, 'calibrate');
      expect(isFailure(nulled)).toBe(false);
      expect(asSnap(nulled).meter.calibrateTokens).toBeUndefined();
      (meter as any).measure = () => { throw new Error('measure boom'); };
      const thrown = adapter.getSnapshot(session, undefined, 'calibrate');
      expect(isFailure(thrown)).toBe(true);
      expect((thrown as { code: string }).code).toBe('PROJECTION_READ_FAILED');
    } finally {
      await dispose();
    }
  });

  it('estimate 脏值链：estimateMessage 非有限 → 节点走占位价（非 0）', async () => {
    const { host, adapter, meter, dispose } = await makeAdapterOnMeterStack();
    try {
      (meter as any).estimateMessage = () => Number.NaN;
      const empty = await createProbeSession('t2-est-empty');
      appendSystem(empty.session);
      const base = Number(asSnap(adapter.getSnapshot(empty.session)).meter.stepTokens);
      const full = await createProbeSession('t2-est-full');
      appendSystem(full.session);
      appendExchange(full.session, host, {
        turn: 0, step: 1,
        userText: 'placeholder probe user text',
        assistantText: 'placeholder reply',
      });
      const withNodes = Number(asSnap(adapter.getSnapshot(full.session)).meter.stepTokens);
      expect(withNodes - base).toBe(
        estimateNodeTokens('placeholder probe user text') + estimateNodeTokens('placeholder reply'),
      );
    } finally {
      await dispose();
    }
  });

  it('真实 meter 栈：compress 后 pressureTokens 样本未刷新，抑制窗三轮成立', async () => {
    const host: HostBundle = await loadHost();
    const stack = await createAgentStack(host, { label: 't2-caliber' });
    // 直用 HostAdapter（不经 installStrata 工具注册面）：本格验 meter 栈样本行为，
    // 工具 when 面属 Task 3 中间态，不在此格纠缠。
    const adapter = new HostAdapter(stack.ctx);
    await adapter.registerProjectionUnit();
    try {
      const agent = stack.agent;
      agent.followup(host.createUserMessage({
        source: { kind: 'user' }, content: [{ type: 'text', text: 'caliber stale sample probe turn' }],
      }));
      await agent.whenIdle();
      const session = agent.session;
      // FakeLlm.prepareCall 不带 context（harness 局限，真实 llm 供给）：
      // agent-loop 写的 request/context 无窗口字段，补一条同型事件给分母。
      append1(session, ['request/context', { provider: PROBE_PROVIDER, model: PROBE_MODEL, contextWindow: 200_000 }]);
      const pr1 = adapter.pressureRatio(session);
      expect(typeof pr1).toBe('number');
      expect(pr1 as number).toBeGreaterThanOrEqual(0);

      // 真实 plugin compress 落盘（无新模型请求介入）
      const events: any[] = session.snapshotEvents();
      const firstUser = events.find((e) => e.type === 'user/message' && e.data?.source?.kind === 'user');
      const firstAssistant = events.find((e) => e.type === 'assistant/message');
      expect(firstUser).toBeDefined();
      expect(firstAssistant).toBeDefined();
      const landed = adapter.appendBatch(session, buildFourConnected({
        host,
        compactionId: mintStrataCompactionId(),
        shadowedSeqs: [firstUser.seq, firstAssistant.seq],
        baseSeq: session.seq,
        turn: null,
        summaryText: 'caliber probe summary',
      }) as never);
      expect(landed.ok).toBe(true);

      const after = asSnap(adapter.getSnapshot(session));
      expect(after.counts.compressCompleted).toBe(1);
      // 陈旧样本前提：compress 不触发新请求，pressureTokens 仍为压缩前样本
      const pr2 = adapter.pressureRatio(session);
      expect(pr2).toBe(pr1);

      // 抑制窗三轮（真实 pr 贯穿；emergencyPct 0 使未抑制时紧急档必达线）
      const config: PluginConfig = { ...DEFAULT_PLUGIN_CONFIG, growthTokens: 10_000_000, emergencyPct: 0 };
      const rt = createSessionRuntime(config, after.meter.stepTokens, 0);
      const r1 = decide(after, rt, config, 1, { increments: { compressCompleted: 1 }, pressureRatio: pr2 });
      expect(r1.decision).toBe('none');
      expect(r1.newRuntime.emergencySuppressArmed).toBe(true);

      appendExchange(session, host, { turn: 7, step: 9, userText: 'post compress user', assistantText: 'post compress reply' });
      const after2 = asSnap(adapter.getSnapshot(session));
      expect(after2.counts.modelStepsCompleted).toBe(after.counts.modelStepsCompleted + 1);
      const r2 = decide(after2, r1.newRuntime, config, 2, { increments: { modelStepsCompleted: 1 }, pressureRatio: adapter.pressureRatio(session) });
      expect(r2.decision).toBe('none');
      expect(r2.newRuntime.emergencySuppressArmed).toBe(false);

      const r3 = decide(after2, r2.newRuntime, config, 3, { pressureRatio: adapter.pressureRatio(session) });
      expect(r3.decision).toBe('emergency');
      probeLog('[T2] stale-sample suppression window on real meter stack: pr=', pr1, 'three rounds ok');
    } finally {
      await adapter.dispose();
      await stack.dispose();
    }
  });
});

describe('status 兜底建基线 + 入口压力比接线（结构修复复核 Minor-3/4）', () => {
  it('status 兜底以同一快照 stepTokens（非 calibrateTokens）建 runtime 基线', async () => {
    const snapshot: Snapshot = {
      generation: 0,
      surfaceBlocks: [],
      historyBlocks: [],
      bridge: new Map(),
      meter: {
        stepTokens: mintStepTokens(1000),
        calibrateTokens: mintCalibrateTokens(31000),
        contextWindow: 200_000,
      },
      lock: {},
      openTurn: null,
      counts: { modelStepsCompleted: 0, compressCompleted: 0, nativeCompressCompleted: 0, toolCalls: {} },
      compressTransactions: [],
    };
    const fakeAdapter = { getSnapshot: () => snapshot } as never;
    const store = new SessionRuntimeStore();
    const tool = createContextStatusTool({ adapter: fakeAdapter, store, config: DEFAULT_PLUGIN_CONFIG });
    const value: any = await tool.execute({}, { agent: { session: { id: 'status-fallback-1' } } } as never);
    expect(value.visible).toBe(true);
    // 判别：基线必须等于步进口径 1000，若误灌 calibrate 将为 31000
    expect(store.get('status-fallback-1')?.stepBaselineTokens).toBe(1000);
    expect(Number(store.get('status-fallback-1')?.stepBaselineTokens)).not.toBe(31000);
    // 压力行读 calibrate、增长行同口径为 0（两口径在同一回执内分工可见）
    expect(value.text).toContain('31000');
  });

  it('status 的 blocks 参数透传到渲染面：none 不出块表、all/relevant/非法值秩序不变', async () => {
    const snapshot: Snapshot = {
      generation: 0,
      surfaceBlocks: [
        { id: 'b0' as never, kind: 'user', seqs: [1], tokens: 40, tier: 0 },
        { id: 'b1' as never, kind: 'assistant', seqs: [2], tokens: 60, tier: 0 },
      ],
      historyBlocks: [
        { id: 'h0' as never, kind: 'user', seqs: [1], tokens: 40, tier: 0, shadowed: false },
        { id: 'h1' as never, kind: 'assistant', seqs: [2], tokens: 60, tier: 0, shadowed: false },
      ],
      bridge: new Map([['b0', ['h0']], ['b1', ['h1']]] as never),
      meter: { stepTokens: mintStepTokens(1000) },
      lock: {},
      openTurn: null,
      counts: { modelStepsCompleted: 0, compressCompleted: 0, nativeCompressCompleted: 0, toolCalls: {} },
      compressTransactions: [],
    };
    const fakeAdapter = { getSnapshot: () => snapshot } as never;
    const tool = createContextStatusTool({ adapter: fakeAdapter, store: new SessionRuntimeStore(), config: DEFAULT_PLUGIN_CONFIG });
    const run = async (args: unknown) =>
      String((await tool.execute(args, { agent: { session: { id: 'status-blocks-1' } } } as never) as { text: string }).text);

    const none = await run({ blocks: 'none' });
    expect(none).not.toContain(' b0 [user] ');
    const all = await run({ blocks: 'all' });
    expect(all).toContain(' b0 [user] ');
    expect(all).toContain(' b1 [assistant] ');
    const missing = await run({});
    expect(missing).toContain(' b1 [assistant] ');
    const bogus = await run({ blocks: 'everything' });
    expect(bogus).toBe(missing); // 非法值一律回 relevant，且不报错
  });

  it('status 的 nudgeLog 参数：true 渲染最近判定日志，缺省/假值不出该段（P1 §6.5）', async () => {
    const snapshot: Snapshot = {
      generation: 0,
      surfaceBlocks: [],
      historyBlocks: [],
      bridge: new Map(),
      meter: { stepTokens: mintStepTokens(1000) },
      lock: {},
      openTurn: null,
      counts: { modelStepsCompleted: 0, compressCompleted: 0, nativeCompressCompleted: 0, toolCalls: {} },
      compressTransactions: [],
    };
    const fakeAdapter = { getSnapshot: () => snapshot } as never;
    const store = new SessionRuntimeStore();
    store.appendNudgeLog('status-nudgelog-1', {
      step: 42, turn: 3, decision: 'none', reason: 'growth-below-threshold',
      growth: 1234, threshold: 50000, streak: 0, pending: false,
      lastNudgeStep: 40, baseline: 1000, planStatus: 'ok',
    });
    const tool = createContextStatusTool({ adapter: fakeAdapter, store, config: DEFAULT_PLUGIN_CONFIG });
    const run = async (args: unknown) =>
      String((await tool.execute(args, { agent: { session: { id: 'status-nudgelog-1' } } } as never) as { text: string }).text);

    const withLog = await run({ nudgeLog: true });
    expect(withLog).toContain('reason=growth-below-threshold');
    expect(withLog).toContain('lastNudgeStep=40');
    expect(withLog).toContain('planStatus=ok');
    const without = await run({});
    expect(without).not.toContain('reason=growth-below-threshold');
    const falsey = await run({ nudgeLog: false });
    expect(falsey).toBe(without);
  });

  it('execute 整体兜底：adapter 抛错回 STATUS_INTERNAL_ERROR 结构化回执，不裸抛（C-MINOR-5）', async () => {
    const fakeAdapter = {
      getSnapshot: () => { throw new Error('snapshot exploded'); },
    } as never;
    const tool = createContextStatusTool({ adapter: fakeAdapter, store: new SessionRuntimeStore(), config: DEFAULT_PLUGIN_CONFIG });
    const value: any = await tool.execute({}, { agent: { session: { id: 'status-internal-1' } } } as never);
    expect(value.visible).toBe(true);
    expect(value.text).toContain('STATUS_INTERNAL_ERROR');
    expect(value.text).toContain('snapshot exploded');
  });

  it('handlePreStep 入口真传 pressureRatio：紧急档经入口接线触发（误传 undefined 必红）', async () => {
    const host: HostBundle = await loadHost();
    const stack = await createAgentStack(host, { label: 't2-wiring' });
    let installation: Awaited<ReturnType<typeof installStrata>> | undefined;
    try {
      const agent = stack.agent;
      agent.followup(host.createUserMessage({
        source: { kind: 'user' }, content: [{ type: 'text', text: 'wiring probe turn' }],
      }));
      await agent.whenIdle();
      const session = agent.session;
      append1(session, ['request/context', { provider: PROBE_PROVIDER, model: PROBE_MODEL, contextWindow: 200_000 }]);
      const probe = new HostAdapter(stack.ctx);
      expect(typeof probe.pressureRatio(session)).toBe('number');
      await probe.dispose();

      // growth 巨大 + emergencyPct 0：仅当入口把真实 pressureRatio 传进 decide 时紧急档触发；
      // 若误传 undefined，常规档远未达阈值、整轮 none，pending 不会记。
      installation = await installStrata(stack.ctx, { growthTokens: 10_000_000, emergencyPct: 0 });
      const cumulativeBefore = asSnap(installation.adapter.getSnapshot(session)).counts.modelStepsCompleted;
      await installation.handlePreStep({ agent: { session }, step: 1 } as never, async (p: unknown) => p);
      const rt = installation.store.get(String(session.id));
      expect(rt?.defer.pending).toBeDefined();
      // 戳记来源钉住当次快照累计值（非轮内 payload.step 字面巧合；跨轮判别由跨轮回归例承载）。
      expect(rt?.lastNudgeStep).toBe(cumulativeBefore);
    } finally {
      await installation?.dispose();
      await stack.dispose();
    }
  });

  it('injectNudge 投递抛错只告警一次、不反噬调用方（C-MINOR-6）', () => {
    const g = globalThis as unknown as { console: { warn: (m: string) => void } };
    const spy = vi.spyOn(g.console, 'warn').mockImplementation(() => undefined);
    try {
      const fakeCtx = {
        agents: { get: () => { throw new Error('agent registry exploded'); } },
      } as never;
      const adapter = new HostAdapter(fakeCtx);
      const session = { id: 'inject-warn-1' } as never;
      expect(() => adapter.injectNudge(session, {} as never)).not.toThrow();
      expect(() => adapter.injectNudge(session, {} as never)).not.toThrow();
      expect(spy).toHaveBeenCalledTimes(1);
      expect(String(spy.mock.calls[0][0])).toContain('agent registry exploded');
    } finally {
      spy.mockRestore();
    }
  });

  it('handlePreStep 主体抛错告警一次且 next 恒单次放行（C-MINOR-6）', async () => {
    const host: HostBundle = await loadHost();
    const stack = await createAgentStack(host, { label: 't2-warn' });
    let installation: Awaited<ReturnType<typeof installStrata>> | undefined;
    const g = globalThis as unknown as { console: { warn: (m: string) => void } };
    const spy = vi.spyOn(g.console, 'warn').mockImplementation(() => undefined);
    try {
      installation = await installStrata(stack.ctx, { ...DEFAULT_PLUGIN_CONFIG });
      const evilSession: Record<string, unknown> = {};
      Object.defineProperty(evilSession, 'id', {
        get() { throw new Error('id exploded'); },
      });
      let nextCalls = 0;
      const payload = { agent: { session: evilSession }, step: 1 } as never;
      const out = await installation.handlePreStep(payload, async (p: unknown) => {
        nextCalls += 1;
        return p;
      });
      expect(out).toBe(payload);
      expect(nextCalls).toBe(1);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(String(spy.mock.calls[0][0])).toContain('id exploded');
    } finally {
      spy.mockRestore();
      await installation?.dispose();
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
      // 0.3.0-rc.1 admission（system-prompt-integrations）：章节更新为追加式，
      // 历史 system 消息保留在表面（模型仍能看到旧文本），dispose 后的验收面改为：
      // ① 退役通知随下一次组装送达；② 最后一个 system 更新不再携带本章节文本。
      expect(lastCall).toContain('The earlier instructions from strata:context-policy no longer apply.');
      const systemEvents = stack.agent.session.snapshotEvents().filter((e: any) => e.type === 'system/message');
      const lastSystemText = JSON.stringify(systemEvents[systemEvents.length - 1]?.data ?? {});
      expect(lastSystemText).not.toContain('## Context management (strata)');
      probeLog('[T6] section registers at order 700 (behavioral) and dispose retires it');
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

// ── Task 3（锚定采样面）：sampleAnchor 五形态 mock + tools helper 等价 +
// getSnapshot 复用计数 + real-stack 不变式。mock 面以可控 stub tokenMeter
// 构造（adapter 经鸭子类型取 (ctx as any).tokenMeter），不改 adapter 取法；
// sampleAnchor 为 measure-only，不依赖投影 handle（stub ctx 无 handle）。
describe('sampleAnchor + tools helper + reuse (anchor sampling)', () => {
  /** stub ctx 适配器：tokenMeter 经 (ctx as any).tokenMeter 鸭子面注入。 */
  const stubAdapter = (tokenMeter: unknown, handle?: unknown) =>
    new HostAdapter({ tokenMeter } as never, handle as never);

  const stubSession = (header: unknown = {}) => ({ requestHeader: () => header }) as any;

  /** 宿主 estimateToolsTokens 口径（克隆 estimate.ts：ceil(JSON 长度/4)+块开销4）。 */
  const hostToolsPrice = (tools: unknown[]): number => Math.ceil(JSON.stringify(tools).length / 4) + 4;

  const usageMeasurement = (usage: Record<string, unknown>, over: Record<string, unknown> = {}) => ({
    logRevision: 42,
    baseline: { kind: 'usage', tokens: 999, usage },
    surfaceDeltaTokens: 30,
    surfaceTokens: 180,
    totalTokens: 260,
    nodes: [],
    ...over,
  });

  it('sampleAnchor maps usage kind with rho via guard-aligned pairing', async () => {
    // guard 同配对（§5.3）：分子=usage 总量（含 output），分母=锚表面价
    // （surfaceTokens-surfaceDeltaTokens，含锚次助手启发价）+当前 tools 价。
    const tools = [{ name: 'probe_tool', description: 'anchor sampling probe tool schema padding' }];
    const measure = vi.fn((_session: unknown) => usageMeasurement({
      inputTokens: 100, cacheReadTokens: 50, cacheWriteTokens: 25, outputTokens: 25,
    }));
    const adapter = stubAdapter({ measure });
    const session = stubSession({ tools });

    const sample = adapter.sampleAnchor(session);
    expect(sample).not.toBeNull();
    expect(measure).toHaveBeenCalledTimes(1);
    expect(measure.mock.calls[0]?.[0]).toBe(session);
    expect(measure.mock.calls[0]).toHaveLength(1); // 不传 header
    expect(sample?.kind).toBe('usage');
    expect(Number(sample?.total)).toBe(260);
    expect(sample?.logRevision).toBe(42);
    expect(sample?.usagePromptTokens).toBe(175); // 100+50+25，不含 output
    const expectedRho = 200 / ((180 - 30) + hostToolsPrice(tools)); // 分子含 output 25
    expect(sample?.rhoAnchor).toBeCloseTo(expectedRho, 12);
    // prompt 侧分子（175）或仅表面分母（150）都会偏离期望值，钉住配对口径
    expect(sample?.rhoAnchor).not.toBeCloseTo(175 / ((180 - 30) + hostToolsPrice(tools)), 6);
  });

  it('sampleAnchor: surfaceTokens - surfaceDeltaTokens identity, cache fields ?? 0', async () => {
    // cacheRead/cacheWrite 缺失按 ?? 0；锚表面经恒等式反推（180-30 形态的
    // 小数：surface=120, delta=20 → 锚价 100，rho=100/100=1；误用 surface
    // 本体 120 作分母将得 0.833…）。
    const measure = vi.fn(() => usageMeasurement(
      { inputTokens: 80, outputTokens: 20 },
      { surfaceTokens: 120, surfaceDeltaTokens: 20, totalTokens: 111, logRevision: 7 },
    ));
    const adapter = stubAdapter({ measure });
    const sample = adapter.sampleAnchor(stubSession());
    expect(sample?.kind).toBe('usage');
    expect(sample?.usagePromptTokens).toBe(80);
    expect(sample?.rhoAnchor).toBe(1);
    expect(Number(sample?.total)).toBe(111);
    expect(sample?.logRevision).toBe(7);
  });

  it('sampleAnchor: non-finite usage bucket drops only rho, keeps sample', async () => {
    // output 桶非有限：rho 丢弃，样本保留（kind/total 可供 A 分支），
    // prompt 侧三桶有限故 usagePromptTokens 保留（与 spike-s13 同判据）。
    const byOutput = stubAdapter({
      measure: () => usageMeasurement({
        inputTokens: 100, cacheReadTokens: 50, cacheWriteTokens: 25, outputTokens: Number.NaN,
      }),
    });
    const s1 = byOutput.sampleAnchor(stubSession());
    expect(s1).not.toBeNull();
    expect(s1?.kind).toBe('usage');
    expect(Number(s1?.total)).toBe(260);
    expect(s1?.rhoAnchor).toBeUndefined();
    expect(s1?.usagePromptTokens).toBe(175);

    // prompt 侧桶非有限：rho 与 prompt 均不可信（同丢），样本其余字段保留。
    const byInput = stubAdapter({
      measure: () => usageMeasurement({
        inputTokens: Number.POSITIVE_INFINITY, cacheReadTokens: 50, outputTokens: 25,
      }),
    });
    const s2 = byInput.sampleAnchor(stubSession());
    expect(s2?.kind).toBe('usage');
    expect(Number(s2?.total)).toBe(260);
    expect(s2?.rhoAnchor).toBeUndefined();
    expect(s2?.usagePromptTokens).toBeUndefined();

    // 分母不可用（锚价 0 且无 tools / surface 非有限）：仅 rho 丢弃。
    const zeroDenom = stubAdapter({
      measure: () => usageMeasurement(
        { inputTokens: 10, outputTokens: 5 },
        { surfaceTokens: 30, surfaceDeltaTokens: 30 },
      ),
    });
    const s3 = zeroDenom.sampleAnchor(stubSession());
    expect(s3?.rhoAnchor).toBeUndefined();
    expect(s3?.usagePromptTokens).toBe(10);
    const nanSurface = stubAdapter({
      measure: () => usageMeasurement(
        { inputTokens: 10, outputTokens: 5 },
        { surfaceTokens: Number.NaN },
      ),
    });
    expect(nanSurface.sampleAnchor(stubSession())?.rhoAnchor).toBeUndefined();

    // usage kind 但 usage 对象缺失：rho/prompt 同丢，样本保留。
    const noUsage = stubAdapter({
      measure: () => ({
        logRevision: 3,
        baseline: { kind: 'usage', tokens: 10 },
        surfaceDeltaTokens: 1, surfaceTokens: 11, totalTokens: 12, nodes: [],
      }),
    });
    const s5 = noUsage.sampleAnchor(stubSession());
    expect(s5?.kind).toBe('usage');
    expect(s5?.rhoAnchor).toBeUndefined();
    expect(s5?.usagePromptTokens).toBeUndefined();
  });

  it('sampleAnchor: missing/throwing measure returns null without throwing', async () => {
    const session = stubSession();
    // 缺配：tokenMeter 未装配 / measure 非函数
    expect(stubAdapter(undefined).sampleAnchor(session)).toBeNull();
    expect(stubAdapter({}).sampleAnchor(session)).toBeNull();
    expect(stubAdapter({ measure: 'not-a-function' }).sampleAnchor(session)).toBeNull();
    // 抛错：整样本 null，不抛异常穿透
    const throwing = stubAdapter({
      measure: () => { throw new Error('measure boom'); },
    });
    expect(() => throwing.sampleAnchor(session)).not.toThrow();
    expect(throwing.sampleAnchor(session)).toBeNull();
    // totalTokens 非有限 → null
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, undefined]) {
      const badTotal = stubAdapter({
        measure: () => usageMeasurement({ inputTokens: 1, outputTokens: 1 }, { totalTokens: bad }),
      });
      expect(badTotal.sampleAnchor(session)).toBeNull();
    }
  });

  it('sampleAnchor: logRevision 五形态脏值整样本回 null（解析边界收紧）', async () => {
    // undefined/NaN/Infinity/null/字符串：现行裸 cast 会放行，现收紧为整样本 null。
    const session = stubSession();
    for (const bad of [undefined, Number.NaN, Number.POSITIVE_INFINITY, null, '42']) {
      const adapter = stubAdapter({
        measure: () => usageMeasurement(
          { inputTokens: 100, cacheReadTokens: 50, cacheWriteTokens: 25, outputTokens: 25 },
          { logRevision: bad },
        ),
      });
      expect(adapter.sampleAnchor(session)).toBeNull();
    }
  });

  it('sampleAnchor: kind≠usage 时 usage 对象在场亦不建 prompt/rho（门①）', async () => {
    const adapter = stubAdapter({
      measure: () => ({
        logRevision: 5,
        baseline: { kind: 'estimated', tokens: 90, usage: { inputTokens: 10, outputTokens: 5 } },
        surfaceDeltaTokens: 5, surfaceTokens: 95, totalTokens: 95, nodes: [],
      }),
    });
    const sample = adapter.sampleAnchor(stubSession());
    expect(sample?.kind).toBe('estimated');
    expect(sample?.usagePromptTokens).toBeUndefined();
    expect(sample?.rhoAnchor).toBeUndefined();
  });

  it('sampleAnchor: estimated/none kinds carry no rho or prompt tokens', async () => {
    const estimated = stubAdapter({
      measure: () => ({
        logRevision: 11,
        baseline: { kind: 'estimated', tokens: 90 },
        surfaceDeltaTokens: 5, surfaceTokens: 95, totalTokens: 95, nodes: [],
      }),
    });
    const s1 = estimated.sampleAnchor(stubSession());
    expect(s1?.kind).toBe('estimated');
    expect(Number(s1?.total)).toBe(95);
    expect(s1?.logRevision).toBe(11);
    expect(s1?.rhoAnchor).toBeUndefined();
    expect(s1?.usagePromptTokens).toBeUndefined();

    const none = stubAdapter({
      measure: () => ({
        logRevision: 0,
        baseline: { kind: 'none', tokens: 0 },
        surfaceDeltaTokens: 0, surfaceTokens: 0, totalTokens: 0, nodes: [],
      }),
    });
    const s2 = none.sampleAnchor(stubSession());
    expect(s2?.kind).toBe('none');
    expect(Number(s2?.total)).toBe(0);
    expect(s2?.rhoAnchor).toBeUndefined();
    expect(s2?.usagePromptTokens).toBeUndefined();
  });

  it('pressureRatio stub: 符号门保留（负压/非正窗回 undefined，有效样本给比值）', async () => {
    const ratio = (pressureTokens: unknown, contextWindow: unknown) =>
      stubAdapter({ contextPressure: () => ({ pressureTokens, contextWindow }) })
        .pressureRatio(stubSession());
    expect(ratio(-1, 100)).toBeUndefined();
    expect(ratio(50, 0)).toBeUndefined();
    expect(ratio(50, -100)).toBeUndefined();
    expect(ratio(Number.NaN, 100)).toBeUndefined();
    expect(ratio(50, 100)).toBe(0.5);
  });

  it('toolsTokens helper keeps stepTokens values identical after split', async () => {
    // 期望取自拆分前 #computeStepTokens 行为：表面节点 tokens 和 +
    // estimateToolsTokens(header)（header 无 tools/读取抛错 → 0）。
    const handleWith = (nodes: { seq: number; kind: 'user' | 'assistant'; tokens: number }[]) => ({
      stateOf: () => ({ ...emptyProjectionState(), surfaceChunks: [nodes], historyChunks: [nodes] }),
    }) as never;
    const nodes = [
      { seq: 1, kind: 'user' as const, tokens: 100 },
      { seq: 2, kind: 'assistant' as const, tokens: 250 },
    ];
    const tools = [{ name: 'probe_tool', description: 'split equivalence probe' }];
    const adapter = stubAdapter({}, handleWith(nodes));

    const withTools = asSnap(adapter.getSnapshot(stubSession({ tools })));
    expect(Number(withTools.meter.stepTokens)).toBe(350 + hostToolsPrice(tools));
    const noTools = asSnap(adapter.getSnapshot(stubSession({})));
    expect(Number(noTools.meter.stepTokens)).toBe(350);
    const emptyTools = asSnap(adapter.getSnapshot(stubSession({ tools: [] })));
    expect(Number(emptyTools.meter.stepTokens)).toBe(350);
    const throwingHeader = asSnap(adapter.getSnapshot({
      requestHeader: () => { throw new Error('header boom'); },
    } as any));
    expect(Number(throwingHeader.meter.stepTokens)).toBe(350);
  });

  it('getSnapshot calibrate with reuse token does not call measure again', async () => {
    // stub 计数锁定：判定轮 sampleAnchor 调一次 measure 后，calibrate
    // 意图带复用总量再调 getSnapshot 不得增计；不带复用则照常调一次。
    const measure = vi.fn(() => usageMeasurement({
      inputTokens: 100, cacheReadTokens: 50, cacheWriteTokens: 25, outputTokens: 25,
    }));
    const handle = { stateOf: () => emptyProjectionState() } as never;
    const adapter = stubAdapter({ measure }, handle);
    const session = stubSession();

    const sample = adapter.sampleAnchor(session);
    expect(sample).not.toBeNull();
    expect(measure).toHaveBeenCalledTimes(1);

    const reused = asSnap(adapter.getSnapshot(session, undefined, 'calibrate', sample!.total));
    expect(measure).toHaveBeenCalledTimes(1);
    expect(Number(reused.meter.calibrateTokens)).toBe(Number(sample!.total));

    const fresh = asSnap(adapter.getSnapshot(session, undefined, 'calibrate'));
    expect(measure).toHaveBeenCalledTimes(2);
    expect(Number(fresh.meter.calibrateTokens)).toBe(260);

    // step 意图不消费复用值、不调 measure、不携带 calibrateTokens。
    const stepped = asSnap(adapter.getSnapshot(session, undefined, 'step', sample!.total));
    expect(measure).toHaveBeenCalledTimes(2);
    expect(stepped.meter.calibrateTokens).toBeUndefined();
  });

  it('real-stack invariant: installed tokenMeter sample identity and legal kind', async () => {
    const { host, adapter, meter, dispose } = await makeAdapterOnMeterStack();
    try {
      const { session } = await createProbeSession('t3-real-anchor');
      appendSystem(session);
      appendRequestHeader(session);
      append1(session, ['turn/start', { turn: 0 }]);
      appendExchange(session, host, { turn: 0, step: 1, userText: 'real stack anchor user', assistantText: 'real stack anchor reply' });
      appendExchange(session, host, { turn: 0, step: 2, userText: 'second real user text', assistantText: 'second real reply' });
      append1(session, ['turn/end', { turn: 0 }]);

      const sample = adapter.sampleAnchor(session);
      expect(sample).not.toBeNull();
      // 安装版 measure 真值面（测试侧二次调用仅作 oracle 对照）
      const measurement = meter.measure(session) as any;
      expect(['usage', 'estimated', 'none']).toContain(sample!.kind);
      expect(sample!.kind).toBe(measurement.baseline.kind);
      expect(Number(sample!.total)).toBe(measurement.totalTokens);
      expect(sample!.logRevision).toBe(measurement.logRevision);
      // 恒等式：totalTokens = max(0, baseline.tokens + surfaceDeltaTokens)
      expect(measurement.totalTokens).toBe(
        Math.max(0, measurement.baseline.tokens + measurement.surfaceDeltaTokens),
      );
      if (sample!.kind === 'usage') {
        const usage = measurement.baseline.usage;
        const prompt = usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
        expect(sample!.usagePromptTokens).toBe(prompt);
        const toolsNow = (() => {
          try {
            const header = session.requestHeader?.();
            return header?.tools ? hostToolsPrice(header.tools) : 0;
          } catch {
            return 0;
          }
        })();
        const denom = (measurement.surfaceTokens - measurement.surfaceDeltaTokens) + toolsNow;
        const usageTotal = prompt + usage.outputTokens;
        if (denom > 0) {
          expect(sample!.rhoAnchor).toBeCloseTo(usageTotal / denom, 12);
        } else {
          expect(sample!.rhoAnchor).toBeUndefined();
        }
      } else {
        expect(sample!.rhoAnchor).toBeUndefined();
        expect(sample!.usagePromptTokens).toBeUndefined();
      }
      probeLog('[T3] real-stack anchor sample: kind=', sample!.kind,
        'total=', sample!.total, 'logRevision=', sample!.logRevision);
    } finally {
      await dispose();
    }
  });
});

// ── Task 4（锚定接线）：index 门控采样/标题出口/calibrate 复用 + status 只读现算 +
// 来源标识 + GateFailure 游标。计数面双轨：真实 tokenMeter.measure 计数（经
// meter 实例方法包装，adapter 每次调用现取 (ctx as any).tokenMeter，包装
// 可见）与 adapter.sampleAnchor 计数代理（spyOn 实例方法，index 闭包现取
// 同一 adapter 对象）。门控被去掉时计数断言必红（可证伪）。
describe('anchor wiring: index gating, title exit, calibrate reuse, status read-only', () => {
  const identityNext = async (p: unknown) => p;

  async function wiringStack(config: PluginConfig) {
    const host: HostBundle = await loadHost();
    const { ctx, meter, dispose } = await createMeterStack(host);
    let measureCalls = 0;
    const origMeasure = meter.measure.bind(meter);
    meter.measure = (...args: unknown[]) => {
      measureCalls += 1;
      return (origMeasure as (...a: unknown[]) => unknown)(...args);
    };
    const installation = await installStrata(ctx, config);
    const nudges: string[] = [];
    (installation.adapter as any).injectNudge = (_session: unknown, msg: unknown) => {
      nudges.push(JSON.stringify(msg));
    };
    return {
      host,
      ctx,
      meter,
      installation,
      nudges,
      measureCalls: () => measureCalls,
      dispose: async () => {
        await installation.dispose();
        await dispose();
      },
    };
  }

  async function seedSession(host: HostBundle, label: string) {
    const { session } = await createProbeSession(label);
    appendSystem(session);
    appendRequestHeader(session);
    append1(session, ['turn/start', { turn: 0 }]);
    appendExchange(session, host, { turn: 0, step: 1, userText: 'wiring user one', assistantText: 'wiring reply one' });
    return session;
  }

  it('heuristic mode: zero measure calls during pre-step ticks', async () => {
    const w = await wiringStack({
      ...DEFAULT_PLUGIN_CONFIG, growthTokens: 10_000_000, growthMeasurement: 'heuristic', emergencyPct: 0.99, promptLocale: 'en',
    });
    try {
      const session = await seedSession(w.host, 't4-heuristic-zero');
      const sampleSpy = vi.spyOn(w.installation.adapter, 'sampleAnchor');
      await w.installation.handlePreStep({ agent: { session }, step: 1 } as never, identityNext);
      appendExchange(session, w.host, { turn: 0, step: 2, userText: 'heuristic user two', assistantText: 'heuristic reply two' });
      await w.installation.handlePreStep({ agent: { session }, step: 2 } as never, identityNext);
      // 门控读解析模式：显式 heuristic 永不采样、永不 measure（缺省已翻 anchor）
      expect(sampleSpy).toHaveBeenCalledTimes(0);
      expect(w.measureCalls()).toBe(0);
      expect(w.nudges).toHaveLength(0);
    } finally {
      await w.dispose();
    }
  });

  it('anchor mode: decide receives one sample per tick, title growth equals trigger value', async () => {
    const w = await wiringStack({
      ...DEFAULT_PLUGIN_CONFIG,
      growthTokens: 500,
      growthMeasurement: 'anchor',
      emergencyPct: 0.99,
      promptLocale: 'en',
      minCandidateTokens: 1, minNudgeTokens: 1,
    });
    try {
      const session = await seedSession(w.host, 't4-anchor-title');
      const sessionId = String(session.id);
      // usage 双样本：A 分支差分 750 与步进差（交换文本量级几十）悬殊——
      // 标题若仍读 decide 前步进预算式必显几十量级，读触发值出口必显 750。
      const samples: AnchorSample[] = [
        { total: mintCalibrateTokens(100000), kind: 'usage', logRevision: 10 },
        { total: mintCalibrateTokens(100750), kind: 'usage', logRevision: 11 },
      ];
      let idx = 0;
      const sampleSpy = vi.spyOn(w.installation.adapter, 'sampleAnchor')
        .mockImplementation(() => samples[idx++] as AnchorSample);

      await w.installation.handlePreStep({ agent: { session }, step: 1 } as never, identityNext);
      expect(sampleSpy).toHaveBeenCalledTimes(1);
      expect(w.nudges).toHaveLength(0); // 建链轮不发

      appendExchange(session, w.host, { turn: 0, step: 2, userText: 'anchor title user two', assistantText: 'anchor title reply two' });
      await w.installation.handlePreStep({ agent: { session }, step: 2 } as never, identityNext);
      expect(sampleSpy).toHaveBeenCalledTimes(2);
      expect(w.nudges).toHaveLength(1);
      expect(w.nudges[0]).toContain('about 750 tokens');
      const rt = w.installation.store.get(sessionId);
      expect(rt?.anchorGrowthTokens).toBe(0); // emit 同位清零
      expect(Number(rt?.anchorPrevTotalTokens)).toBe(100750); // prev 保留当前样本续算
      probeLog('[T4] anchor title trigger value 750 via DecideResult.growthTokens');
    } finally {
      await w.dispose();
    }
  });

  it('anchor mode: render calibrate snapshot reuses tick sample (measure count stays 1)', async () => {
    const w = await wiringStack({
      ...DEFAULT_PLUGIN_CONFIG,
      growthTokens: 1,
      growthMeasurement: 'anchor',
      emergencyPct: 0.99,
      promptLocale: 'en',
      minCandidateTokens: 1, minNudgeTokens: 1,
    });
    try {
      const session = await seedSession(w.host, 't4-anchor-reuse');
      // 真栈计数代理：sampleAnchor 走真实实现（内部调 meter.measure 一次），
      // 本 spy 只计数不改返回——「decide 收到非 undefined 样本」路径可达性
      // 由此与 measure 恰一次/轮同证（控制器 ruling 3 接线层真栈面）。
      const sampleSpy = vi.spyOn(w.installation.adapter, 'sampleAnchor');

      await w.installation.handlePreStep({ agent: { session }, step: 1 } as never, identityNext);
      expect(sampleSpy).toHaveBeenCalledTimes(1);
      expect(w.measureCalls()).toBe(1); // 建链轮：仅采样一次 measure

      appendExchange(session, w.host, { turn: 0, step: 2, userText: 'reuse user two', assistantText: 'reuse reply two' });
      await w.installation.handlePreStep({ agent: { session }, step: 2 } as never, identityNext);
      expect(sampleSpy).toHaveBeenCalledTimes(2);
      expect(w.nudges).toHaveLength(1); // 命中档位 → 走 calibrate 快照渲染
      // 复用入参生效：本轮 measure 增量恰 1（采样）；无复用则 calibrate 再调一次 → 增量 2
      expect(w.measureCalls()).toBe(2);

      appendExchange(session, w.host, { turn: 0, step: 3, userText: 'reuse user three', assistantText: 'reuse reply three' });
      await w.installation.handlePreStep({ agent: { session }, step: 3 } as never, identityNext);
      expect(sampleSpy).toHaveBeenCalledTimes(3);
      expect(w.measureCalls()).toBe(3); // 每轮恰一次，无逐轮叠加
      probeLog('[T4] real-stack anchor wiring: measure exactly once per tick over 3 ticks');
    } finally {
      await w.dispose();
    }
  });

  it('anchor mode null sample: emit tick skips calibrate snapshot, no second measure call', async () => {
    const w = await wiringStack({
      ...DEFAULT_PLUGIN_CONFIG,
      growthTokens: 1,
      growthMeasurement: 'anchor',
      emergencyPct: 0.99,
      promptLocale: 'en',
      minCandidateTokens: 1, minNudgeTokens: 1,
    });
    try {
      const session = await seedSession(w.host, 't4-anchor-null-sample');
      // 采样失败恒 null（内部不再调 meter）：本 tick 若再走 calibrate 快照
      // 构建必触发第二次 meter.measure —— 修复后应为 0 且仍正常 emit（步进兜底）。
      const sampleSpy = vi.spyOn(w.installation.adapter, 'sampleAnchor')
        .mockImplementation(() => null);

      await w.installation.handlePreStep({ agent: { session }, step: 1 } as never, identityNext);
      expect(sampleSpy).toHaveBeenCalledTimes(1);
      expect(w.nudges).toHaveLength(0); // 校准轮不发
      expect(w.measureCalls()).toBe(0);

      appendExchange(session, w.host, { turn: 0, step: 2, userText: 'null sample user two', assistantText: 'null sample reply two' });
      await w.installation.handlePreStep({ agent: { session }, step: 2 } as never, identityNext);
      expect(sampleSpy).toHaveBeenCalledTimes(2);
      expect(w.nudges).toHaveLength(1); // 步进兜底增长触发 emit，渲染走 step 快照
      expect(w.measureCalls()).toBe(0); // 无二次 measure（不变式字面成立）
      probeLog('[T4] anchor null sample: emit via step fallback, measure calls stay 0');
    } finally {
      await w.dispose();
    }
  });

  it('status in-step read-only compute reflects in-step compress drop, runtime untouched', async () => {
    const anchorCfg: PluginConfig = {
      ...DEFAULT_PLUGIN_CONFIG, growthMeasurement: 'anchor', promptLocale: 'en', growthTokens: 50000,
    };
    const runtime = {
      ...createSessionRuntime(anchorCfg, mintStepTokens(15000), 20),
      anchorGrowthTokens: 5000,
      anchorPrevStepTokens: mintStepTokens(20000),
      anchorPrevTotalTokens: mintCalibrateTokens(60000),
      anchorPrevKind: 'usage' as const,
      anchorPrevLogRevision: 10,
      anchorLastRho: 1.5,
    };
    const store = new SessionRuntimeStore();
    store.set('status-anchor-1', runtime);
    const setSpy = vi.spyOn(store, 'set');
    // 步内 compress 已落盘：新鲜快照步进量回落（20000→16000）、锚总量回落（60000→52000）。
    // 只读现算 = 5000 + A 差分 (52000-60000) = -3000；步进差现算式将得 16000-15000=1000。
    const snapshot: Snapshot = {
      generation: 0,
      surfaceBlocks: [],
      historyBlocks: [],
      bridge: new Map(),
      meter: {
        stepTokens: mintStepTokens(16000),
        calibrateTokens: mintCalibrateTokens(52000),
        contextWindow: 200_000,
      },
      lock: {},
      openTurn: null,
      counts: { modelStepsCompleted: 21, compressCompleted: 1, nativeCompressCompleted: 0, toolCalls: {} },
      compressTransactions: [],
    };
    const sample: AnchorSample = { total: mintCalibrateTokens(52000), kind: 'usage', logRevision: 11 };
    const sampleAnchor = vi.fn(() => sample);
    const fakeAdapter = { getSnapshot: () => snapshot, sampleAnchor } as never;
    const tool = createContextStatusTool({ adapter: fakeAdapter, store, config: anchorCfg });
    const before = { ...runtime };

    const value: any = await tool.execute({}, { agent: { session: { id: 'status-anchor-1' } } } as never);
    expect(value.visible).toBe(true);
    expect(value.text).toContain('growth: -3000');
    expect(value.text).toContain('growth remaining until next nudge: 53000');
    expect(value.text).toContain('anchor cumulative');
    expect(sampleAnchor).toHaveBeenCalledTimes(1);
    // 全程不回写：无 store.set、持有对象同一引用且字段逐字未动（现算不落账）
    expect(setSpy).not.toHaveBeenCalled();
    expect(store.get('status-anchor-1')).toBe(runtime);
    expect({ ...runtime }).toEqual(before);
    expect(runtime.anchorGrowthTokens).toBe(5000);
    expect(Number(runtime.anchorPrevTotalTokens)).toBe(60000);
  });

  it('status growth line shows anchor source label in anchor mode; heuristic byte-identical', async () => {
    const snapshot: Snapshot = {
      generation: 0,
      surfaceBlocks: [],
      historyBlocks: [],
      bridge: new Map(),
      meter: {
        stepTokens: mintStepTokens(16000),
        calibrateTokens: mintCalibrateTokens(21000),
        contextWindow: 200_000,
      },
      lock: {},
      openTurn: null,
      counts: { modelStepsCompleted: 21, compressCompleted: 0, nativeCompressCompleted: 0, toolCalls: {} },
      compressTransactions: [],
    };
    // heuristic：现行步进差现算（16000-15000=1000，距阈值 50000 还差 49000），
    // 增长行逐字不变、无来源标识、零采样。
    const heurCfg: PluginConfig = { ...DEFAULT_PLUGIN_CONFIG, growthMeasurement: 'heuristic', promptLocale: 'en', growthTokens: 50000 };
    const heurStore = new SessionRuntimeStore();
    heurStore.set('status-heur-1', createSessionRuntime(heurCfg, mintStepTokens(15000), 20));
    const heurSample = vi.fn(() => null);
    const heurTool = createContextStatusTool({
      adapter: { getSnapshot: () => snapshot, sampleAnchor: heurSample } as never,
      store: heurStore,
      config: heurCfg,
    });
    const heurValue: any = await heurTool.execute({}, { agent: { session: { id: 'status-heur-1' } } } as never);
    const heurLine = (heurValue.text as string).split('\n').find((l: string) => l.includes('growth:')) ?? '';
    expect(heurLine).toBe('growth: 1000 · next-nudge threshold: 50000 · growth remaining until next nudge: 49000');
    expect(heurValue.text).not.toContain('anchor cumulative');
    expect(heurValue.text).not.toContain('锚定累计');
    expect(heurSample).not.toHaveBeenCalled();

    // anchor（链未建立）：回退现行步进差现算式，同样无来源标识（override 不存在时
    // render 与现行逐字一致）；采样恰一次但不落账。
    const anchorCfg: PluginConfig = {
      ...DEFAULT_PLUGIN_CONFIG, growthMeasurement: 'anchor', promptLocale: 'en', growthTokens: 50000,
    };
    const anchorStore = new SessionRuntimeStore();
    anchorStore.set('status-anchor-nochain', createSessionRuntime(anchorCfg, mintStepTokens(15000), 20));
    const anchorSample = vi.fn(
      (): AnchorSample => ({ total: mintCalibrateTokens(21000), kind: 'estimated', logRevision: 3 }),
    );
    const anchorTool = createContextStatusTool({
      adapter: { getSnapshot: () => snapshot, sampleAnchor: anchorSample } as never,
      store: anchorStore,
      config: anchorCfg,
    });
    const anchorValue: any = await anchorTool.execute({}, { agent: { session: { id: 'status-anchor-nochain' } } } as never);
    const anchorLine = (anchorValue.text as string).split('\n').find((l: string) => l.includes('growth:')) ?? '';
    expect(anchorLine).toBe(heurLine);
    expect(anchorSample).toHaveBeenCalledTimes(1);
  });

  it('GateFailure tick: cursor untouched, next tick spans gap correctly', async () => {
    const w = await wiringStack({
      ...DEFAULT_PLUGIN_CONFIG,
      growthTokens: 10_000_000,
      growthMeasurement: 'anchor',
      emergencyPct: 0.99,
      promptLocale: 'en',
    });
    try {
      const session = await seedSession(w.host, 't4-gatefailure');
      const sessionId = String(session.id);
      const samples: AnchorSample[] = [
        { total: mintCalibrateTokens(100000), kind: 'usage', logRevision: 10 },
        { total: mintCalibrateTokens(100600), kind: 'usage', logRevision: 11 },
      ];
      let idx = 0;
      const sampleSpy = vi.spyOn(w.installation.adapter, 'sampleAnchor')
        .mockImplementation(() => samples[idx++] as AnchorSample);

      await w.installation.handlePreStep({ agent: { session }, step: 1 } as never, identityNext);
      expect(sampleSpy).toHaveBeenCalledTimes(1);
      const afterTick1 = w.installation.store.get(sessionId);
      expect(afterTick1?.incrementsCursor).toEqual(
        { modelStepsCompleted: 1, compressCompleted: 0, nativeCompressCompleted: 0 },
      );
      expect(afterTick1?.anchorGrowthTokens).toBe(0);

      // 第二轮：步快照 GateFailure（settings intent='step' 首调即失败）→ 不采样、不调
      // decide、不推进游标（同一 runtime 引用原样持有）。
      appendExchange(session, w.host, { turn: 0, step: 2, userText: 'gap user two', assistantText: 'gap reply two' });
      const origGet = w.installation.adapter.getSnapshot.bind(w.installation.adapter);
      let failStep = true;
      vi.spyOn(w.installation.adapter, 'getSnapshot').mockImplementation(
        ((...args: unknown[]) => {
          const intent = args[2];
          if (failStep && intent === 'step') {
            return { ok: false, code: 'PROBE_GATE', detail: 'probe gate failure', retryable: true };
          }
          return (origGet as (...a: unknown[]) => unknown)(...args);
        }) as never,
      );
      await w.installation.handlePreStep({ agent: { session }, step: 2 } as never, identityNext);
      expect(sampleSpy).toHaveBeenCalledTimes(1); // 失败轮零采样（门控在快照成功之后）
      expect(w.installation.store.get(sessionId)).toBe(afterTick1);
      expect(w.installation.store.get(sessionId)?.incrementsCursor).toEqual(afterTick1?.incrementsCursor);

      // 第三轮：再追加一轮交换，恢复后增量与锚差分自然跨越失败轮缺口（绝对差语义）。
      appendExchange(session, w.host, { turn: 0, step: 3, userText: 'gap user three', assistantText: 'gap reply three' });
      failStep = false;
      await w.installation.handlePreStep({ agent: { session }, step: 3 } as never, identityNext);
      expect(sampleSpy).toHaveBeenCalledTimes(2);
      const afterTick3 = w.installation.store.get(sessionId);
      expect(afterTick3?.incrementsCursor).toEqual(
        { modelStepsCompleted: 3, compressCompleted: 0, nativeCompressCompleted: 0 },
      );
      // A 差分跨缺口：100600-100000=600（失败轮样本未被消费、无双计无丢失）
      expect(afterTick3?.anchorGrowthTokens).toBe(600);
      expect(Number(afterTick3?.anchorPrevTotalTokens)).toBe(100600);
      probeLog('[T4] GateFailure tick: cursor untouched, next tick spans gap (anchor delta 600)');
    } finally {
      await w.dispose();
    }
  });
});
