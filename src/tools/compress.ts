/**
 * `context_compress` 工具编排（设计 §8.1/§8.5/§9/§16；Task 8 落地）。
 *
 * 入口层职责（§4.1 P10：只分发与翻译错误码，判断全在 core）：一份快照
 * （adapter `getSnapshot('step')`）→ `runGates` 门管线 → 纯 `buildTransactions`
 * 倒序构建 → 本文件作**入口层转换点**把检查点载荷组装成宿主
 * `createUserMessage`（§4.2 M-8：宿主类型只许出现于入口/适配边界）→ adapter
 * `appendBatch` 一次整批落盘（宿主整批校验，失败零事件自然回滚）。任一区间
 * 被拒整批零落盘；落盘后重取一份快照，把检查点 seq 映射回新块号供回执。
 *
 * 并发：exclusive（不声明 `isConcurrencySafe`，§8 首段）——同一压缩批内第二
 * 调用与第一批同批串行后必然面对已替换的块表，由 G8 以 `STALE_REF` + 新鲜块表
 * 拒绝（预期回执形态，§8.1）。注册走 `ctx.tools.register(tool)` 无条件出口
 * （恒放行：子会话同权，结构修复定案；0.3.0-rc.1 起不再有 `when` 条件激活）。
 * PTC 子调用入口翻译归 Task 10，本文件不做。
 *
 * 错误通道（§4.1 硬规则 3；Task 8 定案）：
 * - `runGates` 的 failures 与 warnings 原样透出（warnings 成功/失败两侧都在）；
 *   `TxBuildError` 按其 code/retryable 透传（NO_ROUTE/INVALID_RANGE），不吞；
 * - adapter 结构化失败（取快照/落盘锁门）按码透传；
 * - M-7 前置条件：非 G1 门在损坏快照上抛错会穿透 `runGates`（gates.ts 头注登记），
 *   本入口整体 try/catch 捕获后映射 `COMPRESS_INTERNAL_ERROR`（retryable=false，
 *   detail 带原始错误信息）——裸异常永不越工具边界，也不被当成功。登记报告供
 *   设计 §8.5 回填错误码表。
 *
 * 基线写回不在本层（Task 5 契约）：成功落盘后投影 `counts.compressCompleted`
 * 递增，下个 pre-step 由入口游标差分消费并重置基线（scheduler decide 第 2 步）。
 * 本层只读 runtime 的冻结配置选门，不写 runtime。
 *
 * id 铸造唯一出口（controller 裁决）：编排层绑定 adapter
 * `mintStrataCompactionId` 注入纯构建器（deps 未给工厂时默认绑定至它）；
 * txbuilder 本身零熵零铸造。
 */
import { CompactionId, compactCheckpointSource } from '@deepseek-ai/dsh-compaction';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import type { PluginConfig } from '../config.js';
import {
  G6_FLOOR_RATE,
  MIN_SUMMARY_CHARS,
  resolveRange,
  runGates,
  summaryFloorChars,
  type GateWarning,
} from '../core/gates.js';
import { rangeIdentity } from '../core/identity.js';
import { TxBuildError, buildTransactions, formatHistoryRefs, type TransactionPayload } from '../core/txbuilder.js';
import type {
  CompressRangeInput,
  HistoryBlockId,
  Snapshot,
  SurfaceBlockId,
} from '../core/types.js';
import {
  SELECTOR_PRUNER_PRESENT_CODE,
  SELECTOR_PRUNER_TOOL_NAME,
  isGateFailure,
  mintStrataCompactionId,
  type AppendInput,
  type AppendResult,
  type SnapshotResult,
} from '../host/adapter.js';
import type { SessionRuntimeStore } from '../runtime.js';

export const CONTEXT_COMPRESS_TOOL_NAME = 'context_compress';

/** M-7 入口兜底错误码（Task 8 定案：门内穿透异常 → 此码，retryable=false，见文件头）。 */
export const COMPRESS_INTERNAL_ERROR_CODE = 'COMPRESS_INTERNAL_ERROR';

/**
 * 编排层对 adapter 的最小结构面（HostAdapter 为实现；单测以 stub 替身）。
 * `getSnapshot`/`appendBatch` 返回 adapter 结构化回执；`isSelectorPrunerPresent`
 * 是 §16 只读检测面。
 */
export interface ContextCompressAdapter {
  getSnapshot(session: any, agent?: any, intent?: 'step' | 'calibrate'): SnapshotResult;
  appendBatch(session: any, inputs: readonly AppendInput[]): AppendResult;
  isSelectorPrunerPresent(session?: any): boolean;
}

export interface ContextCompressDeps {
  adapter: ContextCompressAdapter;
  store: SessionRuntimeStore;
  config: PluginConfig;
  /** compactionId 工厂（默认绑定 adapter 唯一铸造出口 `mintStrataCompactionId`）。 */
  mintCompactionId?: () => string;
}

/** 成功回执的单区间结算（按 rangeIndex 升序排列）。 */
export interface CompressRangeReceipt {
  rangeIndex: number;
  compactionId: string;
  /** 落盘后检查点所在的新 surface 块号；落盘后快照不可得时 null（不推翻成功）。 */
  newBlockId: SurfaceBlockId | null;
  grossTokens: number;
  netTokens: number;
  summaryTokens: number;
  shadowedTokenCount: number;
  /** 该检查点所压原文的 history 块精确集合（与检查点索引行同源同值）。 */
  historyRefs: HistoryBlockId[];
  /** 入参摘要 trim 后长度（非字符串按 0，与门侧同口径）。 */
  summaryChars: number;
  /** 该区间摘要下限（字符）= `summaryFloorChars(grossTokens)`，与门判定同源。 */
  summaryFloorChars: number;
  /**
   * 被压块的身份三元组（B4）：`b5(seq 18..20, assistant, 2682 tokens)`，稀疏块为
   * `b5(seq [18,20], …)`，多块为 `b5..b9(span 18..40 nodes=5, 11711 tokens, 5 blocks)`。
   * 与 `newBlockId` 并存——新块号是「下步重新看表」的句柄，身份是「压的是哪块」的可核对证据。
   */
  identity: string;
  /** 被压块的原 surface 块号清单（surface 序，回执校验用）。 */
  compressedBlockIds: SurfaceBlockId[];
}

/** 结构化失败回执单元（门失败原样透出 GateResult；附加 gate/rangeIndex）。 */
export interface CompressFailureReceipt {
  rangeIndex?: number;
  gate?: string;
  code: string;
  detail: string;
  retryable: boolean;
}

/**
 * compress 工具回执值（恒含 ok/text/visible/warnings；成功带 results 按区间升序，
 * 门拒带 failures[] 全报，单点失败带顶层 code/detail/retryable）。
 * `warnings` 双侧恒在（成功透出摘要警告、失败不丢弃），缺省空数组。
 */
export interface ContextCompressValue {
  ok: boolean;
  text: string;
  visible: boolean;
  code?: string;
  detail?: string;
  retryable?: boolean;
  failures?: CompressFailureReceipt[];
  warnings: GateWarning[];
  results?: CompressRangeReceipt[];
}

function formatWarnings(warnings: readonly GateWarning[]): string {
  if (warnings.length === 0) return '';
  const lines = warnings.map(
    (w) => `warning range ${w.rangeIndex} ${w.gate} ${w.code}: ${w.detail}`,
  );
  return `\n${lines.join('\n')}`;
}

function formatFailures(failures: readonly CompressFailureReceipt[]): string {
  if (failures.length === 0) return '';
  const lines = failures.map((f) => {
    const where = f.rangeIndex !== undefined
      ? `range ${f.rangeIndex}${f.gate !== undefined ? ` ${f.gate}` : ''}`
      : 'batch';
    return `- ${where} ${f.code}: ${f.detail} (retryable=${f.retryable})`;
  });
  return `\n${lines.join('\n')}`;
}

function failureValue(opts: {
  code?: string;
  detail?: string;
  retryable?: boolean;
  visible?: boolean;
  failures?: CompressFailureReceipt[];
  warnings?: GateWarning[];
  text?: string;
}): ContextCompressValue {
  const warnings = opts.warnings ?? [];
  const failures = opts.failures ?? [];
  const head = opts.code !== undefined
    ? `${CONTEXT_COMPRESS_TOOL_NAME} rejected: ${opts.code}${opts.detail !== undefined ? ` (${opts.detail})` : ''}`
    : `${CONTEXT_COMPRESS_TOOL_NAME} rejected (gate failures below)`;
  return {
    ok: false,
    text: (opts.text ?? head) + formatFailures(failures) + formatWarnings(warnings),
    visible: opts.visible ?? true,
    ...(opts.code !== undefined ? { code: opts.code } : {}),
    ...(opts.detail !== undefined ? { detail: opts.detail } : {}),
    ...(opts.retryable !== undefined ? { retryable: opts.retryable } : {}),
    ...(failures.length > 0 ? { failures } : {}),
    warnings,
  };
}

/** 入参形态校验：ranges 须为非空数组且每项为对象（字段级合法性归 gates）。 */
function parseRanges(args: unknown): CompressRangeInput[] | null {
  if (args === null || typeof args !== 'object') return null;
  const ranges = (args as { ranges?: unknown }).ranges;
  if (!Array.isArray(ranges) || ranges.length === 0) return null;
  for (const item of ranges) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return null;
  }
  return ranges as CompressRangeInput[];
}

/**
 * 入口层转换点（§4.2 M-8）：纯载荷 → 宿主 append 元组序列。
 * 每区间四连：start/summary 原样载荷；检查点经 `createUserMessage` 组装
 * （source = `compactCheckpointSource(CompactionId(id))`，content 为独立拷贝防
 * 深冻结污染）；intent 载 surfaceOp replace + sourceEventSeqs（shadowed-only，
 * txbuilder 定案）。summary 的 content 同样拷贝，与检查点 content 不同引用。
 */
function toAppendInputs(payloads: readonly TransactionPayload[]): AppendInput[] {
  const inputs: AppendInput[] = [];
  for (const p of payloads) {
    const { start, summary, checkpoint, end } = p.events;
    inputs.push(['compaction/start', { compactionId: start.compactionId, turn: start.turn }]);
    inputs.push(['compaction/summary', {
      compactionId: summary.compactionId,
      summary: summary.summary.map((b) => ({ type: b.type, text: b.text })),
      shadowedRange: { start: summary.shadowedRange.start, end: summary.shadowedRange.end },
      shadowedSeqs: [...summary.shadowedSeqs],
      shadowedTokenCount: summary.shadowedTokenCount,
      provider: summary.provider,
      model: summary.model,
    }]);
    const message = createUserMessage({
      content: checkpoint.content.map((b) => ({ type: b.type, text: b.text })),
      source: compactCheckpointSource(CompactionId(p.compactionId)),
    });
    inputs.push(['user/message', message, {
      surfaceOp: { op: checkpoint.surfaceOp.op, startSeq: checkpoint.surfaceOp.startSeq, endSeq: checkpoint.surfaceOp.endSeq },
      sourceEventSeqs: [...checkpoint.sourceEventSeqs],
    }]);
    inputs.push(['compaction/end', { compactionId: end.compactionId, turn: end.turn }]);
  }
  return inputs;
}

/** 落盘后新块号：按检查点 seq 在新快照中定位其所在 surface 块；找不到 → null。 */
function findNewBlockId(post: Snapshot, checkpointSeq: number): SurfaceBlockId | null {
  const block = post.surfaceBlocks.find((b) => b.seqs.includes(checkpointSeq));
  return block !== undefined ? block.id : null;
}

/** `context_compress` 工具定义（宿主 ToolDefinition 契约：output 必填声明）。 */
export function createContextCompressTool(deps: ContextCompressDeps) {
  const { adapter, store, config } = deps;
  const mintCompactionId = deps.mintCompactionId ?? mintStrataCompactionId;

  return {
    name: CONTEXT_COMPRESS_TOOL_NAME,
    description:
      'Persist one or more compression ranges in a single batched transaction set: '
      + 'give surface blocks (bN) from the current context_status block table plus a '
      + 'self-written summary per range (optional topic becomes a title line). Any '
      + 'rejected range rejects the whole batch (no partial writes). Successful '
      + 'results include the history block ids each checkpoint replaced (historyRefs). '
      + 'Exclusive: one call per turn — after a call, re-check context_status for '
      + 'fresh block numbers. Every block referenced in a rejection is echoed with its '
      + 'identity (bN + node seqs + kind + tokens), together with any legal sub-ranges inside '
      + 'the request, because bN is a positional handle that moves as the surface changes. '
      + 'Pass expectSeq to verify that a remembered node seq really falls inside the range '
      + '(a miss reports RANGE_IDENTITY_MISMATCH with the resolved identities); '
      + 'pass force:true to compress recent (soft-protected) blocks — standing blocks and the '
      + 'latest checkpoint can never be forced (HARD_PROTECTED).'
      + ` Summary length floor scales with range size: at least max(${MIN_SUMMARY_CHARS}, ~${G6_FLOOR_RATE * 100}% of source chars) — e.g. an 80,000-token range needs >=${summaryFloorChars(80000)} chars; shorter summaries near the floor are accepted with a warning.`,
    parameters: {
      type: 'object',
      properties: {
        ranges: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              fromBlock: { type: 'string' },
              toBlock: { type: 'string' },
              topic: { type: 'string' },
              summary: { type: 'string' },
              expectSeq: {
                type: 'integer',
                description:
                  'Optional identity check: a node seq — the event seq of a surface node '
                  + 'inside the requested blocks — you believe must fall inside this range. '
                  + 'Node seqs are sparse: tool/call, step/* and job/* events are not block '
                  + 'nodes even when their seq numbers lie between a block\'s first and last '
                  + 'node seq. If no resolved block owns it, the call is rejected with '
                  + 'RANGE_IDENTITY_MISMATCH listing the blocks actually resolved — use this '
                  + 'when the block table moved since you noted bN.',
              },
              force: {
                type: 'boolean',
                description:
                  'Pass true to compress a block that is still inside the protected tail '
                  + 'window (the most recent blocks). Hard protection (standing blocks, the '
                  + 'latest checkpoint) can never be forced. Forcing means the content leaves '
                  + 'the surface and is afterwards only retrievable by history id (hN).',
              },
            },
            required: ['fromBlock', 'toBlock', 'summary'],
            additionalProperties: false,
          },
        },
      },
      required: ['ranges'],
      additionalProperties: false,
    },
    // exclusive 语义（§8 首段）：刻意不声明 isConcurrencySafe（宿主缺省即串行排斥），
    // 与同批第二调用必然面对已替换块表、由 G8 拒绝的预期行为对齐。
    output: {
      schema: {
        type: 'object',
        properties: {
          text: { type: 'string' },
          visible: { type: 'boolean' },
          ok: { type: 'boolean' },
          code: { type: 'string' },
          detail: { type: 'string' },
          retryable: { type: 'boolean' },
          warnings: { type: 'array' },
          failures: { type: 'array' },
          results: { type: 'array' },
        },
        required: ['text', 'visible', 'ok', 'warnings'],
        additionalProperties: true,
      },
      render: (_args: unknown, value: ContextCompressValue) => [
        { type: 'text', text: value.text },
      ],
    },
    async execute(args: unknown, exec: any): Promise<ContextCompressValue> {
      const session = (exec?.agent?.session ?? exec?.session) as any;
      if (session === undefined || session === null) {
        return failureValue({
          code: 'NO_SESSION',
          detail: 'no session in execution context',
          retryable: false,
          text: `${CONTEXT_COMPRESS_TOOL_NAME} unavailable: no session in execution context`,
        });
      }

      let warnings: GateWarning[] = [];
      try {
        // §16 定案（拒执行提示）：选择器 pruner 在场时落盘前、取快照前拒执行——
        // 两次压缩叠加伤害质量。检测面在 adapter（工具声明集枚举），本层只翻译码。
        if (adapter.isSelectorPrunerPresent(session)) {
          const detail = `selector pruner tool '${SELECTOR_PRUNER_TOOL_NAME}' (dsh-context-compression-improved) is installed; `
            + 'co-installing it with context_compress would double-compress and harm quality. '
            + 'Uninstall the improved plugin to use context_compress.';
          return failureValue({
            code: SELECTOR_PRUNER_PRESENT_CODE,
            detail,
            retryable: false,
          });
        }

        // 一份快照走到底（§4.1 硬规则 1）：step 意图同时供门、构建与回执块表基线
        const snapshotResult = adapter.getSnapshot(session, exec?.agent, 'step');
        if (isGateFailure(snapshotResult)) {
          return failureValue({
            code: snapshotResult.code,
            detail: snapshotResult.detail,
            retryable: snapshotResult.retryable,
          });
        }
        const snapshot = snapshotResult;

        const ranges = parseRanges(args);
        if (ranges === null) {
          return failureValue({
            code: 'INVALID_RANGES',
            detail: 'args.ranges must be a non-empty array of {fromBlock, toBlock, topic?, summary}',
            retryable: true,
          });
        }

        // 门配置取 runtime 冻结快照（status 先例）；无 runtime 时以当次计量新建
        const sessionId = String(session.id);
        const runtime = store.get(sessionId)
          ?? store.getOrCreate(sessionId, config, snapshot.meter.stepTokens, snapshot.counts.modelStepsCompleted);
        const effectiveConfig = runtime.configSnapshot ?? config;

        const gateResult = runGates(snapshot, ranges, effectiveConfig);
        warnings = gateResult.warnings;
        if (!gateResult.ok) {
          return failureValue({
            failures: gateResult.failures.map((f) => ({
              rangeIndex: f.rangeIndex,
              gate: f.gate,
              code: f.result.code,
              detail: f.result.detail,
              retryable: f.result.retryable,
            })),
            warnings,
          });
        }

        // 纯构建（倒序落盘序；route 双缺失在此抛 NO_ROUTE，由下方 catch 按码透传）
        const payloads = buildTransactions(snapshot, ranges, { mintCompactionId });

        // 一次 appendBatch 整批落盘（宿主整批校验：失败零事件 = 天然回滚）
        const appendResult = adapter.appendBatch(session, toAppendInputs(payloads));
        if (!appendResult.ok) {
          return failureValue({
            code: appendResult.code,
            detail: appendResult.detail,
            retryable: appendResult.retryable,
            warnings,
          });
        }

        // 落盘后重取快照定位新块号：取快照失败/找不到/畸形快照定位抛错都只
        // 降级该区间新块号为 null，不推翻已落盘成功（不穿透到外层 M-7 兜底）
        let post: Snapshot | undefined;
        try {
          const postResult = adapter.getSnapshot(session, exec?.agent, 'step');
          if (!isGateFailure(postResult)) post = postResult;
        } catch {
          post = undefined;
        }
        const safeNewBlockId = (checkpointSeq: number | undefined): SurfaceBlockId | null => {
          if (post === undefined || checkpointSeq === undefined) return null;
          try {
            return findNewBlockId(post, checkpointSeq);
          } catch {
            return null;
          }
        };
        const results: CompressRangeReceipt[] = payloads
          .map((p, i) => {
            const checkpointSeq = appendResult.seqs[i * 4 + 2];
            const inputRange = ranges[p.rangeIndex];
            const compressedBlocks = inputRange !== undefined
              ? resolveRange(snapshot, inputRange).blocks
              : [];
            const inputSummary = inputRange?.summary;
            return {
              rangeIndex: p.rangeIndex,
              compactionId: p.compactionId,
              newBlockId: safeNewBlockId(checkpointSeq),
              grossTokens: p.grossTokens,
              netTokens: p.netTokens,
              summaryTokens: p.summaryTokens,
              shadowedTokenCount: p.shadowedTokenCount,
              historyRefs: [...p.historyBlockIds],
              summaryChars: typeof inputSummary === 'string' ? inputSummary.trim().length : 0,
              summaryFloorChars: summaryFloorChars(p.grossTokens),
              identity: rangeIdentity(compressedBlocks),
              compressedBlockIds: compressedBlocks.map((b) => b.id),
            };
          })
          .sort((a, b) => a.rangeIndex - b.rangeIndex);

        const lines = results.map((r) => {
          const base = `range ${r.rangeIndex} -> ${r.newBlockId ?? '(unknown block)'} compaction ${r.compactionId} gross ${r.grossTokens} net ${r.netTokens}`;
          const refs = formatHistoryRefs(r.historyRefs);
          const compressed = ` · compressed ${r.identity}`;
          return (refs.length > 0 ? `${base} originals ${refs}` : base) + compressed;
        });
        return {
          ok: true,
          text: `${CONTEXT_COMPRESS_TOOL_NAME} ok: ${lines.join('; ')}` + formatWarnings(warnings),
          visible: true,
          warnings,
          results,
        };
      } catch (err) {
        // TxBuildError 按码透传（NO_ROUTE 等结构化拒绝不吞成内部错误）
        if (err instanceof TxBuildError) {
          return failureValue({
            code: err.code,
            detail: err.message,
            retryable: err.retryable,
            warnings,
          });
        }
        // M-7 兜底：非 G1 门穿透异常（或编排任何意外）→ 结构化内部错误回执
        const detail = err instanceof Error ? err.message : String(err);
        return failureValue({
          code: COMPRESS_INTERNAL_ERROR_CODE,
          detail,
          retryable: false,
          warnings,
        });
      }
    },
  };
}
