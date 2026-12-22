/**
 * Per-agent durable anchor write permits.
 *
 * A permit is synchronously attached to the host-owned agent scope. It reads
 * at most once, accepts newer snapshots while waiting for the single writer,
 * and seals on scope release: no new saves, no timers, only requests already
 * accepted by this permit may still settle. Worker requests are serialized
 * across permits so an older in-flight value can never overtake a newer one.
 *
 * This module stays in host/ on purpose: a permit's lifecycle is bound to the
 * host-owned agent scope (attached synchronously, sealed on scope release),
 * so it is a genuine host surface rather than pure codec logic — unlike the
 * snapshot codec in core/anchor-snapshot.ts and the one-shot legacy migration
 * files grouped under host/legacy/.
 */
import type { AnchorPersistence } from '../store/anchor-repository.js';
import type { SessionRuntime } from '../core/scheduler.js';
import { captureSnapshot, type PersistedAnchorSnapshot } from '../core/anchor-snapshot.js';

type TimerHandle = ReturnType<typeof setTimeout>;
export type AnchorAgentContext = {
  readonly ctx?: { effect?(fn: () => () => unknown): unknown };
};

export interface AnchorGatewayOptions {
  debounceMs?: number;
  retryDelayMs?: number;
  maxRetries?: number;
  now?: () => number;
  onWarn?: (message: string, error: unknown) => void;
  /** Volatile state cleanup, called only after this agent's permit is quiet. */
  onSealed?: (agent: object, sessionId: string) => void;
}

type Permit = {
  readonly agent: object;
  readonly sessionId: string;
  loadState: 'idle' | 'loading' | 'ready' | 'failed';
  loadPromise?: Promise<PersistedAnchorSnapshot | undefined>;
  sealed: boolean;
  sealPromise?: Promise<void>;
  resolveSeal?: () => void;
  latest?: PersistedAnchorSnapshot;
  attempt?: PersistedAnchorSnapshot;
  debounceTimer?: TimerHandle;
  retryTimer?: TimerHandle;
  retryAt: number;
  failures: number;
  handle?: AnchorHandle;
  readonly cleanupDone: Promise<void>;
};

export interface AnchorHandle {
  /** First (and only) load for this write-ownership cycle. */
  load(): Promise<PersistedAnchorSnapshot | undefined>;
  /** Synchronously accept or reject a save; never awaits the database. */
  save(runtime: SessionRuntime, options: { immediate: boolean }): void;
  /** Idempotent synchronous seal entry; resolves when accepted writes settle. */
  seal(): Promise<void>;
  readonly pendingCount: number;
  readonly inFlightCount: number;
  readonly sealed: boolean;
  readonly persistenceAllowed: boolean;
}

export class AnchorGateway {
  readonly #store: AnchorPersistence;
  readonly #debounceMs: number;
  readonly #retryDelayMs: number;
  readonly #maxRetries: number;
  readonly #now: () => number;
  readonly #onWarn: (message: string, error: unknown) => void;
  readonly #onSealed: ((agent: object, sessionId: string) => void) | undefined;
  readonly #agents = new WeakMap<object, Permit>();
  readonly #permits = new Set<Permit>();
  #pumping = false;
  #pumpAgain = false;
  #closed = false;

  constructor(store: AnchorPersistence, options: AnchorGatewayOptions = {}) {
    this.#store = store;
    this.#debounceMs = Math.max(0, options.debounceMs ?? 250);
    this.#retryDelayMs = Math.max(1, options.retryDelayMs ?? 50);
    this.#maxRetries = Math.max(0, options.maxRetries ?? 5);
    this.#now = options.now ?? (() => Date.now());
    this.#onWarn = options.onWarn ?? (() => undefined);
    this.#onSealed = options.onSealed;
  }

  /**
   * Obtain this agent's permit. The scope effect is registered synchronously,
   * before any asynchronous load can start. A throwing effect or closed
   * gateway grants no permit and therefore no runtime handoff or IO.
   */
  acquire(agent: AnchorAgentContext | undefined | null, sessionId: string): AnchorHandle | undefined {
    if (this.#closed || agent === undefined || agent === null || typeof agent !== 'object') return undefined;
    const existing = this.#agents.get(agent);
    if (existing !== undefined) {
      if (existing.sessionId !== sessionId) return undefined;
      if (existing.sealed) return undefined;
      return this.#handle(existing);
    }
    const effect = agent.ctx?.effect;
    if (typeof effect !== 'function') return undefined;
    const permit: Permit = {
      agent, sessionId, loadState: 'idle', sealed: false, retryAt: 0, failures: 0,
      cleanupDone: Promise.resolve(),
    };
    try {
      // The cleanup may run synchronously on a stopping scope; permit is in
      // scope and sealing is idempotent in that case.
      effect.call(agent.ctx, () => async () => this.#cleanup(permit));
    } catch (error) {
      this.#warn('register', error);
      return undefined;
    }
    if (this.#closed) {
      void this.#sealPermit(permit);
      return undefined;
    }
    this.#agents.set(agent, permit);
    this.#permits.add(permit);
    return this.#handle(permit);
  }

  sealAgent(agent: AnchorAgentContext): Promise<void> {
    const permit = typeof agent === 'object' && agent !== null ? this.#agents.get(agent) : undefined;
    return permit === undefined ? Promise.resolve() : this.#sealPermit(permit);
  }

  async sealAll(): Promise<void> {
    this.#closed = true;
    await Promise.all([...this.#permits].map((permit) => this.#sealPermit(permit)));
  }

  /** Explicit escape hatch for a writer that does not acknowledge replies. */
  async terminateWriter(): Promise<void> {
    await this.#store.terminateWriter?.();
    // A rejected in-flight request reschedules nothing after seal. Yield so
    // the pump can observe the rejection before callers close storage.
    await Promise.resolve();
  }

  #warn(stage: string, error: unknown): void {
    try { this.#onWarn(`anchor-gateway ${stage}`, error); } catch { /* diagnostics never break scheduling */ }
  }

  #handle(permit: Permit): AnchorHandle {
    if (permit.handle !== undefined) return permit.handle;
    const gateway = this;
    permit.handle = {
      load() { return gateway.#load(permit); },
      save(runtime, options) { gateway.#save(permit, runtime, options.immediate === true); },
      seal() { return gateway.#sealPermit(permit); },
      get pendingCount() { return (permit.latest === undefined ? 0 : 1) + (permit.attempt === undefined ? 0 : 1); },
      get inFlightCount() { return permit.attempt === undefined ? 0 : 1; },
      get sealed() { return permit.sealed; },
      get persistenceAllowed() { return permit.loadState === 'ready'; },
    };
    return permit.handle;
  }

  #load(permit: Permit): Promise<PersistedAnchorSnapshot | undefined> {
    if (permit.loadPromise !== undefined) return permit.loadPromise;
    if (permit.sealed || this.#closed) return Promise.resolve(undefined);
    permit.loadState = 'loading';
    const promise = (async () => {
      try {
        const snapshot = await this.#store.load(permit.sessionId);
        // A failed/unsafe read must not turn into a fresh calibration write.
        permit.loadState = permit.sealed ? 'failed' : 'ready';
        return snapshot;
      } catch (error) {
        permit.loadState = 'failed';
        this.#warn('load', error);
        return undefined;
      }
    })();
    permit.loadPromise = promise;
    return promise;
  }

  #save(permit: Permit, runtime: SessionRuntime, immediate: boolean): void {
    if (permit.sealed || permit.loadState !== 'ready') return;
    permit.latest = captureSnapshot(runtime, this.#now());
    if (immediate) {
      this.#cancelDebounce(permit);
      this.#kick();
      return;
    }
    if (permit.debounceTimer !== undefined) return;
    const timer = setTimeout(() => {
      permit.debounceTimer = undefined;
      this.#kick();
    }, this.#debounceMs);
    this.#unref(timer);
    permit.debounceTimer = timer;
  }

  #cancelDebounce(permit: Permit): void {
    if (permit.debounceTimer !== undefined) clearTimeout(permit.debounceTimer);
    permit.debounceTimer = undefined;
  }

  #cancelRetry(permit: Permit): void {
    if (permit.retryTimer !== undefined) clearTimeout(permit.retryTimer);
    permit.retryTimer = undefined;
    permit.retryAt = 0;
  }

  #unref(timer: TimerHandle): void {
    const unref = (timer as unknown as { unref?: () => void }).unref;
    if (typeof unref === 'function') { try { unref.call(timer); } catch { /* ignore */ } }
  }

  #sealPermit(permit: Permit): Promise<void> {
    if (permit.sealPromise !== undefined) return permit.sealPromise;
    permit.sealed = true;
    this.#cancelDebounce(permit);
    this.#cancelRetry(permit);
    permit.sealPromise = new Promise<void>((resolve) => { permit.resolveSeal = resolve; });
    if (permit.latest === undefined && permit.attempt === undefined) {
      permit.resolveSeal?.();
      permit.resolveSeal = undefined;
    } else {
      this.#kick();
    }
    return permit.sealPromise;
  }

  async #cleanup(permit: Permit): Promise<void> {
    await this.#sealPermit(permit);
    try { this.#onSealed?.(permit.agent, permit.sessionId); } catch (error) { this.#warn('cleanup', error); }
  }

  #settleIfQuiet(permit: Permit): void {
    if (permit.sealed && permit.attempt === undefined && permit.latest === undefined) {
      permit.resolveSeal?.();
      permit.resolveSeal = undefined;
      this.#permits.delete(permit);
    }
  }

  #kick(): void {
    if (this.#pumping) {
      this.#pumpAgain = true;
      return;
    }
    this.#pumping = true;
    this.#pumpAgain = false;
    void this.#pump().finally(() => {
      this.#pumping = false;
      if (this.#pumpAgain) {
        this.#pumpAgain = false;
        this.#kick();
      }
    });
  }

  async #pump(): Promise<void> {
    for (;;) {
      const now = this.#now();
      let selected: Permit | undefined;
      for (const permit of this.#permits) {
        if (permit.attempt !== undefined || permit.latest === undefined || permit.loadState !== 'ready') continue;
        if (!permit.sealed && permit.retryAt > now) continue;
        selected = permit;
        break;
      }
      if (selected === undefined) return;
      const permit = selected;
      const snapshot = permit.latest;
      permit.latest = undefined;
      permit.attempt = snapshot;
      let error: unknown;
      try {
        await this.#store.save(permit.sessionId, snapshot!);
      } catch (caught) {
        error = caught;
        this.#warn('write', caught);
      }
      permit.attempt = undefined;
      if (error === undefined) {
        permit.failures = 0;
        this.#cancelRetry(permit);
      } else if (!permit.sealed) {
        permit.failures += 1;
        if (this.#retryable(error) && permit.failures <= this.#maxRetries) {
          // Keep the rejected value only as the last valid snapshot when no
          // newer value arrived while it was in flight. A newer value always
          // supersedes it; nothing is ever written backwards.
          if (permit.latest === undefined) permit.latest = snapshot;
          permit.retryAt = this.#now() + this.#retryDelayMs;
          if (permit.retryTimer !== undefined) clearTimeout(permit.retryTimer);
          const delay = Math.max(0, permit.retryAt - this.#now());
          const timer = setTimeout(() => {
            permit.retryTimer = undefined;
            this.#kick();
          }, delay);
          this.#unref(timer);
          permit.retryTimer = timer;
        } else {
          // A newer value, if any, gets its own one-shot attempt. The
          // rejected value is never retried after seal.
          permit.retryAt = 0;
        }
      }
      // Sealing clears the backoff and causes the accepted latest snapshot to
      // be attempted once after all earlier submissions settle.
      this.#settleIfQuiet(permit);
    }
  }

  #retryable(error: unknown): boolean {
    return (error as { retryable?: unknown } | null)?.retryable === true;
  }
}
