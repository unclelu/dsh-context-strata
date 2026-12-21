/**
 * 压缩总开关关→开翻转集成（FakeLlm 真栈）：volatile 实时值关态多轮 →
 * 翻转开 → 首轮恰重锚一次（基线/冷却重置）、次轮标记仍在。
 *
 * 断言面（installation.store 运行时）：
 * - 关态每轮 compressionLiveAtLastStep === false 且零 strata-nudge 注入；
 * - 翻转轮后标记 true、步进基线已重锚到翻转轮计量（大于关态冻结合基线）、
 *   lastNudgeStep 已按 step−cooldown 重置（大于关态值）；
 * - 再一轮后标记仍 true（build 透传 + finalRuntime 写值双锁）。
 */
import type { Volatile } from '@deepseek-ai/cordis';
import { describe, expect, it } from 'vitest';
import { DEFAULT_PLUGIN_CONFIG } from '../../src/config.js';
import { installStrata, type StrataInstallation } from '../../src/index.js';
import { createAgentStack, loadHost, LONG_TEXT, type HostBundle } from './harness.js';

function fakeVolatile(initial: boolean) {
  let current = initial;
  const ref = {
    get: () => current,
    [Symbol.for('cosmokit.volatile.write')]: () => undefined,
  };
  return {
    ref: ref as unknown as Volatile<boolean>,
    set(value: boolean): void {
      current = value;
    },
  };
}

describe('compressionEnabled 关→开翻转：重锚恰一次、标记持久', () => {
  it('关态恒 false 零提醒 → 翻转重锚 → 次轮标记仍在', async () => {
    const host: HostBundle = await loadHost();
    const live = fakeVolatile(false);
    const stack = await createAgentStack(host, { label: 'compression-flip' });
    const agent = stack.agent;
    let installation: StrataInstallation | undefined;
    try {
      installation = await installStrata(stack.ctx, {
        ...DEFAULT_PLUGIN_CONFIG,
        growthTokens: 50,
        compressionEnabled: live.ref,
        promptLocale: 'en',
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

      // 关态两轮：标记恒 false、基线冻结在建链轮、零提醒。
      await ask(`off turn one ${LONG_TEXT.repeat(2)}`);
      await ask(`off turn two ${LONG_TEXT.repeat(2)}`);
      const offRuntime = installation.store.get(sessionId);
      expect(offRuntime).toBeDefined();
      expect(offRuntime!.compressionLiveAtLastStep).toBe(false);
      expect(nudgeCount()).toBe(0);
      const offBaseline = offRuntime!.stepBaselineTokens;
      const offLastNudge = offRuntime!.lastNudgeStep;

      // 翻转开：首轮重锚（基线取翻转轮计量，lastNudgeStep 按 step−cooldown）。
      live.set(true);
      await ask(`flip turn ${LONG_TEXT.repeat(4)}`);
      const flipRuntime = installation.store.get(sessionId);
      expect(flipRuntime).toBeDefined();
      expect(flipRuntime!.compressionLiveAtLastStep).toBe(true);
      expect(flipRuntime!.stepBaselineTokens).toBeGreaterThan(offBaseline);
      expect(flipRuntime!.lastNudgeStep).toBeGreaterThan(offLastNudge);

      // 次轮：标记仍在（透传与组装双锁），不因单轮消失。
      await ask(`after flip turn ${LONG_TEXT.repeat(2)}`);
      const afterRuntime = installation.store.get(sessionId);
      expect(afterRuntime!.compressionLiveAtLastStep).toBe(true);
    } finally {
      await installation?.dispose().catch(() => undefined);
      await stack.dispose();
    }
  });
});
