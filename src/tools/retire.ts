/**
 * `context_retire` 工具编排（检查点生命周期：retire/restore 面）。
 *
 * 入口层职责（与 compress 同分工）：结构层解析（`INVALID_ITEMS` 整调用
 * 拒）→ 含 restore 项时**先解析原文面、后取最终快照**（顺序契约：适配器
 * `getOriginTexts` + runtime 索引覆盖校验，解析助手单源于 `origin-texts.ts`；
 * 解析可能触发 heal 全量重折，必须发生在最终快照之前）→ 最终快照取锁检查
 * （`LOCKED`/`ORPHAN_START` 整调用拒）→ 纯规划 `planLifecycle`（字段级逐项
 * 判定）→ 非空 applied 时 `buildLifecycleTransactions` 倒序构建 →
 * `append-inputs.ts` 共用转换点 → adapter `appendBatch` 一次整批落盘 →
 * 落盘后重取快照定位新块号（失败降级 null 不推翻成功）。**最终快照之后零
 * await**：规划、构建、落盘同步直落（与 compress 的同步纪律同款）。
 *
 * 逐项部分成功：plan 的 failures/noops 不毒化同批 applied 项；
 * 整调用 `ok` 仅当 failures 为空（含全 noop 批次）。纯 retire 批次跳过原文
 * 解析；混合批次中解析不可得只使 restore 项逐项 `INDEX_REBUILDING`，
 * retire 项照常 applied。
 *
 * 并发：exclusive（不声明 `isConcurrencySafe`）——落盘后块表迁移，
 * 下一次调用须以新鲜 `context_status` 块表为准。注册走 `ctx.tools.register`
 * 无条件出口（与四既有工具同）。
 *
 * 错误通道（镜像 compress 口径）：
 * - adapter 结构化失败（取快照/落盘）按码透传顶层（`PROJECTION_*`/
 *   `APPEND_FAILED` 等），三列恒空；
 * - `TxBuildError` 按其 code/retryable 透传（`NO_ROUTE` 等不吞）；
 * - 入口兜底：编排任何意外 → `LIFECYCLE_INTERNAL_ERROR`（retryable=false，
 *   detail 带原始错误信息），裸异常不越工具边界；
 * - `NO_SESSION` / `SELECTOR_PRUNER_PRESENT` 与 compress 复用同码同口径。
 *
 * 基线写回不在本层（与 compress 同契约）：落盘计入投影 `compressCompleted`
 * 后由下个 pre-step 既有差分消费（调度器零改动）。
 *
 * id 铸造唯一出口（同 compress）：deps 未给工厂时默认绑定 adapter
 * `mintStrataCompactionId`；构建器按项 action 传 kind 插种类段。
 * 编排单实现于 `lifecycle-execute.ts`（retire/rewrite 共用，spec 四参合一），
 * 本文件只剩声明面与一行委托。
 */
import type { PluginConfig } from '../config.js';
import type { LifecycleToolValue } from '../core/lifecycle.js';
import type { StrataTransactionKind } from '../core/types.js';
import type { SessionRuntimeStore } from '../runtime.js';
import { executeLifecycleTool, type LifecycleToolAdapter } from './lifecycle-execute.js';

export { INVALID_ITEMS_CODE, LIFECYCLE_INTERNAL_ERROR_CODE } from './lifecycle-execute.js';

export const CONTEXT_RETIRE_TOOL_NAME = 'context_retire';

/**
 * 编排层对 adapter 的最小结构面（HostAdapter 为实现；单测以 stub 替身；
 * 结构面单源于 `lifecycle-execute.ts`，本名继续对外导出）。
 */
export type RetireAdapter = LifecycleToolAdapter;

export interface ContextRetireDeps {
  adapter: RetireAdapter;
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
export type ContextRetireValue = LifecycleToolValue;

/** `context_retire` 工具定义（宿主 ToolDefinition 契约：output 必填声明）。 */
export function createContextRetireTool(deps: ContextRetireDeps) {

  return {
    name: CONTEXT_RETIRE_TOOL_NAME,
    description:
      'Retire or restore already-compressed checkpoints in one batched call. '
      + 'Each item targets ONE checkpoint surface block: action "retire" (default) swaps its summary for a '
      + 'one-line pointer and removes the block from the resident surface — the original '
      + 'text stays in history and can be brought back verbatim later with action '
      + '"restore", or read by history id (hN) from the pointer index line. Targets are '
      + 'limited to checkpoint blocks (the latest checkpoint IS operable here — it does '
      + 'not need the compress surface), and several items may be batched in one call; '
      + 'each item is judged independently (applied/noop/failed columns, no item poisons '
      + 'another), and the call reports ok only when nothing failed. Retired blocks drop '
      + 'out of reminder lists and stay visible (retired) in context_status until restored. '
      + 'This is checkpoint cleanup, not part of the normal reminder flow. Block numbers are positional handles; '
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
              action: {
                type: 'string',
                enum: ['retire', 'restore'],
                description:
                  'Defaults to "retire". "retire" replaces the checkpoint summary with a '
                  + 'pointer and removes the block from the resident surface (originals stay '
                  + 'retrievable by hN). "restore" puts a previously retired checkpoint\'s '
                  + 'original summary text back verbatim.',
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
            required: ['block'],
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
      render: (_args: unknown, value: ContextRetireValue) => [
        { type: 'text', text: value.text },
      ],
    },
    async execute(args: unknown, exec: any): Promise<ContextRetireValue> {
      return executeLifecycleTool(
        {
          toolName: CONTEXT_RETIRE_TOOL_NAME,
          planTool: 'retire',
          invalidItemsDetail: 'args.items must be a non-empty array of {block, action?, expectSeq?}',
          resolveTexts: 'restore-only',
        },
        deps,
        args,
        exec,
      );
    },
  };
}
