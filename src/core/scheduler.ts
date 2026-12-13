/**
 * 调度决策与 defer 状态机（设计 §6；Task 5）。
 *
 * 纯函数层：`decide(snapshot, runtime, config, step, inputs?)` 只读快照与
 * 易失态、返回新易失态，零宿主 import，不修改入参。判定点只在 pre-step
 * （§6.3「不在工具执行中发」由入口层装配保证，本模块只做纯决策）。
 *
 * 信号口径（定案）：
 * - 增长判定只读 `snapshot.meter.stepTokens`（步进口径，§6.1；结构修复 §3.2
 *   基线单所有者）。历史定案「禁用校准口径差分：其与步进口径之差为系统提示
 *   恒定成本，混用即系统性推迟提醒（结构修复 §1.3 根因）」现更正（锚定计量
 *   设计 `docs/superpowers/specs/2026-12-12-anchor-measurement-design.md`
 *   §3 冲突面、§6.1）：恒定性前提已被对账证伪，差随轮 11997→63547 漂移，
 *   非系统提示恒定成本；当时否决对象是裸总量作差，与本设计锚定差分+转移规则非同一物。
 *   禁裸总量作差不变；锚定差分须配转移规则（kind 翻转/
 *   头部变更/压缩重锚处置）另行接线，`growthMeasurement` 缺省已于
 *   2026-12-12 翻为 anchor（用户真实测试裁定，见 config.ts；heuristic 须
 *   显式配置），本模块不因本注改判（decide 只消费 anchorSample 入参）。
 *   紧急档改读独立入参
 *   `pressureRatio`（最近请求压力比，§3.3）；`pressureTokens` 差分仍禁用：
 *   S10 实测其压后不降（§1.3/§5.3），仅其比值形态作紧急档信号源并配抑制窗。
 * - 调度层不读 `snapshot.lock`：§6 未定义调度读锁，nudge 只是 inject 文本、
 *   无落盘动作；互斥由 G4（§8.5）与 adapter 锁门（§4.2）负责。若将来要在锁
 *   定期改发 nudge，须先改设计 §6 再在此落字，不在此自创。
 *
 * defer 增量口径（定案，§6.3「只消费投影增量、不回查 log」）：模型步完成与
 * compress 完成不在 Snapshot 字段里（Snapshot 形状由 Task 1/4 定案，无计数
 * 字段），故由可选的 `increments` 参数承载自上次 `decide` 调用以来的投影
 * 增量计数——`modelStepsCompleted` = 已完成的模型步数（适配层按投影新增
 * tool/call 与 assistant 事件计数，§6.3），`compressCompleted` = 本插件
 * `context_compress` 成功落盘数（编排层计数；原生压缩不计入 defer 清零信号，
 * 见 task-5-report 顾虑）。省略时等价于「无模型步、无 compress」，不从
 * `step` 号或 `generation` 推断增量（显式信号优于隐式推测）。Task 6 接线时
 * 在 pre-step 调用点组装该参数并穿回 newRuntime。
 *
 * 配置口径（定案）：`decide` 只消费传入的 `config` 参数（§10 的会话配置冻结
 * 在 `runtime.ts` 实现：getOrCreate 首次观测时冻结，后续调用方传回
 * `configSnapshot`）。runtime 自身的 `configSnapshot` 字段仅被原样携带，
 * 供 status 等消费方读取；decide 不读它做决策，两者不一致时以参数为准。
 *
 * 前置条件（契约，M-4）：合法 Snapshot（块表/meter 形状合规）、由
 * `createSessionRuntime` 或先前 `decide` 产出的 runtime、整数计数增量、
 * 有限单调 `step` 均由调用方保证。结构性坏输入（缺字段/错误类型）触发的
 * 抛错属契约外，本模块不防御——数值边界的净化只覆盖计量/窗口/计数三处
 * 已登记面（非有限即降级或按 0）。
 */
import { resolveGrowthMeasurement, resolveTokenFloor, type PluginConfig } from '../config.js';
import {
  mintStepTokens,
  type AnchorKind,
  type AnchorSample,
  type CalibrateTokens,
  type Snapshot,
  type StepTokens,
} from './types.js';

/** 一次已投递 nudge 的待判定记录（§6.3 pendingNudge{投递步号, 轮次}）。 */
export interface PendingNudge {
  step: number;
  turn: number | null;
}

/** defer 状态机状态（§6.3）：连续未响应次数与待判定 nudge。 */
export interface DeferState {
  streak: number;
  pending?: PendingNudge;
}

/**
 * per-session 易失运行态（§4.4/§10：runtime.ts 按 sessionId 分键持有，
 * 重启重置、dispose 清理，不入持久投影）。
 * `stepBaselineTokens` 为步进口径基线（上次成功压缩后或上次 nudge 投递后
 * 即时计量的较大者，§6.1 及 decide 内注释的维护口径）；非有限值（如 NaN）
 * 表示尚未以真实计量校准，decide 首轮只校准不发送。
 * `emergencySuppressArmed` 为紧急档压缩后抑制窗开关（结构修复 §3.3）：
 * true = 窗开启（消费到 compress/原生压缩增量时置位，直至首个
 * `modelStepsCompleted` 推进轮次结束的次轮才清除）。
 */
/** 投影累计计数的入口游标（M-1 恰一次消费账本，Task 6）：入口层差分后回写整对象。 */
export interface IncrementsCursor {
  modelStepsCompleted: number;
  compressCompleted: number;
  nativeCompressCompleted: number;
}

export interface SessionRuntime {
  stepBaselineTokens: StepTokens;
  emergencySuppressArmed: boolean;
  lastNudgeStep: number;
  defer: DeferState;
  configSnapshot: PluginConfig;
  /**
   * 增量游标（Task 6 M-1，入口层持有）：上次 decide 消费到的快照累计计数。
   * 由入口层差分出 StepIncrements 后随 newRuntime「整对象携带」回写；
   * decide 本身只透传不消费（纯函数纪律，Task 5 M-5）。首次观测时由入口层
   * 以当次快照 counts 采纳（存量历史不回溯记 defer）。
   */
  incrementsCursor?: IncrementsCursor;
  /**
   * 投递步排除臂（Task 6 M-2，入口层持有）：true 时入口层从本次模型步增量中
   * 扣除 1（投递步自身的完成不记 defer，S5 落点语义）。仅当某次投递发生在
   * 无 pending 在途时置臂（布尔单臂，重复投递不叠加、不刷新——保留 I-3 紧急档
   * 连带口径下后续步骤照常计数）。
   */
  deferSkipArmed?: boolean;
  /** 锚定累计增长量（§5.5 步骤 2.5）：跨轮累加 A/B 差分，emit 时清零；NaN 为计量缺失轮 compress 的哨兵。 */
  anchorGrowthTokens?: number;
  /** 上一已消费轮的步进总量（链成立标志：非 undefined 即链已建立）。 */
  anchorPrevStepTokens?: StepTokens;
  /** 上一样本的校准总量（仅样本轮落账；样本缺失轮清除）。 */
  anchorPrevTotalTokens?: CalibrateTokens;
  /** 上一样本的 kind（仅样本轮落账；样本缺失轮清除）。 */
  anchorPrevKind?: AnchorKind;
  /** 上一样本的日志修订号（仅样本轮落账；样本缺失轮清除）。 */
  anchorPrevLogRevision?: number;
  /** 最近一次有效 rho（净化钳制后落账，B 分支回退链的一环）。 */
  anchorLastRho?: number;
  /**
   * 压缩后重锚挂起（2026-12-12 修正，见 LESSONS「重锚时点补录」）：true = 压缩增量
   * 已消费，但宿主 `measure()` 的锚此刻仍是压缩前那条 assistant usage，本轮样本
   * 含「真实缩量 − 启发式缩量」的假零点，不能当零点。挂起期间累计停在 0、prev
   * 与翻转/rho 原样保留（样本不入账）；压后首个样本到达时清零重锚并同步 prev。
   */
  anchorResyncPending?: boolean;
  /** kind 翻转累计次数（仅样本轮计数）。 */
  anchorFlipCount?: number;
}

/**
 * 自上次 decide 调用以来已发生的投影增量（§6.3；由调用方在计数后传入，
 * 本模块只消费不回查）。负数/非有限值按 0 处理。
 */
export interface StepIncrements {
  /** 已完成的模型步数（>0 且有 pending、无 compress 时记一次 defer）。 */
  modelStepsCompleted?: number;
  /** 本插件 context_compress 成功落盘数（>0 时清零 streak/pending 并重置基线）。 */
  compressCompleted?: number;
  /**
   * 原生压缩成功落盘数（Task 6 I-2 信号位）：>0 时仅重锚基线（§6.1 裁决），
   * 不清 streak/pending。信号缺失（上游未接线）时按 0 处理——fail-closed
   * 退化为「仅认本插件 compress」口径。
   */
  nativeCompressCompleted?: number;
}

/** 调度决策：不发 / 常规档 / 紧急档（§6.2 两档；emergency 为纯文本档，硬底线是原生自动压缩，§11）。 */
export type NudgeDecision = 'none' | 'regular' | 'emergency';

/** 提醒口吻分级（P1 §6.4）：建议 vs 指令。类型单源在此（decide 出口层），
 * `core/nudge.ts` 的分类规则消费之。 */
export type NudgeIntent = 'advisory' | 'directive';

export interface DecideResult {
  decision: NudgeDecision;
  newRuntime: SessionRuntime;
  /**
   * 本轮触发增长量（§5.5 判定出口唯一值）：到达判定段时写入 triggerGrowth
   * （锚定模式且链已建立时为锚定累计量，否则为步进差）；enabled /
   * 计量缺失 / 校准早返回轮为 undefined。标题展示与判定共用此值。
   */
  growthTokens?: number;
  /** 本步判定出口（§6.5 优先级表，恒有值）。 */
  reason: NudgeReason;
  /**
   * 本轮生效增长阈值（§6.1）：仅到达判定段的路径有值——紧急档、meter 无效、
   * 步进基线未校准、锚定校准轮四条早返回都在阈值求值之前，无值不是缺陷。
   */
  threshold?: number;
  /** 紧急档本轮被压缩后抑制窗拦下（原 armed-suppressed 改为标记位，§6.5）。 */
  emergencySuppressed?: boolean;
  /** 锚定累计本轮处于校准/建链/重锚轮（原 anchor-building 改为标记位，§6.5）。 */
  anchorBuilding?: boolean;
}

/**
 * nudge 判定原因（P1 设计 §6.5）：每步恒有值，求值优先级固定——
 * `disabled` → `meter-invalid` → `baseline-uncalibrated` → `anchor-calibrating`
 * → `locked`/`orphan` → `cooldown` → `growth-below-threshold`
 * → `insufficient-candidates` → `emitted`/`emitted-emergency`（先命中先返回）。
 * 紧急档抑制与锚定建链不是 reason（正交标记位，见 DecideResult）。
 */
export type NudgeReason =
  | 'emitted' | 'emitted-emergency'
  | 'disabled' | 'meter-invalid' | 'baseline-uncalibrated' | 'anchor-calibrating'
  | 'cooldown' | 'growth-below-threshold'
  | 'insufficient-candidates' | 'locked' | 'orphan';

/** 判定日志条目（§6.5）：会话侧表持有，不进 SessionRuntime、不落锚定持久记录。 */
export interface NudgeLogEntry {
  step: number;
  turn: number | null;
  decision: NudgeDecision;
  reason: NudgeReason;
  intent?: 'advisory' | 'directive';
  growth?: number;
  threshold?: number;
  candidateTokens?: number;
  candidateCount?: number;
  streak: number;
  pending: boolean;
  lastNudgeStep: number;
  baseline: number | null;
  planStatus?: 'ok' | 'empty' | 'failed';
  emergencySuppressed?: boolean;
  anchorBuilding?: boolean;
}

/** 判定日志环上限（§6.5：会话内环形，超限删最旧）。 */
export const NUDGE_LOG_MAX = 120;

/** context_status 渲染的最近日志条数（§6.5）。 */
export const NUDGE_LOG_SHOWN = 5;

/**
 * `decide` 入参收口（P1 设计 §6.1，结构项非行为项）：原 increments /
 * pressureRatio / anchorSample 三位置参数与新增候选量收进一对象。
 * `anchorSample` 三态语义不变：`undefined`=未接线整步跳过，`null`=本轮采样缺失。
 * `candidates` 缺省 = 未评估（不抑制，阶段 3 才消费）；`planStatus` 与判定正交（日志用）。
 */
export interface DecideInputs {
  increments?: StepIncrements;
  pressureRatio?: number;
  anchorSample?: AnchorSample | null;
  candidates?: { tokens: number; count: number };
  planStatus?: 'ok' | 'empty' | 'failed';
  /**
   * 候选规划的快照级阻断（§6.2）：`locked`/`orphan` 时常规与紧急两档都不发
   * （reason 直接为该值，优先级在 anchor-calibrating 之后、cooldown 之前）。
   * 缺省 = 无阻断。§6.1 的 DecideInputs 示意缺此传入口，由阶段 3 补（台账裁决）。
   */
  blocked?: 'locked' | 'orphan';
}

/**
 * 新建会话运行态（纯工厂）：基线初始化为当前计量（§10 防洪水口径，由调用方
 * 在首次观测时传入即时计量；传非有限值则留待 decide 首轮校准），
 * `lastNudgeStep` 置为 `step - nudgeCooldownSteps` 使首个冷却窗口恰好放行，
 * defer 清零。configSnapshot 拷贝并冻结，调用方后改入参不影响快照（§10）。
 * `step` 语义为投影累计模型步数（`counts.modelStepsCompleted`，单调不减、
 * 跨轮不重置，设计 §5.1）：冷却差分只在此口径下成立，轮内步号永不进入
 * 调度状态；首次观测以当次累计值初始化游标，首个冷却窗恰放行。
 */
export function createSessionRuntime(
  config: PluginConfig,
  initialStepTokens: StepTokens,
  step: number,
): SessionRuntime {
  return {
    stepBaselineTokens: initialStepTokens,
    emergencySuppressArmed: false,
    lastNudgeStep: step - config.nudgeCooldownSteps,
    defer: { streak: 0 },
    configSnapshot: Object.freeze({ ...config }),
  };
}

/** 窗口是否可用：有限且为正（0/负数/NaN 均按缺失处理，§6.1 降级）。 */
function usableWindow(contextWindow: number | undefined): number | undefined {
  return contextWindow !== undefined && Number.isFinite(contextWindow) && contextWindow > 0
    ? contextWindow
    : undefined;
}

/**
 * 有效增长阈值派生（§6.1 小窗，纯函数，供 status 复用）：
 * - 小窗：`contextWindow < 4 × growthTokens` 时基数取 `contextWindow / 4`；
 *   窗口缺失（undefined 或不可用）时基数为 `growthTokens` 本身（不派生）；
 * - 恒基数：阈值不再随 defer streak 变化——退避已退役（设计 §5.2），
 *   streak 只影响提醒文案档位与 status 可见性，不拉长节拍。
 */
export function effectiveGrowthThreshold(
  config: PluginConfig,
  contextWindow: number | undefined,
): number {
  const usable = usableWindow(contextWindow);
  return usable !== undefined && usable < 4 * config.growthTokens
    ? usable / 4
    : config.growthTokens;
}

/** 压力比净化（结构修复 §3.3）：非有限/负值一律归 undefined（adapter 面同规，此为 decide 内第二道防御，防 Infinity 误触发）。 */
function sanitizePressureRatio(v: number | undefined): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
}

/** 正计数净化：非有限/非正值一律按 0（不信任调用方计数边界）。 */
function positiveCount(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * rho 净化（§5.3/§5.5）：非有限或 ≤0 视为缺失（undefined，落回退链）；
 * 有效值钳制到 [0.7, 3.0]（探针定格）。样本 rho 与历史 lastRho 共用此净化。
 */
function sanitizeRho(value: number | undefined): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined;
  return Math.min(3.0, Math.max(0.7, value));
}

/**
 * 锚定单步差分（§5.5 A/B 表，纯函数；status 侧只读现算复用单源）：
 * A 分支——样本与上一已消费样本同为 usage、prevTotal 存在且日志修订严格推进时，
 * 以校准总量作差（可负）；其余一切走 B 分支，以净化 rho 乘步长。prevStep 缺失
 * 时步长为 0（链未建立/恢复桥接的零增量语义）。
 */
export function computeAnchorDelta(
  s: AnchorSample | null,
  prev: { prevStep?: StepTokens; prevTotal?: CalibrateTokens; prevKind?: AnchorKind; prevLogRevision?: number; lastRho?: number },
  stepNow: number,
): number {
  if (
    s !== null &&
    s.kind === 'usage' &&
    prev.prevKind === 'usage' &&
    prev.prevTotal !== undefined &&
    prev.prevLogRevision !== undefined &&
    s.logRevision > prev.prevLogRevision
  ) {
    return s.total - prev.prevTotal;
  }
  const rhoEff = sanitizeRho(s?.rhoAnchor) ?? sanitizeRho(prev.lastRho) ?? 1;
  return rhoEff * (stepNow - (prev.prevStep ?? stepNow));
}

/**
 * 一次 pre-step 的纯调度决策。
 *
 * 状态转移顺序（定案）：
 * 1. `enabled=false` → 整轮不发，runtime 原样返回（同引用，不推进任何状态）。
 * 2. 先消费增量推进 defer 状态机：compress 完成（>0）优先——streak 清零、
 *    pending 清除、基线重置为本次快照计量（计量缺失时置 NaN 待校准哨兵，
 *    下一轮有效计量经步骤 3 校准路径重锚，信号不丢，I-1 修复轮）；
 *    否则 pending 存在且模型步完成（>0）——streak +1、pending 清除
 *    （一次 pending 至多记一次 defer，与步数无关）。两者皆无时 pending 原样保留。
 * 2.5. 锚定累计（§5.5，仅当调用方传入 `anchorSample`；`undefined`（未接线）整步
 *    跳过、锚定字段原样透传，`null` 为本轮采样缺失）：按六步执行序推进锚定
 *    累计器（计量缺失哨兵 → 校准轮 → 建链轮 → 重锚轮 → 常规 A/B 推进），样本轮
 *    统一做转移收尾（翻转计数、有效 rho 落账、prev 重同步）；计量缺失轮不推进
 *    也不更新 prev（样本忽略），仅 compress 同轮置 NaN 哨兵并清 prev 四字段。
 * 3. 计量缺失（stepTokens 非有限）→ 整轮不发（§6.1），基线与 lastNudgeStep
 *    不推进；但步骤 2 的 defer 推进保留（增量信号与计量独立，丢掉会少记
 *    一次 defer；定案）。基线非有限（未校准）→ 以当前计量校准基线、本轮不发。
 * 4. 紧急档优先（结构修复 §3.3 解耦）：独立入参 `pressureRatio`（最近请求
 *    压力比）达线 → 'emergency'（`pressureRatio` 缺失/无效则永不触发）。
 *    定案：紧急档绕过冷却与增长阈值——§6.2 紧急行条件未提冷却，常规行提了；
 *    原生自动压缩是硬兜底（§11），持续 ≥95% 的窗口由原生先行解除。
 *    例外：压缩后抑制窗内跳过紧急档——消费到 compress/原生压缩增量置
 *    `emergencySuppressArmed`，覆盖该轮及直至首个完成步轮（含该轮），
 *    窗口结束次轮起恢复（陈旧 `pressureTokens` 样本压后不回落，防连发误报）。
 *    发出时与常规档同样记 pending、推进基线（max 口径）与 lastNudgeStep。
 * 5. 判定出口（§5.5 唯一值）：triggerGrowth 在解析模式为 anchor 且链已建立
 *    （入口快照）且接线轮、累计有限时取锚定累计量，否则取步进差（当前计量
 *    − 基线）；到达本段时写入 `DecideResult.growthTokens`，常规档以此值与
 *    有效阈值比较（恒基数，与 streak 无关，§5.2）。
 * 6. 任一档发出：基线 = max(旧基线, 当前计量)（§6.1「较大者」；nudge 投递
 *    本身占位 surface，基线在投递判定时刻以快照计量近似更新，防自触发，
 *    定案），lastNudgeStep = step，pending = {step, turn: snapshot.openTurn}；
 *    streak 不因发出而变（只在 compress 时清零）。锚定轨同位清零：接线轮
 *    `anchorGrowthTokens := 0` 且 prev 保留当前（两轨自此分叉续行）。
 *
 * 基线在 compress 时经步骤 2 重置为下一次 decide 的快照计量而非落盘即刻值
 * （其间多出的一步增长计入基线，量级远小于阈值；定案，见报告顾虑）。
 */
export function decide(
  snapshot: Snapshot,
  runtime: SessionRuntime,
  config: PluginConfig,
  step: number,
  inputs?: DecideInputs,
): DecideResult {
  const { increments, pressureRatio, anchorSample, blocked } = inputs ?? {};
  if (!config.enabled) {
    return { decision: 'none', newRuntime: runtime, reason: 'disabled' };
  }

  const total = snapshot.meter.stepTokens;
  const meterValid = typeof total === 'number' && Number.isFinite(total);

    let baseline: StepTokens = runtime.stepBaselineTokens;
    let lastNudgeStep = runtime.lastNudgeStep;
    let streak = runtime.defer.streak;
  let pending: PendingNudge | undefined =
    runtime.defer.pending !== undefined ? { ...runtime.defer.pending } : undefined;
  const armedAtEntry = runtime.emergencySuppressArmed === true;
  let suppressArmed = armedAtEntry;
  let nativesConsumed = 0;

  // 步骤 2.5 入口快照（§5.5）：链是否已建立、上一已消费样本的 kind 与翻转基数
  // 一律以入口 runtime 为准，轮内更新不回溯影响本轮判定（如翻转计数基数）。
  let anchorGrowthTokens = runtime.anchorGrowthTokens;
  let anchorPrevStepTokens = runtime.anchorPrevStepTokens;
  let anchorPrevTotalTokens = runtime.anchorPrevTotalTokens;
  let anchorPrevKind = runtime.anchorPrevKind;
  let anchorPrevLogRevision = runtime.anchorPrevLogRevision;
  let anchorLastRho = runtime.anchorLastRho;
  let anchorFlipCount = runtime.anchorFlipCount;
  let anchorResyncPending = runtime.anchorResyncPending === true;
  const chainEstablished = runtime.anchorPrevStepTokens !== undefined;
  const entryPrevKind = runtime.anchorPrevKind;
  const entryFlipCount = runtime.anchorFlipCount;

  const compresses = positiveCount(increments?.compressCompleted);
  const modelSteps = positiveCount(increments?.modelStepsCompleted);
  if (compresses > 0) {
    streak = 0;
    pending = undefined;
    suppressArmed = true;
    if (meterValid) {
      baseline = total;
    } else {
      // I-1：计量缺失轮里 compress 的基线重锚效果不能随当次计量一起丢弃——
      // 置 NaN 待校准哨兵（与 createSessionRuntime 未初始化基线同形），下一轮
      // 有效计量走既有校准路径只校准不发送。与定案 (c) 自洽：defer 侧清零照常
      // 推进（信号不丢），基线侧重锚延至首个有效计量（信号也不丢）。
      baseline = mintStepTokens(Number.NaN);
    }
    // I-2 已落地（Task 6）：原生完成走下方 else 分支的信号位，只重锚基线、
    // 不清 streak/pending；本分支（插件 compress）独占清零语义。
  } else {
    if (pending !== undefined && modelSteps > 0) {
      streak += 1;
      pending = undefined;
    }
    nativesConsumed = positiveCount(increments?.nativeCompressCompleted);
    if (nativesConsumed > 0) {
      // I-2：原生压缩成功后基线须与事实计量一致（§6.1 注「不得等长过旧高基线」）：
      // 直接以当前计量重锚（与插件分支同式），不取 max——旧基线是压前水位，
      // max(old,total) 会把压后增长系统性低估。计量缺失时镜像 I-1 置 NaN
      // 待校准哨兵（信号不丢、下一有效计量只校准不发送）。
      baseline = meterValid ? total : mintStepTokens(Number.NaN);
      suppressArmed = true;
    }
  }

  // 抑制窗转移（§3.3）：本轮被覆盖 = 入口已置位或本轮新置位；入窗后首个
  // 完成步轮仍被覆盖、轮末清除（次轮起恢复紧急判定）。同轮 compress 优先
  // 时完成步不算数（其 usage 仍是压前样本），不清除。
  const suppressedThisRound = suppressArmed || armedAtEntry;
  if (armedAtEntry && compresses === 0 && nativesConsumed === 0 && modelSteps > 0) {
    suppressArmed = false;
  }

  // —— 步骤 2.5：锚定累计（§5.5 六步执行序，位于步骤 2 消费之后、步骤 3 早返回门之前）——
  const compressConsumed = compresses > 0 || nativesConsumed > 0;
  let anchorCalibrationRound = false;
  // P1 §6.5 anchorBuilding 标记位：建链轮（步 4）与压后首样本重锚轮（步 5'）
  // 本轮不推进差分；校准轮由 anchorCalibrationRound 表达，三者同为「建链中」。
  let anchorBuildingRound = false;
  // 样本轮转移收尾（统一用于校准/建链/重锚/常规四类样本轮）：相对入口 prevKind
  // 计数 kind 翻转，净化 rho 有效时落账，prev 四字段重同步到当前轮。
  const applySamplePrev = (s: AnchorSample): void => {
    if (entryPrevKind !== undefined && entryPrevKind !== s.kind) {
      anchorFlipCount = (entryFlipCount ?? 0) + 1;
    }
    const rho = sanitizeRho(s.rhoAnchor);
    if (rho !== undefined) anchorLastRho = rho;
    anchorPrevStepTokens = total;
    anchorPrevTotalTokens = s.total;
    anchorPrevKind = s.kind;
    anchorPrevLogRevision = s.logRevision;
  };
  // 样本缺失轮（s=null）：仅推进 prevStep 到当前，清 prevTotal/Kind/Rev（链不灭，
  // 恢复轮必然走 B 桥接）；不计翻转、lastRho 保留。
  const applyNullPrev = (): void => {
    anchorPrevStepTokens = total;
    anchorPrevTotalTokens = undefined;
    anchorPrevKind = undefined;
    anchorPrevLogRevision = undefined;
  };
  if (anchorSample !== undefined) {
    // 步 1：s===undefined 整步跳过（本块不进入，锚定字段原样透传）。
    if (!meterValid) {
      // 步 2：计量缺失轮不推进、不更新 prev（本轮样本忽略）；仅 compress 同轮
      // 置 NaN 哨兵并清 prev 四字段（下轮有效计量走校准，信号不跨轮被差分吃掉），
      // lastRho/flip 保留。
      if (compressConsumed) {
        anchorGrowthTokens = Number.NaN;
        anchorPrevStepTokens = undefined;
        anchorPrevTotalTokens = undefined;
        anchorPrevKind = undefined;
        anchorPrevLogRevision = undefined;
        // 2026-12-12 修正：压后首个有效样本仍是「锚未换代」的样本，同样不能当
        // 零点，故此处一并挂起（否则下一有效轮走校准、以压前口径重锚，病灶复现）。
        anchorResyncPending = true;
      }
    } else if (anchorResyncPending) {
      // 步 5'（2026-12-12 修正）：压后首样本。宿主此刻已换锚（该样本的 usage
      // 来自压后请求），但本轮差分 = 真实步进增长 + 真实缩量，含压缩造成的
      // 一次性巨幅跳变（样本 3 为 −51085），必须整轮丢弃；清零重锚并同步 prev，
      // 锚定赛道自此续行（代价 ≤ 一个模型步的真实增长，换掉的是系统性负差）。
      anchorResyncPending = false;
      anchorGrowthTokens = 0;
      anchorBuildingRound = true;
      if (anchorSample !== null) applySamplePrev(anchorSample);
      else applyNullPrev();
    } else if (Number.isNaN(anchorGrowthTokens) || !Number.isFinite(baseline)) {
      // 步 3：校准轮（哨兵未清或步进基线未校准；基线判定在步骤 2 之后，故
      // valid-meter compress 已重锚有限基线的轮次落入步 5 而非本轮）。清零并
      // 重同步 prev，本轮与步骤 3 同点早返回（紧急亦不触发）。
      anchorCalibrationRound = true;
      anchorGrowthTokens = 0;
      if (anchorSample !== null) applySamplePrev(anchorSample);
      else applyNullPrev();
    } else if (compressConsumed) {
      // 步 5（2026-12-12 修正）：压缩轮不重锚到本轮样本——宿主 `measure()` 的锚
      // 此刻仍指向压缩前那条 assistant usage（压缩只在投影里换了 surface，锚从未
      // 换代），本轮样本 = 压后真实压力 + (真实缩量 − 启发式 shadow 价)，把它当
      // 零点会让下一轮的巨幅负差吞掉累计（样本 3：−3.5%→−36% 逐段恶化）。
      // 处置：累计清零（模型已响应压缩、段重置），但 prev 与翻转/rho 原样保留
      // （样本的 rho 分母由压前 usage 与压后 surface 混合，已失真，不入账），
      // 挂起至压后首样本再同步。本条先于建链判定，避免无链时也把压前口径落链。
      anchorGrowthTokens = 0;
      anchorResyncPending = true;
    } else if (!chainEstablished) {
      // 步 4：建链轮。清零并以当前轮落链，不推进差分。
      anchorGrowthTokens = 0;
      anchorBuildingRound = true;
      if (anchorSample !== null) applySamplePrev(anchorSample);
      else applyNullPrev();
    } else {
      // 步 6：常规推进。按入口 prev 组 P 计 A/B 差分并累加；样本尾同上，
      // null 轮走 C2 清尾（applyNullPrev）。
      const delta = computeAnchorDelta(
        anchorSample,
        {
          prevStep: runtime.anchorPrevStepTokens,
          prevTotal: runtime.anchorPrevTotalTokens,
          prevKind: runtime.anchorPrevKind,
          prevLogRevision: runtime.anchorPrevLogRevision,
          lastRho: runtime.anchorLastRho,
        },
        total,
      );
      anchorGrowthTokens = (anchorGrowthTokens ?? 0) + delta;
      if (anchorSample !== null) applySamplePrev(anchorSample);
      else applyNullPrev();
    }
  }

  // P1 §6.5 标记位在判定段置位（build 闭包读取轮内最新值）；早返回路径恒缺省。
  let emergencySuppressedFlag = false;
  let thresholdValue: number | undefined;
  const build = (decision: NudgeDecision, reason: NudgeReason, growthTokens?: number): DecideResult => ({
    decision,
    reason,
    ...(growthTokens !== undefined ? { growthTokens } : {}),
    ...(thresholdValue !== undefined ? { threshold: thresholdValue } : {}),
    ...(emergencySuppressedFlag ? { emergencySuppressed: true } : {}),
    ...(anchorCalibrationRound || anchorBuildingRound ? { anchorBuilding: true } : {}),
    newRuntime: {
      stepBaselineTokens: baseline,
      emergencySuppressArmed: suppressArmed,
      lastNudgeStep,
      defer: {
        streak,
        ...(pending !== undefined ? { pending: { ...pending } } : {}),
      },
      configSnapshot: runtime.configSnapshot,
      // 入口层账本字段只透传（decide 不消费，Task 6 M-1/M-2）：携带缺失时不建键，
      // 保持既有全对象断言形状不变。
      ...(runtime.incrementsCursor !== undefined
        ? { incrementsCursor: { ...runtime.incrementsCursor } }
        : {}),
      ...(runtime.deferSkipArmed !== undefined
        ? { deferSkipArmed: runtime.deferSkipArmed }
        : {}),
      // 锚定字段透传（§5.4）：轮内变量已含本轮 2.5 推进结果；缺失（undefined）
      // 不建键，保持既有全对象断言形状不变。NaN 哨兵照常建键携带。
      ...(anchorGrowthTokens !== undefined ? { anchorGrowthTokens } : {}),
      ...(anchorPrevStepTokens !== undefined ? { anchorPrevStepTokens } : {}),
      ...(anchorPrevTotalTokens !== undefined ? { anchorPrevTotalTokens } : {}),
      ...(anchorPrevKind !== undefined ? { anchorPrevKind } : {}),
      ...(anchorPrevLogRevision !== undefined ? { anchorPrevLogRevision } : {}),
      ...(anchorLastRho !== undefined ? { anchorLastRho } : {}),
      ...(anchorFlipCount !== undefined ? { anchorFlipCount } : {}),
      ...(anchorResyncPending ? { anchorResyncPending } : {}),
    },
  });

  if (!meterValid) {
    return build('none', 'meter-invalid');
  }
  if (!Number.isFinite(baseline)) {
    baseline = total;
    return build('none', 'baseline-uncalibrated');
  }
  if (anchorCalibrationRound) {
    // 锚定校准轮与步进校准轮同一早返回点（本轮不触发，紧急亦然；
    // growthTokens 不写）。基线已有限（哨兵触发校准）时不触碰步进基线。
    if (!Number.isFinite(baseline)) baseline = total;
    return build('none', 'anchor-calibrating');
  }

  // §5.5 判定出口唯一值：锚定模式 + 链已建立（入口快照）+ 接线轮 + 累计有限
  // 时取锚定累计量，否则回退现行步进差。到达判定段（下）即写入 growthTokens。
  const triggerGrowth =
    resolveGrowthMeasurement(config) === 'anchor' &&
    chainEstablished &&
    anchorSample !== undefined &&
    anchorGrowthTokens !== undefined &&
    Number.isFinite(anchorGrowthTokens)
      ? anchorGrowthTokens
      : total - baseline;

  const emit = (decision: NudgeDecision): DecideResult => {
    baseline = mintStepTokens(Math.max(baseline, total));
    // 锚定轨同位清零（§5.5）：仅接线轮执行，prev 保留当前轮已同步的值
    // （步进基线取 max 而锚定 prev 取当前，两轨自此分叉续行）。
    if (anchorSample !== undefined) anchorGrowthTokens = 0;
    lastNudgeStep = step;
    pending = { step, turn: snapshot.openTurn };
    return build(decision, decision === 'emergency' ? 'emitted-emergency' : 'emitted', triggerGrowth);
  };

  const pr = sanitizePressureRatio(pressureRatio);
  // §6.2 锁阻断：两档都不发（reason=blocked 值），但本轮合法推进已在 build
  // 的新 runtime 中保留（增量消费/锚定累计/基线重锚不回滚，抑制只挡 emit）。
  if (blocked !== undefined) {
    thresholdValue = effectiveGrowthThreshold(config, snapshot.meter.contextWindow);
    return build('none', blocked, triggerGrowth);
  }
  if (!suppressedThisRound && pr !== undefined && pr >= config.emergencyPct) {
    // I-3 登记（连带效应，接受与否属 Task 6 接线前确认义务）：持续高压且模型
    // 不响应 compress 时，pending 每步被 emit 的新值覆盖、次步模型步完成即可
    // 再记一次 streak+1——streak 在僵持期持续累积（只影响后续文案档位与
    // status 可见性，不再拉长阈值，§5.2）；原生自动压缩只拉低步进总量、
    // 不清 streak（见 I-2 的信号位拆分），故高压解除后 streak 仍滞留，直至
    // 一次本插件 compress 才清零。当前定案接受此连带效应
    // （硬兜底是原生压缩本身，僵持期多发的是无害文本），若评审裁决不接受，
    // 改法须落设计 §6 再改此分支。另注意（结构修复 §3.3）：pressureRatio 源于
    // 最近请求压力比、无步级新鲜度——抑制窗只覆盖 compress 后至首个完成步，
    // 若样本在其后仍陈旧高企，紧急档仍可能连发，由原生自动压缩解除。
    return emit('emergency');
  }

  // P1 §6.5：高压达线但被抑制窗拦下时置标记位（判定仍走常规段，reason 不变）。
  if (suppressedThisRound && pr !== undefined && pr >= config.emergencyPct) {
    emergencySuppressedFlag = true;
  }

  const threshold = effectiveGrowthThreshold(config, snapshot.meter.contextWindow);
  thresholdValue = threshold;
  const cooldownPassed = step - lastNudgeStep >= config.nudgeCooldownSteps;
  if (triggerGrowth >= threshold && cooldownPassed) {
    // §6.2 B2 收益下限：候选总量低于 minNudgeTokens 时抑制常规档且不推进
    // emit 状态（lastNudgeStep/基线不动，下轮可再评估）。紧急档不受此约束；
    // candidates 缺省（未评估）不抑制。reason 优先级在 growth-below 之后。
    if (
      inputs?.candidates !== undefined
      && inputs.candidates.tokens < resolveTokenFloor(config, 'minNudgeTokens')
    ) {
      return build('none', 'insufficient-candidates', triggerGrowth);
    }
    return emit('regular');
  }
  // §6.5 优先级：cooldown 先于 growth-below-threshold（两者皆不达时报 cooldown）。
  return build('none', cooldownPassed ? 'growth-below-threshold' : 'cooldown', triggerGrowth);
}
