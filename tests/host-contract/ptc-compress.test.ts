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

describe('T10 PTC: context_compress via run_code sub-call (FakeLlm, zero real calls)', () => {
  it('子调用 compress 成功落盘双区间事务且回执经 run_code 返回', async () => {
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

    const runCodeCall = (callId: string, code: string) =>
      toolCallStream(callId, 'run_code', { code, description: 'ptc sub-call' });

    const genForCall = () => {
      stage += 1;
      // 建史五轮纯文本回复（无工具块污染块表，区间挑选同 T8 smoke 口径）
      if (stage === 6) {
        const snapResult = installation!.adapter.getSnapshot(agent.session, agent, 'step');
        if ((snapResult as { ok?: boolean }).ok === false) {
          throw new Error(`ptc-compress: snapshot failed ${JSON.stringify(snapResult)}`);
        }
        const snap = snapResult as SnapshotOk;
        const blocks = snap.surfaceBlocks;
        probeLog(`[T10-PTC] stage7 blocks: ${blocks.map((b) => `${b.id}:${b.kind}`).join(' ')}`);
        let start = -1;
        for (let s = 0; s + 7 < blocks.length; s += 1) {
          const window = blocks.slice(s, s + 8);
          if (s + 7 > blocks.length - 3) break;
          if (window.every((b) => b.kind === 'user' || b.kind === 'assistant')) {
            start = s;
            break;
          }
        }
        if (start < 0) {
          throw new Error(`ptc-compress: no compressible window in ${blocks.map((b) => `${b.id}:${b.kind}`).join(' ')}`);
        }
        const ranges = [
          { fromBlock: blocks[start].id, toBlock: blocks[start + 3].id, topic: 'Alpha logging + Beta/Gamma', summary: SUMMARY_0 },
          { fromBlock: blocks[start + 4].id, toBlock: blocks[start + 7].id, summary: SUMMARY_1 },
        ];
        probeLog(`[T10-PTC] picked ranges ${ranges[0].fromBlock}..${ranges[0].toBlock} and ${ranges[1].fromBlock}..${ranges[1].toBlock}`);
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
