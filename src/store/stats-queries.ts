import type { StoreClient } from './store-client.js';
import type { StatsSort } from '../contract/stats-schema.js';

/**
 * Typed façade over the read Worker's statistics requests. SQL and snapshot
 * boundaries live in workers/stats-queries.mjs; no query runs on the writer.
 */

export type StatsSessionRecord = {
  sessionId: string;
  compressCount: number;
  computableCount: number;
  incompleteCount: number;
  grossSum: number | null;
  summarySum: number | null;
  netSum: number | null;
  lastCompletedAt: number | null;
  meterVersions: number[];
  /** Display snapshot captured at index time; null when never captured. */
  displayName: string | null;
  displayKind: 'session' | 'subagent' | null;
  displayParentSessionId: string | null;
};

export type StatsFactRecord = {
  sessionId: string;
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

export type StatsRollupRecord = {
  coveredCount: number;
  pendingCount: number;
  failedCount: number;
  unavailableCount: number;
  compressCount: number;
  computableCount: number;
  incompleteCount: number;
  grossSum: number | null;
  summarySum: number | null;
  netSum: number | null;
  lastCompletedAt: number | null;
  lastUpdated: number;
  readModelStale: boolean;
};

export type StatsSnapshotRecord = {
  revision: number;
  rollup: StatsRollupRecord;
  initialized: boolean;
  meterVersions: number[];
  sessions: StatsSessionRecord[];
  /** Page-only storage maintenance state; absent when the worker omitted it. */
  maintenance?: {
    dbBytes: number;
    freelistPages: number;
    pageCount: number;
    lastMaintenance: { at: number; freedBytes: number; durationMs: number } | null;
  };
};

export type StatsSessionCursorKey = { value: number | null; sessionId: string };
export type StatsFactCursorKey = { completedAt: number; sessionId: string; compactionId: string };

export type StatsSessionsInput = {
  sort: StatsSort;
  limit: number;
  sessionId?: string;
  after?: StatsSessionCursorKey;
};

export type StatsFactsInput = {
  from: number | null;
  to: number | null;
  sessionId: string | null;
  limit: number;
  after?: StatsFactCursorKey;
};

/** Implemented by StoreClient; kept narrow so read-service tests can inject failures. */
export type StatsReader = Pick<StoreClient, 'read'>;

export class StatsQueryRepository {
  readonly #reader: StatsReader;

  constructor(reader: StatsReader) {
    this.#reader = reader;
  }

  page(limit: number, options: { signal?: AbortSignal } = {}): Promise<StatsSnapshotRecord> {
    return this.#reader.read<StatsSnapshotRecord>({ op: 'statsPage', limit }, options);
  }

  sessions(input: StatsSessionsInput, options: { signal?: AbortSignal } = {}): Promise<{
    revision: number;
    initialized: boolean;
    readModelStale: boolean;
    sessions: StatsSessionRecord[];
  }> {
    return this.#reader.read({ op: 'statsSessions', ...input }, options);
  }

  facts(input: StatsFactsInput, options: { signal?: AbortSignal } = {}): Promise<{
    revision: number;
    initialized: boolean;
    readModelStale: boolean;
    facts: StatsFactRecord[];
  }> {
    return this.#reader.read({ op: 'statsFacts', ...input }, options);
  }
}
