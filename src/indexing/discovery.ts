/**
 * 名单补查的纯辅助：把宿主快照收敛为来源身份与真实长度提示，并判定可逆的
 * 重新核对原因。本模块不打开日志、不访问数据库，也不把名单缺席当删除。
 */
import type { SessionLogSnapshot } from '../ports/session-log-source.js';
import { sessionLogIdentity } from '../ports/session-log-source.js';
import type { SourceRecord } from '../store/index-repository.js';
import { COMPRESSION_INDEXER_VERSION } from '../core/compression-log.js';

export type DiscoveredSession = {
  readonly sessionId: string;
  readonly logIdentity: string;
  readonly targetSeq: number | null;
};

/**
 * 只接受有非空 id、且 header 可规范化的快照。eventCount 缺失、非整数或负数
 * 表示“终点未知”，不能编造 0；eventCount=0 才是空日志，提示末尾为 -1。
 */
export function describeDiscoveredSession(snapshot: SessionLogSnapshot | null | undefined): DiscoveredSession | null {
  const header = snapshot?.header;
  if (!header || typeof header.id !== 'string' || header.id.length === 0) return null;
  let logIdentity: string;
  try {
    logIdentity = sessionLogIdentity(header);
  } catch {
    return null;
  }
  const count = snapshot?.eventCount;
  const targetSeq = typeof count === 'number' && Number.isSafeInteger(count) && count >= 0 ? count - 1 : null;
  return { sessionId: header.id, logIdentity, targetSeq };
}

export type DiscoveryRecheckReason = 'source-available' | 'indexer-upgraded';

/**
 * 一个来源出现在成功名单里之后，是否要在认领前重排为 pending：
 * - 之前直接确认的 source_unavailable 回来了：同身份续读、异身份由 registerSource 处理；
 * - 非索引进度上的整库索引版本落后：借 requestRecheck 排重建，活跃租约不抢占。
 * 同身份的 failed 不因周期补查自动重考。
 */
export function discoveryRecheckReason(row: SourceRecord): DiscoveryRecheckReason | null {
  if (row.status === 'source_unavailable') return 'source-available';
  if (row.status === 'indexing') return null;
  if (row.indexerVersion !== COMPRESSION_INDEXER_VERSION) return 'indexer-upgraded';
  return null;
}
