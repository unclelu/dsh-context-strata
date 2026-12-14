/**
 * `context_retrieve` / `context_search` 工具编排（设计 §8.3/§8.4/§8.5、§10；
 * Task 9 落地，M4 出口；P3 增量见下）。两工具同文件（设计 §4.2 目录定案：
 * `retrieve.ts` 承载 retrieve/search，均只读快照与原文 side-map——P3 起
 * retrieve 的 `toFile` 项例外：只写 workspace 托管导出目录，永不写会话日志）。
 *
 * 共同管线（一份快照走到底，§4.1 硬规则 1）：session 解析 →
 * adapter `getSnapshot('step')` 一份快照 → 原文面经 adapter 只读动作
 * `getOriginTexts`（折叠期捕获）+ runtime 易失索引持有（§10）：adapter
 * 面就绪且覆盖当次快照全部 history seq 时整对象写通 runtime；adapter
 * 面缺失时已就绪索引可继续服务；两者皆无 → `INDEX_REBUILDING`
 * 结构化回执（retryable=true），永不返回残缺结果。块原文按快照
 * historyBlocks 逐 seq 拼接（与纯构建 `buildSideMap` 同拼接口径，
 * retrieve/search 内容逐字源于日志原文，不入投影持久态）。
 *
 * 并发：无 `toFile` 时 parallel-safe（声明 `isConcurrencySafe` 函数，
 * §8 首段；0.3.0-rc.1 起该字段为函数签名）——只读同一不可变快照，容忍
 * 在途 compress 的代际漂移；含 `toFile:true` 的调用返回 false 串行执行
 * （落盘面，P3 §4.4）；search 恒 true。注册走 `ctx.tools.register(tool)`
 * 无条件出口（恒放行：子会话同权，结构修复定案）。
 * PTC 子调用入口与顶层直调同一 execute（§8.6），本层不做形态翻译。
 *
 * P3 增量（retrieval-ergonomics 设计 §4–§6）：`items` 列表形批量（单 ref
 * 简写归一化为一项，逐项部分成功，顶层 ok 无失败项才真）；`toFile` 布尔
 * 开关落盘到 workspace 根 `.dsh_context_strata/` 托管目录（文件名规则
 * 生成、原子替换、覆盖仅限自有副本）；回执 `results` 恒在逐项分列 +
 * 单 ref 兼容镜像；入参 schema 宽松（校验归 execute 层）。
 * 更正（2026-12-14，真机 P3-A）：`toFile` 两处 schema **声明 `type:'boolean'`**，
 * 原「无 type 由 execute 校验」不成立——真机 model 面参数文本按 schema 类型解码，
 * 未声明 type 的属性到达 execute 恒为字符串 `"true"`，顶层布尔开关被自己的
 * 校验拒（典型报错见 ACCEPTANCE §2.7 P3-A 行）。declare 后宿主按 schema 解析为
 * 真布尔；execute 层 `typeof === 'boolean'` 校验保留（PTC/直调/宿主未声明面的兜底）。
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
 *   透传；NO_SESSION 复用 compress 口径。
 * - P3 落盘面三码（逐项级）：`TO_FILE_UNAVAILABLE`（true，基/会话 ID 不可得）、
 *   `DUPLICATE_TO_FILE_PATH`（true，同批落点重复）、`TO_FILE_WRITE_FAILED`
 *   （false，建目录/写入 IO 失败，不带正文预览）。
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
import type { SessionRuntimeStore } from '../runtime.js';
import { INDEX_REBUILDING_CODE, resolveOriginTexts } from './origin-texts.js';

// @ts-ignore -- no Node types in this package (tests precedent); narrow aliases below
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
// @ts-ignore -- no Node types in this package (tests precedent)
import { basename, dirname, isAbsolute, join } from 'node:path';

// INDEX_REBUILDING_CODE 兼容既有引用面（定义单源于 origin-texts.ts）
export { INDEX_REBUILDING_CODE } from './origin-texts.js';

export const CONTEXT_RETRIEVE_TOOL_NAME = 'context_retrieve';
export const CONTEXT_SEARCH_TOOL_NAME = 'context_search';

/** §8.3 双命名空间拒绝码（Task 9 定案，登记供 §8.5 回填）。 */
export const DUAL_NAMESPACE_REF_CODE = 'DUAL_NAMESPACE_REF';
/** retrieve 侧未知 hN（G9 门的 UNKNOWN_BLOCK 定义/触发面保持不动，两码分立）。 */
export const HISTORY_BLOCK_NOT_FOUND_CODE = 'HISTORY_BLOCK_NOT_FOUND';
export const INVALID_RETRIEVE_ARGS_CODE = 'INVALID_RETRIEVE_ARGS';
export const INVALID_SEARCH_ARGS_CODE = 'INVALID_SEARCH_ARGS';
export const RETRIEVE_INTERNAL_ERROR_CODE = 'RETRIEVE_INTERNAL_ERROR';
export const SEARCH_INTERNAL_ERROR_CODE = 'SEARCH_INTERNAL_ERROR';
/** P3 落盘面三码（spec §4.3）。 */
export const TO_FILE_UNAVAILABLE_CODE = 'TO_FILE_UNAVAILABLE';
export const TO_FILE_WRITE_FAILED_CODE = 'TO_FILE_WRITE_FAILED';
export const DUPLICATE_TO_FILE_PATH_CODE = 'DUPLICATE_TO_FILE_PATH';
/** P3 批量项数上限（spec §5.1）。 */
export const MAX_RETRIEVE_ITEMS = 20;
/** P3 托管导出目录名（workspace 根下，spec §4.2）。 */
export const RETRIEVE_MANAGED_DIR = '.dsh_context_strata';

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
  getOriginTexts(session: any): Promise<ReadonlyMap<number, string> | undefined>;
}

/** P3 落盘写入器契约（spec §3）：只收调用方拼好的最终路径与全文。 */
export type RetrieveFileWriter = (targetPath: string, content: string) => Promise<void>;
/** P3 workspace 基解析钩子（spec §4.2）：装配层注入 workingDirectory 主来源，缺省读 header.cwd。 */
export type ResolveWorkspaceCwd = (session: unknown) => string | undefined;

export interface ContextRetrieveDeps {
  adapter: ContextReadAdapter;
  store: SessionRuntimeStore;
  config: PluginConfig;
  writeFile?: RetrieveFileWriter;
  resolveWorkspaceCwd?: ResolveWorkspaceCwd;
}

export type ContextSearchDeps = ContextRetrieveDeps;

/** 会话 ID 安全字符校验（无净化映射，spec §4.2/I-6）。 */
const SESSION_ID_SAFE = /^[A-Za-z0-9_-]+$/;

/**
 * 托管导出文件名生成（纯函数，spec §4.2）：`<会话ID>-h<块号>[-<起点>-<终点>].txt`。
 * `win=null` 为全文导出（无窗段）。会话 ID 不合规/超长或生成名超 200 字符返回 null。
 */
export function retrieveFileName(
  sessionId: string,
  resolvedHistoryId: string,
  win: { start: number; end: number } | null,
): string | null {
  if (typeof sessionId !== 'string' || sessionId.length === 0 || sessionId.length > 180) return null;
  if (!SESSION_ID_SAFE.test(sessionId)) return null;
  const m = /^h(\d+)$/.exec(resolvedHistoryId);
  if (m === null) return null;
  const name = `${sessionId}-h${m[1]}${win === null ? '' : `-${win.start}-${win.end}`}.txt`;
  return name.length <= 200 ? name : null;
}

/** 缺省基解析：会话头 `header.cwd`（非空绝对路径字符串才算数，creation-time 语义，spec §4.2）。 */
export function defaultResolveWorkspaceCwd(session: unknown): string | undefined {
  const cwd = (session as any)?.header?.cwd;
  return typeof cwd === 'string' && cwd.length > 0 && isAbsolute(cwd) ? cwd : undefined;
}

/**
 * 默认写入器（spec §4.2 原子替换）：递归建父目录（mode 0o700）→ 临时名写
 * （mode 0o600）→ 同目录 rename 覆盖目标；失败尽力清临时文件后原样抛出。
 */
export async function defaultRetrieveFileWriter(targetPath: string, content: string): Promise<void> {
  const dir = dirname(targetPath);
  const tmp = join(dir, `.${basename(targetPath)}.tmp`);
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFile(tmp, content, { encoding: 'utf8', mode: 0o600 });
    await rename(tmp, targetPath);
  } catch (err) {
    try { await rm(tmp, { force: true }); } catch { /* best-effort cleanup */ }
    throw err;
  }
}

/** 并发浅扫（spec §4.4）：恒不抛错；顶层或任一 items 项 toFile===true 即串行面。 */
function hasToFileTrue(args: unknown): boolean {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return false;
  const a = args as Record<string, unknown>;
  if (a.toFile === true) return true;
  if (Array.isArray(a.items)) {
    return a.items.some(
      (it) => it !== null && typeof it === 'object' && !Array.isArray(it)
        && (it as Record<string, unknown>).toFile === true,
    );
  }
  return false;
}

/** retrieve 单项回执（spec §6.1 字段在场表）。 */
export interface RetrieveItemValue {
  itemIndex: number;
  ref?: string;
  outcome: 'ok' | 'failed';
  destination?: 'context' | 'file';
  resolvedRef?: HistoryBlockId;
  kind?: BlockKind;
  shadowed?: boolean;
  content?: string;
  offset?: number;
  returnedChars?: number;
  writtenTo?: string;
  writtenChars?: number;
  totalChars?: number;
  truncated?: boolean;
  nextOffset?: number | null;
  code?: string;
  detail?: string;
  retryable?: boolean;
}

/**
 * retrieve 回执值（恒含 ok/text/visible/results；成功带内容窗与分页元信息，
 * 失败带 code/detail/retryable。单 ref 简写时顶层兼容镜像 = results[0] 拷贝
 * （含失败三码）；批量形态顶层三码恒缺省。`ref` 为入参原样，`resolvedRef`
 * 为实际取到的历史块号（bN 受理时标注，§8.3））。
 */
export interface ContextRetrieveValue {
  ok: boolean;
  text: string;
  visible: boolean;
  code?: string;
  detail?: string;
  retryable?: boolean;
  results: RetrieveItemValue[];
  ref?: string;
  resolvedRef?: HistoryBlockId;
  kind?: BlockKind;
  shadowed?: boolean;
  destination?: 'context' | 'file';
  content?: string;
  offset?: number;
  returnedChars?: number;
  writtenTo?: string;
  writtenChars?: number;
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
    results: [],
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

/** 单项失败回执构造（逐项级，spec §6.1）。 */
function retrieveItemFailure(opts: {
  itemIndex: number;
  ref?: string;
  code: string;
  detail: string;
  retryable: boolean;
  resolvedRef?: HistoryBlockId;
  kind?: BlockKind;
  shadowed?: boolean;
}): RetrieveItemValue {
  return {
    itemIndex: opts.itemIndex,
    ...(opts.ref !== undefined ? { ref: opts.ref } : {}),
    outcome: 'failed',
    ...(opts.resolvedRef !== undefined ? { resolvedRef: opts.resolvedRef } : {}),
    ...(opts.kind !== undefined ? { kind: opts.kind } : {}),
    ...(opts.shadowed !== undefined ? { shadowed: opts.shadowed } : {}),
    code: opts.code,
    detail: opts.detail,
    retryable: opts.retryable,
  };
}

/** 单 ref 简写失败的顶层值（镜像 results[0]，B-1）。 */
function singleFailureValue(item: RetrieveItemValue): ContextRetrieveValue {
  return {
    ok: false,
    text: `${CONTEXT_RETRIEVE_TOOL_NAME} rejected: ${item.code} (${item.detail})`,
    visible: true,
    code: item.code,
    detail: item.detail,
    retryable: item.retryable,
    results: [item],
    ...(item.ref !== undefined ? { ref: item.ref } : {}),
    ...(item.resolvedRef !== undefined ? { resolvedRef: item.resolvedRef } : {}),
    ...(item.kind !== undefined ? { kind: item.kind } : {}),
    ...(item.shadowed !== undefined ? { shadowed: item.shadowed } : {}),
  };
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

interface ValidatedRetrieveItem {
  ref: string;
  offset?: number;
  limit?: number;
  mode?: RetrieveMode;
  toFile?: boolean;
}

type ItemFieldValidation =
  | { ok: true; value: ValidatedRetrieveItem }
  | { ok: false; detail: string };

/** 逐项字段形态校验（spec §5.2 ①②级；文案沿现行单块口径，未知字段忽略）。 */
function validateRetrieveItemFields(raw: Record<string, unknown>): ItemFieldValidation {
  if (typeof raw.ref !== 'string' || raw.ref.length === 0) {
    return {
      ok: false,
      detail: 'args.ref must be a non-empty string: history block hN (stable) or live surface block bN',
    };
  }
  let mode: RetrieveMode | undefined;
  if (raw.mode !== undefined) {
    if (raw.mode !== 'head' && raw.mode !== 'tail' && raw.mode !== 'window') {
      return { ok: false, detail: 'args.mode must be head, tail or window' };
    }
    mode = raw.mode;
  }
  let offset: number | undefined;
  if (raw.offset !== undefined) {
    if (typeof raw.offset !== 'number' || !Number.isInteger(raw.offset) || raw.offset < 0) {
      return { ok: false, detail: 'args.offset must be a non-negative integer (characters)' };
    }
    offset = raw.offset;
  }
  let limit: number | undefined;
  if (raw.limit !== undefined) {
    if (typeof raw.limit !== 'number' || !Number.isInteger(raw.limit) || raw.limit < 1) {
      return { ok: false, detail: 'args.limit must be an integer >= 1 (characters)' };
    }
    limit = raw.limit;
  }
  if ((mode === 'head' || mode === 'tail') && offset !== undefined && offset > 0) {
    return { ok: false, detail: `args.mode ${mode} does not take offset (use mode window for positioned reads)` };
  }
  let toFile: boolean | undefined;
  if (raw.toFile !== undefined) {
    if (typeof raw.toFile !== 'boolean') {
      return { ok: false, detail: 'args.toFile must be a boolean (true writes to the managed export directory; omit or false retrieves inline)' };
    }
    toFile = raw.toFile;
  }
  return {
    ok: true,
    value: {
      ref: raw.ref,
      ...(offset !== undefined ? { offset } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(mode !== undefined ? { mode } : {}),
      ...(toFile !== undefined ? { toFile } : {}),
    },
  };
}

type NormalizeResult =
  | { ok: true; single: boolean; raws: Array<Record<string, unknown>> }
  | { ok: false; detail: string };

/** 结构层归一（spec §5.2 整调用③级）：ref/items 二选一、项数上限、项非对象整批拒。 */
function normalizeRetrieveArgs(args: unknown): NormalizeResult {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    return { ok: false, detail: 'args must be an object with ref (hN or bN) or items[]' };
  }
  const a = args as Record<string, unknown>;
  const hasRef = a.ref !== undefined;
  const hasItems = a.items !== undefined;
  if (hasRef && hasItems) {
    return { ok: false, detail: 'args must carry either ref (single) or items (batch), not both' };
  }
  if (!hasRef && !hasItems) {
    return { ok: false, detail: 'args.ref must be a non-empty string: history block hN (stable) or live surface block bN' };
  }
  if (hasItems) {
    if (!Array.isArray(a.items)) {
      return { ok: false, detail: 'args.items must be an array' };
    }
    if (a.items.length === 0) {
      return { ok: false, detail: 'args.items must be a non-empty array' };
    }
    if (a.items.length > MAX_RETRIEVE_ITEMS) {
      return { ok: false, detail: `args.items has ${a.items.length} entries; max is ${MAX_RETRIEVE_ITEMS} per call (split the batch)` };
    }
    for (let i = 0; i < a.items.length; i += 1) {
      const it = a.items[i];
      if (it === null || typeof it !== 'object' || Array.isArray(it)) {
        return { ok: false, detail: `args.items[${i}] must be an object` };
      }
    }
    return { ok: true, single: false, raws: a.items as Array<Record<string, unknown>> };
  }
  return { ok: true, single: true, raws: [a] };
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

/** `context_retrieve` 工具定义（宿主 ToolDefinition 契约：output 必填声明，§8 首段/P3 §4.4 并发分流）。 */
export function createContextRetrieveTool(deps: ContextRetrieveDeps) {
  const { adapter, store } = deps;
  const writeFileImpl: RetrieveFileWriter = deps.writeFile ?? defaultRetrieveFileWriter;
  const resolveCwd: ResolveWorkspaceCwd = deps.resolveWorkspaceCwd ?? defaultResolveWorkspaceCwd;

  return {
    name: CONTEXT_RETRIEVE_TOOL_NAME,
    description:
      'Retrieve verbatim original text by stable history block number hN (including '
      + 'blocks already compressed away; numbers never change). A live surface block '
      + 'bN is accepted only when it currently exists and maps uniquely to one hN '
      + '(the receipt annotates the actual hN); otherwise it is rejected with guidance '
      + 'to use hN. Large blocks paginate by character offset/limit or mode '
      + 'head|tail|window; the receipt reports total length, truncation and the next '
      + 'offset. When you do not know the hN, use context_search to locate it first, '
      + 'then retrieve by hN — a narrow window, or toFile for a large block. Batch '
      + 'form: pass items[] (max 20) instead of ref; each item is judged independently '
      + 'and reported in results with its own window and destination. Top-level ok is '
      + 'true only when no item failed; on ok=false read results per item — successful '
      + 'items are still delivered. Set toFile:true to write the text to a generated '
      + 'file under .dsh_context_strata/ in the workspace root instead of returning it '
      + 'inline (rules in the parameter). Inline retrieval is read-only; toFile writes '
      + 'only inside that managed directory.',
    parameters: {
      type: 'object',
      properties: {
        ref: { type: 'string' },
        items: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              ref: { type: 'string' },
              offset: { type: 'integer' },
              limit: { type: 'integer' },
              mode: { type: 'string', enum: ['head', 'tail', 'window'] },
              toFile: { type: 'boolean', description: 'boolean switch; same rules as the top-level toFile parameter (window and destination are per item)' },
            },
            additionalProperties: false,
          },
        },
        offset: { type: 'integer' },
        limit: { type: 'integer' },
        mode: { type: 'string', enum: ['head', 'tail', 'window'] },
        toFile: { type: 'boolean', description: 'boolean switch; true writes the text to a generated file under .dsh_context_strata/ in the workspace root instead of returning it inline. There is no path parameter: the plugin generates the file name, an explicit window writes that window, and repeating an export overwrites only the plugin\'s own copy' },
      },
      additionalProperties: false,
    },
    isConcurrencySafe: (args: unknown) => !hasToFileTrue(args),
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
          results: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                itemIndex: { type: 'number' },
                ref: { type: 'string' },
                outcome: { type: 'string' },
                destination: { type: 'string' },
                resolvedRef: { type: 'string' },
                kind: { type: 'string' },
                shadowed: { type: 'boolean' },
                content: { type: 'string' },
                offset: { type: 'number' },
                returnedChars: { type: 'number' },
                writtenTo: { type: 'string' },
                writtenChars: { type: 'number' },
                totalChars: { type: 'number' },
                truncated: { type: 'boolean' },
                // 非截断时回 null：宿主子集不支持 type 数组（注册期拒），exact-one oneOf 为合法联合写法
                nextOffset: { oneOf: [{ type: 'number' }, { type: 'null' }] },
                code: { type: 'string' },
                detail: { type: 'string' },
                retryable: { type: 'boolean' },
              },
              required: ['itemIndex', 'outcome'],
              additionalProperties: true,
            },
          },
          ref: { type: 'string' },
          resolvedRef: { type: 'string' },
          kind: { type: 'string' },
          shadowed: { type: 'boolean' },
          destination: { type: 'string' },
          content: { type: 'string' },
          offset: { type: 'number' },
          returnedChars: { type: 'number' },
          writtenTo: { type: 'string' },
          writtenChars: { type: 'number' },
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

        const normalized = normalizeRetrieveArgs(args);
        if (!normalized.ok) {
          return retrieveFailure({
            code: INVALID_RETRIEVE_ARGS_CODE,
            detail: normalized.detail,
            retryable: true,
          });
        }
        const { single, raws } = normalized;
        const validations = raws.map((raw) => validateRetrieveItemFields(raw));

        // 单 ref 简写字段失败先行（沿现行「解析先于原文面」序，B-1 镜像整形返回）
        if (single && !validations[0].ok) {
          const v0 = validations[0] as { ok: false; detail: string };
          const echo = typeof raws[0].ref === 'string' && raws[0].ref.length > 0 ? raws[0].ref : undefined;
          return singleFailureValue(retrieveItemFailure({
            itemIndex: 0,
            ...(echo !== undefined ? { ref: echo } : {}),
            code: INVALID_RETRIEVE_ARGS_CODE,
            detail: v0.detail,
            retryable: true,
          }));
        }

        // §10 重建期：原文索引未就绪 → 结构化回执，永不残缺
        const texts = await resolveOriginTexts(adapter, store, session, snapshot);
        if (texts === undefined) {
          const singleRef = single && typeof raws[0].ref === 'string' ? raws[0].ref : undefined;
          return retrieveFailure({
            code: INDEX_REBUILDING_CODE,
            detail: 'original-text index is still rebuilding for this session; retry shortly (use context_status meanwhile)',
            retryable: true,
            ...(singleRef !== undefined ? { ref: singleRef } : {}),
          });
        }

        const occupied = new Map<string, number>();
        const results: RetrieveItemValue[] = [];
        const textBlocks: string[] = [];

        const processItem = async (itemIndex: number): Promise<void> => {
          const raw = raws[itemIndex];
          const refEcho = typeof raw.ref === 'string' && raw.ref.length > 0 ? raw.ref : undefined;
          const fail = (code: string, detail: string, retryable: boolean, extra?: Partial<RetrieveItemValue>) => {
            const item = retrieveItemFailure({
              itemIndex,
              ...(refEcho !== undefined ? { ref: refEcho } : {}),
              code,
              detail,
              retryable,
              ...(extra?.resolvedRef !== undefined ? { resolvedRef: extra.resolvedRef } : {}),
              ...(extra?.kind !== undefined ? { kind: extra.kind } : {}),
              ...(extra?.shadowed !== undefined ? { shadowed: extra.shadowed } : {}),
            });
            results[itemIndex] = item;
            textBlocks[itemIndex] = `- item ${itemIndex} ${code}: ${detail} (retryable=${retryable})`;
          };

          const validation = validations[itemIndex];
          if (!validation.ok) {
            fail(INVALID_RETRIEVE_ARGS_CODE, validation.detail, true);
            return;
          }
          const { ref, offset, limit, mode, toFile } = validation.value;
          const explicitWindow = offset !== undefined || limit !== undefined || mode !== undefined;

          // ③ 落盘可得性（纯取值，先于寻址）
          let base: string | undefined;
          let sessionId: string | undefined;
          if (toFile === true) {
            try { base = resolveCwd(session); } catch { base = undefined; }
            const rawId = (session as any)?.id;
            sessionId = typeof rawId === 'string' ? rawId : rawId == null ? undefined : String(rawId);
            if (
              typeof base !== 'string' || base.length === 0 || !isAbsolute(base)
              || sessionId === undefined || !SESSION_ID_SAFE.test(sessionId) || sessionId.length > 180
            ) {
              fail(
                TO_FILE_UNAVAILABLE_CODE,
                'toFile needs a workspace base and a path-safe session id; omit toFile to retrieve inline',
                true,
              );
              return;
            }
          }

          // ④ 双命名空间规则（§8.3）：hN 直取；bN 仅存活且唯一映射时受理并标注
          let block: HistoryBlock | undefined;
          let resolvedRef: HistoryBlockId | undefined;
          let requestedRef: string | undefined;
          if (/^h\d+$/.test(ref)) {
            block = snapshot.historyBlocks.find((b) => b.id === ref);
            if (block === undefined) {
              fail(
                HISTORY_BLOCK_NOT_FOUND_CODE,
                `history block ${ref} not in current snapshot (valid ${historyRange(snapshot)})`,
                false,
              );
              return;
            }
            resolvedRef = block.id;
          } else if (/^b\d+$/.test(ref)) {
            requestedRef = ref;
            const surfaceBlock = snapshot.surfaceBlocks.find((b) => b.id === ref);
            if (surfaceBlock === undefined) {
              fail(
                DUAL_NAMESPACE_REF_CODE,
                `surface block ${ref} is not alive on the current surface (live: ${surfaceRange(snapshot)}); `
                  + 'surface numbers are snapshot-scoped — retrieve by stable history block hN instead (see context_status)',
                true,
              );
              return;
            }
            const mapped = snapshot.bridge.get(ref as SurfaceBlockId) ?? [];
            if (mapped.length !== 1) {
              fail(
                DUAL_NAMESPACE_REF_CODE,
                `surface block ${ref} does not map uniquely to one history block `
                  + `(mapped: ${mapped.length > 0 ? mapped.join(', ') : 'none'}); retrieve by the exact history block hN instead`,
                true,
              );
              return;
            }
            resolvedRef = mapped[0];
            block = snapshot.historyBlocks.find((b) => b.id === resolvedRef);
            if (block === undefined) {
              fail(
                HISTORY_BLOCK_NOT_FOUND_CODE,
                `history block ${resolvedRef} (via ${ref}) not in current snapshot (valid ${historyRange(snapshot)})`,
                false,
              );
              return;
            }
          } else {
            fail(
              INVALID_RETRIEVE_ARGS_CODE,
              `ref must be a history block hN (stable) or a live surface block bN; got ${JSON.stringify(ref)}`,
              true,
            );
            return;
          }

          const found = { resolvedRef, kind: block.kind, shadowed: block.shadowed };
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
              fail(
                INVALID_RETRIEVE_ARGS_CODE,
                `args.offset ${start} exceeds block length ${total} characters`,
                true,
                found,
              );
              return;
            }
            end = Math.min(total, start + lim);
          }

          const content = text.slice(start, end);
          const truncated = start > 0 || end < total;
          const annotation = requestedRef !== undefined && requestedRef !== resolvedRef
            ? `\n${requestedRef} resolved to ${resolvedRef} via current bridge`
            : '';

          if (toFile === true) {
            // ⑥ 落点派生、占键与写入（规划期登记占键，与写入成败无关）
            const filename = retrieveFileName(sessionId as string, resolvedRef as string, explicitWindow ? { start, end } : null);
            if (filename === null) {
              fail(
                TO_FILE_UNAVAILABLE_CODE,
                'toFile needs a workspace base and a path-safe session id; omit toFile to retrieve inline',
                true,
                found,
              );
              return;
            }
            const managedDir = join(base as string, RETRIEVE_MANAGED_DIR);
            const target = join(managedDir, filename);
            if (dirname(target) !== managedDir) {
              fail(TO_FILE_WRITE_FAILED_CODE, `${target}: managed path assertion failed`, false, found);
              return;
            }
            const prior = occupied.get(filename);
            if (prior !== undefined) {
              fail(
                DUPLICATE_TO_FILE_PATH_CODE,
                `items[${itemIndex}] resolves to the same managed file as items[${prior}] (${filename})`,
                true,
                found,
              );
              return;
            }
            occupied.set(filename, itemIndex);
            try {
              await writeFileImpl(target, content);
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              fail(TO_FILE_WRITE_FAILED_CODE, `${target}: ${msg}`, false, found);
              return;
            }
            const header = `${CONTEXT_RETRIEVE_TOOL_NAME} ok: ${resolvedRef} (${block.kind}`
              + `${block.shadowed ? ', shadowed' : ''}) written to ${target} (${content.length} of ${total} chars)`
              + (truncated ? ` (window ${start}..${end})` : '');
            results[itemIndex] = {
              itemIndex,
              ref,
              outcome: 'ok',
              destination: 'file',
              resolvedRef,
              kind: block.kind,
              shadowed: block.shadowed,
              offset: start,
              writtenTo: target,
              writtenChars: content.length,
              totalChars: total,
              truncated,
              nextOffset: end < total ? end : null,
            };
            textBlocks[itemIndex] = header + annotation;
            return;
          }

          const header = `${CONTEXT_RETRIEVE_TOOL_NAME} ok: ${resolvedRef} (${block.kind}`
            + `${block.shadowed ? ', shadowed' : ''}) chars ${start}..${end} of ${total}`
            + (truncated ? ` (truncated; continue with offset=${end})` : '');
          results[itemIndex] = {
            itemIndex,
            ref,
            outcome: 'ok',
            destination: 'context',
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
          textBlocks[itemIndex] = header + annotation + '\n' + content;
        };

        for (let i = 0; i < raws.length; i += 1) {
          await processItem(i);
        }

        const okCount = results.filter((r) => r.outcome === 'ok').length;
        const failCount = results.length - okCount;
        const allOk = failCount === 0;

        if (single) {
          const item = results[0];
          if (!allOk) return singleFailureValue(item);
          const { outcome: _outcome, itemIndex: _itemIndex, ...mirror } = item;
          return {
            ok: true,
            text: textBlocks[0],
            visible: true,
            results,
            ...mirror,
          };
        }

        const headerLine = `${CONTEXT_RETRIEVE_TOOL_NAME}: ${okCount} ok, ${failCount} failed`;
        const body = results.map((r, i) => (r.outcome === 'ok' ? `- item ${i} ${textBlocks[i]}` : textBlocks[i]));
        return {
          ok: allOk,
          text: `${headerLine}\n${body.join('\n')}`,
          visible: true,
          results,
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
  void config;

  return {
    name: CONTEXT_SEARCH_TOOL_NAME,
    description:
      'Substring search over all original blocks and all summary/checkpoint blocks. '
      + 'Each hit reports the stable history block hN, a context-truncated snippet, '
      + 'whether the block is currently compressed (shadowed) and its live surface '
      + 'block bN or null. Hit blocks are capped by limit (truncation flagged); use '
      + 'context_retrieve on an hN for exact text (narrow window or toFile). Read-only.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        limit: { type: 'integer' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    isConcurrencySafe: () => true,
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
                shadowed2: { type: 'boolean' },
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
