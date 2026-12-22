import type { StatsSort } from '../contract/stats-schema.js';
import { z } from 'zod';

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

// 接受面与已替换的手工校验逐项等价（tests/stats/cursor.test.ts 矩阵为回归网）：
// 裸 int 放行圆整后的 2^53，故叠加 safeInteger refine；键必填可 null 用
// required + nullable；未知字段由默认 strip 丢弃，与手工重建载荷一致。
const safeInteger = z.number().int().refine(Number.isSafeInteger);
const nonEmptyString = z.string().min(1);
const nonNegativeSafeInteger = safeInteger.refine((value) => value >= 0);

const sessionsCursorSchema = z
  .object({
    v: z.literal(1),
    shape: z.literal('sessions'),
    sort: z.enum(['net', 'count', 'recent']),
    dv: nonEmptyString,
    value: safeInteger.nullable(),
    sessionId: nonEmptyString,
  })
  .superRefine((payload, ctx) => {
    if (payload.sort === 'count' && payload.value === null) {
      ctx.addIssue({ code: 'custom', message: 'count sort requires a value', path: ['value'] });
    }
  });

const factsCursorSchema = z
  .object({
    v: z.literal(1),
    shape: z.literal('facts'),
    from: nonNegativeSafeInteger.nullable(),
    to: nonNegativeSafeInteger.nullable(),
    sessionId: nonEmptyString.nullable(),
    dv: nonEmptyString,
    completedAt: nonNegativeSafeInteger,
    sessionIdAt: nonEmptyString,
    compactionId: nonEmptyString,
  })
  .superRefine((payload, ctx) => {
    if (payload.from !== null && payload.to !== null && payload.from > payload.to) {
      ctx.addIssue({ code: 'custom', message: 'from must not exceed to', path: ['to'] });
    }
  });

const statsCursorSchema = z.discriminatedUnion('shape', [sessionsCursorSchema, factsCursorSchema]);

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
  const result = statsCursorSchema.safeParse(parsed);
  return result.success ? (result.data as StatsCursorPayload) : null;
}
