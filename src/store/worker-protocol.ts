export type StoreFailureCode =
  | 'busy'
  | 'readonly'
  | 'disk-full'
  | 'schema-newer'
  | 'corrupt'
  | 'network-path'
  | 'invalid-request'
  | 'lease-lost'
  | 'base-changed'
  | 'stale-read-model'
  | 'worker-exited'
  | 'closed'
  | 'unavailable';

export type StoreFailure = {
  code: StoreFailureCode;
  retryable: boolean;
  detail: string;
};

export class StoreFailureError extends Error {
  readonly code: StoreFailureCode;
  readonly retryable: boolean;

  constructor(failure: StoreFailure) {
    super(`${failure.code}: ${failure.detail}`);
    this.name = 'StoreFailureError';
    this.code = failure.code;
    this.retryable = failure.retryable;
  }
}

export function isStoreFailure(error: unknown, code?: StoreFailureCode): boolean {
  if (!(error instanceof StoreFailureError)) return false;
  return code === undefined || error.code === code;
}

export type DiagnosticsRequest = { op: 'diagnostics' };
export type MaintenanceRequest = { op: 'maintenance' };
export type MaintenanceResult = {
  vacuum: 'done' | 'skipped-clean';
  checkpoint: 'merged' | 'busy' | 'failed';
  optimize: 'done' | 'failed';
  beforeBytes: number;
  afterBytes: number;
  freedBytes: number;
  freedPages: number;
  durationMs: number;
};
export type StoreRequest = DiagnosticsRequest | MaintenanceRequest | { op: string; [key: string]: unknown };

export type WorkerReply =
  | { kind: 'ready' }
  | { kind: 'fatal'; error: StoreFailure }
  | { kind: 'data-version'; version: number }
  | { kind: 'reply'; id: number; ok: true; value: unknown }
  | { kind: 'reply'; id: number; ok: false; error: StoreFailure };
