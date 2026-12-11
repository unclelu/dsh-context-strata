/**
 * 调度决策与 defer 状态机（设计 §6；Task 5）。
 *
 * 纯函数层：`decide(snapshot, runtime, config, step, increments?)` 只读快照与
 * 易失态、返回新易失态，零宿主 import，不修改入参。判定点只在 pre-step
 * （§6.3「不在工具执行中发」由入口层装配保证，本模块只做纯决策）。
 *
 * 信号口径（定案）：
 * - 增长判定只读 `snapshot.meter.stepTokens`（步进口径，§6.1；结构修复 §3.2
 *   基线单所有者）。禁用校准口径差分：其与步进口径之差为系统提示恒定成本，
 *   混用即系统性推迟提醒（结构修复 §1.3 根因）。紧急档改读独立入参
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
import type { PluginConfig } from '../config.js';
import { mintStepTokens, type Snapshot, type StepTokens } from './types.js';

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

export interface DecideResult {
  decision: NudgeDecision;
  newRuntime: SessionRuntime;
}

/**
 * 新建会话运行态（纯工厂）：基线初始化为当前计量（§10 防洪水口径，由调用方
 * 在首次观测时传入即时计量；传非有限值则留待 decide 首轮校准），
 * `lastNudgeStep` 置为 `step - nudgeCooldownSteps` 使首个冷却窗口恰好放行，
 * defer 清零。configSnapshot 拷贝并冻结，调用方后改入参不影响快照（§10）。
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
 * defer 退避乘数（§6.3 单源，Task 6 修复轮 Minor-7）：`streak >= deferThreshold`
 * 后乘数 `min(2^streak, maxDeferBackoff)`，未达门槛恒 1。
 * `effectiveGrowthThreshold` 与 render 的 status 展示共用此导出，禁止第二份公式。
 */
export function deferBackoffMultiplier(config: PluginConfig, streak: number): number {
  return streak >= config.deferThreshold
    ? Math.min(2 ** streak, config.maxDeferBackoff)
    : 1;
}

/**
 * 有效增长阈值派生（§6.1 小窗 + §6.3 退避，纯函数，供 status 复用）：
 * - 小窗：`contextWindow < 4 × growthTokens` 时基数取 `contextWindow / 4`；
 *   窗口缺失（undefined 或不可用）时基数为 `growthTokens` 本身（不派生）；
 * - 退避：乘数见 `deferBackoffMultiplier`；两项组合为「基数 × 乘数」（定案）。
 */
export function effectiveGrowthThreshold(
  config: PluginConfig,
  contextWindow: number | undefined,
  streak: number,
): number {
  const usable = usableWindow(contextWindow);
  const base =
    usable !== undefined && usable < 4 * config.growthTokens
      ? usable / 4
      : config.growthTokens;
  return base * deferBackoffMultiplier(config, streak);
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
 * 一次 pre-step 的纯调度决策。
 *
 * 状态转移顺序（定案）：
 * 1. `enabled=false` → 整轮不发，runtime 原样返回（同引用，不推进任何状态）。
 * 2. 先消费增量推进 defer 状态机：compress 完成（>0）优先——streak 清零、
 *    pending 清除、基线重置为本次快照计量（计量缺失时置 NaN 待校准哨兵，
 *    下一轮有效计量经步骤 3 校准路径重锚，信号不丢，I-1 修复轮）；
 *    否则 pending 存在且模型步完成（>0）——streak +1、pending 清除
 *    （一次 pending 至多记一次 defer，与步数无关）。两者皆无时 pending 原样保留。
 * 3. 计量缺失（stepTokens 非有限）→ 整轮不发（§6.1），基线与 lastNudgeStep
 *    不推进；但步骤 2 的 defer 推进保留（增量信号与计量独立，丢掉会少记
 *    一次 defer；定案）。基线非有限（未校准）→ 以当前计量校准基线、本轮不发。
 * 4. 紧急档优先（结构修复 §3.3 解耦）：独立入参 `pressureRatio`（最近请求
 *    压力比）达线 → 'emergency'（`pressureRatio` 缺失/无效则永不触发）。
 *    定案：紧急档绕过冷却与退避——§6.2 紧急行条件未提冷却，常规行提了；
 *    原生自动压缩是硬兜底（§11），持续 ≥95% 的窗口由原生先行解除。
 *    例外：压缩后抑制窗内跳过紧急档——消费到 compress/原生压缩增量置
 *    `emergencySuppressArmed`，覆盖该轮及直至首个完成步轮（含该轮），
 *    窗口结束次轮起恢复（陈旧 `pressureTokens` 样本压后不回落，防连发误报）。
 *    发出时与常规档同样记 pending、推进基线（max 口径）与 lastNudgeStep。
 * 5. 常规档：增长量（当前计量 − 基线）≥ 有效阈值（当前 streak 派生，含步骤 2
 *    刚推进的退避）且冷却已过（`step - lastNudgeStep >= nudgeCooldownSteps`）。
 * 6. 任一档发出：基线 = max(旧基线, 当前计量)（§6.1「较大者」；nudge 投递
 *    本身占位 surface，基线在投递判定时刻以快照计量近似更新，防自触发，
 *    定案），lastNudgeStep = step，pending = {step, turn: snapshot.openTurn}；
 *    streak 不因发出而变（退避只在 compress 时清零）。
 *
 * 基线在 compress 时经步骤 2 重置为下一次 decide 的快照计量而非落盘即刻值
 * （其间多出的一步增长计入基线，量级远小于阈值；定案，见报告顾虑）。
 */
export function decide(
  snapshot: Snapshot,
  runtime: SessionRuntime,
  config: PluginConfig,
  step: number,
  increments?: StepIncrements,
  pressureRatio?: number,
): DecideResult {
  if (!config.enabled) {
    return { decision: 'none', newRuntime: runtime };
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

  const build = (decision: NudgeDecision): DecideResult => ({
    decision,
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
    },
  });

  if (!meterValid) {
    return build('none');
  }
  if (!Number.isFinite(baseline)) {
    baseline = total;
    return build('none');
  }

  const emit = (decision: NudgeDecision): DecideResult => {
    baseline = mintStepTokens(Math.max(baseline, total));
    lastNudgeStep = step;
    pending = { step, turn: snapshot.openTurn };
    return build(decision);
  };

  const pr = sanitizePressureRatio(pressureRatio);
  if (!suppressedThisRound && pr !== undefined && pr >= config.emergencyPct) {
    // I-3 登记（连带效应，接受与否属 Task 6 接线前确认义务）：持续高压且模型
    // 不响应 compress 时，pending 每步被 emit 的新值覆盖、次步模型步完成即可
    // 再记一次 streak+1——退避在僵持期持续累积至 maxDeferBackoff 封顶；原生
    // 自动压缩只拉低步进总量、不清 streak（见 I-2 的信号位拆分），故高压解除后
    // 退避仍滞留，直至一次本插件 compress 才清零。当前定案接受此连带效应
    // （硬兜底是原生压缩本身，僵持期多发的是无害文本），若评审裁决不接受，
    // 改法须落设计 §6 再改此分支。另注意（结构修复 §3.3）：pressureRatio 源于
    // 最近请求压力比、无步级新鲜度——抑制窗只覆盖 compress 后至首个完成步，
    // 若样本在其后仍陈旧高企，紧急档仍可能连发，由原生自动压缩解除。
    return emit('emergency');
  }

  const threshold = effectiveGrowthThreshold(config, snapshot.meter.contextWindow, streak);
  const growth = total - baseline;
  const cooldownPassed = step - lastNudgeStep >= config.nudgeCooldownSteps;
  if (growth >= threshold && cooldownPassed) {
    return emit('regular');
  }
  return build('none');
}
