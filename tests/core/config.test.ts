/**
 * 配置归一单一入口：宿主配置面未类型化，展开覆盖
 * 语义下 NaN/负数/非正下限误填会造成永久静默或软保护关闭。
 * `normalizePluginConfig` 是装配点唯一归一面：逐键按合法域净化，
 * 非法回默认值，合法值（含 0 合法的计数键）原样保留，未知键丢弃。
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_PLUGIN_CONFIG, normalizePluginConfig } from '../../src/config.js';

describe('normalizePluginConfig 非对象输入回全默认值', () => {
  it('null/undefined/字符串/数组 → 默认值', () => {
    for (const raw of [null, undefined, 'x', 42, [500]]) {
      expect(normalizePluginConfig(raw as never)).toEqual({ ...DEFAULT_PLUGIN_CONFIG });
    }
  });

  it('空对象 → 默认值；合法部分覆盖保留', () => {
    expect(normalizePluginConfig({})).toEqual({ ...DEFAULT_PLUGIN_CONFIG });
    const out = normalizePluginConfig({ growthTokens: 12345 });
    expect(out.growthTokens).toBe(12345);
  });

  it('独立紧急档已删除：输出不含 emergencyPct，旧配置键被忽略', () => {
    expect('emergencyPct' in DEFAULT_PLUGIN_CONFIG).toBe(false);
    const out = normalizePluginConfig({ growthTokens: 12345, emergencyPct: 0.8 } as never);
    expect(out.growthTokens).toBe(12345);
    expect('emergencyPct' in out).toBe(false);
  });
});

describe('normalizePluginConfig 数值键合法域', () => {
  it('growthTokens：非正/非有限回默认，正数保留', () => {
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, '50000']) {
      expect(normalizePluginConfig({ growthTokens: bad as never }).growthTokens).toBe(50000);
    }
    expect(normalizePluginConfig({ growthTokens: 1 }).growthTokens).toBe(1);
  });

  it('计数键（preserveRecentBlocks/nudgeCooldownSteps/deferThreshold/maxDeferBackoff）：负数/非有限回默认，0 与小数取整保留', () => {
    expect(normalizePluginConfig({ preserveRecentBlocks: -1 }).preserveRecentBlocks).toBe(3);
    expect(normalizePluginConfig({ preserveRecentBlocks: 0 }).preserveRecentBlocks).toBe(0);
    expect(normalizePluginConfig({ preserveRecentBlocks: 2.7 }).preserveRecentBlocks).toBe(2);
    expect(normalizePluginConfig({ nudgeCooldownSteps: Number.NaN }).nudgeCooldownSteps).toBe(5);
    expect(normalizePluginConfig({ nudgeCooldownSteps: 0 }).nudgeCooldownSteps).toBe(0);
    expect(normalizePluginConfig({ deferThreshold: -3 }).deferThreshold).toBe(3);
    expect(normalizePluginConfig({ maxDeferBackoff: Number.POSITIVE_INFINITY }).maxDeferBackoff).toBe(8);
  });

  it('token 下限键：非正回默认（与 resolveTokenFloor 同口径，装配点先行归一）', () => {
    expect(normalizePluginConfig({ minCandidateTokens: 0 }).minCandidateTokens).toBe(300);
    expect(normalizePluginConfig({ minCandidateTokens: 500 }).minCandidateTokens).toBe(500);
    expect(normalizePluginConfig({ minNudgeTokens: -1 }).minNudgeTokens).toBe(2000);
  });
});

describe('normalizePluginConfig 开关与枚举键', () => {
  it('enabled：仅布尔字面量生效，其余回默认 true', () => {
    expect(normalizePluginConfig({ enabled: false }).enabled).toBe(false);
    expect(normalizePluginConfig({ enabled: 'yes' as never }).enabled).toBe(true);
    expect(normalizePluginConfig({ enabled: 0 as never }).enabled).toBe(true);
  });

  it('promptLocale/growthMeasurement：合法枚举保留，非法回默认', () => {
    expect(normalizePluginConfig({ promptLocale: 'en' }).promptLocale).toBe('en');
    expect(normalizePluginConfig({ promptLocale: 'fr' as never }).promptLocale).toBe('auto');
    expect(normalizePluginConfig({ growthMeasurement: 'heuristic' }).growthMeasurement).toBe('heuristic');
    expect(normalizePluginConfig({ growthMeasurement: 'bogus' as never }).growthMeasurement).toBe('anchor');
    expect(normalizePluginConfig({ growthMeasurement: undefined }).growthMeasurement).toBe('anchor');
  });
});

describe('normalizePluginConfig 输出形状', () => {
  it('未知键丢弃，不透传到下游', () => {
    const out = normalizePluginConfig({ growthTokens: 10, bogusKey: 1 } as never);
    expect(out.growthTokens).toBe(10);
    expect('bogusKey' in out).toBe(false);
  });

  it('显式 undefined 不覆盖默认（展开语义陷阱）', () => {
    const out = normalizePluginConfig({ growthTokens: undefined, enabled: undefined });
    expect(out.growthTokens).toBe(50000);
    expect(out.enabled).toBe(true);
  });
});

describe('normalizePluginConfig compressionEnabled 总开关键', () => {
  it('缺省 true；布尔字面量原样保留；非布尔回默认 true', () => {
    expect(DEFAULT_PLUGIN_CONFIG.compressionEnabled).toBe(true);
    expect(normalizePluginConfig({}).compressionEnabled).toBe(true);
    expect(normalizePluginConfig({ compressionEnabled: false }).compressionEnabled).toBe(false);
    expect(normalizePluginConfig({ compressionEnabled: true }).compressionEnabled).toBe(true);
    for (const bad of ['false', 0, 1, null, undefined]) {
      expect(normalizePluginConfig({ compressionEnabled: bad as never }).compressionEnabled).toBe(true);
    }
  });
});
