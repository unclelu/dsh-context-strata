/**
 * 压缩日志的纯折叠。只从宿主持久化的成功插件 compress 四连产生事实；
 * 未结束尝试保留为 open，不读日志以外的状态，也不写任何存储。
 */
import { classifyCompactionOrigin, classifyStrataKind } from './projection.js';
import { METER_VERSION, meterSummaryTokens } from './txbuilder.js';

/** 日志解释口径版本；语义变化时递增，已有事实在后台整会话重建。 */
export const COMPRESSION_INDEXER_VERSION = 2;

/** 一条必需的压缩日志在结构、顺序或身份上不可理解；重试同一份日志不会成功。 */
export class PermanentLogError extends Error {
  readonly code = 'malformed-compaction-log';
  constructor(detail: string) {
    super(detail);
    this.name = 'PermanentLogError';
  }
}

/** 原始宿主日志的必要字段（Unix 毫秒时间与值域由折叠器校验）。 */
export type LogRecord = {
  seq: number;
  time: number;
  type: string;
  data?: unknown;
  sourceEventSeqs?: readonly number[];
  surfaceOp?: { op: 'replace'; startSeq: number; endSeq: number };
};

export type OpenCompactionPhase = 'started' | 'summary' | 'checkpoint';

/** 已消费日志中的未结束尝试；只保存重启续折所需的状态。 */
export type OpenCompaction = {
  compactionId: string;
  kind: 'compress';
  phase: OpenCompactionPhase;
  startSeq: number;
  startedAt: number;
  grossTokens: number | null;
  summaryTokens: number | null;
  meterVersion: number | null;
  updatedAt: number;
};

/** 一条已成功结束的插件 compress；缺失计量保留 null，不伪造 0。 */
export type FactCandidate = {
  compactionId: string;
  kind: 'compress';
  startSeq: number;
  endSeq: number;
  completedAt: number;
  recordedAt: number;
  grossTokens: number | null;
  summaryTokens: number | null;
  netTokens: number | null;
  meterVersion: number;
};

export type FoldInput = {
  records: readonly LogRecord[];
  open: readonly OpenCompaction[];
  coveredSeq: number;
  summarize: (checkpointText: string) => number;
};

export type FoldOutput = {
  facts: readonly FactCandidate[];
  open: readonly OpenCompaction[];
  coveredSeq: number;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function safeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function requireTime(value: unknown, label: string): number {
  if (!safeInt(value)) throw new PermanentLogError(`${label}: invalid event time`);
  return value;
}

function requireId(data: Record<string, unknown>, type: string): string {
  if (typeof data.compactionId !== 'string' || data.compactionId.length === 0) {
    throw new PermanentLogError(`${type}: missing compactionId`);
  }
  return data.compactionId;
}

function isPluginCompress(id: string): boolean {
  return classifyCompactionOrigin(id) === 'plugin' && classifyStrataKind(id) === 'compress';
}

/**
 * DSH stores these seqs in surface order, which is not numeric order: a
 * replacement can land a fresh high-seq summary node before older nodes.
 * They are an authoritative set of unique node identities, not an interval.
 */
function readShadowedSeqs(value: unknown, id: string): void {
  if (!Array.isArray(value) || value.length === 0) {
    throw new PermanentLogError(`${id}: missing shadowedSeqs`);
  }
  const seen = new Set<number>();
  for (const seq of value) {
    if (!safeInt(seq)) {
      throw new PermanentLogError(`${id}: shadowedSeqs must contain only non-negative safe integers`);
    }
    if (seen.has(seq)) {
      throw new PermanentLogError(`${id}: shadowedSeqs must not repeat a surface node`);
    }
    seen.add(seq);
  }
}

function readGross(value: unknown, id: string, present: boolean): number | null {
  if (!present || value === null) return null;
  if (!safeInt(value)) throw new PermanentLogError(`${id}: shadowedTokenCount must be a non-negative safe integer`);
  return value;
}

/** Extract the user-visible checkpoint body without inventing missing text. */
export function readCheckpointText(content: unknown, id: string): string | null {
  if (content === undefined || content === null) return null;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) throw new PermanentLogError(`${id}: checkpoint content is not blocks`);
  let text: string | null = null;
  for (const block of content) {
    if (isRecord(block) && block.type === 'text' && typeof block.text === 'string') {
      text = (text ?? '') + block.text;
    }
  }
  return text;
}

/**
 * 折叠一段从 `coveredSeq + 1` 起的完整日志。结构错误立即抛出，不返回部分进度。
 * 不相关事件只校验 seq，以允许宿主扩展与原生事务载荷变化。
 */
export function foldCompressionLog(input: FoldInput): FoldOutput {
  if (!Number.isSafeInteger(input.coveredSeq) || input.coveredSeq < -1) {
    throw new PermanentLogError('invalid coveredSeq');
  }
  let covered = input.coveredSeq;
  const open = new Map<string, OpenCompaction>();
  for (const item of input.open) open.set(item.compactionId, { ...item });
  const facts: FactCandidate[] = [];
  const completed = new Set<string>();

  for (const record of input.records) {
    if (!safeInt(record.seq) || record.seq !== covered + 1) {
      throw new PermanentLogError(`expected seq ${covered + 1}, received ${String(record.seq)}`);
    }
    const data = record.data;
    const compactionEvent = typeof record.type === 'string' && record.type.startsWith('compaction/');

    if (compactionEvent) {
      if (!isRecord(data)) throw new PermanentLogError(`${record.type}: missing data`);
      const id = requireId(data, record.type);
      if (record.type === 'compaction/start' && isPluginCompress(id)) {
        if (open.has(id) || completed.has(id)) throw new PermanentLogError(`${id}: duplicate start`);
        const startedAt = requireTime(record.time, id);
        open.set(id, {
          compactionId: id, kind: 'compress', phase: 'started', startSeq: record.seq,
          startedAt, grossTokens: null, summaryTokens: null, meterVersion: null, updatedAt: startedAt,
        });
      } else if (record.type === 'compaction/summary' && isPluginCompress(id)) {
        const attempt = open.get(id);
        if (attempt === undefined || attempt.phase !== 'started') {
          throw new PermanentLogError(`${id}: summary without matching started attempt`);
        }
        const at = requireTime(record.time, id);
        readShadowedSeqs(data.shadowedSeqs, id);
        const grossTokens = readGross(data.shadowedTokenCount, id, Object.prototype.hasOwnProperty.call(data, 'shadowedTokenCount'));
        open.set(id, {
          ...attempt, phase: 'summary', grossTokens, updatedAt: at,
        });
      } else if (record.type === 'compaction/end') {
        const failed = data.error !== undefined;
        if (failed) {
          open.delete(id);
        } else if (isPluginCompress(id)) {
          if (completed.has(id)) {
            // A repeated success closing an already recorded id is idempotent.
          } else {
            const attempt = open.get(id);
            if (attempt === undefined || attempt.phase !== 'checkpoint') {
              throw new PermanentLogError(`${id}: successful end before checkpoint`);
            }
            const completedAt = requireTime(record.time, id);
            facts.push({
              compactionId: id, kind: 'compress', startSeq: attempt.startSeq, endSeq: record.seq,
              completedAt, recordedAt: completedAt,
              grossTokens: attempt.grossTokens, summaryTokens: attempt.summaryTokens,
              netTokens: attempt.grossTokens === null || attempt.summaryTokens === null
                ? null : attempt.grossTokens - attempt.summaryTokens,
              meterVersion: METER_VERSION,
            });
            open.delete(id);
            completed.add(id);
          }
        }
      } else if (!['compaction/start', 'compaction/summary'].includes(record.type)) {
        throw new PermanentLogError(`${record.type}: unknown necessary compaction event`);
      }
    } else if (record.type === 'user/message' && isRecord(data) && isRecord(data.source)
      && data.source.kind === 'compact-checkpoint') {
      const id = data.source.compactionId;
      if (typeof id !== 'string' || id.length === 0) {
        throw new PermanentLogError('compact-checkpoint: missing compactionId');
      }
      if (isPluginCompress(id)) {
        const attempt = open.get(id);
        if (attempt === undefined || attempt.phase !== 'summary') {
          throw new PermanentLogError(`${id}: checkpoint without matching summary`);
        }
        const at = requireTime(record.time, id);
        const text = readCheckpointText(data.content, id);
        let summaryTokens: number | null = null;
        let meterVersion: number | null = null;
        if (text !== null) {
          summaryTokens = input.summarize(text);
          if (!safeInt(summaryTokens)) throw new PermanentLogError(`${id}: summary meter returned invalid tokens`);
          meterVersion = METER_VERSION;
        }
        open.set(id, {
          ...attempt, phase: 'checkpoint', summaryTokens, meterVersion, updatedAt: at,
        });
      }
    }
    covered = record.seq;
  }

  return { facts, open: [...open.values()], coveredSeq: covered };
}
