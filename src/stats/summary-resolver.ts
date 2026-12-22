/**
 * On-demand access to the checkpoint text of one historical compression.
 * The body stays in the host's original log; it is never copied into the
 * statistics store and is never reconstructed from token counts.
 */
import { readCheckpointText } from '../core/compression-log.js';
import {
  LogSourceError,
  classifySessionLogError,
  createSessionLogSource,
  type SessionLogPersistence,
} from '../ports/session-log-source.js';

export type SummaryReadState = 'available' | 'missing' | 'unavailable';

export type SummaryReadResult =
  | { readonly state: 'available'; readonly text: string }
  | {
    readonly state: 'missing' | 'unavailable';
    readonly message: string;
    readonly retryable: boolean;
  };

export type SummaryResolver = (
  sessionId: string,
  compactionId: string,
  options?: { signal?: AbortSignal },
) => Promise<SummaryReadResult>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function failure(
  state: 'missing' | 'unavailable',
  message: string,
  retryable: boolean,
): SummaryReadResult {
  return { state, message, retryable };
}

function failureFromLog(error: LogSourceError, signal?: AbortSignal): SummaryReadResult {
  if (error.kind === 'missing') {
    return failure('missing', '原始会话日志已移除，无法查看当时摘要。', false);
  }
  if (error.kind === 'unintelligible') {
    return failure('unavailable', '原始会话日志损坏或格式不受支持，无法读取当时摘要。', false);
  }
  if (signal?.aborted) throw new DOMException('The operation was aborted', 'AbortError');
  return failure('unavailable', '原始会话日志暂时无法读取，请稍后重试。', true);
}

/**
 * Resolve summary text by scanning one read-only handle. A missing body is
 * distinct from a missing log and from a temporary read failure. The handle
 * is always closed; one failed lookup never alters statistics or log state.
 */
export function createSummaryResolver(persistence: SessionLogPersistence): SummaryResolver {
  const source = createSessionLogSource(persistence);
  return async (sessionId, compactionId, options = {}) => {
    const signal = options.signal;
    if (signal?.aborted) throw new DOMException('The operation was aborted', 'AbortError');
    let handle;
    try {
      handle = await source.open(sessionId, 'read', signal === undefined ? undefined : { signal });
    } catch (error) {
      const classified = classifySessionLogError(error);
      return failureFromLog(classified, signal);
    }
    try {
      const result = await handle.read(undefined, undefined, signal === undefined ? undefined : { signal });
      if (signal?.aborted) throw new DOMException('The operation was aborted', 'AbortError');
      for (const event of result.events) {
        if (event.type !== 'user/message' || !isRecord(event.data)) continue;
        const data = event.data;
        if (!isRecord(data.source) || data.source.kind !== 'compact-checkpoint'
          || data.source.compactionId !== compactionId) continue;
        let text: string | null;
        try {
          text = readCheckpointText(data.content, compactionId);
        } catch {
          return failure('unavailable', '这笔记账对应的检查点正文格式无法识别，无法展示当时摘要。', false);
        }
        if (text !== null && text.length > 0) return { state: 'available', text };
        return failure('missing', '这笔记账对应的检查点没有可展示的摘要正文。', false);
      }
      return failure('missing', '原始日志中找不到这笔记账对应的检查点正文；统计数字仍然保留。', false);
    } catch (error) {
      const classified = classifySessionLogError(error);
      return failureFromLog(classified, signal);
    } finally {
      try { await handle.close(); } catch { /* the read result is already decided */ }
    }
  };
}
