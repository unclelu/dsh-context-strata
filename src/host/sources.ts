/**
 * strata-nudge 消息来源身份（设计 §4.2/§8.6）：nudge 注入消息的
 * `source.kind = 'strata-nudge'`，经宿主 `MessageSourceMap` 接口合并注册
 * （与 dsh-compaction 的 `compact-checkpoint` 同一扩展面）。入口层构造
 * UserMessage 时用此 source，消费方（折叠/调试/未来恢复面）可按 kind 识别。
 */
import type { MessageSourceMap } from '@deepseek-ai/dsh-llm';

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'strata-nudge': { kind: 'strata-nudge' };
  }
}

/** nudge 消息的 source 字面量（入口层 createUserMessage 消费）。 */
export const STRATA_NUDGE_SOURCE: MessageSourceMap['strata-nudge'] = { kind: 'strata-nudge' };
