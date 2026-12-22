/**
 * 单库验收（真实 rc.4 组件分层取证，零真实模型调用）。
 *
 * 覆盖三条主链：
 * 1. 真实 FakeLlm 代理经 installStrata 自写两笔压缩 → 自动落真实 JSONL →
 *    索引前统计页无事实 → 未启动的生产 IndexCoordinator.notifyPersisted +
 *    runOnce 索引真实日志 → StatsReadService facts 与日志 fold 一致，普通事件不改事实。
 * 2. 真实 legacy JSON 经 installStrata 归档激活 → 真实 AgentScope/pre-step
 *    permit.load 恢复 seed，真实工具调用后释放作用域触发 seal 落真实 SQLite →
 *    关闭 worker 后新 StoreClient/AnchorRepository 逐字段读回；
 *    2B 以真实 agent/AgentScope + 真实 AnchorGateway/AnchorRepository 为底，
 *    测试包装持久化接口扣住写者回执，terminateWriter 后不重排、不落库、不伪装成功。
 * 3. 激活后旧 JSON 源不再产生写入（canary 字节不变、无新 JSON），新值只进同 DB。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import {
  createAgentStack,
  loadHost,
  PROBE_MODEL,
  PROBE_PROVIDER,
  toolCallStream,
} from './harness.js';
import { DEFAULT_PLUGIN_CONFIG, type PluginConfig } from '../../src/config.js';
import type { SnapshotResult } from '../../src/host/adapter.js';
import { installStrata, type StrataInstallation } from '../../src/index.js';
import { AnchorGateway } from '../../src/host/anchor-gateway.js';
import {
  captureSnapshot,
  runtimeFromSnapshot,
  type PersistedAnchorSnapshot,
} from '../../src/core/anchor-snapshot.js';
import { createSessionLogSource } from '../../src/ports/session-log-source.js';
import { IndexCoordinator } from '../../src/indexing/coordinator.js';
import { foldLogPage } from '../../src/indexing/scan.js';
import { StatsReadService } from '../../src/stats/read-service.js';
import { AnchorRepository, type AnchorPersistence } from '../../src/store/anchor-repository.js';
import { IndexRepository } from '../../src/store/index-repository.js';
import { openStore, type StoreClient } from '../../src/store/store-client.js';

type SnapshotOk = Exclude<SnapshotResult, { ok: false }>;

const originalDshHome = process.env.DSH_HOME;

const textOf = (event: any): string =>
  ((event?.data?.message?.content ?? []) as Array<{ type?: string; text?: string }>)
    .filter((b) => b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text as string)
    .join('');

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const SUMMARY_0 = 'User asked to configure Alpha service logging at info level with compact '
  + 'JSON output, and decided to keep the previous file paths verbatim: /var/log/alpha/app.log '
  + 'for the main stream and /var/log/alpha/error.log for errors. The assistant confirmed the '
  + 'chosen levels, the output format, and that no config keys outside logging are touched.';
const SUMMARY_1 = 'User asked for the Beta cache TTL policy and the Gamma report export format. '
  + 'Decisions recorded: Beta entries expire after 300 seconds with stale-while-revalidate for '
  + '60 seconds; Gamma exports are CSV files named gamma-report-YYYYMMDD.csv containing one row '
  + 'per day. Open item: confirm the timezone used for the daily boundary before enabling.';

function listFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full));
    else out.push(full);
  }
  return out;
}

function anchorSeed(overrides: Partial<PersistedAnchorSnapshot> = {}): PersistedAnchorSnapshot {
  return {
    v: 1,
    savedAt: 1_700_000_000_123,
    stepBaselineTokens: 12_000,
    lastNudgeStep: 0,
    deferStreak: 2,
    cursor: { modelStepsCompleted: 0, compressCompleted: 0, nativeCompressCompleted: 0 },
    ...overrides,
  } as PersistedAnchorSnapshot;
}

function withoutSavedAt(snapshot: PersistedAnchorSnapshot): Record<string, unknown> {
  const { savedAt: _savedAt, ...rest } = snapshot as PersistedAnchorSnapshot & Record<string, unknown>;
  return rest;
}

async function readJsonlEvents(ctx: any, sessionId: string): Promise<any[]> {
  const source = createSessionLogSource(ctx.sessionPersistence);
  const handle = await source.open(sessionId, 'read');
  try {
    const page = await handle.read(0, 1000);
    return [...page.events] as any[];
  } finally {
    await handle.close();
  }
}

function legacyEnvelope(record: PersistedAnchorSnapshot): string {
  return JSON.stringify({ version: 1, record });
}

function legacySourcePath(home: string, sessionId: string): string {
  return join(home, 'storages', 'dsh_context_strata', 'anchor', `${sessionId}.json`);
}

function writeLegacySource(home: string, sessionId: string, raw: string): string {
  const path = legacySourcePath(home, sessionId);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, raw, 'utf8');
  return path;
}

function restoreDshHome(): void {
  if (originalDshHome === undefined) delete process.env.DSH_HOME;
  else process.env.DSH_HOME = originalDshHome;
}

describe('single SQLite store acceptance (real rc.4 components)', () => {
  const cleanups: Array<() => unknown> = [];
  const defer = (fn: () => unknown): void => { cleanups.push(fn); };

  afterEach(async () => {
    let firstCleanupError: unknown;
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      try { await fn(); } catch (error) { firstCleanupError ??= error; }
    }
    restoreDshHome();
    if (firstCleanupError !== undefined) throw firstCleanupError;
  });

  function makeTempRoot(prefix: string): { root: string; home: string; dbPath: string; persistenceRoot: string } {
    const root = mkdtempSync(join(tmpdir(), prefix));
    defer(async () => {
      // On Windows the JSONL writer may keep its handle briefly while the
      // agent-loop teardown settles; its 200 ms live buffer timer can still
      // flush once after an explicit agent.scope.dispose() followed by stack
      // teardown. Let that settle before removing, then fail loudly if any
      // artifact remains.
      await delay(300);
      for (let attempt = 0; attempt < 20 && existsSync(root); attempt += 1) {
        try { rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }); } catch { /* retry below */ }
        await delay(50);
        if (existsSync(root)) continue;
        await delay(50);
      }
      if (existsSync(root)) throw new Error(`temporary root was not removed: ${root}`);
    });
    defer(() => restoreDshHome());
    const home = join(root, 'dsh-home');
    const stateDir = join(root, 'state');
    const persistenceRoot = join(root, 'sessions');
    mkdirSync(home, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(persistenceRoot, { recursive: true });
    process.env.DSH_HOME = home;
    return { root, home, dbPath: join(stateDir, 'strata.sqlite'), persistenceRoot };
  }

  it('真实压缩 JSONL 落盘：索引前统计无事实，通知索引后 facts 与日志 fold 逐字段一致，普通事件不造事实', async () => {
    const { home, dbPath, persistenceRoot } = makeTempRoot('strata-single-store-log-');
    process.env.DSH_HOME = home;
    expect(home).toBe(process.env.DSH_HOME);
    const host = await loadHost();
    const config: PluginConfig = {
      ...DEFAULT_PLUGIN_CONFIG,
      storePath: dbPath,
      growthTokens: 10_000_000,
      preserveRecentBlocks: 1,
      promptLocale: 'en',
    };

    let installation: StrataInstallation | undefined;
    let agent: any;
    let stage = 0;
    const picked = { from0: '', to0: '', from1: '', to1: '' };

    const genForCall = (): AsyncGenerator<any> | undefined => {
      stage += 1;
      if (stage === 1 || stage === 3 || stage === 5) {
        return toolCallStream(`accept-status-${stage}`, 'context_status', {});
      }
      if (stage === 7) {
        const snapResult = installation!.adapter.getSnapshot(agent.session, agent, 'step');
        if ((snapResult as { ok?: boolean }).ok === false) {
          throw new Error(`acceptance: snapshot failed ${JSON.stringify(snapResult)}`);
        }
        const blocks = (snapResult as SnapshotOk).surfaceBlocks;
        let start = -1;
        for (let s = 0; s + 7 < blocks.length; s += 1) {
          if (s + 7 > blocks.length - 3) break;
          const window = blocks.slice(s, s + 8);
          if (window.every((b) => b.kind === 'user' || b.kind === 'assistant')) {
            start = s;
            break;
          }
        }
        if (start < 0) {
          throw new Error(`acceptance: no compressible window in ${blocks.map((b) => `${b.id}:${b.kind}`).join(' ')}`);
        }
        picked.from0 = blocks[start].id;
        picked.to0 = blocks[start + 3].id;
        picked.from1 = blocks[start + 4].id;
        picked.to1 = blocks[start + 7].id;
        return toolCallStream('accept-compress', 'context_compress', {
          ranges: [
            { fromBlock: picked.from0, toBlock: picked.to0, topic: 'Alpha logging + Beta/Gamma', summary: SUMMARY_0 },
            { fromBlock: picked.from1, toBlock: picked.to1, summary: SUMMARY_1 },
          ],
        });
      }
      if (stage === 8) return toolCallStream('accept-status-after', 'context_status', {});
      return undefined;
    };

    const stack = await createAgentStack(host, { label: 'single-store-log', persistenceRoot, genForCall });
    defer(() => stack.dispose());
    agent = stack.agent;
    installation = await installStrata(stack.ctx, config);
    defer(() => installation?.dispose());
    const autoCoordinator = installation.indexCoordinator;
    expect(autoCoordinator).toBeDefined();
    await autoCoordinator!.stop();
    defer(() => autoCoordinator!.stop());

    const ask = async (text: string): Promise<void> => {
      agent.followup(host.createUserMessage({
        source: { kind: 'user' }, content: [{ type: 'text', text }],
      }));
      await agent.whenIdle();
    };

    await ask('Question alpha: configure Alpha logging at info level with compact JSON, keeping /var/log/alpha/app.log and /var/log/alpha/error.log.');
    await ask('Question beta: state the Beta cache TTL numbers and the Gamma report CSV naming rule.');
    await ask('Question gamma: recap the Alpha logging paths, Beta TTL and Gamma naming decisions.');
    await ask('Compress the consumed early ranges in one batched context_compress call, then report context_status.');

    expect(stack.calls.length).toBe(9);
    const session = agent.session;
    const sessionId = String(session.id);
    await stack.ctx.sessions.flush(session);

    // 真实 JSONL 后端由宿主自己的 writer 自动落盘（无任何手工 append）。
    const logSnapshots = await stack.ctx.sessionPersistence.list();
    expect(logSnapshots.some((s: any) => String(s.header?.id ?? s.id) === sessionId)).toBe(true);
    const eventsBefore = await readJsonlEvents(stack.ctx, sessionId);
    const liveEvents = session.snapshotEvents() as any[];
    expect(eventsBefore.length).toBeGreaterThan(0);
    expect(eventsBefore.length).toBe(liveEvents.length);
    const startsBefore = eventsBefore.filter(
      (e) => e.type === 'compaction/start' && String(e.data?.compactionId ?? '').startsWith('strata:'),
    );
    expect(startsBefore).toHaveLength(2);
    const foldedBefore = foldLogPage(eventsBefore, { open: [], coveredSeq: -1 });
    const expectedFacts = [...foldedBefore.facts];
    expect(expectedFacts.length).toBe(2);
    expect(expectedFacts.every((f) => f.kind === 'compress')).toBe(true);
    expect(expectedFacts.every((f) => f.startSeq >= 0 && f.endSeq >= f.startSeq)).toBe(true);
    expect(expectedFacts.every((f) => typeof f.grossTokens === 'number' && f.grossTokens > 0)).toBe(true);

    const readerStore = await openStore({ dbPath });
    defer(() => readerStore.close());
    const stats = new StatsReadService(readerStore);
    const factsRequest = { contractVersion: 1, kind: 'facts', sessionId, limit: 50 } as const;
    const pageRequest = { contractVersion: 1, kind: 'page' } as const;

    // 索引前：真实日志已落盘，但统计读模型没有事实。
    const beforeFacts = await stats.read(factsRequest) as any;
    expect(beforeFacts.status).toBe('ok');
    expect(beforeFacts.facts).toEqual([]);
    const beforePage = await stats.read(pageRequest) as any;
    expect(beforePage.status).toBe('ok');
    if (beforePage.availability === 'ready') {
      expect(beforePage.rollup.compressCount).toBe(0);
      expect(beforePage.sessions.find((s: any) => s.sessionId === sessionId)?.compressCount ?? 0).toBe(0);
    } else {
      expect(beforePage.availability).toBe('initializing');
      expect(beforePage.rollup).toBeNull();
      expect(beforePage.sessions).toEqual([]);
    }

    // 未 start：只靠真实 notifyPersisted + runOnce 驱动生产协调器从真实 JSONL 发现、折叠并提交 SQLite。
    let invalidated = 0;
    const coordinator = new IndexCoordinator({
      repository: new IndexRepository(readerStore),
      logSource: createSessionLogSource(stack.ctx.sessionPersistence),
      onInvalidated: () => { invalidated += 1; },
      batchSize: 512,
    });
    defer(() => coordinator.stop());
    coordinator.notifyPersisted(sessionId, { priority: true });
    expect(await coordinator.runOnce()).toBe(true);
    expect(invalidated).toBeGreaterThanOrEqual(1);

    const wireExpected = expectedFacts
      .map((f) => ({ sessionId, ...f }))
      .sort((a, b) => String(a.compactionId).localeCompare(String(b.compactionId)));
    const afterFacts = await stats.read(factsRequest) as any;
    expect(afterFacts.status).toBe('ok');
    expect(afterFacts.availability).toBe('ready');
    const actualFacts = [...afterFacts.facts]
      .sort((a: any, b: any) => String(a.compactionId).localeCompare(String(b.compactionId)));
    expect(actualFacts).toEqual(wireExpected);
    expect(actualFacts).toHaveLength(2);

    const afterPage = await stats.read(pageRequest) as any;
    expect(afterPage.status).toBe('ok');
    expect(afterPage.availability).toBe('ready');
    expect(afterPage.rollup.compressCount).toBe(2);
    const row = afterPage.sessions.find((s: any) => s.sessionId === sessionId);
    expect(row).toBeDefined();
    expect(row.compressCount).toBe(2);
    const sumOf = (key: 'grossTokens' | 'summaryTokens' | 'netTokens'): number | null =>
      expectedFacts.some((f) => typeof f[key] !== 'number')
        ? null
        : expectedFacts.reduce((acc, f) => acc + (f[key] as number), 0);
    expect(afterPage.rollup.grossSum).toBe(sumOf('grossTokens'));
    expect(afterPage.rollup.summarySum).toBe(sumOf('summaryTokens'));
    expect(afterPage.rollup.netSum).toBe(sumOf('netTokens'));
    expect(row.grossSum).toBe(sumOf('grossTokens'));
    expect(row.summarySum).toBe(sumOf('summaryTokens'));
    expect(row.netSum).toBe(sumOf('netTokens'));

    // 普通问答再追加真实事件（无压缩）：日志变长，重新通知索引后事实逐字段不变。
    await ask('One ordinary follow-up question after indexing: confirm the already recorded decisions briefly.');
    await stack.ctx.sessions.flush(session);
    const eventsAfter = await readJsonlEvents(stack.ctx, sessionId);
    expect(eventsAfter.length).toBeGreaterThan(eventsBefore.length);
    const startsAfter = eventsAfter.filter(
      (e) => e.type === 'compaction/start' && String(e.data?.compactionId ?? '').startsWith('strata:'),
    );
    expect(startsAfter).toHaveLength(2);
    const foldedAfter = foldLogPage(eventsAfter, { open: [], coveredSeq: -1 });
    expect(foldedAfter.facts).toEqual(expectedFacts);

    coordinator.notifyPersisted(sessionId, { priority: true });
    expect(await coordinator.runOnce()).toBe(true);
    const finalFacts = await stats.read(factsRequest) as any;
    expect(finalFacts.status).toBe('ok');
    expect(finalFacts.facts).toEqual(afterFacts.facts);
    const finalPage = await stats.read(pageRequest) as any;
    expect(finalPage.rollup.compressCount).toBe(2);
  }, 60_000);

  it('真实 legacy seed 由真实 pre-step permit.load 恢复；真实工具调用后释放 AgentScope，最终锚定值在 SQLite 可由新 StoreClient/AnchorRepository 读回', async () => {
    const { home, dbPath, persistenceRoot } = makeTempRoot('strata-single-store-anchor-');
    process.env.DSH_HOME = home;
    const host = await loadHost();
    const config: PluginConfig = {
      ...DEFAULT_PLUGIN_CONFIG,
      storePath: dbPath,
      growthTokens: 10_000_000,
      preserveRecentBlocks: 1,
      promptLocale: 'en',
    };

    const seed = anchorSeed({ deferStreak: 2 });
    const rawSeed = legacyEnvelope(seed);
    let seedPath = '';
    let archived: string[] = [];
    let installation: StrataInstallation | undefined;
    let installationDisposed = false;
    const disposeInstallation = async (): Promise<void> => {
      if (installation === undefined || installationDisposed) return;
      installationDisposed = true;
      await installation.dispose();
    };
    const stack = await createAgentStack(host, {
      label: 'single-store-anchor',
      persistenceRoot,
      genForCall: (callNo) => callNo === 1
        ? toolCallStream('accept-anchor-status', 'context_status', {})
        : undefined,
    });
    defer(() => stack.dispose());
    const agent = stack.agent;
    const sessionId = String(agent.session.id);
    seedPath = writeLegacySource(home, sessionId, rawSeed);
    defer(disposeInstallation);

    installation = await installStrata(stack.ctx, config);
    await installation.indexCoordinator?.stop();

    // 激活即归档：旧源移除，归档保留原始字节。
    expect(existsSync(seedPath)).toBe(false);
    const backupRoot = join(home, 'backup', 'dsh-context-strata');
    archived = listFiles(backupRoot).filter((f) => basename(f) === `${sessionId}.json`);
    expect(archived).toHaveLength(1);
    expect(readFileSync(archived[0]!, 'utf8')).toBe(rawSeed);

    agent.followup(host.createUserMessage({
      source: { kind: 'user' }, content: [{ type: 'text', text: 'Please check the current context status.' }],
    }));
    await agent.whenIdle();

    const events = agent.session.snapshotEvents() as any[];
    const results = events.filter((e) => e.type === 'tool/result');
    expect(results.map(textOf).some((t) => t.includes('context_status'))).toBe(true);
    expect(JSON.stringify(events)).toContain('accept-anchor-status');

    const finalRuntime = installation.store.getOwned(agent, sessionId);
    expect(finalRuntime).toBeDefined();
    // seed 独有标记：来自真实 legacy JSON 的 permit.load/acceptSnapshot，非新建 runtime。
    expect(finalRuntime!.stepBaselineTokens).toBe(12_000);
    expect(finalRuntime!.defer.streak).toBe(2);
    expect(finalRuntime!.incrementsCursor?.modelStepsCompleted).toBeGreaterThanOrEqual(1);
    const expected = captureSnapshot(finalRuntime!, 1_700_000_000_999);

    // 真实 AgentScope 释放：触发 agent.ctx.effect 清理 → permit seal → 真实 AnchorRepository.save。
    await agent.scope.dispose();
    expect(installation.store.getOwned(agent, sessionId)).toBeUndefined();

    await disposeInstallation();

    const verifyStore = await openStore({ dbPath });
    defer(() => verifyStore.close());
    const stored = await new AnchorRepository(verifyStore).load(sessionId);
    expect(stored).toBeDefined();
    expect(withoutSavedAt(stored!)).toEqual(withoutSavedAt(expected));
    expect(stored!.savedAt).toBeGreaterThan(seed.savedAt);
    // 归档原件不被再次写入或改写。
    expect(readFileSync(archived[0]!, 'utf8')).toBe(rawSeed);
  }, 60_000);

  it('写者不回执：真实 agent 的 permit 经 terminateWriter 后不重排、不成功写库（分层测试包装器明确标注）', async () => {
    // 分层边界：agent/AgentScope/pre-step、AnchorGateway 与真实 SQLite AnchorRepository
    // 均为生产组件；仅 AnchorPersistence.save 的"不回执"由下列测试包装器扣住
    // （不回执 -> terminateWriter 时以 retryable 错误拒绝待决 Promise），
    // 模拟超时/终止时未收到 worker 回执，不是真实 worker 故障注入。
    const { home, dbPath, persistenceRoot } = makeTempRoot('strata-single-store-unack-');
    process.env.DSH_HOME = home;
    const host = await loadHost();
    const config: PluginConfig = {
      ...DEFAULT_PLUGIN_CONFIG,
      storePath: dbPath,
      growthTokens: 10_000_000,
      preserveRecentBlocks: 1,
      promptLocale: 'en',
    };

    const stack = await createAgentStack(host, { label: 'single-store-unack', persistenceRoot });
    defer(() => stack.dispose());
    const agent = stack.agent;
    const sessionId = String(agent.session.id);

    let installation: StrataInstallation | undefined;
    defer(() => installation?.dispose());
    installation = await installStrata(stack.ctx, config);
    await installation.indexCoordinator?.stop();

    const realStore = await openStore({ dbPath });
    defer(() => realStore.close());
    const realRepo = new AnchorRepository(realStore);
    const seed = anchorSeed({ deferStreak: 1 });
    await realRepo.save(sessionId, seed);
    expect(await realRepo.load(sessionId)).toEqual(seed);

    const saves: Array<{ sessionId: string; snapshot: PersistedAnchorSnapshot }> = [];
    const pending: Array<{
      snapshot: PersistedAnchorSnapshot;
      resolve: () => void;
      reject: (error: unknown) => void;
    }> = [];
    let terminated = false;

    const withholdingWriter: AnchorPersistence = {
      load: (id) => realRepo.load(id),
      save: (id, snapshot) => {
        saves.push({ sessionId: id, snapshot });
        return new Promise<void>((resolve, reject) => {
          pending.push({ snapshot, resolve, reject });
        });
      },
      terminateWriter: async () => {
        await realRepo.terminateWriter();
        terminated = true;
        for (const p of pending.splice(0)) {
          p.reject(Object.assign(new Error('synthetic writer termination without receipt (test double)'), {
            retryable: true,
          }));
        }
      },
    };

    const warnings: string[] = [];
    const gateway = new AnchorGateway(withholdingWriter, {
      retryDelayMs: 5,
      maxRetries: 5,
      onWarn: (message, error) => { warnings.push(`${message}: ${String((error as Error)?.message ?? error)}`); },
    });
    defer(() => gateway.sealAll());

    const handle = gateway.acquire(agent, sessionId);
    expect(handle).toBeDefined();
    expect(await handle!.load()).toEqual(seed);
    expect(handle!.persistenceAllowed).toBe(true);

    const nextRuntime = runtimeFromSnapshot(anchorSeed({ deferStreak: 9 }), installation.config, 12_000);
    handle!.save(nextRuntime, { immediate: true });
    await delay(10);

    // 保存已交给测试包装器（单次），真实 store 尚未收到，写者扣住回执。
    expect(saves).toHaveLength(1);
    expect(saves[0]!.snapshot.deferStreak).toBe(9);
    expect(pending).toHaveLength(1);
    expect(terminated).toBe(false);

    let sealResolved = false;
    const sealing = handle!.seal().then(() => { sealResolved = true; });
    await delay(15);
    expect(sealResolved).toBe(false);
    expect(handle!.sealed).toBe(true);
    expect(handle!.inFlightCount).toBe(1);
    expect(handle!.pendingCount).toBe(1);
    expect(saves).toHaveLength(1);

    await gateway.terminateWriter();
    await sealing;
    expect(terminated).toBe(true);
    expect(sealResolved).toBe(true);

    // 超过 retryDelayMs 多次：封存后的失败不重排、不重试、不被当作成功写库。
    await delay(40);
    expect(saves).toHaveLength(1);
    expect(handle!.inFlightCount).toBe(0);
    expect(handle!.pendingCount).toBe(0);
    expect(handle!.sealed).toBe(true);
    expect(warnings.some((w) => w.includes('anchor-gateway write'))).toBe(true);

    // 读回真实 SQLite：仍是旧 seed，而非被扣住的 deferStreak=9。
    const verifyStore = await openStore({ dbPath });
    defer(() => verifyStore.close());
    const stored = await new AnchorRepository(verifyStore).load(sessionId);
    expect(stored).toEqual(seed);
    expect(stored!.deferStreak).toBe(1);
  }, 60_000);

  it('同 DB 无旧 JSON 双写：激活后旧源 canary 字节与归档原件不变、无新 JSON，新锚定值只写入 SQLite', async () => {
    const { home, dbPath, persistenceRoot } = makeTempRoot('strata-single-store-nowrite-');
    process.env.DSH_HOME = home;
    const host = await loadHost();
    const config: PluginConfig = {
      ...DEFAULT_PLUGIN_CONFIG,
      storePath: dbPath,
      growthTokens: 10_000_000,
      preserveRecentBlocks: 1,
      promptLocale: 'en',
    };

    let installation: StrataInstallation | undefined;
    let installationDisposed = false;
    const disposeInstallation = async (): Promise<void> => {
      if (installation === undefined || installationDisposed) return;
      installationDisposed = true;
      await installation.dispose();
    };
    const stack = await createAgentStack(host, {
      label: 'single-store-nowrite',
      persistenceRoot,
      genForCall: (callNo) => callNo === 1
        ? toolCallStream('nowrite-status', 'context_status', {})
        : undefined,
    });
    defer(() => stack.dispose());
    defer(disposeInstallation);
    const agent = stack.agent;
    const sessionId = String(agent.session.id);
    const seed = anchorSeed({ deferStreak: 4 });
    const rawSeed = legacyEnvelope(seed);
    const sourcePath = writeLegacySource(home, sessionId, rawSeed);

    installation = await installStrata(stack.ctx, config);
    await installation.indexCoordinator?.stop();
    expect(existsSync(sourcePath)).toBe(false);
    const backupRoot = join(home, 'backup', 'dsh-context-strata');
    const archived = listFiles(backupRoot).filter((f) => basename(f) === `${sessionId}.json`);
    expect(archived).toHaveLength(1);
    const archivedRaw = readFileSync(archived[0]!, 'utf8');
    expect(archivedRaw).toBe(rawSeed);

    // 激活后旧路径仅留下本测试写入的 canary；之后任何旧源写入都会破坏它。
    const canary = '{"canary":"must-not-be-touched"}';
    writeFileSync(sourcePath, canary, 'utf8');
    const sourceDir = join(sourcePath, '..');
    expect(readdirSync(sourceDir)).toEqual([`${sessionId}.json`]);

    agent.followup(host.createUserMessage({
      source: { kind: 'user' }, content: [{ type: 'text', text: 'Report context status after activation.' }],
    }));
    await agent.whenIdle();

    const finalRuntime = installation.store.getOwned(agent, sessionId);
    expect(finalRuntime).toBeDefined();
    expect(finalRuntime!.stepBaselineTokens).toBe(12_000);
    expect(finalRuntime!.defer.streak).toBe(4);
    const expected = captureSnapshot(finalRuntime!, 1_700_000_000_999);

    await agent.scope.dispose();
    expect(installation.store.getOwned(agent, sessionId)).toBeUndefined();
    await disposeInstallation();

    // 旧源：仍只有 canary 文件且内容逐字节不变，无任何新增/重建的 JSON。
    expect(readdirSync(sourceDir)).toEqual([`${sessionId}.json`]);
    expect(readFileSync(sourcePath, 'utf8')).toBe(canary);
    expect(listFiles(join(home, 'storages', 'dsh_context_strata', 'anchor'))).toHaveLength(1);
    // 归档原始字节不变。
    expect(readFileSync(archived[0]!, 'utf8')).toBe(archivedRaw);
    expect(listFiles(backupRoot).filter((f) => basename(f) === `${sessionId}.json`)).toHaveLength(1);

    // 新值确实只写进同 DB（可新开 StoreClient/AnchorRepository 读回）。
    const verifyStore = await openStore({ dbPath });
    defer(() => verifyStore.close());
    const stored = await new AnchorRepository(verifyStore).load(sessionId);
    expect(stored).toBeDefined();
    expect(withoutSavedAt(stored!)).toEqual(withoutSavedAt(expected));
    expect(stored!.savedAt).toBeGreaterThan(seed.savedAt);
    expect(stored!.deferStreak).toBe(4);
  }, 60_000);
});
