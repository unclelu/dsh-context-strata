/**
 * Every test file receives a private DSH_HOME so production-default SQLite
 * workers never touch the developer's real state directory. Removed on file
 * teardown, after tests have disposed their plugin installations.
 */
import { afterAll, beforeAll } from 'vitest';
// @ts-ignore -- Node runtime types
import { mkdtempSync, rmSync } from 'node:fs';
// @ts-ignore
import { tmpdir } from 'node:os';
// @ts-ignore
import { join } from 'node:path';

let root: string | undefined;
let previous: string | undefined;
beforeAll(() => {
  previous = process.env.DSH_HOME;
  root = mkdtempSync(join(tmpdir(), 'strata-dsh-home-'));
  process.env.DSH_HOME = root;
});
afterAll(() => {
  if (previous === undefined) delete process.env.DSH_HOME;
  else process.env.DSH_HOME = previous;
  // Windows can hold SQLite/WAL handles for a few milliseconds after worker
  // termination resolves; retry instead of failing an otherwise green suite.
  if (root !== undefined) rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});
