import type { StoreClient } from '../store/store-client.js';
import { AnchorImportRepository } from '../store/anchor-import-repository.js';
import {
  acknowledgeLegacyArchive,
  archiveLegacyAnchors,
  readPendingArchive,
  type LegacyArchiveHooks,
  type LegacyArchiveFile,
  type LegacyArchiveReceipt,
} from './anchor-archive.js';
import {
  inspectLegacyAnchors,
  resolveLegacyAnchorBackupRoot,
  type LegacyAnchorInspection,
  type LegacyAnchorSourceOptions,
} from './legacy-anchor-source.js';

export type LegacyAnchorImportOptions = LegacyAnchorSourceOptions & {
  store: StoreClient;
  /** Test/relocation override; production default is $DSH_HOME/backup/dsh-context-strata. */
  backupRoot?: string;
  now?: () => number;
  hooks?: LegacyArchiveHooks;
};

export type LegacyAnchorImportResult =
  | { status: 'already-active'; imported: number | null; receipt: Record<string, unknown> | null }
  | { status: 'activated-empty' }
  | { status: 'imported'; imported: number; archiveDir: string; batchId: string }
  | {
    status: 'blocked';
    code: string;
    detail: string;
    problems?: LegacyAnchorInspection['problems'];
  };

/**
 * One-shot startup handoff. Ordering is intentional:
 *   inspect all -> stage + read back -> archive -> finalize active.
 * No step before finalize changes what AnchorRepository reads. A failure
 * returns a concrete blocked result; the pending archive manifest (if any)
 * lets the next startup resume without reading a partially moved source.
 */
export async function importLegacyAnchorsOnce(options: LegacyAnchorImportOptions): Promise<LegacyAnchorImportResult> {
  const store = options.store;
  const repo = new AnchorImportRepository(store);
  const backupRoot = options.backupRoot ?? resolveLegacyAnchorBackupRoot(options);

  let status;
  try {
    status = await repo.status();
  } catch (error) {
    return { status: 'blocked', code: 'store-failed', detail: errorMessage(error) };
  }
  if (status.state === 'active') {
    return alreadyActive(status.receipt);
  }

  let pending;
  try {
    pending = readPendingArchive(backupRoot);
  } catch (error) {
    return { status: 'blocked', code: 'archive-manifest-invalid', detail: errorMessage(error) };
  }

  if (pending !== undefined) {
    if (status.state !== 'staging' || status.stagedCount === 0) {
      return {
        status: 'blocked',
        code: 'pending-archive-without-staging',
        detail: 'an anchor archive is pending but committed staging is absent; refusing to activate or discard originals',
      };
    }
    return archiveAndFinalize(repo, backupRoot, options, status.stagedCount);
  }

  let inspection: LegacyAnchorInspection;
  try {
    inspection = inspectLegacyAnchors(options);
  } catch (error) {
    return { status: 'blocked', code: 'legacy-read-failed', detail: errorMessage(error) };
  }
  if (!inspection.ok) {
    return {
      status: 'blocked',
      code: 'invalid-legacy-records',
      detail: `legacy anchor handoff refused: ${inspection.problems.length} record/file problem(s)`,
      problems: inspection.problems,
    };
  }
  if (inspection.records.length === 0) {
    if (status.state !== 'pending' || status.stagedCount !== 0) {
      return {
        status: 'blocked',
        code: 'staging-without-legacy',
        detail: 'staged anchor values exist but their legacy source is missing; refusing to treat the import as empty',
      };
    }
    try {
      await repo.activateEmpty();
    } catch (error) {
      return { status: 'blocked', code: 'activate-empty-failed', detail: errorMessage(error) };
    }
    return { status: 'activated-empty' };
  }

  const stagedInput = inspection.records.map(({ sessionId, snapshotJson }) => ({ sessionId, snapshotJson }));
  try {
    await repo.stage(stagedInput);
  } catch (error) {
    // Another process may have finalized between our initial status read and
    // this write. Activation is authoritative: participate through the normal
    // durable anchor store instead of degrading this process to memory-only.
    try {
      const current = await repo.status();
      if (current.state === 'active') return alreadyActive(current.receipt);
    } catch { /* keep the original stage failure below */ }
    return { status: 'blocked', code: 'stage-failed', detail: errorMessage(error) };
  }
  // Independent readback through a reader Worker, not just the writer's
  // in-transaction check: proves the committed staging is visible and exact.
  try {
    const readback = await repo.staged();
    const expected = new Map(stagedInput.map((record) => [record.sessionId, record.snapshotJson]));
    if (readback.length !== expected.size || readback.some((record) => expected.get(record.sessionId) !== record.snapshotJson)) {
      return {
        status: 'blocked',
        code: 'staging-readback-mismatch',
        detail: 'committed staging does not match the strictly parsed legacy records; import remains inactive',
      };
    }
  } catch (error) {
    return { status: 'blocked', code: 'staging-readback-failed', detail: errorMessage(error) };
  }
  return archiveAndFinalize(repo, backupRoot, options, stagedInput.length, inspection.files);
}

function alreadyActive(receipt: Record<string, unknown> | null): LegacyAnchorImportResult {
  const imported = typeof receipt?.imported === 'number' ? receipt.imported : null;
  return { status: 'already-active', imported, receipt };
}

async function archiveAndFinalize(
  repo: AnchorImportRepository,
  backupRoot: string,
  options: LegacyAnchorImportOptions,
  imported: number,
  files?: readonly LegacyArchiveFile[],
): Promise<LegacyAnchorImportResult> {
  let receipt: LegacyArchiveReceipt;
  try {
    receipt = await archiveLegacyAnchors({
      backupRoot,
      files,
      now: options.now,
      hooks: options.hooks,
    });
  } catch (error) {
    return {
      status: 'blocked',
      code: 'archive-failed',
      detail: `${errorCode(error)}: ${errorMessage(error)}`,
    };
  }
  const record = {
    format: receipt.format,
    batchId: receipt.batchId,
    createdAt: receipt.createdAt,
    backupRoot: receipt.backupRoot,
    finalDir: receipt.finalDir,
    entries: receipt.entries,
    imported,
  };
  try {
    await repo.finalize(record);
  } catch (error) {
    return { status: 'blocked', code: 'finalize-failed', detail: errorMessage(error) };
  }
  // The active marker is authoritative. Cleanup is best-effort and never
  // turns a committed import back into an inactive one.
  try { await acknowledgeLegacyArchive(receipt); } catch { /* immutable archive + active DB are enough */ }
  return { status: 'imported', imported, archiveDir: receipt.finalDir, batchId: receipt.batchId };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorCode(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return 'archive-error';
}
