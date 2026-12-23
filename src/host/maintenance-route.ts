/**
 * 存储手动维护（优化与瘦身）的自有写路由：POST {contractVersion} 触发一次
 * 整步维护（VACUUM/wal_checkpoint/optimize），宿主侧单飞并把存储失败码按
 * 固定映射表分型回执。鉴权与 stats/settings 路由同规，由宿主 exact route
 * 的 owner 门完成；能力面缺失（无 Connection fetch 面）时不注册。
 *
 * 关闭收敛预算单独定为 60000ms：维护单步可能持续数秒，照 settings 路由
 * 的 1000ms 先例会把在途维护硬杀在半途；drain 只等待、不取消已下发维护。
 */
import { z } from 'zod';
import {
  abortedResponse,
  drainInFlight,
  isAbort,
  jsonResponse,
  memoizedDisposer,
  type StatsFetchRouteLike,
  type StatsRouteContextLike,
} from './route-common.js';
import { STATS_CONTRACT_VERSION } from '../contract/stats-schema.js';
import {
  StoreFailureError,
  type MaintenanceResult,
  type StoreFailureCode,
} from '../store/worker-protocol.js';

export const MAINTENANCE_ROUTE_PATH = '/api/context-strata/maintenance';

export interface MaintenanceRouteDeps {
  /** 存储层整步维护入口（StoreClient.runMaintenance）。 */
  runMaintenance: () => Promise<MaintenanceResult>;
  /**
   * 关闭时在途维护的等待上限（毫秒）；缺省 60000（规格定案的单独量级），
   * route-common.drainInFlight 内钳制 [1, 60000]。
   */
  drainMs?: number;
}

export const maintenanceErrorCodeSchema = z.enum([
  'INVALID_REQUEST',
  'MAINTENANCE_IN_PROGRESS',
  'STORE_BUSY',
  'STORE_DISK_FULL',
  'STORE_UNAVAILABLE',
  'STORE_FAILED',
  'METHOD_NOT_ALLOWED',
]);
export type MaintenanceErrorCode = z.infer<typeof maintenanceErrorCodeSchema>;

const strictObject = <T extends z.ZodRawShape>(shape: T) => z.object(shape).strict();
const safeInteger = z.number().int().refine(Number.isSafeInteger, 'must be a safe integer');
const count = safeInteger.refine((value) => value >= 0, 'must be >= 0');

export const maintenanceErrorResponseSchema = strictObject({
  contractVersion: z.literal(STATS_CONTRACT_VERSION),
  status: z.literal('error'),
  error: strictObject({
    code: maintenanceErrorCodeSchema,
    message: z.string().min(1),
    retryable: z.boolean(),
  }),
});
export type MaintenanceErrorResponse = z.infer<typeof maintenanceErrorResponseSchema>;

export const maintenanceSuccessResponseSchema = strictObject({
  contractVersion: z.literal(STATS_CONTRACT_VERSION),
  status: z.literal('ok'),
  vacuum: z.enum(['done', 'skipped-clean']),
  checkpoint: z.enum(['merged', 'busy', 'failed']),
  optimize: z.enum(['done', 'failed']),
  beforeBytes: count,
  afterBytes: count,
  // 如实可负：VACUUM 后文件反而变大时按实测上报，不钳为零。
  freedBytes: safeInteger,
  freedPages: count,
  durationMs: count,
});
export type MaintenanceSuccessResponse = z.infer<typeof maintenanceSuccessResponseSchema>;

const maintenanceRequestSchema = strictObject({
  contractVersion: z.literal(STATS_CONTRACT_VERSION),
});

/** 存储失败码 → 宿主分型映射（规格映射表逐码；未列码一律 STORE_FAILED）。 */
const STORE_CODE_MAP: Readonly<Record<StoreFailureCode, { code: MaintenanceErrorCode; retryable: boolean }>> = {
  busy: { code: 'STORE_BUSY', retryable: true },
  'disk-full': { code: 'STORE_DISK_FULL', retryable: false },
  readonly: { code: 'STORE_UNAVAILABLE', retryable: false },
  'schema-newer': { code: 'STORE_UNAVAILABLE', retryable: false },
  corrupt: { code: 'STORE_UNAVAILABLE', retryable: false },
  'worker-exited': { code: 'STORE_UNAVAILABLE', retryable: true },
  closed: { code: 'STORE_UNAVAILABLE', retryable: true },
  unavailable: { code: 'STORE_UNAVAILABLE', retryable: true },
  'network-path': { code: 'STORE_FAILED', retryable: false },
  'invalid-request': { code: 'STORE_FAILED', retryable: false },
  'lease-lost': { code: 'STORE_FAILED', retryable: false },
  'base-changed': { code: 'STORE_FAILED', retryable: false },
  'stale-read-model': { code: 'STORE_FAILED', retryable: false },
};

function errorResponse(status: number, code: MaintenanceErrorCode, message: string, retryable: boolean): Response {
  const payload = {
    contractVersion: STATS_CONTRACT_VERSION,
    status: 'error' as const,
    error: { code, message, retryable },
  };
  // 运行时自检（与 settings 路由纪律对齐）：构造异常时回落一条恒合法的兜底
  // 错误，绝不把未校验形状发给 client。
  if (maintenanceErrorResponseSchema.safeParse(payload).success) {
    return jsonResponse(payload, status);
  }
  return jsonResponse({
    contractVersion: STATS_CONTRACT_VERSION,
    status: 'error',
    error: { code: 'STORE_FAILED', message: '维护响应构造异常', retryable: false },
  }, status);
}

function successResponse(payload: unknown): Response {
  const checked = maintenanceSuccessResponseSchema.safeParse(payload);
  if (checked.success) return jsonResponse(checked.data);
  return errorResponse(409, 'STORE_FAILED', '维护响应构造异常', false);
}

function storeFailureResponse(error: unknown): Response {
  const detail = error instanceof Error && error.message.length > 0 ? error.message : 'unknown error';
  if (error instanceof StoreFailureError) {
    const mapped = STORE_CODE_MAP[error.code];
    return errorResponse(409, mapped.code, detail, mapped.retryable);
  }
  return errorResponse(409, 'STORE_FAILED', detail, false);
}

/**
 * 注册维护路由并返回 disposer；Connection fetch 面缺失时返回 undefined，
 * 与 stats/settings 路由同规。单飞检查-置位在请求体校验后的同一同步段
 * 完成（其间零 await），并发第二发恒得 409 MAINTENANCE_IN_PROGRESS。
 * 客户端中止不取消已下发的维护：工作在存储层跑到结算，路由只放弃回执。
 */
export async function registerMaintenanceRoute(
  ctx: unknown,
  deps: MaintenanceRouteDeps,
): Promise<(() => Promise<void>) | undefined> {
  const host = ctx as StatsRouteContextLike | null | undefined;
  const fetchService = host?.connection?.fetch;
  const register = fetchService?.register;
  if (typeof register !== 'function') return undefined;

  let closed = false;
  /** 单飞标记：在途维护的 promise 本体（检查-置位同属一个同步段）。 */
  let activeWork: Promise<MaintenanceResult> | undefined;
  /** 在途维护登记：dispose 时有界等待其收敛（与 settings 路由 drain 同形）。 */
  const inFlightWork = new Set<Promise<MaintenanceResult>>();

  const route: StatsFetchRouteLike = {
    path: MAINTENANCE_ROUTE_PATH,
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request: Request): Promise<Response> {
      if (request.method !== 'POST') {
        return errorResponse(405, 'METHOD_NOT_ALLOWED', '仅支持 POST', false);
      }
      if (closed) {
        return errorResponse(409, 'STORE_UNAVAILABLE', '插件正在关闭', false);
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
        return errorResponse(409, 'STORE_UNAVAILABLE', '插件正在关闭', false);
      }
      const parsed = maintenanceRequestSchema.safeParse(body);
      if (!parsed.success) {
        return errorResponse(
          400, 'INVALID_REQUEST',
          '请求体不合法：需要严格的 {contractVersion: 1}',
          false,
        );
      }
      // —— 单飞同步段：自此至置位完成不得出现 await ——
      if (activeWork !== undefined) {
        return errorResponse(409, 'MAINTENANCE_IN_PROGRESS', '维护正在执行中', true);
      }
      // async 包裹使入口同步抛错也落入同一条 rejected promise 路径。
      const work = (async () => deps.runMaintenance())();
      activeWork = work;
      inFlightWork.add(work);
      // —— 同步段结束 ——
      try {
        const result = await work;
        if (request.signal?.aborted) return abortedResponse();
        return successResponse({
          contractVersion: STATS_CONTRACT_VERSION,
          status: 'ok',
          ...result,
        });
      } catch (error) {
        if (isAbort(error, request.signal)) return abortedResponse();
        return storeFailureResponse(error);
      } finally {
        inFlightWork.delete(work);
        if (activeWork === work) activeWork = undefined;
      }
    },
  };

  const offRoute = register.call(fetchService, route);
  return memoizedDisposer(async () => {
    closed = true;
    if (typeof offRoute === 'function') {
      try { await offRoute(); } catch { /* 宿主已卸载时忽略清理错误 */ }
    }
    // 等在途维护收敛后才算卸载完成（缺省 60000ms 单独量级）：超时被终止时
    // 库一致、维护记录不误记由存储层与关闭序列保证（存储关闭在其后）。
    await drainInFlight(inFlightWork, deps.drainMs ?? 60_000);
  });
}
