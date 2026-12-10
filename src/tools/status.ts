/**
 * `context_status` 工具（设计 §8.2；Task 6 落地）：只读校准快照 + 运行态 →
 * `renderStatus` 全字段回执。parallel-safe（只读同一不可变快照，§8）。
 *
 * 义务 7 定案（子会话/fork 探针，证据见 tests/host-contract/adapter.test.ts）：
 * subagent 会话（header.origin='subagent' 或 delegationDepth>0）工具隐藏——
 * execute 返回 `visible:false` 隐藏回执；fork 会话（isSeeded）投影重放正常、
 * 工具可见。工具注册是全局的、选择性隐藏只能在 execute 层实现
 * （restrict 隐藏是 preset 配置面，非本插件可控）；隐藏回执保持
 * output 契约（text+visible），不抛异常。
 *
 * execute 的 session 解析：优先 `exec.agent.session`（S8 实测 PTC 子调用在场），
 * 回落 `exec.session`。快照走 adapter calibrate 意图（§5.3 校准口径）；
 * GateResult 失败回执文本携带失败码，不编造数值。
 */
import type { PluginConfig } from '../config.js';
import { renderStatus } from '../core/render.js';
import type { HostAdapter } from '../host/adapter.js';
import { isGateFailure } from '../host/adapter.js';
import { getPromptTexts, resolvePromptLocale } from '../prompt/text.js';
import type { SessionRuntimeStore } from '../runtime.js';

export const CONTEXT_STATUS_TOOL_NAME = 'context_status';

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
      'Report context pressure, growth to the next nudge (with defer backoff), '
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
      const locale = resolvePromptLocale(config.promptLocale);
      const texts = getPromptTexts(locale);
      const session = (exec?.agent?.session ?? exec?.session) as any;
      if (session === undefined || session === null) {
        return { text: `${CONTEXT_STATUS_TOOL_NAME} unavailable: no session in execution context`, visible: true };
      }
      if (adapter.isSubagentSession(session)) {
        return { text: texts.hiddenInSubagent, visible: false };
      }
      const snapshot = adapter.getSnapshot(session, exec?.agent, 'calibrate');
      if (isGateFailure(snapshot)) {
        return {
          text: `${CONTEXT_STATUS_TOOL_NAME} unavailable: ${snapshot.code} (${snapshot.detail})`,
          visible: true,
        };
      }
      const runtime = store.getOrCreate(
        String(session.id),
        config,
        snapshot.meter.totalTokens,
        0,
      );
      return { text: renderStatus(snapshot, runtime, config, { locale }), visible: true };
    },
  };
}
