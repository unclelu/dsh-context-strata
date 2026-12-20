/** In-process plugin-generation gate keyed by the resolved database path. */
const tails = new Map<string, Promise<void>>();

export async function acquireStoreLifecycle(dbPath: string): Promise<() => void> {
  const key = dbPath.toLowerCase();
  const previous = tails.get(key) ?? Promise.resolve();
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const tail = previous.then(() => held, () => held);
  tails.set(key, tail);
  await previous.catch(() => undefined);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    release();
    // Do not delete a newer generation's tail. Once all predecessors settle
    // the map can forget this completed chain.
    void tail.then(() => { if (tails.get(key) === tail) tails.delete(key); });
  };
}
