/**
 * lifecycle 单实现工厂：`context_retire` 与 `context_rewrite` 共用同一份
 * execute 编排（结构层 → 原文面前置解析 → 最终快照 → 锁检查 → 规划 → 构建 →
 * 一次整批落盘 → 落盘后定位），两工具的真差异面全部收进 spec 四参：
 * - `toolName`：回执头与拒执行文案中的工具名；
 * - `planTool`：规划路由（`planLifecycle` 的 tool 面）；
 * - `invalidItemsDetail`：结构层拒容器时的 detail 文案；
 * - `resolveTexts`：原文面解析门控——`'restore-only'` 时谓词逐字为
 *   「条目中存在 `action === 'restore'` 者」（strict 等值），`'always'` 时恒解析。
 *
 * 冻结纪律（与原两份逐行合一前一致）：写前守卫定序 `NO_SESSION →
 * COMPRESSION_DISABLED → SELECTOR_PRUNER（try 内）→ 取快照`；最终快照之后
 * 至落盘零 await（规划/构建/落盘同步直落）；落盘后快照仅成功落盘路径取
 * （助手单源于 `append-inputs.ts`）；`TxBuildError` 按码透传、编排意外 →
 * `LIFECYCLE_INTERNAL_ERROR`。错误码常量 `LIFECYCLE_INTERNAL_ERROR`/
 * `INVALID_ITEMS` 单源于本文件（`retire.ts` 再导出，`rewrite.ts` 经
 * `retire.ts` 引用面不变的口径随之收敛为同一出口）。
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
} from '../core/types.js';
import {
  COMPRESSION_DISABLED_CODE,
  SELECTOR_PRUNER_PRESENT_CODE,
  isGateFailure,
  mintStrataCompactionId,
  type AppendInput,
  type AppendResult,
  type SnapshotResult,
} from '../host/adapter.js';
import type { SessionRuntimeStore } from '../runtime.js';
import { safeCheckpointBlockId, takePostSnapshot, toAppendInputs } from './append-inputs.js';
import { resolveOriginTexts } from './origin-texts.js';
import {
  COMPRESSION_DISABLED_DETAIL,
  isCompressionSwitchOff,
  resolveWriteSession,
  selectorPrunerFailureDetail,
} from './write-guards.js';

/** 入口兜底错误码（非结构化意外 → 此码，retryable=false）。 */
export const LIFECYCLE_INTERNAL_ERROR_CODE = 'LIFECYCLE_INTERNAL_ERROR';

/** 结构层整调用拒码（容器形状非法，retryable=true）。 */
export const INVALID_ITEMS_CODE = 'INVALID_ITEMS';

/**
 * 编排层对 adapter 的最小结构面（HostAdapter 为实现；单测以 stub 替身）。
 * `getOriginTexts` 只读扩面供 restore/rewrite 原文前置解析。
 */
export interface LifecycleToolAdapter {
  getSnapshot(session: any, agent?: any, intent?: 'step' | 'calibrate'): SnapshotResult;
  appendBatch(session: any, inputs: readonly AppendInput[]): AppendResult;
  isSelectorPrunerPresent(session?: any): boolean;
  getOriginTexts(session: any): Promise<ReadonlyMap<number, string> | undefined>;
}

export interface LifecycleExecuteDeps {
  adapter: LifecycleToolAdapter;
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

/** 两工具真差异面（spec 四参，全部差异收口于此）。 */
export interface LifecycleToolSpec {
  toolName: string;
  planTool: 'retire' | 'rewrite';
  invalidItemsDetail: string;
  resolveTexts: 'restore-only' | 'always';
}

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

/** 整调用级失败回执：三列恒空、顶层 code/detail/retryable 代之（toolName 参数化）。 */
function failureValue(
  toolName: string,
  opts: {
    code: string;
    detail: string;
    retryable: boolean;
    warnings?: GateWarning[];
    text?: string;
  },
): LifecycleToolValue {
  const warnings = opts.warnings ?? [];
  const head = opts.text ?? `${toolName} rejected: ${opts.code} (${opts.detail})`;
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

function assembleValue(
  toolName: string,
  plan: ReturnType<typeof planLifecycle>,
  results: LifecycleItemReceipt[],
  planWarnings: GateWarning[],
): LifecycleToolValue {
  const lines = assembleLines(results, plan.noops, plan.failures);
  const headWord = plan.failures.length === 0 ? 'ok' : 'partial';
  const head = `${toolName} ${headWord}: ${results.length} applied, ${plan.noops.length} noop, ${plan.failures.length} failed`;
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

/** lifecycle 两工具共用 execute 编排（差异面见 spec 四参）。 */
export async function executeLifecycleTool(
  spec: LifecycleToolSpec,
  deps: LifecycleExecuteDeps,
  args: unknown,
  exec: any,
): Promise<LifecycleToolValue> {
  const { adapter, store } = deps;
  const mintCompactionId = deps.mintCompactionId ?? mintStrataCompactionId;
  const fail = (opts: {
    code: string;
    detail: string;
    retryable: boolean;
    warnings?: GateWarning[];
    text?: string;
  }): LifecycleToolValue => failureValue(spec.toolName, opts);

  // 写前守卫定序（write-guards 单源）：NO_SESSION → COMPRESSION_DISABLED
  // → SELECTOR_PRUNER（下方 try 内）→ 取快照
  const resolvedSession = resolveWriteSession(exec, spec.toolName);
  if (!resolvedSession.ok) {
    return fail({
      code: resolvedSession.code,
      detail: resolvedSession.detail,
      retryable: resolvedSession.retryable,
      text: resolvedSession.text,
    });
  }
  const session = resolvedSession.session;

  // 压缩总开关关态拒执行（定序：NO_SESSION 之后、双压检测与取快照之前）：
  // 关态不产生新检查点，增长由 DSH 原生压缩兜底；码取 adapter 单源常量。
  if (isCompressionSwitchOff(deps.isCompressionEnabled)) {
    return fail({
      code: COMPRESSION_DISABLED_CODE,
      detail: COMPRESSION_DISABLED_DETAIL,
      retryable: false,
    });
  }

  let warnings: GateWarning[] = [];
  try {
    // 同装双压拒执行（与 compress 同口径）：选择器 pruner 在场时落盘前、取快照前拒执行。
    if (adapter.isSelectorPrunerPresent(session)) {
      return fail({
        code: SELECTOR_PRUNER_PRESENT_CODE,
        detail: selectorPrunerFailureDetail(spec.toolName, 'lifecycle'),
        retryable: false,
      });
    }

    // 结构层（第 1 层）：容器形状非法 → 整调用 INVALID_ITEMS；字段值归规划层逐项判定。
    const items = parseItems(args);
    if (items === null) {
      return fail({
        code: INVALID_ITEMS_CODE,
        detail: spec.invalidItemsDetail,
        retryable: true,
      });
    }

    // 原文面前置解析（顺序契约）：按 spec.resolveTexts 决定是否先以覆盖快照解析
    // （adapter getOriginTexts 在最终快照之前）；'restore-only' 时谓词逐字为条目中
    // 存在 action === 'restore' 者，'always' 时恒解析。解析不可得（undefined）
    // 只使需原文项逐项 INDEX_REBUILDING（规划层判定）。
    let texts: ReadonlyMap<number, string> | undefined;
    const needTexts = spec.resolveTexts === 'always'
      || items.some((item) => item.action === 'restore');
    if (needTexts) {
      const coverageResult = adapter.getSnapshot(session, exec?.agent, 'step');
      if (isGateFailure(coverageResult)) {
        return fail({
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
      return fail({
        code: snapshotResult.code,
        detail: snapshotResult.detail,
        retryable: snapshotResult.retryable,
      });
    }
    const snapshot: Snapshot = snapshotResult;

    // 锁检查（整调用拒；与 adapter 落盘锁门同口径的编排前置翻译）。
    if (snapshot.lock.active !== undefined) {
      return fail({
        code: 'LOCKED',
        detail: `a compaction transaction (${snapshot.lock.active.compactionId}, started at seq ${snapshot.lock.active.seq}) is in flight; retry shortly`,
        retryable: true,
      });
    }
    if (snapshot.lock.orphanStart !== undefined) {
      return fail({
        code: 'ORPHAN_START',
        detail: `an orphaned compaction start (${snapshot.lock.orphanStart.compactionId}, seq ${snapshot.lock.orphanStart.seq}) blocks lifecycle writes; this needs operator attention`,
        retryable: false,
      });
    }

    const plan = planLifecycle(snapshot, items, {
      tool: spec.planTool,
      ...(texts !== undefined ? { texts } : {}),
    });
    warnings = plan.warnings;

    // applied 为空 → 零落盘直出三列回执（不调 appendBatch）。
    if (plan.applied.length === 0) {
      return assembleValue(spec.toolName, plan, [], warnings);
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
      return fail({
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
    const post = takePostSnapshot(adapter, session, exec?.agent);
    const payloadByItem = new Map(payloads.map((p, i) => [p.rangeIndex, { payload: p, position: i }]));
    const results: LifecycleItemReceipt[] = plan.applied.map((p) => {
      const hit = payloadByItem.get(p.itemIndex)!;
      const checkpointSeq = appendResult.seqs[hit.position * 4 + 2];
      const newBlockId = safeCheckpointBlockId(post, checkpointSeq);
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

    return assembleValue(spec.toolName, plan, results, warnings);
  } catch (err) {
    // TxBuildError 按码透传（NO_ROUTE 等结构化拒绝不吞成内部错误）
    if (err instanceof TxBuildError) {
      return fail({
        code: err.code,
        detail: err.message,
        retryable: err.retryable,
        warnings,
      });
    }
    // 入口兜底：编排任何意外 → 结构化内部错误回执（applied 未落盘部分不冒充成功）
    const detail = err instanceof Error ? err.message : String(err);
    return fail({
      code: LIFECYCLE_INTERNAL_ERROR_CODE,
      detail,
      retryable: false,
      warnings,
    });
  }
}
