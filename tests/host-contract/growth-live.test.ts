/**
 * growthTokens volatile 实时生效集成（FakeLlm 真栈）：阈值引用初值巨大 →
 * 多轮零提醒；原地改写为小值 → 下一轮判定即按新阈值发提醒（不重启
 * fiber、不回溯补发）。双键 effConfig 接线（装配每轮现算）与
 * renderNudgeList 同源换参的回归锁。
 */
import type { Volatile } from '@deepseek-ai/cordis';
import { describe, expect, it } from 'vitest';
import { DEFAULT_PLUGIN_CONFIG } from '../../src/config.js';
import { installStrata, type StrataInstallation } from '../../src/index.js';
import { createAgentStack, loadHost, LONG_TEXT, type HostBundle } from './harness.js';

function fakeVolatile(initial: number) {
  let current = initial;
  const ref = {
    get: () => current,
    [Symbol.for('cosmokit.volatile.write')]: () => undefined,
  };
  return {
    ref: ref as unknown as Volatile<number>,
    set(value: number): void {
      current = value;
    },
  };
}

describe('growthTokens 阈值原地改写：下一轮判定随动', () => {
  it('巨大阈值零提醒 → 改写小值 → 下一轮发提醒', async () => {
    const host: HostBundle = await loadHost();
    const live = fakeVolatile(10_000_000);
    const stack = await createAgentStack(host, { label: 'growth-live' });
    const agent = stack.agent;
    let installation: StrataInstallation | undefined;
    try {
      installation = await installStrata(stack.ctx, {
        ...DEFAULT_PLUGIN_CONFIG,
        growthTokens: live.ref,
        promptLocale: 'en',
        // 隔离阈值接线面：候选下限/保留块默认口径会先行抑制 emit
        // （既有真栈 emit 用例同式）。
        minCandidateTokens: 1,
        minNudgeTokens: 1,
        preserveRecentBlocks: 0,
      });
      const sessionId = String(agent.session.id);
      const ask = async (text: string) => {
        agent.followup(host.createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text }],
        }));
        await agent.whenIdle();
      };
      const nudgeCount = (): number =>
        (agent.session.snapshotEvents() as any[]).filter(
          (e) => e.type === 'user/message' && e.data?.source?.kind === 'strata-nudge',
        ).length;

      const loggedThresholds = (): number[] =>
        installation!.store.nudgeLog.recent(sessionId, 50)
          .map((e) => e.threshold)
          .filter((t): t is number => typeof t === 'number');

      // 阈值巨大：两轮长文本零提醒，且判定日志阈值恒非小值口径。
      await ask(`huge threshold turn one ${LONG_TEXT.repeat(4)}`);
      await ask(`huge threshold turn two ${LONG_TEXT.repeat(4)}`);
      expect(nudgeCount()).toBe(0);
      const hugeThresholds = loggedThresholds();
      expect(hugeThresholds.length).toBeGreaterThan(0);
      expect(hugeThresholds.every((t) => t > 50)).toBe(true);

      // 原地改写为小值：下一轮判定日志阈值即 50 且发提醒。
      live.set(50);
      await ask(`lowered threshold turn ${LONG_TEXT.repeat(4)}`);
      expect(nudgeCount()).toBeGreaterThanOrEqual(1);
      const allThresholds = loggedThresholds();
      expect(allThresholds[allThresholds.length - 1]).toBe(50);
    } finally {
      await installation?.dispose().catch(() => undefined);
      await stack.dispose();
    }
  });

  it('直写 number 的 NaN 经同一归一入口回落默认（不直穿消费面）', async () => {
    const host: HostBundle = await loadHost();
    const stack = await createAgentStack(host, { label: 'growth-direct-nan' });
    let installation: StrataInstallation | undefined;
    try {
      installation = await installStrata(stack.ctx, {
        ...DEFAULT_PLUGIN_CONFIG,
        growthTokens: Number.NaN,
      });
      expect(installation.growthLive()).toBe(DEFAULT_PLUGIN_CONFIG.growthTokens);
    } finally {
      await installation?.dispose().catch(() => undefined);
      await stack.dispose();
    }
  });

  it('ref 当前值为 NaN 时同样经归一回落默认，改写有限值即随动', async () => {
    const host: HostBundle = await loadHost();
    const live = fakeVolatile(Number.NaN);
    const stack = await createAgentStack(host, { label: 'growth-ref-nan' });
    let installation: StrataInstallation | undefined;
    try {
      installation = await installStrata(stack.ctx, {
        ...DEFAULT_PLUGIN_CONFIG,
        growthTokens: live.ref,
      });
      expect(installation.growthLive()).toBe(DEFAULT_PLUGIN_CONFIG.growthTokens);
      live.set(777);
      expect(installation.growthLive()).toBe(777);
      live.set(-1);
      expect(installation.growthLive()).toBe(DEFAULT_PLUGIN_CONFIG.growthTokens);
    } finally {
      await installation?.dispose().catch(() => undefined);
      await stack.dispose();
    }
  });
});
