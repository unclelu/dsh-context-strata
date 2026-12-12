/**
 * standing key 派生与可降级登记表（standing 保护分级设计 §4.1/§4.2）。
 *
 * 纯核心层（零宿主 import）：`standingKeyOf` 只做字段拼装、不做策略判断，
 * 「能否只保最新一块」全看 `STANDING_POLICY` 表——新增 kind/form 只在表里
 * 缺席，不在代码里分叉（表外一律 `protect-all`，fail-closed 宁可多保）。
 *
 * key 必须对齐 producer 的去重单位：宿主三类注入的生产者保留「仍在表面上的
 * 最新一份」，不是每一份，故同一 producer+用途的块共用一个 key。
 */

/** 某 key 的保护策略：`latest-only` = 只保表面最新一块；`protect-all` = 全部恒保护。 */
export type StandingPolicy = 'latest-only' | 'protect-all';

/**
 * 表外键等于 `protect-all`：唯一登记入口是 `LATEST_ONLY_KEYS`，其余情况
 * （含 `undefined`、`:unknown`、agent-instructions 整族）自然落全保。
 */
const LATEST_ONLY_REGISTRY: readonly string[] = Object.freeze([
  // rc.5 `core/agent-loop/src/runtime-context.ts:124-181`：RuntimeContextProjection
  // 取「可见且 seq 最大」的 snapshot，`project()` 仅当 sections 深度不等才发新消息；
  // 旧快照被压不影响 retained，故被取代的旧块可压。复核日期 2026-12-12。
  'runtime-context:snapshot',
  // rc.5 `skill/tool-skill/src/index.ts:381-398`：自 seq-1 逆序扫描，不可见者跳过
  // 继续扫，取「第一条可读且 surface 可见」的 catalog；旧 catalog 被压不重发。
  // 复核日期 2026-12-12。
  'skill-catalog:catalog',
]);

/** 已登记为 `latest-only` 的键（供派生点建 `lastByKey` 用；只读快照）。 */
export const LATEST_ONLY_KEYS: ReadonlySet<string> = new Set(LATEST_ONLY_REGISTRY);

/** 键的保护策略；表外键（含 `undefined` 与 `:unknown`）一律 `protect-all`。 */
export function policyFor(key: string | undefined): StandingPolicy {
  return key !== undefined && LATEST_ONLY_KEYS.has(key) ? 'latest-only' : 'protect-all';
}

/**
 * 熟悉的白名单三 kind（adapter 的 standing 判定与之同源，见 `isStandingSourceKind`）。
 */
function isStandingSourceKind(kind: string): boolean {
  return kind === 'agent-instructions' || kind === 'runtime-context' || kind === 'skill-catalog';
}

/** 宿主 source 的最小只读面（adapter 从 `message.source` 取出；缺失字段全按未声明处理）。 */
export interface StandingSourceLike {
  readonly kind?: unknown;
  readonly form?: unknown;
  readonly baseline?: unknown;
}

/**
 * 从宿主 `source` 派生 standing key（§4.1 表）：
 *
 * | source.kind | 条件 | key |
 * |---|---|---|
 * | `runtime-context` | `form==='snapshot'` | `runtime-context:snapshot` |
 * | `runtime-context` | 其它非空 form | `runtime-context:<form>` |
 * | `runtime-context` | form 缺失/非法 | `runtime-context:unknown` |
 * | `skill-catalog` | `form==='catalog'` 或缺失 | `skill-catalog:catalog` |
 * | `skill-catalog` | 其它 form | `skill-catalog:<form>` |
 * | `agent-instructions` | `baseline===true` | `agent-instructions:baseline` |
 * | `agent-instructions` | 其余 | `agent-instructions:delta` |
 * | 其它 kind | —— | `undefined`（不是 standing 块） |
 *
 * 缺 form 是存量真实形态（rc.5 `llm/src/message.ts:86-87` 允许无 form，
 * v3→v4 迁移产物也只有 `{kind:'runtime-context'}`），故显式落 `:unknown`
 * 而不是拼出 `:undefined`。
 */
export function standingKeyOf(source: StandingSourceLike | undefined): string | undefined {
  const kind = source?.kind;
  if (typeof kind !== 'string' || !isStandingSourceKind(kind)) return undefined;
  const form = source?.form;
  const namedForm = typeof form === 'string' && form.length > 0 ? form : undefined;
  if (kind === 'runtime-context') {
    return namedForm === undefined ? 'runtime-context:unknown' : `runtime-context:${namedForm}`;
  }
  if (kind === 'skill-catalog') {
    return `skill-catalog:${namedForm ?? 'catalog'}`;
  }
  return source?.baseline === true ? 'agent-instructions:baseline' : 'agent-instructions:delta';
}

/** adapter 判定 standing 块的唯一依据（与 `standingKeyOf` 的白名单同源）。 */
export function isStandingSourceKindOf(source: StandingSourceLike | undefined): boolean {
  const kind = source?.kind;
  return typeof kind === 'string' && isStandingSourceKind(kind);
}
