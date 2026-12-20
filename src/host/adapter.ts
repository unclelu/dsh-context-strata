/**
 * 宿主适配层：唯一解释宿主契约的层，
 * 除本文件与入口层（index.ts 的 createUserMessage/Service 基类、
 * tools/compress.ts 的检查点消息组装）外，任何 src 文件不得 import
 * `dsh-*`（测试除外）。核心层只见译文类型。入口层组装检查点的依据是
 * 入口层转换点单源定案（UserMessage 由入口层在调用点构造、宿主类型只许出现于
 * 入口/适配边界）；本层五动作不变，落盘只经 `appendBatch`。
 * 同装双压只读检测面（增补，非落盘动作）：`isSelectorPrunerPresent`。
 * 只读扩面（新读面先扩 adapter 再消费）：`getOriginTexts`
 * 返回投影 unit `apply` 折叠期捕获的节点原文 seq→text 易失索引（side-map
 * 捕获面）；未就绪（未注册 / 未走完一遍 apply / 检查点恢复前缀缺失）返回
 * undefined，工具层据此回 INDEX_REBUILDING——原文永不进 ProjectionState
 * 或持久 checkpoint。
 *
 * 五动作定案签名：
 * - `getSnapshot(session, agent?, intent?, reuseCalibrateTokens?)` — 一份不可变快照；
 *   `intent='step'`（默认）增量计量，`'calibrate'` 在快照构建内调一次全量
 *   `measure()`；传入 `reuseCalibrateTokens` 时复用该已铸品牌总量、不再调
 *   `measure()`（判定轮同源复用）。校准触发点登记修订（取代「校准触发归快照构建」单点定案）：`sampleAnchor()` 为新的校准
 *   触发点，每 pre-step 至多一次 `measure()` 由采样面承担，命中档位后的
 *   calibrate 快照以复用入参同源总量构建；调用方永不单独调 `measure()`，
 *   两个触发点之外无第三处，不留双定案。
 *   一处签名扩展登记：返回 `SnapshotResult = Snapshot | (GateResult & {ok:false})`
 *   ——错误只以结构化回执越界，锚点缺失须回结构化失败而非裸抛/错误块表，此通道由此要求；原定案裸 `Snapshot` 无法表达。
 * - `appendBatch(session, inputs)` — 过适配层锁门（LOCKED/ORPHAN_START，
 *   foldCompactionLock 同口径）后一次 `session.append` 批量落盘；
 *   锁门归属适配层（Session.append 本身零校验）。
 * - `injectNudge(session, msg)` — 经 `ctx.agents.get(session.id)` 解析 agent
 *   后 `agent.inject(msg)`；Session 本身无 inject（0.3.0-rc.1 实测），agent 未找到
 *   时 fire-and-forget 静默跳过。
 * - `getRoute(session, agent?)` — 定义为 `getSnapshot(...).route`（单源，
 *   第二信源直查禁止）；双缺失 → null，调用方落盘前拒 NO_ROUTE。
 * - `registerProjectionUnit()` — 初始化时 await 注册 host-only unit
 *   （key `context-strata:blocks`，stateVersion 以 projection-unit.ts 单源为准，plain JSON）。
 *
 * 宿主事件 → CoreEvent 翻译（`translateSessionEvent` 契约）：
 * 分段权威字段是译文 `nodeKind`（见 core/projection.ts 文件头登记）。
 * 节点资格唯一权威为宿主 surface eligibility（`isSurfaceEligibleType`）：非 eligible 类型无论 payload 形状或 surfaceOp 一律不成节点；
 * 五种已知 eligible 类型按映射译已知 kind；eligible 但 strata 未知的新类型
 * → `nodeKind: 'unknown'` fail-closed（未知节点门兜底链的译文端）。
 * 检查点识别：消息 source.kind === 'compact-checkpoint'（与宿主
 * `isCompactCheckpointSource` 同口径的 kind 判定，适配层内解释一次）。
 * standing 识别：user/message 且 source.kind ∈ {agent-instructions,
 * runtime-context, skill-catalog}（宿主环境注入白名单，恒受保护；
 * producer 可见性去重机理见 translateSessionEvent 分支注释）。
 *
 * 计量接线：翻译期对节点消息调用宿主 `tokenMeter.estimateMessage`
 * 定价写入 `CoreEvent.tokens`，与 `measure().nodes[].heuristicTokens`
 * 逐块同口径（surface-fold 的 planSurfaceTokens 同式）；tokenMeter 未装配
 * 时 tokens 缺失，reducer 回退占位口径（纯测试路径）。
 */
import type { Context } from '@deepseek-ai/cordis';
import type { UserMessage } from '@deepseek-ai/dsh-llm';
import { isSurfaceEligibleType, type Session } from '@deepseek-ai/dsh-session';
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection';
import { estimateToolsTokens } from '@deepseek-ai/dsh-token-meter/estimate';
import { z } from 'zod';
import {
  ProjectionAnchorError,
  STRATA_COMPACTION_ID_PREFIX,
  applyCoreEvent,
  emptyProjectionState,
  iterChunks,
  type ProjectionState,
} from '../core/projection.js';
import { buildSnapshot } from '../core/snapshot.js';
import { isStandingSourceKindOf, standingKeyOf } from '../core/standing-policy.js';
import { assessSurface } from '../core/assessment.js';
import { planCandidates } from '../core/candidates.js';
import { buildCompressionView, emptyCompressionView, type CompressionView } from '../core/viewmodel.js';
import { compressionViewSchema } from './view-schema.js';
import type { PluginConfig } from '../config.js';
import {
  mintCalibrateTokens,
  mintStepTokens,
  type AnchorSample,
  type CalibrateTokens,
  type CoreEvent,
  type CoreNodeKind,
  type GateResult,
  type Snapshot,
  type SnapshotRoute,
  type StepTokens,
  type StrataTransactionKind,
  type SurfaceBlockId,
} from '../core/types.js';
import { PROJECTION_STATE_VERSION, PROJECTION_UNIT_KEY } from './projection-unit.js';
import { createWarnOnce } from './warn-once.js';
import {
  parseContextWindow,
  parseEstimateTokens,
  parseTokenMeasurement,
} from './measurement.js';
import './sources.js';

export type SurfaceEligibilityPredicate = (type: string) => boolean;

/** 批量落盘输入：宿主 append 元组 `[type, data, intent?]`（意图含 surfaceOp/sourceEventSeqs）。 */
export type AppendInput = readonly [type: string, data: unknown, intent?: unknown];

/** appendBatch 五动作回执（定案形状）。 */
export type AppendResult = { ok: true; seqs: number[] } | (GateResult & { ok: false });

/** getSnapshot 回执（签名扩展登记见文件头）。 */
export type SnapshotResult = Snapshot | (GateResult & { ok: false });

export function isGateFailure(r: SnapshotResult): r is GateResult & { ok: false } {
  return (r as { ok?: unknown }).ok === false;
}

/**
 * 压缩页签按需读取回执：只返回足以渲染的完整视图，或明确状态。
 * `pending`：重折已结束但原文覆盖仍不足（不把残缺视图标 ready）；
 * `error`：读取/重建失败，可重试（不把空视图伪装成 ready）。
 */
export type CompressionViewReadResult =
  | { status: 'ready'; view: CompressionView }
  | { status: 'pending' }
  | { status: 'error'; code: string; message: string; retryable: boolean };

/** agent 入参的最小结构面（只需 options 供 route 回落；session 供调用方校验）。 */
export interface AgentLike {
  options?: { provider?: string | undefined; model?: string | undefined };
  session?: Session;
}

export interface SessionLike {
  id: unknown;
}

/**
 * 同装双压检测信号（定案）：improved 选择器 pruner 注册的检索工具名。
 * 取证：上游 README 公开面（`dsh-context-compression-improved` 注册
 * `context_compression_retrieve`）；真实同装环境未在本机复现，信号登记为
 * 「上游公开注册名」口径，局限见检测方法注释。
 */
export const SELECTOR_PRUNER_TOOL_NAME = 'context_compression_retrieve';

/** 同装双压拒执行错误码。 */
export const SELECTOR_PRUNER_PRESENT_CODE = 'SELECTOR_PRUNER_PRESENT';

/**
 * 本插件压缩事务 id 铸造：`strata:` 前缀 + 时间/随机序（origin 判别依据，见 projection.ts 登记）。
 * 带 `kind`（非 compress）时在前缀后插种类段 `strata:<kind>:`，供投影按
 * `classifyStrataKind` 判别 retire/rewrite/restore；无参/`compress` 保持既有形状逐字不变。
 */
export function mintStrataCompactionId(kind?: StrataTransactionKind): string {
  const rand = Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
  const segment = kind !== undefined && kind !== 'compress' ? `${kind}:` : '';
  return `${STRATA_COMPACTION_ID_PREFIX}${segment}${Date.now().toString(36)}-${rand}`;
}

/** 宿主会话事件的最小结构面（翻译入口；真实事件与受控样本同走此面）。 */
export interface HostSessionEventLike {
  seq: number;
  type: string;
  data?: Record<string, unknown>;
  surfaceOp?: { op?: unknown; startSeq?: unknown; endSeq?: unknown } | string;
  sourceEventSeqs?: readonly unknown[];
}

/** 节点计量器：宿主面经计量解析边界收窄（measurement.ts），非有限回 undefined 哨兵。 */
type MessageEstimator = (message: unknown) => number | undefined;

/** 宿主 `deriveEventMessage` 同口径的消息派生（surface.ts 实测形状）：空内容系统类消息 → null。 */
function deriveHostMessage(
  event: HostSessionEventLike,
  isEligible: SurfaceEligibilityPredicate,
): Record<string, unknown> | null {
  if (!isEligible(event.type)) return null;
  const data = event.data ?? {};
  switch (event.type) {
    case 'user/message':
      return data;
    case 'system/message':
    case 'developer/message':
    case 'assistant/message': {
      const msg = data.message as Record<string, unknown> | undefined;
      if (msg === undefined || msg === null) return null;
      const content = Array.isArray(msg.content) ? msg.content : [];
      return content.length === 0 ? null : msg;
    }
    case 'tool/result': {
      const msg = data.message as Record<string, unknown> | undefined;
      return msg ?? null;
    }
    default: {
      // eligible 未知类型的候选派生（资格已由上方谓词门判定，payload 形状
      // 不参与资格判定）：data.message 或 data 本身带 content 数组时给出
      // 消息候选，由 translateSessionEvent 标 unknown（fail-closed）；
      // 无候选 → null。非 eligible 类型已在首行恒回 null，不达此分支。
      const candidate = (data.message ?? (Array.isArray(data.content) ? data : undefined)) as
        | Record<string, unknown>
        | undefined;
      if (candidate === undefined || candidate === null || typeof candidate !== 'object') return null;
      const content = Array.isArray(candidate.content) ? candidate.content : [];
      return content.length === 0 ? null : candidate;
    }
  }
}

/** 消息文本提取：text blocks 拼接（与 side-map 原文口径一致）。 */
function extractText(message: Record<string, unknown> | null): string {
  if (message === null) return '';
  const content = Array.isArray(message.content) ? (message.content as Record<string, unknown>[]) : [];
  let out = '';
  for (const block of content) {
    if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      out += block.text;
    }
  }
  return out;
}

/**
 * 宿主事件 → CoreEvent 翻译（契约解释点，adapter 测试锁定口径）。
 * `estimateTokens` 缺省时节点 tokens 不填（reducer 占位回退）。
 * `isEligible` 缺省为宿主谓词 `isSurfaceEligibleType`（资格唯一权威，
 * 见文件头契约登记）；谓词注入仅供未知 eligible 分支单测。
 */
export function translateSessionEvent(
  event: HostSessionEventLike,
  estimateTokens?: MessageEstimator,
  isEligible: SurfaceEligibilityPredicate = isSurfaceEligibleType,
): CoreEvent {
  const data: Record<string, unknown> = event.data ?? {};
  const message = deriveHostMessage(event, isEligible);
  const source = (message?.source ?? undefined) as Record<string, unknown> | undefined;
  const sourceKind = typeof source?.kind === 'string' ? source.kind : undefined;

  let nodeKind: CoreNodeKind | undefined;
  if (!isEligible(event.type)) {
    nodeKind = undefined;
  } else if (sourceKind === 'compact-checkpoint') {
    nodeKind = 'checkpoint';
  } else if (event.type === 'user/message' && isStandingSourceKindOf(source)) {
    // 宿主环境注入白名单（白名单与 key 派生单源于
    // `core/standing-policy.ts`）：AGENTS.md 基线 / 运行时快照 / 技能目录三
    // producer 均按「最新消息仍在可见表面」去重，被压入 shadow 即在下一
    // pre-step 原样重发。time-context 不入选（按时间变化触发、内容会过期）。
    // 仅限 user/message：system 头豁免依赖 kind='system'，误改类会破坏该不变量。
    nodeKind = 'standing';
  } else if (event.type === 'system/message') {
    nodeKind = 'system';
  } else if (event.type === 'developer/message') {
    nodeKind = 'developer';
  } else if (event.type === 'user/message') {
    nodeKind = 'user';
  } else if (event.type === 'assistant/message') {
    nodeKind = 'assistant';
  } else if (event.type === 'tool/result') {
    nodeKind = 'tool-result';
  } else {
    // eligible 但 strata 未知的新类型 → unknown（未知节点门 fail-closed 保留）
    nodeKind = 'unknown';
  }

  const text = extractText(message);

  let tokens: number | undefined;
  if (nodeKind !== undefined) {
    if (message === null) {
      tokens = 0;
    } else if (estimateTokens !== undefined) {
      const priced = estimateTokens(message);
      tokens = typeof priced === 'number' && Number.isFinite(priced) && priced >= 0 ? priced : undefined;
    }
  }

  const rawCompactionId = data.compactionId ?? source?.compactionId;
  const compactionId = rawCompactionId !== undefined && rawCompactionId !== null
    ? String(rawCompactionId)
    : undefined;

  const turnRaw = data.turn;
  const turn = typeof turnRaw === 'number' ? turnRaw : turnRaw === null ? null : undefined;

  const shadowedSeqs = Array.isArray(data.shadowedSeqs)
    ? (data.shadowedSeqs as unknown[]).map((v) => Number(v))
    : undefined;
  const shadowedTokenCount = typeof data.shadowedTokenCount === 'number' && Number.isFinite(data.shadowedTokenCount)
    ? data.shadowedTokenCount
    : undefined;

  // standing 分组键（standing 分级）：只在判成 standing 时派生，
  // 其余一律不带。派生失败（理论上不会发生）时留空缺键——派生点按表外
  // `protect-all` 处理，fail-closed 不静默降级。
  const standingKey = nodeKind === 'standing' ? standingKeyOf(source) : undefined;

  const op = event.surfaceOp;
  const surfaceOp = op !== undefined && typeof op === 'object' && op !== null && op.op === 'replace'
    ? { op: 'replace' as const, startSeq: Number(op.startSeq), endSeq: Number(op.endSeq) }
    : undefined;

  // 工具名：顶层 `tool/call` 与 PTC 子调用 `tool/ptc-dispatch`
  // 都带 `data.name`。`tool/ptc-dispatch-start` 不取（与 settle 成对，取了会一次调用记两次）；
  // 无名调用 fail-closed 不计数。
  const toolName = (event.type === 'tool/call' || event.type === 'tool/ptc-dispatch')
    && typeof data.name === 'string' && data.name.length > 0
    ? data.name
    : undefined;

  return {
    seq: event.seq,
    type: event.type,
    ...(nodeKind !== undefined ? { nodeKind } : {}),
    text,
    ...(event.sourceEventSeqs !== undefined
      ? { sourceEventSeqs: [...event.sourceEventSeqs].map((v) => Number(v)) }
      : {}),
    ...(surfaceOp !== undefined ? { surfaceOp } : {}),
    ...(compactionId !== undefined ? { compactionId } : {}),
    ...(turn !== undefined ? { turn } : {}),
    ...(shadowedSeqs !== undefined ? { shadowedSeqs } : {}),
    ...(shadowedTokenCount !== undefined ? { shadowedTokenCount } : {}),
    ...(data.error !== undefined ? { error: true } : {}),
    ...(toolName !== undefined ? { toolName } : {}),
    ...(standingKey !== undefined ? { standingKey } : {}),
    // sourceKind 透传：与 standingKey 同路径自 message.source 原样搬运，
    // 只透传不推断；缺失（旧日志/无 source 消息）省略，由投影按普通块处理。
    ...(sourceKind !== undefined ? { sourceKind } : {}),
    ...(tokens !== undefined ? { tokens } : {}),
  };
}

/** 投影状态 zod schema（注册面）：与 ProjectionState 形状逐字对齐，strict 防漂移。 */
export function projectionStateSchema() {
  const node = z.object({
    seq: z.number(),
    kind: z.string(),
    tokens: z.number(),
    // v5（standing 分级）：恢复期 `stateSchema.parse` 会跑在
    // 持久化节点上，`.strict()` 下漏这个字段=「装上当天好用、重启后整片坏」。
    standingKey: z.string().optional(),
    // v6：sourceKind 同纪律——恢复期 parse 漏此字段会整片拒绝恢复。
    sourceKind: z.string().optional(),
  }).strict();
  const lockRef = z.object({ compactionId: z.string(), seq: z.number() }).strict();
  return z.object({
    generation: z.number(),
    openTurn: z.union([z.number(), z.null()]),
    lock: z.object({
      active: lockRef.optional(),
      orphanStart: lockRef.optional(),
    }).strict(),
    surfaceChunks: z.array(z.array(node)),
    historyChunks: z.array(z.array(node)),
    shadowedSeqs: z.array(z.number()),
    checkpointSources: z.record(z.string(), z.array(z.number())),
    seenNodeEvent: z.boolean(),
    headSystemSeq: z.union([z.number(), z.null()]),
    pendingStarts: z.array(z.object({
      compactionId: z.string(),
      seq: z.number(),
      sawTurnEndAfter: z.boolean(),
      superseded: z.boolean(),
    }).strict()),
    pendingSummaries: z.record(z.string(), z.object({
      shadowedSeqs: z.array(z.number()),
      shadowedTokenCount: z.number().optional(),
    }).strict()),
    modelStepsCompleted: z.number(),
    compressCompleted: z.number(),
    nativeCompressCompleted: z.number(),
    toolCalls: z.record(z.string(), z.number()),
    // v7：退休检查点集合，恢复期 parse 漏此字段会整片拒绝恢复（同 sourceKind 纪律）。
    retiredCheckpointSeqs: z.array(z.number()),
    compressTransactions: z.array(z.object({
      compactionId: z.string(),
      origin: z.enum(['plugin', 'native']),
      // v7：台账种类，老行缺失合法。
      kind: z.enum(['compress', 'retire', 'rewrite', 'restore']).optional(),
      shadowedSeqs: z.array(z.number()),
      shadowedTokenCount: z.number().optional(),
      endSeq: z.number(),
    }).strict()),
  }).strict();
}

/** 空历史时的共享空捕获面（覆盖真空成立，避免 undefined 误判重建期）。 */
const EMPTY_ORIGIN_TEXTS: ReadonlyMap<number, string> = new Map();

/**
 * 投影表面节点 tokens 和（单源）：`#computeStepTokens` 与只读压缩视图的
 * 快照 stepTokens 共用；逐字出自拆分前 `#computeStepTokens` 内联式。
 */
export function surfaceTokensOf(state: ProjectionState): number {
  return [...iterChunks(state.surfaceChunks)].reduce((sum, n) => sum + n.tokens, 0);
}

/**
 * 原文覆盖判定（单源）：history 视图每条 seq 均在捕获 Map 中。
 * `getOriginTexts` 的 covered 闭包与 `#buildView` 共用；空历史真空成立。
 */
export function textsCoverHistory(
  state: ProjectionState,
  texts?: ReadonlyMap<number, string>,
): boolean {
  for (const n of iterChunks(state.historyChunks)) {
    if (texts?.has(n.seq) !== true) return false;
  }
  return true;
}

/** route 解析链：requestHeader().config（双非空）> agent.options；双缺失 undefined。 */
function resolveRoute(session: Session, agent?: AgentLike): SnapshotRoute | undefined {
  try {
    const config = session.requestHeader?.()?.config as
      | { provider?: unknown; model?: unknown }
      | undefined;
    if (config !== undefined && config.provider && config.model) {
      return { provider: String(config.provider), model: String(config.model) };
    }
  } catch {
    // header 读取失败按缺失降级，走 agent 回落
  }
  const options = agent?.options;
  if (options !== undefined && options.provider && options.model) {
    return { provider: options.provider, model: options.model };
  }
  return undefined;
}

/**
 * 宿主适配器（无状态门面：ctx 持有、session 显式传入）。
 * 构造时可注入既有 handle（测试接缝：锚点错误路径以 stub handle 锁定）；
 * 正常路径经 `registerProjectionUnit()` 取得。
 */
export class HostAdapter {
  readonly #ctx: Context;
  /** 冻结归一配置（只读压缩视图候选规划入参；生产由 installStrata 必传，缺省时候选集恒空）。 */
  readonly #config: PluginConfig | undefined;
  #handle: ProjectionHandle<ProjectionState> | undefined;
  /** apply 折叠期捕获的原文索引（状态对象身份键；随状态链自然回收，易失）。 */
  #originTexts = new WeakMap<ProjectionState, Map<number, string>>();
  /** heal 单飞与 heal-on-incomplete（检查点播种会话前缀缺失时释放重注册全量重折）的在途合并面；完成后自清。 */
  #healFlight: Promise<void> | undefined;
  /** 是否曾成功注册过（heal 失败后 handle 为空时区分「从未注册」与「待重试注册」）。 */
  #everRegistered = false;
  /** 最近一次 heal 的注册是否失败（成功注册即清除）；按需读取据此区分 error 与 pending。 */
  #healFailed = false;
  /** 失败吞没点告警：同键只报一次，如 injectNudge 投递失败。 */
  readonly #warnOnce = createWarnOnce();

  constructor(ctx: Context, handle?: ProjectionHandle<ProjectionState>, opts?: { config?: PluginConfig }) {
    this.#ctx = ctx;
    this.#config = opts?.config;
    this.#handle = handle;
    this.#everRegistered = handle !== undefined;
  }

  /** tokenMeter 服务面（缺配时 undefined，计量走占位回退）。 */
  get #tokenMeter(): any {
    return (this.#ctx as any).tokenMeter as any;
  }

  /** 节点计量器：宿主 estimateMessage；未装配时 undefined。 */
  get #estimator(): MessageEstimator | undefined {
    const meter = this.#tokenMeter;
    if (meter === undefined || typeof meter.estimateMessage !== 'function') return undefined;
    return (message: unknown) => parseEstimateTokens(meter.estimateMessage(message));
  }

  /** 初始化时注册投影 unit（能力齐备时带只读压缩视图 wire）；重复调用返回既有 handle。 */
  async registerProjectionUnit(): Promise<ProjectionHandle<ProjectionState>> {
    if (this.#handle !== undefined) return this.#handle;
    if (this.#healFlight !== undefined) {
      try { await this.#healFlight; } catch { /* heal 失败面由下方重注册处置 */ }
      if (this.#handle !== undefined) return this.#handle;
    }
    return this.#registerFresh();
  }

  /** 新注册一轮（首次注册与 heal 共用）：注册面缺配时抛 PROJECTION_REGISTRY_UNAVAILABLE。 */
  async #registerFresh(): Promise<ProjectionHandle<ProjectionState>> {
    const registry = (this.#ctx as any).sessionProjections;
    if (registry === undefined || typeof registry.register !== 'function') {
      throw new Error('PROJECTION_REGISTRY_UNAVAILABLE: ctx.sessionProjections.register not available');
    }
    // 只读压缩视图 wire 能力探测（全仓唯一探测点）：rc.2 的 wire 语义未经
    // 核（publishView 的 observed 门、summary 缺省、register 对未知字段的
    // 行为），以 registry 是否具备 onChanged/getProjections 双面判定是否
    // 附加 wire；缺失则注册无 wire 的 host unit（工具面不受影响，client
    // 页签走能力缺席占位），绝不靠猜测路径降级。与 runtime 声明互指：
    // projection-map.d.ts 的 SummaryExcluded 包裹 ⇔ 此处 summary:false。
    const wireSupported =
      typeof registry.onChanged === 'function' && typeof registry.getProjections === 'function';
    if (!wireSupported) {
      this.#warnOnce(
        'view-wire-unsupported',
        new Error('sessionProjections lacks onChanged/getProjections; compression view wire not attached'),
      );
    }
    const definition = {
      key: PROJECTION_UNIT_KEY,
      stateVersion: PROJECTION_STATE_VERSION,
      stateSchema: projectionStateSchema(),
      init: (): ProjectionState => emptyProjectionState(),
      ...(wireSupported
        ? {
            wire: {
              view: (state: ProjectionState): CompressionView => this.#buildView(state),
              viewSchema: compressionViewSchema,
              summary: false as const,
            },
          }
        : {}),
      apply: (state: ProjectionState, event: unknown): ProjectionState => {
        const core = translateSessionEvent(event as HostSessionEventLike, this.#estimator);
        const next = applyCoreEvent(state, core);
        // side-map 捕获：nodeKind 事件原文按 seq 存入易失索引，与状态
        // 链同行（next 继承同一 Map；内容只增、原文不可变）。applyCoreEvent
        // 抛错（锚点缺失）时先行退出、不记录。框架的检查点恢复路径若以解析
        // 态续折，前缀无捕获条目——getOriginTexts 按状态 history seqs 覆盖
        // 校验，不足时 heal 重注册全量重折补齐（见 getOriginTexts）。
        if (core.nodeKind !== undefined) {
          let texts = this.#originTexts.get(state) ?? this.#originTexts.get(next);
          if (texts === undefined) texts = new Map();
          texts.set(core.seq, core.text);
          this.#originTexts.set(next, texts);
          if (next !== state) this.#originTexts.set(state, texts);
        } else if (next !== state) {
          const texts = this.#originTexts.get(state);
          if (texts !== undefined) this.#originTexts.set(next, texts);
        }
        return next;
      },
    };
    this.#handle = (await registry.register(definition)) as ProjectionHandle<ProjectionState>;
    this.#everRegistered = true;
    this.#healFailed = false;
    return this.#handle;
  }

  /** 释放投影 handle（插件 dispose 路径调用；框架保留 fold 面）。 */
  async dispose(): Promise<void> {
    const handle = this.#handle;
    this.#handle = undefined;
    this.#originTexts = new WeakMap();
    await (handle as any)?.dispose?.();
  }

  /**
   * PROJECTION_NOT_REGISTERED 的 detail 单源口径：heal 在途时
   * handle 暂空（#healFlight 标记在飞）与从未注册本态文案须可区分——前者
   * 对模型可操作（稍后重试），后者保持原指令文案。
   */
  #notRegisteredDetail(): string {
    return this.#healFlight !== undefined
      ? 'projection index rebuilding; retry shortly'
      : 'projection unit not registered; call registerProjectionUnit() first';
  }

  /**
   * tools 启发价单源（仅依赖 `session.requestHeader()`）：header 缺失、无
   * tools 或读取/定价抛错一律 0（与拆分前 `#computeStepTokens` 内联口径
   * 逐字一致）。`#computeStepTokens` 与 `sampleAnchor` 的 rho 分母共用。
   */
  #toolsTokens(session: Session): number {
    try {
      const header = session.requestHeader?.() as any;
      if (header?.tools !== undefined && header?.tools !== null) {
        return estimateToolsTokens(header);
      }
    } catch {
      // 按 0 计（见方法注释）
    }
    return 0;
  }

  /**
   * 步进口径单源：投影表面节点 tokens 和 + tools 估算，
   * 两意图共用，`getSnapshot` 恒定携带 `stepTokens`（品牌铸造点，adapter 唯一）。
   */
  #computeStepTokens(state: ProjectionState, session: Session): StepTokens {
    return mintStepTokens(surfaceTokensOf(state) + this.#toolsTokens(session));
  }

  /**
   * 压缩视图纯拼装（快照 + 给定原文 Map + 候选集 + 检查点来源表），不触 heal、
   * 不吞错。同步 wire 与按需读取共用，保证两个出口同一视图语义。
   */
  #assembleView(state: ProjectionState, texts: ReadonlyMap<number, string>): CompressionView {
    const snapshot = buildSnapshot(state, { stepTokens: mintStepTokens(surfaceTokensOf(state)) });
    const candidateIds = new Set<SurfaceBlockId>();
    if (this.#config !== undefined) {
      const plan = planCandidates(assessSurface(snapshot, this.#config), this.#config);
      for (const range of plan.listed) {
        for (const id of range.blockIds) candidateIds.add(id);
      }
    }
    return buildCompressionView({
      snapshot,
      texts,
      candidateIds,
      checkpointSources: state.checkpointSources,
    });
  }

  /**
   * 同步 wire.view（兼容旧推送面）：仍可能先返回 textsPending 残缺面；
   * 覆盖不足时延迟出 publishView 同步栈后触发单飞 heal，补齐后由下一次
   * publish 或「按需读取」接口产出完整面。任何异常回空视图（R6）：
   * 视图面永不打断宿主步进。页签正文不再消费此推送（以 readCompressionView
   * 为唯一数据源）。
   */
  #buildView(state: ProjectionState): CompressionView {
    try {
      const texts = this.#originTexts.get(state) ?? EMPTY_ORIGIN_TEXTS;
      if (!textsCoverHistory(state, texts)) {
        // heal 必须延迟出 publishView 的同步栈（2026-12-20 真机「补齐中」
        // 永不刷新取证）：同步起飞的 dispose() 在 publish 迭代中途释放
        // 注册，生产时序下 flight 不收敛；延迟一个 microtask 让本帧
        // publish 先完成。
        void Promise.resolve()
          .then(() => this.#heal())
          .catch(() => {
            /* 单飞内部已回滚处理；按需读取按覆盖与失败面返回明确状态 */
          });
      }
      return this.#assembleView(state, texts);
    } catch (err) {
      this.#warnOnce('view-build-failed', err);
      return emptyCompressionView();
    }
  }

  /**
   * 一份快照：`stepTokens` 恒定携带（步进口径，`#computeStepTokens` 单源）；
   * `intent='calibrate'` 额外计算 `calibrateTokens`（全量 `measure().totalTokens`，
   * 快照构建内校准点之一，另一触发点为 `sampleAnchor`，见文件头校准触发点登记）。
   * 传入 `reuseCalibrateTokens` 时以该已铸品牌值填 `meter.calibrateTokens`、
   * 不再调 `measure()`（判定轮复用采样面同源总量）；不传时行为与既有逐字一致。
   * 窗口恒取 tokenMeter contextPressure 面（缺配/缺失 →
   * meter 不带窗口）。锚点缺失等投影错误回结构化失败，不抛裸异常、不返回错误块表。
   */
  getSnapshot(
    session: Session,
    agent?: AgentLike,
    intent: 'step' | 'calibrate' = 'step',
    reuseCalibrateTokens?: CalibrateTokens,
  ): SnapshotResult {
    try {
      if (this.#handle === undefined) {
        return {
          ok: false,
          code: 'PROJECTION_NOT_REGISTERED',
          detail: this.#notRegisteredDetail(),
          retryable: true,
        };
      }
      const state = this.#handle.stateOf(session) as ProjectionState;

      let contextWindow: number | undefined;
      try {
        contextWindow = parseContextWindow(this.#tokenMeter?.contextPressure?.(session));
      } catch {
        contextWindow = undefined;
      }

      const stepTokens = this.#computeStepTokens(state, session);
      let calibrateTokens: CalibrateTokens | undefined;
      if (intent === 'calibrate') {
        if (reuseCalibrateTokens !== undefined) {
          // 复用已铸总量：判定轮已由 sampleAnchor 调过一次 measure，
          // 此处不再调（至多一次不变式）；tokenMeter 缺配亦不阻断。
          calibrateTokens = reuseCalibrateTokens;
        } else {
          // 校准面 tokenMeter 缺配回结构化失败，不裸调 measure 吞成通用错误
          if (typeof this.#tokenMeter?.measure !== 'function') {
            return {
              ok: false,
              code: 'TOKEN_METER_UNAVAILABLE',
              detail: 'tokenMeter service not available for calibrate measure',
              retryable: true,
            };
          }
          const parsed = parseTokenMeasurement(this.#tokenMeter.measure(session));
          calibrateTokens = parsed !== null
            ? mintCalibrateTokens(parsed.totalTokens)
            : undefined;
        }
      }

      return buildSnapshot(
        state,
        {
          stepTokens,
          ...(calibrateTokens !== undefined ? { calibrateTokens } : {}),
          ...(contextWindow !== undefined ? { contextWindow } : {}),
        },
        resolveRoute(session, agent),
      );
    } catch (err) {
      if (err instanceof ProjectionAnchorError) {
        return {
          ok: false,
          code: 'PROJECTION_ANCHOR_MISSING',
          detail: err.message,
          retryable: false,
        };
      }
      const detail = err instanceof Error ? err.message : String(err);
      return { ok: false, code: 'PROJECTION_READ_FAILED', detail, retryable: true };
    }
  }

  /**
   * 锚定采样面（锚定计量）：调一次 `measure(session)`（不传
   * header）转译为 `AnchorSample`；measure-only，不依赖投影 handle。
   * 返回粒度定案：`measure` 缺配（非函数）或抛错、`totalTokens` 非有限 →
   * 整样本 `null`；样本结构成立但 usage 某桶非有限或 rho 分母不可用 →
   * 仅 `rhoAnchor` 置 `undefined`（键不建），样本保留。`kind='usage'` 时
   * 提取四桶（cache 字段 `?? 0`），prompt 侧量（input+cacheRead+cacheWrite，
   * 三桶有限时）存 `usagePromptTokens`；`rhoAnchor` 仅 `kind='usage'` 且
   * 分母 > 0 时定义：usageTotal / ((surfaceTokens-surfaceDeltaTokens) +
   * toolsTokensNow)（与官方 guard 同配对）。adapter 只给原始值，
   * rho 净化/clamp 在核心层。宿主面经计量解析边界（measurement.ts）收窄：
   * `logRevision` 非有限/异型 → 整样本 `null`（脏值不再穿透核心层）。不抛异常。
   */
  sampleAnchor(session: Session): AnchorSample | null {
    try {
      const meter = this.#tokenMeter;
      if (typeof meter?.measure !== 'function') return null;
      const parsed = parseTokenMeasurement(meter.measure(session));
      if (parsed === null || parsed.logRevision === undefined) return null;
      const sample: AnchorSample = {
        total: mintCalibrateTokens(parsed.totalTokens),
        kind: parsed.kind,
        logRevision: parsed.logRevision,
      };
      if (parsed.kind !== 'usage') return sample;
      if (parsed.usagePromptTokens !== undefined) {
        sample.usagePromptTokens = parsed.usagePromptTokens;
      }
      if (parsed.usageTotalTokens === undefined || parsed.surface === undefined) return sample;
      const denominator = (parsed.surface.surfaceTokens - parsed.surface.surfaceDeltaTokens)
        + this.#toolsTokens(session);
      if (!Number.isFinite(denominator) || denominator <= 0) return sample;
      sample.rhoAnchor = parsed.usageTotalTokens / denominator;
      return sample;
    } catch {
      return null;
    }
  }

  /**
   * route 单源：定义为 getSnapshot(session, agent).route。
   * 快照构建失败时回 null（调用方 NO_ROUTE 前置拒绝）。
   */
  getRoute(session: Session, agent?: AgentLike): SnapshotRoute | null {
    const result = this.getSnapshot(session, agent);
    if (isGateFailure(result)) return null;
    return result.route ?? null;
  }

  /**
   * 原文易失索引只读面：触发一次 `stateOf`
   * 折叠后返回捕获的 seq→原文 Map（活引用，只读消费；内容随后续折叠只增）。
   *
   * heal-on-incomplete：检查点行播种会话的
   * 前缀 apply 被框架跳过（restore/hydrate 行播种语义），捕获面永久缺
   * 前缀——覆盖不足时释放当前注册并以同 unit 定义重注册：框架对新注册
   * 在首次 `stateOf` 全量重折日志（buildCell），apply 覆盖整日志后捕获
   * 完整，后续调用走覆盖命中快路径。覆盖判定与既有消费口径一致：当前
   * 状态 history 视图（historyChunks 经 iterChunks 展平）每条 seq 均在捕获
   * Map 中（history 块 seq 并集 ≡ history 视图 seqs）。heal 失败（含同步面/注册面不可达）fail-closed
   * 回 undefined，消费方回 INDEX_REBUILDING，永不残缺。
   */
  async getOriginTexts(session: Session): Promise<ReadonlyMap<number, string> | undefined> {
    if (this.#healFlight !== undefined) {
      try { await this.#healFlight; } catch { /* heal 失败 → 下方按面现状处置（fail-closed） */ }
    }
    if (this.#handle === undefined) {
      if (!this.#everRegistered) return undefined;
      await this.#heal();
    }
    const read = (): { state: ProjectionState; texts: Map<number, string> | undefined } | undefined => {
      const handle = this.#handle;
      if (handle === undefined) return undefined;
      try {
        const state = handle.stateOf(session) as ProjectionState;
        return { state, texts: this.#originTexts.get(state) };
      } catch {
        return undefined;
      }
    };
    const covered = (r: { state: ProjectionState; texts: Map<number, string> | undefined }): boolean =>
      textsCoverHistory(r.state, r.texts);
    let current = read();
    if (current === undefined) return undefined;
    if (covered(current)) return current.texts ?? EMPTY_ORIGIN_TEXTS;
    await this.#heal();
    current = read();
    if (current === undefined) return undefined;
    return covered(current) ? current.texts ?? EMPTY_ORIGIN_TEXTS : undefined;
  }

  /**
   * 压缩页签按需读取的唯一数据源：先等待/触发既有单飞 heal，覆盖完整后
   * 才同步拼装整视图返回 ready；重折成功仍无覆盖返回 pending；重建/读取
   * 失败返回结构化 error，绝不返回残缺帧冒充就绪。路由 handler 负责把
   * 该结果编码成 HTTP 响应。
   */
  async readCompressionView(session: Session): Promise<CompressionViewReadResult> {
    try {
      const texts = await this.getOriginTexts(session);
      if (texts === undefined) {
        return this.#healFailed
          ? {
              status: 'error',
              code: 'VIEW_REBUILD_FAILED',
              message: '压缩视图重建失败，请重试',
              retryable: true,
            }
          : { status: 'pending' };
      }
      const handle = this.#handle;
      if (handle === undefined) return { status: 'pending' };
      const state = handle.stateOf(session) as ProjectionState;
      if (!textsCoverHistory(state, texts)) return { status: 'pending' };
      return { status: 'ready', view: this.#assembleView(state, texts) };
    } catch (err) {
      this.#warnOnce('view-read-failed', err);
      return {
        status: 'error',
        code: 'VIEW_READ_FAILED',
        message: '压缩视图读取失败，请重试',
        retryable: true,
      };
    }
  }

  /**
   * 单飞 heal：释放旧注册 → 同 unit 重注册。框架 acquire 对
   * refs=0 的既有 Registration 建全新 cells（WeakMap），首次 stateOf 触碰
   * 即全量重折——旧 Registration 对任何会话的 cells 不再可达、由懒重折
   * 自然恢复（其他会话下次触碰时同样全量重建捕获）。并发调用合并同一
   * Promise：heal 是 unit 全局注册动作，按 adapter 维度单飞天然涵盖同
   * 会话合并要求，且避免多会话并发 dispose/register 竞态。旧 handle
   * dispose 失败时重注册将共享旧 cells——覆盖复检必然不过，fail-closed；
   * 注册失败回滚持有旧 handle（其可读面由框架保留），待下次调用重试。
   */
  #heal(): Promise<void> {
    if (this.#healFlight !== undefined) return this.#healFlight;
    const flight = (async (): Promise<void> => {
      const old = this.#handle;
      this.#handle = undefined;
      try {
        await (old as any)?.dispose?.();
      } catch {
        // 释放失败：见上注，覆盖复检 fail-closed
      }
      try {
        this.#handle = await this.#registerFresh();
      } catch {
        // 注册失败回滚持有旧 handle：框架保留已释放 handle 的可读面（stateOf
        // 仍经原 Registration 折叠），快照面不受损；本次覆盖复检必不过
        // fail-closed，下次调用重试 heal
        this.#handle = old;
        this.#healFailed = true;
      }
    })();
    this.#healFlight = flight;
    void flight.finally(() => {
      if (this.#healFlight === flight) this.#healFlight = undefined;
    });
    return flight;
  }

  /**
   * 批量落盘（锁门归属适配层）：落盘前以投影 fold 锁状态过门——
   * active → LOCKED（可重试）；orphanStart → ORPHAN_START（事务锁门，不自补）；
   * 过门后一次 `session.append` 批量提交（宿主整批校验，失败零落盘）。
   */
  appendBatch(session: Session, inputs: readonly AppendInput[]): AppendResult {
    let state: ProjectionState;
    try {
      if (this.#handle === undefined) {
        return {
          ok: false,
          code: 'PROJECTION_NOT_REGISTERED',
          detail: this.#notRegisteredDetail(),
          retryable: true,
        };
      }
      state = this.#handle.stateOf(session) as ProjectionState;
    } catch (err) {
      if (err instanceof ProjectionAnchorError) {
        return { ok: false, code: 'PROJECTION_ANCHOR_MISSING', detail: err.message, retryable: false };
      }
      const detail = err instanceof Error ? err.message : String(err);
      return { ok: false, code: 'PROJECTION_READ_FAILED', detail, retryable: true };
    }

    if (state.lock.active !== undefined) {
      return {
        ok: false,
        code: 'LOCKED',
        detail: `compaction ${state.lock.active.compactionId} in flight (seq ${state.lock.active.seq})`,
        retryable: true,
      };
    }
    if (state.lock.orphanStart !== undefined) {
      return {
        ok: false,
        code: 'ORPHAN_START',
        detail: `orphan compaction start ${state.lock.orphanStart.compactionId} (seq ${state.lock.orphanStart.seq}); refusing new transaction`,
        retryable: false,
      };
    }

    try {
      const committed = (session.append as (x: unknown) => unknown)(inputs as unknown);
      const events = Array.isArray(committed) ? committed : [committed];
      const seqs = events.map((e) => Number((e as { seq: unknown }).seq));
      return { ok: true, seqs };
    } catch (err) {
      // 与第一段对称——投影锚点错误归 PROJECTION_ANCHOR_MISSING
      if (err instanceof ProjectionAnchorError) {
        return { ok: false, code: 'PROJECTION_ANCHOR_MISSING', detail: err.message, retryable: false };
      }
      const detail = err instanceof Error ? err.message : String(err);
      return { ok: false, code: 'APPEND_FAILED', detail, retryable: false };
    }
  }

  /**
   * 同装双压检测（拒执行提示）：经 `ctx.tools.getAll(agent)`
   * 枚举当前 agent 可直调的根注册表条目（0.3.0-rc.1 起 `definitions()` 已移除，
   * 改用 getAll：原生根下列出该 agent 的全部可见工具，尊重 preset restrict），
   * 任一工具名为 improved 的 `context_compression_retrieve` 即判定选择器在场；
   * agent 解析不出时补检 global 面（无参 getAll）。
   *
   * fail-open 纪律：tools 服务面缺配、agent 未找到、getAll 抛错（如根注册表
   * 未装配的 TOOL_REGISTRY_UNAVAILABLE）一律回 false——检测是防双压的提示闸
   * 而非安全边界，宿主面不可用时不阻断本插件自身的合法压缩（回执语义由编排层
   * 给 `SELECTOR_PRUNER_PRESENT`）。
   * 已知局限登记：(1) 信号名取自上游 README 公开面，未以真实同装环境实测；
   * (2) 若 improved 工具被 preset restrict 对当前 agent 隐藏，声明集枚举不到
   * → false negative（双压风险残存，靠 unhide 场景自然显形）；(3) global 补检
   * 可能在 agent-restricted 场景偏严（工具全局注册但当前 agent 不可见时误判
   * 在场）——偏严方向与「防叠加伤害」目标一致，取舍登记报告；
   * 在场）——偏严方向与「防叠加伤害」目标一致；
   * (4) PTC 根下 getAll 只含 `run_code` 入口，程序内绑定不可见 → false negative
   * （0.3.0-rc.1 无列举 PTC 绑定的公开面，接受残存风险）。
   */
  isSelectorPrunerPresent(session?: SessionLike): boolean {
    try {
      const tools = (this.#ctx as any).tools as
        | { getAll?: (agent?: unknown) => unknown }
        | undefined;
      if (tools === undefined || typeof tools.getAll !== 'function') return false;
      const hasSelectorTool = (defs: unknown): boolean =>
        Array.isArray(defs) && defs.some(
          (d) => d !== null && typeof d === 'object'
            && (d as { name?: unknown }).name === SELECTOR_PRUNER_TOOL_NAME,
        );

      let agent: unknown;
      if (session !== undefined && session !== null) {
        try {
          agent = (this.#ctx as any).agents?.get?.(session.id) as unknown;
        } catch {
          agent = undefined;
        }
      }
      if (agent !== undefined && agent !== null) {
        try {
          if (hasSelectorTool(tools.getAll(agent))) return true;
        } catch {
          // 单面失败不阻断 global 补检；双面皆败落回 fail-open false
        }
      }
      try {
        if (hasSelectorTool(tools.getAll())) return true;
      } catch {
        // fail-open（见方法注释）
      }
      return false;
    } catch {
      return false;
    }
  }

  /**
   * nudge 注入（wrapper around agent.inject）：经 agents 注册表以
   * 共享 agent/session id 解析 agent；Session 无 inject（0.3.0-rc.1 实测）；
   * agent 未找到（如无 agent 的会话）时静默跳过（fire-and-forget）。
   */
  injectNudge(session: Session, message: UserMessage): void {
    try {
      const agent = (this.#ctx as any).agents?.get?.(session.id) as
        | { inject?: (m: UserMessage) => void }
        | undefined;
      agent?.inject?.(message);
    } catch (err) {
      // 投递失败不阻断主流程（fire-and-forget），但告警一次留可观测痕迹。
      this.#warnOnce('adapter.injectNudge', err);
    }
  }
}
