/**
 * `context_retrieve` / `context_search` 工具编排（设计 §8.3/§8.4/§8.5、§10；
 * Task 9 落地，M4 出口）。两工具同文件（设计 §4.2 目录定案：`retrieve.ts`
 * 承载 retrieve/search，均只读快照与原文 side-map）。
 *
 * 共同管线（一份快照走到底，§4.1 硬规则 1）：session 解析 →
 * subagent 纵深防御（注册面 `when` 已真隐藏，execute 兜底直调面）→
 * adapter `getSnapshot('step')` 一份快照 → 原文面经 adapter 只读动作
 * `getOriginTexts`（折叠期捕获）+ runtime 易失索引持有（§10）：adapter
 * 面就绪且覆盖当次快照全部 history seq 时整对象写通 runtime；adapter
 * 面缺失时已就绪索引可继续服务；两者皆无 → `INDEX_REBUILDING`
 * 结构化回执（retryable=true），永不返回残缺结果。块原文按快照
 * historyBlocks 逐 seq 拼接（与纯构建 `buildSideMap` 同拼接口径，
 * retrieve/search 内容逐字源于日志原文，不入投影持久态）。
 *
 * 并发：parallel-safe（声明 `isConcurrencySafe: true`，§8 首段）——只读
 * 同一不可变快照，容忍在途 compress 的代际漂移；与 compress exclusive
 * （刻意不声明）成对。注册走共用出口 `strataToolRegistrationOptions`
 * （subagent 条件激活真隐藏；execute 内 visible:false 仅作纵深防御）。
 * PTC 子调用入口与顶层直调同一 execute（§8.6），本层不做形态翻译。
 *
 * 错误通道（§4.1 硬规则 3；Task 9 定案，下表登记供设计 §8.5 回填，与既有
 * 21 码（13 门码 + 8 编排/构建码）无冲突、无重复）：
 * - `INDEX_REBUILDING`（retryable=true）：§10 重建期——原文索引未就绪。
 * - `DUAL_NAMESPACE_REF`（retryable=true）：§8.3 双命名空间——bN 不存活
 *   或不唯一映射，结构化拒绝并指引改用 hN（不静默猜测）。
 * - `INVALID_RETRIEVE_ARGS` / `INVALID_SEARCH_ARGS`（retryable=true）：
 *   入参形态/分页窗口非法（detail 携带可修正信息）。
 * - `RETRIEVE_INTERNAL_ERROR` / `SEARCH_INTERNAL_ERROR`（retryable=false）：
 *   入口整体兜底（COMPRESS_INTERNAL_ERROR 同口径，裸异常不越界）。
 * - 未知 hN → `HISTORY_BLOCK_NOT_FOUND`（false，retrieve 侧新码，与 G9 门 `UNKNOWN_BLOCK` 分立——门码定义/触发面不动）；快照面失败按 adapter 码
 *   透传；NO_SESSION/SUBAGENT_SESSION 复用 compress 口径。
 */
import type { PluginConfig } from '../config.js';
import type {
  BlockKind,
  HistoryBlock,
  HistoryBlockId,
  Snapshot,
  SurfaceBlockId,
} from '../core/types.js';
import { isGateFailure, type SnapshotResult } from '../host/adapter.js';
import { getPromptTexts, resolvePromptLocale } from '../prompt/text.js';
import type { SessionRuntimeStore } from '../runtime.js';

export const CONTEXT_RETRIEVE_TOOL_NAME = 'context_retrieve';
export const CONTEXT_SEARCH_TOOL_NAME = 'context_search';

/** §10 重建期回执码（Task 9 定案，设计未定名，登记供 §8.5 回填）。 */
export const INDEX_REBUILDING_CODE = 'INDEX_REBUILDING';
/** §8.3 双命名空间拒绝码（Task 9 定案，登记供 §8.5 回填）。 */
export const DUAL_NAMESPACE_REF_CODE = 'DUAL_NAMESPACE_REF';
/** retrieve 侧未知 hN（G9 门的 UNKNOWN_BLOCK 定义/触发面保持不动，两码分立）。 */
export const HISTORY_BLOCK_NOT_FOUND_CODE = 'HISTORY_BLOCK_NOT_FOUND';
export const INVALID_RETRIEVE_ARGS_CODE = 'INVALID_RETRIEVE_ARGS';
export const INVALID_SEARCH_ARGS_CODE = 'INVALID_SEARCH_ARGS';
export const RETRIEVE_INTERNAL_ERROR_CODE = 'RETRIEVE_INTERNAL_ERROR';
export const SEARCH_INTERNAL_ERROR_CODE = 'SEARCH_INTERNAL_ERROR';

/** retrieve 缺省字符窗（总长超此值时缺省形态截断；回执标注 nextOffset 供续读）。 */
export const DEFAULT_RETRIEVE_LIMIT_CHARS = 8000;
/** search 缺省最大命中块数（超限截断并标注）。 */
export const DEFAULT_SEARCH_MAX_HITS = 20;
/** search 片段上下文字符数（命中词两侧各保留 N 字符，两侧截断加省略号）。 */
export const SEARCH_SNIPPET_CONTEXT_CHARS = 40;

/**
 * 编排层对 adapter 的最小结构面（HostAdapter 为实现；单测以 stub 替身）。
 * `getOriginTexts` 是 Task 9 只读扩面（§4.3 先扩 adapter 再消费）；
 * undefined = 原文索引未就绪（重建期）。
 */
export interface ContextReadAdapter {
  getSnapshot(session: any, agent?: any, intent?: 'step' | 'calibrate'): SnapshotResult;
  isSubagentSession(session: any): boolean;
  getOriginTexts(session: any): Promise<ReadonlyMap<number, string> | undefined>;
}

export interface ContextRetrieveDeps {
  adapter: ContextReadAdapter;
  store: SessionRuntimeStore;
  config: PluginConfig;
}

export type ContextSearchDeps = ContextRetrieveDeps;

/**
 * retrieve 回执值（恒含 ok/text/visible；成功带内容窗与分页元信息，
 * 失败带 code/detail/retryable。`ref` 为入参原样，`resolvedRef` 为实际
 * 取到的历史块号（bN 受理时标注，§8.3））。
 */
export interface ContextRetrieveValue {
  ok: boolean;
  text: string;
  visible: boolean;
  code?: string;
  detail?: string;
  retryable?: boolean;
  ref?: string;
  resolvedRef?: HistoryBlockId;
  kind?: BlockKind;
  shadowed?: boolean;
  content?: string;
  offset?: number;
  returnedChars?: number;
  totalChars?: number;
  truncated?: boolean;
  nextOffset?: number | null;
}

/** search 单命中回执（§8.4：hN、片段、已压状态、对应 bN 或 null）。 */
export interface SearchHit {
  historyRef: HistoryBlockId;
  surfaceRef: SurfaceBlockId | null;
  shadowed: boolean;
  kind: BlockKind;
  snippet: string;
  occurrences: number;
}

export interface ContextSearchValue {
  ok: boolean;
  text: string;
  visible: boolean;
  code?: string;
  detail?: string;
  retryable?: boolean;
  query?: string;
  hits?: SearchHit[];
  truncated?: boolean;
}

function retrieveFailure(opts: {
  code: string;
  detail: string;
  retryable: boolean;
  visible?: boolean;
  text?: string;
  ref?: string;
}): ContextRetrieveValue {
  return {
    ok: false,
    text: opts.text ?? `${CONTEXT_RETRIEVE_TOOL_NAME} rejected: ${opts.code} (${opts.detail})`,
    visible: opts.visible ?? true,
    code: opts.code,
    detail: opts.detail,
    retryable: opts.retryable,
    ...(opts.ref !== undefined ? { ref: opts.ref } : {}),
  };
}

function searchFailure(opts: {
  code: string;
  detail: string;
  retryable: boolean;
  visible?: boolean;
  text?: string;
  query?: string;
}): ContextSearchValue {
  return {
    ok: false,
    text: opts.text ?? `${CONTEXT_SEARCH_TOOL_NAME} rejected: ${opts.code} (${opts.detail})`,
    visible: opts.visible ?? true,
    code: opts.code,
    detail: opts.detail,
    retryable: opts.retryable,
    ...(opts.query !== undefined ? { query: opts.query } : {}),
  };
}

function hiddenSubagentText(config: PluginConfig, toolName: string): string {
  const locale = resolvePromptLocale(config.promptLocale);
  return getPromptTexts(locale).hiddenInSubagent.replace('context_status', toolName);
}

/** 快照 history seq 全覆盖校验（残缺索引永不服务，§10）。 */
function coversSnapshot(
  snapshot: Snapshot,
  texts: ReadonlyMap<number, string>,
): boolean {
  return snapshot.historyBlocks.every((b) => b.seqs.every((s) => texts.has(s)));
}

/**
 * 原文面解析（§10）：adapter 捕获就绪且覆盖当次快照 → 写通 runtime 索引
 * 并返回；否则已就绪 runtime 索引覆盖时返回之；皆无 → undefined
 * （调用方回 INDEX_REBUILDING）。adapter 面内部对检查点播种会话执行
 * heal-on-incomplete 全量重折（Critical-2），覆盖快照 seqs 校验口径不变。
 */
async function resolveOriginTexts(
  adapter: ContextReadAdapter,
  store: SessionRuntimeStore,
  session: any,
  snapshot: Snapshot,
): Promise<ReadonlyMap<number, string> | undefined> {
  const live = await adapter.getOriginTexts(session);
  if (live !== undefined && coversSnapshot(snapshot, live)) {
    store.setOriginIndex(String(session.id), { texts: live, ready: true });
    return live;
  }
  const cached = store.getOriginIndex(String(session.id));
  if (cached?.ready === true && coversSnapshot(snapshot, cached.texts)) {
    return cached.texts;
  }
  return undefined;
}

/** history 块逐字原文（多节点直连拼接，与 buildSideMap 同口径）。 */
function historyBlockText(
  block: HistoryBlock,
  texts: ReadonlyMap<number, string>,
): string {
  return block.seqs.map((s) => texts.get(s) ?? '').join('');
}

function surfaceRange(snapshot: Snapshot): string {
  return snapshot.surfaceBlocks.length > 0
    ? `b0..b${snapshot.surfaceBlocks.length - 1}`
    : '(empty)';
}

function historyRange(snapshot: Snapshot): string {
  return snapshot.historyBlocks.length > 0
    ? `h0..h${snapshot.historyBlocks.length - 1}`
    : '(empty)';
}

type RetrieveMode = 'head' | 'tail' | 'window';

interface ParsedRetrieveArgs {
  ref: string;
  offset?: number;
  limit?: number;
  mode?: RetrieveMode;
}

function parseRetrieveArgs(
  args: unknown,
): { ok: true; value: ParsedRetrieveArgs } | { ok: false; detail: string } {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    return { ok: false, detail: 'args must be an object with ref (hN or bN)' };
  }
  const a = args as Record<string, unknown>;
  if (typeof a.ref !== 'string' || a.ref.length === 0) {
    return {
      ok: false,
      detail: 'args.ref must be a non-empty string: history block hN (stable) or live surface block bN',
    };
  }
  let mode: RetrieveMode | undefined;
  if (a.mode !== undefined) {
    if (a.mode !== 'head' && a.mode !== 'tail' && a.mode !== 'window') {
      return { ok: false, detail: 'args.mode must be head, tail or window' };
    }
    mode = a.mode;
  }
  let offset: number | undefined;
  if (a.offset !== undefined) {
    if (typeof a.offset !== 'number' || !Number.isInteger(a.offset) || a.offset < 0) {
      return { ok: false, detail: 'args.offset must be a non-negative integer (characters)' };
    }
    offset = a.offset;
  }
  let limit: number | undefined;
  if (a.limit !== undefined) {
    if (typeof a.limit !== 'number' || !Number.isInteger(a.limit) || a.limit < 1) {
      return { ok: false, detail: 'args.limit must be an integer >= 1 (characters)' };
    }
    limit = a.limit;
  }
  if ((mode === 'head' || mode === 'tail') && offset !== undefined && offset > 0) {
    return { ok: false, detail: `args.mode ${mode} does not take offset (use mode window for positioned reads)` };
  }
  return {
    ok: true,
    value: {
      ref: a.ref,
      ...(offset !== undefined ? { offset } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(mode !== undefined ? { mode } : {}),
    },
  };
}

function parseSearchArgs(
  args: unknown,
): { ok: true; value: { query: string; limit: number } } | { ok: false; detail: string } {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    return { ok: false, detail: 'args must be an object with query' };
  }
  const a = args as Record<string, unknown>;
  // query 原样用于 indexOf/split 搜索（与原文子串口径一致，首尾空白计入查询）；trim 仅判空
  if (typeof a.query !== 'string' || a.query.trim().length === 0) {
    return { ok: false, detail: 'args.query must be a non-empty string (substring)' };
  }
  let limit = DEFAULT_SEARCH_MAX_HITS;
  if (a.limit !== undefined) {
    if (typeof a.limit !== 'number' || !Number.isInteger(a.limit) || a.limit < 1) {
      return { ok: false, detail: 'args.limit must be an integer >= 1 (max hit blocks)' };
    }
    limit = a.limit;
  }
  return { ok: true, value: { query: a.query, limit } };
}

/** `context_retrieve` 工具定义（宿主 ToolDefinition 契约：output 必填声明，parallel-safe，§8 首段）。 */
export function createContextRetrieveTool(deps: ContextRetrieveDeps) {
  const { adapter, store, config } = deps;

  return {
    name: CONTEXT_RETRIEVE_TOOL_NAME,
    description:
      'Retrieve verbatim original text by stable history block number hN (including '
      + 'blocks already compressed away; numbers never change). A live surface block '
      + 'bN is accepted only when it currently exists and maps uniquely to one hN '
      + '(the receipt annotates the actual hN); otherwise it is rejected with guidance '
      + 'to use hN. Large blocks paginate by character offset/limit or mode '
      + 'head|tail|window; the receipt reports total length, truncation and the next '
      + 'offset. Read-only.',
    parameters: {
      type: 'object',
      properties: {
        ref: { type: 'string' },
        offset: { type: 'integer' },
        limit: { type: 'integer' },
        mode: { type: 'string', enum: ['head', 'tail', 'window'] },
      },
      required: ['ref'],
      additionalProperties: false,
    },
    isConcurrencySafe: true,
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
          ref: { type: 'string' },
          resolvedRef: { type: 'string' },
          kind: { type: 'string' },
          shadowed: { type: 'boolean' },
          content: { type: 'string' },
          offset: { type: 'number' },
          returnedChars: { type: 'number' },
          totalChars: { type: 'number' },
          truncated: { type: 'boolean' },
          // 非截断时回 null：宿主子集不支持 type 数组（注册期拒），exact-one oneOf 为合法联合写法
          nextOffset: { oneOf: [{ type: 'number' }, { type: 'null' }] },
        },
        required: ['text', 'visible', 'ok'],
        additionalProperties: true,
      },
      render: (_args: unknown, value: ContextRetrieveValue) => [
        { type: 'text', text: value.text },
      ],
    },
    async execute(args: unknown, exec: any): Promise<ContextRetrieveValue> {
      const session = (exec?.agent?.session ?? exec?.session) as any;
      if (session === undefined || session === null) {
        return retrieveFailure({
          code: 'NO_SESSION',
          detail: 'no session in execution context',
          retryable: false,
          text: `${CONTEXT_RETRIEVE_TOOL_NAME} unavailable: no session in execution context`,
        });
      }

      try {
        // 纵深防御：when 条件激活已在注册层排除 subagent，此处兜底直调面
        if (adapter.isSubagentSession(session)) {
          const text = hiddenSubagentText(config, CONTEXT_RETRIEVE_TOOL_NAME);
          return retrieveFailure({
            code: 'SUBAGENT_SESSION',
            detail: text,
            retryable: false,
            visible: false,
            text,
          });
        }

        // 一份快照走到底（§4.1 硬规则 1）：step 意图供块表与原文覆盖校验
        const snapshotResult = adapter.getSnapshot(session, exec?.agent, 'step');
        if (isGateFailure(snapshotResult)) {
          return retrieveFailure({
            code: snapshotResult.code,
            detail: snapshotResult.detail,
            retryable: snapshotResult.retryable,
          });
        }
        const snapshot = snapshotResult;

        const parsed = parseRetrieveArgs(args);
        if (!parsed.ok) {
          return retrieveFailure({
            code: INVALID_RETRIEVE_ARGS_CODE,
            detail: parsed.detail,
            retryable: true,
          });
        }
        const { ref, offset, limit, mode } = parsed.value;

        // §10 重建期：原文索引未就绪 → 结构化回执，永不残缺
        const texts = await resolveOriginTexts(adapter, store, session, snapshot);
        if (texts === undefined) {
          return retrieveFailure({
            code: INDEX_REBUILDING_CODE,
            detail: 'original-text index is still rebuilding for this session; retry shortly (use context_status meanwhile)',
            retryable: true,
            ref,
          });
        }

        // 双命名空间规则（§8.3）：hN 直取；bN 仅存活且唯一映射时受理并标注
        let block: HistoryBlock | undefined;
        let resolvedRef: HistoryBlockId | undefined;
        let requestedRef: string | undefined;
        if (/^h\d+$/.test(ref)) {
          block = snapshot.historyBlocks.find((b) => b.id === ref);
          if (block === undefined) {
            return retrieveFailure({
              code: HISTORY_BLOCK_NOT_FOUND_CODE,
              detail: `history block ${ref} not in current snapshot (valid ${historyRange(snapshot)})`,
              retryable: false,
              ref,
            });
          }
          resolvedRef = block.id;
        } else if (/^b\d+$/.test(ref)) {
          requestedRef = ref;
          const surfaceBlock = snapshot.surfaceBlocks.find((b) => b.id === ref);
          if (surfaceBlock === undefined) {
            return retrieveFailure({
              code: DUAL_NAMESPACE_REF_CODE,
              detail: `surface block ${ref} is not alive on the current surface (live: ${surfaceRange(snapshot)}); `
                + 'surface numbers are snapshot-scoped — retrieve by stable history block hN instead (see context_status)',
              retryable: true,
              ref,
            });
          }
          const mapped = snapshot.bridge.get(ref as SurfaceBlockId) ?? [];
          if (mapped.length !== 1) {
            return retrieveFailure({
              code: DUAL_NAMESPACE_REF_CODE,
              detail: `surface block ${ref} does not map uniquely to one history block `
                + `(mapped: ${mapped.length > 0 ? mapped.join(', ') : 'none'}); retrieve by the exact history block hN instead`,
              retryable: true,
              ref,
            });
          }
          resolvedRef = mapped[0];
          block = snapshot.historyBlocks.find((b) => b.id === resolvedRef);
          if (block === undefined) {
            return retrieveFailure({
              code: HISTORY_BLOCK_NOT_FOUND_CODE,
              detail: `history block ${resolvedRef} (via ${ref}) not in current snapshot (valid ${historyRange(snapshot)})`,
              retryable: false,
              ref,
            });
          }
        } else {
          return retrieveFailure({
            code: INVALID_RETRIEVE_ARGS_CODE,
            detail: `ref must be a history block hN (stable) or a live surface block bN; got ${JSON.stringify(ref)}`,
            retryable: true,
            ref,
          });
        }

        const text = historyBlockText(block, texts);
        const total = text.length;
        const lim = limit ?? DEFAULT_RETRIEVE_LIMIT_CHARS;
        let start: number;
        let end: number;
        if (mode === 'tail') {
          end = total;
          start = Math.max(0, total - lim);
        } else if (mode === 'head') {
          start = 0;
          end = Math.min(total, lim);
        } else {
          start = offset ?? 0;
          if (start > total) {
            return retrieveFailure({
              code: INVALID_RETRIEVE_ARGS_CODE,
              detail: `args.offset ${start} exceeds block length ${total} characters`,
              retryable: true,
              ref,
            });
          }
          end = Math.min(total, start + lim);
        }

        const content = text.slice(start, end);
        const truncated = start > 0 || end < total;
        const header = `${CONTEXT_RETRIEVE_TOOL_NAME} ok: ${resolvedRef} (${block.kind}`
          + `${block.shadowed ? ', shadowed' : ''}) chars ${start}..${end} of ${total}`
          + (truncated ? ` (truncated; continue with offset=${end})` : '');
        const annotation = requestedRef !== undefined && requestedRef !== resolvedRef
          ? `\n${requestedRef} resolved to ${resolvedRef} via current bridge`
          : '';

        return {
          ok: true,
          text: header + annotation + '\n' + content,
          visible: true,
          ref,
          resolvedRef,
          kind: block.kind,
          shadowed: block.shadowed,
          content,
          offset: start,
          returnedChars: content.length,
          totalChars: total,
          truncated,
          nextOffset: end < total ? end : null,
        };
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        return retrieveFailure({
          code: RETRIEVE_INTERNAL_ERROR_CODE,
          detail,
          retryable: false,
        });
      }
    },
  };
}

/** `context_search` 工具定义（parallel-safe 只读，§8 首段/§8.4）。 */
export function createContextSearchTool(deps: ContextSearchDeps) {
  const { adapter, store, config } = deps;

  return {
    name: CONTEXT_SEARCH_TOOL_NAME,
    description:
      'Substring search over all original blocks and all summary/checkpoint blocks. '
      + 'Each hit reports the stable history block hN, a context-truncated snippet, '
      + 'whether the block is currently compressed (shadowed) and its live surface '
      + 'block bN or null. Hit blocks are capped by limit (truncation flagged); use '
      + 'context_retrieve on an hN for exact text. Read-only.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        limit: { type: 'integer' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    isConcurrencySafe: true,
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
          query: { type: 'string' },
          hits: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                historyRef: { type: 'string' },
                // shadowed 块无存活表面块 → null（exact-one oneOf 合法联合，禁 type 数组）
                surfaceRef: { oneOf: [{ type: 'string' }, { type: 'null' }] },
                shadowed: { type: 'boolean' },
                kind: { type: 'string' },
                snippet: { type: 'string' },
                occurrences: { type: 'number' },
              },
              required: ['historyRef', 'surfaceRef', 'shadowed', 'kind', 'snippet', 'occurrences'],
              additionalProperties: true,
            },
          },
          truncated: { type: 'boolean' },
        },
        required: ['text', 'visible', 'ok'],
        additionalProperties: true,
      },
      render: (_args: unknown, value: ContextSearchValue) => [
        { type: 'text', text: value.text },
      ],
    },
    async execute(args: unknown, exec: any): Promise<ContextSearchValue> {
      const session = (exec?.agent?.session ?? exec?.session) as any;
      if (session === undefined || session === null) {
        return searchFailure({
          code: 'NO_SESSION',
          detail: 'no session in execution context',
          retryable: false,
          text: `${CONTEXT_SEARCH_TOOL_NAME} unavailable: no session in execution context`,
        });
      }

      try {
        if (adapter.isSubagentSession(session)) {
          const text = hiddenSubagentText(config, CONTEXT_SEARCH_TOOL_NAME);
          return searchFailure({
            code: 'SUBAGENT_SESSION',
            detail: text,
            retryable: false,
            visible: false,
            text,
          });
        }

        const snapshotResult = adapter.getSnapshot(session, exec?.agent, 'step');
        if (isGateFailure(snapshotResult)) {
          return searchFailure({
            code: snapshotResult.code,
            detail: snapshotResult.detail,
            retryable: snapshotResult.retryable,
          });
        }
        const snapshot = snapshotResult;

        const parsed = parseSearchArgs(args);
        if (!parsed.ok) {
          return searchFailure({
            code: INVALID_SEARCH_ARGS_CODE,
            detail: parsed.detail,
            retryable: true,
          });
        }
        const { query, limit } = parsed.value;

        const texts = await resolveOriginTexts(adapter, store, session, snapshot);
        if (texts === undefined) {
          return searchFailure({
            code: INDEX_REBUILDING_CODE,
            detail: 'original-text index is still rebuilding for this session; retry shortly (use context_status meanwhile)',
            retryable: true,
            query,
          });
        }

        // 逆 bridge：history 块 → 其存活表面块（shadowed 块天然无映射 → null）
        const surfaceByHistory = new Map<HistoryBlockId, SurfaceBlockId>();
        for (const [surfaceId, historyIds] of snapshot.bridge) {
          for (const hid of historyIds) {
            if (!surfaceByHistory.has(hid)) surfaceByHistory.set(hid, surfaceId);
          }
        }

        const allHits: SearchHit[] = [];
        for (const block of snapshot.historyBlocks) {
          const text = historyBlockText(block, texts);
          const idx = text.indexOf(query);
          if (idx < 0) continue;
          // occurrences 为非重叠出现次数（split 语义：'aaaa'/'aa' → 2 而非重叠滑动计 3）
          const occurrences = text.split(query).length - 1;
          const s = Math.max(0, idx - SEARCH_SNIPPET_CONTEXT_CHARS);
          const e = Math.min(text.length, idx + query.length + SEARCH_SNIPPET_CONTEXT_CHARS);
          const snippet = (s > 0 ? '…' : '') + text.slice(s, e) + (e < text.length ? '…' : '');
          allHits.push({
            historyRef: block.id,
            surfaceRef: surfaceByHistory.get(block.id) ?? null,
            shadowed: block.shadowed,
            kind: block.kind,
            snippet,
            occurrences,
          });
        }

        const truncated = allHits.length > limit;
        const hits = truncated ? allHits.slice(0, limit) : allHits;
        const lines = hits.map((h) => {
          const escaped = h.snippet.replace(/\n/g, '\\n');
          return `- ${h.historyRef} (${h.kind}${h.shadowed ? ', shadowed' : ''}, surface `
            + `${h.surfaceRef ?? 'null'}) "${escaped}"${h.occurrences > 1 ? ` x${h.occurrences}` : ''}`;
        });
        const header = `${CONTEXT_SEARCH_TOOL_NAME} ok: ${hits.length} hit(s) for ${JSON.stringify(query)}`
          + (truncated ? ` (truncated at limit ${limit}; refine the query or use context_retrieve)` : '');

        return {
          ok: true,
          text: lines.length > 0 ? `${header}\n${lines.join('\n')}` : header,
          visible: true,
          query,
          hits,
          truncated,
        };
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        return searchFailure({
          code: SEARCH_INTERNAL_ERROR_CODE,
          detail,
          retryable: false,
        });
      }
    },
  };
}
