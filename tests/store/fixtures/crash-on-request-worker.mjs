import { parentPort, workerData } from 'node:worker_threads';

// Test-only Worker URL: behaves like a ready store Worker, then dies from
// inside the Worker when it receives the probe request. This is deliberately
// not Worker.terminate(): the main process must recover from an unexpected exit.
if (typeof workerData.dbPath !== 'string') throw new Error('dbPath is required');
parentPort.postMessage({ kind: 'ready' });
parentPort.on('message', (message) => {
  if (message.kind === 'request' && message.request?.op === 'probe-crash') {
    process.exit(17);
  }
  if (message.kind === 'request' && message.request?.op === 'diagnostics') {
    parentPort.postMessage({
      kind: 'reply',
      id: message.id,
      ok: true,
      value: {
        userVersion: 3,
        journalMode: 'wal',
        foreignKeys: 1,
        queryOnly: workerData.mode === 'read' ? 1 : 0,
        tables: [],
      },
    });
  }
  if (message.kind === 'close') {
    parentPort.postMessage({ kind: 'reply', id: message.id, ok: true, value: null });
  }
});
