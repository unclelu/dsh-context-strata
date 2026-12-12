/**
 * S13 (Phase 0 anchor probe, spec §7): per-pre-step anchor sampling on a
 * live FakeLlm agent stack — zero real model calls, zero network.
 *
 * Purpose: collect the §7 sample face ({step, stepTokens, kind,
 * totalTokens, baselineTokens, usage 四桶, usagePromptTokens,
 * surfaceTokens, surfaceDeltaTokens, toolsTokensNow, rhoAnchor,
 * logRevision, pressureRatio, counts{...}}) plus measure() latency, one
 * NDJSON row per pre-step, for the offline §5.5 replay (written under
 * os.tmpdir()/anchor-probe-phase0/ — never into the repo tmp/, so a full
 * `pnpm test` leaves no repo residue; stale dir is wiped at test start).
 * No production
 * judgement behaviour is touched: strata is NOT installed; the read-only
 * HostAdapter snapshot (stepTokens/counts) and the host TokenMeter
 * measure() are sampled from a pre-step listener only.
 *
 * FakeLlm pricing (the load-bearing simulation): the harness default
 * stream reports usage {inputTokens:10, outputTokens:5}, which can never
 * pass the TokenMeter guard (usageTotal >= estimatedAnchorTokens =
 * tools + anchor surface). A real provider reports the prompt it actually
 * saw, so genForCall prices the request it was handed: characters are
 * priced by class (CJK/fullwidth ~0.9 tok/char, ASCII ~0.28, whitespace
 * ~0.05) over options.messages plus the JSON tools schema, and output is
 * priced over the scripted reply/tool-call. The usage chunk then travels
 * the REAL agent-loop settlement into assistant/message, and
 * TokenMeter's guard/anchor is evaluated by real host code — samples are
 * measured, never fabricated. If kind is still never 'usage' after this,
 * the probe is BLOCKED per controller ruling (report, don't circumvent).
 *
 * Drive mix: Chinese-writing turns (real density >> heuristic 0.25/char),
 * ASCII-code turns (real ≈ heuristic), and short probe-tool steps whose
 * tool result re-enters the surface as CJK text.
 */
import { describe, expect, it } from 'vitest';
// @ts-ignore -- no Node types in project lib; node:fs exists at runtime only
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
// @ts-ignore -- no Node types in project lib; node:os exists at runtime only
import { tmpdir } from 'node:os';
// @ts-ignore -- no Node types in project lib; node:path exists at runtime only
import { join } from 'node:path';
import { HostAdapter, type SnapshotResult } from '../../src/host/adapter.js';
import {
  appendOurTransaction,
  createAgentStack,
  loadHost,
  loadHostModule,
  makeProbeToolDef,
  performanceNow,
  type HostBundle,
} from './harness.js';

type AnyRecord = Record<string, any>;

const probeDir = join(tmpdir(), 'anchor-probe-phase0');
const samplesPath = join(probeDir, 'samples.ndjson');
const usagePath = join(probeDir, 'usage-sequence.json');

/** §7 采样面字段集（每 pre-step 一行，键存在性口径：值可为 null）。 */
const REQUIRED_FIELDS = [
  'step', 'stepTokens', 'kind', 'totalTokens', 'baselineTokens',
  'usage', 'usagePromptTokens', 'surfaceTokens', 'surfaceDeltaTokens',
  'toolsTokensNow', 'rhoAnchor', 'logRevision', 'pressureRatio', 'counts',
] as const;

/** Simulated provider tokenisation by character class (see header). */
function fakeProviderTokens(text: string): number {
  let tokens = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (
      (cp >= 0x3400 && cp <= 0x9fff) || (cp >= 0xf900 && cp <= 0xfaff)
      || (cp >= 0x3040 && cp <= 0x30ff) || (cp >= 0xac00 && cp <= 0xd7af)
      || (cp >= 0xff00 && cp <= 0xffef)
    ) {
      tokens += 0.9;
    } else if (ch === ' ' || ch === '\n' || ch === '\t' || ch === '\r') {
      tokens += 0.05;
    } else {
      tokens += 0.28;
    }
  }
  return Math.round(tokens);
}

function blockText(block: AnyRecord): string {
  if (block?.type === 'text' && typeof block.text === 'string') return block.text;
  if (block?.type === 'tool-call') {
    return `${String(block.name ?? '')} ${typeof block.arguments === 'string' ? block.arguments : JSON.stringify(block.arguments ?? '')}`;
  }
  try {
    return JSON.stringify(block);
  } catch {
    return '';
  }
}

function messageText(message: AnyRecord): string {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(blockText).join('\n');
  return '';
}

/** Price the prompt exactly as handed over: messages + tools schema. */
function promptTokens(options: AnyRecord): number {
  let tokens = 0;
  let hasSystem = false;
  for (const message of (options?.messages ?? []) as AnyRecord[]) {
    if (message?.role === 'system') hasSystem = true;
    tokens += fakeProviderTokens(messageText(message)) + 4; // role framing
  }
  if (typeof options?.system === 'string' && options.system.length > 0 && !hasSystem) {
    tokens += fakeProviderTokens(options.system);
  }
  if (Array.isArray(options?.tools) && options.tools.length > 0) {
    tokens += fakeProviderTokens(JSON.stringify(options.tools));
  }
  return Math.max(1, Math.round(tokens));
}

function cnText(tag: string, chars: number): string {
  const base = `长任务记录 ${tag}：上下文增长判定的真实用量锚必须覆盖中文写作与代码混排场景，逐条保留路径、数字与决议原文，不得改写。`;
  let text = '';
  while (text.length < chars) text += base;
  return text.slice(0, chars);
}

function codeText(tag: string, chars: number): string {
  let text = `// ${tag} pipeline shard\n`;
  let i = 0;
  while (text.length < chars) {
    text += `const shard${i} = await pipeline.step${i}(input${i}, { shard: ${i}, mode: 'fast' });\n`;
    i += 1;
  }
  return text.slice(0, chars);
}

async function* textStreamWithUsage(options: AnyRecord, reply: string): AsyncGenerator<any> {
  yield { type: 'block-start', index: 0, blockType: 'text' };
  yield { type: 'text-delta', index: 0, text: reply };
  yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } };
  yield {
    type: 'usage',
    usage: { inputTokens: promptTokens(options), outputTokens: fakeProviderTokens(reply) },
  };
  yield { type: 'finish', reason: { kind: 'stop' } };
}

async function* toolCallStreamWithUsage(
  options: AnyRecord,
  callId: string,
  name: string,
  args: AnyRecord,
): AsyncGenerator<any> {
  const raw = JSON.stringify(args);
  yield { type: 'block-start', index: 0, blockType: 'tool-call' };
  yield { type: 'tool-call-delta', index: 0, id: callId, name, argumentsDelta: raw };
  yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: callId, name, arguments: raw } };
  yield {
    type: 'usage',
    usage: { inputTokens: promptTokens(options), outputTokens: fakeProviderTokens(raw) + 8 },
  };
  yield { type: 'finish', reason: { kind: 'tool-calls' } };
}

/** callNo → tool-call script (1-based, matches the drive table below). */
const TOOL_CALLS = new Map<number, { callId: string; args: AnyRecord }>([
  [4, { callId: 's13-tc1', args: { hello: 'anchor-probe-1' } }],
  [9, { callId: 's13-tc2', args: { hello: 'anchor-probe-2' } }],
]);

/** callNo → text reply (tool-call callNos absent). */
const REPLIES = new Map<number, string>([
  [1, cnText('t1-reply', 3500)],
  [2, codeText('t2-reply', 9000)],
  [3, cnText('t3-reply', 3800)],
  [5, cnText('t4-reply', 900)],
  [6, cnText('t5-reply', 3800)],
  [7, codeText('t6-reply', 10000)],
  [8, cnText('t7-reply', 3500)],
  [10, cnText('t8-reply', 1000)],
  [11, cnText('t9-reply', 3800)],
  [12, codeText('t10-reply', 9000)],
  [13, cnText('t11-reply', 3500)],
  [14, cnText('t12-reply', 3800)],
  [15, codeText('t13-reply', 10000)],
  [16, cnText('t14-reply', 3800)],
]);

const numOrNull = (v: unknown): number | null =>
  (typeof v === 'number' && Number.isFinite(v) ? v : null);

/**
 * Usage bucket encoding (fix round 1): absent (undefined) → null; finite
 * number → itself; present-but-nonfinite/non-number → a distinguishable
 * `nonfinite:<value>` string sentinel. JSON cannot carry NaN/Infinity, and
 * collapsing nonfinite buckets to null would let a `?? 0` downstream hide
 * the deviation — §5.3 makes rho undefined when ANY bucket is nonfinite,
 * and the offline replay must be able to discover that from the row.
 */
type BucketValue = number | string | null;
const bucketOf = (v: unknown): BucketValue => {
  if (v === undefined) return null;
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  return `nonfinite:${String(v)}`;
};
/** Absent (null) cache bucket contributes 0; a sentinel string invalidates. */
const bucketOrZero = (v: BucketValue): number | null =>
  (v === null ? 0 : typeof v === 'number' ? v : null);

/** §5.3 rhoAnchor, online form (replay recomputes it from the same fields). */
function computeRhoAnchor(row: {
  kind: string;
  usage: { inputTokens: BucketValue; cacheReadTokens: BucketValue; cacheWriteTokens: BucketValue; outputTokens: BucketValue };
  surfaceTokens: number | null;
  surfaceDeltaTokens: number | null;
  toolsTokensNow: number | null;
}): number | null {
  if (row.kind !== 'usage') return null;
  const { inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens } = row.usage;
  // Any sentinel (present-but-nonfinite) or absent input/output → rho
  // undefined (§5.3). Absent cache buckets (null) contribute 0, matching
  // the official guard normalisation; sentinels never fall through to 0.
  const cacheRead = bucketOrZero(cacheReadTokens);
  const cacheWrite = bucketOrZero(cacheWriteTokens);
  if (typeof inputTokens !== 'number' || typeof outputTokens !== 'number'
    || cacheRead === null || cacheWrite === null) return null;
  if (row.surfaceTokens === null || row.surfaceDeltaTokens === null || row.toolsTokensNow === null) return null;
  const usageTotal = inputTokens + cacheRead + cacheWrite + outputTokens;
  const denominator = (row.surfaceTokens - row.surfaceDeltaTokens) + row.toolsTokensNow;
  if (!Number.isFinite(denominator) || denominator <= 0) return null;
  const rho = usageTotal / denominator;
  return Number.isFinite(rho) ? rho : null;
}

describe('S13 anchor probe (Phase 0, §7 sampling face)', () => {
  it('samples anchor fields per pre-step step', async () => {
    const host: HostBundle = await loadHost();
    const estimateMod = await loadHostModule('dsh-token-meter/lib/types/estimate.js');
    const estimateToolsTokens = estimateMod.estimateToolsTokens as (header: any) => number;

    rmSync(probeDir, { recursive: true, force: true });
    mkdirSync(probeDir, { recursive: true });
    writeFileSync(samplesPath, '', 'utf8');

    const stack = await createAgentStack(host, {
      label: 's13-anchor',
      genForCall: (callNo, options) => {
        const tool = TOOL_CALLS.get(callNo);
        if (tool !== undefined) {
          return toolCallStreamWithUsage(options, tool.callId, 'probe_read', tool.args);
        }
        return textStreamWithUsage(options, REPLIES.get(callNo) ?? cnText('default', 600));
      },
    });
    const { ctx, agent } = stack;
    try {
      ctx.tools.register(makeProbeToolDef('probe_read', async () => ({
        pong: cnText('tool-result', 2400),
      })));
      const adapter = new HostAdapter(ctx);
      await adapter.registerProjectionUnit();
      const meter = ctx.tokenMeter as AnyRecord;
      expect(typeof meter?.measure).toBe('function');

      const session = agent.session;
      const samples: AnyRecord[] = [];
      agent.ctx.on('agent/pre-step', async (payload: any, next: any) => {
        // 同相位同步采样（§5.2）：快照与 measure 之间不插入 await。
        const snapResult: SnapshotResult = adapter.getSnapshot(session);
        const t0 = performanceNow();
        const measurement = meter.measure(session) as AnyRecord;
        const measureMs = performanceNow() - t0;

        let toolsTokensNow: number | null = null;
        try {
          const header = typeof session.requestHeader === 'function' ? session.requestHeader() : undefined;
          toolsTokensNow = numOrNull(estimateToolsTokens(header));
        } catch {
          toolsTokensNow = null;
        }

        const snap = (snapResult as { ok?: boolean }).ok === false
          ? null
          : (snapResult as Exclude<SnapshotResult, { ok: false }>);
        const baseline = (measurement?.baseline ?? {}) as AnyRecord;
        const usage = (baseline?.usage ?? null) as AnyRecord | null;
        const usageBuckets: {
          inputTokens: BucketValue; cacheReadTokens: BucketValue;
          cacheWriteTokens: BucketValue; outputTokens: BucketValue;
        } = {
          inputTokens: usage ? bucketOf(usage.inputTokens) : null,
          cacheReadTokens: bucketOf(usage?.cacheReadTokens),
          cacheWriteTokens: bucketOf(usage?.cacheWriteTokens),
          outputTokens: usage ? bucketOf(usage.outputTokens) : null,
        };
        const kind = typeof baseline?.kind === 'string' ? baseline.kind : 'none';
        const surfaceTokens = numOrNull(measurement?.surfaceTokens);
        const surfaceDeltaTokens = numOrNull(measurement?.surfaceDeltaTokens);
        const promptCacheRead = bucketOrZero(usageBuckets.cacheReadTokens);
        const promptCacheWrite = bucketOrZero(usageBuckets.cacheWriteTokens);
        const usagePromptTokens = kind === 'usage'
          && typeof usageBuckets.inputTokens === 'number'
          && promptCacheRead !== null && promptCacheWrite !== null
          ? usageBuckets.inputTokens + promptCacheRead + promptCacheWrite
          : null;
        const row: AnyRecord = {
          step: snap ? snap.counts.modelStepsCompleted + 1 : samples.length + 1,
          turn: payload?.turn ?? null,
          payloadStep: payload?.step ?? null,
          stepTokens: snap ? numOrNull(snap.meter.stepTokens as unknown as number) : null,
          kind,
          totalTokens: numOrNull(measurement?.totalTokens),
          baselineTokens: numOrNull(baseline?.tokens),
          usage: usageBuckets,
          usagePromptTokens,
          surfaceTokens,
          surfaceDeltaTokens,
          toolsTokensNow,
          rhoAnchor: null, // filled below from the same row fields
          logRevision: numOrNull(measurement?.logRevision),
          pressureRatio: numOrNull(adapter.pressureRatio(session) ?? null),
          counts: snap ? { ...snap.counts } : null,
          measureMs,
          seq: numOrNull(session.seq),
        };
        row.rhoAnchor = computeRhoAnchor({
          kind,
          usage: usageBuckets,
          surfaceTokens,
          surfaceDeltaTokens,
          toolsTokensNow,
        });
        samples.push(row);
        appendFileSync(samplesPath, `${JSON.stringify(row)}\n`, 'utf8');
        return next(payload);
      });

      const ask = async (text: string) => {
        agent.followup(host.createUserMessage({
          source: { kind: 'user' }, content: [{ type: 'text', text }],
        }));
        await agent.whenIdle();
      };

      await ask(cnText('t1-user', 3500));
      await ask(codeText('t2-user', 9000));
      await ask(cnText('t3-user', 3500));
      await ask('请调用 probe_read 工具读取探针数据，然后用中文简要说明结果。');
      await ask(cnText('t5-user', 3800));
      await ask(codeText('t6-user', 10000));
      await ask(cnText('t7-user', 3500));
      await ask('再次调用 probe_read 工具读取探针数据，然后用中文简要说明结果。');
      await ask(cnText('t9-user', 3800));
      await ask(codeText('t10-user', 9000));
      await ask(cnText('t11-user', 3500));
      await ask(cnText('t12-user', 3500));
      await ask(codeText('t13-user', 10000));

      // 门5 补测（fix round 1）：在第 15 次调用后、末轮之前落一笔真实
      // compaction 事务（harness appendOurTransaction，真实事件经
      // Session.append 落盘，shadowed 为第 2 个 exchange 的
      // user/message + 紧随的 assistant/message 表面序号对；不碰锚定的
      // 第一条 assistant，避免 baseline 锚点被阴影覆盖）。下一 pre-step
      // 样本的 counts 差分必现 nativeCompressCompleted+1 → §5.5 重锚轮
      // 被真实样本行使，门5 方向可登记。
      let compressLandedAtSample = -1;
      {
        const evts = session.snapshotEvents() as AnyRecord[];
        const userEvents = evts.filter((e) => e.type === 'user/message');
        const secondUser = userEvents[1];
        const shadowedAssistant = evts.find(
          (e) => e.type === 'assistant/message' && typeof e.seq === 'number'
            && typeof secondUser?.seq === 'number' && e.seq > secondUser.seq,
        );
        expect(secondUser, 'second user/message must exist before compress').toBeTruthy();
        expect(shadowedAssistant, 'assistant after second user must exist').toBeTruthy();
        appendOurTransaction(session, host, {
          compactionId: 'a3f1c2d4-5e6b-4c7d-8e9f-0a1b2c3d4e5f',
          shadowedSeqs: [secondUser!.seq, shadowedAssistant!.seq],
          turn: null,
          summaryText: 'anchor probe phase0 summary (compressed exchange 2)',
        });
        compressLandedAtSample = samples.length;
        const snapAfter = adapter.getSnapshot(session);
        const countsAfter = (snapAfter as { ok?: boolean }).ok === false
          ? null
          : (snapAfter as Exclude<SnapshotResult, { ok: false }>).counts;
        expect(countsAfter?.nativeCompressCompleted ?? 0).toBeGreaterThanOrEqual(1);
      }

      await ask(cnText('t14-user', 3800));

      // 末尾导出会话日志 usage 序列（真值配对面；对账报告锚点配对法）。
      const events = session.snapshotEvents() as AnyRecord[];
      const assistantEvents = events.filter((e) => e.type === 'assistant/message');
      const usageSequence = assistantEvents.map((e) => ({
        seq: numOrNull(e.seq),
        turn: numOrNull(e.data?.turn),
        step: numOrNull(e.data?.step),
        usage: (e.data?.usage ?? e.data?.message?.usage ?? null) as AnyRecord | null,
      }));
      writeFileSync(usagePath, `${JSON.stringify(usageSequence, null, 2)}\n`, 'utf8');

      const fileRows = (readFileSync(samplesPath, 'utf8') as unknown as string)
        .split('\n')
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as AnyRecord);
      const finalSnapResult = adapter.getSnapshot(session);
      const finalSnap = (finalSnapResult as { ok?: boolean }).ok === false
        ? null
        : (finalSnapResult as Exclude<SnapshotResult, { ok: false }>);
      const kinds = samples.map((r) => String(r.kind));

      // §7 Step2 契约：行数与模型步数一致、字段无缺键。
      expect(fileRows.length).toBe(samples.length);
      expect(samples.length).toBe(stack.calls.length);
      expect(finalSnap?.counts.modelStepsCompleted).toBe(samples.length);
      for (const row of fileRows) {
        for (const field of REQUIRED_FIELDS) {
          expect(Object.prototype.hasOwnProperty.call(row, field), `row missing ${field}`).toBe(true);
        }
        expect(Number.isFinite(row.measureMs)).toBe(true);
        expect(row.counts).not.toBeNull();
      }
      // Controller ruling 2 取证核心：真实 agent-loop 结算必须能产出
      // kind='usage' 锚（guard 由真实 TokenMeter 求值）。恒 estimated
      // 即 BLOCKED 证据——此处如实红，不绕路伪造 measure 样本。
      expect(kinds).toContain('usage');
      // 真值面导出完整性：每步一次 assistant usage 且输入桶为正。
      expect(usageSequence.length).toBe(samples.length);
      for (const entry of usageSequence) {
        expect(entry.usage).not.toBeNull();
        expect(numOrNull(entry.usage?.inputTokens)).toBeGreaterThan(0);
      }
      // logRevision 单调不减（A 分支守卫的前提面）。
      for (let i = 1; i < fileRows.length; i += 1) {
        expect(fileRows[i]!.logRevision).toBeGreaterThanOrEqual(fileRows[i - 1]!.logRevision);
      }
      // 门5 取证：compress 落盘后至少一个真实样本行的 counts 差分含
      // nativeCompressCompleted（§5.5 重锚轮的真实行使面，非注入）。
      expect(compressLandedAtSample).toBeGreaterThanOrEqual(0);
      expect(compressLandedAtSample).toBeLessThan(samples.length);
      const postCompressRows = fileRows.slice(compressLandedAtSample);
      expect(postCompressRows.some(
        (r) => (r.counts?.nativeCompressCompleted ?? 0) >= 1,
      )).toBe(true);
    } finally {
      await stack.dispose();
    }
  }, 120_000);
});
