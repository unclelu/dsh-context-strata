#!/usr/bin/env node
/**
 * 验收脚本：真实打包 tarball，在解包目录加载生产 dist，经真实 SQLite Worker
 * 写入一笔事实并读回统计。只依赖 Node/npm/tar 与本仓库既有依赖；临时物放根目录
 * tmp/ 或系统临时目录并清理。不发布、不提交、不启动宿主服务。
 *
 * 用法：node scripts/verify-dist-package.mjs [--json-out <file>]
 * 退出码非 0 表示清单、加载、Worker 启动或读写读回任一失败。
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const outArg = args.indexOf('--json-out');
const outFile = outArg >= 0 ? resolve(args[outArg + 1] ?? '') : undefined;
const startedAt = new Date().toISOString();
// 在项目 tmp/ 下解包，使 peer/运行依赖按已安装宿主的 node_modules 解析，
// 等价于宿主 profile 里安装本包；不引用仓库的 src/ 或 dist/。
const tempRoot = join(root, 'tmp');
mkdirSync(tempRoot, { recursive: true });
const dir = mkdtempSync(join(tempRoot, 'strata-dist-verify-'));
const report = { startedAt, root, ok: false, checks: {}, error: null };
let store;

const assert = (condition, message) => {
  if (!condition) throw new Error(message);
};

try {
  // npm pack 会执行 prepack（若配置）；本包无 prepack，产物来自既有 dist。
  const packed = JSON.parse(execFileSync('npm', [
    'pack', '--json', '--pack-destination', dir,
  ], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], shell: process.platform === 'win32' }));
  const info = packed[0];
  assert(info && info.filename, 'npm pack 未返回 tarball 名');
  const tarball = join(dir, info.filename);
  report.tarball = { bytes: info.size, entryCount: info.entryCount, filename: info.filename };
  const files = info.files.map((item) => item.path);
  const required = [
    'package.json', 'client.js', 'cordis.patch.yml', 'README.md',
    'dist/index.js',
    'dist/store/workers/runtime.mjs',
    'dist/store/workers/schema.mjs',
    'dist/store/workers/index-transactions.mjs',
    'dist/store/workers/stats-queries.mjs',
    'dist/store/workers/anchor-transactions.mjs',
    'dist/store/workers/anchor-import-transactions.mjs',
    'dist/core/stats-model.mjs',
  ];
  const missing = required.filter((path) => !files.includes(path));
  report.checks.manifest = { ok: missing.length === 0, required, missing, files };
  assert(missing.length === 0, `tarball 缺文件：${missing.join(', ')}`);

  const extractDir = join(dir, 'unpacked');
  mkdirSync(extractDir, { recursive: true });
  execFileSync('tar', ['-xzf', tarball, '-C', extractDir]);
  const pkgRoot = join(extractDir, 'package');
  assert(existsSync(join(pkgRoot, 'dist/store/store-client.js')), '解包后缺少 store-client.js');

  // 从解包后的生产文件加载；不引用仓库 src 或 dist 的任何模块。
  const entry = await import(pathToFileURL(join(pkgRoot, 'dist/index.js')).href);
  const storeMod = await import(pathToFileURL(join(pkgRoot, 'dist/store/store-client.js')).href);
  const repoMod = await import(pathToFileURL(join(pkgRoot, 'dist/store/index-repository.js')).href);
  const readMod = await import(pathToFileURL(join(pkgRoot, 'dist/stats/read-service.js')).href);
  report.checks.entryLoad = {
    ok: typeof entry.installStrata === 'function' && typeof entry.ContextStrata === 'function',
    exports: Object.keys(entry).sort(),
  };
  assert(report.checks.entryLoad.ok, '解包后的 dist/index.js 未导出装配入口');

  const dbPath = join(dir, 'packed.sqlite3');
  store = await storeMod.openStore({ dbPath, readWorkers: 1, readWatchIntervalMs: 20 });
  const diagnostics = await store.read({ op: 'diagnostics' });
  const repo = new repoMod.IndexRepository(store);
  const sessionId = 'packed-verify-1';
  const identity = 'packed-identity';
  await repo.registerSource({ sessionId, logIdentity: identity, targetSeq: 2, now: 1000 });
  const lease = await repo.claim({ sessionId, owner: 'packed-verify', now: 1000, leaseMs: 10000 });
  assert(lease, '无法认领打包验证来源');
  await repo.commitBatch({
    lease: { sessionId: lease.sessionId, owner: lease.owner, epoch: lease.epoch },
    now: 1001, baseline: lease.baseline, mode: 'append', logIdentity: identity,
    targetSeq: 2, coveredSeq: 2, readOffset: 3, indexerVersion: 1,
    facts: [{ compactionId: 'strata:packed-1', kind: 'compress', startSeq: 0, endSeq: 1, completedAt: 1700000000000, recordedAt: 1700000000000, grossTokens: 100, summaryTokens: 30, netTokens: 70, meterVersion: 1 }],
    open: [], outcome: { status: 'ready' },
  });
  const service = new readMod.StatsReadService(store);
  const page = await service.read({ contractVersion: 1, kind: 'page', limit: 10 });
  assert(page.status === 'ok', `统计页失败：${JSON.stringify(page)}`);
  assert(page.rollup?.compressCount === 1 && page.rollup?.netSum === 70, `读回汇总不符：${JSON.stringify(page.rollup)}`);
  assert(page.sessions?.[0]?.sessionId === sessionId, '会话榜未读到刚写入的来源');
  report.checks.workerRoundTrip = {
    ok: true, userVersion: diagnostics.userVersion, tables: diagnostics.tables,
    rollup: page.rollup, sessions: page.sessions?.map((item) => item.sessionId),
    dbBytes: readFileSync(dbPath).length,
  };
  await store.close();
  store = undefined;
  report.ok = true;
} catch (error) {
  report.error = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  process.exitCode = 1;
} finally {
  try { await store?.close(); } catch { /* best effort */ }
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* temp cleanup is best effort */ }
  report.finishedAt = new Date().toISOString();
  if (outFile) {
    mkdirSync(dirname(outFile), { recursive: true });
    writeFileSync(outFile, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }
}

const { files, ...manifest } = report.checks.manifest ?? {};
process.stdout.write(`${JSON.stringify({ ...report, checks: { ...report.checks, manifest } }, null, 2)}\n`);
