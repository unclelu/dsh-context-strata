import { z } from 'zod';

/**
 * Host statistics wire contract (contractVersion 1). Strict objects reject
 * accidental new fields; stored NULL is preserved and never replaced by zero.
 */

export const STATS_CONTRACT_VERSION = 1 as const;
export const STATS_MAX_PAGE_SIZE = 100 as const;

const safeInteger = z.number().int().refine(Number.isSafeInteger, 'must be a safe integer');
const count = safeInteger.refine((value) => value >= 0, 'must be >= 0');
const timestamp = safeInteger.refine((value) => value >= 0, 'must be >= 0');
const nullableCount = count.nullable();
const nullableTimestamp = timestamp.nullable();
const nullableSigned = safeInteger.nullable();
const meterVersion = safeInteger.refine((value) => value >= 1, 'must be >= 1');
const meterVersions = z.array(meterVersion).readonly();
const limit = safeInteger.refine((value) => value >= 1 && value <= STATS_MAX_PAGE_SIZE,
  `must be between 1 and ${STATS_MAX_PAGE_SIZE}`);
const nonEmptyText = z.string().min(1);
const cursorText = z.string().min(1).max(4096);

export const statsAvailabilitySchema = z.enum(['ready', 'initializing', 'unavailable']);
export const statsSortSchema = z.enum(['net', 'count', 'recent']);
export type StatsAvailability = z.infer<typeof statsAvailabilitySchema>;
export type StatsSort = z.infer<typeof statsSortSchema>;

const strictObject = <T extends z.ZodRawShape>(shape: T) => z.object(shape).strict();

const pageRequestSchema = strictObject({
  contractVersion: z.literal(STATS_CONTRACT_VERSION),
  kind: z.literal('page'),
  limit: limit.optional(),
});

const sessionsRequestSchema = strictObject({
  contractVersion: z.literal(STATS_CONTRACT_VERSION),
  kind: z.literal('sessions'),
  sort: statsSortSchema.optional(),
  sessionId: nonEmptyText.optional(),
  limit: limit.optional(),
  cursor: cursorText.optional(),
});

const factsRequestSchema = strictObject({
  contractVersion: z.literal(STATS_CONTRACT_VERSION),
  kind: z.literal('facts'),
  from: timestamp.optional(),
  to: timestamp.optional(),
  sessionId: nonEmptyText.optional(),
  limit: limit.optional(),
  cursor: cursorText.optional(),
}).superRefine((value, context) => {
  if (value.from !== undefined && value.to !== undefined && value.from > value.to) {
    context.addIssue({ code: 'custom', message: 'from must be <= to', path: ['from'] });
  }
});

const summaryRequestSchema = strictObject({
  contractVersion: z.literal(STATS_CONTRACT_VERSION),
  kind: z.literal('summary'),
  sessionId: z.string().min(1).max(1024),
  compactionId: z.string().min(1).max(1024),
});

export const statsRequestSchema = z.discriminatedUnion('kind', [
  pageRequestSchema,
  sessionsRequestSchema,
  factsRequestSchema,
  summaryRequestSchema,
]);
export type StatsWireRequest = z.infer<typeof statsRequestSchema>;

export const statsRollupSchema = strictObject({
  coveredCount: count,
  pendingCount: count,
  failedCount: count,
  unavailableCount: count,
  compressCount: count,
  computableCount: count,
  incompleteCount: count,
  grossSum: nullableCount,
  summarySum: nullableCount,
  netSum: nullableSigned,
  lastCompletedAt: nullableTimestamp,
  lastUpdated: timestamp,
});
export type StatsRollupWire = z.infer<typeof statsRollupSchema>;

export const statsProgressSchema = strictObject({
  coveredCount: count,
  pendingCount: count,
  failedCount: count,
  unavailableCount: count,
});
export type StatsProgressWire = z.infer<typeof statsProgressSchema>;

export const statsSessionSchema = strictObject({
  sessionId: nonEmptyText,
  /**
   * Display title: the ordinary session title, or for a subagent its creation
   * label. Null when no usable display name could be read.
   */
  name: nonEmptyText.nullable(),
  /**
   * Optional so responses from older hosts remain readable. Current hosts emit
   * all three fields whenever display identity was resolved; a lookup failure
   * omits them rather than claiming an ordinary session.
   */
  sessionKind: z.enum(['session', 'subagent']).optional(),
  parentSessionId: nonEmptyText.nullable().optional(),
  parentSessionName: nonEmptyText.nullable().optional(),
  compressCount: count,
  computableCount: count,
  incompleteCount: count,
  grossSum: nullableCount,
  summarySum: nullableCount,
  netSum: nullableSigned,
  lastCompletedAt: nullableTimestamp,
  meterVersions,
});
export type StatsSessionWire = z.infer<typeof statsSessionSchema>;

export const statsFactSchema = strictObject({
  sessionId: nonEmptyText,
  compactionId: nonEmptyText,
  kind: z.literal('compress'),
  startSeq: count,
  endSeq: count,
  completedAt: timestamp,
  recordedAt: timestamp,
  grossTokens: nullableCount,
  summaryTokens: nullableCount,
  netTokens: nullableSigned,
  meterVersion,
});
export type StatsFactWire = z.infer<typeof statsFactSchema>;

export const statsUnavailableSchema = strictObject({
  code: nonEmptyText,
  message: nonEmptyText,
  retryable: z.boolean(),
});
export type StatsUnavailableWire = z.infer<typeof statsUnavailableSchema>;

const commonSuccess = {
  contractVersion: z.literal(STATS_CONTRACT_VERSION),
  status: z.literal('ok'),
  availability: statsAvailabilitySchema,
  dataVersion: nonEmptyText.nullable(),
  observedAt: timestamp,
  unavailable: statsUnavailableSchema.nullable(),
  // 压缩总开关实时值：可选以兼容旧宿主响应，当前宿主路由注入后以必填版自检。
  compressionEnabled: z.boolean().optional(),
  // 提醒阈值实时值：可选以兼容旧宿主响应，数值域与 normalizePluginConfig 的
  // positive() 同域（有限正数，不声明整数），当前宿主路由注入后以必填版自检。
  growthTokens: z.number().finite().positive().optional(),
};

const commonSuccessRequired = {
  ...commonSuccess,
  compressionEnabled: z.boolean(),
  growthTokens: z.number().finite().positive(),
};

function checkAvailability(
  value: {
    availability: StatsAvailability;
    dataVersion: string | null;
    unavailable: StatsUnavailableWire | null;
  },
  context: z.RefinementCtx,
  requiredObjectKey?: 'rollup' | 'progress',
  requiredObjectKey2?: 'progress',
): void {
  if (value.availability === 'unavailable') {
    if (value.unavailable === null) context.addIssue({ code: 'custom', message: 'unavailable requires details', path: ['unavailable'] });
    if (value.dataVersion !== null) context.addIssue({ code: 'custom', message: 'unavailable has no dataVersion', path: ['dataVersion'] });
    return;
  }
  if (value.unavailable !== null) context.addIssue({ code: 'custom', message: 'only unavailable responses carry unavailable details', path: ['unavailable'] });
  if (value.availability === 'ready' && value.dataVersion === null) {
    context.addIssue({ code: 'custom', message: 'ready requires dataVersion', path: ['dataVersion'] });
  }
  if (value.availability === 'initializing' && value.dataVersion !== null) {
    context.addIssue({ code: 'custom', message: 'initializing has no committed dataVersion', path: ['dataVersion'] });
  }
}

const lastMaintenanceSchema = strictObject({
  at: timestamp,
  freedBytes: safeInteger,
  durationMs: count,
});
export type StatsLastMaintenanceWire = z.infer<typeof lastMaintenanceSchema>;

/**
 * 存储维护状态：仅 page 携带，宿主禁止双键式同步注入（页面读自带、读失败
 * 由 worker 侧省略），故基础版与必填版同为可选。freedBytes 如实可负。
 */
export const statsMaintenanceStateSchema = strictObject({
  dbBytes: count,
  freelistPages: count,
  pageCount: count,
  lastMaintenance: lastMaintenanceSchema.nullable(),
});
export type StatsMaintenanceStateWire = z.infer<typeof statsMaintenanceStateSchema>;

const pageExtra = {
  kind: z.literal('page'),
  meterVersions,
  rollup: statsRollupSchema.nullable(),
  progress: statsProgressSchema.nullable(),
  sessions: z.array(statsSessionSchema).readonly(),
  nextSessionsCursor: cursorText.nullable(),
  maintenance: statsMaintenanceStateSchema.optional(),
};

type PageResponseValue = {
  availability: StatsAvailability;
  dataVersion: string | null;
  unavailable: StatsUnavailableWire | null;
  rollup: StatsRollupWire | null;
  progress: StatsProgressWire | null;
  sessions: readonly StatsSessionWire[];
  nextSessionsCursor: string | null;
  meterVersions: readonly number[];
};

function checkPage(value: PageResponseValue, context: z.RefinementCtx): void {
  checkAvailability(value, context);
  if (value.availability === 'ready' && (value.rollup === null || value.progress === null)) {
    context.addIssue({ code: 'custom', message: 'ready page requires rollup and progress' });
  }
  if (value.availability === 'initializing' && value.progress === null) {
    context.addIssue({ code: 'custom', message: 'initializing page requires progress', path: ['progress'] });
  }
  if (value.availability !== 'ready') {
    if (value.rollup !== null) context.addIssue({ code: 'custom', message: 'only ready pages carry totals', path: ['rollup'] });
    if (value.sessions.length > 0 || value.nextSessionsCursor !== null || value.meterVersions.length > 0) {
      context.addIssue({ code: 'custom', message: 'non-ready pages carry no rows or cursor' });
    }
  }
}

const pageResponseSchema = strictObject({ ...commonSuccess, ...pageExtra }).superRefine(checkPage);

/** 必填版：当前宿主路由注入 compressionEnabled 后以此自检响应契约。 */
export const statsPageResponseRequiredSchema = strictObject({
  ...commonSuccessRequired,
  ...pageExtra,
}).superRefine(checkPage);

const sessionsExtra = {
  kind: z.literal('sessions'),
  sessions: z.array(statsSessionSchema).readonly(),
  nextCursor: cursorText.nullable(),
};

type SessionsResponseValue = {
  availability: StatsAvailability;
  dataVersion: string | null;
  unavailable: StatsUnavailableWire | null;
  sessions: readonly StatsSessionWire[];
  nextCursor: string | null;
};

function checkSessions(value: SessionsResponseValue, context: z.RefinementCtx): void {
  checkAvailability(value, context);
  if (value.availability !== 'ready' && (value.sessions.length > 0 || value.nextCursor !== null)) {
    context.addIssue({ code: 'custom', message: 'non-ready session pages carry no rows or cursor' });
  }
}

const sessionsResponseSchema = strictObject({ ...commonSuccess, ...sessionsExtra }).superRefine(checkSessions);

/** 必填版：当前宿主路由注入 compressionEnabled 后以此自检响应契约。 */
export const statsSessionsResponseRequiredSchema = strictObject({
  ...commonSuccessRequired,
  ...sessionsExtra,
}).superRefine(checkSessions);

const factsExtra = {
  kind: z.literal('facts'),
  facts: z.array(statsFactSchema).readonly(),
  nextCursor: cursorText.nullable(),
};

type FactsResponseValue = {
  availability: StatsAvailability;
  dataVersion: string | null;
  unavailable: StatsUnavailableWire | null;
  facts: readonly StatsFactWire[];
  nextCursor: string | null;
};

function checkFacts(value: FactsResponseValue, context: z.RefinementCtx): void {
  checkAvailability(value, context);
  if (value.availability !== 'ready' && (value.facts.length > 0 || value.nextCursor !== null)) {
    context.addIssue({ code: 'custom', message: 'non-ready fact pages carry no rows or cursor' });
  }
}

const factsResponseSchema = strictObject({ ...commonSuccess, ...factsExtra }).superRefine(checkFacts);

/** 必填版：当前宿主路由注入 compressionEnabled 后以此自检响应契约。 */
export const statsFactsResponseRequiredSchema = strictObject({
  ...commonSuccessRequired,
  ...factsExtra,
}).superRefine(checkFacts);

/** On-demand checkpoint text; not cached statistics and carries no dataVersion. */
const summaryBodySchema = strictObject({
  state: z.enum(['available', 'missing', 'unavailable']),
  text: nonEmptyText.nullable(),
  message: nonEmptyText.nullable(),
  retryable: z.boolean(),
}).superRefine((value, context) => {
  if (value.state === 'available') {
    if (value.text === null) context.addIssue({ code: 'custom', message: 'available summary requires text', path: ['text'] });
    if (value.message !== null) context.addIssue({ code: 'custom', message: 'available summary carries no error message', path: ['message'] });
    if (value.retryable !== false) context.addIssue({ code: 'custom', message: 'available summary is never retryable', path: ['retryable'] });
  } else {
    if (value.text !== null) context.addIssue({ code: 'custom', message: 'unavailable summary carries no text', path: ['text'] });
    if (value.message === null) context.addIssue({ code: 'custom', message: 'unavailable summary requires a message', path: ['message'] });
    if (value.state === 'missing' && value.retryable !== false) {
      context.addIssue({ code: 'custom', message: 'missing summary is never retryable', path: ['retryable'] });
    }
  }
});

const summaryResponseSchema = strictObject({
  contractVersion: z.literal(STATS_CONTRACT_VERSION),
  status: z.literal('ok'),
  kind: z.literal('summary'),
  summary: summaryBodySchema,
});

export const statsErrorCodeSchema = z.enum(['invalid-request', 'cursor-invalid']);
export type StatsErrorCode = z.infer<typeof statsErrorCodeSchema>;

export const statsErrorResponseSchema = strictObject({
  contractVersion: z.literal(STATS_CONTRACT_VERSION),
  status: z.literal('error'),
  error: strictObject({
    code: statsErrorCodeSchema,
    message: nonEmptyText,
    retryable: z.boolean(),
  }),
});
export type StatsErrorResponse = z.infer<typeof statsErrorResponseSchema>;

export const statsResponseSchema = z.union([
  pageResponseSchema,
  sessionsResponseSchema,
  factsResponseSchema,
  summaryResponseSchema,
  statsErrorResponseSchema,
]);
export type StatsWireResponse = z.infer<typeof statsResponseSchema>;
export type StatsPageResponse = z.infer<typeof pageResponseSchema>;
export type StatsSessionsResponse = z.infer<typeof sessionsResponseSchema>;
export type StatsFactsResponse = z.infer<typeof factsResponseSchema>;
export type StatsSummaryResponse = z.infer<typeof summaryResponseSchema>;
