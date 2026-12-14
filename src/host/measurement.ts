/**
 * 宿主计量面解析边界（2026-12-14 设计
 * docs/superpowers/specs/2026-12-14-measurement-parse-boundary-design.md）：
 * tokenMeter 返回值的唯一收窄点。adapter 五入口（estimateMessage /
 * contextPressure 窗口 / measure 校准 / measure 锚定 / contextPressure 压力比）
 * 全部经此解析，脏值在入口被归一为 `null` / `undefined`，不再穿透到核心层
 * （scheduler / anchor-store 纯函数保持零改动，样本字段完整性由此边界保证）。
 *
 * 口径上逐字对齐此前 adapter 散装校验，仅三处脏值收紧：
 * - `logRevision` 非有限/异型 → 样本作废权移交边界（parsed.logRevision =
 *   undefined，adapter 整样本回 null；核心层连续性守卫不再见非有限值）；
 * - 校准面 measure 返回 null → 省略校准数（体内抛错仍走 PROJECTION_READ_FAILED，
 *   缺配守卫 TOKEN_METER_UNAVAILABLE 由 adapter 保留）；
 * - estimateMessage 非有限/异型 → undefined 哨兵（下游走节点占位价）；
 * - pressure/window 符号策略不变（负值原样透传，拦截仍归 adapter 调用点）。
 *
 * 已知 parity 差异（2026-12-14 对抗审查登记，均为 fail-closed、现行宿主不可达）：
 * 校准面经全量解析后多读 baseline/logRevision/usage/surface 字段，敌意 getter
 * 抛错会放大到快照失败面（旧代码仅读 totalTokens）；function 型 baseline/pressure
 * 对象旧代码属性直读可穿、新 record() 排除（kind 归 none / pressure 归 undefined）。
 */
import type { AnchorKind } from '../core/types.js';

/** 有限数原语：仅 `typeof === 'number'` 且 Number.isFinite 时返回原值，否则 undefined。 */
export function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** record 原语：仅非 null 对象（typeof === 'object'）时收窄为 Record，否则 undefined。 */
export function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

/** parseTokenMeasurement 的收窄结果（§3 接口）：字段缺失即该派生量不可信。 */
export interface ParsedMeasurement {
  totalTokens: number;
  logRevision: number | undefined;
  kind: AnchorKind;
  usagePromptTokens: number | undefined;
  usageTotalTokens: number | undefined;
  surface: { surfaceTokens: number; surfaceDeltaTokens: number } | undefined;
}

/**
 * measure() 返回值收窄（组装门序与现行 sampleAnchor 逐条对齐）：
 * ① kind 三目归一（≠usage 时 prompt/总量恒 undefined）→
 * ② usage 对象在场才读桶，prompt 三桶先于四桶（output 脏时 prompt 保留）→
 * ③ surface 组仅在总量可信且两字段有限时建组。
 * cache 桶 `?? 0` 保留（缺失/null 记 0，字符串等异型被 finite 门拦下）。
 */
export function parseTokenMeasurement(raw: unknown): ParsedMeasurement | null {
  const measurement = record(raw);
  if (measurement === undefined) return null;
  const totalTokens = finiteNumber(measurement.totalTokens);
  if (totalTokens === undefined) return null;
  const baseline = record(measurement.baseline);
  const rawKind = baseline?.kind;
  const kind: AnchorKind = rawKind === 'usage'
    ? 'usage'
    : rawKind === 'estimated'
      ? 'estimated'
      : 'none';
  const parsed: ParsedMeasurement = {
    totalTokens,
    logRevision: finiteNumber(measurement.logRevision),
    kind,
    usagePromptTokens: undefined,
    usageTotalTokens: undefined,
    surface: undefined,
  };
  if (kind !== 'usage') return parsed;
  const usage = baseline === undefined ? undefined : record(baseline.usage);
  if (usage === undefined) return parsed;
  const inputTokens = finiteNumber(usage.inputTokens);
  const cacheReadTokens = finiteNumber(usage.cacheReadTokens ?? 0);
  const cacheWriteTokens = finiteNumber(usage.cacheWriteTokens ?? 0);
  const outputTokens = finiteNumber(usage.outputTokens);
  if (inputTokens !== undefined && cacheReadTokens !== undefined && cacheWriteTokens !== undefined) {
    parsed.usagePromptTokens = inputTokens + cacheReadTokens + cacheWriteTokens;
  }
  if (inputTokens === undefined || cacheReadTokens === undefined
    || cacheWriteTokens === undefined || outputTokens === undefined) {
    return parsed;
  }
  parsed.usageTotalTokens = inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens;
  const surfaceTokens = finiteNumber(measurement.surfaceTokens);
  const surfaceDeltaTokens = finiteNumber(measurement.surfaceDeltaTokens);
  if (surfaceTokens !== undefined && surfaceDeltaTokens !== undefined) {
    parsed.surface = { surfaceTokens, surfaceDeltaTokens };
  }
  return parsed;
}

/** contextPressure() 双字段压力样本收窄（符号透传，策略留 adapter）。 */
export function parseContextPressure(
  raw: unknown,
): { pressureTokens: number; contextWindow: number } | undefined {
  const pressure = record(raw);
  if (pressure === undefined) return undefined;
  const pressureTokens = finiteNumber(pressure.pressureTokens);
  const contextWindow = finiteNumber(pressure.contextWindow);
  if (pressureTokens === undefined || contextWindow === undefined) return undefined;
  return { pressureTokens, contextWindow };
}

/** contextPressure() 单字段窗口收窄（pressureTokens 脏不影响窗口可用）。 */
export function parseContextWindow(raw: unknown): number | undefined {
  const pressure = record(raw);
  return pressure === undefined ? undefined : finiteNumber(pressure.contextWindow);
}

/** estimateMessage() 返回值收窄：非有限/异型回 undefined 哨兵（下游走占位价）。 */
export function parseEstimateTokens(raw: unknown): number | undefined {
  return finiteNumber(raw);
}
