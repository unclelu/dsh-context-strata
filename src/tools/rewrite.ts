/**
 * `context_rewrite` 工具编排（检查点生命周期：rewrite 面）。
 *
 * 编排形态镜像 `context_retire`（同源助手：`origin-texts.ts` 原文面解析、
 * `append-inputs.ts` 落盘转换、错误码 `LIFECYCLE_INTERNAL_ERROR`/
 * `INVALID_ITEMS` 单源于 `lifecycle-execute.ts`，`retire.ts` 再导出；
 * 编排单实现同在该文件，本文件只剩声明面与一行委托）。与 retire 的三处差异：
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
import type { LifecycleToolValue } from '../core/lifecycle.js';
import type { StrataTransactionKind } from '../core/types.js';
import type { SessionRuntimeStore } from '../runtime.js';
import { executeLifecycleTool } from './lifecycle-execute.js';
import type { RetireAdapter } from './retire.js';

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

/** `context_rewrite` 工具定义（宿主 ToolDefinition 契约：output 必填声明）。 */
export function createContextRewriteTool(deps: ContextRewriteDeps) {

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
      return executeLifecycleTool(
        {
          toolName: CONTEXT_REWRITE_TOOL_NAME,
          planTool: 'rewrite',
          invalidItemsDetail: 'args.items must be a non-empty array of {block, summary, expectSeq?}',
          resolveTexts: 'always',
        },
        deps,
        args,
        exec,
      );
    },
  };
}
