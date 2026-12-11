/**
 * `context_status` 工具（设计 §8.2；Task 6 落地，Task 6 修复轮 Important-1 修订）：
 * 只读校准快照 + 运行态 → `renderStatus` 全字段回执。parallel-safe
 * （只读同一不可变快照，§8）。
 *
 * 子会话同权（2026-12-11 反转旧排除定案）：注册走宿主条件激活 `when`
 * （`strataToolRegistrationOptions`，四工具同走此出口）恒放行——父/fork/
 * subagent 会话步进声明集均含本工具；execute 无子会话防御，子会话走正常
 * 路径返回其自身会话状态。
 *
 * execute 的 session 解析：优先 `exec.agent.session`（S8 实测 PTC 子调用在场），
 * 回落 `exec.session`。快照走 adapter calibrate 意图（§5.3 校准口径）；
 * GateResult 失败回执文本携带失败码，不编造数值。渲染配置读 runtime 的
 * 会话冻结快照 `configSnapshot`（无 runtime 时回退闭包 config，Minor-7）。
 */
import type { PluginConfig } from '../config.js';
import { renderStatus } from '../core/render.js';
import type { HostAdapter, SessionLike } from '../host/adapter.js';
import { isGateFailure } from '../host/adapter.js';
import { resolvePromptLocale } from '../prompt/text.js';
import type { SessionRuntimeStore } from '../runtime.js';

export const CONTEXT_STATUS_TOOL_NAME = 'context_status';

/** 工具条件激活上下文的最小结构面（宿主 ToolActivationContext 的相关投影）。 */
export interface StrataToolActivationContext {
  agent?: { session?: SessionLike } | undefined;
}

/** 工具注册选项的最小结构面（宿主 ToolRegistrationOptions 的相关投影）。 */
export interface StrataToolRegistrationOptions {
  when: (context: StrataToolActivationContext) => boolean;
}

/**
 * strata 工具共用注册出口：`when` 全函数恒放行（结构修复定案：不按会话
 * 类型分流）。形参保留 adapter 以维持既有调用面，内部不再判别会话类型。
 */
export function strataToolRegistrationOptions(_adapter: HostAdapter): StrataToolRegistrationOptions {
  return {
    when: (_context: StrataToolActivationContext): boolean => true,
  };
}

export interface ContextStatusDeps {
  adapter: HostAdapter;
  store: SessionRuntimeStore;
  config: PluginConfig;
}

export interface ContextStatusValue {
  text: string;
  visible: boolean;
}

/** context_status 工具定义（宿主 ToolDefinition 契约：output 必填声明，S8/Task 3 定案）。 */
export function createContextStatusTool(deps: ContextStatusDeps) {
  const { adapter, store, config } = deps;
  return {
    name: CONTEXT_STATUS_TOOL_NAME,
    description:
      'Report context pressure, growth to the next nudge, '
      + 'defer count, block-table summary, recent compress transactions and lock state. '
      + 'Missing fields are reported as unknown.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    isConcurrencySafe: true,
    output: {
      schema: {
        type: 'object',
        properties: {
          text: { type: 'string' },
          visible: { type: 'boolean' },
        },
        required: ['text', 'visible'],
        additionalProperties: true,
      },
      render: (_args: unknown, value: ContextStatusValue) => [
        { type: 'text', text: value.text },
      ],
    },
    async execute(_args: unknown, exec: any): Promise<ContextStatusValue> {
      const session = (exec?.agent?.session ?? exec?.session) as any;
      if (session === undefined || session === null) {
        return { text: `${CONTEXT_STATUS_TOOL_NAME} unavailable: no session in execution context`, visible: true };
      }
      const snapshot = adapter.getSnapshot(session, exec?.agent, 'calibrate');
      if (isGateFailure(snapshot)) {
        return {
          text: `${CONTEXT_STATUS_TOOL_NAME} unavailable: ${snapshot.code} (${snapshot.detail})`,
          visible: true,
        };
      }
      const sessionId = String(session.id);
      const runtime = store.get(sessionId)
        ?? store.getOrCreate(sessionId, config, snapshot.meter.stepTokens, snapshot.counts.modelStepsCompleted);
      const effectiveConfig = runtime.configSnapshot ?? config;
      const locale = resolvePromptLocale(effectiveConfig.promptLocale);
      return { text: renderStatus(snapshot, runtime, effectiveConfig, { locale }), visible: true };
    },
  };
}
