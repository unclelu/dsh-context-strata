/**
 * 插件自有统计 Connection Fetch 路由：POST 只读统计快照，GET 推送失效
 * 版本。鉴权由 rc.4 宿主 exact route 的 owner 门完成；本层不读取会话
 * 投影/heal，也不要求当前 sessionId。请求中止传播到读服务或 SSE 流。
 */
import {
  STATS_CONTRACT_VERSION,
  statsFactsResponseRequiredSchema,
  statsPageResponseRequiredSchema,
  statsSessionsResponseRequiredSchema,
  type StatsWireResponse,
} from '../contract/stats-schema.js';
import {
  STATS_EVENTS_ROUTE_PATH,
  createStatsEventStream,
  type StatsInvalidationHub,
} from './stats-events.js';
import type { StatsReadOptions } from '../stats/read-service.js';
import {
  abortedResponse,
  drainInFlight,
  isAbort,
  jsonResponse,
  memoizedDisposer,
  type StatsFetchRouteLike,
  type StatsRouteContextLike,
} from './route-common.js';

export const STATS_ROUTE_PATH = '/api/context-strata/stats';
export { STATS_EVENTS_ROUTE_PATH };

export interface StatsReadSource {
  read(input: unknown, options?: StatsReadOptions): Promise<StatsWireResponse>;
}

export interface StatsRouteOptions {
  reader: StatsReadSource;
  hub: StatsInvalidationHub;
  heartbeatMs?: number;
  retryMs?: number;
  /** 关闭时在途统计读的等待上限；超时后仍在等待的读由 Worker 关闭收尾。 */
  drainMs?: number;
  /**
   * 压缩总开关实时读。与 readGrowthTokens 同进退：两 reader 皆在才给
   * page/sessions/facts 成功响应双注入 live 键并以双必填 schema 自检；
   * 任一缺省双双零注入、响应保持旧可选形态，供精简栈与旧宿主继续装配。
   */
  readCompressionEnabled?: () => boolean;
  /**
   * 提醒阈值实时读（归一域有限正数）。同进退不变量见 readCompressionEnabled：
   * 只配其一绝不单注入，误读组合由门控根除。
   */
  readGrowthTokens?: () => number;
}

function errorResponse(status: number, code: string, message: string, retryable: boolean): Response {
  return jsonResponse({
    contractVersion: STATS_CONTRACT_VERSION,
    status: 'error',
    error: { code, message, retryable },
  }, status);
}

function statsStatus(response: StatsWireResponse): number {
  if (response.status !== 'error') return 200;
  return response.error.code === 'invalid-request' ? 400 : 409;
}

/**
 * 给三类分页成功响应双注入 live 设置（总开关 + 阈值）并过必填自检；
 * 自检失败抛错走既有 503 错误路径。summary/error 响应不注入；任一
 * reader 缺省双双零注入（同进退），避免单键配双必填版的误读组合。
 */
function injectLiveSettings(
  response: StatsWireResponse,
  readCompressionEnabled: (() => boolean) | undefined,
  readGrowthTokens: (() => number) | undefined,
): StatsWireResponse {
  if (readCompressionEnabled === undefined || readGrowthTokens === undefined
    || response.status !== 'ok' || response.kind === 'summary') {
    return response;
  }
  const candidate = {
    ...response,
    compressionEnabled: readCompressionEnabled(),
    growthTokens: readGrowthTokens(),
  };
  const schema = response.kind === 'page'
    ? statsPageResponseRequiredSchema
    : response.kind === 'sessions'
      ? statsSessionsResponseRequiredSchema
      : statsFactsResponseRequiredSchema;
  const parsed = schema.safeParse(candidate);
  if (!parsed.success) {
    throw new Error(`statistics ${response.kind} response failed required contract validation`);
  }
  return parsed.data as StatsWireResponse;
}

/**
 * 不把 HTTP 响应的结束押在读者一定响应取消上：即使底层读漏传信号或仍
 * 在等待，已取消的请求也立即按中止收尾；底层读本身仍由关闭预算约束。
 */
function awaitAbortable<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return work;
  if (signal.aborted) return Promise.reject(new DOMException('aborted', 'AbortError'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new DOMException('aborted', 'AbortError'));
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value); },
      (error) => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

/**
 * 注册两个精确路由并返回总 disposer；能力缺失时返回 undefined，供精简
 * 栈与既有工具面测试继续装配。两个路由要么都装上，要么回滚前者。
 */
export async function registerStatsRoutes(
  ctx: unknown,
  options: StatsRouteOptions,
): Promise<(() => Promise<void>) | undefined> {
  const host = ctx as StatsRouteContextLike | null | undefined;
  const fetchService = host?.connection?.fetch;
  const register = fetchService?.register;
  if (typeof register !== 'function') return undefined;

  const { reader, hub } = options;
  // 路由生命周期控制器统一取消在途读与长连接；请求自身的 signal
  //（客户端断开/宿主取消）同样传播到读 Worker 或 SSE 流。
  const lifetime = new AbortController();
  const inFlightReads = new Set<Promise<unknown>>();
  let closed = false;

  const requestSignal = (request: Request): AbortSignal => {
    const own = request.signal;
    return own !== undefined
      ? AbortSignal.any([own, lifetime.signal])
      : lifetime.signal;
  };

  const statsRoute: StatsFetchRouteLike = {
    path: STATS_ROUTE_PATH,
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request: Request): Promise<Response> {
      if (request.method !== 'POST') {
        return errorResponse(405, 'METHOD_NOT_ALLOWED', '仅支持 POST', false);
      }
      if (closed) {
        return errorResponse(503, 'unavailable', '统计服务正在关闭', false);
      }
      const signal = requestSignal(request);
      if (signal?.aborted) return abortedResponse();
      let body: unknown;
      try {
        body = await request.json();
      } catch (error) {
        if (isAbort(error, signal)) return abortedResponse();
        return errorResponse(400, 'INVALID_REQUEST', '请求体必须是合法 JSON', false);
      }
      if (signal?.aborted) return abortedResponse();
      if (closed) {
        return errorResponse(503, 'unavailable', '统计服务正在关闭', false);
      }
      const read = Promise.resolve().then(() => reader.read(body, { signal }));
      inFlightReads.add(read);
      try {
        const response = await awaitAbortable(read, signal);
        if (signal?.aborted) return abortedResponse();
        const out = injectLiveSettings(
          response, options.readCompressionEnabled, options.readGrowthTokens,
        );
        return jsonResponse(out, statsStatus(out));
      } catch (error) {
        if (isAbort(error, signal)) return abortedResponse();
        const message = error instanceof Error && error.message.length > 0
          ? error.message
          : 'statistics read failed';
        return jsonResponse({
          contractVersion: STATS_CONTRACT_VERSION,
          status: 'error',
          error: { code: 'unavailable', message, retryable: true },
        }, 503);
      } finally {
        inFlightReads.delete(read);
      }
    },
  };

  const eventsRoute: StatsFetchRouteLike = {
    path: STATS_EVENTS_ROUTE_PATH,
    methods: ['GET'],
    requestBody: 'buffered',
    async fetch(request: Request): Promise<Response> {
      if (request.method !== 'GET') {
        return errorResponse(405, 'METHOD_NOT_ALLOWED', '仅支持 GET', false);
      }
      if (closed) {
        return errorResponse(503, 'unavailable', '统计服务正在关闭', false);
      }
      const signal = requestSignal(request);
      if (signal.aborted) return abortedResponse();
      const stream = createStatsEventStream(hub, {
        signal,
        ...(options.heartbeatMs !== undefined ? { heartbeatMs: options.heartbeatMs } : {}),
        ...(options.retryMs !== undefined ? { retryMs: options.retryMs } : {}),
      });
      return new Response(stream, {
        status: 200,
        headers: {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          'x-accel-buffering': 'no',
        },
      });
    },
  };

  const disposers: Array<() => unknown> = [];
  try {
    const offStats = register.call(fetchService, statsRoute);
    if (typeof offStats === 'function') disposers.push(offStats);
    const offEvents = register.call(fetchService, eventsRoute);
    if (typeof offEvents === 'function') disposers.push(offEvents);
  } catch (error) {
    for (const off of disposers.reverse()) {
      try { await off(); } catch { /* 注册失败时尽量回滚已装路由 */ }
    }
    throw error;
  }
  return memoizedDisposer(async () => {
    // 先拒新工作（路由卸载后宿主不再投递，closed 防护已取出但尚未读的
    // 请求），再中止在途读/关闭订阅流，最后等待有界的读结算。
    closed = true;
    for (const off of disposers.splice(0).reverse()) {
      try { await off(); } catch { /* 宿主已卸载时忽略清理错误 */ }
    }
    lifetime.abort();
    hub.close();
    await drainInFlight(inFlightReads, options.drainMs ?? 1000);
  });
}
