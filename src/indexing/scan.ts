/**
 * 日志扫描的纯辅助：决定续读还是整会话重建、验证分页连续性，并把宿主事件
 * 映射为纯折叠输入。不读 I/O、不写数据库、不持有租约；调用方负责续租与提交。
 */
import {
  COMPRESSION_INDEXER_VERSION,
  foldCompressionLog,
  type FactCandidate,
  type LogRecord,
  type OpenCompaction,
} from '../core/compression-log.js';
import { meterSummaryTokens } from '../core/txbuilder.js';

/** 与 ClaimedLease.baseline 同形的最小子集。 */
export type ScanBaseline = {
  readonly logIdentity: string | null;
  readonly targetSeq: number | null;
  readonly coveredSeq: number;
  readonly readOffset: number;
  readonly indexerVersion: number;
};

export type ScanMode = 'append' | 'replace';

/** 只有已提交游标、索引版本与头身份都可证明连续时才允许追加；其他一律原子重建。 */
export function chooseScanMode(baseline: ScanBaseline, identity: string): ScanMode {
  const appendable = baseline.logIdentity === identity
    && baseline.indexerVersion === COMPRESSION_INDEXER_VERSION
    && baseline.coveredSeq === baseline.readOffset - 1
    && (baseline.targetSeq === null || baseline.targetSeq >= baseline.coveredSeq);
  return appendable ? 'append' : 'replace';
}

/** 一页事件必须从 expectedStart 起逐一连续，不能有重复、缺号或错序。 */
export function isContiguousPage(
  events: readonly { readonly seq: number }[],
  expectedStart: number,
): boolean {
  for (let i = 0; i < events.length; i++) {
    if (events[i]?.seq !== expectedStart + i) return false;
  }
  return true;
}

/**
 * 把宿主事件对象收窄为折叠器需要的字段（不把运行时附带属性写进事实），
 * 再用唯一的计量入口推进 open/covered 并产出新完成事实。
 */
export function foldLogPage(
  events: readonly unknown[],
  state: { readonly open: readonly OpenCompaction[]; readonly coveredSeq: number },
): { readonly facts: readonly FactCandidate[]; readonly open: readonly OpenCompaction[]; readonly coveredSeq: number } {
  return foldCompressionLog({
    records: events.map((event) => toLogRecord(event)),
    open: state.open,
    coveredSeq: state.coveredSeq,
    summarize: meterSummaryTokens,
  });
}

export function toLogRecord(event: unknown): LogRecord {
  const e = event as {
    seq: number;
    time: number;
    type: string;
    data?: unknown;
    sourceEventSeqs?: readonly number[];
    surfaceOp?: { op: 'replace'; startSeq: number; endSeq: number };
  };
  return {
    seq: e.seq,
    time: e.time,
    type: e.type,
    ...(Object.prototype.hasOwnProperty.call(e, 'data') ? { data: e.data } : {}),
    ...(e.sourceEventSeqs !== undefined ? { sourceEventSeqs: e.sourceEventSeqs } : {}),
    ...(e.surfaceOp !== undefined ? { surfaceOp: e.surfaceOp } : {}),
  };
}
