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

export function makeSystem(seq: number, text: string): CoreEvent {
  return { seq, type: 'system/message', nodeKind: 'system', text };
}

export function makeDeveloper(seq: number, text: string): CoreEvent {
  return { seq, type: 'developer/message', nodeKind: 'developer', text };
}

export function makeUnknown(seq: number, text: string): CoreEvent {
  return { seq, type: 'vendor/message', nodeKind: 'unknown', text };
}

/** 宿主环境注入节点（user/message + 白名单 source.kind，适配层译文；恒自成一块）。 */
export function makeStanding(seq: number, text: string, standingKey?: string): CoreEvent {
  return {
    seq,
    type: 'user/message',
    nodeKind: 'standing',
    text,
    ...(standingKey !== undefined ? { standingKey } : {}),
  };
}

export function makeTurnStart(seq: number, turn: number): CoreEvent {
  return { seq, type: 'turn/start', turn, text: '' };
}

export function makeTurnEnd(seq: number, turn: number): CoreEvent {
  return { seq, type: 'turn/end', turn, text: '' };
}

export function makeCompactionStart(seq: number, compactionId: string, turn: number | null): CoreEvent {
  return { seq, type: 'compaction/start', compactionId, turn, text: '' };
}

export function makeCompactionEnd(seq: number, compactionId: string, turn: number | null): CoreEvent {
  return { seq, type: 'compaction/end', compactionId, turn, text: '' };
}

export function makeEndSeed(seq: number): CoreEvent {
  return { seq, type: 'session/end-seed', text: '' };
}

export function makeToolCall(seq: number, turn: number, toolName?: string): CoreEvent {
  return {
    seq,
    type: 'tool/call',
    turn,
    text: '',
    ...(toolName !== undefined ? { toolName } : {}),
  };
}

/** PTC 子调用（`run_code` 内派发；宿主类型 `tool/ptc-dispatch`，同样带工具名）。 */
export function makePtcDispatch(seq: number, turn: number, toolName: string): CoreEvent {
  return { seq, type: 'tool/ptc-dispatch', turn, text: '', toolName };
}

/**
 * 带 replace surfaceOp 的检查点节点：span 为被替换的 surface 节点 seq（surface 序）。
 * sourceEventSeqs 默认取 shadowed-only 拼写（= span 全节点 seq，设计 §5.2）；
 * 可显式传入原生拼写（含事务 seq）验证 tier 派生对其的容忍。
 * type 仍为 `user/message`（双重分类，reducer 须以 nodeKind 为准）。
 */
export function makeReplaceCheckpoint(
  seq: number,
  compactionId: string,
  spanSeqs: number[],
  text: string,
  sourceEventSeqs?: number[],
): CoreEvent {
  return {
    seq,
    type: 'user/message',
    nodeKind: 'checkpoint',
    text,
    compactionId,
    sourceEventSeqs: sourceEventSeqs ? [...sourceEventSeqs] : [...spanSeqs],
    surfaceOp: { op: 'replace', startSeq: spanSeqs[0], endSeq: spanSeqs[spanSeqs.length - 1] },
    shadowedSeqs: [...spanSeqs],
  };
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
