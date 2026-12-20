/**
 * 测试专用 Worker 入口：先安装只读观测钩子，再把请求全部交给真实产品运行时。
 *
 * - STRATA_SQL_TRACE：只记录写 Worker 的 BEGIN IMMEDIATE / COMMIT 事件，不改变 SQL。
 * - STRATA_HOLD_REPLY_FILE：在真实 commitBatch 事务已提交、runtime 发出回执时，
 *   先写落盘标记，再扣住回执；用于让主进程在真实回执到达前 process.exit。
 */
import { DatabaseSync } from 'node:sqlite';
import { appendFileSync, writeFileSync } from 'node:fs';
import { MessagePort, workerData } from 'node:worker_threads';

const tracePath = process.env.STRATA_SQL_TRACE;
if (tracePath && workerData.mode === 'write') {
  const originalExec = DatabaseSync.prototype.exec;
  DatabaseSync.prototype.exec = function tracedExec(sql, ...args) {
    if (sql === 'BEGIN IMMEDIATE') {
      const result = originalExec.call(this, sql, ...args);
      appendFileSync(tracePath, `${JSON.stringify({ event: 'begin', pid: process.pid, at: Date.now() })}\n`);
      return result;
    }
    if (sql === 'COMMIT') {
      const result = originalExec.call(this, sql, ...args);
      appendFileSync(tracePath, `${JSON.stringify({ event: 'commit', pid: process.pid, at: Date.now() })}\n`);
      return result;
    }
    return originalExec.call(this, sql, ...args);
  };
}

const holdPath = process.env.STRATA_HOLD_REPLY_FILE;
if (holdPath) {
  const holdMs = Number(process.env.STRATA_HOLD_REPLY_MS ?? 1500);
  const originalPost = MessagePort.prototype.postMessage;
  MessagePort.prototype.postMessage = function heldPost(message, ...args) {
    const value = message?.kind === 'reply' && message.ok === true ? message.value : null;
    if (
      value
      && value.applied === true
      && typeof value.factsInserted === 'number'
      && typeof value.factsTotal === 'number'
    ) {
      writeFileSync(holdPath, JSON.stringify({
        stage: 'worker-commit-persisted-reply-withheld',
        pid: process.pid,
        heldAt: Date.now(),
        value,
      }));
      setTimeout(() => {
        try { originalPost.call(this, message, ...args); } catch { /* main process exited */ }
      }, holdMs);
      return;
    }
    return originalPost.call(this, message, ...args);
  };
}

await import('../../../dist/store/workers/runtime.mjs');
