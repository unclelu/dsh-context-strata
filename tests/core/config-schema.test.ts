/**
 * config-schema 镜像契约：字段集与 PluginConfig 逐项一致，仅
 * compressionEnabled 为 volatile；宽面接受浮点计数、非法枚举字面量与
 * 未知键（老配置不被拒），归一结果与直投 normalize 逐键一致。
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_PLUGIN_CONFIG, normalizePluginConfig } from '../../src/config.js';
import { StrataConfigSchema } from '../../src/config-schema.js';

/** Task 0 核定双条件：cosmokit volatile 引用跨副本探测法。 */
function isVolatileRef(value: unknown): boolean {
  return typeof value === 'object' && value !== null
    && typeof (value as { get?: unknown }).get === 'function'
    && Symbol.for('cosmokit.volatile.write') in value;
}

function parse(raw: Record<string, unknown>): Record<string, unknown> {
  return (StrataConfigSchema as unknown as (v: unknown) => Record<string, unknown>)(raw);
}

describe('StrataConfigSchema 字段集契约', () => {
  it('字段集 == PluginConfig 键集（DEFAULT 键 ∪ storePath）', () => {
    const dict = (StrataConfigSchema as unknown as { dict: Record<string, unknown> }).dict;
    const expected = [...Object.keys(DEFAULT_PLUGIN_CONFIG), 'storePath'].sort();
    expect(Object.keys(dict).sort()).toEqual(expected);
  });

  it('仅 compressionEnabled 为 volatile，其余字段解析后均为普通值', () => {
    const out = parse({});
    expect(isVolatileRef(out.compressionEnabled)).toBe(true);
    for (const [key, value] of Object.entries(out)) {
      if (key !== 'compressionEnabled') expect(isVolatileRef(value)).toBe(false);
    }
  });

  it('缺省填充与 DEFAULT 一致；直写 false 经 volatile 引用读回 false', () => {
    const out = parse({});
    expect(out.enabled).toBe(DEFAULT_PLUGIN_CONFIG.enabled);
    expect(out.growthTokens).toBe(DEFAULT_PLUGIN_CONFIG.growthTokens);
    expect(out.promptLocale).toBe(DEFAULT_PLUGIN_CONFIG.promptLocale);
    expect(out.minCandidateTokens).toBe(DEFAULT_PLUGIN_CONFIG.minCandidateTokens);
    expect(out.minNudgeTokens).toBe(DEFAULT_PLUGIN_CONFIG.minNudgeTokens);
    expect((out.compressionEnabled as { get(): boolean }).get()).toBe(true);

    const off = parse({ compressionEnabled: false });
    expect((off.compressionEnabled as { get(): boolean }).get()).toBe(false);
  });
});

describe('StrataConfigSchema 脏配置宽面', () => {
  it('浮点计数/非法枚举字面量/未知键不被拒，归一结果与现状一致', () => {
    const dirty: Record<string, unknown> = {
      growthTokens: 50000.7,
      preserveRecentBlocks: 2.7,
      promptLocale: 'fr',
      growthMeasurement: 'bogus',
      unknownOldKey: 1,
      enabled: true,
    };
    let parsed: Record<string, unknown> | undefined;
    expect(() => { parsed = parse(dirty); }).not.toThrow();
    expect(normalizePluginConfig(parsed)).toEqual(normalizePluginConfig(dirty));
    // 具体口径锁：计数取整、枚举回默认、未知键被归一丢弃
    const normalized = normalizePluginConfig(parsed);
    expect(normalized.preserveRecentBlocks).toBe(2);
    expect(normalized.promptLocale).toBe('auto');
    expect(normalized.growthMeasurement).toBe('anchor');
    expect('unknownOldKey' in normalized).toBe(false);
  });
});
