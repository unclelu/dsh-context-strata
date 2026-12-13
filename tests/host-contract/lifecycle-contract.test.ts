/**
 * Task 8 真栈契约 — `context_retire` / `context_rewrite` 生命周期事务四连
 * （spec §9.2/§10.1/§12 R1；计划 Task 8 Step 1 清单）。FakeLlm 真栈，零真实模型调用。
 *
 * 建史法复用 compress-smoke.test.ts（stage 表 + 生成期实时快照挑块）与
 * ptc-compress.test.ts（PTC executor 子调用面）。逐条：
 * - retire 真栈四连：真 compress 落盘的检查点块经 retire 后表面该位置成指针
 *   检查点（post tokens < pre tokens，差值与回执 netTokens 同量级断言、不写
 *   等式）；按指针 refs 与原摘要两层 hN 经 `context_retrieve` 工具逐字取回；
 *   restore 后文本与原摘要一致（剥索引行比较）且可再 retire（G-P2-3 闭环）。
 *   **本例即 spec §12 R1 短指针探针**：指针文本设计 ≥50 字符，宿主落盘面若另有
 *   最小长度/形态校验，此例首跑即暴露，按 §12 R1 改指针加固定说明句并在此登记
 *   更正（缺省形态见 txbuilder buildRetirePointerText）。
 * - rewrite 最新检查点成功（最新块无 compress 面可达，生命周期面放行）。
 * - 经 adapter 真快照读 `compressTransactions[].kind` 四类逐值相等——四类事务
 *   全部以真实工具调用落盘填充台账（FakeLlm 脚本驱动工具面），无手工 fixture。
 * - lifecycle 工具经 PTC `run_code` 子调用落盘一例（dispatch isError=false +
 *   投影计数增加断言）。
 * - 原生事务压掉指针后状态不坏：FakeLlm agent 栈不挂原生压缩引擎（仅
 *   TokenMeter 常驻），无法在栈内触发原生压缩；故以 detached 会话 + harness
 *   `buildFourConnected` 的 native 变体（拼写镜像 dsh-compaction-basic 四连）
 *   直接落一笔原生事务，断言投影退休集修剪（指针离面）且 `context_status`
 *   不报错——被测不变量是投影对原生 shadow 的修剪口径，非引擎触发路径，
 *   特此明示不伪造栈内触发。
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_PLUGIN_CONFIG, type PluginConfig } from '../../src/config.js';
import { stripRetrievalIndexSuffix } from '../../src/core/txbuilder.js';
import { summaryFloorChars } from '../../src/core/types.js';
import {
  HostAdapter,
  mintStrataCompactionId,
  type SnapshotResult,
} from '../../src/host/adapter.js';
import { installStrata, type StrataInstallation } from '../../src/index.js';
import { SessionRuntimeStore } from '../../src/runtime.js';
import { createContextRetireTool } from '../../src/tools/retire.js';
import { createContextStatusTool } from '../../src/tools/status.js';
import {
  appendExchange,
  appendOurTransaction,
  appendRequestHeader,
  appendSystem,
  buildFourConnected,
  createAgentStack,
  createMeterStack,
  createProbeSession,
  loadHost,
  probeLog,
  toolCallStream,
  type HostBundle,
} from './harness.js';

type SnapshotOk = Exclude<SnapshotResult, { ok: false }>;

const textOf = (event: any): string =>
  ((event?.data?.message?.content ?? []) as Array<{ type?: string; text?: string }>)
    .filter((b) => b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text as string)
    .join('');

const FILLER = 'The parties reviewed the retention window, the escalation path and the audit trail in detail. ';
const SUMMARY_RETIRE = `RETIRE-SUMMARY-MARKER Alpha logging paths and Beta TTL decisions were recorded here. ${FILLER.repeat(8)}`;
const SUMMARY_RW = `REWRITE-SUMMARY-MARKER Gamma export naming and timezone decisions were recorded here. ${FILLER.repeat(11)}`;
const SUMMARY_KIND = `KIND-SUMMARY-MARKER Delta report format decisions were recorded here. ${FILLER.repeat(8)}`;

function snapNow(installation: StrataInstallation, session: any, agent: any): SnapshotOk {
  const r = installation.adapter.getSnapshot(session, agent, 'step');
  if ((r as { ok?: boolean }).ok === false) {
    throw new Error(`lc-contract: snapshot failed ${JSON.stringify(r)}`);
  }
  return r as SnapshotOk;
}

/** 四块连续 user/assistant 窗（尾部至少留两块，避开 preserveRecentBlocks 守护面） */
function pickWindow(blocks: SnapshotOk['surfaceBlocks']): number {
  for (let s = 0; s + 3 <= blocks.length - 3; s += 1) {
    const w = blocks.slice(s, s + 4);
    if (w.every((b) => b.kind === 'user' || b.kind === 'assistant')) return s;
  }
  throw new Error(`lc-contract: no 4-block window among ${blocks.map((b) => `${b.id}:${b.kind}`).join(' ')}`);
}

const checkpointsOf = (snap: SnapshotOk) => snap.surfaceBlocks.filter((b) => b.kind === 'checkpoint');

function checkpointTextOf(events: readonly any[], compactionId: string): string {
  const ev = events.find(
    (e) => e.type === 'user/message' && String(e.data?.source?.compactionId ?? '') === compactionId,
  );
  if (ev === undefined) throw new Error(`lc-contract: no checkpoint event for ${compactionId}`);
  // 检查点 user/message 的 data 直挂 content（createUserMessage 形态，无 message 层）；
  // 双形态兼容读取（工具结果事件走 data.message.content，见 textOf）。
  const content = (ev.data?.message?.content ?? ev.data?.content ?? []) as Array<{ type?: string; text?: string }>;
  return content
    .filter((b) => b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text as string)
    .join('');
}

function strataStarts(events: readonly any[]): any[] {
  return events.filter(
    (e) => e.type === 'compaction/start' && String(e.data?.compactionId ?? '').startsWith('strata:'),
  );
}

function receiptOf(events: readonly any[], callId: string): string {
  const ev = events.find((e) => e.type === 'tool/result' && e.data?.message?.toolCallId === callId);
  if (ev === undefined) throw new Error(`lc-contract: no tool result for ${callId}`);
  return textOf(ev);
}

const ASK_TEXTS = [
  'Question alpha: please configure the Alpha service logging at info level with compact JSON output. Keep the exact file paths unchanged in your answer.',
  'Question beta: what cache TTL policy should the Beta service use, and in what format does the Gamma feature export its daily report? State the numbers precisely.',
  'Question gamma: summarise the decisions so far about Alpha paths, Beta TTL numbers and Gamma naming for later reference.',
  'Question delta: which timezone applies to the Gamma daily boundary, and what happens on daylight-saving transitions? Give a detailed answer.',
  'Question epsilon: recap the Alpha logging decisions and the Beta TTL numbers once more, verbatim, for the record.',
  'Question zeta: list the open items only, briefly, without adding new facts.',
  'Question eta: confirm whether any decision above remains unimplemented, with reasons.',
  'Question theta: give a short closing summary of everything decided so far.',
  'Question iota: one final check — repeat the retention window once more.',
];

async function driveAsks(agent: any, host: HostBundle, count: number): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    agent.followup(host.createUserMessage({
      source: { kind: 'user' }, content: [{ type: 'text', text: ASK_TEXTS[i] }],
    }));
    await agent.whenIdle();
  }
}

describe('P2 lifecycle contract (FakeLlm real stack, zero real model calls)', () => {
  it('retire 真栈四连：指针落盘 + 两层 hN 取回 + restore 一致 + 可再 retire（R1 短指针探针）', async () => {
    const host: HostBundle = await loadHost();
    const config: PluginConfig = {
      ...DEFAULT_PLUGIN_CONFIG, growthTokens: 10_000_000, preserveRecentBlocks: 1, promptLocale: 'en',
    };
    let installation: StrataInstallation | undefined;
    let agent: any;
    let stage = 0;
    const cap = {
      preTokens: 0,
      pointerTokens: 0,
      pointerRefs: [] as string[],
      summaryLayerRef: '',
    };

    const genForCall = () => {
      stage += 1;
      if (stage === 1 || stage === 3 || stage === 5) {
        return toolCallStream(`lc-status-${stage}`, 'context_status', {});
      }
      if (stage === 7) {
        const snap = snapNow(installation!, agent.session, agent);
        const s = pickWindow(snap.surfaceBlocks);
        const blocks = snap.surfaceBlocks;
        return toolCallStream('lc-compress', 'context_compress', {
          ranges: [{ fromBlock: blocks[s].id, toBlock: blocks[s + 3].id, summary: SUMMARY_RETIRE }],
        });
      }
      if (stage === 9) {
        const snap = snapNow(installation!, agent.session, agent);
        const cps = checkpointsOf(snap);
        const target = cps[cps.length - 1];
        cap.preTokens = target.tokens;
        // 原摘要层 hN：historyBlocks 中含该检查点事件 seq 的块（原检查点自身）
        const layer = snap.historyBlocks.find((h) => h.seqs.includes(target.seqs[0]));
        cap.summaryLayerRef = layer?.id ?? '';
        probeLog(`[LC-RETIRE] target ${target.id} tokens=${target.tokens} originRefs=${(target.originHistoryIds ?? []).join(',')} summaryLayer=${cap.summaryLayerRef}`);
        return toolCallStream('lc-retire', 'context_retire', { items: [{ block: target.id }] });
      }
      if (stage === 11) {
        const snap = snapNow(installation!, agent.session, agent);
        const ptr = snap.surfaceBlocks.filter((b) => b.retired === true).at(-1);
        if (ptr === undefined) throw new Error('lc-contract: no retired pointer block at stage 11');
        cap.pointerTokens = ptr.tokens;
        cap.pointerRefs = [...(ptr.originHistoryIds ?? [])];
        probeLog(`[LC-RETIRE] pointer ${ptr.id} tokens=${ptr.tokens} refs=${cap.pointerRefs.join(',')}`);
        return toolCallStream('lc-retrieve-ptr', 'context_retrieve', { ref: cap.pointerRefs[0] });
      }
      if (stage === 13) {
        return toolCallStream('lc-retrieve-sum', 'context_retrieve', { ref: cap.summaryLayerRef });
      }
      if (stage === 15) {
        const snap = snapNow(installation!, agent.session, agent);
        const ptr = snap.surfaceBlocks.filter((b) => b.retired === true).at(-1);
        if (ptr === undefined) throw new Error('lc-contract: no retired pointer block at stage 15');
        return toolCallStream('lc-restore', 'context_retire', {
          items: [{ action: 'restore', block: ptr.id }],
        });
      }
      if (stage === 17) {
        const snap = snapNow(installation!, agent.session, agent);
        const target = checkpointsOf(snap).filter((b) => b.retired !== true).at(-1);
        if (target === undefined) throw new Error('lc-contract: no active checkpoint at stage 17');
        return toolCallStream('lc-retire-again', 'context_retire', { items: [{ block: target.id }] });
      }
      return undefined;
    };

    const stack = await createAgentStack(host, { label: 'lc-retire', genForCall });
    agent = stack.agent;
    try {
      installation = await installStrata(stack.ctx, config);
      const session = agent.session;
      await driveAsks(agent, host, 9);

      const events = session.snapshotEvents() as any[];
      const starts = strataStarts(events);
      expect(starts).toHaveLength(4);
      const ids = starts.map((e) => String(e.data.compactionId));
      expect(ids[0]).toContain('strata:');
      expect(ids[0]).not.toContain(':retire:');
      expect(ids[1]).toContain(':retire:');
      expect(ids[2]).toContain(':restore:');
      expect(ids[3]).toContain(':retire:');
      probeLog(`[LC-RETIRE] tx ids: ${ids.join(', ')}`);

      // R1 短指针探针：指针行设计 ≥50 字符，宿主落盘面接受即本形态成立
      const pointerText = checkpointTextOf(events, ids[1]);
      expect(pointerText.startsWith('retired checkpoint')).toBe(true);
      expect(pointerText.length).toBeGreaterThanOrEqual(50);

      // post < pre，且差值与回执 netTokens 同量级（不写等式）
      const retireReceipt = receiptOf(events, 'lc-retire');
      expect(retireReceipt).toContain('context_retire ok');
      const netMatch = /net (\d+)/.exec(retireReceipt);
      expect(netMatch).not.toBeNull();
      const netTokens = Number(netMatch![1]);
      expect(cap.pointerTokens).toBeLessThan(cap.preTokens);
      const diff = cap.preTokens - cap.pointerTokens;
      expect(diff).toBeGreaterThan(netTokens * 0.3);
      expect(diff).toBeLessThan(netTokens * 3.2);
      probeLog(`[LC-RETIRE] pre=${cap.preTokens} pointer=${cap.pointerTokens} diff=${diff} receiptNet=${netTokens}`);

      // 两层 hN 经 context_retrieve 工具逐字取回
      const ptrRetrieved = receiptOf(events, 'lc-retrieve-ptr');
      expect(ptrRetrieved).toContain('Alpha');
      const sumRetrieved = receiptOf(events, 'lc-retrieve-sum');
      expect(sumRetrieved).toContain('RETIRE-SUMMARY-MARKER');

      // restore 后文本与原摘要一致（剥索引行比较），且其后可再 retire
      expect(receiptOf(events, 'lc-restore')).toContain('context_retire ok');
      const restoredText = stripRetrievalIndexSuffix(checkpointTextOf(events, ids[2])).trim();
      expect(restoredText).toBe(SUMMARY_RETIRE.trim());
      expect(receiptOf(events, 'lc-retire-again')).toContain('context_retire ok');

      const post = snapNow(installation, session, agent);
      expect(post.counts.compressCompleted).toBe(4);
      expect(post.compressTransactions.map((t) => t.kind)).toEqual(
        expect.arrayContaining(['compress', 'retire', 'restore']),
      );
      expect(checkpointsOf(post).at(-1)?.retired).toBe(true);

      const folded = host.foldSurface(events);
      expect(JSON.stringify(folded.nodes)).toBe(JSON.stringify([...session.surface.nodes]));
      probeLog('[LC-RETIRE] live surface == foldSurface replay; RETIRE OK');
    } finally {
      await installation?.dispose();
      await stack.dispose();
    }
  }, 60_000);

  it('rewrite 最新检查点成功：更短文本 applied 且新块 tokens 下降（compress 面本不可达）', async () => {
    const host: HostBundle = await loadHost();
    const config: PluginConfig = {
      ...DEFAULT_PLUGIN_CONFIG, growthTokens: 10_000_000, preserveRecentBlocks: 1, promptLocale: 'en',
    };
    let installation: StrataInstallation | undefined;
    let agent: any;
    let stage = 0;
    const cap = { preTokens: 0, targetText: '', floorChars: 0 };

    const genForCall = () => {
      stage += 1;
      if (stage === 1 || stage === 3 || stage === 5) {
        return toolCallStream(`lc-rw-status-${stage}`, 'context_status', {});
      }
      if (stage === 7) {
        const snap = snapNow(installation!, agent.session, agent);
        const s = pickWindow(snap.surfaceBlocks);
        const blocks = snap.surfaceBlocks;
        return toolCallStream('lc-rw-compress', 'context_compress', {
          ranges: [{ fromBlock: blocks[s].id, toBlock: blocks[s + 3].id, summary: SUMMARY_RW }],
        });
      }
      if (stage === 9) {
        const snap = snapNow(installation!, agent.session, agent);
        const latest = checkpointsOf(snap).at(-1)!;
        cap.preTokens = latest.tokens;
        cap.floorChars = summaryFloorChars(latest.tokens);
        const targetLen = Math.floor(SUMMARY_RW.length * 0.6);
        cap.targetText = (`REWRITE-TARGET-MARKER shortened gamma summary. ${FILLER.repeat(10)}`).slice(0, targetLen);
        // 构造不变量：目标文本介于下限与现状之间（否则本例设计自相矛盾，先点名）
        expect(cap.targetText.length).toBeGreaterThan(cap.floorChars);
        expect(cap.targetText.length).toBeLessThan(SUMMARY_RW.length);
        return toolCallStream('lc-rewrite', 'context_rewrite', {
          items: [{ block: latest.id, summary: cap.targetText }],
        });
      }
      return undefined;
    };

    const stack = await createAgentStack(host, { label: 'lc-rewrite', genForCall });
    agent = stack.agent;
    try {
      installation = await installStrata(stack.ctx, config);
      const session = agent.session;
      await driveAsks(agent, host, 5);

      const events = session.snapshotEvents() as any[];
      const starts = strataStarts(events);
      expect(starts).toHaveLength(2);
      const ids = starts.map((e) => String(e.data.compactionId));
      expect(ids[1]).toContain(':rewrite:');

      const receipt = receiptOf(events, 'lc-rewrite');
      expect(receipt).toContain('context_rewrite ok');
      const blockMatch = /item 0 -> (b\d+)/.exec(receipt);
      expect(blockMatch).not.toBeNull();

      const post = snapNow(installation, session, agent);
      const rewritten = post.surfaceBlocks.find((b) => b.id === blockMatch![1]);
      expect(rewritten?.kind).toBe('checkpoint');
      expect(rewritten!.tokens).toBeLessThan(cap.preTokens);
      expect(post.counts.compressCompleted).toBe(2);
      expect(post.compressTransactions.map((t) => t.kind)).toEqual(['compress', 'rewrite']);

      const text = stripRetrievalIndexSuffix(checkpointTextOf(events, ids[1])).trim();
      expect(text).toBe(cap.targetText.trim());
      probeLog(`[LC-REWRITE] pre=${cap.preTokens} post=${rewritten!.tokens} floor=${cap.floorChars} targetLen=${cap.targetText.length}; REWRITE OK`);
    } finally {
      await installation?.dispose();
      await stack.dispose();
    }
  }, 60_000);

  it('真快照台账 kind 四类逐值相等（compress/retire/restore/rewrite 全部真实工具落盘）', async () => {
    const host: HostBundle = await loadHost();
    const config: PluginConfig = {
      ...DEFAULT_PLUGIN_CONFIG, growthTokens: 10_000_000, preserveRecentBlocks: 1, promptLocale: 'en',
    };
    let installation: StrataInstallation | undefined;
    let agent: any;
    let stage = 0;

    const genForCall = () => {
      stage += 1;
      if (stage === 1 || stage === 3 || stage === 5) {
        return toolCallStream(`lc-kind-status-${stage}`, 'context_status', {});
      }
      if (stage === 7) {
        const snap = snapNow(installation!, agent.session, agent);
        const s = pickWindow(snap.surfaceBlocks);
        const blocks = snap.surfaceBlocks;
        return toolCallStream('lc-kind-compress', 'context_compress', {
          ranges: [{ fromBlock: blocks[s].id, toBlock: blocks[s + 3].id, summary: SUMMARY_KIND }],
        });
      }
      if (stage === 9) {
        const snap = snapNow(installation!, agent.session, agent);
        const target = checkpointsOf(snap).at(-1)!;
        return toolCallStream('lc-kind-retire', 'context_retire', { items: [{ block: target.id }] });
      }
      if (stage === 11) {
        const snap = snapNow(installation!, agent.session, agent);
        const ptr = snap.surfaceBlocks.filter((b) => b.retired === true).at(-1)!;
        return toolCallStream('lc-kind-restore', 'context_retire', {
          items: [{ action: 'restore', block: ptr.id }],
        });
      }
      if (stage === 13) {
        const snap = snapNow(installation!, agent.session, agent);
        const target = checkpointsOf(snap).filter((b) => b.retired !== true).at(-1)!;
        const text = (`KIND-REWRITE-TARGET shortened delta summary. ${FILLER.repeat(10)}`)
          .slice(0, Math.floor(SUMMARY_KIND.length * 0.6));
        return toolCallStream('lc-kind-rewrite', 'context_rewrite', {
          items: [{ block: target.id, summary: text }],
        });
      }
      return undefined;
    };

    const stack = await createAgentStack(host, { label: 'lc-kind', genForCall });
    agent = stack.agent;
    try {
      installation = await installStrata(stack.ctx, config);
      const session = agent.session;
      await driveAsks(agent, host, 7);

      const post = snapNow(installation, session, agent);
      expect(post.counts.compressCompleted).toBe(4);
      expect(post.compressTransactions).toHaveLength(4);
      expect(post.compressTransactions.every((t) => t.origin === 'plugin')).toBe(true);
      expect(post.compressTransactions.map((t) => t.kind)).toEqual(
        ['compress', 'retire', 'restore', 'rewrite'],
      );
      probeLog(`[LC-KIND] ledger kinds: ${post.compressTransactions.map((t) => `${t.compactionId}=${t.kind}`).join(', ')}; KIND OK`);
    } finally {
      await installation?.dispose();
      await stack.dispose();
    }
  }, 60_000);

  it('PTC run_code 子调用 context_retire 落盘（dispatch 非错误 + 投影计数增加）', async () => {
    const host: HostBundle = await loadHost();
    const config: PluginConfig = {
      ...DEFAULT_PLUGIN_CONFIG, growthTokens: 10_000_000, preserveRecentBlocks: 1, promptLocale: 'en',
    };
    let installation: StrataInstallation | undefined;
    let agent: any;
    let stage = 0;

    const genForCall = () => {
      stage += 1;
      probeLog(`[LC-PTC] genForCall stage=${stage}`);
      if (stage === 4) {
        const snap = snapNow(installation!, agent.session, agent);
        const s = pickWindow(snap.surfaceBlocks);
        const blocks = snap.surfaceBlocks;
        // ptc 预设下模型直调原生工具名在分发前被拒（UNKNOWN_TOOL，见 ptc-compress）：
        // compress 亦须经 run_code 子调用落盘，本例两笔事务均为子调用面。
        const ranges = [{ fromBlock: blocks[s].id, toBlock: blocks[s + 3].id, summary: SUMMARY_RETIRE }];
        const code = 'inspect(await tools.context_compress(' + JSON.stringify({ ranges }) + '));';
        return toolCallStream('lc-ptc-compress', 'run_code', { code, description: 'ptc compress sub-call' });
      }
      if (stage === 6) {
        const snap = snapNow(installation!, agent.session, agent);
        const target = checkpointsOf(snap).at(-1)!;
        const code = 'inspect(await tools.context_retire(' + JSON.stringify({ items: [{ block: target.id }] }) + '));';
        return toolCallStream('lc-ptc-retire', 'run_code', { code, description: 'ptc retire sub-call' });
      }
      return undefined;
    };

    const stack = await createAgentStack(host, { label: 'lc-ptc', executor: 'ptc', genForCall });
    agent = stack.agent;
    try {
      installation = await installStrata(stack.ctx, config);
      const session = agent.session;
      await driveAsks(agent, host, 5);

      const events = session.snapshotEvents() as any[];
      expect(strataStarts(events)).toHaveLength(2);
      const dispatch = events.find((e: any) => e.type === 'tool/ptc-dispatch' && e.data?.name === 'context_retire');
      expect(dispatch).toBeDefined();
      expect(dispatch?.data?.isError).toBe(false);
      const runCodeResult = events.find(
        (e: any) => e.type === 'tool/result' && e.data.message?.toolCallId === 'lc-ptc-retire',
      );
      expect(runCodeResult?.data?.message?.isError).toBe(false);
      expect(JSON.stringify(runCodeResult?.data?.message?.content)).toContain('context_retire ok');

      const post = snapNow(installation, session, agent);
      expect(post.counts.compressCompleted).toBe(2);
      expect(post.compressTransactions.map((t) => t.kind)).toEqual(['compress', 'retire']);
      expect(post.surfaceBlocks.some((b) => b.retired === true)).toBe(true);
      probeLog('[LC-PTC] retire landed via PTC sub-call; dispatch ok, compressCompleted=2; PTC OK');
    } finally {
      await installation?.dispose();
      await stack.dispose();
    }
  }, 90_000);

  it('原生事务压掉指针后状态不坏（detached 原生拼写事务，栈内无原生引擎故明示代行）', async () => {
    const host: HostBundle = await loadHost();
    const { ctx, dispose } = await createMeterStack(host);
    const adapter = new HostAdapter(ctx);
    await adapter.registerProjectionUnit();
    try {
      const { session } = await createProbeSession('lc-detached');
      appendSystem(session);
      appendRequestHeader(session);
      const ex1 = appendExchange(session, host, { turn: 0, step: 1, userText: 'detached user one about Alpha logging paths', assistantText: 'detached reply one with details' });
      const ex2 = appendExchange(session, host, { turn: 0, step: 2, userText: 'detached user two about Beta TTL policy', assistantText: 'detached reply two with numbers' });
      appendExchange(session, host, { turn: 0, step: 3, userText: 'detached user three about Gamma naming', assistantText: 'detached reply three with rules' });

      // 真插件 compress 事务落盘（adapter.appendBatch，与 adapter.test 计数用例同面）
      const pluginId = mintStrataCompactionId();
      const landed = adapter.appendBatch(session, buildFourConnected({
        host, compactionId: pluginId, shadowedSeqs: [ex1.userSeq, ex1.assistantSeq], baseSeq: session.seq, turn: null, summaryText: SUMMARY_RETIRE,
      }) as never);
      expect(landed.ok).toBe(true);

      const snapOf = (): SnapshotOk => {
        const r = adapter.getSnapshot(session);
        if ((r as { ok?: boolean }).ok === false) throw new Error(`lc-detached snapshot ${JSON.stringify(r)}`);
        return r as SnapshotOk;
      };
      const cp = snapOf().surfaceBlocks.find((b) => b.kind === 'checkpoint');
      expect(cp).toBeDefined();

      const store = new SessionRuntimeStore();
      const config: PluginConfig = { ...DEFAULT_PLUGIN_CONFIG, promptLocale: 'en' };
      const retireTool = createContextRetireTool({ adapter: adapter as never, store, config });
      const retired = await retireTool.execute({ items: [{ block: cp!.id }] }, { session });
      expect(retired.ok).toBe(true);
      expect(retired.results[0]?.compactionId).toContain(':retire:');

      const withPointer = snapOf();
      const pointer = withPointer.surfaceBlocks.find((b) => b.retired === true);
      expect(pointer).toBeDefined();
      expect(pointer!.tokens).toBeLessThan(cp!.tokens);
      expect(withPointer.counts.compressCompleted).toBe(2);

      // 原生拼写四连（variant native 镜像 compaction-basic）：shadow 指针块与下一交换
      appendOurTransaction(session, host, {
        compactionId: 'lc-native-detached-tx',
        shadowedSeqs: [...pointer!.seqs, ex2.userSeq, ex2.assistantSeq],
        turn: null,
        summaryText: 'native summary covering the retired pointer',
        variant: 'native',
      });

      const after = snapOf();
      expect(after.surfaceBlocks.some((b) => b.retired === true)).toBe(false);
      expect(after.counts.nativeCompressCompleted).toBe(1);
      expect(after.compressTransactions.at(-1)?.origin).toBe('native');

      const statusTool = createContextStatusTool({ adapter, store, config });
      const statusValue: any = await statusTool.execute({}, { session });
      expect(typeof statusValue?.text).toBe('string');
      expect(statusValue.text).toContain('context_status');
      probeLog('[LC-NATIVE] pointer pruned by native tx; status ok after; NATIVE OK');
    } finally {
      await dispose();
    }
  }, 60_000);
});
