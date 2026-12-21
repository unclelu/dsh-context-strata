import { defineConfig } from 'vitest/config';

// @ts-ignore -- 本项目 lib 无 Node 类型面（ES2022），node:fs 仅运行时存在
import { readFileSync } from 'node:fs';

/**
 * 宿主包不在项目依赖中（harness 以绝对路径动态加载）。
 * src/ 中极少量运行时 bare import（cordis Service 基类、dsh-compaction
 * 检查点 source 构造、dsh-llm createUserMessage、zod 状态 schema、
 * schemastery 配置镜像、token-meter/estimate、dsh-session eligibility 谓词）在此别名到
 * 宿主安装位置；类型面由 tsconfig.host.json 的 paths 同口径解析。
 * 0.3.0-rc.1：dsh-session/surface 子路径已移除（谓词改根入口导出），
 * zod 提升至 dsh 包根 node_modules。
 *
 * 宿主根解析（本机绝对路径回落已删除）：
 * 优先读生成文件 tsconfig.host.json（scripts/gen-host-paths.mjs 产出，已解析
 * DSH_HOST_MODULES / npm root -g），回落同名环境变量；两者皆无 → 显式抛错，
 * 不再回落任何本机绝对路径。与 tests/host-contract/harness.ts 的 HOST_ROOT
 * 同源约定（pnpm test / typecheck 脚本前置运行生成脚本）。
 */
function hostRootFromGenerated(): string | undefined {
  try {
    const raw = readFileSync('tsconfig.host.json', 'utf8') as string;
    const parsed = JSON.parse(raw) as {
      compilerOptions?: { paths?: Record<string, string[] | undefined> };
    };
    const cordisPath = parsed?.compilerOptions?.paths?.['@deepseek-ai/cordis']?.[0];
    if (typeof cordisPath === 'string') {
      return cordisPath.replace(/\/cordis\/lib\/types\/index\.d\.ts$/, '');
    }
  } catch {
    // 生成文件缺失/损坏时回落 env 与默认值（pnpm test 脚本会先行生成）
  }
  return undefined;
}

const HOST_ROOT: string =
  hostRootFromGenerated()
  ?? (globalThis as any).process?.env?.DSH_HOST_MODULES
  ?? (() => {
    throw new Error(
      '[vitest.config] host root unresolved: tsconfig.host.json missing and DSH_HOST_MODULES unset; '
      + 'run `node scripts/gen-host-paths.mjs` (pnpm test/typecheck do this automatically)',
    );
  })();

export default defineConfig({
  resolve: {
    alias: [
      { find: /^@deepseek-ai\/cordis$/, replacement: `${HOST_ROOT}/cordis/lib/index.js` },
      { find: /^@deepseek-ai\/dsh-compaction$/, replacement: `${HOST_ROOT}/dsh-compaction/lib/index.js` },
      { find: /^@deepseek-ai\/dsh-llm$/, replacement: `${HOST_ROOT}/dsh-llm/lib/index.js` },
      { find: /^@deepseek-ai\/dsh-session$/, replacement: `${HOST_ROOT}/dsh-session/lib/index.js` },
      { find: /^@deepseek-ai\/dsh-token-meter\/estimate$/, replacement: `${HOST_ROOT}/dsh-token-meter/lib/types/estimate.js` },
      { find: /^zod$/, replacement: `${HOST_ROOT}/../zod/index.js` },
      { find: /^@deepseek-ai\/schemastery$/, replacement: `${HOST_ROOT}/schemastery/lib/index.mjs` },
    ],
  },
  test: {
    include: ['tests/**/*.test.ts'],
    setupFiles: ['tests/setup/dsh-home.ts'],
  },
});
