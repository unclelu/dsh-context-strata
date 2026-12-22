/**
 * 后台索引协调器：只做异步只读日志、纯折叠与有界批量提交。
 * 不写宿主日志、不在数据库事务中 await，也不依赖任何全局主节点。
 */
import { PermanentLogError, COMPRESSION_INDEXER_VERSION } from '../core/compression-log.js';
import type { FactCandidate, OpenCompaction } from '../core/compression-log.js';
import type { IndexRepository, ClaimedLease, SourceRecord, SourceOutcome, SourceStatus, TitleSnapshot } from '../store/index-repository.js';
import { isStoreFailure } from '../store/worker-protocol.js';
import type { SessionLogPersistence, SessionLogHandle, SessionLogSnapshot } from '../ports/session-log-source.js';
import { LogSourceError, classifySessionLogError, sessionLogIdentity } from '../ports/session-log-source.js';
import { describeDiscoveredSession, discoveryRecheckReason } from './discovery.js';
import { chooseScanMode, foldLogPage, isContiguousPage } from './scan.js';

export type IndexRepositoryPort = Pick<
  IndexRepository,
  'registerSource' | 'requestRecheck' | 'claim' | 'renewLease' | 'commitBatch' | 'settleWithoutBatch' | 'source'
> & Partial<Pick<IndexRepository, 'rollup' | 'repairReadModel'>>;

export type IndexCoordinatorOptions = {
  repository: IndexRepositoryPort;
  logSource: SessionLogPersistence;
  /** 随机标识；每个实例独立，不设全局主节点。 */
  owner?: string;
  now?: () => number;
  leaseMs?: number;
  /** 每批最多读取的事件数。 */
  batchSize?: number;
  /** 周期性名单补查间隔。 */
  discoveryIntervalMs?: number;
  idlePollMs?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  /** 已注册来源持续确认缺失多少次后标为 source_unavailable。 */
  missingConfirmations?: number;
  /** 失效提示回调；只表示读模型 revision 可能变化，不携带事实。 */
  onInvalidated?: () => void;
  /**
   * Optional display-identity resolver. When a committed batch carries at
   * least one new fact, the resolved identity is snapshotted into the same
   * store transaction so deleting the session log later cannot blank the
   * statistics titles. Resolution failure never blocks indexing.
   */
  resolveSessionIdentity?: SessionIdentityResolver;
};

export type SessionIdentityResolver = (sessionId: string) => Promise<{
  sessionKind: 'session' | 'subagent';
  name: string;
  parentSessionId: string | null;
} | null>;

type CandidateResult = {
  abandoned?: boolean;
  status?: SourceStatus;
  nextAttemptAt?: number | null;
  retryAt?: number;
};

class LeaseAbandonedError extends Error {
  constructor() {
    super('index lease was lost or its baseline changed');
    this.name = 'LeaseAbandonedError';
  }
}

function isLeaseAbandon(error: unknown): boolean {
  return error instanceof LeaseAbandonedError
    || isStoreFailure(error, 'lease-lost')
    || isStoreFailure(error, 'base-changed');
}

function isAbort(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const name = 'name' in error ? error.name : '';
  const code = 'code' in error ? error.code : '';
  return name === 'AbortError' || code === 'ABORT_ERR';
}

/**
 * A failed reconciliation rolls the batch back and seals the store as stale.
 * When the repository exposes reconciliation, rebuild derived rows once and
 * retry the same write; a second failure is left to the normal retry loop.
 */
function recoverReadModelWrites(
  repository: IndexRepositoryPort,
  now: () => number,
  onInvalidated: (() => void) | undefined,
): IndexRepositoryPort {
  const repair = repository.repairReadModel;
  if (typeof repair !== 'function') return repository;
  const retryAfterRepair = <Input, Output>(write: (input: Input) => Promise<Output>) =>
    async (input: Input): Promise<Output> => {
      try {
        return await write(input);
      } catch (error) {
        if (!isStoreFailure(error, 'stale-read-model')) throw error;
        await repair.call(repository, { now: now() });
        onInvalidated?.();
        return write(input);
      }
    };
  return {
    source: repository.source.bind(repository),
    registerSource: retryAfterRepair(repository.registerSource.bind(repository)),
    requestRecheck: retryAfterRepair(repository.requestRecheck.bind(repository)),
    claim: retryAfterRepair(repository.claim.bind(repository)),
    renewLease: retryAfterRepair(repository.renewLease.bind(repository)),
    commitBatch: retryAfterRepair(repository.commitBatch.bind(repository)),
    settleWithoutBatch: retryAfterRepair(repository.settleWithoutBatch.bind(repository)),
    repairReadModel: repair.bind(repository),
    ...(repository.rollup ? { rollup: repository.rollup.bind(repository) } : {}),
  };
}

/**
 * 单实例协调器。`start()` 启动发现与索引循环；`stop()` 先停发现与定时器，
 * 再中止读取并等待在途批次结算。`notifyPersisted` 只排队优先核对，不写事实。
 */
export class IndexCoordinator {
  readonly #repository: IndexRepositoryPort;
  readonly #logSource: SessionLogPersistence;
  readonly #owner: string;
  readonly #now: () => number;
  readonly #leaseMs: number;
  readonly #batchSize: number;
  readonly #discoveryIntervalMs: number;
  readonly #idlePollMs: number;
  readonly #baseBackoffMs: number;
  readonly #maxBackoffMs: number;
  readonly #missingConfirmations: number;
  readonly #onInvalidated: (() => void) | undefined;
  readonly #resolveSessionIdentity: SessionIdentityResolver | undefined;

  readonly #abort = new AbortController();
  readonly #due = new Set<string>();
  readonly #priority = new Set<string>();
  readonly #scheduled = new Map<string, number>();
  readonly #hintGeneration = new Map<string, number>();
  readonly #missingStreak = new Map<string, number>();
  readonly #known = new Set<string>();
  #generation = 0;
  #loop: Promise<void> | undefined;
  #running = false;
  #wakeResolve: (() => void) | undefined;
  #wakeTimer: ReturnType<typeof setTimeout> | undefined;
  #nextDiscoveryAt = 0;
  #discoveryBackoffMs = 0;
  #lastError: string | undefined;
  #readModelChecked = false;

  constructor(options: IndexCoordinatorOptions) {
    this.#logSource = options.logSource;
    this.#owner = options.owner ?? `indexer-${process.pid}-${Math.random().toString(36).slice(2)}`;
    this.#now = options.now ?? (() => Date.now());
    this.#leaseMs = options.leaseMs ?? 10_000;
    this.#batchSize = Math.max(1, options.batchSize ?? 128);
    this.#discoveryIntervalMs = Math.max(10, options.discoveryIntervalMs ?? 30_000);
    this.#idlePollMs = Math.max(10, options.idlePollMs ?? 500);
    this.#baseBackoffMs = Math.max(1, options.baseBackoffMs ?? 250);
    this.#maxBackoffMs = Math.max(this.#baseBackoffMs, options.maxBackoffMs ?? 30_000);
    this.#missingConfirmations = Math.max(1, options.missingConfirmations ?? 3);
    this.#onInvalidated = options.onInvalidated;
    this.#resolveSessionIdentity = options.resolveSessionIdentity;
    this.#repository = recoverReadModelWrites(options.repository, this.#now, this.#onInvalidated);
  }

  get running(): boolean {
    return this.#running;
  }

  get lastError(): string | undefined {
    return this.#lastError;
  }

  /** 启动异步循环；重复调用无副作用。 */
  start(): void {
    if (this.#running) return;
    this.#running = true;
    this.#nextDiscoveryAt = 0;
    this.#loop = this.#run();
  }

  /** 停止发现、定时器与读取，并等待在途批次结束。可重复调用。 */
  async stop(): Promise<void> {
    this.#running = false;
    this.#abort.abort();
    this.#wake();
    const loop = this.#loop;
    if (loop) await loop;
  }

  /** 会话已落盘提示：立即排队核对，不直接写事实。 */
  notifyPersisted(sessionId: string, options: { priority?: boolean } = {}): void {
    const id = String(sessionId);
    if (!id || this.#abort.signal.aborted) return;
    const generation = ++this.#generation;
    this.#hintGeneration.set(id, generation);
    this.#known.add(id);
    if (options.priority === true) this.#priority.add(id);
    this.#updateCandidate(id, this.#now());
    this.#wake();
  }

  /** 显式重试一个失败或不可用会话；正常失败路径不会调用这里。 */
  async retry(sessionId: string): Promise<void> {
    const row = await this.#repository.source(sessionId);
    if (!row) return;
    if (row.status !== 'indexing' || row.leaseUntil === null || row.leaseUntil <= this.#now()) {
      const updated = await this.#repository.requestRecheck({ sessionId, now: this.#now(), reason: 'explicit-retry' });
      if (updated.status === 'pending') this.#updateCandidate(sessionId, this.#now());
    }
    this.#wake();
  }

  /** 请求尽快补查名单；只标待核对，不删除历史。 */
  requestDiscovery(): void {
    this.#nextDiscoveryAt = this.#now();
    this.#wake();
  }

  /**
   * 执行一次补查并处理至多一个可认领会话；供确定性测试和周期性维护使用。
   * 返回是否实际认领并处理了一个来源。
   */
  async runOnce(options: { discover?: boolean } = {}): Promise<boolean> {
    if (options.discover === true) await this.#discover();
    const next = this.#pickDue();
    if (!next) return false;
    return this.#processCandidate(next.id, next.fromPriority);
  }

  #wake(): void {
    if (this.#wakeResolve) {
      this.#wakeResolve();
      this.#wakeResolve = undefined;
    }
    if (this.#wakeTimer !== undefined) {
      clearTimeout(this.#wakeTimer);
      this.#wakeTimer = undefined;
    }
  }

  #wait(ms: number): Promise<void> {
    if (this.#abort.signal.aborted) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.#wakeResolve = resolve;
      if (Number.isFinite(ms)) {
        this.#wakeTimer = setTimeout(() => {
          this.#wakeTimer = undefined;
          this.#wakeResolve = undefined;
          resolve();
        }, Math.max(0, ms));
      }
    });
  }

  async #yield(): Promise<void> {
    if (this.#abort.signal.aborted) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.#wakeResolve = undefined;
        resolve();
      }, 0);
      this.#wakeTimer = timer;
      this.#wakeResolve = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }

  async #run(): Promise<void> {
    try {
      while (!this.#abort.signal.aborted) {
        let worked = false;
        try {
          if (!this.#readModelChecked) {
            await this.#repairStaleReadModel();
            this.#readModelChecked = true;
          }
          const now = this.#now();
          if (now >= this.#nextDiscoveryAt) await this.#discover();
          const next = this.#pickDue();
          if (next) worked = await this.#processCandidate(next.id, next.fromPriority);
          this.#lastError = undefined;
        } catch (error) {
          this.#lastError = error instanceof Error ? `${error.name}: ${error.message}`.slice(0, 300) : String(error).slice(0, 300);
          await this.#wait(this.#idlePollMs);
          continue;
        }
        if (this.#abort.signal.aborted) break;
        if (worked) {
          await this.#yield();
          continue;
        }
        await this.#wait(this.#nextWaitMs());
      }
    } finally {
      this.#running = false;
      if (this.#wakeTimer !== undefined) {
        clearTimeout(this.#wakeTimer);
        this.#wakeTimer = undefined;
      }
    }
  }

  async #repairStaleReadModel(): Promise<void> {
    const { rollup, repairReadModel } = this.#repository;
    if (typeof rollup !== 'function' || typeof repairReadModel !== 'function') return;
    const state = await rollup();
    if (!state.readModelStale) return;
    await repairReadModel({ now: this.#now() });
    this.#onInvalidated?.();
  }

  #nextWaitMs(): number {
    const now = this.#now();
    let wait = Math.max(0, this.#nextDiscoveryAt - now);
    if (wait === 0) wait = this.#discoveryIntervalMs;
    for (const dueAt of this.#scheduled.values()) {
      wait = Math.min(wait, Math.max(0, dueAt - now));
    }
    return Math.min(wait, this.#idlePollMs > 0 ? Math.max(this.#idlePollMs, 1) : wait);
  }

  #updateCandidate(sessionId: string, dueAt: number): void {
    const now = this.#now();
    if (dueAt <= now) {
      this.#scheduled.delete(sessionId);
      this.#due.add(sessionId);
    } else {
      this.#due.delete(sessionId);
      this.#scheduled.set(sessionId, dueAt);
    }
  }

  #removeCandidate(sessionId: string): void {
    this.#due.delete(sessionId);
    this.#scheduled.delete(sessionId);
    this.#priority.delete(sessionId);
  }

  #pickDue(): { id: string; fromPriority: boolean } | undefined {
    const now = this.#now();
    for (const id of [...this.#priority]) {
      if (!this.#due.has(id) && !(this.#scheduled.has(id) && (this.#scheduled.get(id) ?? Infinity) <= now)) continue;
      this.#priority.delete(id);
      this.#due.delete(id);
      this.#scheduled.delete(id);
      return { id, fromPriority: true };
    }
    for (const id of [...this.#scheduled]) {
      if ((id[1] ?? Infinity) <= now) {
        this.#scheduled.delete(id[0]);
        return { id: id[0], fromPriority: false };
      }
    }
    const first = this.#due.values().next();
    if (first.done === true) return undefined;
    this.#due.delete(first.value);
    return { id: first.value, fromPriority: false };
  }

  #scheduleRecord(row: SourceRecord): void {
    const now = this.#now();
    if (row.status === 'pending') this.#updateCandidate(row.sessionId, now);
    else if (row.status === 'retry_wait') this.#updateCandidate(row.sessionId, row.nextAttemptAt ?? now);
    else if (row.status === 'indexing' && row.leaseUntil !== null) {
      // 到租约到期时再尝试接管；若持有者已提交，认领失败后会重新读取实际状态。
      this.#updateCandidate(row.sessionId, Math.max(now, row.leaseUntil));
    } else this.#removeCandidate(row.sessionId);
  }

  #scheduleResult(sessionId: string, result: CandidateResult): void {
    if (result.abandoned) {
      if (result.retryAt !== undefined) this.#updateCandidate(sessionId, result.retryAt);
      return;
    }
    if (result.status === 'pending') {
      this.#updateCandidate(sessionId, this.#now());
    } else if (result.status === 'retry_wait') {
      this.#updateCandidate(sessionId, result.nextAttemptAt ?? this.#now() + this.#idlePollMs);
    } else {
      this.#removeCandidate(sessionId);
    }
  }

  async #discover(): Promise<void> {
    const now = this.#now();
    let snapshots: readonly SessionLogSnapshot[];
    try {
      snapshots = await this.#logSource.list({ signal: this.#abort.signal });
      this.#discoveryBackoffMs = 0;
    } catch (error) {
      // 名单不可得不是“会话都删了”：不删库、不把已知来源标缺失。
      this.#discoveryBackoffMs = this.#discoveryBackoffMs === 0
        ? 1000
        : Math.min(this.#discoveryBackoffMs * 2, 60_000);
      this.#nextDiscoveryAt = now + this.#discoveryBackoffMs;
      void error;
      return;
    }
    this.#nextDiscoveryAt = now + this.#discoveryIntervalMs;
    const seen = new Set<string>();
    for (const snapshot of snapshots) {
      if (this.#abort.signal.aborted) break;
      const discovered = describeDiscoveredSession(snapshot);
      if (!discovered || seen.has(discovered.sessionId)) continue;
      const { sessionId, logIdentity, targetSeq } = discovered;
      seen.add(sessionId);
      try {
        let row = await this.#repository.registerSource({ sessionId, logIdentity, targetSeq, now: this.#now() });
        // 源日志重新可见、或整体索引版本升级时，旧的失败/不可用/已核对状态需重新核对。
        const reason = discoveryRecheckReason(row);
        if (reason !== null) {
          row = await this.#repository.requestRecheck({ sessionId, now: this.#now(), reason });
        }
        this.#known.add(sessionId);
        this.#scheduleRecord(row);
      } catch (error) {
        if (isAbort(error) || this.#abort.signal.aborted) break;
        // 单条坏元数据不阻断其余来源发现，也不能据此删除历史。
        continue;
      }
    }
  }

  async #prepareHint(sessionId: string): Promise<boolean> {
    let snapshot: SessionLogSnapshot | undefined;
    try {
      snapshot = await this.#logSource.stat(sessionId, { signal: this.#abort.signal });
    } catch (error) {
      if (isAbort(error) || this.#abort.signal.aborted) return false;
      // 提示不是缺失证据；让常规核对/重试确认。
      return false;
    }
    if (!snapshot || snapshot.header.id !== sessionId) return false;
    try {
      const discovered = describeDiscoveredSession(snapshot);
      if (!discovered || discovered.sessionId !== sessionId) return false;
      const { logIdentity: identity, targetSeq } = discovered;
      let row = await this.#repository.source(sessionId);
      if (!row) {
        row = await this.#repository.registerSource({ sessionId, logIdentity: identity, targetSeq, now: this.#now() });
        this.#scheduleRecord(row);
        return true;
      }
      if (row.logIdentity !== identity) {
        row = await this.#repository.registerSource({ sessionId, logIdentity: identity, targetSeq, now: this.#now() });
        this.#scheduleRecord(row);
        return true;
      }
      if (row.status === 'indexing' && row.leaseUntil !== null && row.leaseUntil > this.#now()) {
        this.#scheduleRecord(row);
        return false;
      }
      if (targetSeq !== null && targetSeq !== row.targetSeq) {
        row = await this.#repository.registerSource({ sessionId, logIdentity: identity, targetSeq, now: this.#now() });
      }
      // 落盘提示可能对应暂无 eventCount 的后端；已 ready 的旧结果先标待核对。
      if (row.status === 'ready' || row.status === 'retry_wait' || row.status === 'source_unavailable') {
        row = await this.#repository.requestRecheck({ sessionId, now: this.#now(), reason: 'session-persisted' });
      }
      // 同身份 failed 只等显式重试、身份变化或整体版本升级，不在提示热循环重考。
      this.#scheduleRecord(row);
      return row.status !== 'failed';
    } catch (error) {
      if (isAbort(error) || this.#abort.signal.aborted) return false;
      this.#updateCandidate(sessionId, this.#now() + this.#idlePollMs);
      return false;
    }
  }

  async #processCandidate(sessionId: string, fromPriority: boolean): Promise<boolean> {
    const hintGeneration = this.#hintGeneration.get(sessionId);
    if (fromPriority) {
      const ready = await this.#prepareHint(sessionId);
      if (!ready) return false;
    }
    if (this.#abort.signal.aborted) return false;
    const lease = await this.#repository.claim({
      sessionId,
      owner: this.#owner,
      now: this.#now(),
      leaseMs: this.#leaseMs,
    });
    if (!lease) {
      // 可能别的实例正在索引、尚未到期，或来源不在可认领状态；以后端实际状态为准。
      try {
        const row = await this.#repository.source(sessionId);
        if (row) this.#scheduleRecord(row);
        else this.#removeCandidate(sessionId);
      } catch {
        this.#updateCandidate(sessionId, this.#now() + this.#idlePollMs);
      }
      return false;
    }
    const result = await this.#indexLease(lease);
    if (this.#hintGeneration.get(sessionId) !== hintGeneration) {
      // 处理期间又收到新提示，保留该提示使其立即再核对。
      this.#updateCandidate(sessionId, this.#now());
      this.#priority.add(sessionId);
    } else {
      this.#scheduleResult(sessionId, result);
    }
    if (result.status !== undefined) this.#onInvalidated?.();
    return true;
  }

  async #indexLease(lease: ClaimedLease): Promise<CandidateResult> {
    let handle: SessionLogHandle;
    try {
      handle = await this.#logSource.open(lease.sessionId, 'read', { signal: this.#abort.signal });
    } catch (error) {
      return this.#handleIndexError(lease, error);
    }
    try {
      if (handle.header.id !== lease.sessionId) {
        throw new LogSourceError('unintelligible', 'session-id-mismatch', 'opened log header id differs from requested source');
      }
      const identity = sessionLogIdentity(handle.header);
      this.#missingStreak.delete(lease.sessionId);
      const baseline = lease.baseline;
      if (chooseScanMode(baseline, identity) === 'append') {
        const appended = await this.#runAppend(lease, handle, identity);
        if (appended !== 'restart-replace') return appended;
      }
      return await this.#runReplace(lease, handle, identity);
    } catch (error) {
      return this.#handleIndexError(lease, error);
    } finally {
      try { await handle.close(); } catch { /* 关闭失败不覆盖已确定的结果 */ }
    }
  }

  async #renewIfNeeded(lease: ClaimedLease): Promise<void> {
    const now = this.#now();
    if (now + Math.floor(this.#leaseMs / 2) < lease.leaseUntil) return;
    const until = Math.max(now + this.#leaseMs, lease.leaseUntil + 1);
    const renewed = await this.#repository.renewLease({
      sessionId: lease.sessionId, owner: lease.owner, epoch: lease.epoch, now, until,
    });
    if (!renewed) throw new LeaseAbandonedError();
    lease.leaseUntil = until;
  }

  #checkAbort(): void {
    if (this.#abort.signal.aborted) {
      const error = new Error('indexer stopped');
      error.name = 'AbortError';
      throw error;
    }
  }

  async #runAppend(
    lease: ClaimedLease, handle: SessionLogHandle, identity: string,
  ): Promise<CandidateResult | 'restart-replace'> {
    const baseline = lease.baseline;
    let coveredSeq = baseline.coveredSeq;
    let open: readonly OpenCompaction[] = lease.open;
    const offset = baseline.readOffset;
    this.#checkAbort();
    await this.#renewIfNeeded(lease);
    this.#checkAbort();
    const result = await handle.read(offset, this.#batchSize, { signal: this.#abort.signal });
    const events = result.events.length > this.#batchSize ? result.events.slice(0, this.#batchSize) : result.events;
    this.#checkAbort();
    if (events.length === 0) {
      // 提示的末尾超过了实际可读日志：不能把旧进度当作已覆盖，整会话重建。
      if (baseline.targetSeq !== null && (baseline.targetSeq > coveredSeq || baseline.targetSeq < coveredSeq)) {
        return 'restart-replace';
      }
      await this.#commitAppend(lease, identity, baseline, [], open, coveredSeq, coveredSeq, offset, 'ready');
      return { status: 'ready' };
    }
    const expected = coveredSeq + 1;
    if (!isContiguousPage(events, expected)) return 'restart-replace';
    const folded = foldLogPage(events, { open, coveredSeq });
    coveredSeq = folded.coveredSeq;
    open = folded.open;
    const eof = events.length < this.#batchSize;
    if (eof && baseline.targetSeq !== null && coveredSeq < baseline.targetSeq) return 'restart-replace';
    const nextOffset = offset + events.length;
    const targetSeq = Math.max(coveredSeq, baseline.targetSeq ?? coveredSeq);
    const status: 'ready' | 'pending' = eof ? 'ready' : 'pending';
    await this.#commitAppend(lease, identity, baseline, folded.facts, open, coveredSeq, targetSeq, nextOffset, status);
    return { status };
  }

  /** Best-effort display snapshot; any resolver trouble simply skips it. */
  async #captureTitleSnapshot(sessionId: string): Promise<TitleSnapshot | undefined> {
    if (!this.#resolveSessionIdentity) return undefined;
    let identity: Awaited<ReturnType<SessionIdentityResolver>>;
    try {
      identity = await this.#resolveSessionIdentity(sessionId);
    } catch {
      return undefined;
    }
    if (!identity || typeof identity.name !== 'string' || identity.name.length === 0) return undefined;
    if (identity.sessionKind === 'session') {
      return identity.parentSessionId === null
        ? { name: identity.name, sessionKind: 'session', parentSessionId: null }
        : undefined;
    }
    if (identity.sessionKind === 'subagent' && typeof identity.parentSessionId === 'string' && identity.parentSessionId.length > 0) {
      return { name: identity.name, sessionKind: 'subagent', parentSessionId: identity.parentSessionId };
    }
    return undefined;
  }

  async #commitAppend(
    lease: ClaimedLease,
    identity: string,
    baseline: ClaimedLease['baseline'],
    facts: readonly FactCandidate[],
    open: readonly OpenCompaction[],
    coveredSeq: number,
    targetSeq: number,
    readOffset: number,
    status: 'ready' | 'pending',
  ): Promise<void> {
    this.#checkAbort();
    await this.#renewIfNeeded(lease);
    this.#checkAbort();
    const titleSnapshot = facts.length > 0 ? await this.#captureTitleSnapshot(lease.sessionId) : undefined;
    await this.#repository.commitBatch({
      lease: { sessionId: lease.sessionId, owner: lease.owner, epoch: lease.epoch },
      now: this.#now(),
      baseline,
      mode: 'append',
      logIdentity: identity,
      targetSeq,
      coveredSeq,
      readOffset,
      indexerVersion: COMPRESSION_INDEXER_VERSION,
      facts: [...facts],
      open: [...open],
      outcome: { status },
      ...(titleSnapshot ? { titleSnapshot } : {}),
    });
  }

  async #runReplace(
    lease: ClaimedLease, handle: SessionLogHandle, identity: string,
  ): Promise<CandidateResult> {
    const facts: FactCandidate[] = [];
    let open: readonly OpenCompaction[] = [];
    let coveredSeq = -1;
    let offset = 0;
    for (;;) {
      this.#checkAbort();
      await this.#renewIfNeeded(lease);
      this.#checkAbort();
      const result = await handle.read(offset, this.#batchSize, { signal: this.#abort.signal });
      const events = result.events.length > this.#batchSize ? result.events.slice(0, this.#batchSize) : result.events;
      this.#checkAbort();
      if (events.length === 0) break;
      if (!isContiguousPage(events, offset)) {
        const firstBad = events.find((event, index) => event.seq !== offset + index);
        throw new PermanentLogError(`expected seq ${offset + events.indexOf(firstBad!)}, received ${String(firstBad?.seq)}`);
      }
      const folded = foldLogPage(events, { open, coveredSeq });
      facts.push(...folded.facts);
      open = folded.open;
      coveredSeq = folded.coveredSeq;
      offset += events.length;
      if (events.length < this.#batchSize) break;
    }
    this.#checkAbort();
    await this.#renewIfNeeded(lease);
    this.#checkAbort();
    const titleSnapshot = facts.length > 0 ? await this.#captureTitleSnapshot(lease.sessionId) : undefined;
    await this.#repository.commitBatch({
      lease: { sessionId: lease.sessionId, owner: lease.owner, epoch: lease.epoch },
      now: this.#now(),
      baseline: lease.baseline,
      mode: 'replace',
      logIdentity: identity,
      targetSeq: coveredSeq,
      coveredSeq,
      readOffset: offset,
      indexerVersion: COMPRESSION_INDEXER_VERSION,
      facts,
      open: [...open],
      outcome: { status: 'ready' },
      ...(titleSnapshot ? { titleSnapshot } : {}),
    });
    return { status: 'ready' };
  }

  #backoff(attempt: number): number {
    const exponent = Math.max(0, Math.min(20, attempt - 1));
    return Math.min(this.#maxBackoffMs, this.#baseBackoffMs * 2 ** exponent);
  }

  async #handleIndexError(lease: ClaimedLease, error: unknown): Promise<CandidateResult> {
    if (this.#abort.signal.aborted || isAbort(error)) return { abandoned: true };
    if (isLeaseAbandon(error)) return { abandoned: true, retryAt: this.#now() + this.#idlePollMs };
    // 存储本身出错时无法可靠结算；让租约到期后重试，不在主线程忙等。
    if (isStoreFailure(error)) return { abandoned: true, retryAt: lease.leaseUntil };
    const now = this.#now();
    const classified = classifySessionLogError(error);
    let attempt = 1;
    try {
      const row = await this.#repository.source(lease.sessionId);
      if (row) {
        if (row.status !== 'indexing' || row.leaseEpoch !== lease.epoch || row.leaseOwner !== lease.owner) {
          return { abandoned: true };
        }
        attempt = Math.max(1, Math.min(row.attemptCount + 1, 31));
      }
    } catch {
      return { abandoned: true, retryAt: lease.leaseUntil };
    }
    let outcome: SourceOutcome;
    if (classified.kind === 'missing') {
      const streak = (this.#missingStreak.get(lease.sessionId) ?? 0) + 1;
      this.#missingStreak.set(lease.sessionId, streak);
      if (streak >= this.#missingConfirmations) {
        outcome = { status: 'source_unavailable', errorCode: classified.code, errorText: classified.code };
        this.#missingStreak.delete(lease.sessionId);
      } else {
        const nextAttemptAt = now + this.#backoff(streak);
        outcome = { status: 'retry_wait', nextAttemptAt, errorCode: classified.code, errorText: classified.code };
      }
    } else {
      this.#missingStreak.delete(lease.sessionId);
      if (classified.kind === 'unintelligible') {
        outcome = { status: 'failed', errorCode: classified.code.slice(0, 80), errorText: classified.code.slice(0, 80) };
      } else {
        const nextAttemptAt = now + this.#backoff(attempt);
        outcome = { status: 'retry_wait', nextAttemptAt, errorCode: classified.code.slice(0, 80), errorText: classified.code.slice(0, 80) };
      }
    }
    try {
      await this.#repository.settleWithoutBatch({
        lease: { sessionId: lease.sessionId, owner: lease.owner, epoch: lease.epoch },
        now,
        outcome,
      });
    } catch (settleError) {
      if (isLeaseAbandon(settleError) || isStoreFailure(settleError)) return { abandoned: true, retryAt: lease.leaseUntil };
      return { abandoned: true, retryAt: lease.leaseUntil };
    }
    return { status: outcome.status, nextAttemptAt: outcome.nextAttemptAt ?? null };
  }
}

export { COMPRESSION_INDEXER_VERSION };
