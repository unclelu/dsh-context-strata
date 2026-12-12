/**
 * standing key 派生与可降级登记表（standing 分级设计 §4.1/§4.2，测试矩阵 6/7 的单元底座）。
 *
 * 两条铁律：
 * - key 只做字段拼装，不做策略判断；缺 `form` 的存量形态必须落 `:unknown`，
 *   不得拼出 `runtime-context:undefined`（rc.5 `message.ts:86-87` 允许无 form）。
 * - 表外 key 一律 `protect-all`（fail-closed，宁可多保）：新增 kind/form 只在
 *   表里缺席，不在代码里分叉。
 */
import { describe, expect, it } from 'vitest';
import {
  LATEST_ONLY_KEYS,
  policyFor,
  standingKeyOf,
} from '../../src/core/standing-policy.js';

describe('standingKeyOf（§4.1 派生表）', () => {
  it('runtime-context 的 snapshot 形态 → runtime-context:snapshot', () => {
    expect(standingKeyOf({ kind: 'runtime-context', form: 'snapshot' })).toBe('runtime-context:snapshot');
  });

  it('runtime-context 的其它具名 form 各自独立键（notice / relay / recall）', () => {
    expect(standingKeyOf({ kind: 'runtime-context', form: 'notice' })).toBe('runtime-context:notice');
    expect(standingKeyOf({ kind: 'runtime-context', form: 'relay' })).toBe('runtime-context:relay');
    expect(standingKeyOf({ kind: 'runtime-context', form: 'recall' })).toBe('runtime-context:recall');
  });

  it('runtime-context 无 form（v3→v4 迁移形态）→ runtime-context:unknown，不拼 undefined', () => {
    const key = standingKeyOf({ kind: 'runtime-context' });
    expect(key).toBe('runtime-context:unknown');
    expect(key).not.toContain('undefined');
  });

  it('runtime-context 的 form 非字符串 / 空串 → runtime-context:unknown', () => {
    expect(standingKeyOf({ kind: 'runtime-context', form: 42 })).toBe('runtime-context:unknown');
    expect(standingKeyOf({ kind: 'runtime-context', form: null })).toBe('runtime-context:unknown');
    expect(standingKeyOf({ kind: 'runtime-context', form: '' })).toBe('runtime-context:unknown');
  });

  it('skill-catalog：form=catalog 与 form 缺失同归一键；其它 form 独立键', () => {
    expect(standingKeyOf({ kind: 'skill-catalog', form: 'catalog' })).toBe('skill-catalog:catalog');
    expect(standingKeyOf({ kind: 'skill-catalog' })).toBe('skill-catalog:catalog');
    expect(standingKeyOf({ kind: 'skill-catalog', form: 'digest' })).toBe('skill-catalog:digest');
  });

  it('agent-instructions：baseline===true 才是 baseline，其余（delta/未声明/false）落 delta', () => {
    expect(standingKeyOf({ kind: 'agent-instructions', form: 'instructions', baseline: true }))
      .toBe('agent-instructions:baseline');
    expect(standingKeyOf({ kind: 'agent-instructions', form: 'instructions' }))
      .toBe('agent-instructions:delta');
    expect(standingKeyOf({ kind: 'agent-instructions', baseline: false }))
      .toBe('agent-instructions:delta');
  });

  it('白名单外的 kind 不派生 standing key（它们不是 standing 块）', () => {
    expect(standingKeyOf({ kind: 'time-context' })).toBeUndefined();
    expect(standingKeyOf({ kind: 'tmux-context', form: 'snapshot' })).toBeUndefined();
    expect(standingKeyOf({ kind: 'user' })).toBeUndefined();
    expect(standingKeyOf(undefined)).toBeUndefined();
    expect(standingKeyOf({})).toBeUndefined();
  });
});

describe('policyFor（§4.2 登记表：表外一律 protect-all）', () => {
  it('首版只放开两个已证实的键', () => {
    expect([...LATEST_ONLY_KEYS].sort()).toEqual(['runtime-context:snapshot', 'skill-catalog:catalog']);
    expect(policyFor('runtime-context:snapshot')).toBe('latest-only');
    expect(policyFor('skill-catalog:catalog')).toBe('latest-only');
  });

  it('agent-instructions 整族（baseline 与 delta）首版不放开', () => {
    expect(policyFor('agent-instructions:baseline')).toBe('protect-all');
    expect(policyFor('agent-instructions:delta')).toBe('protect-all');
  });

  it('runtime-context 其它 form、:unknown、表外 key、缺键一律 protect-all（fail-closed）', () => {
    expect(policyFor('runtime-context:notice')).toBe('protect-all');
    expect(policyFor('runtime-context:unknown')).toBe('protect-all');
    expect(policyFor('skill-catalog:digest')).toBe('protect-all');
    expect(policyFor('something-else:whatever')).toBe('protect-all');
    expect(policyFor(undefined)).toBe('protect-all');
  });
});
