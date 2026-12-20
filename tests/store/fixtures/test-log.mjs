/**
 * 真实子进程验收测试的只读日志替身：只实现宿主 SessionLogPersistence 窄端口，
 * 事件全部在子进程内存中确定性生成；Store/Worker/SQLite/Coordinator 均为产品代码。
 */

export const CHECKPOINT_TEXT = 'summary line\n\n[originals: h1..h2 · context_retrieve]';

export function makeHeader(sessionId, createdAt = 1_700_000_000_000) {
  return { version: 4, id: sessionId, createdAt, cwd: 'D:\\work', isSeeded: false };
}

/** 一次完整 compress 的四条宿主事件，折叠后恰好产出一条已完成 fact。 */
export function compactionEvents(compactionId, startSeq, gross, time) {
  return [
    { seq: startSeq, time, type: 'compaction/start', data: { compactionId, turn: 1 } },
    {
      seq: startSeq + 1,
      time: time + 1,
      type: 'compaction/summary',
      data: {
        compactionId,
        turn: 1,
        summary: [{ type: 'text', text: 'model summary only' }],
        shadowedRange: { startSeq: 10, endSeq: 11 },
        shadowedSeqs: [10, 11],
        shadowedTokenCount: gross,
        provider: 'p',
        model: 'm',
      },
    },
    {
      seq: startSeq + 2,
      time: time + 2,
      type: 'user/message',
      data: {
        role: 'user',
        content: [{ type: 'text', text: CHECKPOINT_TEXT }],
        source: { kind: 'compact-checkpoint', compactionId },
      },
      surfaceOp: { op: 'replace', startSeq: 10, endSeq: 11 },
      sourceEventSeqs: [10, 11],
    },
    { seq: startSeq + 3, time: time + 3, type: 'compaction/end', data: { compactionId, turn: 1 } },
  ];
}

function abortError() {
  const error = new Error('The operation was aborted');
  error.name = 'AbortError';
  return error;
}

function missingError(sessionId) {
  const error = new Error(`missing test session ${sessionId}`);
  error.name = 'SessionPersistenceNotFoundError';
  return error;
}

function sleep(ms, signal) {
  if (!ms) {
    if (signal?.aborted) return Promise.reject(abortError());
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export class MemoryLog {
  /** @param {Record<string, any>} specs */
  constructor(specs = {}) {
    this.sessions = new Map();
    for (const [id, spec] of Object.entries(specs)) this.addSession(id, spec);
  }

  addSession(sessionId, spec = {}) {
    const session = {
      header: makeHeader(sessionId, spec.headerCreatedAt ?? 1_700_000_000_000),
      events: [],
      nextCompaction: 1,
      readDelayMs: spec.readDelayMs ?? 0,
      grossStart: spec.grossStart ?? 100,
      grossStep: spec.grossStep ?? 50,
      timeStart: spec.timeStart ?? 1_000_000,
      timeStep: spec.timeStep ?? 1_000,
    };
    this.sessions.set(sessionId, session);
    const count = Math.max(0, spec.compactions ?? 0);
    for (let i = 0; i < count; i += 1) this.appendCompaction(sessionId);
    return this.sessions.get(sessionId);
  }

  appendCompaction(sessionId) {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`unknown test session ${sessionId}`);
    const index = session.nextCompaction - 1;
    // Product folding only accepts this plugin's own compress transactions, whose
    // compaction id carries the real `strata:` prefix (see core/projection.ts).
    const compactionId = `strata:${sessionId}:c${session.nextCompaction}`;
    const gross = session.grossStart + session.grossStep * index;
    const time = session.timeStart + session.timeStep * index;
    session.events.push(...compactionEvents(compactionId, session.events.length, gross, time));
    session.nextCompaction += 1;
  }

  snapshot(session) {
    return {
      header: session.header,
      revision: session.events.length,
      eventCount: session.events.length,
    };
  }

  async list(options = {}) {
    if (options.signal?.aborted) throw abortError();
    return [...this.sessions.values()].map((session) => this.snapshot(session));
  }

  async stat(sessionId, options = {}) {
    if (options.signal?.aborted) throw abortError();
    const session = this.sessions.get(sessionId);
    if (!session) throw missingError(sessionId);
    return this.snapshot(session);
  }

  async open(sessionId, _access, options = {}) {
    if (options.signal?.aborted) throw abortError();
    const session = this.sessions.get(sessionId);
    if (!session) throw missingError(sessionId);
    return {
      id: sessionId,
      header: session.header,
      read: async (offset = 0, length, readOptions = {}) => {
        await sleep(session.readDelayMs, readOptions.signal);
        const start = offset ?? 0;
        const end = length === undefined ? undefined : start + length;
        return { events: session.events.slice(start, end) };
      },
      close: async () => undefined,
    };
  }
}
