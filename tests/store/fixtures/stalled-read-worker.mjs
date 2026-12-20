import { parentPort, workerData } from 'node:worker_threads';

// Test-only Worker URL: writes use the real runtime; reads accept requests but
// never answer, exposing an in-flight read that must fail when terminated.
if (workerData.mode === 'write') {
  await import('../../../src/store/workers/runtime.mjs');
} else {
  parentPort.postMessage({ kind: 'ready' });
}
