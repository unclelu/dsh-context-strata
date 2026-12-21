import type { StoreClient } from './store-client.js';
import type { OpenCompaction, FactCandidate } from '../core/compression-log.js';
import type { StatsContribution } from '../core/stats-model.js';
export type { OpenCompaction, FactCandidate } from '../core/compression-log.js';

/** Durable write-side index API. All mutations execute in the writer Worker. */

export type SourceStatus = 'pending' | 'indexing' | 'ready' | 'failed' | 'retry_wait' | 'source_unavailable';
export type IndexLease = { sessionId: string; owner: string; epoch: number };
export type IndexBaseline = {
  logIdentity: string | null;
  targetSeq: number | null;
  coveredSeq: number;
  readOffset: number;
  indexerVersion: number;
};
export type ClaimedLease = {
  sessionId: string;
  owner: string;
  epoch: number;
  claimedAt: number;
  leaseUntil: number;
  baseline: IndexBaseline;
  open: OpenCompaction[];
};
export type SourceRecord = {
  sessionId: string;
  logIdentity: string | null;
  targetSeq: number | null;
  coveredSeq: number;
  readOffset: number;
  indexerVersion: number;
  lastIndexedAt: number | null;
  status: SourceStatus;
  attemptCount: number;
  nextAttemptAt: number | null;
  lastErrorCode: string | null;
  lastErrorText: string | null;
  leaseOwner: string | null;
  leaseEpoch: number;
  leaseUntil: number | null;
  updatedAt: number;
};
export type SourceOutcome = {
  status: 'ready' | 'pending' | 'retry_wait' | 'failed' | 'source_unavailable';
  nextAttemptAt?: number | null;
  errorCode?: string | null;
  errorText?: string | null;
};
/**
 * Display identity captured into the store at index time. Display-only:
 * never a source of facts, and a missing snapshot never erases a stored one.
 */
export type TitleSnapshot = {
  name: string;
  sessionKind: 'session' | 'subagent';
  parentSessionId: string | null;
};
export type RecordTitleSnapshotInput = { sessionId: string } & TitleSnapshot;
export type RecordTitleSnapshotResult = { applied: boolean; sessionId: string };

export type CommitBatch = {
  lease: IndexLease;
  now: number;
  baseline: IndexBaseline;
  mode: 'append' | 'replace';
  logIdentity: string;
  targetSeq: number | null;
  coveredSeq: number;
  readOffset: number;
  indexerVersion: number;
  facts: FactCandidate[];
  open: OpenCompaction[];
  outcome: SourceOutcome;
  titleSnapshot?: TitleSnapshot | null;
};
export type CommitResult = {
  applied: true;
  sessionId: string;
  mode: 'append' | 'replace';
  factsInserted: number;
  factsTotal: number;
  epoch: number;
  status: SourceStatus;
};
export type SessionStats = StatsContribution;
export type IndexRollup = {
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
  initialized: boolean;
  readModelStale: boolean;
  lastUpdated: number;
};
export type RepairResult = { repaired: true; sessions: number; facts: number };
export type RegisterSourceInput = { sessionId: string; logIdentity: string; targetSeq: number | null; now: number };
export type ClaimInput = { sessionId: string; owner: string; now: number; leaseMs: number };
export type RequestRecheckInput = {
  sessionId: string;
  now: number;
  reason: string;
  targetSeq?: number | null;
  logIdentity?: string;
};

export class IndexRepository {
  readonly #store: StoreClient;

  constructor(store: StoreClient) {
    this.#store = store;
  }

  registerSource(input: RegisterSourceInput): Promise<SourceRecord> {
    return this.#store.write<SourceRecord>({ op: 'registerSource', ...input });
  }

  requestRecheck(input: RequestRecheckInput): Promise<SourceRecord> {
    return this.#store.write<SourceRecord>({ op: 'requestRecheck', ...input });
  }

  claim(input: ClaimInput): Promise<ClaimedLease | null> {
    return this.#store.write<ClaimedLease | null>({ op: 'claim', ...input });
  }

  renewLease(input: IndexLease & { now: number; until: number }): Promise<boolean> {
    return this.#store.write<boolean>({ op: 'renewLease', ...input });
  }

  commitBatch(input: CommitBatch): Promise<CommitResult> {
    return this.#store.write<CommitResult>({ op: 'commitBatch', ...input });
  }

  settleWithoutBatch(input: { lease: IndexLease; now: number; outcome: SourceOutcome }): Promise<{ applied: true; sessionId: string; status: SourceStatus }> {
    return this.#store.write<{ applied: true; sessionId: string; status: SourceStatus }>({ op: 'settleWithoutBatch', ...input });
  }

  repairReadModel(input: { now: number }): Promise<RepairResult> {
    return this.#store.write<RepairResult>({ op: 'repairReadModel', ...input });
  }

  /** Updates the display snapshot of an existing session row; unknown sessions are ignored. */
  recordTitleSnapshot(input: RecordTitleSnapshotInput): Promise<RecordTitleSnapshotResult> {
    return this.#store.write<RecordTitleSnapshotResult>({ op: 'recordTitleSnapshot', ...input });
  }

  /** Reads go through a read-only Worker, never through the writer connection. */
  source(sessionId: string): Promise<SourceRecord | null> {
    return this.#store.read<SourceRecord | null>({ op: 'source', sessionId });
  }

  facts(sessionId: string): Promise<FactCandidate[]> {
    return this.#store.read<FactCandidate[]>({ op: 'facts', sessionId });
  }

  sessionStats(sessionId: string): Promise<SessionStats | null> {
    return this.#store.read<SessionStats | null>({ op: 'sessionStats', sessionId });
  }

  rollup(): Promise<IndexRollup> {
    return this.#store.read<IndexRollup>({ op: 'rollup' });
  }
}
