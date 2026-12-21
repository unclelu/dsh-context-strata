/**
 * `context_rewrite` 工具编排（检查点生命周期：rewrite 面）。
 *
 * 编排形态镜像 `context_retire`（同源助手：`origin-texts.ts` 原文面解析、
 * `append-inputs.ts` 落盘转换、错误码 `LIFECYCLE_INTERNAL_ERROR`/
 * `INVALID_ITEMS` 单源于 `retire.ts`）。与 retire 的三处差异：
 * 1. **恒先解析**（顺序契约）：rewrite 批必含文本需求——结构层之后
 *    无条件先以覆盖快照解析原文面（adapter `getOriginTexts` 在最终快照
 *    之前），再取最终快照；解析不可得（undefined）不整调用拒，规划层逐项
 *    `INDEX_REBUILDING`（资格/身份类失败仍先于原文需求判定）。
 * 2. 规划路由 `options.tool: 'rewrite'`：项内 `action` 缺省即 rewrite，
 *    混入 `retire`/`restore` 判 `INVALID_ITEM`（lifecycle.ts 路由面）。
 * 3. 入参面为 `{block, summary, expectSeq?}`（无 action 语义面）：`summary`
 *    非字符串/缺失/trim 空由规划层逐项 `EMPTY_SUMMARY`（非结构层）。
 *
 * 其余纪律与 retire 同款：最终快照之后零 await（规划/构建/
 * 落盘同步直落）；applied 非空时一次 `appendBatch` 整批落盘；落盘后重取
 * 快照按 `seqs[i*4+2]` 定位新块号（失败降级 null 不推翻成功）；逐项部分
 * 成功，整调用 `ok` 仅当 failures 为空；摘要下限警告带放行时警告进回执
 * 顶层 `warnings` 且文本附警告行（`formatWarnings` 同形）。
 *
 * 并发：exclusive（不声明 `isConcurrencySafe`）。注册走
 * `ctx.tools.register` 无条件出口（与 retire 及四既有工具同）。
 *
 * 错误通道与 retire 完全同构：adapter 结构化失败按码透传顶层三列恒空；
 * `TxBuildError` 按码透传；编排意外 → `LIFECYCLE_INTERNAL_ERROR`
 * （retryable=false）；`NO_SESSION`/`SELECTOR_PRUNER_PRESENT` 同码同口径。
 * 基线写回机制同 retire（投影计数差分消费，调度器零改动）。
 */
import type { PluginConfig } from '../config.js';
import type { GateWarning } from '../core/gates.js';
import { blockIdentity } from '../core/identity.js';
import {
  planLifecycle,
  type LifecycleItemReceipt,
  type LifecycleRawItem,
  type LifecycleToolValue,
} from '../core/lifecycle.js';
import {
  TxBuildError,
  buildLifecycleTransactions,
  formatHistoryRefs,
} from '../core/txbuilder.js';
import type {
  Snapshot,
  StrataTransactionKind,
  SurfaceBlockId,
} from '../core/types.js';
import {
  COMPRESSION_DISABLED_CODE,
  SELECTOR_PRUNER_PRESENT_CODE,
  SELECTOR_PRUNER_TOOL_NAME,
  isGateFailure,
  mintStrataCompactionId,
  type AppendResult,
  type SnapshotResult,
} from '../host/adapter.js';
import type { SessionRuntimeStore } from '../runtime.js';
import { findNewBlockId, toAppendInputs } from './append-inputs.js';
import { resolveOriginTexts } from './origin-texts.js';
import {
  INVALID_ITEMS_CODE,
  LIFECYCLE_INTERNAL_ERROR_CODE,
  type RetireAdapter,
} from './retire.js';

export const CONTEXT_REWRITE_TOOL_NAME = 'context_rewrite';

/** 编排层对 adapter 的最小结构面（与 retire 同形：`RetireAdapter` 单源）。 */
export type RewriteAdapter = RetireAdapter;

export interface ContextRewriteDeps {
  adapter: RewriteAdapter;
  store: SessionRuntimeStore;
  /** 与其他工具同形的冻结配置面（本工具规划层不读门配置；保留以统一注入形状）。 */
  config: PluginConfig;
  /** compactionId 工厂（默认绑定 adapter 唯一铸造出口 `mintStrataCompactionId`）。 */
  mintCompactionId?: (kind?: StrataTransactionKind) => string;
  /** 压缩总开关实时读（装配注入）：缺省不门控；false 时 NO_SESSION 后定序拒绝。 */
  isCompressionEnabled?: () => boolean;
  /** 仅在本次日志整批写入成功返回后调用的索引提示；不得改变工具回执。 */
  onPersisted?: (sessionId: string) => void;
}

/** 工具返回值形状（两工具同构，定型于 core/lifecycle）。 */
export type ContextRewriteValue = LifecycleToolValue;

/** 结构层解析：args 须为对象、items 须为非空数组且每项为普通对象（字段值归规划层）。 */
function parseItems(args: unknown): LifecycleRawItem[] | null {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return null;
  const items = (args as { items?: unknown }).items;
  if (!Array.isArray(items) || items.length === 0) return null;
  for (const item of items) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return null;
  }
  return items as LifecycleRawItem[];
}

function formatWarnings(warnings: readonly GateWarning[]): string {
  if (warnings.length === 0) return '';
  const lines = warnings.map(
    (w) => `warning item ${w.rangeIndex} ${w.gate} ${w.code}: ${w.detail}`,
  );
  return `\n${lines.join('\n')}`;
}

/** 整调用级失败回执：三列恒空、顶层 code/detail/retryable 代之。 */
function failureValue(opts: {
  code: string;
  detail: string;
  retryable: boolean;
  warnings?: GateWarning[];
  text?: string;
}): ContextRewriteValue {
  const warnings = opts.warnings ?? [];
  const head = opts.text ?? `${CONTEXT_REWRITE_TOOL_NAME} rejected: ${opts.code} (${opts.detail})`;
  return {
    ok: false,
    text: head + formatWarnings(warnings),
    visible: true,
    code: opts.code,
    detail: opts.detail,
    retryable: opts.retryable,
    warnings,
    results: [],
    noops: [],
    failures: [],
  };
}

/** 三列同信息量文本行：归并后按入参序逐行，applied 镜像 compress 行式。 */
function assembleLines(
  results: readonly LifecycleItemReceipt[],
  noops: LifecycleToolValue['noops'],
  failures: LifecycleToolValue['failures'],
): string[] {
  const lines: Array<{ itemIndex: number; line: string }> = [];
  for (const r of results) {
    const base = `item ${r.itemIndex} -> ${r.newBlockId ?? '(unknown block)'} compaction ${r.compactionId} gross ${r.grossTokens} net ${r.netTokens}`;
    const refs = formatHistoryRefs(r.historyRefs);
    const line = (refs.length > 0 ? `${base} originals ${refs}` : base) + ` · ${r.identity}`;
    lines.push({ itemIndex: r.itemIndex, line });
  }
  for (const n of noops) {
    lines.push({ itemIndex: n.itemIndex, line: `item ${n.itemIndex} noop ${n.code}: ${n.reason}` });
  }
  for (const f of failures) {
    lines.push({ itemIndex: f.itemIndex, line: `- item ${f.itemIndex} ${f.code}: ${f.detail} (retryable=${f.retryable})` });
  }
  lines.sort((a, b) => a.itemIndex - b.itemIndex);
  return lines.map((l) => l.line);
}

/** `context_rewrite` 工具定义（宿主 ToolDefinition 契约：output 必填声明）。 */
export function createContextRewriteTool(deps: ContextRewriteDeps) {
  const { adapter, store } = deps;
  const mintCompactionId = deps.mintCompactionId ?? mintStrataCompactionId;

  return {
    name: CONTEXT_REWRITE_TOOL_NAME,
    description:
      'Replace the summary text of already-compressed checkpoints with your own '
      + 'shorter text, in one batched call. Each item targets ONE non-retired '
      + 'checkpoint surface block and swaps its summary for the given text verbatim — the original context '
      + 'is NOT re-compressed, and the retrieval index line is regenerated '
      + 'automatically. The new text must be strictly shorter than the current '
      + 'summary (index line ignored) and at least the summary floor: near-floor '
      + 'and longer-than-source estimates are accepted with a warning, below-floor '
      + 'is rejected. Per-item verdicts never poison the batch and the call '
      + 'reports ok only when nothing failed: identical text is a noop '
      + '(UNCHANGED); empty or non-string text fails EMPTY_SUMMARY; text not '
      + 'shorter than the current summary fails REWRITE_NOT_SHORTER '
      + '(the latest checkpoint stays as-is for context_compress until it is no longer the latest); too-short text fails '
      + 'SUMMARY_BELOW_FLOOR; retired blocks fail IS_RETIRED (restore first via '
      + 'context_retire tactic "restore"); non-checkpoint blocks fail '
      + 'NOT_CHECKPOINT (use context_compress for ordinary blocks); while the '
      + 'origin index is rebuilding, items fail INDEX_REBUILDING (retry '
      + 'shortly). The previous version is NOT linked from the new index line — '
      + 'locate its history block with context_search by a content fragment and '
      + 'read it back by hN (originals are never deleted; unlike '
      + 'context_compress one-hop index, the pre-rewrite summary is reachable '
      + 'only via context_search). '
      + 'This is checkpoint maintenance, not part of the normal reminder flow. Block numbers are positional handles; '
      + 'use a current bN you already have and pass expectSeq (a node seq of the target block) '
      + 'when unsure the table has not moved. A stale reference is rejected with a fresh block table. '
      + 'This tool is exclusive (calls do not run concurrently); batch all items you are submitting into one call.',
    parameters: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              block: { type: 'string' },
              summary: {
                type: 'string',
                description:
                  'Replacement summary text: strictly shorter than the current '
                  + 'summary (index line ignored) and at least the summary floor. '
                  + 'Any index line in the submitted text is stripped; a fresh one '
                  + 'is regenerated on landing.',
              },
              expectSeq: {
                type: 'integer',
                description:
                  'Optional identity check: a node seq — the event seq of a surface node '
                  + 'inside the target block — you believe belongs to it. Node seqs are '
                  + 'sparse: tool/call, step/* and job/* events are not block nodes even '
                  + 'when their seq numbers lie between a block\'s first and last node seq. '
                  + 'A miss reports RANGE_IDENTITY_MISMATCH with the block identity — use '
                  + 'this when the block table moved since you noted bN.',
              },
            },
            required: ['block', 'summary'],
            additionalProperties: false,
          },
        },
      },
      required: ['items'],
      additionalProperties: false,
    },
    // exclusive 语义：刻意不声明 isConcurrencySafe（宿主缺省即串行排斥）。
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
          results: { type: 'array' },
          noops: { type: 'array' },
          failures: { type: 'array' },
        },
        required: ['text', 'visible', 'ok', 'warnings', 'results', 'noops', 'failures'],
        additionalProperties: true,
      },
      render: (_args: unknown, value: ContextRewriteValue) => [
        { type: 'text', text: value.text },
      ],
    },
    async execute(args: unknown, exec: any): Promise<ContextRewriteValue> {
      const session = (exec?.agent?.session ?? exec?.session) as any;
      if (session === undefined || session === null) {
        return failureValue({
          code: 'NO_SESSION',
          detail: 'no session in execution context',
          retryable: false,
          text: `${CONTEXT_REWRITE_TOOL_NAME} unavailable: no session in execution context`,
        });
      }

      // 压缩总开关关态拒执行（定序：NO_SESSION 之后、双压检测与取快照之前）：
      // 关态不产生新检查点，增长由 DSH 原生压缩兜底；码取 adapter 单源常量。
      if (deps.isCompressionEnabled?.() === false) {
        return failureValue({
          code: COMPRESSION_DISABLED_CODE,
          detail: 'context compression is disabled by the compression master switch: '
            + 'no new checkpoints will be produced and context growth is handled by DSH native compaction. '
            + 'Do not retry; re-enable it in the context-strata GUI tab.',
          retryable: false,
        });
      }

      let warnings: GateWarning[] = [];
      try {
        // 同装双压拒执行（与 compress/retire 同口径）：选择器 pruner 在场时落盘前、取快照前拒执行。
        if (adapter.isSelectorPrunerPresent(session)) {
          const detail = `selector pruner tool '${SELECTOR_PRUNER_TOOL_NAME}' (dsh-context-compression-improved) is installed; `
            + 'co-installing it with context_rewrite would double-manage checkpoint summaries and harm quality. '
            + 'Uninstall the improved plugin to use context_rewrite.';
          return failureValue({
            code: SELECTOR_PRUNER_PRESENT_CODE,
            detail,
            retryable: false,
          });
        }

        // 结构层（第 1 层）：容器形状非法 → 整调用 INVALID_ITEMS；字段值归规划层逐项判定。
        const items = parseItems(args);
        if (items === null) {
          return failureValue({
            code: INVALID_ITEMS_CODE,
            detail: 'args.items must be a non-empty array of {block, summary, expectSeq?}',
            retryable: true,
          });
        }

        // 原文面前置解析（顺序契约）：rewrite 批恒先解析——先以覆盖快照
        // 解析（adapter getOriginTexts 在最终快照之前），解析不可得（undefined）
        // 不整调用拒，只使合格项逐项 INDEX_REBUILDING（规划层判定）。
        const coverageResult = adapter.getSnapshot(session, exec?.agent, 'step');
        if (isGateFailure(coverageResult)) {
          return failureValue({
            code: coverageResult.code,
            detail: coverageResult.detail,
            retryable: coverageResult.retryable,
          });
        }
        const texts = await resolveOriginTexts(adapter, store, session, coverageResult);

        // 最终快照：其后至落盘零 await（规划/构建/落盘同步直落）。
        const snapshotResult = adapter.getSnapshot(session, exec?.agent, 'step');
        if (isGateFailure(snapshotResult)) {
          return failureValue({
            code: snapshotResult.code,
            detail: snapshotResult.detail,
            retryable: snapshotResult.retryable,
          });
        }
        const snapshot: Snapshot = snapshotResult;

        // 锁检查（整调用拒；与 adapter 落盘锁门同口径的编排前置翻译）。
        if (snapshot.lock.active !== undefined) {
          return failureValue({
            code: 'LOCKED',
            detail: `a compaction transaction (${snapshot.lock.active.compactionId}, started at seq ${snapshot.lock.active.seq}) is in flight; retry shortly`,
            retryable: true,
          });
        }
        if (snapshot.lock.orphanStart !== undefined) {
          return failureValue({
            code: 'ORPHAN_START',
            detail: `an orphaned compaction start (${snapshot.lock.orphanStart.compactionId}, seq ${snapshot.lock.orphanStart.seq}) blocks lifecycle writes; this needs operator attention`,
            retryable: false,
          });
        }

        const plan = planLifecycle(snapshot, items, {
          tool: 'rewrite',
          ...(texts !== undefined ? { texts } : {}),
        });
        warnings = plan.warnings;

        // applied 为空 → 零落盘直出三列回执（不调 appendBatch）。
        if (plan.applied.length === 0) {
          return assembleValue(plan, [], warnings);
        }

        // 纯构建（倒序落盘序；route 双缺失在此抛 NO_ROUTE，由下方 catch 按码透传）
        const payloads = buildLifecycleTransactions(
          snapshot,
          plan.applied.map((p) => ({
            itemIndex: p.itemIndex,
            action: p.action,
            blockId: p.block.id,
            summaryText: p.summaryText,
            checkpointText: p.checkpointText,
            historyBlockIds: p.historyBlockIds,
          })),
          { mintCompactionId },
        );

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
        try { deps.onPersisted?.(String(session.id)); } catch { /* hint never changes a committed receipt */ }

        // 落盘后重取快照定位新块号：取快照失败/找不到都只降级为 null，
        // 不推翻已落盘成功（不穿透到外层入口兜底）。seqs 下标按 payloads
        // 倒序位置 i*4+2（每事务四连、检查点居第三），回映射入参 itemIndex。
        let post: Snapshot | undefined;
        try {
          const postResult = adapter.getSnapshot(session, exec?.agent, 'step');
          if (!isGateFailure(postResult)) post = postResult;
        } catch {
          post = undefined;
        }
        const payloadByItem = new Map(payloads.map((p, i) => [p.rangeIndex, { payload: p, position: i }]));
        const results: LifecycleItemReceipt[] = plan.applied.map((p) => {
          const hit = payloadByItem.get(p.itemIndex)!;
          const checkpointSeq = appendResult.seqs[hit.position * 4 + 2];
          let newBlockId: SurfaceBlockId | null = null;
          if (post !== undefined && checkpointSeq !== undefined) {
            try {
              newBlockId = findNewBlockId(post, checkpointSeq);
            } catch {
              newBlockId = null;
            }
          }
          return {
            itemIndex: p.itemIndex,
            action: p.action,
            blockId: p.block.id,
            outcome: 'applied',
            compactionId: hit.payload.compactionId,
            newBlockId,
            grossTokens: hit.payload.grossTokens,
            summaryTokens: hit.payload.summaryTokens,
            netTokens: hit.payload.netTokens,
            historyRefs: [...hit.payload.historyBlockIds],
            identity: blockIdentity(p.block),
          };
        });

        return assembleValue(plan, results, warnings);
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
        // 入口兜底：编排任何意外 → 结构化内部错误回执（applied 未落盘部分不冒充成功）
        const detail = err instanceof Error ? err.message : String(err);
        return failureValue({
          code: LIFECYCLE_INTERNAL_ERROR_CODE,
          detail,
          retryable: false,
          warnings,
        });
      }
    },
  };

  function assembleValue(
    plan: ReturnType<typeof planLifecycle>,
    results: LifecycleItemReceipt[],
    planWarnings: GateWarning[],
  ): ContextRewriteValue {
    const lines = assembleLines(results, plan.noops, plan.failures);
    const headWord = plan.failures.length === 0 ? 'ok' : 'partial';
    const head = `${CONTEXT_REWRITE_TOOL_NAME} ${headWord}: ${results.length} applied, ${plan.noops.length} noop, ${plan.failures.length} failed`;
    return {
      ok: plan.failures.length === 0,
      text: head + (lines.length > 0 ? `\n${lines.join('\n')}` : '') + formatWarnings(planWarnings),
      visible: true,
      warnings: planWarnings,
      results,
      noops: plan.noops,
      failures: plan.failures,
    };
  }
}
