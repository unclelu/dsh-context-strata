/**
 * 投影 unit 注册口径与 plain JSON 序列化约定（设计 §4.2、§10；Task 4 落口径，
 * Task 6 在 adapter 接线真实注册）。
 *
 * 本文件冻结 unit 身份（key/stateVersion）与状态序列化形状；注册本体在
 * `adapter.ts`（消费此口径 + applyCoreEvent）。序列化纪律：状态只许
 * plain JSON（无 Map/Set/类实例/全文文本，§10），`apply` 未关心事件返回
 * 同引用（applyCoreEvent 遵守）。
 */
import type { ProjectionState } from '../core/projection.js';

/** unit key 定案（Task 3 评审轮：`context-strata:blocks`）。 */
export const PROJECTION_UNIT_KEY = 'context-strata:blocks';

/** 状态版本定案；形状变更时递增并走重放迁移，不就地改旧版本语义。v2 增补 headSystemSeq（系统头刷新账本）；v3 增补 standing 块种类（宿主环境注入恒受保护，属 fold 语义变更——旧检查点行内同类节点仍钉为 user，须全量重折纠正）；v4 增补 toolCalls（工具调用计数，属 fold 语义变更——旧检查点无该字段，同样须全量重折）；v5 增补节点 standingKey（standing 分级设计 §4.3.5：恢复路径按**持久化的节点形状**重建、不按事件重算，故不升版时恢复过的会话 key 恒空、策略静默退化为全保，无报错无痕迹；注册面 node schema 同笔加可选字段，否则恢复期 parse 抛错）；v6 增补节点 sourceKind（P1 设计 §4.1：提醒块识别的唯一信号，恢复路径同样按持久化节点形状重建，须升版触发旧状态重折补齐，否则恢复会话的旧提醒块恒无 sourceKind、误计入用户消息）；v7 增补退休检查点集合 retiredCheckpointSeqs 与台账行 kind（P2 设计 §6.1：退休指针须跨重启存活派生，否则重启后复活为普通检查点——旧行版本不符走全量重折补齐，而非就地补默认）；v8 增补两视图的 chunks 形状（两视图的节点数组改为 surfaceChunks/historyChunks 分组表：消除逐事件浅拷整表的 O(N²)，恢复与消费统一走 iterChunks 展平；旧行版本不符由框架跳种子走 init 全量重折，不就地补默认）。 */
export const PROJECTION_STATE_VERSION = 8;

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
    surfaceChunks: (v) => Array.isArray(v),
    historyChunks: (v) => Array.isArray(v),
    shadowedSeqs: (v) => Array.isArray(v),
    checkpointSources: isPlainRecord,
    // Task 6 增补字段（增量账本：锁/计数/台账），校验口径同步
    seenNodeEvent: (v) => typeof v === 'boolean',
    headSystemSeq: (v) => v === null || typeof v === 'number',
    pendingStarts: (v) => Array.isArray(v),
    pendingSummaries: isPlainRecord,
    modelStepsCompleted: (v) => typeof v === 'number',
    compressCompleted: (v) => typeof v === 'number',
    nativeCompressCompleted: (v) => typeof v === 'number',
    compressTransactions: (v) => Array.isArray(v),
    // v7（P2 §6.1）：退休集合，旧行缺字段直接抛错走重折（不静默补默认）
    retiredCheckpointSeqs: (v) => Array.isArray(v),
    // v4：工具调用计数账本（名字 → 次数；值须全为 number）
    toolCalls: (v) => isPlainRecord(v)
      && Object.values(v as Record<string, unknown>).every((n) => typeof n === 'number'),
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
