/**
 * 双键设置（压缩总开关 + 提醒阈值）的自有写路由：POST
 * {compressionEnabled?, growthTokens?}（至少一键）经宿主 configEditor
 * 一次合并落盘并 reconcile，响应恒回显双键写后实读值（而非请求值的
 * 复读）。鉴权与 stats 路由同规，由宿主 exact route 的 owner 门完成；
 * 能力面缺失时不注册，精简栈继续装配其余部分。
 */
import { z } from 'zod';
import { STATS_CONTRACT_VERSION } from './stats-schema.js';
import type { StatsFetchRouteLike, StatsRouteContextLike } from './stats-route.js';

export const SETTINGS_ROUTE_PATH = '/api/context-strata/settings';

/** 提醒阈值 GUI 写域：有限整数 ∈ [5000, 1000000]，写前校验、越界 400。 */
export const GROWTH_TOKENS_MIN = 5000;
export const GROWTH_TOKENS_MAX = 1000000;

/** 宿主配置编辑器结构面（configEditor.edit 的最小投影）。 */
export interface SettingsConfigEditorLike {
  edit(
    entry: unknown,
    change: (current: Record<string, unknown>, inherited: Record<string, unknown>) => Record<string, unknown>,
  ): Promise<void>;
}

export interface SettingsRouteDeps {
  /** 当前插件行 entry 惰性读取；返回 undefined/null 视为编辑器面不可用。 */
  getEntry: () => unknown;
  getEditor: () => SettingsConfigEditorLike | undefined;
  /** 装配层压缩总开关实时读（无 volatile 引用时为常量/冻结配置读）。 */
  readLive: () => boolean;
  /** volatile 引用直读；提供时优先于 readLive 作现值比对与写后回显。 */
  readRefValue?: () => boolean;
  /** 装配层提醒阈值实时读（归一域有限正数）。 */
  readGrowthLive: () => number;
  /** 阈值 volatile 引用直读；提供时优先于 readGrowthLive 作现值比对与写后回显。 */
  readGrowthRefValue?: () => number;
}

export const settingsErrorCodeSchema = z.enum([
  'INVALID_REQUEST',
  'CONFIG_UNAVAILABLE',
  'CONFIG_EDIT_REJECTED',
  'METHOD_NOT_ALLOWED',
]);
export type SettingsErrorCode = z.infer<typeof settingsErrorCodeSchema>;

const strictObject = <T extends z.ZodRawShape>(shape: T) => z.object(shape).strict();

export const settingsErrorResponseSchema = strictObject({
  contractVersion: z.literal(STATS_CONTRACT_VERSION),
  status: z.literal('error'),
  error: strictObject({
    code: settingsErrorCodeSchema,
    message: z.string().min(1),
    retryable: z.boolean(),
  }),
});
export type SettingsErrorResponse = z.infer<typeof settingsErrorResponseSchema>;

export const settingsSuccessResponseSchema = strictObject({
  contractVersion: z.literal(STATS_CONTRACT_VERSION),
  status: z.literal('ok'),
  compressionEnabled: z.boolean(),
  // 双键恒回显：阈值必填、只验有限正数域（整数域在 handler 写前校验）。
  growthTokens: z.number().finite().positive(),
  changed: z.boolean(),
});
export type SettingsSuccessResponse = z.infer<typeof settingsSuccessResponseSchema>;

const settingsRequestSchema = strictObject({
  contractVersion: z.literal(STATS_CONTRACT_VERSION).optional(),
  compressionEnabled: z.boolean().optional(),
  growthTokens: z.number().optional(),
}).superRefine((value, context) => {
  if (value.compressionEnabled === undefined && value.growthTokens === undefined) {
    context.addIssue({ code: 'custom', message: 'at least one setting is required' });
  }
});

const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
} as const;

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: JSON_HEADERS });
}

function errorResponse(status: number, code: SettingsErrorCode, message: string, retryable: boolean): Response {
  const payload = {
    contractVersion: STATS_CONTRACT_VERSION,
    status: 'error' as const,
    error: { code, message, retryable },
  };
  // 运行时自检（与 stats 路由纪律对齐）：构造异常时回落一条恒合法的兜底
  // 错误，绝不把未校验形状发给 client。
  if (settingsErrorResponseSchema.safeParse(payload).success) {
    return jsonResponse(payload, status);
  }
  return jsonResponse({
    contractVersion: STATS_CONTRACT_VERSION,
    status: 'error',
    error: { code: 'CONFIG_UNAVAILABLE', message: '设置响应构造异常', retryable: false },
  }, status);
}

function successResponse(payload: unknown): Response {
  const checked = settingsSuccessResponseSchema.safeParse(payload);
  if (checked.success) return jsonResponse(checked.data);
  return errorResponse(409, 'CONFIG_UNAVAILABLE', '设置响应构造异常', false);
}

function abortedResponse(): Response {
  return new Response(null, { status: 499, headers: { 'cache-control': 'no-store' } });
}

function isAbort(error: unknown, signal?: AbortSignal): boolean {
  return signal?.aborted === true
    || (error instanceof DOMException && error.name === 'AbortError')
    || (error instanceof Error && error.name === 'AbortError');
}

/**
 * 注册双键设置写路由并返回 disposer；Connection fetch 面缺失时返回
 * undefined，与 stats 路由同规。
 *
 * 语义：两键目标值皆与现值相同则幂等成功（不调用 edit）；否则经
 * configEditor 一次合并写入请求给出的键并等 reconcile 完成，逐键回显
 * 写后实读值，changed 按任一键实读值是否偏离各自写入前现值判定。
 * 配置面不可用回 409 CONFIG_UNAVAILABLE，宿主拒绝写入回 409
 * CONFIG_EDIT_REJECTED（message 含宿主原文摘要）。无 volatile 引用
 * （常量回退模式）时无写后实读源，逐键回显已落盘的目标值。
 */
export async function registerSettingsRoute(
  ctx: unknown,
  deps: SettingsRouteDeps,
): Promise<(() => Promise<void>) | undefined> {
  const host = ctx as StatsRouteContextLike | null | undefined;
  const fetchService = host?.connection?.fetch;
  const register = fetchService?.register;
  if (typeof register !== 'function') return undefined;

  let closed = false;
  let disposing: Promise<void> | undefined;
  /** 在途 edit 登记：dispose 时有界等待其收敛（与 stats 路由 drain 同形）。 */
  const inFlightEdits = new Set<Promise<void>>();

  const route: StatsFetchRouteLike = {
    path: SETTINGS_ROUTE_PATH,
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request: Request): Promise<Response> {
      if (request.method !== 'POST') {
        return errorResponse(405, 'METHOD_NOT_ALLOWED', '仅支持 POST', false);
      }
      if (closed) {
        return errorResponse(409, 'CONFIG_UNAVAILABLE', '插件正在关闭', false);
      }
      let body: unknown;
      try {
        body = await request.json();
      } catch (error) {
        if (isAbort(error, request.signal)) return abortedResponse();
        return errorResponse(400, 'INVALID_REQUEST', '请求体必须是合法 JSON', false);
      }
      if (request.signal?.aborted) return abortedResponse();
      if (closed) {
        return errorResponse(409, 'CONFIG_UNAVAILABLE', '插件正在关闭', false);
      }
      const parsed = settingsRequestSchema.safeParse(body);
      if (!parsed.success) {
        return errorResponse(
          400, 'INVALID_REQUEST',
          '请求体不合法：需要 {compressionEnabled?: boolean, growthTokens?: number} 至少一键',
          false,
        );
      }
      const currentEnabled = deps.readRefValue?.() ?? deps.readLive();
      const currentGrowth = deps.readGrowthRefValue?.() ?? deps.readGrowthLive();
      const providedEnabled = parsed.data.compressionEnabled;
      const providedGrowth = parsed.data.growthTokens;
      if (providedGrowth !== undefined
        && (!Number.isFinite(providedGrowth) || !Number.isInteger(providedGrowth)
          || providedGrowth < GROWTH_TOKENS_MIN || providedGrowth > GROWTH_TOKENS_MAX)) {
        return errorResponse(400, 'INVALID_REQUEST', '提醒阈值需在 5k–1000k 之间', false);
      }
      const desiredEnabled = providedEnabled ?? currentEnabled;
      const desiredGrowth = providedGrowth ?? currentGrowth;
      if (desiredEnabled === currentEnabled && desiredGrowth === currentGrowth) {
        return successResponse({
          contractVersion: STATS_CONTRACT_VERSION,
          status: 'ok',
          compressionEnabled: currentEnabled,
          growthTokens: currentGrowth,
          changed: false,
        });
      }
      const entry = deps.getEntry();
      const editor = deps.getEditor();
      if (entry === undefined || entry === null || editor === undefined) {
        return errorResponse(409, 'CONFIG_UNAVAILABLE', '配置编辑器不可用', false);
      }
      const editPromise = (async () => {
        await editor.edit(entry, (currentConfig) => ({
          ...currentConfig,
          ...(providedEnabled !== undefined ? { compressionEnabled: desiredEnabled } : {}),
          ...(providedGrowth !== undefined ? { growthTokens: desiredGrowth } : {}),
        }));
      })();
      inFlightEdits.add(editPromise);
      try {
        await editPromise;
      } catch (error) {
        if (isAbort(error, request.signal)) return abortedResponse();
        const detail = error instanceof Error && error.message.length > 0 ? error.message : 'unknown error';
        return errorResponse(409, 'CONFIG_EDIT_REJECTED', `配置写入被拒绝：${detail}`, false);
      } finally {
        inFlightEdits.delete(editPromise);
      }
      if (request.signal?.aborted) return abortedResponse();
      // 有 volatile 引用时回显写后实读值；常量回退模式无实读源（闭包冻结于
      // 装配时刻），回显已落盘的目标值，实时门控在重载后以新值生效。
      const echoEnabled = deps.readRefValue?.() ?? desiredEnabled;
      const echoGrowth = deps.readGrowthRefValue?.() ?? desiredGrowth;
      return successResponse({
        contractVersion: STATS_CONTRACT_VERSION,
        status: 'ok',
        compressionEnabled: echoEnabled,
        growthTokens: echoGrowth,
        changed: echoEnabled !== currentEnabled || echoGrowth !== currentGrowth,
      });
    },
  };

  const offRoute = register.call(fetchService, route);
  return async () => {
    disposing ??= (async () => {
      closed = true;
      if (typeof offRoute === 'function') {
        try { await offRoute(); } catch { /* 宿主已卸载时忽略清理错误 */ }
      }
      // 等在途 edit 收敛后才算卸载完成（有界 1000ms，与 stats 路由 drain
      // 先例同形）：避免 fiber 退出时写配置悬空。
      if (inFlightEdits.size === 0) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.allSettled([...inFlightEdits]),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 1000);
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    })();
    await disposing;
  };
}
