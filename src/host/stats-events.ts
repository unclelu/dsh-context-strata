/**
 * 统计失效事件只传递一个单调递增的失效版本：没有 revision、计数或行。
 * 消费方收到事件后重新读取统计快照；漏事件只意味着多一次重读，不会
 * 让客户端从事件推算任何数字。
 */
export const STATS_EVENTS_ROUTE_PATH = '/api/context-strata/stats/events';

export type StatsInvalidation = Readonly<{ version: number }>;

export interface StatsInvalidationClient {
  notify(): void;
  close(): void;
}

/** 进程内失效广播器；订阅与清理都由同一个集合管理。 */
export class StatsInvalidationHub {
  #version = 0;
  #closed = false;
  readonly #clients = new Set<StatsInvalidationClient>();

  get version(): number {
    return this.#version;
  }

  get subscriberCount(): number {
    return this.#clients.size;
  }

  get closed(): boolean {
    return this.#closed;
  }

  subscribe(client: StatsInvalidationClient): () => void {
    if (this.#closed) return () => {};
    this.#clients.add(client);
    return () => { this.#clients.delete(client); };
  }

  /** 每次提示只递增失效版本；不接收也不转发任何业务数据。 */
  invalidate(): number {
    if (this.#closed) return this.#version;
    this.#version += 1;
    for (const client of [...this.#clients]) {
      try { client.notify(); } catch { /* 单个订阅者失败不影响其余订阅者 */ }
    }
    return this.#version;
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const client of [...this.#clients]) {
      try { client.close(); } catch { /* 关闭继续清理其余订阅者 */ }
    }
    this.#clients.clear();
  }
}

export type StatsEventStreamOptions = {
  signal?: AbortSignal;
  /** SSE comment keepalive interval; no business data is sent here. */
  heartbeatMs?: number;
  /** SSE retry hint for clients after a disconnect. */
  retryMs?: number;
};

const encoder = new TextEncoder();

export function formatStatsInvalidation(version: number): string {
  return `id: ${version}\nevent: invalidated\ndata: ${JSON.stringify({ version })}\n\n`;
}

/**
 * 生成可真实逐块写出的 SSE 流。首帧给出当前失效版本，之后只推送更高
 * 版本；abort、取消或 hub 关闭都会释放定时器与订阅。
 */
export function createStatsEventStream(
  hub: StatsInvalidationHub,
  options: StatsEventStreamOptions = {},
): ReadableStream<Uint8Array> {
  const signal = options.signal;
  const heartbeatMs = Math.max(10, Math.min(options.heartbeatMs ?? 15_000, 3_600_000));
  const retryMs = Math.max(10, Math.min(options.retryMs ?? 3_000, 3_600_000));
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | undefined;
  let unsubscribe: (() => void) | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let closed = false;

  const cleanup = () => {
    if (timer !== undefined) clearInterval(timer);
    timer = undefined;
    unsubscribe?.();
    unsubscribe = undefined;
    signal?.removeEventListener('abort', onAbort);
  };
  const onAbort = () => end();
  const end = () => {
    if (closed) return;
    closed = true;
    cleanup();
    try { controllerRef?.close(); } catch { /* already cancelled by the consumer */ }
  };

  return new ReadableStream<Uint8Array>({
    start(controller) {
      controllerRef = controller;
      const write = (text: string) => {
        if (closed) return;
        try { controller.enqueue(encoder.encode(text)); }
        catch { end(); }
      };
      const notify = () => {
        if (closed) return;
        write(formatStatsInvalidation(hub.version));
      };
      if (hub.closed || signal?.aborted) {
        closed = true;
        try { controller.close(); } catch { /* stream already gone */ }
        return;
      }
      unsubscribe = hub.subscribe({ notify, close: end });
      signal?.addEventListener('abort', onAbort, { once: true });
      write(`retry: ${retryMs}\n\n`);
      // 首帧只是同步版本，不是一次事实推送；重复连接由 version 去重。
      notify();
      timer = setInterval(() => write(': keepalive\n\n'), heartbeatMs);
      timer.unref?.();
    },
    cancel() {
      closed = true;
      cleanup();
    },
  });
}
