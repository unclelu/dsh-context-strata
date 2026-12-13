/**
 * Task 8 冒烟 — `context_compress` 真会话自写压缩（FakeLlm harness，零真实模型调用）。
 *
 * 走真实 agent 栈（createAgentStack + installStrata 生产装配）：脚本化 fake llm
 * 先以三轮有机问答 + `context_status` 工具调用建史，第四轮在生成期实时取一份
 * adapter 快照挑出两段已消费的早期区间，发出携带**手写摘要**的
 * `context_compress` 双区间调用，随后同一轮再发一次 `context_status` 调用证明
 * 压缩后工具链仍可用。断言：两笔 strata 四连事务落盘、检查点在落盘后快照中以
 * 回执新块号可达、投影计数 compressCompleted=2、实时 surface 与全日志重放 fold
 * 一致、FakeLlm 调用次数全为脚本内建（真实模型调用 0，harness 计数面）。
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_PLUGIN_CONFIG, type PluginConfig } from '../../src/config.js';
import type { SnapshotResult } from '../../src/host/adapter.js';
import { installStrata, type StrataInstallation } from '../../src/index.js';

type SnapshotOk = Exclude<SnapshotResult, { ok: false }>;
import {
  createAgentStack,
  loadHost,
  probeLog,
  PROBE_MODEL,
  PROBE_PROVIDER,
  toolCallStream,
  type HostBundle,
} from './harness.js';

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

describe('T8 smoke: handwritten two-range compress on a real agent stack (FakeLlm)', () => {
  it('双区间自写压缩落盘 + 新块号可达 + 后续工具调用成功（真实模型调用 0）', async () => {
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
    const picked: { from0: string; to0: string; from1: string; to1: string } = {
      from0: '', to0: '', from1: '', to1: '',
    };

    const genForCall = () => {
      stage += 1;
      // 建史三轮：每轮先 status 工具调用（偶数 stage 走默认文本回复收轮）
      if (stage === 1 || stage === 3 || stage === 5) {
        return toolCallStream(`smoke-status-${stage}`, 'context_status', {});
      }
      if (stage === 7) {
        // 压缩轮：实时快照挑两段早期可压区间（各 4 块，避尾区与守护尾）
        const snapResult = installation!.adapter.getSnapshot(agent.session, agent, 'step');
        if ((snapResult as { ok?: boolean }).ok === false) {
          throw new Error(`smoke: snapshot failed ${JSON.stringify(snapResult)}`);
        }
        const snap = snapResult as SnapshotOk;
        const blocks = snap.surfaceBlocks;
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
          throw new Error(`smoke: no compressible window in blocks ${blocks.map((b) => `${b.id}:${b.kind}`).join(' ')}`);
        }
        picked.from0 = blocks[start].id;
        picked.to0 = blocks[start + 3].id;
        picked.from1 = blocks[start + 4].id;
        picked.to1 = blocks[start + 7].id;
        picked.from0 && probeLog(
          `[T8-SMOKE] picked ranges ${picked.from0}..${picked.to0} and ${picked.from1}..${picked.to1} `
          + `from ${blocks.length} surface blocks (openTurn=${snap.openTurn}, route=${snap.route?.provider}/${snap.route?.model})`,
        );
        return toolCallStream('smoke-compress', 'context_compress', {
          ranges: [
            { fromBlock: picked.from0, toBlock: picked.to0, topic: 'Alpha logging + Beta/Gamma', summary: SUMMARY_0 },
            { fromBlock: picked.from1, toBlock: picked.to1, summary: SUMMARY_1 },
          ],
        });
      }
      if (stage === 8) {
        // 压缩后同轮后续工具调用：必须成功（status 只读校准快照）
        return toolCallStream('smoke-status-after', 'context_status', {});
      }
      return undefined;
    };

    const stack = await createAgentStack(host, { label: 't8-smoke', genForCall });
    agent = stack.agent;
    try {
      installation = await installStrata(stack.ctx, config);
      const { calls } = stack;
      const session = agent.session;

      // 注册面：两工具对当前 agent 可见；§16 信号面在本栈为阴性（improved 未装）
      // 0.3.0-rc.1：definitions() 已移除，声明面走 getAll(agent)。
      const defNames = (stack.ctx.tools.getAll(agent) as Array<{ name: string }>).map((d) => d.name);
      expect(defNames).toContain('context_compress');
      expect(defNames).toContain('context_status');
      expect(installation.adapter.isSelectorPrunerPresent(session)).toBe(false);
      probeLog(`[T8-SMOKE] visible tools include context_compress: ${defNames.includes('context_compress')}`);

      const ask = async (text: string) => {
        agent.followup(host.createUserMessage({
          source: { kind: 'user' }, content: [{ type: 'text', text }],
        }));
        await agent.whenIdle();
      };

      await ask('Question alpha: please configure the Alpha service logging at info level with compact JSON output. '
        + 'Keep the exact file paths /var/log/alpha/app.log and /var/log/alpha/error.log unchanged in your answer.');
      await ask('Question beta: what cache TTL policy should the Beta service use, and in what format does the '
        + 'Gamma feature export its daily report? Please state the numbers and the file naming rule precisely.');
      await ask('Question gamma: summarise the decisions so far about Alpha logging paths, Beta TTL numbers '
        + 'and the Gamma CSV export naming, so they are easy to reference later in this conversation.');
      await ask('Please now compress the consumed early ranges in one batched context_compress call, '
        + 'then report the current context status.');

      // FakeLlm 全量计数：9 次脚本内建调用，零真实模型（harness gen 即唯一 llm 面）
      expect(calls.length).toBe(9);
      probeLog(`[T8-SMOKE] fake llm calls=${calls.length} (scripted, real model calls=0)`);

      const events = session.snapshotEvents() as any[];
      const starts = events.filter(
        (e) => e.type === 'compaction/start' && String(e.data?.compactionId ?? '').startsWith('strata:'),
      );
      expect(starts).toHaveLength(2);
      const ids = starts.map((e) => String(e.data.compactionId));
      probeLog(`[T8-SMOKE] strata compaction ids: ${ids.join(', ')}`);

      const summaries = events.filter(
        (e) => e.type === 'compaction/summary' && ids.includes(String(e.data?.compactionId)),
      );
      expect(summaries).toHaveLength(2);
      for (const s of summaries) {
        expect(s.data.provider).toBe(PROBE_PROVIDER);
        expect(s.data.model).toBe(PROBE_MODEL);
        expect(typeof s.data.shadowedTokenCount).toBe('number');
        expect(s.data.shadowedTokenCount).toBeGreaterThan(0);
        expect(Array.isArray(s.data.shadowedSeqs)).toBe(true);
        expect(s.data.shadowedSeqs.length).toBeGreaterThan(0);
      }

      const checkpoints = events.filter(
        (e) => e.type === 'user/message' && e.data?.source?.kind === 'compact-checkpoint',
      );
      expect(checkpoints).toHaveLength(2);
      for (const c of checkpoints) {
        expect(host.isCompactCheckpointSource(c.data.source)).toBe(true);
        expect(ids).toContain(String(c.data.source.compactionId));
      }

      // compress 工具结果文本：含两笔 compactionId 与两段新块号
      const toolResults = events.filter((e) => e.type === 'tool/result');
      const compressResult = toolResults.map(textOf).find((t) => t.includes('context_compress ok'));
      expect(compressResult).toBeDefined();
      for (const id of ids) expect(compressResult).toContain(id);
      const newBlockOf = (rangeIndex: number): string => {
        const m = new RegExp(`range ${rangeIndex} -> (b\\d+)`).exec(compressResult as string);
        if (m === null) throw new Error(`smoke: no new block for range ${rangeIndex} in: ${compressResult}`);
        return m[1];
      };
      const newBlocks = [newBlockOf(0), newBlockOf(1)];
      probeLog(`[T8-SMOKE] receipt new blocks: ${newBlocks.join(', ')}; compress text: ${compressResult}`);

      // 压缩后的 status 调用成功：其结果文本为 status 渲染（标题行）
      const statusTexts = toolResults.map(textOf).filter((t) => t.startsWith('context_status'));
      expect(statusTexts.length).toBeGreaterThanOrEqual(4); // 建史 3 + 压缩后 1
      probeLog(`[T8-SMOKE] status-after-compress ok, status results=${statusTexts.length}`);

      // 落盘后快照：新块号可达且为检查点块、投影计数与台账结算
      const postResult = installation.adapter.getSnapshot(session, agent, 'step');
      if ((postResult as { ok?: boolean }).ok === false) {
        throw new Error(`smoke: post snapshot failed ${JSON.stringify(postResult)}`);
      }
      const post = postResult as SnapshotOk;
      expect(post.counts.compressCompleted).toBe(2);
      expect(post.compressTransactions).toHaveLength(2);
      expect(post.compressTransactions.every((t) => t.origin === 'plugin')).toBe(true);
      const checkpointSeqs = new Set(checkpoints.map((c) => Number(c.seq)));
      for (const nb of newBlocks) {
        const block = post.surfaceBlocks.find((b) => b.id === nb);
        expect(block).toBeDefined();
        expect(block?.kind).toBe('checkpoint');
        expect(block?.seqs.some((s) => checkpointSeqs.has(s))).toBe(true);
      }
      probeLog(`[T8-SMOKE] post snapshot counts.compressCompleted=${post.counts.compressCompleted}, `
        + `surface blocks=${post.surfaceBlocks.map((b) => `${b.id}:${b.kind}`).join(' ')}`);

      // 实时 surface 与全日志重放 fold 一致（落盘完整性硬断言）
      const folded = host.foldSurface(events);
      expect(JSON.stringify(folded.nodes)).toBe(JSON.stringify([...session.surface.nodes]));
      probeLog('[T8-SMOKE] live surface == foldSurface replay; SMOKE OK');
    } finally {
      await installation?.dispose();
      await stack.dispose();
    }
  }, 30_000);
});
