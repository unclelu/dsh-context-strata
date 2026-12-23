import { Worker } from 'node:worker_threads';
import { StoreFailureError, isStoreFailure } from './worker-protocol.js';
import type { MaintenanceResult, StoreFailure, StoreRequest, WorkerReply } from './worker-protocol.js';

type Pending = {
  resolve: (value: unknown) => void;
  reject: (error: StoreFailureError) => void;
};

type FailureWithCode = StoreFailure & { code: StoreFailure['code'] };

export type StoreOpenOptions = {
  dbPath: string;
  readWorkers?: number;
  workerUrl?: URL;
  /** How often each read connection checks SQLite's connection-local data_version. */
  readWatchIntervalMs?: number;
};

const defaultWorkerUrl = new URL('./workers/runtime.mjs', import.meta.url);

function abortError(): DOMException {
  return new DOMException('The operation was aborted', 'AbortError');
}

export function assertLocalStorePath(dbPath: string): void {
  if (!dbPath.trim() || dbPath.includes('\0')) {
    throw new StoreFailureError({ code: 'invalid-request', retryable: false, detail: '库路径为空或含非法字符' });
  }
  if (/^(\\\\|\/\/)/.test(dbPath) || /^[a-zA-Z]:\\\\/.test(dbPath)) {
    throw new StoreFailureError({ code: 'network-path', retryable: false, detail: '不支持网络或设备命名空间路径' });
  }
}

class WorkerBroker {
  readonly #worker: Worker;
  readonly #pending = new Map<number, Pending>();
  #nextId = 1;
  #closed = false;
  #terminating: Promise<void> | undefined;
  readonly #dataVersionListeners = new Set<() => void>();
  #onAbortedIdle: (() => void) | undefined;

  static async open(
    dbPath: string,
    mode: 'write' | 'read',
    workerUrl: URL,
    readWatchIntervalMs?: number,
  ): Promise<WorkerBroker> {
    const worker = new Worker(workerUrl, {
      workerData: {
        dbPath,
        mode,
        ...(mode === 'read' && readWatchIntervalMs !== undefined ? { readWatchIntervalMs } : {}),
      },
    });
    const broker = new WorkerBroker(worker);
    await broker.#waitReady(worker);
    return broker;
  }

  private constructor(worker: Worker) {
    this.#worker = worker;
    worker.on('message', (message: WorkerReply) => this.#onMessage(message));
    worker.on('error', (error) => this.#onWorkerGone({
      code: 'worker-exited', retryable: true, detail: error instanceof Error ? error.message : String(error),
    }));
    worker.on('exit', () => this.#onWorkerGone({
      code: 'worker-exited', retryable: true, detail: 'Worker 已退出',
    }));
  }

  #waitReady(worker: Worker): Promise<void> {
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        worker.off('message', onMessage);
        worker.off('error', onError);
        worker.off('exit', onExit);
      };
      const onMessage = (message: WorkerReply) => {
        if (message.kind === 'ready') {
          cleanup();
          resolve();
        } else if (message.kind === 'fatal') {
          cleanup();
          void worker.terminate();
          reject(new StoreFailureError(message.error));
        }
      };
      const onError = (error: Error) => {
        cleanup();
        reject(new StoreFailureError({ code: 'worker-exited', retryable: true, detail: error.message }));
      };
      const onExit = (code: number) => {
        cleanup();
        reject(new StoreFailureError({ code: 'worker-exited', retryable: true, detail: `Worker 启动时退出 (${code})` }));
      };
      worker.on('message', onMessage);
      worker.on('error', onError);
      worker.on('exit', onExit);
    });
  }

  #onMessage(message: WorkerReply): void {
    if (message.kind === 'data-version') {
      for (const listener of [...this.#dataVersionListeners]) {
        try { listener(); } catch { /* observers are advisory */ }
      }
      return;
    }
    if (message.kind !== 'reply') return;
    const pending = this.#pending.get(message.id);
    if (!pending) return;
    this.#pending.delete(message.id);
    if (message.ok) pending.resolve(message.value);
    else pending.reject(new StoreFailureError(message.error));
  }

  #failAll(failure: FailureWithCode): void {
    for (const [id, pending] of this.#pending) {
      this.#pending.delete(id);
      pending.reject(new StoreFailureError(failure));
    }
  }

  /**
   * An unexpected error/exit leaves no Worker to answer postMessage. Close the
   * broker so later requests fail immediately instead of becoming untracked
   * pending Promises. Intentional shutdown owns its own failure code and is
   * already marked closed/terminating before the Worker exits.
   */
  #onWorkerGone(failure: FailureWithCode): void {
    if (this.#closed || this.#terminating) return;
    this.#closed = true;
    this.#failAll(failure);
    // An 'error' event does not by itself guarantee that the thread exits.
    void this.#worker.terminate().catch(() => undefined);
  }

  onDataVersion(listener: () => void): void {
    this.#dataVersionListeners.add(listener);
  }

  /**
   * Called after an aborted request leaves this broker with no other pending
   * work. The synchronous SQLite call may still be running in the Worker, so
   * the owner can retire this connection and open a fresh one.
   */
  onAbortedIdle(listener: () => void): void {
    this.#onAbortedIdle = listener;
  }

  request<T>(request: StoreRequest, signal?: AbortSignal): Promise<T> {
    if (this.#closed || this.#terminating) {
      return Promise.reject(new StoreFailureError({ code: 'closed', retryable: false, detail: '存储已关闭' }));
    }
    if (signal?.aborted) return Promise.reject(abortError());
    const id = this.#nextId++;
    return new Promise<T>((resolve, reject) => {
      const finish = (fn: () => void) => {
        signal?.removeEventListener('abort', onAbort);
        fn();
      };
      const onAbort = () => {
        if (!this.#pending.delete(id)) return;
        reject(abortError());
        if (this.#pending.size === 0) {
          try { this.#onAbortedIdle?.(); } catch { /* replacement is best effort */ }
        }
      };
      this.#pending.set(id, {
        resolve: (value) => finish(() => resolve(value as T)),
        reject: (error) => finish(() => reject(error)),
      });
      signal?.addEventListener('abort', onAbort, { once: true });
      this.#worker.postMessage({ kind: 'request', id, request });
    });
  }

  async close(timeoutMs = 2_000): Promise<void> {
    if (this.#closed) return;
    try {
      await new Promise<void>((resolve, reject) => {
        const id = this.#nextId++;
        const timer = setTimeout(() => {
          if (!this.#pending.delete(id)) return;
          reject(new Error(`Worker 关闭超时 (${timeoutMs}ms)`));
        }, Math.max(1, timeoutMs));
        timer.unref?.();
        this.#pending.set(id, {
          resolve: () => { clearTimeout(timer); resolve(); },
          reject: (error) => { clearTimeout(timer); reject(error); },
        });
        this.#worker.postMessage({ kind: 'close', id });
      });
    } catch {
      // A dead worker has no live connection to close.
    }
    this.#closed = true;
    await this.#terminate();
  }

  async terminate(): Promise<void> {
    this.#closed = true;
    await this.#terminate();
  }

  async #terminate(): Promise<void> {
    if (!this.#terminating) {
      this.#terminating = this.#worker.terminate().then(() => undefined);
    }
    await this.#terminating;
    this.#failAll({ code: 'closed', retryable: true, detail: 'Worker 已终止' });
  }

  get alive(): boolean {
    return !this.#closed && !this.#terminating;
  }
}

export class StoreClient {
  readonly #writer: WorkerBroker;
  readonly #readers: WorkerBroker[];
  readonly #spawnReader: (() => Promise<WorkerBroker>) | undefined;
  readonly #changeListeners = new Set<() => void>();
  readonly #retiring = new Set<Promise<void>>();
  #readerCursor = 0;
  #readersEnabled = true;
  #closed = false;
  #maintenanceInFlight: Promise<MaintenanceResult> | undefined;

  constructor(
    writer: WorkerBroker,
    readers: WorkerBroker[],
    spawnReader?: () => Promise<WorkerBroker>,
  ) {
    this.#writer = writer;
    this.#readers = readers;
    this.#spawnReader = spawnReader;
    for (const reader of readers) {
      this.#attachReader(reader);
    }
  }

  #attachReader(reader: WorkerBroker): void {
    reader.onDataVersion(() => this.#notifyChanged());
    if (this.#spawnReader) reader.onAbortedIdle(() => { this.#replaceReader(reader); });
  }

  /**
   * A synchronous SQLite call cannot observe AbortSignal inside its Worker.
   * Once an aborted request was the only pending work on its reader, stop that
   * Worker and open a replacement; queued concurrent requests keep the old
   * reader alive so none of them is discarded.
   */
  #replaceReader(reader: WorkerBroker): void {
    if (!this.#spawnReader || this.#closed || !this.#readersEnabled) return;
    const index = this.#readers.indexOf(reader);
    if (index < 0) return;
    this.#readers.splice(index, 1);
    const task = this.#retireAndReplace(reader).catch(() => undefined);
    this.#retiring.add(task);
    void task.finally(() => { this.#retiring.delete(task); });
  }

  async #retireAndReplace(reader: WorkerBroker): Promise<void> {
    try { await reader.terminate(); } catch { /* the stuck Worker is being discarded */ }
    if (this.#closed || !this.#readersEnabled || !this.#spawnReader) return;
    let fresh: WorkerBroker;
    try {
      fresh = await this.#spawnReader();
    } catch {
      // A failed replacement leaves the remaining pool intact. Reads fail
      // fast with worker-exited (retryable), matching any other lost reader.
      return;
    }
    if (this.#closed || !this.#readersEnabled) {
      await fresh.terminate().catch(() => undefined);
      return;
    }
    this.#attachReader(fresh);
    this.#readers.push(fresh);
  }

  #notifyChanged(): void {
    if (this.#closed) return;
    for (const listener of [...this.#changeListeners]) {
      try { listener(); } catch { /* invalidation observers never break reads */ }
    }
  }

  /**
   * Subscribe to "another connection may have committed" hints observed by
   * read Workers through PRAGMA data_version. No revision, row or fact is
   * carried: consumers must re-read a snapshot to obtain any number.
   */
  watchChanges(listener: () => void): () => void {
    if (this.#closed) return () => {};
    this.#changeListeners.add(listener);
    return () => { this.#changeListeners.delete(listener); };
  }

  write<T>(request: StoreRequest): Promise<T> {
    if (this.#closed) {
      return Promise.reject(new StoreFailureError({ code: 'closed', retryable: false, detail: '存储已关闭' }));
    }
    return this.#writer.request<T>(request);
  }

  runMaintenance(): Promise<MaintenanceResult> {
    // 本进程单飞兜底（路由层另有 409 单飞）：直调并发两发共享同一遍维护，
    // 不在写 Worker 串行跑第二遍空转 VACUUM。
    if (this.#maintenanceInFlight) return this.#maintenanceInFlight;
    const work = this.write<MaintenanceResult>({ op: 'maintenance' });
    this.#maintenanceInFlight = work;
    const clear = (): void => {
      if (this.#maintenanceInFlight === work) this.#maintenanceInFlight = undefined;
    };
    work.then(clear, clear);
    return work;
  }

  read<T>(request: StoreRequest, options: { signal?: AbortSignal } = {}): Promise<T> {
    if (this.#closed) {
      return Promise.reject(new StoreFailureError({ code: 'closed', retryable: false, detail: '存储已关闭' }));
    }
    if (options.signal?.aborted) return Promise.reject(abortError());
    const readers = this.#readers.filter((reader) => reader.alive);
    if (readers.length === 0) {
      return Promise.reject(new StoreFailureError({ code: 'worker-exited', retryable: true, detail: '没有可用的读取 Worker' }));
    }
    const reader = readers[this.#readerCursor++ % readers.length]!;
    return reader.request<T>(request, options.signal);
  }

  async terminateWriter(): Promise<void> {
    await this.#writer.terminate();
  }

  /** Terminates all read-only workers; the writer worker stays available. */
  async terminateReaders(): Promise<void> {
    this.#readersEnabled = false;
    await Promise.all(this.#readers.map((reader) => reader.terminate()));
    await Promise.all([...this.#retiring]);
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#readersEnabled = false;
    this.#changeListeners.clear();
    await Promise.all([
      this.#writer.close(),
      ...this.#readers.map((reader) => reader.close()),
      ...this.#retiring,
    ]);
  }
}

export async function openStore(options: StoreOpenOptions): Promise<StoreClient> {
  assertLocalStorePath(options.dbPath);
  const workerUrl = options.workerUrl ?? defaultWorkerUrl;
  const writer = await WorkerBroker.open(options.dbPath, 'write', workerUrl);
  const readers: WorkerBroker[] = [];
  try {
    const count = Math.max(1, Math.min(options.readWorkers ?? 2, 8));
    const watchMs = Math.max(5, Math.min(options.readWatchIntervalMs ?? 100, 60_000));
    for (let i = 0; i < count; i++) {
      readers.push(await WorkerBroker.open(options.dbPath, 'read', workerUrl, watchMs));
    }
    return new StoreClient(writer, readers, () => WorkerBroker.open(options.dbPath, 'read', workerUrl, watchMs));
  } catch (error) {
    await Promise.allSettled([writer.close(), ...readers.map((reader) => reader.close())]);
    throw error;
  }
}

export { StoreFailureError, isStoreFailure };
export type { StoreFailure };
