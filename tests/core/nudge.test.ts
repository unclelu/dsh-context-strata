/**
 * B4 分级（P1 设计 §6.4）：intent 决策表（紧急档/streak 达阈值/入口 pending
 * 未响应——后者须显式 `nudgeCooldownSteps: 1` 用例锁定可达性）与
 * （turn 阶段行已于 2026-12-14 删除——判据几乎恒判 tool-loop、信号无价值，
 * 其用例随功能一并删除。）
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_PLUGIN_CONFIG, type PluginConfig } from '../../src/config.js';
import { classifyIntent, type NudgeSignals } from '../../src/core/nudge.js';
import {
  createSessionRuntime,
  type SessionRuntime,
} from '../../src/core/scheduler.js';
import { mintStepTokens } from '../../src/core/types.js';

const BASE: PluginConfig = { ...DEFAULT_PLUGIN_CONFIG, promptLocale: 'en' };

const signals = (patch: Partial<NudgeSignals> = {}): NudgeSignals => ({
  candidateTokens: 5000,
  candidateCount: 2,
  ...patch,
});

const rtWith = (patch: Partial<SessionRuntime>): SessionRuntime => ({
  ...createSessionRuntime(BASE, mintStepTokens(1000), 0),
  ...patch,
});

describe('classifyIntent 决策表（§6.4）', () => {
  it('紧急档 → directive', () => {
    const r = classifyIntent('emergency', rtWith({}), BASE, signals());
    expect(r.intent).toBe('directive');
    expect(r.reasons).toContain('emergency');
  });

  it('常规档 ∧ newRuntime.streak ≥ deferThreshold → directive', () => {
    const rt = rtWith({ defer: { streak: 3 } });
    const r = classifyIntent('regular', rt, BASE, signals());
    expect(r.intent).toBe('directive');
    expect(r.reasons).toContain('streak');
  });

  it('无视满 2 次（streak=2）→ 第 3 次起 directive（2026-12-14 定案门槛，与 deferThreshold 解耦）', () => {
    const rt = rtWith({ defer: { streak: 2 } });
    const r = classifyIntent('regular', rt, BASE, signals());
    expect(r.intent).toBe('directive');
    expect(r.reasons).toContain('streak');
  });

  it('常规档 ∧ 入口 pending 未响应（nudgeCooldownSteps: 1 显式用例）→ directive', () => {
    const cfg: PluginConfig = { ...BASE, nudgeCooldownSteps: 1 };
    const rt = rtWith({ defer: { streak: 1, pending: { step: 9, turn: 0 } } });
    const r = classifyIntent('regular', rt, cfg, signals({ pendingUnresponded: true }));
    expect(r.intent).toBe('directive');
    expect(r.reasons).toContain('pending-unresponded');
  });

  it('常规档首发（streak 低、无未响应 pending）→ advisory 且 reasons 空', () => {
    const rt = rtWith({ defer: { streak: 1 } });
    const r = classifyIntent('regular', rt, BASE, signals());
    expect(r.intent).toBe('advisory');
    expect(r.reasons).toEqual([]);
  });

  it('newRuntime.pending 在场本身不触发 directive（emit 每轮新建 pending，非未响应证据）', () => {
    const rt = rtWith({ defer: { streak: 0, pending: { step: 20, turn: 0 } } });
    const r = classifyIntent('regular', rt, BASE, signals());
    expect(r.intent).toBe('advisory');
  });

  it('decision=none → advisory（不分级）', () => {
    const r = classifyIntent('none', rtWith({ defer: { streak: 9 } }), BASE, signals());
    expect(r.intent).toBe('advisory');
  });
});
