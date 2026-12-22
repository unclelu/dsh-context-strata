import type { StatsSort } from '../contract/stats-schema.js';

/**
 * Opaque keyset cursors. They carry only positioning keys plus the query
 * binding and data version; they are not snapshots and never carry row data.
 */

export type SessionsCursorPayload = {
  v: 1;
  shape: 'sessions';
  sort: StatsSort;
  dv: string;
  value: number | null;
  sessionId: string;
};

export type FactsCursorPayload = {
  v: 1;
  shape: 'facts';
  from: number | null;
  to: number | null;
  sessionId: string | null;
  dv: string;
  completedAt: number;
  sessionIdAt: string;
  compactionId: string;
};

export type StatsCursorPayload = SessionsCursorPayload | FactsCursorPayload;

const MAX_CURSOR_LENGTH = 4096;

export function encodeStatsCursor(payload: StatsCursorPayload): string {
  const text = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  if (text.length > MAX_CURSOR_LENGTH) throw new RangeError('statistics cursor is too long');
  return text;
}

/** Returns null for anything that is not a well-formed cursor payload. */
export function decodeStatsCursor(cursor: string): StatsCursorPayload | null {
  if (typeof cursor !== 'string' || cursor.length === 0 || cursor.length > MAX_CURSOR_LENGTH
    || !/^[A-Za-z0-9_-]+$/.test(cursor)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const value = parsed as Record<string, unknown>;
  if (value.v !== 1 || typeof value.dv !== 'string' || value.dv.length === 0) return null;
  if (value.shape === 'sessions') {
    if (value.sort !== 'net' && value.sort !== 'count' && value.sort !== 'recent') return null;
    if (typeof value.sessionId !== 'string' || value.sessionId.length === 0) return null;
    if (value.value !== null && !Number.isSafeInteger(value.value)) return null;
    if (value.sort === 'count' && value.value === null) return null;
    return {
      v: 1,
      shape: 'sessions',
      sort: value.sort,
      dv: value.dv,
      value: value.value as number | null,
      sessionId: value.sessionId,
    };
  }
  if (value.shape === 'facts') {
    const nullableBound = (candidate: unknown) => candidate === null || (Number.isSafeInteger(candidate) && (candidate as number) >= 0);
    if (!nullableBound(value.from) || !nullableBound(value.to)) return null;
    if (value.from !== null && value.to !== null && (value.from as number) > (value.to as number)) return null;
    if (value.sessionId !== null && (typeof value.sessionId !== 'string' || value.sessionId.length === 0)) return null;
    if (!Number.isSafeInteger(value.completedAt) || (value.completedAt as number) < 0) return null;
    if (typeof value.sessionIdAt !== 'string' || value.sessionIdAt.length === 0) return null;
    if (typeof value.compactionId !== 'string' || value.compactionId.length === 0) return null;
    return {
      v: 1,
      shape: 'facts',
      from: value.from as number | null,
      to: value.to as number | null,
      sessionId: value.sessionId as string | null,
      dv: value.dv,
      completedAt: value.completedAt as number,
      sessionIdAt: value.sessionIdAt,
      compactionId: value.compactionId,
    };
  }
  return null;
}
