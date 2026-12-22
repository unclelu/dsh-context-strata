/**
 * 三写工具（compress/retire/rewrite）写前守卫单源：定序逐字冻结
 * `NO_SESSION → COMPRESSION_DISABLED → SELECTOR_PRUNER（在调用方 try 内）
 * → 取快照`。错误码常量仍单源于 `host/adapter.ts`（本文件只收 detail 文案
 * 与定序判别），守卫返回判别结果由各工具译回执；pruner 检查留调用方 try 内，
 * stub 抛错→内部错误回执口径不变。
 */
import { SELECTOR_PRUNER_TOOL_NAME } from '../host/adapter.js';

/** NO_SESSION 守卫判别结果：失败支携带回执三元组（text 由工具名拼装）。 */
export type WriteSessionResolution =
  | { ok: true; session: any }
  | { ok: false; code: 'NO_SESSION'; detail: string; retryable: false; text: string };

/** 第 1 序：执行上下文无 session 判别（`exec.agent.session ?? exec.session`）。 */
export function resolveWriteSession(exec: any, toolName: string): WriteSessionResolution {
  const session = (exec?.agent?.session ?? exec?.session) as any;
  if (session === undefined || session === null) {
    return {
      ok: false,
      code: 'NO_SESSION',
      detail: 'no session in execution context',
      retryable: false,
      text: `${toolName} unavailable: no session in execution context`,
    };
  }
  return { ok: true, session };
}

/**
 * 第 2 序：压缩总开关关态判别（`=== false` 语义：缺省注入/非 false 不拒）。
 * 关态不产生新检查点，增长由 DSH 原生压缩兜底；码取 adapter 单源常量。
 */
export function isCompressionSwitchOff(isCompressionEnabled?: () => boolean): boolean {
  return isCompressionEnabled?.() === false;
}

/** 总开关拒执行 detail（三写逐字单源）。 */
export const COMPRESSION_DISABLED_DETAIL =
  'context compression is disabled by the compression master switch: '
  + 'no new checkpoints will be produced and context growth is handled by DSH native compaction. '
  + 'Do not retry; re-enable it in the context-strata GUI tab.';

/**
 * 第 3 序（调用方 try 内）：双压拒执行 detail 两套文案参数化——compress 为
 * double-compress、lifecycle（retire/rewrite）为 double-manage checkpoint
 * summaries，其余句子逐字共用。
 */
export function selectorPrunerFailureDetail(
  toolName: string,
  kind: 'compress' | 'lifecycle',
): string {
  const verb = kind === 'compress'
    ? 'would double-compress'
    : 'would double-manage checkpoint summaries';
  return `selector pruner tool '${SELECTOR_PRUNER_TOOL_NAME}' (dsh-context-compression-improved) is installed; `
    + `co-installing it with ${toolName} ${verb} and harm quality. `
    + `Uninstall the improved plugin to use ${toolName}.`;
}
