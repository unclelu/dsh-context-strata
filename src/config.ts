/**
 * Plugin Config schema 的唯一定义源。
 * README 配置表与此逐项保持一致；核心层只读已解析值，不读宿主配置面。
 */

/** 静态文案语言：`auto` 跟随会话语言，其余为强制档位。 */
export type PromptLocale = 'auto' | 'zh' | 'en';

/** 已解析的插件配置。字段与配置表逐项一致。 */
export interface PluginConfig {
  /** 唯一显式库路径覆盖；缺省为 $DSH_HOME/state/dsh-context-strata/strata.sqlite3。 */
  storePath?: string;
  /** nudge 调度开关（关：停发自动提示，工具手动调用仍可用）。 */
  enabled: boolean;
  /**
   * 压缩总开关（运行中经 volatile 实时读取，镜像于 config-schema）：
   * 关时停提醒并拒绝三写工具（手动 context_compress/retire/rewrite），
   * 上下文增长改由 DSH 原生压缩兜底；与 `enabled`（仅停提醒）区分。
   * 本字段在冻结配置里仅为装配初值，运行中真相以装配层读函数为准。
   */
  compressionEnabled: boolean;
  /** 两次 nudge 间的增长 token 量（计量口径随下行 `growthMeasurement`）。 */
  growthTokens: number;
  /**
   * 增长计量模式（可选键，锚定计量）：`'anchor'` 为官方 usage 锚定
   * 差分+转移规则，`'heuristic'` 为步进口径启发价；仅字面 `'heuristic'`
   * 解析为步进口径，缺省/非法值经 `resolveGrowthMeasurement` 解析为
   * `'anchor'`。缺省即 `'anchor'`（用户实测裁定，后可回退）；
   * `DEFAULT_PLUGIN_CONFIG` 显式设 `'anchor'`。
   */
  growthMeasurement?: 'anchor' | 'heuristic';
  /** 尾区保护的非检查点块数。 */
  preserveRecentBlocks: number;
  /** nudge 最小间隔步数。 */
  nudgeCooldownSteps: number;
  /** 文案升级门槛：defer streak 达此值后提醒出升级行；不再影响增长阈值。 */
  deferThreshold: number;
  /** @deprecated 保留兼容键：退避退役后 decide 不再读取，既有用户配置不失效。 */
  maxDeferBackoff: number;
  /** 静态文案语言：`auto|zh|en`。 */
  promptLocale: PromptLocale;
  /**
   * 单个候选区间 tokens 下限（防碎片）：低于它的可压段只进
   * 排除行、不进提醒清单。显式 undefined/非有限/非正经 `resolveTokenFloor`
   * 回默认值（展开覆盖语义下防永久静默）。
   */
  minCandidateTokens?: number;
  /**
   * 一次提醒的候选总量下限（收益下限）：低于它时抑制常规档
   * 提醒且不推进 emit 状态（阶段 3 在 decide 消费）。
   */
  minNudgeTokens?: number;
}

/** 默认值表，逐项一致。 */
export const DEFAULT_PLUGIN_CONFIG: Readonly<PluginConfig> = Object.freeze({
  enabled: true,
  compressionEnabled: true,
  growthTokens: 50000,
  growthMeasurement: 'anchor',
  preserveRecentBlocks: 3,
  nudgeCooldownSteps: 5,
  deferThreshold: 3,
  maxDeferBackoff: 8,
  promptLocale: 'auto',
  minCandidateTokens: 300,
  minNudgeTokens: 2000,
});

/** token 下限键名（`resolveTokenFloor` 的分发面）。 */
export type TokenFloorKey = 'minCandidateTokens' | 'minNudgeTokens';

/**
 * token 下限唯一归一点：配置解析是
 * `{...DEFAULT, ...raw}` 覆盖语义，显式 `undefined`/非有限/非正会覆盖默认
 * 并造成永久静默，故消费点统一经此净化：非有限或 ≤0 回该键默认值。
 * `enabled` 关闭时两键不读（调用方门控）。
 */
export function resolveTokenFloor(config: PluginConfig, key: TokenFloorKey): number {
  const v = config[key];
  return typeof v === 'number' && Number.isFinite(v) && v > 0
    ? v
    : (DEFAULT_PLUGIN_CONFIG[key] as number);
}

/**
 * 增长计量模式解析器（锚定计量）：仅字面 `'heuristic'` →
 * `heuristic`，缺省与一切非法值 → `anchor`（缺省语义；宿主配置面为
 * 未类型化输入，合法取值面被类型写窄，此处仍按运行时
 * 值判别，不抛错）。
 */
export function resolveGrowthMeasurement(config: PluginConfig): 'anchor' | 'heuristic' {
  return config.growthMeasurement === 'heuristic' ? 'heuristic' : 'anchor';
}

/**
 * 配置归一单一入口：宿主配置面为未类型化输入，
 * `{...DEFAULT, ...raw}` 展开语义下显式 `undefined`/NaN/负数会覆盖默认并
 * 造成永久静默或软保护关闭。装配点（`installStrata`）经此归一后
 * 再冻结，核心层消费面不再各自防御坏值。逐键合法域：
 * - 正数键（`growthTokens`/两 token 下限）：有限且 >0，否则回默认；
 * - 计数键（`preserveRecentBlocks`/`nudgeCooldownSteps`/`deferThreshold`/
 *   `maxDeferBackoff`）：有限且 ≥0（0 为合法档位）取整，否则回默认；
 * - `enabled`/`compressionEnabled`：仅布尔字面量生效；
 *   枚举键仅合法字面量生效；
 * - 非对象输入回全默认值，未知键丢弃。
 */
export function normalizePluginConfig(raw: unknown): PluginConfig {
  const src: Record<string, unknown> =
    raw !== null && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  const positive = (key: string, fallback: number): number => {
    const v = src[key];
    return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : fallback;
  };
  const count = (key: string, fallback: number): number => {
    const v = src[key];
    return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : fallback;
  };
  const d = DEFAULT_PLUGIN_CONFIG;
  return {
    ...(typeof src.storePath === 'string' && src.storePath.trim().length > 0 ? { storePath: src.storePath.trim() } : {}),
    enabled: typeof src.enabled === 'boolean' ? src.enabled : d.enabled,
    compressionEnabled: typeof src.compressionEnabled === 'boolean' ? src.compressionEnabled : d.compressionEnabled,
    growthTokens: positive('growthTokens', d.growthTokens),
    // 与 resolveGrowthMeasurement 同口径：仅字面 'heuristic' 生效，其余回 'anchor'。
    growthMeasurement: src.growthMeasurement === 'heuristic' ? 'heuristic' : 'anchor',
    preserveRecentBlocks: count('preserveRecentBlocks', d.preserveRecentBlocks),
    nudgeCooldownSteps: count('nudgeCooldownSteps', d.nudgeCooldownSteps),
    deferThreshold: count('deferThreshold', d.deferThreshold),
    maxDeferBackoff: count('maxDeferBackoff', d.maxDeferBackoff),
    promptLocale:
      src.promptLocale === 'zh' || src.promptLocale === 'en' || src.promptLocale === 'auto'
        ? src.promptLocale
        : d.promptLocale,
    minCandidateTokens: positive('minCandidateTokens', d.minCandidateTokens as number),
    minNudgeTokens: positive('minNudgeTokens', d.minNudgeTokens as number),
  };
}
