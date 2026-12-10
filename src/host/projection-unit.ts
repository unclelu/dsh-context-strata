/**
 * 投影 unit 注册口径与 plain JSON 序列化约定（设计 §4.2、§10；Task 4 只落口径）。
 *
 * 本文件只冻结 unit 身份（key/stateVersion）与状态序列化形状；真实装配
 * （向宿主 `sessionProjections` 注册 unit、`handle.stateOf` 读取面接线）
 * 在 Task 6 的 adapter 落地——此处不 import 任何宿主类型、不假装已接线。
 * 序列化纪律：状态只许 plain JSON（无 Map/Set/类实例/全文文本，§10），
 * `apply` 未关心的事件必须返回同引用（Task 6 实现时遵守，口径在此登记）。
 */
import type { ProjectionState } from '../core/projection.js';

/** unit key 定案（Task 3 评审轮：`context-strata:blocks`）。 */
export const PROJECTION_UNIT_KEY = 'context-strata:blocks';

/** 状态版本定案；形状变更时递增并走重放迁移，不就地改旧版本语义。 */
export const PROJECTION_STATE_VERSION = 1;

/** 注册口径（供 Task 6 adapter 装配时逐字消费）。 */
export interface ProjectionUnitDefinition {
  key: typeof PROJECTION_UNIT_KEY;
  stateVersion: typeof PROJECTION_STATE_VERSION;
}

export function projectionUnitDefinition(): ProjectionUnitDefinition {
  return { key: PROJECTION_UNIT_KEY, stateVersion: PROJECTION_STATE_VERSION };
}

/** 结构状态 → plain JSON 字符串（唯一序列化口径）。 */
export function serializeProjectionState(state: ProjectionState): string {
  return JSON.stringify(state);
}

/**
 * plain JSON 字符串 → 结构状态。JSON.parse 后逐字段做 typeof/Array.isArray
 * 校验（Task 4 修复轮 M2：不止存在性——字段类型不符直接抛错，不静默补
 * 默认；坏状态应在冷重放时显形而非被掩盖成空状态）。仅字段级校验，
 * 不深验数组元素形状（元素由 reduceEvents 产出，信任本地序列化来源）。
 */
export function deserializeProjectionState(json: string): ProjectionState {
  const parsed: unknown = JSON.parse(json);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('projection state: expected a plain object');
  }
  const rec = parsed as Record<string, unknown>;
  const isPlainRecord = (v: unknown): boolean =>
    v !== null && typeof v === 'object' && !Array.isArray(v);
  const checks: Record<string, (v: unknown) => boolean> = {
    generation: (v) => typeof v === 'number',
    openTurn: (v) => v === null || typeof v === 'number',
    lock: isPlainRecord,
    surfaceNodes: (v) => Array.isArray(v),
    historyNodes: (v) => Array.isArray(v),
    shadowedSeqs: (v) => Array.isArray(v),
    checkpointSources: isPlainRecord,
  };
  for (const [field, ok] of Object.entries(checks)) {
    if (!(field in rec)) {
      throw new Error(`projection state: missing field ${field}`);
    }
    if (!ok(rec[field])) {
      throw new Error(`projection state: field ${field} has wrong type`);
    }
  }
  return parsed as ProjectionState;
}
