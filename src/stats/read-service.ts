import {
  statsRequestSchema,
  statsResponseSchema,
  type StatsErrorCode,
  type StatsErrorResponse,
  type StatsFactWire,
  type StatsFactsResponse,
  type StatsPageResponse,
  type StatsSessionsResponse,
  type StatsSort,
  type StatsWireResponse,
} from '../contract/stats-schema.js';
import {
  StatsQueryRepository,
  type StatsFactRecord,
  type StatsReader,
  type StatsRollupRecord,
  type StatsSessionRecord,
} from '../store/stats-queries.js';
import { StoreFailureError } from '../store/worker-protocol.js';
import {
  decodeStatsCursor,
  encodeStatsCursor,
  type FactsCursorPayload,
  type SessionsCursorPayload,
  type StatsCursorPayload,
} from './cursor.js';
import type { SummaryReadResult, SummaryResolver } from './summary-resolver.js';
import type { SessionIdentityResolver } from './session-title-resolver.js';

export type SessionName = string | null | undefined;
export type SessionNameResolver = (sessionId: string) => SessionName | Promise<SessionName>;

type ResolvedIdentity = {
  readonly sessionKind: 'session' | 'subagent';
  readonly name: string | null;
  readonly parentSessionId: string | null;
};

export type TitleSnapshotRecorder = (
  sessionId: string,
  identity: { sessionKind: 'session' | 'subagent'; name: string; parentSessionId: string | null },
) => void | Promise<void>;

export type StatsReadServiceOptions = {
  /** Wall clock used only for observedAt; stored timestamps are untouched. */
  now?: () => number;
  /** Optional bounded directory lookup. Live results backfill missing snapshots. */
  resolveSessionName?: SessionNameResolver;
  /**
   * Optional bounded display-identity lookup (title or subagent label plus
   * the direct parent). When present it takes precedence over
   * resolveSessionName. Live identity wins over the stored snapshot; a
   * differing live identity is written back via recordTitleSnapshot.
   */
  resolveSessionIdentity?: SessionIdentityResolver;
  /**
   * Optional best-effort snapshot write-back (read-repair). Called
   * fire-and-forget when a live identity is missing from, or differs from,
   * the stored snapshot; failures never affect the read being served.
   */
  recordTitleSnapshot?: TitleSnapshotRecorder;
  /** Whole name-enrichment budget, clamped to 1..1000 ms. Defaults to 200 ms. */
  nameTimeoutMs?: number;
  /** On-demand checkpoint text from host logs; absent means unsupported. */
  resolveSummary?: SummaryResolver;
};

export type StatsReadOptions = {
  /** Aborting stops this read promptly and abandons its pending Worker reply. */
  signal?: AbortSignal;
};

const DEFAULT_LIMIT = 20;
const NAME_CONCURRENCY = 4;

type AvailabilityState = {
  revision: number;
  initialized: boolean;
  readModelStale: boolean;
};

function messageOf(error: unknown): string {
  return error instanceof Error && error.message.length > 0 ? error.message : 'statistics read failed';
}

function abortError(): DOMException {
  return new DOMException('The operation was aborted', 'AbortError');
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError();
}

/** A page whose last positioning key cannot fit the wire bound must not throw or silently truncate. */
function encodeCursorWithinBudget(payload: StatsCursorPayload): string | undefined {
  try {
    return encodeStatsCursor(payload);
  } catch (error) {
    if (error instanceof RangeError) return undefined;
    throw error;
  }
}

/**
 * Converts read-Worker snapshots into the strict host contract. Cursors are
 * rejected unless their shape, filters and committed data revision all match.
 */
export class StatsReadService {
  readonly #queries: StatsQueryRepository;
  readonly #now: () => number;
  readonly #resolveSessionName: SessionNameResolver | undefined;
  readonly #resolveSessionIdentity: SessionIdentityResolver | undefined;
  readonly #recordTitleSnapshot: TitleSnapshotRecorder | undefined;
  readonly #nameTimeoutMs: number;
  readonly #resolveSummary: SummaryResolver | undefined;

  constructor(reader: StatsReader, options: StatsReadServiceOptions = {}) {
    this.#queries = new StatsQueryRepository(reader);
    this.#now = options.now ?? (() => Date.now());
    this.#resolveSessionName = options.resolveSessionName;
    this.#resolveSessionIdentity = options.resolveSessionIdentity;
    this.#recordTitleSnapshot = options.recordTitleSnapshot;
    this.#nameTimeoutMs = Math.max(1, Math.min(options.nameTimeoutMs ?? 200, 1000));
    this.#resolveSummary = options.resolveSummary;
  }

  async read(input: unknown, options: StatsReadOptions = {}): Promise<StatsWireResponse> {
    throwIfAborted(options.signal);
    const parsed = statsRequestSchema.safeParse(input);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const where = issue && issue.path.length > 0 ? `${issue.path.join('.')}: ` : '';
      return this.#error('invalid-request', `${where}${issue?.message ?? 'invalid statistics request'}`);
    }
    const request = parsed.data;
    switch (request.kind) {
      case 'page': return this.#readPage(request, options.signal);
      case 'sessions': return this.#readSessions(request, options.signal);
      case 'facts': return this.#readFacts(request, options.signal);
      case 'summary': return this.#readSummary(request, options.signal);
    }
  }

  async #readSummary(request: { sessionId: string; compactionId: string }, signal?: AbortSignal) {
    const finish = (summary: SummaryReadResult): StatsWireResponse => {
      const wire = summary.state === 'available'
        ? { state: 'available', text: summary.text, message: null, retryable: false }
        : { state: summary.state, text: null, message: summary.message, retryable: summary.retryable };
      return this.#finish({
        contractVersion: 1, status: 'ok', kind: 'summary', summary: wire,
      });
    };
    const resolver = this.#resolveSummary;
    if (!resolver) {
      return finish({
        state: 'unavailable', message: '当前运行环境不支持读取历史摘要。', retryable: false,
      });
    }
    try {
      throwIfAborted(signal);
      const result = await resolver(request.sessionId, request.compactionId,
        signal === undefined ? undefined : { signal });
      throwIfAborted(signal);
      if (result.state === 'available' && result.text.length === 0) {
        return finish({ state: 'missing', message: '检查点没有可展示的摘要正文。', retryable: false });
      }
      return finish(result);
    } catch (error) {
      if (signal?.aborted) throw abortError();
      return finish({
        state: 'unavailable', message: '读取当时摘要失败，请稍后重试。', retryable: true,
      });
    }
  }

  #error(code: StatsErrorCode, message: string, retryable = false): StatsErrorResponse {
    return statsResponseSchema.parse({
      contractVersion: 1,
      status: 'error',
      error: { code, message, retryable },
    }) as StatsErrorResponse;
  }

  #unavailable(error: unknown) {
    if (error instanceof StoreFailureError) {
      return { code: error.code, message: messageOf(error), retryable: error.retryable };
    }
    return { code: 'unavailable', message: messageOf(error), retryable: false };
  }

  #dataVersion(revision: number): string {
    return `stats:${revision}`;
  }

  #availability(state: AvailabilityState): 'ready' | 'initializing' | 'stale' {
    if (state.readModelStale) return 'stale';
    return state.initialized ? 'ready' : 'initializing';
  }

  #staleUnavailable() {
    return {
      code: 'stale-read-model',
      message: '统计读模型待后台核对，暂不提供数字',
      retryable: true,
    };
  }

  #finish(response: unknown): StatsWireResponse {
    return statsResponseSchema.parse(response) as StatsWireResponse;
  }

  async #readPage(
    request: Extract<ReturnType<typeof statsRequestSchema.parse>, { kind: 'page' }>,
    signal?: AbortSignal,
  ): Promise<StatsWireResponse> {
    const limit = request.limit ?? DEFAULT_LIMIT;
    let raw;
    try {
      raw = await this.#queries.page(limit, { signal });
    } catch (error) {
      if (signal?.aborted) throw abortError();
      return this.#finish({
        contractVersion: 1, status: 'ok', kind: 'page', availability: 'unavailable',
        dataVersion: null, observedAt: this.#now(), meterVersions: [],
        rollup: null, progress: null, sessions: [], nextSessionsCursor: null,
        unavailable: this.#unavailable(error),
      });
    }
    const availability = this.#availability({
      revision: raw.revision,
      initialized: raw.initialized,
      readModelStale: raw.rollup.readModelStale,
    });
    if (availability === 'stale') {
      return this.#finish({
        contractVersion: 1, status: 'ok', kind: 'page', availability: 'unavailable',
        dataVersion: null, observedAt: this.#now(), meterVersions: [],
        rollup: null, progress: null, sessions: [], nextSessionsCursor: null,
        unavailable: this.#staleUnavailable(),
      });
    }
    if (availability === 'initializing') {
      return this.#finish({
        contractVersion: 1, status: 'ok', kind: 'page', availability,
        dataVersion: null, observedAt: this.#now(), meterVersions: [],
        rollup: null,
        progress: this.#progress(raw.rollup),
        sessions: [], nextSessionsCursor: null, unavailable: null,
      });
    }
    const dataVersion = this.#dataVersion(raw.revision);
    const identities = await this.#resolveIdentities(raw.sessions);
    throwIfAborted(signal);
    const sessions = raw.sessions.map((session) => this.#sessionWire(session, identities));
    const last = raw.sessions.at(-1);
    let nextSessionsCursor: string | null = null;
    if (last && raw.sessions.length === limit) {
      // page 内嵌榜单是默认排序（最近完成）的第一页，页游标必须绑同一排序才能续页。
      const encoded = encodeCursorWithinBudget({
        v: 1, shape: 'sessions', sort: 'recent', dv: dataVersion,
        value: last.lastCompletedAt, sessionId: last.sessionId,
      });
      if (encoded === undefined) {
        return this.#error('invalid-request', '分页键超出有界游标长度，无法继续翻页');
      }
      nextSessionsCursor = encoded;
    }
    const response: StatsPageResponse = {
      contractVersion: 1, status: 'ok', kind: 'page', availability: 'ready',
      dataVersion, observedAt: this.#now(), meterVersions: raw.meterVersions,
      rollup: this.#rollupWire(raw.rollup), progress: this.#progress(raw.rollup),
      sessions, nextSessionsCursor, unavailable: null,
      // Page-only decoration from the same worker snapshot; omitted entirely
      // when the worker could not read it (never a synced injection).
      ...(raw.maintenance !== undefined ? { maintenance: raw.maintenance } : {}),
    };
    return this.#finish(response);
  }

  async #readSessions(request: {
    kind: 'sessions';
    sort?: StatsSort;
    sessionId?: string;
    limit?: number;
    cursor?: string;
  }, signal?: AbortSignal): Promise<StatsWireResponse> {
    const sort = request.sort ?? 'net';
    const limit = request.limit ?? DEFAULT_LIMIT;
    // sessionId 单行查询短路 cursor：不解码、不校验，nextCursor 恒 null。
    const bySession = request.sessionId !== undefined;
    let decoded: SessionsCursorPayload | null = null;
    if (!bySession && request.cursor !== undefined) {
      const payload = decodeStatsCursor(request.cursor);
      if (!payload || payload.shape !== 'sessions' || payload.sort !== sort) {
        return this.#error('cursor-invalid', 'cursor does not match the session query');
      }
      decoded = payload;
    }
    let raw: Awaited<ReturnType<StatsQueryRepository['sessions']>>;
    try {
      raw = await this.#queries.sessions({
        sort,
        limit,
        ...(bySession ? { sessionId: request.sessionId } : {}),
        ...(decoded ? { after: { value: decoded.value, sessionId: decoded.sessionId } } : {}),
      }, { signal });
    } catch (error) {
      if (signal?.aborted) throw abortError();
      return this.#noRowsResponse('sessions', false, error);
    }
    const availability = this.#availability(raw);
    if (availability !== 'ready') {
      return this.#noRowsResponse('sessions', availability === 'stale', null,
        availability === 'initializing' ? 'initializing' : undefined);
    }
    const dataVersion = this.#dataVersion(raw.revision);
    if (decoded && decoded.dv !== dataVersion) {
      return this.#error('cursor-invalid', 'data changed since this cursor was issued');
    }
    const identities = await this.#resolveIdentities(raw.sessions);
    throwIfAborted(signal);
    const sessions = raw.sessions.map((session) => this.#sessionWire(session, identities));
    const last = raw.sessions.at(-1);
    let nextCursor: string | null = null;
    if (!bySession && last && raw.sessions.length === limit) {
      const encoded = encodeCursorWithinBudget({
        v: 1, shape: 'sessions', sort, dv: dataVersion,
        value: sort === 'count' ? last.compressCount : sort === 'recent' ? last.lastCompletedAt : last.netSum,
        sessionId: last.sessionId,
      });
      if (encoded === undefined) {
        return this.#error('invalid-request', '分页键超出有界游标长度，无法继续翻页');
      }
      nextCursor = encoded;
    }
    const response: StatsSessionsResponse = {
      contractVersion: 1, status: 'ok', kind: 'sessions', availability: 'ready',
      dataVersion, observedAt: this.#now(), sessions, nextCursor, unavailable: null,
    };
    return this.#finish(response);
  }

  async #readFacts(request: {
    kind: 'facts';
    from?: number;
    to?: number;
    sessionId?: string;
    limit?: number;
    cursor?: string;
  }, signal?: AbortSignal): Promise<StatsWireResponse> {
    const limit = request.limit ?? DEFAULT_LIMIT;
    const from = request.from ?? null;
    const to = request.to ?? null;
    const sessionId = request.sessionId ?? null;
    let decoded: FactsCursorPayload | null = null;
    if (request.cursor !== undefined) {
      const payload = decodeStatsCursor(request.cursor);
      if (!payload || payload.shape !== 'facts' || payload.from !== from || payload.to !== to
        || payload.sessionId !== sessionId) {
        return this.#error('cursor-invalid', 'cursor does not match the fact filters');
      }
      decoded = payload;
    }
    let raw: Awaited<ReturnType<StatsQueryRepository['facts']>>;
    try {
      raw = await this.#queries.facts({
        from, to, sessionId, limit,
        ...(decoded ? {
          after: {
            completedAt: decoded.completedAt,
            sessionId: decoded.sessionIdAt,
            compactionId: decoded.compactionId,
          },
        } : {}),
      }, { signal });
    } catch (error) {
      if (signal?.aborted) throw abortError();
      return this.#noRowsResponse('facts', false, error);
    }
    const availability = this.#availability(raw);
    if (availability !== 'ready') {
      return this.#noRowsResponse('facts', availability === 'stale', null,
        availability === 'initializing' ? 'initializing' : undefined);
    }
    const dataVersion = this.#dataVersion(raw.revision);
    if (decoded && decoded.dv !== dataVersion) {
      return this.#error('cursor-invalid', 'data changed since this cursor was issued');
    }
    throwIfAborted(signal);
    const last = raw.facts.at(-1);
    let nextCursor: string | null = null;
    if (last && raw.facts.length === limit) {
      const encoded = encodeCursorWithinBudget({
        v: 1, shape: 'facts', from, to, sessionId, dv: dataVersion,
        completedAt: last.completedAt, sessionIdAt: last.sessionId, compactionId: last.compactionId,
      });
      if (encoded === undefined) {
        return this.#error('invalid-request', '分页键超出有界游标长度，无法继续翻页');
      }
      nextCursor = encoded;
    }
    const response: StatsFactsResponse = {
      contractVersion: 1, status: 'ok', kind: 'facts', availability: 'ready',
      dataVersion, observedAt: this.#now(), facts: raw.facts.map((fact) => this.#factWire(fact)),
      nextCursor, unavailable: null,
    };
    return this.#finish(response);
  }

  #noRowsResponse(
    kind: 'sessions' | 'facts',
    stale: boolean,
    error: unknown,
    availability?: 'initializing',
  ): StatsWireResponse {
    if (availability === 'initializing') {
      return this.#finish({
        contractVersion: 1, status: 'ok', kind, availability: 'initializing', dataVersion: null,
        observedAt: this.#now(), [kind]: [], nextCursor: null, unavailable: null,
      });
    }
    return this.#finish({
      contractVersion: 1, status: 'ok', kind, availability: 'unavailable', dataVersion: null,
      observedAt: this.#now(), [kind]: [], nextCursor: null,
      unavailable: stale ? this.#staleUnavailable() : this.#unavailable(error),
    });
  }

  #rollupWire(rollup: StatsRollupRecord) {
    return {
      coveredCount: rollup.coveredCount,
      pendingCount: rollup.pendingCount,
      failedCount: rollup.failedCount,
      unavailableCount: rollup.unavailableCount,
      compressCount: rollup.compressCount,
      computableCount: rollup.computableCount,
      incompleteCount: rollup.incompleteCount,
      grossSum: rollup.grossSum,
      summarySum: rollup.summarySum,
      netSum: rollup.netSum,
      lastCompletedAt: rollup.lastCompletedAt,
      lastUpdated: rollup.lastUpdated,
    };
  }

  #progress(rollup: StatsRollupRecord) {
    return {
      coveredCount: rollup.coveredCount,
      pendingCount: rollup.pendingCount,
      failedCount: rollup.failedCount,
      unavailableCount: rollup.unavailableCount,
    };
  }

  #sessionWire(session: StatsSessionRecord, identities: Map<string, ResolvedIdentity>) {
    const identity = identities.get(session.sessionId);
    const parent = identity?.sessionKind === 'subagent' && identity.parentSessionId !== null
      ? identities.get(identity.parentSessionId)
      : undefined;
    return {
      sessionId: session.sessionId,
      name: identity?.name ?? null,
      ...(identity === undefined ? {} : {
        sessionKind: identity.sessionKind,
        parentSessionId: identity.parentSessionId,
        parentSessionName: identity.sessionKind === 'subagent' ? parent?.name ?? null : null,
      }),
      compressCount: session.compressCount,
      computableCount: session.computableCount,
      incompleteCount: session.incompleteCount,
      grossSum: session.grossSum,
      summarySum: session.summarySum,
      netSum: session.netSum,
      lastCompletedAt: session.lastCompletedAt,
      meterVersions: session.meterVersions,
    };
  }

  #factWire(fact: StatsFactRecord): StatsFactWire {
    return {
      sessionId: fact.sessionId,
      compactionId: fact.compactionId,
      kind: fact.kind,
      startSeq: fact.startSeq,
      endSeq: fact.endSeq,
      completedAt: fact.completedAt,
      recordedAt: fact.recordedAt,
      grossTokens: fact.grossTokens,
      summaryTokens: fact.summaryTokens,
      netTokens: fact.netTokens,
      meterVersion: fact.meterVersion,
    };
  }

  /**
   * Best-effort enrichment of only the rows already returned. Stored title
   * snapshots seed the map so deleted sessions keep their titles; live
   * resolution overlays fresh values and read-repairs stale snapshots.
   * Exceptions and the whole timeout budget degrade to missing display
   * metadata, never missing numbers. Parent labels share the same budget.
   */
  async #resolveIdentities(sessions: StatsSessionRecord[]): Promise<Map<string, ResolvedIdentity>> {
    const identities = new Map<string, ResolvedIdentity>();
    if (sessions.length === 0) return identities;
    const snapshots = new Map<string, ResolvedIdentity>();
    for (const session of sessions) {
      if (session.displayName !== null
        && (session.displayKind === 'session' || session.displayKind === 'subagent')) {
        const snapshot: ResolvedIdentity = {
          sessionKind: session.displayKind,
          name: session.displayName,
          parentSessionId: session.displayKind === 'subagent' ? session.displayParentSessionId : null,
        };
        snapshots.set(session.sessionId, snapshot);
        identities.set(session.sessionId, snapshot);
      }
    }
    const deadline = Date.now() + this.#nameTimeoutMs;
    const identityResolver = this.#resolveSessionIdentity;
    const nameResolver = this.#resolveSessionName;
    if (identityResolver === undefined && nameResolver === undefined) return identities;
    const sessionIds = sessions.map((session) => session.sessionId);

    const lookup = async (id: string): Promise<ResolvedIdentity | null> => {
      if (identityResolver !== undefined) {
        const value: unknown = await identityResolver(id);
        if (value === null || typeof value !== 'object') return null;
        const record = value as Record<string, unknown>;
        if (record.sessionKind !== 'session' && record.sessionKind !== 'subagent') return null;
        const name = typeof record.name === 'string' && record.name.length > 0 ? record.name : null;
        const parentSessionId = record.sessionKind === 'subagent'
          && typeof record.parentSessionId === 'string' && record.parentSessionId.length > 0
          ? record.parentSessionId : null;
        return { sessionKind: record.sessionKind, name, parentSessionId };
      }
      const value: unknown = await nameResolver!(id);
      return {
        sessionKind: 'session',
        name: typeof value === 'string' && value.length > 0 ? value : null,
        parentSessionId: null,
      };
    };
    const resolveWithinBudget = async (ids: string[], remainingDeadline: number) => {
      let next = 0;
      const worker = async () => {
        while (next < ids.length) {
          const remaining = remainingDeadline - Date.now();
          if (remaining <= 0) return;
          const id = ids[next++]!;
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            const value = await Promise.race([
              Promise.resolve().then(() => lookup(id)),
              new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), remaining); }),
            ]);
            // A nameless live result never clobbers a stored snapshot name.
            if (value !== null && !(value.name === null && snapshots.has(id))) identities.set(id, value);
          } catch { /* a failed lookup keeps the row, only its display metadata is absent */ } finally {
            if (timer !== undefined) clearTimeout(timer);
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(NAME_CONCURRENCY, ids.length) }, () => worker()));
    };
    await resolveWithinBudget(sessionIds, deadline);
    const parents = [...new Set([...identities.values()]
      .filter((identity) => identity.sessionKind === 'subagent' && identity.parentSessionId !== null)
      .map((identity) => identity.parentSessionId!)
      .filter((id) => !identities.has(id)))];
    if (parents.length > 0) await resolveWithinBudget(parents, deadline);
    // Read-repair: a fresh live identity that differs from the stored
    // snapshot (or fills a missing one) is written back best-effort. When
    // live resolution found nothing, identities holds the seed itself and
    // the equality check below skips it.
    const recorder = this.#recordTitleSnapshot;
    if (identityResolver !== undefined && recorder !== undefined) {
      for (const id of sessionIds) {
        const live = identities.get(id);
        if (!live || live.name === null) continue;
        const snapshot = snapshots.get(id);
        if (snapshot !== undefined
          && snapshot.sessionKind === live.sessionKind
          && snapshot.name === live.name
          && snapshot.parentSessionId === live.parentSessionId) continue;
        try {
          void Promise.resolve(recorder(id, {
            sessionKind: live.sessionKind, name: live.name, parentSessionId: live.parentSessionId,
          })).catch(() => undefined);
        } catch { /* snapshot write-back never affects this read */ }
      }
    }
    return identities;
  }
}
