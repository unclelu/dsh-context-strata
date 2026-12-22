/**
 * pre-step 纯派生助手（自 `index.ts` 的 `applyPreStep` 中段逐字抽取）：
 * 累计计数游标差分、投递步排除臂、有效配置合成、终局运行态组装与判定
 * 日志条目合成。全部纯函数（无 IO、无宿主面）；入口层只排序列 IO 与
 * 调用（permit 恢复读 → 快照 → 采样 → decide → 落账 → 校准投递），
 * 顺序语义由 `applyPreStep` 持有，本文件不含调度判断（判断在
 * `core/scheduler.decide`）。
 */
import type { PluginConfig } from '../config.js';
import type { CandidatePlan } from './candidates.js';
import type {
  IncrementsCursor,
  NudgeDecision,
  NudgeIntent,
  NudgeLogEntry,
  NudgeReason,
  SessionRuntime,
} from './scheduler.js';

/**
 * 累计计数差分（首次观测采纳当次计数为游标，存量历史不回溯）。
 * 游标只吃调度消费的三项；工具调用计数是只读观测面，不入游标。
 */
export function diffIncrements(
  storedCursor: IncrementsCursor | undefined,
  counts: IncrementsCursor,
): { modelStepsCompleted: number; compressCompleted: number; nativeCompressCompleted: number } {
  const cursor: IncrementsCursor = storedCursor ?? {
    modelStepsCompleted: counts.modelStepsCompleted,
    compressCompleted: counts.compressCompleted,
    nativeCompressCompleted: counts.nativeCompressCompleted,
  };
  return {
    modelStepsCompleted: Math.max(0, counts.modelStepsCompleted - cursor.modelStepsCompleted),
    compressCompleted: Math.max(0, counts.compressCompleted - cursor.compressCompleted),
    nativeCompressCompleted: Math.max(0, counts.nativeCompressCompleted - cursor.nativeCompressCompleted),
  };
}

/**
 * 投递步排除（臂消耗一次性）：臂置位且本轮有模型步增量时从增量中
 * 扣除 1（投递步自身完成不记 defer），返回消耗后的臂值。
 * `increments` 是 `diffIncrements` 的当轮新对象，就地扣减不外泄。
 */
export function consumeDeferSkipArm(
  deferSkipArmed: boolean | undefined,
  increments: { modelStepsCompleted: number },
): boolean {
  let armed = deferSkipArmed === true;
  if (armed && increments.modelStepsCompleted > 0) {
    increments.modelStepsCompleted = Math.max(0, increments.modelStepsCompleted - 1);
    armed = false;
  }
  return armed;
}

/** 臂置位（发出轮且先前无 pending 在途时）；其余路径原样保留现值。 */
export function nextDeferSkipArmed(
  armed: boolean,
  decision: NudgeDecision,
  hadPendingBefore: boolean,
): boolean {
  return decision !== 'none' && !hadPendingBefore ? true : armed;
}

/**
 * 有效配置合成：会话冻结快照 enabled 与本轮实时值取与后的有效使能、
 * 增长阈值实时值同源合成；双键与快照全等时原样传快照引用（零分配常态）。
 */
export function synthesizeEffConfig(
  configSnapshot: PluginConfig,
  effEnabled: boolean,
  effGrowth: number,
): PluginConfig {
  return effEnabled === configSnapshot.enabled
    && effGrowth === configSnapshot.growthTokens
    ? configSnapshot
    : { ...configSnapshot, enabled: effEnabled, growthTokens: effGrowth };
}

/**
 * 终局运行态组装：游标推进到本轮快照累计计数、落臂值与本轮实时开关值
 * （每轮恒写，含 false，供下轮翻转判定与恒存捕获）。
 */
export function buildFinalRuntime(
  newRuntime: SessionRuntime,
  counts: IncrementsCursor,
  armed: boolean,
  compressionLiveNow: boolean,
): SessionRuntime {
  return {
    ...newRuntime,
    incrementsCursor: {
      modelStepsCompleted: counts.modelStepsCompleted,
      compressCompleted: counts.compressCompleted,
      nativeCompressCompleted: counts.nativeCompressCompleted,
    },
    deferSkipArmed: armed,
    compressionLiveAtLastStep: compressionLiveNow,
  };
}

/** `buildNudgeLogEntry` 入参（现行内联自由变量收口）。 */
export interface NudgeLogEntryInputs {
  step: number;
  turn: number | null;
  decision: NudgeDecision;
  reason: NudgeReason;
  growthTokens?: number;
  threshold?: number;
  intent?: NudgeIntent;
  anchorBuilding?: boolean;
  plan?: CandidatePlan;
  planStatus?: 'ok' | 'empty' | 'failed';
  newRuntime: SessionRuntime;
}

/**
 * 判定日志条目合成（落会话侧表，不进 runtime、不落锚定记录）；
 * lastNudgeStep/baseline 取 newRuntime 供抑制轮对照，baseline 非有限落 null。
 */
export function buildNudgeLogEntry(inputs: NudgeLogEntryInputs): NudgeLogEntry {
  const { newRuntime } = inputs;
  return {
    step: inputs.step,
    turn: inputs.turn,
    decision: inputs.decision,
    reason: inputs.reason,
    ...(inputs.growthTokens !== undefined ? { growth: inputs.growthTokens } : {}),
    ...(inputs.threshold !== undefined ? { threshold: inputs.threshold } : {}),
    ...(inputs.intent !== undefined ? { intent: inputs.intent } : {}),
    ...(inputs.anchorBuilding === true ? { anchorBuilding: true } : {}),
    ...(inputs.plan !== undefined ? { candidateTokens: inputs.plan.totalTokens, candidateCount: inputs.plan.totalCount } : {}),
    ...(inputs.planStatus !== undefined ? { planStatus: inputs.planStatus } : {}),
    streak: newRuntime.defer.streak,
    pending: newRuntime.defer.pending !== undefined,
    lastNudgeStep: newRuntime.lastNudgeStep,
    baseline: Number.isFinite(newRuntime.stepBaselineTokens)
      ? Number(newRuntime.stepBaselineTokens)
      : null,
  };
}
