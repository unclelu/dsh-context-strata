import { describe, expect, it } from 'vitest';
import { AnchorGateway, type AnchorAgentContext } from '../../src/host/anchor-gateway.js';
import type { AnchorPersistence } from '../../src/store/anchor-repository.js';
import type { PersistedAnchorSnapshot } from '../../src/core/anchor-snapshot.js';
import { runtimeFromSnapshot } from '../../src/core/anchor-snapshot.js';
import { DEFAULT_PLUGIN_CONFIG } from '../../src/config.js';
import { SessionRuntimeStore } from '../../src/runtime.js';

type Deferred<T> = { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void };
function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
type Call = { session: string; snapshot: PersistedAnchorSnapshot; reply: Deferred<void> };
class ControlledStore implements AnchorPersistence {
  saves: Call[] = [];
  loads: string[] = [];
  loadResult?: () => Promise<PersistedAnchorSnapshot | undefined>;
  async load(session: string) {
    this.loads.push(session);
    return this.loadResult === undefined ? undefined : this.loadResult();
  }
  save(session: string, snapshot: PersistedAnchorSnapshot) {
    const reply = deferred<void>();
    this.saves.push({ session, snapshot, reply });
    return reply.promise;
  }
  async terminateWriter() {
    for (const call of this.saves) call.reply.reject(Object.assign(new Error('closed'), { retryable: true }));
  }
}
function agent(effect: (fn: () => () => unknown) => unknown = () => undefined): AnchorAgentContext {
  return { ctx: { effect } };
}
function runtime(step: number, baseline = 10_000) {
  return runtimeFromSnapshot({
    v: 1, savedAt: 0, stepBaselineTokens: baseline, lastNudgeStep: step, deferStreak: 0,
  }, DEFAULT_PLUGIN_CONFIG, 10_000);
}
const tick = () => new Promise<void>((r) => setTimeout(r, 0));

describe('AnchorGateway write permits', () => {
  it('registers scope cleanup synchronously before load and loads once on reuse', async () => {
    const repo = new ControlledStore();
    const pending = deferred<PersistedAnchorSnapshot | undefined>();
    repo.loadResult = () => pending.promise;
    let registered = 0;
    const owner = agent(() => { registered++; return () => undefined; });
    const gateway = new AnchorGateway(repo);
    const handle = gateway.acquire(owner, 's1')!;
    expect(registered).toBe(1);
    expect(repo.loads).toEqual([]);
    const first = handle.load();
    const second = handle.load();
    expect(repo.loads).toEqual(['s1']);
    expect(gateway.acquire(owner, 's1')).toBe(handle);
    pending.resolve(undefined);
    expect(await first).toBeUndefined();
    expect(await second).toBeUndefined();
    expect(repo.loads).toHaveLength(1);
    repositoryFresh(handle);
  });

  it('registers before any load and refuses a throwing effect', () => {
    const repo = new ControlledStore();
    const gateway = new AnchorGateway(repo);
    expect(gateway.acquire(agent(() => { throw new Error('stopped'); }), 's1')).toBeUndefined();
    expect(gateway.acquire({}, 's1')).toBeUndefined();
    expect(repo.loads).toEqual([]);
    expect(repo.saves).toEqual([]);
  });

  it('failed read stays volatile and never overwrites the durable snapshot', async () => {
    const repo = new ControlledStore();
    repo.loadResult = async () => { throw new Error('disk unavailable'); };
    const gateway = new AnchorGateway(repo);
    const handle = gateway.acquire(agent(), 's1')!;
    expect(await handle.load()).toBeUndefined();
    expect(handle.persistenceAllowed).toBe(false);
    handle.save(runtime(2), { immediate: true });
    await tick();
    expect(repo.saves).toEqual([]);
    expect(handle.pendingCount).toBe(0);
  });

  it('keeps one global FIFO, coalesces unsubmitted values, and never lets an old value overwrite a newer one', async () => {
    const repo = new ControlledStore();
    const gateway = new AnchorGateway(repo, { debounceMs: 5 });
    const a = gateway.acquire(agent(), 'a')!, b = gateway.acquire(agent(), 'b')!;
    await a.load(); await b.load();
    a.save(runtime(1), { immediate: true });
    expect(repo.saves).toHaveLength(1);
    a.save(runtime(2), { immediate: true });
    b.save(runtime(10), { immediate: true });
    expect(repo.saves).toHaveLength(1);
    repo.saves[0]!.reply.resolve();
    await tick();
    expect(repo.saves).toHaveLength(2);
    expect(repo.saves[1]!.snapshot.lastNudgeStep).toBe(2);
    repo.saves[1]!.reply.resolve();
    await tick();
    expect(repo.saves.map((c) => [c.session, c.snapshot.lastNudgeStep])).toEqual([['a', 1], ['a', 2], ['b', 10]]);
    repo.saves[2]!.reply.resolve();
    await tick();
    await gateway.sealAll();
  });

  it('does not drop a save arriving after the pump found no work but before it became idle', async () => {
    const repo = new ControlledStore();
    const gateway = new AnchorGateway(repo);
    const handle = gateway.acquire(agent(), 'late')!;
    await handle.load();
    handle.save(runtime(1), { immediate: true });
    expect(repo.saves).toHaveLength(1);
    repo.saves[0]!.reply.resolve();
    // The reply continuation resumes the pump and lets it return before this
    // microtask saves. The pump's finally cleanup has not run yet.
    queueMicrotask(() => { handle.save(runtime(2), { immediate: true }); });
    await tick();
    expect(repo.saves).toHaveLength(2);
    expect(repo.saves[1]!.snapshot.lastNudgeStep).toBe(2);
    repo.saves[1]!.reply.resolve();
    await gateway.sealAll();
    expect(repo.saves).toHaveLength(2);
  });

  it('keeps the latest value final when an older in-flight write fails', async () => {
    const repo = new ControlledStore();
    let warnings = 0;
    const gateway = new AnchorGateway(repo, { debounceMs: 10_000, retryDelayMs: 30, onWarn: () => warnings++ });
    const h = gateway.acquire(agent(), 'a')!;
    await h.load();
    h.save(runtime(1), { immediate: true });
    h.save(runtime(3), { immediate: false });
    repo.saves[0]!.reply.reject(Object.assign(new Error('busy'), { retryable: true }));
    await new Promise((r) => setTimeout(r, 40));
    expect(repo.saves).toHaveLength(2);
    expect(repo.saves[1]!.snapshot.lastNudgeStep).toBe(3);
    repo.saves[1]!.reply.resolve();
    await gateway.sealAll();
    expect(repo.saves.at(-1)!.snapshot.lastNudgeStep).toBe(3);
    expect(warnings).toBe(1);
  });

  it('seal cancels debounce, flushes the last value, and settles once all receipts are known', async () => {
    const repo = new ControlledStore();
    const gateway = new AnchorGateway(repo, { debounceMs: 20 });
    let release!: () => Promise<void>;
    let cleaned = false;
    const h = gateway.acquire(agent((fn) => { release = fn() as () => Promise<void>; return () => undefined; }), 'a')!;
    await h.load();
    h.save(runtime(1), { immediate: true });
    h.save(runtime(4), { immediate: false });
    let sealed = false;
    const sealing = gateway.sealAgent({ ctx: { effect: () => { throw new Error('not the same'); } } });
    await sealing; // unknown agent is already quiet
    expect(sealed).toBe(false);
    const s = release().then(() => { cleaned = true; });
    await tick();
    expect(h.sealed).toBe(true);
    expect(h.pendingCount).toBe(2);
    repo.saves[0]!.reply.resolve();
    await tick();
    expect(repo.saves).toHaveLength(2);
    expect(repo.saves[1]!.snapshot.lastNudgeStep).toBe(4);
    expect(cleaned).toBe(false);
    repo.saves[1]!.reply.resolve();
    await s;
    expect(cleaned).toBe(true);
    expect(h.pendingCount).toBe(0);
    sealed = true;
    h.save(runtime(5), { immediate: true });
    await tick();
    expect(repo.saves).toHaveLength(2);
    expect(sealed).toBe(true);
  });

  it('seal retries nothing after a failed final write', async () => {
    const repo = new ControlledStore();
    const gateway = new AnchorGateway(repo, { retryDelayMs: 5, maxRetries: 5 });
    const h = gateway.acquire(agent(), 'a')!;
    await h.load();
    h.save(runtime(6), { immediate: true });
    const sealing = h.seal();
    repo.saves[0]!.reply.reject(Object.assign(new Error('busy'), { retryable: true }));
    await sealing;
    await new Promise((r) => setTimeout(r, 20));
    expect(repo.saves).toHaveLength(1);
    expect(h.pendingCount).toBe(0);
  });

  it('waits indefinitely for an unacknowledged writer until explicit termination, then never requeues', async () => {
    const repo = new ControlledStore();
    const gateway = new AnchorGateway(repo, { retryDelayMs: 5, maxRetries: 5 });
    const h = gateway.acquire(agent(), 'a')!;
    await h.load();
    h.save(runtime(7), { immediate: true });
    let returned = false;
    const sealing = h.seal().then(() => { returned = true; });
    await tick();
    expect(returned).toBe(false);
    expect(h.inFlightCount).toBe(1);
    await gateway.terminateWriter();
    await sealing;
    expect(returned).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(repo.saves).toHaveLength(1);
    expect(h.inFlightCount).toBe(0);
  });

  it('retries a transient failure only while open, bounded, and does not block other permits during backoff', async () => {
    const repo = new ControlledStore();
    const gateway = new AnchorGateway(repo, { retryDelayMs: 25, maxRetries: 1 });
    const a = gateway.acquire(agent(), 'a')!, b = gateway.acquire(agent(), 'b')!;
    await a.load(); await b.load();
    a.save(runtime(1), { immediate: true });
    repo.saves[0]!.reply.reject(Object.assign(new Error('busy'), { retryable: true }));
    await tick();
    b.save(runtime(9), { immediate: true });
    await tick();
    expect(repo.saves.map((c) => c.session)).toEqual(['a', 'b']);
    repo.saves[1]!.reply.resolve();
    await new Promise((r) => setTimeout(r, 35));
    expect(repo.saves.map((c) => c.session)).toEqual(['a', 'b', 'a']);
    repo.saves[2]!.reply.reject(Object.assign(new Error('busy'), { retryable: true }));
    await tick();
    expect(repo.saves).toHaveLength(3);
    await gateway.sealAll();
  });

  it('old agent cleanup removes only its own current runtime, not a replacement owner', () => {
    const store = new SessionRuntimeStore();
    const oldAgent = {}, newAgent = {};
    store.getOrCreateOwned(oldAgent, 's', DEFAULT_PLUGIN_CONFIG, runtime(1).stepBaselineTokens, 0, runtime(1));
    expect(store.get('s')?.lastNudgeStep).toBe(1);
    store.getOrCreateOwned(newAgent, 's', DEFAULT_PLUGIN_CONFIG, runtime(2).stepBaselineTokens, 0, runtime(2));
    store.setOwned(oldAgent, 's', runtime(3));
    expect(store.get('s')?.lastNudgeStep).toBe(2);
    store.disposeOwned(oldAgent, 's');
    expect(store.get('s')?.lastNudgeStep).toBe(2);
    store.disposeOwned(newAgent, 's');
    expect(store.get('s')).toBeUndefined();
  });
});

function repositoryFresh(handle: { save(runtime: unknown, options: { immediate: boolean }): void }) {
  // Successful absent read permits a fresh in-memory chain to be anchored.
  expect(() => handle.save(runtime(1), { immediate: false })).not.toThrow();
}
