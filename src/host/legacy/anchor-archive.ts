import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';

/**
 * Resumable, file-system archive for the retired anchor JSON files.
 * A manifest is durably published before any copy/move. The final archive
 * directory is only ever created by one atomic rename of a fully verified
 * staging directory. Old files are moved into a quarantine area only after
 * that; the caller acknowledges cleanup after the DB active marker commits.
 */
export type LegacyArchiveFile = {
  sourcePath: string;
  /** Relative path inside the archive, using forward slashes. */
  archiveName: string;
};

export type LegacyArchiveManifestEntry = LegacyArchiveFile & {
  sourcePath: string;
  archiveName: string;
  sha256: string;
  size: number;
};

export type LegacyArchiveManifest = {
  format: 1;
  batchId: string;
  createdAt: number;
  entries: LegacyArchiveManifestEntry[];
};

export type LegacyArchiveReceipt = LegacyArchiveManifest & {
  backupRoot: string;
  finalDir: string;
};

export type LegacyArchiveStep =
  | 'after-manifest'
  | 'after-copy'
  | 'before-publish'
  | 'after-publish'
  | 'before-move'
  | 'after-move';

export type LegacyArchiveHooks = {
  onStep?: (step: LegacyArchiveStep, info: {
    entry?: LegacyArchiveManifestEntry;
    moved: number;
    batchId: string;
  }) => void | Promise<void>;
};

export class LegacyAnchorArchiveError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'LegacyAnchorArchiveError';
    this.code = code;
  }
}

const BATCH_ID = /^[A-Za-z0-9_-]+$/;

function fail(code: string, message: string): never {
  throw new LegacyAnchorArchiveError(code, message);
}

function pendingPath(backupRoot: string): string {
  return join(backupRoot, '.work', 'pending.json');
}

function workDir(backupRoot: string, batchId: string): string {
  return join(backupRoot, '.work', batchId);
}

function archiveDir(backupRoot: string, batchId: string): string {
  return join(backupRoot, 'archives', batchId);
}

function hash(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function safeArchiveParts(name: string): string[] {
  if (typeof name !== 'string' || name.length === 0 || name.length > 4096 || name.includes('\0')) {
    fail('invalid-manifest', 'archive file name is empty or invalid');
  }
  if (name.startsWith('/') || name.startsWith('\\') || /^[A-Za-z]:/.test(name)) {
    fail('invalid-manifest', `archive file name must be relative: ${name}`);
  }
  const parts = name.split(/[\\/]/);
  if (parts.some((part) => part.length === 0 || part === '.' || part === '..')) {
    fail('invalid-manifest', `archive file name escapes the archive directory: ${name}`);
  }
  return parts;
}

function targetPath(root: string, name: string): string {
  const path = resolve(root, ...safeArchiveParts(name));
  const rel = relative(resolve(root), path);
  if (rel === '' || rel.startsWith('..') || rel.includes(`..${sep}`)) {
    fail('invalid-manifest', `archive file name escapes the root: ${name}`);
  }
  return path;
}

function validateManifest(raw: unknown): LegacyArchiveManifest {
  if (!isPlainObject(raw) || raw.format !== 1 || typeof raw.batchId !== 'string'
      || !BATCH_ID.test(raw.batchId) || typeof raw.createdAt !== 'number'
      || !Number.isFinite(raw.createdAt) || !Array.isArray(raw.entries) || raw.entries.length === 0) {
    fail('invalid-manifest', 'pending anchor archive manifest has an invalid header');
  }
  const seenNames = new Set<string>();
  const seenSources = new Set<string>();
  const entries: LegacyArchiveManifestEntry[] = raw.entries.map((candidate) => {
    if (!isPlainObject(candidate) || typeof candidate.sourcePath !== 'string' || candidate.sourcePath.length === 0
        || typeof candidate.archiveName !== 'string' || typeof candidate.sha256 !== 'string'
        || !/^[0-9a-f]{64}$/.test(candidate.sha256) || typeof candidate.size !== 'number'
        || !Number.isInteger(candidate.size) || candidate.size < 0) {
      fail('invalid-manifest', 'pending anchor archive manifest has an invalid entry');
    }
    safeArchiveParts(candidate.archiveName);
    const archiveKey = candidate.archiveName.replace(/\\/g, '/').toLowerCase();
    const sourceKey = resolve(candidate.sourcePath).toLowerCase();
    if (seenNames.has(archiveKey) || seenSources.has(sourceKey)) {
      fail('invalid-manifest', 'pending anchor archive manifest contains duplicate files');
    }
    seenNames.add(archiveKey);
    seenSources.add(sourceKey);
    return {
      sourcePath: candidate.sourcePath,
      archiveName: candidate.archiveName,
      sha256: candidate.sha256,
      size: candidate.size,
    };
  });
  return { format: 1, batchId: raw.batchId, createdAt: raw.createdAt, entries };
}

export function readPendingArchive(backupRoot: string): LegacyArchiveManifest | undefined {
  const path = pendingPath(resolve(backupRoot));
  if (!existsSync(path)) return undefined;
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(path, 'utf8')); } catch (error) {
    fail('invalid-manifest', `pending anchor archive manifest is unreadable: ${error instanceof Error ? error.message : String(error)}`);
  }
  return validateManifest(raw);
}

function writeManifest(backupRoot: string, manifest: LegacyArchiveManifest): string {
  const pointer = pendingPath(backupRoot);
  mkdirSync(dirname(pointer), { recursive: true });
  const temp = join(dirname(pointer), `.pending-${manifest.batchId}.tmp`);
  writeFileSync(temp, JSON.stringify(manifest), { encoding: 'utf8', flag: 'w' });
  renameSync(temp, pointer);
  return pointer;
}

function readVerified(path: string, expected: { sha256: string; size: number }): boolean {
  try {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size !== expected.size) return false;
    return hash(readFileSync(path)) === expected.sha256;
  } catch {
    return false;
  }
}

function listRelativeFiles(root: string, current = root): string[] {
  const result: string[] = [];
  for (const entry of readdirSync(current, { withFileTypes: true })) {
    const full = join(current, entry.name);
    if (entry.isDirectory()) result.push(...listRelativeFiles(root, full));
    else result.push(relative(root, full).replace(/\\/g, '/'));
  }
  return result.sort();
}

function verifyPublished(finalDir: string, manifest: LegacyArchiveManifest): void {
  let actual: string[];
  try { actual = listRelativeFiles(finalDir); } catch (error) {
    fail('publish-conflict', `published anchor archive is unreadable: ${error instanceof Error ? error.message : String(error)}`);
  }
  const expected = [...manifest.entries]
    .map((entry) => ({ ...entry, normalized: entry.archiveName.replace(/\\/g, '/') }))
    .sort((a, b) => (a.normalized < b.normalized ? -1 : a.normalized > b.normalized ? 1 : 0));
  if (actual.length !== expected.length || actual.some((name, i) => name !== expected[i].normalized)) {
    fail('publish-conflict', `published anchor archive does not match its manifest: ${finalDir}`);
  }
  for (const entry of expected) {
    if (!readVerified(join(finalDir, ...entry.normalized.split('/')), entry)) {
      fail('publish-conflict', `published anchor archive file failed verification: ${entry.archiveName}`);
    }
  }
}

function inputManifest(files: readonly LegacyArchiveFile[], now: () => number): LegacyArchiveManifest {
  if (!Array.isArray(files) || files.length === 0) fail('archive-empty', 'anchor archive needs at least one legacy file');
  const seenNames = new Set<string>();
  const seenSources = new Set<string>();
  const entries: LegacyArchiveManifestEntry[] = files.map((file) => {
    if (file === undefined || typeof file.sourcePath !== 'string' || typeof file.archiveName !== 'string') {
      fail('invalid-manifest', 'legacy archive file entry is invalid');
    }
    safeArchiveParts(file.archiveName);
    const archiveKey = file.archiveName.replace(/\\/g, '/').toLowerCase();
    const sourcePath = resolve(file.sourcePath);
    const sourceKey = sourcePath.toLowerCase();
    if (seenNames.has(archiveKey) || seenSources.has(sourceKey)) {
      fail('invalid-manifest', 'legacy archive input contains duplicate files');
    }
    seenNames.add(archiveKey);
    seenSources.add(sourceKey);
    let data: Buffer;
    try { data = readFileSync(sourcePath); } catch (error) {
      fail('archive-source-missing', `legacy anchor file cannot be read: ${sourcePath}: ${error instanceof Error ? error.message : String(error)}`);
    }
    return {
      sourcePath,
      archiveName: file.archiveName.replace(/\\/g, '/'),
      sha256: hash(data),
      size: data.length,
    };
  });
  return { format: 1, batchId: `${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`, createdAt: now(), entries };
}

async function step(hooks: LegacyArchiveHooks | undefined, name: LegacyArchiveStep, info: {
  entry?: LegacyArchiveManifestEntry; moved: number; batchId: string;
}): Promise<void> {
  if (hooks?.onStep !== undefined) await hooks.onStep(name, info);
}

function quarantinePath(backupRoot: string, batchId: string, index: number): string {
  return join(workDir(backupRoot, batchId), 'quarantine', `${index}.bin`);
}

/**
 * Create or resume the pending archive. Throws LegacyAnchorArchiveError with
 * a concrete code on every failure; the pending manifest stays available for
 * a later replay unless the caller has acknowledged a successful finalize.
 */
export async function archiveLegacyAnchors(options: {
  backupRoot: string;
  files?: readonly LegacyArchiveFile[];
  now?: () => number;
  hooks?: LegacyArchiveHooks;
}): Promise<LegacyArchiveReceipt> {
  const backupRoot = resolve(options.backupRoot);
  const now = options.now ?? (() => Date.now());
  let manifest = readPendingArchive(backupRoot);
  if (manifest === undefined) {
    manifest = inputManifest(options.files ?? [], now);
    writeManifest(backupRoot, manifest);
  }
  const work = workDir(backupRoot, manifest.batchId);
  const finalDir = archiveDir(backupRoot, manifest.batchId);
  await step(options.hooks, 'after-manifest', { batchId: manifest.batchId, moved: 0 });

  if (!existsSync(finalDir)) {
    const staging = join(work, 'staging');
    mkdirSync(staging, { recursive: true });
    for (const entry of manifest.entries) {
      const quarantine = quarantinePath(backupRoot, manifest.batchId, manifest.entries.indexOf(entry));
      // On replay some originals may already sit in quarantine. Prefer the
      // origin; fall back to the quarantined original only when it is absent.
      const origin = existsSync(entry.sourcePath) ? entry.sourcePath : quarantine;
      let data: Buffer;
      try { data = readFileSync(origin); } catch (error) {
        fail('archive-source-missing', `legacy anchor file is missing: ${entry.sourcePath}: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (data.length !== entry.size || hash(data) !== entry.sha256) {
        fail('archive-source-changed', `legacy anchor file changed after inspection: ${entry.sourcePath}`);
      }
      const destination = targetPath(staging, entry.archiveName);
      mkdirSync(dirname(destination), { recursive: true });
      writeFileSync(destination, data);
      if (!readVerified(destination, entry)) {
        fail('archive-copy-mismatch', `copied anchor file failed verification: ${entry.archiveName}`);
      }
      await step(options.hooks, 'after-copy', { entry, batchId: manifest.batchId, moved: 0 });
    }
    await step(options.hooks, 'before-publish', { batchId: manifest.batchId, moved: 0 });
    mkdirSync(dirname(finalDir), { recursive: true });
    try {
      renameSync(staging, finalDir);
    } catch (error) {
      fail('archive-publish-failed', `anchor archive staging could not be published atomically: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  verifyPublished(finalDir, manifest);
  await step(options.hooks, 'after-publish', { batchId: manifest.batchId, moved: 0 });

  const moved: number[] = [];
  try {
    for (let index = 0; index < manifest.entries.length; index++) {
      const entry = manifest.entries[index];
      const quarantine = quarantinePath(backupRoot, manifest.batchId, index);
      if (existsSync(entry.sourcePath)) {
        if (existsSync(quarantine)) {
          fail('archive-move-conflict', `legacy anchor source reappeared after it was archived: ${entry.sourcePath}`);
        }
        await step(options.hooks, 'before-move', { entry, batchId: manifest.batchId, moved: moved.length });
        mkdirSync(dirname(quarantine), { recursive: true });
        try {
          renameSync(entry.sourcePath, quarantine);
        } catch (error) {
          fail('archive-move-failed', `legacy anchor file could not be moved aside: ${entry.sourcePath}: ${error instanceof Error ? error.message : String(error)}`);
        }
        if (!readVerified(quarantine, entry)) {
          fail('archive-move-mismatch', `moved legacy anchor file failed verification: ${entry.sourcePath}`);
        }
        moved.push(index);
        await step(options.hooks, 'after-move', { entry, batchId: manifest.batchId, moved: moved.length });
      } else if (!readVerified(quarantine, entry)) {
        fail('archive-move-missing', `legacy anchor file disappeared before it was archived: ${entry.sourcePath}`);
      }
    }
  } catch (error) {
    // Leave the source usable for the next retry. The manifest and published
    // copy remain, so replay only needs to finish moving the originals.
    const rollbackProblems: string[] = [];
    for (const index of moved.reverse()) {
      const entry = manifest.entries[index];
      const quarantine = quarantinePath(backupRoot, manifest.batchId, index);
      try {
        mkdirSync(dirname(entry.sourcePath), { recursive: true });
        renameSync(quarantine, entry.sourcePath);
      } catch (rollbackError) {
        rollbackProblems.push(`${entry.sourcePath}: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`);
      }
    }
    const detail = error instanceof Error ? error.message : String(error);
    if (rollbackProblems.length > 0) {
      fail('archive-rollback-failed', `${detail}; originals remain recoverable from the manifest quarantine: ${rollbackProblems.join('; ')}`);
    }
    throw error;
  }
  return { ...manifest, backupRoot, finalDir };
}

/**
 * Called only after the DB active marker committed. Keeps the immutable
 * archive, removes the replay pointer, and finally discards quarantined
 * originals (their verified copies are in finalDir).
 */
export async function acknowledgeLegacyArchive(receipt: LegacyArchiveReceipt): Promise<void> {
  const backupRoot = resolve(receipt.backupRoot);
  const pointer = pendingPath(backupRoot);
  const pending = readPendingArchive(backupRoot);
  if (pending !== undefined && pending.batchId !== receipt.batchId) return;
  rmSync(pointer, { force: true });
  rmSync(workDir(backupRoot, receipt.batchId), { recursive: true, force: true });
}
