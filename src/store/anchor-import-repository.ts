import type { StoreClient } from './store-client.js';

/** Metadata keys written only by the writer Worker's import transaction. */
export const ANCHOR_IMPORT_STATE_KEY = 'anchor_import.state';
export const ANCHOR_IMPORT_RECEIPT_KEY = 'anchor_import.receipt';

export type AnchorImportState = 'pending' | 'staging' | 'active';

export type AnchorImportStatus = {
  state: AnchorImportState;
  stagedCount: number;
  receipt: Record<string, unknown> | null;
};

export type StagedAnchorRecord = {
  sessionId: string;
  snapshotJson: string;
};

export type ReadStagedAnchorRecord = StagedAnchorRecord & { savedAt: number };

/**
 * Typed port for the one-time anchor handoff. `stage` never exposes rows to
 * AnchorRepository; only `finalize` publishes them with the active marker.
 */
export class AnchorImportRepository {
  readonly #store: StoreClient;
  constructor(store: StoreClient) { this.#store = store; }

  status(): Promise<AnchorImportStatus> {
    return this.#store.read<AnchorImportStatus>({ op: 'anchorImportStatus' });
  }

  async staged(): Promise<ReadStagedAnchorRecord[]> {
    return this.#store.read<ReadStagedAnchorRecord[]>({ op: 'anchorImportStaged' });
  }

  async stage(records: readonly StagedAnchorRecord[]): Promise<{ stagedCount: number }> {
    return this.#store.write<{ stagedCount: number }>({
      op: 'anchorImportStage',
      records: records.map(({ sessionId, snapshotJson }) => ({ sessionId, snapshotJson })),
    });
  }

  async finalize(receipt: Record<string, unknown>): Promise<void> {
    await this.#store.write<null>({ op: 'anchorImportFinalize', receiptJson: JSON.stringify(receipt) });
  }

  async activateEmpty(): Promise<void> {
    await this.#store.write<null>({ op: 'anchorImportActivateEmpty' });
  }
}
