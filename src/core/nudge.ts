/**
 * 层 D：提醒分级（P1 设计 §6.4，B4）——建议 vs 指令的固定规则分类。
 * 零额外模型调用：只读 decide 出口与新运行态。不改变触发条件，只改措辞
 * 与紧迫度。turn 阶段行已于 2026-12-14 删除（用户定案：该判断几乎恒判
 * tool-loop 且只产出一句可被用作推迟借口的文案，信号无存在价值）。
 *
 * `NudgeIntent` 类型单源在 `scheduler.ts`（decide 出口层），此处只做分类
 * 规则（避免 scheduler→nudge 反向依赖）；本模块再导出该类型供接线层单点引用。
 */
import type { PluginConfig } from '../config.js';
import type { NudgeDecision, NudgeIntent, SessionRuntime } from './scheduler.js';

export type { NudgeIntent } from './scheduler.js';

export interface NudgeSignals {
  candidateTokens: number;
  candidateCount: number;
  /**
   * 入口 runtime 是否有未响应的 `defer.pending`（接线层在 decide 前捕获，
   * §6.4 规则原文的「入口 runtime」口径）。不能用 newRuntime.pending 代替：
   * emit 每轮都在 newRuntime 里新建 pending，它在场只说明刚发了提醒，
   * 不是未响应的证据。缺省 = 无。
   */
  pendingUnresponded?: boolean;
}

/**
 * directive 升级门槛（2026-12-14 用户定案）：连续无视满 2 次，第 3 次起
 * 变指令口气。与 `deferThreshold`（默认 3，管升级说明行）解耦——口气升级
 * 快于升级说明行，避免前两次「建议」被当成可以无限拖延的信号。
 */
export const DIRECTIVE_STREAK_THRESHOLD = 2;

/**
 * intent 分级（§6.4 固定规则）：
 * - 紧急档 → `directive`；
 * - 常规档 ∧（`newRuntime.defer.streak ≥ DIRECTIVE_STREAK_THRESHOLD(2)` ∨ 入口 pending 未响应）
 *   → `directive`（已在升级线上，不再允许「随便忽略」）；
 * - 其余 → `advisory`。
 * streak 统一取 newRuntime（与渲染 streak 同源，避免同句口吻自相矛盾）；
 * pending 未响应取入口口径（见 NudgeSignals.pendingUnresponded 说明），
 * 该分支在默认冷却（5 步）下不可达、仅 `nudgeCooldownSteps ≤ 1` 或紧急
 * 连发时可达——决策表用例显式覆盖（tests/core/nudge.test.ts）。
 */
export function classifyIntent(
  decision: NudgeDecision,
  newRuntime: SessionRuntime,
  config: PluginConfig,
  signals: NudgeSignals,
): { intent: NudgeIntent; reasons: string[] } {
  if (decision === 'emergency') {
    return { intent: 'directive', reasons: ['emergency'] };
  }
  if (decision === 'regular') {
    const reasons: string[] = [];
    if (newRuntime.defer.streak >= DIRECTIVE_STREAK_THRESHOLD) reasons.push('streak');
    if (signals.pendingUnresponded === true) reasons.push('pending-unresponded');
    if (reasons.length > 0) return { intent: 'directive', reasons };
  }
  return { intent: 'advisory', reasons: [] };
}
