import { afterEach, describe, expect, it } from 'vitest';
import {
  appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  acknowledgeLegacyArchive,
  archiveLegacyAnchors,
  LegacyAnchorArchiveError,
  readPendingArchive,
  type LegacyArchiveStep,
} from '../../src/host/legacy/anchor-archive.js';
import {
  inspectLegacyAnchors,
  resolveLegacyAnchorBackupRoot,
} from '../../src/host/legacy/anchor-source.js';

const dirs: string[] = [];

function tempRoot() {
  const root = mkdtempSync(join(tmpdir(), 'strata-legacy-archive-'));
  dirs.push(root);
  return {
    root,
    storagesRoot: join(root, 'storages'),
    backupRoot: join(root, 'backup'),
  };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const snap = {
  v: 1,
  savedAt: 101,
  stepBaselineTokens: 10_000,
  lastNudgeStep: 1,
  deferStreak: 2,
  anchorGrowthTokens: 49_000,
  anchorResyncPending: true,
};

function writeLegacy(storagesRoot: string, sessionId: string, raw: unknown): string {
  const dir = join(storagesRoot, 'dsh_context_strata', 'anchor');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${sessionId}.json`);
  writeFileSync(path, JSON.stringify(raw));
  return path;
}

function writeRecord(storagesRoot: string, sessionId: string, record: unknown = snap): string {
  return writeLegacy(storagesRoot, sessionId, { version: 1, record });
}

async function archiveCode(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(LegacyAnchorArchiveError);
    return (error as LegacyAnchorArchiveError).code;
  }
  throw new Error('expected archive failure');
}

function sourceFiles(storagesRoot: string) {
  const a = writeRecord(storagesRoot, 'session-a');
  const b = writeRecord(storagesRoot, 'session-b');
  return [
    { sourcePath: a, archiveName: 'anchor/session-a.json' },
    { sourcePath: b, archiveName: 'anchor/session-b.json' },
  ];
}

describe('legacy anchor source adapter', () => {
  it('strictly validates the dedicated per-record tree and withholds the entire batch on any bad file', () => {
    const { storagesRoot } = tempRoot();
    expect(inspectLegacyAnchors({ storagesRoot })).toEqual({ ok: true, files: [], records: [], problems: [] });
    const good = writeRecord(storagesRoot, 'good');
    const corrupt = writeLegacy(storagesRoot, 'corrupt', { version: 1, record: { ...snap, unexpected: true } });
    const unsupported = writeLegacy(storagesRoot, 'future', { version: 2, record: snap });
    const result = inspectLegacyAnchors({ storagesRoot });
    expect(result.ok).toBe(false);
    expect(result.records).toEqual([]);
    expect(result.files).toHaveLength(3);
    expect(result.problems).toEqual(expect.arrayContaining([
      expect.objectContaining({ sourcePath: corrupt, code: 'invalid-record' }),
      expect.objectContaining({ sourcePath: unsupported, code: 'unsupported-version' }),
    ]));

    // A malformed JSON record is also a batch-level failure.
    writeFileSync(corrupt, '{not-json');
    writeFileSync(unsupported, JSON.stringify({ version: 1, record: snap }));
    const malformed = inspectLegacyAnchors({ storagesRoot });
    expect(malformed.ok).toBe(false);
    expect(malformed.problems).toEqual([
      expect.objectContaining({ sourcePath: corrupt, code: 'read-failed' }),
    ]);

    writeFileSync(corrupt, JSON.stringify({ version: 1, record: snap }));
    const fixed = inspectLegacyAnchors({ storagesRoot });
    expect(fixed.ok).toBe(true);
    expect(fixed.records.map((record) => record.sessionId).sort()).toEqual(['corrupt', 'future', 'good']);
    expect(fixed.records[0].snapshotJson).toBe(JSON.stringify(snap));
    expect(existsSync(good)).toBe(true);
  });

  it('reads the dedicated whole-unit predecessor without touching sibling units', () => {
    const { storagesRoot } = tempRoot();
    mkdirSync(storagesRoot, { recursive: true });
    const own = join(storagesRoot, 'dsh_context_strata.json');
    const foreign = join(storagesRoot, 'another_unit.json');
    writeFileSync(own, JSON.stringify({
      unit: { name: 'dsh_context_strata', version: 1 },
      global: { ignored: true },
      tables: { anchor: { 'session-f': snap, 'session-a': snap } },
    }));
    writeFileSync(foreign, JSON.stringify({
      unit: { name: 'another_unit', version: 1 },
      tables: { anchor: { outsider: snap } },
    }));
    const foreignBytes = readFileSync(foreign);
    const result = inspectLegacyAnchors({ storagesRoot });
    expect(result.ok).toBe(true);
    expect(result.files).toEqual([
      { sourcePath: own, archiveName: 'dsh_context_strata.json', kind: 'whole-unit' },
    ]);
    expect(result.records.map((record) => record.sessionId).sort()).toEqual(['session-a', 'session-f']);
    expect(readFileSync(foreign).equals(foreignBytes)).toBe(true);
  });

  it('resolves backup and storage roots from the plugin home contract', () => {
    const { root } = tempRoot();
    expect(resolveLegacyAnchorBackupRoot({ dshHome: root })).toBe(join(root, 'backup', 'dsh-context-strata'));
    expect(inspectLegacyAnchors({ env: { DSH_HOME: root } })).toMatchObject({ ok: true });
  });
});

describe('resumable legacy anchor archive', () => {
  it('publishes only a verified complete directory, preserves a replay manifest, and resumes moves', async () => {
    const { storagesRoot, backupRoot } = tempRoot();
    const files = sourceFiles(storagesRoot);
    const bytes = files.map((file) => readFileSync(file.sourcePath));
    const seen: LegacyArchiveStep[] = [];
    const publishedDuring: boolean[] = [];

    await expect(archiveLegacyAnchors({
      backupRoot,
      files,
      now: () => 42,
      hooks: {
        onStep(step) {
          seen.push(step);
          const pending = readPendingArchive(backupRoot);
          if (pending !== undefined) {
            publishedDuring.push(existsSync(join(backupRoot, 'archives', pending.batchId)));
          }
          if (step === 'before-move') throw new Error('simulated restart before first move');
        },
      },
    })).rejects.toThrow('simulated restart before first move');

    const pending = readPendingArchive(backupRoot);
    expect(pending).toBeDefined();
    expect(pending?.createdAt).toBe(42);
    expect(pending?.entries.map((entry) => entry.archiveName)).toEqual([
      'anchor/session-a.json', 'anchor/session-b.json',
    ]);
    const final = join(backupRoot, 'archives', pending!.batchId);
    expect(readFileSync(join(final, 'anchor', 'session-a.json')).equals(bytes[0])).toBe(true);
    expect(readFileSync(join(final, 'anchor', 'session-b.json')).equals(bytes[1])).toBe(true);
    expect(files.every((file) => existsSync(file.sourcePath))).toBe(true);
    // after-manifest/after-copy/steps before publish see no final directory.
    const publishIndex = seen.indexOf('after-publish');
    expect(publishIndex).toBeGreaterThan(0);
    expect(seen.slice(0, publishIndex).every((step) => step !== 'after-publish')).toBe(true);
    expect(publishedDuring.slice(0, seen.indexOf('after-publish')).every((present) => present === false)).toBe(true);
    expect(publishedDuring[seen.indexOf('after-publish')]).toBe(true);

    const receipt = await archiveLegacyAnchors({ backupRoot });
    expect(receipt.batchId).toBe(pending!.batchId);
    expect(files.every((file) => existsSync(file.sourcePath))).toBe(false);
    expect(readFileSync(join(receipt.finalDir, 'anchor', 'session-a.json')).equals(bytes[0])).toBe(true);
    await acknowledgeLegacyArchive(receipt);
    expect(readPendingArchive(backupRoot)).toBeUndefined();
    expect(existsSync(join(backupRoot, '.work', receipt.batchId))).toBe(false);
    expect(existsSync(join(final, 'anchor', 'session-b.json'))).toBe(true);
  });

  it('rolls back every moved original when a later step fails and keeps the same manifest for replay', async () => {
    const { storagesRoot, backupRoot } = tempRoot();
    const files = sourceFiles(storagesRoot);
    const bytes = files.map((file) => readFileSync(file.sourcePath));
    let failOnce = true;
    await expect(archiveLegacyAnchors({
      backupRoot,
      files,
      hooks: {
        onStep(step, info) {
          if (step === 'after-move' && info.moved === 1 && failOnce) {
            failOnce = false;
            throw new Error('simulated failure after moving first original');
          }
        },
      },
    })).rejects.toThrow('simulated failure after moving first original');

    const pending = readPendingArchive(backupRoot);
    expect(pending).toBeDefined();
    expect(files.every((file, index) => readFileSync(file.sourcePath).equals(bytes[index]))).toBe(true);
    const receipt = await archiveLegacyAnchors({ backupRoot });
    expect(receipt.batchId).toBe(pending!.batchId);
    expect(files.every((file) => existsSync(file.sourcePath))).toBe(false);
    expect(existsSync(join(receipt.finalDir, 'anchor', 'session-a.json'))).toBe(true);
  });

  it('refuses to continue from a tampered published archive and leaves originals in place', async () => {
    const { storagesRoot, backupRoot } = tempRoot();
    const files = sourceFiles(storagesRoot);
    await expect(archiveLegacyAnchors({
      backupRoot,
      files,
      hooks: {
        onStep(step) {
          if (step === 'before-move') throw new Error('pause');
        },
      },
    })).rejects.toThrow('pause');
    const pending = readPendingArchive(backupRoot)!;
    const published = join(backupRoot, 'archives', pending.batchId, 'anchor', 'session-a.json');
    appendFileSync(published, 'tampered');
    expect(await archiveCode(archiveLegacyAnchors({ backupRoot }))).toBe('publish-conflict');
    expect(files.every((file) => existsSync(file.sourcePath))).toBe(true);
    expect(readPendingArchive(backupRoot)?.batchId).toBe(pending.batchId);
  });
});
