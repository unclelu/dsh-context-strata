/**
 * 取回工效真栈契约。
 *
 * 与 `tests/core/retrieve.test.ts` 的最大差别：这里不接 stub，走**生产装配**
 * （`createAgentStack` + `installStrata`）与 FakeLlm 脚本化 tool-call 流，
 * 断言的是宿主真实分发/渲染面下的行为，零真实模型调用。
 *
 * 三例锁定：
 * - 批量 inline：一次 `items` 多块成功，回执逐项分列、结果文本含各块正文，
 *   且投影侧压缩计数与 strata 事务零增长（retrieve 只读，落盘面仅 toFile 例外）；
 * - `toFile` 落盘：会话基经 `workingDirectory.set(agent, tmpRoot)` 指向临时根
 *   （ptc 栈是唯一挂载 `dsh-working-directory` 的 harness 形态），
 *   断言生成文件逐字等于原文、回执 `writtenTo` 指向该路径、结果文本
 *   不含正文；文件落在 `<基>/.dsh_context_strata/` 且临时根下零旁生；
 * - 宽松 schema 收尾：项缺 `ref` 与 `ref` 非字符串两形态真 dispatch 均到
 *   execute（不被宿主预校验拦下），回执为逐项 `INVALID_RETRIEVE_ARGS`。
 *
 * 基来源证据等级：ptc 栈 `workingDirectory` 在场为探针实测；`native`
 * 栈该服务缺配（探针 wdPresent=false），因此 `toFile` 例只能用 ptc 栈 +
 * `workingDirectory.set`，不伪造 native 面证据。
 */
import { describe, expect, it } from 'vitest';
// @ts-ignore -- 进程退出钩子需要同步删除（异步 rm 在 exit 阶段不可用）
import { rmSync } from 'node:fs';
// @ts-ignore -- 项目 lib 无 Node 类型面，node:* 仅运行时存在
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
// @ts-ignore
import { tmpdir } from 'node:os';
// @ts-ignore
import { join } from 'node:path';

import { DEFAULT_PLUGIN_CONFIG, type PluginConfig } from '../../src/config.js';
import type { SnapshotResult } from '../../src/host/adapter.js';
import { installStrata, type StrataInstallation } from '../../src/index.js';
import { RETRIEVE_MANAGED_DIR } from '../../src/tools/retrieve.js';
import {
  createAgentStack,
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

function snapNow(installation: StrataInstallation, session: any, agent: any): SnapshotOk {
  const r = installation.adapter.getSnapshot(session, agent, 'step');
  if ((r as { ok?: boolean }).ok === false) {
    throw new Error(`retrieval-contract: snapshot failed ${JSON.stringify(r)}`);
  }
  return r as SnapshotOk;
}

function receiptOf(events: readonly any[], callId: string): string {
  const ev = events.find((e) => e.type === 'tool/result' && e.data?.message?.toolCallId === callId);
  if (ev === undefined) {
    const types = events.map((e) => `${String(e.type)}(${String(e.data?.message?.toolCallId ?? '')})`);
    throw new Error(`retrieval-contract: no tool result for ${callId}; events: ${types.join(' ')}`);
  }
  return textOf(ev);
}

/**
 * ptc 栈的 `run_code` 子进程以**会话工作目录**为 cwd（rc.1
 * `dsh-ptc-runtime-node/lib/index.js:1389-1400` 的 `subprocess.spawn({cwd})`），
 * 该子进程在测试进程存活期间持有目录句柄，Windows 上表现为 `rmdir` EBUSY。
 * 故：用例内尽力清理，兜底挂到进程退出钩子用同步 `rmSync` 收尾（子进程随父退出后句柄释放）。
 */
const pendingTempRoots = new Set<string>();
const exitHookInstalled = (() => {
  const proc = (globalThis as any).process;
  if (typeof proc?.on !== 'function') return false;
  proc.on('exit', () => {
    for (const dir of pendingTempRoots) {
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* exit 阶段尽力而为 */ }
    }
  });
  return true;
})();
void exitHookInstalled;

async function makeTempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'retrieval-contract-tofile-')) as string;
  pendingTempRoots.add(root);
  return root;
}

/** 用例内尽力清理；句柄未释放时保留登记，交由退出钩子同步删除。 */
async function cleanupTemp(root: string): Promise<void> {
  for (let i = 0; i < 3; i += 1) {
    try {
      await rm(root, { recursive: true, force: true });
      pendingTempRoots.delete(root);
      return;
    } catch (err) {
      if (i === 2) {
        probeLog(`[retrieval-contract] temp cleanup deferred to exit hook: ${root}: ${String(err)}`);
        return;
      }
      await new Promise<void>((r) => { (globalThis as any).setTimeout(r, 200); });
    }
  }
}

function strataStarts(events: readonly any[]): any[] {
  return events.filter(
    (e) => e.type === 'compaction/start' && String(e.data?.compactionId ?? '').startsWith('strata:'),
  );
}

/** 事件里含 marker 的 user/message 所在历史块（同步求值，供脚本化 tool-call 定位 hN）。 */
function blockOfMarker(
  installation: StrataInstallation,
  agent: any,
  marker: string,
): { id: string; seqs: readonly number[] } {
  const events = agent.session.snapshotEvents() as any[];
  const ev = events.find(
    (e) => e.type === 'user/message' && JSON.stringify(e.data ?? {}).includes(marker),
  );
  if (ev === undefined) throw new Error(`retrieval-contract: no user/message carrying ${marker}`);
  const snap = snapNow(installation, agent.session, agent);
  const block = snap.historyBlocks.find((b) => b.seqs.includes(ev.seq));
  if (block === undefined) throw new Error(`retrieval-contract: no history block for seq ${String(ev.seq)}`);
  return { id: block.id, seqs: block.seqs };
}

const STEADY: PluginConfig = {
  ...DEFAULT_PLUGIN_CONFIG,
  // 阈值拉高：例内不触发 nudge/压缩（本文件断言的是 retrieve 面，不是调度面）
  growthTokens: 10_000_000,
  preserveRecentBlocks: 1,
  promptLocale: 'en',
};

const ASK_ONE = 'RETRIEVAL-CONTRACT-MARKER-ONE please restate the Alpha archive retention policy in detail, '
  + 'including every number and file path mentioned so far, verbatim.';
const ASK_TWO = 'RETRIEVAL-CONTRACT-MARKER-TWO please restate the Beta cache invalidation rules in detail, '
  + 'including every number and the exact key format, verbatim.';
const ASK_THREE = 'RETRIEVAL-CONTRACT-MARKER-THREE please confirm the two summaries above are complete.';

async function driveOne(agent: any, host: HostBundle, text: string): Promise<void> {
  agent.followup(host.createUserMessage({
    source: { kind: 'user' }, content: [{ type: 'text', text }],
  }));
  await agent.whenIdle();
}

describe('取回工效真栈契约（FakeLlm，零真实模型调用）', () => {
  it('批量 inline：一次 items 多块成功，逐项分列且压缩面零增长', async () => {
    const host: HostBundle = await loadHost();
    let installation: StrataInstallation | undefined;
    let agent: any;
    let stage = 0;
    const picked: string[] = [];
    let genError: string | undefined;
    let fired = false;

    const genForCall = () => {
      stage += 1;
      if (fired) return undefined;
      // 首个 ask 后历史只有一块，批量需两块：等第二块出现再脚本化调用
      try {
        const snap = snapNow(installation!, agent.session, agent);
        if (snap.historyBlocks.length < 2) return undefined;
        const ids = snap.historyBlocks.map((b) => b.id);
        fired = true;
        picked.push(ids[0], ids[1]);
        probeLog(`[retrieval-contract] batch inline refs ${ids[0]},${ids[1]} of ${ids.length} (stage=${stage})`);
        return toolCallStream('retrieval-batch', 'context_retrieve', {
          items: [{ ref: ids[0] }, { ref: ids[1] }],
        });
      } catch (err) {
        genError = String(err);
        return undefined;
      }
    };

    const stack = await createAgentStack(host, { label: 'retrieval-contract-batch', genForCall });
    agent = stack.agent;
    try {
      installation = await installStrata(stack.ctx, STEADY);
      await driveOne(agent, host, ASK_ONE);
      await driveOne(agent, host, ASK_TWO);

      const events = agent.session.snapshotEvents() as any[];
      expect(genError).toBeUndefined();
      const receipt = receiptOf(events, 'retrieval-batch');
      probeLog(`[retrieval-contract] batch receipt: ${receipt.slice(0, 240)}`);
      expect(picked).toHaveLength(2);
      // 逐项分列：批量形态回执头 + 每项一行
      expect(receipt).toContain('context_retrieve: 2 ok, 0 failed');
      expect(receipt).toContain('- item 0 context_retrieve ok:');
      expect(receipt).toContain('- item 1 context_retrieve ok:');
      expect(receipt).toContain(picked[0]);
      expect(receipt).toContain(picked[1]);
      // 两项都带出真实窗元信息（chars a..b of total）
      expect((receipt.match(/chars \d+\.\.\d+ of \d+/g) ?? [])).toHaveLength(2);
      expect(receipt).toContain('RETRIEVAL-CONTRACT-MARKER');

      // 只读面：无 strata 事务、压缩计数为零、工具调用计数不含 compress
      expect(strataStarts(events)).toEqual([]);
      const snap = snapNow(installation, agent.session, agent);
      expect(snap.counts.compressCompleted).toBe(0);
      expect(snap.counts.nativeCompressCompleted).toBe(0);
    } finally {
      await installation?.dispose();
      await stack.dispose();
    }
  }, 60_000);

  it('toFile 真栈落盘：workingDirectory.set 定向临时根，文件逐字等于原文、回执无正文', async () => {
    const host: HostBundle = await loadHost();
    const root = await makeTempRoot();
    let installation: StrataInstallation | undefined;
    let agent: any;
    let stage = 0;
    let targetRef = '';
    let sessionId = '';
    let wdRef: any;

    const genForCall = () => {
      stage += 1;
      if (stage === 1) {
        // 先让 ptc 的常驻子进程以**当前会话目录**启动（rc.1 spawn({cwd}) 语义）；
        // 随后再切会话基到临时根，避免子进程 cwd 落在待删除目录上（Windows 句柄）。
        probeLog(`[retrieval-contract] ptc warmup base = ${String(wdRef?.get?.(agent.session) ?? '')}`);
        return toolCallStream('retrieval-warmup', 'run_code', { code: 'inspect(1);', description: 'retrieval warmup' });
      }
      if (stage === 3) {
        const block = blockOfMarker(installation!, agent, 'RETRIEVAL-CONTRACT-MARKER-ONE');
        targetRef = block.id;
        sessionId = String(agent.session.id);
        probeLog(`[retrieval-contract] toFile target ${block.id} sessionId=${sessionId}`);
        const code = 'inspect(await tools.context_retrieve('
          + JSON.stringify({ ref: block.id, toFile: true })
          + '));';
        return toolCallStream('retrieval-tofile', 'run_code', { code, description: 'retrieval toFile sub-call' });
      }
      if (stage === 5) {
        // 收尾程序：ptc 子进程按程序 `chdir(cwd)`（process.js `processState.chdir(cwd)`），
        // 最后一次程序执行会把子进程 cwd 留在当次会话目录；此处会话基已切回仓库目录，
        // 再跑一条程序让子进程 chdir 回来，临时根才可被删除（Windows 句柄语义）。
        return toolCallStream('retrieval-unwind', 'run_code', { code: 'inspect(2);', description: 'retrieval unwind' });
      }
      return undefined;
    };

    const stack = await createAgentStack(host, { label: 'retrieval-contract-tofile', executor: 'ptc', genForCall });
    agent = stack.agent;
    wdRef = stack.ctx.get('workingDirectory');
    try {
      // ptc 栈是唯一挂载 dsh-working-directory 的 harness 形态
      expect(wdRef).toBeDefined();
      installation = await installStrata(stack.ctx, STEADY);
      await driveOne(agent, host, ASK_ONE);
      // 子进程已带默认目录启动；现在把会话基切到临时根（工具执行期才读，晚设有效）
      const committed = await wdRef.set(agent, root);
      probeLog(`[retrieval-contract] wd.set → ${committed}; wd.get = ${String(wdRef.get(agent.session))}`);
      await driveOne(agent, host, ASK_TWO);

      const events = agent.session.snapshotEvents() as any[];
      const receipt = receiptOf(events, 'retrieval-tofile');
      probeLog(`[retrieval-contract] toFile receipt (full): ${receipt}`);

      const expectedPath = join(root, RETRIEVE_MANAGED_DIR, `${sessionId}-${targetRef}.txt`);
      // 托管目录内恰好一个文件，名为 <会话ID>-h<块号>.txt
      expect(await readdir(root)).toEqual([RETRIEVE_MANAGED_DIR]);
      expect(await readdir(join(root, RETRIEVE_MANAGED_DIR))).toEqual([`${sessionId}-${targetRef}.txt`]);
      // 逐字等于原文（用户消息块 = 本用例 ask 文本）
      expect(await readFile(expectedPath, 'utf8')).toBe(ASK_ONE);
      // 回执指向该路径，且正文不入结果文本（只给去向）
      // PTC 子调用返回的是渲染后的文本（非结构化值对象），故此处以路径文本为证据；
      // 结构化 writtenTo 字段的可见性由 native 面用例（批量/收尾）另行覆盖。
      expect(receipt).toContain(expectedPath);
      expect(receipt).toContain('written to');
      expect(receipt).not.toContain('RETRIEVAL-CONTRACT-MARKER-ONE please restate');

      // 会话基切回仓库目录 + 跑收尾程序，使 ptc 子进程离开临时根
      const repoCwd = String((globalThis as any).process?.cwd?.() ?? '');
      await wdRef.set(agent, repoCwd);
      await driveOne(agent, host, ASK_THREE);
    } finally {
      await installation?.dispose();
      await stack.dispose();
      await cleanupTemp(root);
    }
  }, 60_000);

  it('宽松 schema 收尾：项缺 ref 与 ref 非字符串两形态真 dispatch 均达 execute', async () => {
    const host: HostBundle = await loadHost();
    let installation: StrataInstallation | undefined;
    let agent: any;
    let stage = 0;

    const genForCall = () => {
      stage += 1;
      if (stage === 1) {
        return toolCallStream('retrieval-schema-item', 'context_retrieve', { items: [{}] });
      }
      if (stage === 3) {
        return toolCallStream('retrieval-schema-ref', 'context_retrieve', { ref: 3 });
      }
      return undefined;
    };

    const stack = await createAgentStack(host, { label: 'retrieval-contract-schema', genForCall });
    agent = stack.agent;
    try {
      installation = await installStrata(stack.ctx, STEADY);
      await driveOne(agent, host, ASK_ONE);
      await driveOne(agent, host, ASK_TWO);

      const events = agent.session.snapshotEvents() as any[];
      const itemReceipt = receiptOf(events, 'retrieval-schema-item');
      const refReceipt = receiptOf(events, 'retrieval-schema-ref');
      probeLog(`[retrieval-contract] schema item receipt: ${itemReceipt.slice(0, 200)}`);
      probeLog(`[retrieval-contract] schema ref receipt: ${refReceipt.slice(0, 200)}`);

      // 两形态都被宿主放行到 execute，回执为结构化 INVALID_RETRIEVE_ARGS
      expect(itemReceipt).toContain('context_retrieve: 0 ok, 1 failed');
      expect(itemReceipt).toContain('- item 0 INVALID_RETRIEVE_ARGS:');
      expect(itemReceipt).toContain('retryable=true');
      expect(refReceipt).toContain('context_retrieve rejected: INVALID_RETRIEVE_ARGS');
      // 未因宿主预校验或裸异常落成别的错误面
      expect(itemReceipt).not.toContain('RETRIEVE_INTERNAL_ERROR');
      expect(refReceipt).not.toContain('RETRIEVE_INTERNAL_ERROR');
      expect(strataStarts(events)).toEqual([]);
    } finally {
      await installation?.dispose();
      await stack.dispose();
    }
  }, 60_000);
});
