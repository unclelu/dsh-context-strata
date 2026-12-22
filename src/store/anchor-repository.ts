import type { PersistedAnchorSnapshot } from '../core/anchor-snapshot.js';
import { parseSnapshot } from '../core/anchor-snapshot.js';
import type { StoreClient } from './store-client.js';

export interface AnchorPersistence {
  load(sessionId: string): Promise<PersistedAnchorSnapshot | undefined>;
  save(sessionId: string, snapshot: PersistedAnchorSnapshot): Promise<void>;
  terminateWriter?(): Promise<void>;
}

/** Typed anchor port. Only the writer Worker may mutate anchor_state. */
export class AnchorRepository implements AnchorPersistence {
  readonly #store: StoreClient;
  #active = false;
  constructor(store: StoreClient) { this.#store = store; }

  async #isActive(): Promise<boolean> {
    if (this.#active) return true;
    const status = await this.#store.read<{ state?: unknown }>({ op: 'anchorImportStatus' });
    this.#active = status?.state === 'active';
    return this.#active;
  }

  async load(sessionId: string): Promise<PersistedAnchorSnapshot | undefined> {
    // Before finalize, anchor_state is not a live read surface. The gateway
    // stays volatile from scratch; stale/pre-import rows are never handed out.
    if (!(await this.#isActive())) return undefined;
    const json = await this.#store.read<string | null>({ op: 'anchorRead', sessionId });
    if (typeof json !== 'string') return undefined;
    try { return parseSnapshot(JSON.parse(json)); } catch { return undefined; }
  }

  async save(sessionId: string, snapshot: PersistedAnchorSnapshot): Promise<void> {
    if (!(await this.#isActive())) return;
    await this.#store.write<null>({ op: 'anchorWrite', sessionId, snapshotJson: JSON.stringify(snapshot) });
  }

  terminateWriter(): Promise<void> { return this.#store.terminateWriter(); }
}
