import type { CoreEvent } from '../../src/core/types.js';

/**
 * 纯数据 fixture 工厂：只构造 CoreEvent，不引入任何宿主依赖。
 */

export function makeUser(seq: number, text: string): CoreEvent {
  return { seq, type: 'user/message', nodeKind: 'user', text };
}

export function makeAssistant(seq: number, text: string): CoreEvent {
  return { seq, type: 'assistant/message', nodeKind: 'assistant', text };
}

export function makeToolResult(seq: number, text: string): CoreEvent {
  return { seq, type: 'tool/result', nodeKind: 'tool-result', text };
}

export function makeCheckpoint(
  seq: number,
  compactionId: string,
  sourceEventSeqs: number[],
): CoreEvent {
  return {
    seq,
    type: 'user/message',
    nodeKind: 'checkpoint',
    text: '',
    compactionId,
    sourceEventSeqs: [...sourceEventSeqs],
  };
}
