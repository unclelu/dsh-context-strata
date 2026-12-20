import { existsSync, writeFileSync } from 'node:fs';
import { parentPort, workerData } from 'node:worker_threads';

// Test-only Worker URL. The writer is the real runtime; the first read
// connection signals readiness and then ignores every request (including
// close), modelling a synchronous SQLite query that cannot observe an abort.
// Later read connections (after the client replaces the stuck broker) use the
// real runtime. The marker lives beside the unique per-test database.
if (workerData.mode === 'write') {
  await import('../../../src/store/workers/runtime.mjs');
} else {
  const marker = `${workerData.dbPath}.abort-once-reader`;
  if (!existsSync(marker)) {
    writeFileSync(marker, 'stuck');
    parentPort.postMessage({ kind: 'ready' });
    // Keep the worker alive; pending requests are intentionally never answered.
    setInterval(() => {}, 60_000);
  } else {
    await import('../../../src/store/workers/runtime.mjs');
  }
}
