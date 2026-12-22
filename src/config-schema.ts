/**
 * 宿主配置面镜像：`static Config` 挂在 ContextStrata 上时，宿主加载器以此
 * schemastery schema 解析 profile 配置；volatile 键为
 * `compressionEnabled` 与 `growthTokens`（原地更新不重启 fiber，装配层
 * 解包为实时读函数）。
 *
 * 宽面原则：镜像接受面不窄于既有 `normalizePluginConfig`——计数键容浮点
 * （不设 step）、枚举键只收字符串（字面量合法性交归一解析器定档）、
 * 未知键不拒（schemastery object 默认保留）。字段集与 `PluginConfig`
 * 逐项一致，契约由 tests/core/config-schema.test.ts 锁定。
 * 默认值与 `DEFAULT_PLUGIN_CONFIG` 同源引用，防双写漂移。
 */
import z from '@deepseek-ai/schemastery';
import { DEFAULT_PLUGIN_CONFIG as D } from './config.js';

/** 插件配置的宿主镜像 schema（字段顺序与 PluginConfig 对齐便于审读）。 */
export const StrataConfigSchema = z.object({
  storePath: z.string(),
  enabled: z.boolean().default(D.enabled),
  compressionEnabled: z.boolean().default(D.compressionEnabled).volatile(),
  growthTokens: z.number().default(D.growthTokens).volatile(),
  growthMeasurement: z.string().default(D.growthMeasurement ?? 'anchor'),
  preserveRecentBlocks: z.number().default(D.preserveRecentBlocks),
  nudgeCooldownSteps: z.number().default(D.nudgeCooldownSteps),
  deferThreshold: z.number().default(D.deferThreshold),
  maxDeferBackoff: z.number().default(D.maxDeferBackoff),
  promptLocale: z.string().default(D.promptLocale),
  minCandidateTokens: z.number().default(D.minCandidateTokens as number),
  minNudgeTokens: z.number().default(D.minNudgeTokens as number),
});
