/**
 * Corrupt-store recovery: only a proven `corrupt` open failure is quarantined.
 *
 * The main database and its pre-existing -wal/-shm sidecars are preserved to
 * unique same-directory `.corrupt-<timestamp>-<nonce>` names without overwriting
 * anything. A failed SQLite open can remove sidecars while its Worker closes, so
 * their bytes are captured before the open and materialized exclusively if the
 * Worker removed them. Only after the whole family is verified is a fresh empty
 * database created and reopened. Any other failure keeps the original files and
 * the original error context, and never creates a replacement database.
 */
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname } from 'node:path';
import {
  StoreFailureError,
  isStoreFailure,
  openStore,
  type StoreClient,
  type StoreOpenOptions,
} from './store-client.js';

export type QuarantinedStoreRole = 'main' | 'wal' | 'shm';
type SidecarRole = 'wal' | 'shm';

export type QuarantinedStoreFile = {
  role: QuarantinedStoreRole;
  originalPath: string;
  diagnosticPath: string;
};

export type CorruptStoreRecovery = {
  /** The original `corrupt` open failure, before recovery was attempted. */
  originalError: StoreFailureError;
  files: readonly QuarantinedStoreFile[];
  /** Diagnostic paths in main, wal, shm order; also included in the warning. */
  diagnostics: readonly string[];
};

export type CorruptStoreQuarantineOptions = {
  now?: () => number;
  nonce?: () => string;
  maxAttempts?: number;
};

export type CorruptStoreQuarantine = {
  files: readonly QuarantinedStoreFile[];
  diagnostics: readonly string[];
};

export type CorruptStoreRecoveryRuntime = CorruptStoreQuarantineOptions & {
  openStore?: (options: StoreOpenOptions) => Promise<StoreClient>;
};

export type OpenStoreWithRecoveryResult = {
  store: StoreClient;
  recovery?: CorruptStoreRecovery;
};

const SAFE_TOKEN = /^[A-Za-z0-9_-]+$/;
const DEFAULT_MAX_ATTEMPTS = 5;
// openStore rejects a failed startup when the fatal message arrives, while its
// Worker is still finishing terminate/db.close. Give that failed Worker time to
// finish touching the old sidecar paths before we restore/quarantine/reopen.
const FAILED_OPEN_SETTLE_MS = 50;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * A recovery failure is still a non-retryable `corrupt` StoreFailureError so the
 * installation degrades to unavailable, while `originalError` and `cause` keep
 * the context of what opened badly and why quarantine/reopen failed.
 */
export class StoreRecoveryFailureError extends StoreFailureError {
  readonly originalError: StoreFailureError;
  readonly diagnostics: readonly string[];

  constructor(
    originalError: StoreFailureError,
    detail: string,
    diagnostics: readonly string[] = [],
    cause?: unknown,
  ) {
    super({
      code: 'corrupt',
      retryable: false,
      detail: `${detail}; original error: ${originalError.message}`,
    });
    this.name = 'StoreRecoveryFailureError';
    this.originalError = originalError;
    this.diagnostics = diagnostics;
    if (cause !== undefined) this.cause = cause;
  }
}

export function isCorruptStoreFailure(error: unknown): boolean {
  return isStoreFailure(error, 'corrupt');
}

type PreservedSidecar = {
  role: SidecarRole;
  path: string;
  bytes: Buffer;
};

type BaseSource = {
  role: QuarantinedStoreRole;
  originalPath: string;
  expectedSize: number;
  snapshot?: Buffer;
};

type PlannedFile = BaseSource & { diagnosticPath: string };

function captureExistingSidecars(dbPath: string): PreservedSidecar[] {
  const captured: PreservedSidecar[] = [];
  for (const role of ['wal', 'shm'] as const) {
    const path = `${dbPath}-${role}`;
    try {
      if (!statSync(path).isFile()) continue;
      captured.push({ role, path, bytes: readFileSync(path) });
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') continue;
      // Unreadable sidecars cannot be snapshotted; the normal open error path
      // remains authoritative and quarantine will only include files it can read.
    }
  }
  return captured;
}

function matchesSnapshot(path: string, bytes: Buffer): boolean {
  try {
    return readFileSync(path).equals(bytes);
  } catch {
    return false;
  }
}

/**
 * Atomically create a diagnostic/original file without replacing an existing
 * path. On a partial write the file created by this call is removed again.
 */
function writeExclusiveFile(path: string, bytes: Buffer): void {
  const descriptor = openSync(path, 'wx');
  let closed = false;
  try {
    let offset = 0;
    while (offset < bytes.length) {
      const written = writeSync(descriptor, bytes, offset, bytes.length - offset);
      if (written <= 0) throw new Error(`short write at offset ${offset} of ${bytes.length}`);
      offset += written;
    }
    closeSync(descriptor);
    closed = true;
  } catch (error) {
    if (!closed) {
      try { closeSync(descriptor); } catch { /* original write error wins */ }
    }
    try { unlinkSync(path); } catch { /* best-effort cleanup of our partial file */ }
    throw error;
  }
}

/**
 * Best-effort restore of the original corrupt family after a quarantine or
 * pre-quarantine failure. Sidecars are restored from pre-open bytes; the main
 * database is returned from its diagnostic hardlink when it was moved. Any
 * diagnostic still holding original bytes is left in place if restoring fails
 * and reported as an incomplete rollback.
 */
function rollbackFamily(
  mainFile: PlannedFile | undefined,
  sidecarFiles: readonly PlannedFile[],
  preservedSidecars: readonly PreservedSidecar[],
  ownedDiagnostics: Set<string>,
): string[] {
  const failures: string[] = [];

  for (let index = preservedSidecars.length - 1; index >= 0; index -= 1) {
    const sidecar = preservedSidecars[index]!;
    const planned = sidecarFiles.find((file) => file.role === sidecar.role);
    const diagnosticPath = planned?.diagnosticPath;
    const diagnosticOwned = diagnosticPath !== undefined && ownedDiagnostics.has(diagnosticPath);
    try {
      const originalExists = existsSync(sidecar.path);
      const originalIntact = originalExists && matchesSnapshot(sidecar.path, sidecar.bytes);
      if (!originalIntact) {
        if (originalExists) unlinkSync(sidecar.path);
        if (diagnosticOwned && diagnosticPath !== undefined && existsSync(diagnosticPath)) {
          linkSync(diagnosticPath, sidecar.path);
          unlinkSync(diagnosticPath);
          ownedDiagnostics.delete(diagnosticPath);
        } else {
          writeExclusiveFile(sidecar.path, sidecar.bytes);
        }
      } else if (diagnosticOwned && diagnosticPath !== undefined && existsSync(diagnosticPath)) {
        unlinkSync(diagnosticPath);
        ownedDiagnostics.delete(diagnosticPath);
      }
    } catch (error) {
      failures.push(`${sidecar.path}: ${errorMessage(error)}`);
    }
  }

  if (mainFile !== undefined) {
    const diagnosticPath = mainFile.diagnosticPath;
    const diagnosticOwned = ownedDiagnostics.has(diagnosticPath);
    try {
      if (!existsSync(mainFile.originalPath)) {
        if (!diagnosticOwned || !existsSync(diagnosticPath)) {
          failures.push(`${mainFile.originalPath}: diagnostic missing, cannot restore original database`);
        } else {
          linkSync(diagnosticPath, mainFile.originalPath);
          unlinkSync(diagnosticPath);
          ownedDiagnostics.delete(diagnosticPath);
        }
      } else if (diagnosticOwned && existsSync(diagnosticPath)) {
        // Source was never removed; drop the extra hardlink we made.
        unlinkSync(diagnosticPath);
        ownedDiagnostics.delete(diagnosticPath);
      }
    } catch (error) {
      failures.push(`${mainFile.originalPath}: ${errorMessage(error)}`);
    }
  }

  return failures;
}

async function quarantineCorruptStoreFamily(
  dbPath: string,
  options: CorruptStoreQuarantineOptions,
  preservedSidecars: readonly PreservedSidecar[],
): Promise<CorruptStoreQuarantine> {
  const ownedDiagnostics = new Set<string>();
  let mainFile: PlannedFile | undefined;
  let sidecarFiles: PlannedFile[] = [];

  try {
    if (!existsSync(dbPath)) {
      throw new Error(`main database does not exist at ${dbPath}`);
    }
    const mainStats = statSync(dbPath);
    if (!mainStats.isFile()) {
      throw new Error(`main database is not a regular file: ${dbPath}`);
    }

    const now = options.now ?? Date.now;
    const timestamp = String(now());
    if (!/^\d+$/.test(timestamp)) {
      throw new Error(`invalid timestamp ${JSON.stringify(timestamp)}`);
    }
    const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
      throw new Error(`invalid maxAttempts ${String(maxAttempts)}`);
    }

    const baseSources: BaseSource[] = [
      { role: 'main', originalPath: dbPath, expectedSize: mainStats.size },
      ...preservedSidecars.map((sidecar) => ({
        role: sidecar.role,
        originalPath: sidecar.path,
        expectedSize: sidecar.bytes.length,
        snapshot: sidecar.bytes,
      })),
    ];

    let plan: PlannedFile[] | undefined;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const nonce = options.nonce !== undefined
        ? options.nonce()
        : randomBytes(6).toString('hex');
      if (!SAFE_TOKEN.test(nonce)) {
        throw new Error(`invalid nonce ${JSON.stringify(nonce)}`);
      }
      const suffix = `.corrupt-${timestamp}-${nonce}`;
      const candidate = baseSources.map((source) => ({
        ...source,
        diagnosticPath: `${source.originalPath}${suffix}`,
      }));
      if (candidate.some((file) => existsSync(file.diagnosticPath))) continue;
      plan = candidate;
      break;
    }
    if (plan === undefined) {
      throw new Error(`no unused diagnostic name after ${maxAttempts} attempts`);
    }

    mainFile = plan.find((file) => file.role === 'main');
    sidecarFiles = plan.filter((file) => file.role !== 'main');

    for (const file of plan) {
      if (file.role === 'main') {
        try {
          // Hard-link to the fresh target first (atomic no-clobber), then remove
          // the source name. On an unlink error the source still holds the bytes.
          linkSync(file.originalPath, file.diagnosticPath);
        } catch (error) {
          throw new Error(
            `moving ${file.originalPath} to ${file.diagnosticPath}: ${errorMessage(error)}`,
          );
        }
        ownedDiagnostics.add(file.diagnosticPath);
        try {
          unlinkSync(file.originalPath);
        } catch (error) {
          let cleanupError: unknown;
          try {
            unlinkSync(file.diagnosticPath);
            ownedDiagnostics.delete(file.diagnosticPath);
          } catch (cleanup) {
            cleanupError = cleanup;
          }
          const cleanupDetail = cleanupError === undefined
            ? ''
            : `; could not remove newly linked diagnostic ${file.diagnosticPath}: ${errorMessage(cleanupError)}`;
          throw new Error(`removing source ${file.originalPath}: ${errorMessage(error)}${cleanupDetail}`);
        }
        continue;
      }

      const snapshot = file.snapshot!;
      if (existsSync(file.originalPath) && matchesSnapshot(file.originalPath, snapshot)) {
        // Sidecar is still intact after the failed open: rename it atomically.
        try {
          linkSync(file.originalPath, file.diagnosticPath);
        } catch (error) {
          throw new Error(
            `moving ${file.originalPath} to ${file.diagnosticPath}: ${errorMessage(error)}`,
          );
        }
        ownedDiagnostics.add(file.diagnosticPath);
        try {
          unlinkSync(file.originalPath);
        } catch (error) {
          let cleanupError: unknown;
          try {
            unlinkSync(file.diagnosticPath);
            ownedDiagnostics.delete(file.diagnosticPath);
          } catch (cleanup) {
            cleanupError = cleanup;
          }
          const cleanupDetail = cleanupError === undefined
            ? ''
            : `; could not remove newly linked diagnostic ${file.diagnosticPath}: ${errorMessage(cleanupError)}`;
          throw new Error(`removing source ${file.originalPath}: ${errorMessage(error)}${cleanupDetail}`);
        }
      } else {
        // SQLite removed (or altered) the sidecar while closing the failed open.
        // Preserve the pre-open bytes at the exclusive diagnostic path instead.
        try {
          writeExclusiveFile(file.diagnosticPath, snapshot);
        } catch (error) {
          throw new Error(
            `writing preserved ${file.role} diagnostic ${file.diagnosticPath}: ${errorMessage(error)}`,
          );
        }
        ownedDiagnostics.add(file.diagnosticPath);
        if (existsSync(file.originalPath)) {
          try {
            unlinkSync(file.originalPath);
          } catch (error) {
            throw new Error(`removing superseded sidecar ${file.originalPath}: ${errorMessage(error)}`);
          }
        }
      }
    }

    // Sidecars absent before the failed open but created by it are not part of
    // the corrupt family; remove them before a fresh database is opened.
    const preservedRoles = new Set(sidecarFiles.map((file) => file.role));
    for (const role of ['wal', 'shm'] as const) {
      if (preservedRoles.has(role)) continue;
      const artifactPath = `${dbPath}-${role}`;
      if (!existsSync(artifactPath)) continue;
      try {
        unlinkSync(artifactPath);
      } catch (error) {
        throw new Error(`removing sidecar created by failed open ${artifactPath}: ${errorMessage(error)}`);
      }
    }

    // Confirm the whole family was preserved before a fresh store may be made.
    for (const file of plan) {
      if (existsSync(file.originalPath)) {
        throw new Error(`source still exists after quarantine: ${file.originalPath}`);
      }
      if (!existsSync(file.diagnosticPath)) {
        throw new Error(`diagnostic missing after quarantine: ${file.diagnosticPath}`);
      }
      const diagnosticStats = statSync(file.diagnosticPath);
      if (!diagnosticStats.isFile() || diagnosticStats.size !== file.expectedSize) {
        throw new Error(
          `diagnostic size mismatch for ${file.diagnosticPath}: ${diagnosticStats.size} !== ${file.expectedSize}`,
        );
      }
      if (file.snapshot !== undefined && !matchesSnapshot(file.diagnosticPath, file.snapshot)) {
        throw new Error(`diagnostic bytes mismatch for ${file.diagnosticPath}`);
      }
    }

    const files: QuarantinedStoreFile[] = plan.map((file) => ({
      role: file.role,
      originalPath: file.originalPath,
      diagnosticPath: file.diagnosticPath,
    }));
    return { files, diagnostics: files.map((file) => file.diagnosticPath) };
  } catch (error) {
    const rollbackFailures = rollbackFamily(mainFile, sidecarFiles, preservedSidecars, ownedDiagnostics);
    const rollbackDetail = rollbackFailures.length === 0
      ? ''
      : `; rollback incomplete: ${rollbackFailures.join('; ')}`;
    throw new Error(`${errorMessage(error)}${rollbackDetail}`);
  }
}

/**
 * Move a corrupt database family to same-directory `.corrupt-<timestamp>-<nonce>`
 * paths without replacing existing files. Throws plain errors;
 * `openStoreWithRecovery` wraps them with the original corrupt failure. Never
 * creates the fresh database itself.
 */
export async function quarantineCorruptStore(
  dbPath: string,
  options: CorruptStoreQuarantineOptions = {},
): Promise<CorruptStoreQuarantine> {
  return quarantineCorruptStoreFamily(dbPath, options, captureExistingSidecars(dbPath));
}

/**
 * Open the store, and if (and only if) opening fails as `corrupt`, quarantine
 * the corrupt family, create a fresh empty database, and reopen.
 *
 * Non-corrupt failures are rethrown as the same error object with no file I/O.
 * Quarantine/reopen failures throw StoreRecoveryFailureError, restore the
 * original files when possible, and never create a replacement database unless
 * quarantine itself fully succeeded.
 */
export async function openStoreWithRecovery(
  options: StoreOpenOptions,
  runtime: CorruptStoreRecoveryRuntime = {},
): Promise<OpenStoreWithRecoveryResult> {
  // Read-only snapshot before open: SQLite may remove pre-existing sidecars
  // while the failed Worker shuts down, but their bytes must survive quarantine.
  const preservedSidecars = captureExistingSidecars(options.dbPath);
  const open = runtime.openStore ?? openStore;
  let store: StoreClient;
  try {
    store = await open(options);
  } catch (error) {
    if (!isCorruptStoreFailure(error) || !(error instanceof StoreFailureError)) {
      throw error;
    }

    await new Promise<void>((resolve) => {
      setTimeout(resolve, FAILED_OPEN_SETTLE_MS);
    });

    let quarantined: CorruptStoreQuarantine;
    try {
      quarantined = await quarantineCorruptStoreFamily(options.dbPath, runtime, preservedSidecars);
    } catch (cause) {
      throw new StoreRecoveryFailureError(
        error,
        `quarantine failed: ${errorMessage(cause)}`,
        [],
        cause,
      );
    }

    const { diagnostics } = quarantined;
    try {
      mkdirSync(dirname(options.dbPath), { recursive: true });
      const descriptor = openSync(options.dbPath, 'wx');
      closeSync(descriptor);
    } catch (cause) {
      throw new StoreRecoveryFailureError(
        error,
        `creating a fresh database failed after quarantine at ${diagnostics.join(', ')}: ${errorMessage(cause)}`,
        diagnostics,
        cause,
      );
    }

    try {
      const reopened = await open(options);
      return {
        store: reopened,
        recovery: {
          originalError: error,
          files: quarantined.files,
          diagnostics,
        },
      };
    } catch (cause) {
      throw new StoreRecoveryFailureError(
        error,
        `reopen failed after quarantine at ${diagnostics.join(', ')}: ${errorMessage(cause)}`,
        diagnostics,
        cause,
      );
    }
  }
  return { store };
}
