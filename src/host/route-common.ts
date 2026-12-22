/**
 * 两自有 Connection Fetch 路由（stats/settings）的共享件单源：
 * 路由结构面、JSON/中止响应助手、在途工作有界 drain 与一次性 disposer。
 *
 * 不合并项（刻意保留各路由本地）：`errorResponse` 两路由校验纪律不同——
 * stats 直发构造体，settings 构造后过 schema 自检、异常回落恒合法兜底；
 * 强并会把自检纪律泄漏到 stats 或被其绕过。stats 独有的关闭序
 * （`lifetime.abort()` + `hub.close()`）同样留 stats-route，不进本文件。
 */

/** rc.4 ConnectionFetchRoute 的结构面（本包不新增 connection 依赖）。 */
export interface StatsFetchRouteLike {
  readonly path: string;
  readonly methods: readonly ('GET' | 'HEAD' | 'POST')[];
  readonly requestBody: 'buffered' | 'streaming';
  fetch(request: Request): Promise<Response>;
}

/** 安装面只需要这个可探测服务面（测试 fake ctx 可缺省）。 */
export interface StatsRouteContextLike {
  connection?: {
    fetch?: {
      register?: (route: StatsFetchRouteLike) => (() => unknown);
    };
  };
}

const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
} as const;

export function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: JSON_HEADERS });
}

export function abortedResponse(): Response {
  return new Response(null, { status: 499, headers: { 'cache-control': 'no-store' } });
}

export function isAbort(error: unknown, signal?: AbortSignal): boolean {
  return signal?.aborted === true
    || (error instanceof DOMException && error.name === 'AbortError')
    || (error instanceof Error && error.name === 'AbortError');
}

/**
 * 有界等待在途工作结算（两路由 drain 同形）：空集立即返回；
 * `drainMs` 按 [1, 60000] 钳制（调用点传缺省值，两路由同口径）。
 * 超时不抛错——在途工作由后续关闭收尾。
 */
export async function drainInFlight<T>(
  inFlight: ReadonlySet<Promise<T>>,
  drainMs: number,
): Promise<void> {
  if (inFlight.size === 0) return;
  const boundedMs = Math.max(1, Math.min(drainMs, 60_000));
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.allSettled([...inFlight]),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, boundedMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * 一次性 disposer 包装（两路由同形）：首次调用启动卸载体，
 * 并发/重复调用等待同一进程；卸载体抛错按原样传播给首次调用方。
 */
export function memoizedDisposer(dispose: () => Promise<void>): () => Promise<void> {
  let disposing: Promise<void> | undefined;
  return async () => {
    disposing ??= dispose();
    await disposing;
  };
}
