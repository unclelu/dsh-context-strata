/**
 * 宿主持久化日志的窄端口：只读列举、元数据与分页读取。
 * 本模块不写宿主日志、不碰数据库，也不依赖具体后端实现。
 */
import { createHash } from 'node:crypto';
import type { SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session';

export type SessionLogSnapshot = {
  readonly header: SessionHeader;
  readonly revision: unknown;
  readonly eventCount?: number;
  readonly formatStatus?: 'current' | 'migration-required';
};

export type SessionLogReadResult = { readonly events: readonly SessionEvent[] };

/** 与 rc.4 SessionHandle 的只读面同形。 */
export type SessionLogHandle = {
  readonly id: string;
  readonly header: SessionHeader;
  read(offset?: number, length?: number, options?: { signal?: AbortSignal }): Promise<SessionLogReadResult>;
  close(): Promise<void>;
};

/** 与 rc.4 SessionPersistence 的只读子集同形。 */
export type SessionLogPersistence = {
  list(options?: { signal?: AbortSignal }): Promise<readonly SessionLogSnapshot[]>;
  stat(id: string, options?: { signal?: AbortSignal }): Promise<SessionLogSnapshot | undefined>;
  open(id: string, access: 'read', options?: { signal?: AbortSignal }): Promise<SessionLogHandle>;
};

/** 错误只分三类：确实缺失、可重试的暂时失败、格式或版本不可理解。 */
export type LogFailureKind = 'missing' | 'temporary' | 'unintelligible';

export class LogSourceError extends Error {
  readonly kind: LogFailureKind;
  readonly code: string;
  constructor(kind: LogFailureKind, code: string, message: string) {
    super(message);
    this.name = 'LogSourceError';
    this.kind = kind;
    this.code = code;
  }
}

function errorName(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'name' in error && typeof error.name === 'string') {
    return error.name;
  }
  return '';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 把后端异常收敛为稳定类别。缺失只认宿主明确的 NotFound；损坏、未知格式或
 * 不支持的版本属于不可自动重试的格式失败；其余（锁、IO、句柄关闭等）都是暂时失败。
 */
export function classifySessionLogError(error: unknown): LogSourceError {
  if (error instanceof LogSourceError) return error;
  const name = errorName(error);
  if (name === 'SessionPersistenceNotFoundError') {
    return new LogSourceError('missing', 'log-missing', errorMessage(error));
  }
  if (name === 'SessionPersistenceCorruptionError') {
    return new LogSourceError('unintelligible', 'log-corrupt', errorMessage(error));
  }
  if (name === 'SessionFormatUnsupportedError' || name === 'SessionValidationError') {
    return new LogSourceError('unintelligible', 'log-format-unsupported', errorMessage(error));
  }
  if (name === 'PermanentLogError') {
    return new LogSourceError('unintelligible', 'malformed-compaction-log', errorMessage(error));
  }
  if (name === 'AbortError' || name === 'TimeoutError') {
    return new LogSourceError('temporary', 'log-read-aborted', errorMessage(error));
  }
  return new LogSourceError('temporary', `log-read-failed:${name || 'Error'}`, errorMessage(error));
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('non-finite number in session header');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (item === undefined) throw new Error('undefined array item in session header');
    }
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).filter((key) => record[key] !== undefined).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
  }
  throw new Error('unsupported value in session header');
}

/**
 * 不可变会话头的规范化摘要，带口径版本。只取 header，不混入列表位置、修订
 * 或其他易变运行时状态；相同头跨进程得到相同身份，任何重建的新头都会改变身份。
 */
export function sessionLogIdentity(header: SessionHeader): string {
  const digest = createHash('sha256').update(canonicalJson(header), 'utf8').digest('hex');
  return `v1:sha256:${digest}`;
}

/** 构造协调器依赖的窄端口，并把每个后端调用异常归一到 LogSourceError。 */
export function createSessionLogSource(persistence: SessionLogPersistence): SessionLogPersistence {
  const call = async <T>(operation: string, fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (error) {
      const classified = classifySessionLogError(error);
      // 保留分类，同时为日志提供调用位置；不回传可能含用户内容的异常原文。
      throw new LogSourceError(classified.kind, classified.code, `${operation}: ${classified.message}`.slice(0, 400));
    }
  };
  return {
    list: (options) => call('open-list', () => persistence.list(options)),
    stat: (id, options) => call('open-stat', () => persistence.stat(id, options)),
    open: (id, access, options) => call('open-read', async () => {
      const handle = await persistence.open(id, access, options);
      return {
        id: handle.id,
        header: handle.header,
        read: (offset, length, readOptions) => call('read', () => handle.read(offset, length, readOptions)),
        close: () => handle.close(),
      };
    }),
  };
}
