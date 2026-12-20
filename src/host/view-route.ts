/**
 * 压缩页签按需读取的 Connection Fetch 路由（仅插件自有只读端点）：
 * 经 rc.4 公开扩展面 `ctx.connection.fetch.register` 挂到宿主共享 API 通道，
 * 由宿主按物理传输完成信任/鉴权（仅 owner Peer 可达）。handler 先等待既有
 * 单飞 heal，再由 adapter 返回完整 ready 视图或明确 pending/error；不修改
 * 宿主投影帧，也不参与客户端投影推送。
 */
import type { HostAdapter, CompressionViewReadResult } from './adapter.js';

export const COMPRESSION_VIEW_ROUTE_PATH = '/api/context-strata/view';

/** rc.4 ConnectionFetchRoute 的结构面（本包不新增 connection 依赖）。 */
export interface ConnectionFetchRouteLike {
  readonly path: string;
  readonly methods: readonly ('GET' | 'HEAD' | 'POST')[];
  readonly requestBody: 'buffered' | 'streaming';
  fetch(request: Request): Promise<Response>;
}

/** 安装面只需要这两个可探测服务面（测试 fake ctx 可缺省）。 */
export interface ViewRouteContextLike {
  connection?: {
    fetch?: {
      register?: (route: ConnectionFetchRouteLike) => (() => unknown);
    };
  };
  sessions?: {
    get?: (id: unknown) => unknown;
  };
}

type ViewReadSource = Pick<HostAdapter, 'readCompressionView'>;

const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
} as const;

function jsonResponse(
  payload: unknown,
  status = 200,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...JSON_HEADERS, ...extraHeaders },
  });
}

function errorResponse(
  status: number,
  code: string,
  message: string,
  retryable: boolean,
  extraHeaders?: Record<string, string>,
): Response {
  return jsonResponse(
    { status: 'error', error: { code, message, retryable } },
    status,
    extraHeaders,
  );
}

/**
 * 注册精确 POST 路由；能力缺失时返回 undefined（不注册、不抛错，供精简栈
 * 与既有工具面测试继续装配）。返回 disposer 并接入 installStrata cleanups。
 */
export function registerCompressionViewRoute(
  ctx: unknown,
  adapter: ViewReadSource,
): (() => unknown) | undefined {
  const host = ctx as ViewRouteContextLike | null | undefined;
  const connection = host?.connection;
  const fetchService = connection?.fetch;
  const register = fetchService?.register;
  const sessions = host?.sessions;
  if (typeof register !== 'function' || typeof sessions?.get !== 'function') return undefined;

  const readSession = (id: unknown): unknown => sessions.get!(id);

  const route: ConnectionFetchRouteLike = {
    path: COMPRESSION_VIEW_ROUTE_PATH,
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request: Request): Promise<Response> {
      if (request.method !== 'POST') {
        return errorResponse(405, 'METHOD_NOT_ALLOWED', '仅支持 POST', false, { allow: 'POST' });
      }
      let body: unknown;
      try {
        body = await request.json();
      } catch {
        return errorResponse(400, 'INVALID_REQUEST', '请求体必须是包含 sessionId 的 JSON 对象', false);
      }
      const sessionId = (
        body !== null && typeof body === 'object' && !Array.isArray(body)
          ? (body as { sessionId?: unknown }).sessionId
          : undefined
      );
      if (typeof sessionId !== 'string' || sessionId.length === 0) {
        return errorResponse(400, 'INVALID_REQUEST', '请求体必须是包含 sessionId 的 JSON 对象', false);
      }
      try {
        const session = readSession(sessionId);
        if (session === undefined || session === null) {
          return errorResponse(404, 'SESSION_NOT_FOUND', '会话不存在或尚未打开，请重试', true);
        }
        const result: CompressionViewReadResult = await adapter.readCompressionView(session as never);
        if (result.status === 'ready') return jsonResponse({ status: 'ready', view: result.view });
        if (result.status === 'pending') return jsonResponse({ status: 'pending' });
        if (result.status === 'error') {
          return errorResponse(503, result.code, result.message, result.retryable);
        }
        throw new Error('unexpected compression view read result');
      } catch {
        return errorResponse(503, 'VIEW_READ_FAILED', '压缩视图读取失败，请重试', true);
      }
    },
  };

  const cleanup = register.call(fetchService, route);
  return typeof cleanup === 'function' ? cleanup : undefined;
}
