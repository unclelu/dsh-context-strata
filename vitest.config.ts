import { defineConfig } from 'vitest/config';

/**
 * 宿主包不在项目依赖中（harness 以绝对路径动态加载，Task 2 定案）。
 * src/ 中极少量运行时 bare import（cordis Service 基类、dsh-llm
 * createUserMessage、zod 状态 schema）在此别名到宿主安装位置；
 * 类型面由 tsconfig paths 同口径解析。根目录可用 DSH_HOST_MODULES 覆盖，
 * 与 tests/host-contract/harness.ts 的 HOST_ROOT 同源。
 */
const HOST_ROOT: string =
  (globalThis as any).process?.env?.DSH_HOST_MODULES
  ?? 'C:/Users/<user>/AppData/Roaming/npm/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai';

export default defineConfig({
  resolve: {
    alias: [
      { find: /^@deepseek-ai\/cordis$/, replacement: `${HOST_ROOT}/cordis/lib/index.js` },
      { find: /^@deepseek-ai\/dsh-llm$/, replacement: `${HOST_ROOT}/dsh-llm/lib/index.js` },
      { find: /^@deepseek-ai\/dsh-token-meter\/estimate$/, replacement: `${HOST_ROOT}/dsh-token-meter/lib/types/estimate.js` },
      { find: /^zod$/, replacement: `${HOST_ROOT}/dsh-session-projection/node_modules/zod/index.js` },
    ],
  },
  test: {
    include: ['tests/**/*.test.ts'],
  },
});
