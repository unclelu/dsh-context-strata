/**
 * Task 10 PTC 收口验证 — `context_compress` 经 ptc `run_code` 子调用（FakeLlm，零真实模型调用）。
 *
 * 背景（设计 §8.6）：ptc 预设模型直调原生名在分发前被拒（UNKNOWN_TOOL）；
 * 子调用时 `exec.agent`/`exec.parent` 在场、同一工具面同管线可达，入口层
 * 无需为子调用形态做 agent 补齐。本测试以真实 ptc executor（NodePtcRuntime）
 * 复跑既有子调用面，令模型在 `run_code` 程序内子调用 `context_compress`
 * （自写摘要双区间批量提交），断言：
 *  - 子调用到达 compress execute 并成功落盘 strata 四连事务（≥2 笔）；
 *  - run_code 结果非错误且含 compress 成功回执；
 *  - 投影计数 compressCompleted 与落盘事务一致（管线与顶层直调同源）。
 * 全绿即裁决「S8 结论下无需改动 src/tools/compress.ts」；红则按 §4.3 仅在
 * 入口层翻译补齐并登记。
 *
 * 建史改写（PTC surface 分类修复 Task 3）：废弃旧「纯文本史」建史——纯文本
 * 历史无 `tool/ptc-dispatch` 事件，旧翻译层形状派生误把 dispatch 载荷译成
 * `unknown` 节点的假绿不可见。现行建史先经两组 `run_code` 步（成功子调用
 * `context_status` 的 hist-1、子调用后抛错的 hist-2），dispatch 事件与失败
 * 工具结果真实入史；压缩前快照断言无 `unknown` 块且存在块内 seq 数 >1 的
 * assistant 折叠块（工具步已折叠），双区间须跨工具步落盘——分类修复回退
 * （如 adapter eligibility 门撤销）时本测试应红。
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_PLUGIN_CONFIG, type PluginConfig } from '../../src/config.js';
import type { SnapshotResult } from '../../src/host/adapter.js';
import { installStrata, type StrataInstallation } from '../../src/index.js';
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

const SUMMARY_0 = 'User asked to configure Alpha service logging at info level with compact '
  + 'JSON output, and decided to keep the previous file paths verbatim: /var/log/alpha/app.log '
  + 'for the main stream and /var/log/alpha/error.log for errors. The assistant confirmed the '
  + 'chosen levels, the output format, and that no config keys outside logging are touched.';
const SUMMARY_1 = 'User asked for the Beta cache TTL policy and the Gamma report export format. '
  + 'Decisions recorded: Beta entries expire after 300 seconds with stale-while-revalidate for '
  + '60 seconds; Gamma exports are CSV files named gamma-report-YYYYMMDD.csv containing one row '
  + 'per day. Open item: confirm the timezone used for the daily boundary before enabling.';

describe('T10 PTC: context_compress via run_code sub-call over prior run_code steps (FakeLlm, zero real calls)', () => {
  it('含 prior run_code 步史下子调用 compress 成功落盘跨工具步双区间事务', async () => {
    const host: HostBundle = await loadHost();
    const config: PluginConfig = {
      ...DEFAULT_PLUGIN_CONFIG,
      growthTokens: 10_000_000,
      preserveRecentBlocks: 1,
      promptLocale: 'en',
    };

    let installation: StrataInstallation | undefined;
    let agent: any;
    let stage = 0;

    // 压缩前快照前置条件（阶段 8 现场捕获，ask 全部完成后于测试顶层断言，
    // 使分类回退时失败点名落在前置断言而非下游落盘断言）。
    let preSnapshotTaken = false;
    let preUnknownIds: string[] = [];
    let preFoldedAssistantIds: string[] = [];
    let preStandingIds: string[] = [];
    let pickedRanges: Array<{ fromBlock: string; toBlock: string }> = [];
    let pickedRangeBlockIds: string[] = [];
    let pickedRangeHasFolded: boolean[] = [];

    const runCodeCall = (callId: string, code: string) =>
      toolCallStream(callId, 'run_code', { code, description: 'ptc sub-call' });

    // 阶段表（probeLog 每调用一行现场打印，定版映射见 task-3-report）：
    //  阶段 1（ask1 首调）run_code hist-1：子调用 context_status 成功返回；
    //  阶段 2 undefined —— 工具结果后的文本收束调用（harness 每轮工具结果后
    //    还会再调一次 gen 产文本）；
    //  阶段 3（ask2 首调）run_code hist-2：子调用 context_status 后抛错
    //    （dispatch 已落日志、外层错误结果）；
    //  阶段 4 undefined（hist-2 的文本收束）；阶段 5–7 undefined（ask3–ask5
    //    纯文本三轮）；阶段 8（ask6 首调）取快照捕获前置条件（顶层断言）并
    //    返回压缩 run_code 子调用，其后收束调用（阶段 9）不作要求。
    const genForCall = () => {
      stage += 1;
      probeLog(`[T10-PTC] genForCall stage=${stage}`);
      if (stage === 1) {
        return runCodeCall('hist-1', 'const r = await tools.context_status({}); return r;');
      }
      if (stage === 3) {
        return runCodeCall('hist-2', 'const r = await tools.context_status({}); throw new Error("hist boom");');
      }
      if (stage === 8) {
        const snapResult = installation!.adapter.getSnapshot(agent.session, agent, 'step');
        if ((snapResult as { ok?: boolean }).ok === false) {
          throw new Error(`ptc-compress: snapshot failed ${JSON.stringify(snapResult)}`);
        }
        const snap = snapResult as SnapshotOk;
        const blocks = snap.surfaceBlocks;
        preSnapshotTaken = true;
        preUnknownIds = blocks.filter((b) => b.kind === 'unknown').map((b) => b.id);
        preFoldedAssistantIds = blocks
          .filter((b) => b.kind === 'assistant' && b.seqs.length > 1)
          .map((b) => b.id);
        preStandingIds = blocks.filter((b) => b.kind === 'standing').map((b) => b.id);
        probeLog(`[T10-PTC] pre-compress blocks: ${blocks.map((b) => `${b.id}:${b.kind}:${b.seqs.length}seq`).join(' ')}`);
        probeLog(`[T10-PTC] pre-compress unknown=${preUnknownIds.join(',') || '(none)'} foldedAssistant=${preFoldedAssistantIds.join(',') || '(none)'} standing=${preStandingIds.join(',') || '(none)'}`);
        const hasFoldedAssistant = (b: { kind: string; seqs: readonly number[] }) =>
          b.kind === 'assistant' && b.seqs.length > 1;
        // 双区间各自跨工具步（含折叠块）：不再用固定 8 窗相邻划分——头部
        // standing 块恒受保护（不可入区间）后，相邻四分可能凑不出双含折叠块
        // 的划分。改为按首两个折叠块锚定选题：各区间自折叠块起向后扩至多
        // 3 块（全块 user/assistant、不越下一折叠块），两区间可不相邻。
        const compressibleAt = (i: number): boolean => {
          const b = blocks[i];
          return b !== undefined && (b.kind === 'user' || b.kind === 'assistant');
        };
        const foldedIndexes = blocks.flatMap((b, i) => (hasFoldedAssistant(b) ? [i] : []));
        let start = -1;
        let end1 = -1;
        let start2 = -1;
        let end2 = -1;
        if (foldedIndexes.length >= 2) {
          start = foldedIndexes[0];
          end1 = start;
          while (end1 + 1 < foldedIndexes[1] && end1 + 1 < start + 3 && compressibleAt(end1 + 1)) end1 += 1;
          start2 = foldedIndexes[1];
          end2 = start2;
          while (end2 + 1 < blocks.length && end2 + 1 < start2 + 3 && compressibleAt(end2 + 1)) end2 += 1;
        }
        if (start < 0 || end1 < 0 || end2 < 0) {
          throw new Error(`ptc-compress: no folded-anchored ranges in ${blocks.map((b) => `${b.id}:${b.kind}`).join(' ')}`);
        }
        const ranges = [
          { fromBlock: blocks[start].id, toBlock: blocks[end1].id, topic: 'Alpha logging + Beta/Gamma', summary: SUMMARY_0 },
          { fromBlock: blocks[start2].id, toBlock: blocks[end2].id, summary: SUMMARY_1 },
        ];
        pickedRanges = ranges.map((r) => ({ fromBlock: r.fromBlock, toBlock: r.toBlock }));
        pickedRangeBlockIds = ranges.flatMap((r) => {
          const from = blocks.findIndex((b) => b.id === r.fromBlock);
          const to = blocks.findIndex((b) => b.id === r.toBlock);
          return blocks.slice(from, to + 1).map((b) => b.id);
        });
        pickedRangeHasFolded = ranges.map((r) => {
          const from = blocks.findIndex((b) => b.id === r.fromBlock);
          const to = blocks.findIndex((b) => b.id === r.toBlock);
          return blocks.slice(from, to + 1).some(hasFoldedAssistant);
        });
        probeLog(`[T10-PTC] picked ranges ${ranges[0].fromBlock}..${ranges[0].toBlock} and ${ranges[1].fromBlock}..${ranges[1].toBlock} rangeHasFolded=${pickedRangeHasFolded.join(',')}`);
        const code = 'const r = await tools.context_compress(' + JSON.stringify({ ranges }) + '); return r;';
        return runCodeCall('ptc-compress-call', code);
      }
      return undefined;
    };

    const stack = await createAgentStack(host, { label: 't10-ptc', executor: 'ptc', genForCall });
    agent = stack.agent;
    try {
      installation = await installStrata(stack.ctx, config);
      const session = agent.session;

      const ask = async (text: string) => {
        probeLog(`[T10-PTC] ask "${text.slice(0, 24)}..." (genCalls so far=${stage})`);
        agent.followup(host.createUserMessage({
          source: { kind: 'user' }, content: [{ type: 'text', text }],
        }));
        await agent.whenIdle();
      };

      await ask('Question alpha: configure Alpha logging at info level with compact JSON. Keep paths /var/log/alpha/app.log and /var/log/alpha/error.log unchanged. Also confirm rotation schedule and retention window in detail.');
      await ask('Question beta: Beta cache TTL policy and Gamma CSV export format, with exact numbers and file naming. Please restate the stale-while-revalidate window precisely.');
      await ask('Question gamma: summarise decisions so far about Alpha paths, Beta TTL and Gamma naming for later reference, including every number mentioned.');
      await ask('Question delta: which timezone applies to the Gamma daily boundary, and what happens on daylight-saving transitions? Give a detailed answer.');
      await ask('Question epsilon: recap the Alpha logging decisions and the Beta TTL numbers once more, verbatim, for the record.');
      await ask('Now via run_code sub-call tools.context_compress, compress the two consumed early ranges in one batched call with self-written summaries, verbatim facts preserved.');

      // 压缩前快照前置条件（分类修复回归面）：含 prior run_code 步的史中
      // 不得有 unknown 块（dispatch 等非 eligible 事件不得成节点），且工具步
      // 已折叠为块内 seqs>1 的 assistant 块；双区间须各自跨工具步。
      expect(preSnapshotTaken).toBe(true);
      expect(preUnknownIds).toEqual([]);
      expect(preFoldedAssistantIds.length).toBeGreaterThan(0);
      expect(pickedRanges).toHaveLength(2);
      // standing 前置回归锁：真栈块表须含 standing 块（宿主 AGENTS.md baseline
      // 注入路径），且 picker 选中的双区间不得含任何 standing 块——standing
      // 误入可压区间时 gates G5 应拒收整个事务、真栈端到端走不通；本断言留在
      // 前置条件区，失败时点名落在 standing 而非下游落盘断言。
      expect(preStandingIds.length).toBeGreaterThan(0);
      expect(pickedRangeBlockIds.some((id) => preStandingIds.includes(id))).toBe(false);
      // picker 不变量：picker 以折叠块锚定区间，区间「含折叠块」构造上恒真；
      // 保留本行作 picker 回归锁——picker 若改回固定窗划分且不再双含折叠块，
      // 此断言应红。端到端兜底仍是下方 compaction/start 长度与 dispatch isError。
      expect(pickedRangeHasFolded).toEqual([true, true]);
      probeLog(`[T10-PTC] pre-compress preconditions ok: no unknown blocks, folded assistants ${preFoldedAssistantIds.join(',')}`);

      const events = session.snapshotEvents() as any[];
      const starts = events.filter(
        (e) => e.type === 'compaction/start' && String(e.data?.compactionId ?? '').startsWith('strata:'),
      );
      expect(starts).toHaveLength(2);
      const ids = starts.map((e) => String(e.data.compactionId));
      probeLog(`[T10-PTC] strata compaction ids via sub-call: ${ids.join(', ')}`);

      const dispatch = events.find((e: any) => e.type === 'tool/ptc-dispatch' && e.data?.name === 'context_compress');
      expect(dispatch).toBeDefined();
      expect(dispatch?.data?.isError).toBe(false);
      probeLog(`[T10-PTC] ptc-dispatch context_compress isError=${dispatch?.data?.isError}`);

      // 建史两组 run_code 步的子调用确已执行并落 dispatch 日志：
      // hist-1 成功返回、hist-2 子调用后抛错（外层错误结果）。
      const statusDispatches = events.filter(
        (e: any) => e.type === 'tool/ptc-dispatch' && e.data?.name === 'context_status',
      );
      expect(statusDispatches.length).toBeGreaterThanOrEqual(2);
      const hist1Result = events.find(
        (e: any) => e.type === 'tool/result' && e.data.message?.toolCallId === 'hist-1',
      );
      expect(hist1Result?.data?.message?.isError).toBe(false);
      const hist2Result = events.find(
        (e: any) => e.type === 'tool/result' && e.data.message?.toolCallId === 'hist-2',
      );
      expect(hist2Result?.data?.message?.isError).toBe(true);
      probeLog(`[T10-PTC] hist context_status dispatches=${statusDispatches.length} hist-1 ok hist-2 error`);

      const runCodeResult = events.find(
        (e: any) => e.type === 'tool/result' && e.data.message?.toolCallId === 'ptc-compress-call',
      );
      expect(runCodeResult?.data?.message?.isError).toBe(false);
      expect(JSON.stringify(runCodeResult?.data?.message?.content)).toContain('context_compress ok');
      probeLog(`[T10-PTC] run_code result carries compress receipt`);

      const postResult = installation.adapter.getSnapshot(session, agent, 'step');
      if ((postResult as { ok?: boolean }).ok === false) {
        throw new Error(`ptc-compress: post snapshot failed ${JSON.stringify(postResult)}`);
      }
      const post = postResult as SnapshotOk;
      expect(post.counts.compressCompleted).toBe(2);
      expect(post.compressTransactions).toHaveLength(2);
      expect(post.compressTransactions.every((t) => t.origin === 'plugin')).toBe(true);
      probeLog(`[T10-PTC] compressCompleted=2 via PTC sub-call; no compress.ts change needed if green`);
    } finally {
      await installation?.dispose();
      await stack.dispose();
    }
  }, 60_000);
});
