/**
 * Read-only, best-effort session titles for statistics rows. Live sessions use
 * the committed projection; cold sessions use the persisted projection cache,
 * with a bounded fallback scan of the original log when that cache is absent.
 * A title is never guessed from workspace names or session ids.
 */
import {
  classifySessionLogError,
  createSessionLogSource,
  type SessionLogPersistence,
} from '../ports/session-log-source.js';

export type SessionTitleResolver = (sessionId: string) => Promise<string | null>;

/** Display-safe identity of one session. `name` is the title or subagent label. */
export type SessionIdentity = {
  readonly sessionKind: 'session' | 'subagent';
  readonly name: string | null;
  readonly parentSessionId: string | null;
};
export type SessionIdentityResolver = (sessionId: string) => Promise<SessionIdentity | null>;

type ProjectionSnapshotLike = {
  readonly values?: { readonly title?: unknown; readonly subagent?: unknown };
};

type TitleContext = {
  readonly sessions?: { list?: () => unknown };
  readonly sessionProjections?: {
    getProjections?: (session: unknown, keys: readonly string[]) => unknown;
    getProjectionsFromCache?: (
      header: unknown,
      keys: readonly string[],
      options?: { acceptLowerFormatVersion?: boolean },
    ) => unknown;
  };
  readonly sessionPersistence?: SessionLogPersistence;
};

function titleOf(snapshot: unknown): { present: boolean; title: string | null } {
  if (snapshot === null || typeof snapshot !== 'object') return { present: false, title: null };
  const record = snapshot as ProjectionSnapshotLike;
  if (record.values === null || typeof record.values !== 'object'
    || !Object.prototype.hasOwnProperty.call(record.values, 'title')) {
    return { present: false, title: null };
  }
  const value = record.values.title;
  return {
    present: true,
    title: typeof value === 'string' && value.trim().length > 0 ? value : null,
  };
}

function subagentOf(snapshot: unknown): { present: boolean; label: string | null } {
  if (snapshot === null || typeof snapshot !== 'object') return { present: false, label: null };
  const record = snapshot as ProjectionSnapshotLike;
  if (record.values === null || typeof record.values !== 'object'
    || !Object.prototype.hasOwnProperty.call(record.values, 'subagent')) {
    return { present: false, label: null };
  }
  const value = record.values.subagent;
  const label = isRecord(value) ? value.label : null;
  return {
    present: true,
    label: typeof label === 'string' && label.trim().length > 0 ? label : null,
  };
}

function nonEmpty(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasPersistence(value: SessionLogPersistence | undefined): value is SessionLogPersistence {
  return value !== undefined
    && typeof value.open === 'function'
    && typeof value.stat === 'function'
    && typeof value.list === 'function';
}

async function titleFromLog(persistence: SessionLogPersistence, sessionId: string): Promise<string | null> {
  const source = createSessionLogSource(persistence);
  let handle;
  try {
    handle = await source.open(sessionId, 'read');
    const result = await handle.read();
    // `session/title` is last-wins in the committed log.
    let title: string | null = null;
    for (const raw of result.events as unknown[]) {
      const event = raw as { readonly type?: unknown; readonly data?: unknown };
      if (event.type !== 'session/title' || !isRecord(event.data)) continue;
      const value = event.data.title;
      title = typeof value === 'string' && value.trim().length > 0 ? value : null;
    }
    return title;
  } catch (error) {
    // An aborted or malformed lookup only means no display title.
    classifySessionLogError(error);
    return null;
  } finally {
    if (handle !== undefined) {
      try { await handle.close(); } catch { /* best-effort enrichment */ }
    }
  }
}

/**
 * Reads the durable creation label of a subagent from the raw log. The DSH
 * projection treats every descriptor event as last-wins: an invalid or
 * unsupported record resets the identity instead of keeping an older label.
 */
function subagentLabelFromEvents(events: unknown[]): string | null {
  let label: string | null = null;
  for (const raw of events) {
    const event = raw as { readonly type?: unknown; readonly data?: unknown };
    if (event.type !== 'subagent/descriptor') continue;
    const data = event.data;
    label = null;
    if (!isRecord(data) || data.version !== 3) continue;
    if (data.mode !== 'one-shot' && data.mode !== 'continuable') continue;
    if (typeof data.provider !== 'string') continue;
    if (data.mode === 'continuable' && typeof data.label !== 'string') continue;
    if (data.label !== undefined && typeof data.label !== 'string') continue;
    label = nonEmpty(data.label);
  }
  return label;
}

async function subagentLabelFromLog(persistence: SessionLogPersistence, sessionId: string): Promise<string | null> {
  const source = createSessionLogSource(persistence);
  let handle;
  try {
    handle = await source.open(sessionId, 'read');
    const result = await handle.read();
    return subagentLabelFromEvents(result.events as unknown[]);
  } catch (error) {
    classifySessionLogError(error);
    return null;
  } finally {
    if (handle !== undefined) {
      try { await handle.close(); } catch { /* best-effort enrichment */ }
    }
  }
}

export function createSessionTitleResolver(ctx: unknown): SessionTitleResolver {
  const context: TitleContext = ctx !== null && typeof ctx === 'object'
    ? ctx as TitleContext
    : {};
  return async (sessionId) => {
    try {
      const sessions = context.sessions;
      const projections = context.sessionProjections;
      let live: unknown;
      if (typeof sessions?.list === 'function') {
        const listed = sessions.list();
        if (Array.isArray(listed) || (listed !== null && typeof listed === 'object'
          && typeof (listed as Iterable<unknown>)[Symbol.iterator] === 'function')) {
          for (const item of listed as Iterable<unknown>) {
            if (isRecord(item) && item.id === sessionId) { live = item; break; }
          }
        }
      }
      if (live !== undefined && typeof projections?.getProjections === 'function') {
        try {
          const snapshot = projections.getProjections(live, ['title']);
          const read = titleOf(snapshot);
          if (read.present) return read.title;
        } catch { /* the cached/log fallback below may still succeed */ }
      }

      const persistence = context.sessionPersistence;
      if (!hasPersistence(persistence)) return null;
      let header: unknown;
      try {
        const stat = await persistence.stat(sessionId);
        if (stat === undefined) return null;
        header = stat.header;
      } catch (error) {
        classifySessionLogError(error);
        return null;
      }
      if (typeof projections?.getProjectionsFromCache === 'function') {
        try {
          const snapshot = projections.getProjectionsFromCache(
            header, ['title'], { acceptLowerFormatVersion: true },
          );
          const read = titleOf(snapshot);
          if (read.present) return read.title;
        } catch { /* a missing/incompatible cache falls through to the log */ }
      }
      return await titleFromLog(persistence, sessionId);
    } catch {
      return null;
    }
  };
}

/**
 * Resolves the fields needed to present a statistics row: title for ordinary
 * sessions, creation label for subagents, and the direct parent of a subagent.
 * Every failure degrades to a missing display value, never to a guessed title
 * or a lost statistics row.
 */
export function createSessionIdentityResolver(ctx: unknown): SessionIdentityResolver {
  const context: TitleContext = ctx !== null && typeof ctx === 'object'
    ? ctx as TitleContext
    : {};
  return async (sessionId) => {
    try {
      const sessions = context.sessions;
      const projections = context.sessionProjections;
      const persistence = context.sessionPersistence;
      let live: Record<string, unknown> | undefined;
      if (typeof sessions?.list === 'function') {
        const listed = sessions.list();
        if (Array.isArray(listed) || (listed !== null && typeof listed === 'object'
          && typeof (listed as Iterable<unknown>)[Symbol.iterator] === 'function')) {
          for (const item of listed as Iterable<unknown>) {
            if (isRecord(item) && item.id === sessionId) { live = item; break; }
          }
        }
      }

      let header: unknown = live?.header;
      let liveSnapshot: unknown;
      if (live !== undefined && typeof projections?.getProjections === 'function') {
        try {
          liveSnapshot = projections.getProjections(live, ['title', 'subagent']);
        } catch { /* the cached/log fallback below may still succeed */ }
      }

      let usablePersistence = hasPersistence(persistence) ? persistence : undefined;
      if (!isRecord(header) && usablePersistence !== undefined) {
        try {
          const stat = await usablePersistence.stat(sessionId);
          if (stat !== undefined) header = stat.header;
        } catch (error) {
          classifySessionLogError(error);
        }
      }

      const liveLabel = subagentOf(liveSnapshot);
      const isSubagent = isRecord(header) && header.origin === 'subagent';
      // Without creation metadata, a non-null live descriptor is still enough
      // to identify a child. Its parent stays null rather than being guessed.
      const subagent = isSubagent || (!isRecord(header) && liveLabel.present && liveLabel.label !== null);
      const parentSessionId = subagent && isRecord(header) ? nonEmpty(header.parentSession) : null;

      if (subagent && liveLabel.present) {
        return { sessionKind: 'subagent', name: liveLabel.label, parentSessionId };
      }
      if (!subagent) {
        const liveTitle = titleOf(liveSnapshot);
        if (liveTitle.present) {
          return { sessionKind: 'session', name: liveTitle.title, parentSessionId: null };
        }
      }

      if (usablePersistence === undefined) {
        return subagent
          ? { sessionKind: 'subagent', name: liveLabel.label, parentSessionId }
          : liveSnapshot === undefined ? null : { sessionKind: 'session', name: null, parentSessionId: null };
      }

      if (isRecord(header) && typeof projections?.getProjectionsFromCache === 'function') {
        try {
          const snapshot = projections.getProjectionsFromCache(
            header, ['title', 'subagent'], { acceptLowerFormatVersion: true },
          );
          if (subagent) {
            const cached = subagentOf(snapshot);
            if (cached.present) {
              return { sessionKind: 'subagent', name: cached.label, parentSessionId };
            }
          } else {
            const cachedTitle = titleOf(snapshot);
            if (cachedTitle.present) {
              return { sessionKind: 'session', name: cachedTitle.title, parentSessionId: null };
            }
          }
        } catch { /* a missing/incompatible cache falls through to the log */ }
      }

      if (subagent) {
        const label = await subagentLabelFromLog(usablePersistence, sessionId);
        return { sessionKind: 'subagent', name: label ?? liveLabel.label, parentSessionId };
      }
      const title = await titleFromLog(usablePersistence, sessionId);
      return { sessionKind: 'session', name: title, parentSessionId: null };
    } catch {
      return null;
    }
  };
}
