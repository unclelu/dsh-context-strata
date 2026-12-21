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
  type AppendInput,
  type AppendResult,
  type SnapshotResult,
} from '../host/adapter.js';
import type { SessionRuntimeStore } from '../runtime.js';
import { findNewBlockId, toAppendInputs } from './append-inputs.js';
import { resolveOriginTexts } from './origin-texts.js';

export const CONTEXT_RETIRE_TOOL_NAME = 'context_retire';

/** 入口兜底错误码（非结构化意外 → 此码，retryable=false，见文件头）。 */
export const LIFECYCLE_INTERNAL_ERROR_CODE = 'LIFECYCLE_INTERNAL_ERROR';

/** 结构层整调用拒码（容器形状非法，retryable=true）。 */
export const INVALID_ITEMS_CODE = 'INVALID_ITEMS';

/**
 * 编排层对 adapter 的最小结构面（HostAdapter 为实现；单测以 stub 替身）。
 * `getOriginTexts` 只读扩面供 restore 原文前置解析。
 */
export interface RetireAdapter {
  getSnapshot(session: any, agent?: any, intent?: 'step' | 'calibrate'): SnapshotResult;
  appendBatch(session: any, inputs: readonly AppendInput[]): AppendResult;
  isSelectorPrunerPresent(session?: any): boolean;
  getOriginTexts(session: any): Promise<ReadonlyMap<number, string> | undefined>;
}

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
}): ContextRetireValue {
  const warnings = opts.warnings ?? [];
  const head = opts.text ?? `${CONTEXT_RETIRE_TOOL_NAME} rejected: ${opts.code} (${opts.detail})`;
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

/** `context_retire` 工具定义（宿主 ToolDefinition 契约：output 必填声明）。 */
export function createContextRetireTool(deps: ContextRetireDeps) {
  const { adapter, store } = deps;
  const mintCompactionId = deps.mintCompactionId ?? mintStrataCompactionId;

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
      const session = (exec?.agent?.session ?? exec?.session) as any;
      if (session === undefined || session === null) {
        return failureValue({
          code: 'NO_SESSION',
          detail: 'no session in execution context',
          retryable: false,
          text: `${CONTEXT_RETIRE_TOOL_NAME} unavailable: no session in execution context`,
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
        // 同装双压拒执行（与 compress 同口径）：选择器 pruner 在场时落盘前、取快照前拒执行。
        if (adapter.isSelectorPrunerPresent(session)) {
          const detail = `selector pruner tool '${SELECTOR_PRUNER_TOOL_NAME}' (dsh-context-compression-improved) is installed; `
            + 'co-installing it with context_retire would double-manage checkpoint summaries and harm quality. '
            + 'Uninstall the improved plugin to use context_retire.';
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
            detail: 'args.items must be a non-empty array of {block, action?, expectSeq?}',
            retryable: true,
          });
        }

        // 原文面前置解析（顺序契约）：含 restore 项时先以覆盖快照解析
        // （adapter getOriginTexts 在最终快照之前），纯 retire 批次跳过；解析
        // 不可得（undefined）只使 restore 项逐项 INDEX_REBUILDING（规划层判定）。
        let texts: ReadonlyMap<number, string> | undefined;
        if (items.some((item) => item.action === 'restore')) {
          const coverageResult = adapter.getSnapshot(session, exec?.agent, 'step');
          if (isGateFailure(coverageResult)) {
            return failureValue({
              code: coverageResult.code,
              detail: coverageResult.detail,
              retryable: coverageResult.retryable,
            });
          }
          texts = await resolveOriginTexts(adapter, store, session, coverageResult);
        }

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
          tool: 'retire',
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
  ): ContextRetireValue {
    const lines = assembleLines(results, plan.noops, plan.failures);
    const headWord = plan.failures.length === 0 ? 'ok' : 'partial';
    const head = `${CONTEXT_RETIRE_TOOL_NAME} ${headWord}: ${results.length} applied, ${plan.noops.length} noop, ${plan.failures.length} failed`;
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
