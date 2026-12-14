/**
 * P3 stage-0 先验探针（spec §9.1/§12 阶段 0，计划 Task 1）。
 *
 * 三面形态事实（结论落字 spec §14 变更记录，探针文件本身只断言形态事实、
 * 相抵项按计划 Step 3 分支登记，不放宽断言凑绿）：
 * - 并发：scratch 工具的 `isConcurrencySafe(args)` 是否被宿主逐次按 args 求值
 *   （直查三态 + 真 dispatch 双调用不重叠观察）。
 * - schema：宽松 schema（无 required、toFile 无 type）下三类非法形态是否
 *   到达 execute（项缺 ref / toFile 传字符串 / ref 传数字）。
 *   更正（2026-12-14）：本条是以 JSON 传入的工具调用流（`toolCallStream`），
 *   只覆盖「模型侧 JSON 参数」这一支；真机 model 面走的是参数文本、由宿主按
 *   schema 类型解码，未声明 type 的属性会到 execute 成字符串——故本探针通过
 *   并不证明真机布尔开关可用（真机缺陷与修法见 ACCEPTANCE §2.7 P3-A 行、
 *   `src/tools/retrieve.ts` 头注 2026-12-14 更正）。真机面改为声明的 type 锁在
 *   `tests/core/retrieve.test.ts` 的 schema 形态用例。
 * - 基解析：native 与 ptc 两栈形态下 `workingDirectory` 服务在场性、
 *   `get(session)` 值与 `session.header.cwd` 的对照（此为 harness 栈形态事实，
 *   非真实 web 会话取样；resume/fork/subagent 形态 harness 不可合成，skip 登记）。
 */
import { describe, expect, it } from 'vitest';
import { createAgentStack, loadHost, probeLog, toolCallStream, type HostBundle } from './harness.js';

const sleep = (ms: number) => new Promise<void>((r) => { (globalThis as any).setTimeout(r, ms); });

async function driveOne(agent: any, host: HostBundle, text: string): Promise<void> {
  agent.followup(host.createUserMessage({
    source: { kind: 'user' }, content: [{ type: 'text', text }],
  }));
  await agent.whenIdle();
}

/** 双 tool-call 同回 stream（assembler 多块形态，index 0/1）。 */
async function* twoCallStream(
  a: { id: string; name: string; args: Record<string, unknown> },
  b: { id: string; name: string; args: Record<string, unknown> },
): AsyncGenerator<any> {
  const rawA = JSON.stringify(a.args);
  const rawB = JSON.stringify(b.args);
  yield { type: 'block-start', index: 0, blockType: 'tool-call' };
  yield { type: 'tool-call-delta', index: 0, id: a.id, name: a.name, argumentsDelta: rawA };
  yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: a.id, name: a.name, arguments: rawA } };
  yield { type: 'block-start', index: 1, blockType: 'tool-call' };
  yield { type: 'tool-call-delta', index: 1, id: b.id, name: b.name, argumentsDelta: rawB };
  yield { type: 'block-end', index: 1, block: { type: 'tool-call', id: b.id, name: b.name, arguments: rawB } };
  yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } };
  yield { type: 'finish', reason: { kind: 'tool-calls' } };
}

describe('P3 stage-0 probes', () => {
  it('并发函数形：直查三态 + dispatch 双调用观察（期望按 args 逐次求值且串行段不重叠）', async () => {
    const host: HostBundle = await loadHost();
    const records: Array<{ tag: string; phase: 'start' | 'end'; t: number }> = [];
    let stage = 0;
    const genForCall = () => {
      stage += 1;
      if (stage === 1) {
        return twoCallStream(
          { id: 'p3c-a', name: 'probe_concurrency', args: { tag: 'A', exclusive: true, delayMs: 80 } },
          { id: 'p3c-b', name: 'probe_concurrency', args: { tag: 'B', delayMs: 10 } },
        );
      }
      return undefined;
    };
    const stack = await createAgentStack(host, { label: 'p3-probe-concurrency', genForCall });
    try {
      stack.ctx.tools.register({
        name: 'probe_concurrency',
        description: 'probe tool: concurrency per-args evaluation',
        parameters: {
          type: 'object',
          properties: {
            tag: { type: 'string' }, exclusive: { type: 'boolean' }, delayMs: { type: 'integer' },
          },
          additionalProperties: false,
        },
        output: {
          schema: { type: 'object', properties: { pong: { type: 'string' } }, required: ['pong'] },
          render: (_args: unknown, value: any) => [{ type: 'text', text: JSON.stringify(value) }],
        },
        isConcurrencySafe: (args: any) => args?.exclusive !== true,
        execute: async (args: any) => {
          records.push({ tag: String(args?.tag), phase: 'start', t: Date.now() });
          await sleep(typeof args?.delayMs === 'number' ? args.delayMs : 0);
          records.push({ tag: String(args?.tag), phase: 'end', t: Date.now() });
          return { pong: String(args?.tag) };
        },
      });

      // 直查三态
      const def: any = stack.ctx.tools.get('probe_concurrency', stack.agent);
      probeLog(`[P3-PROBE] direct def found=${def !== undefined} isFn=${typeof def?.isConcurrencySafe}`);
      expect(def).toBeDefined();
      expect(typeof def.isConcurrencySafe).toBe('function');
      expect(def.isConcurrencySafe({})).toBe(true);
      expect(def.isConcurrencySafe({ exclusive: true })).toBe(false);
      let nullThrew = false;
      try { def.isConcurrencySafe(null); } catch { nullThrew = true; }
      probeLog(`[P3-PROBE] direct nullThrew=${nullThrew}`);
      expect(nullThrew).toBe(false);

      await driveOne(stack.agent, host, 'probe concurrency dispatch please');
      const at = (tag: string, phase: string) => records.find((r) => r.tag === tag && r.phase === phase)?.t ?? -1;
      const aStart = at('A', 'start'); const aEnd = at('A', 'end');
      const bStart = at('B', 'start'); const bEnd = at('B', 'end');
      probeLog(`[P3-PROBE] dispatch A=${aStart}..${aEnd} B=${bStart}..${bEnd} overlap=${bStart >= 0 && aStart >= 0 && bStart < aEnd}`);
      expect(aStart).toBeGreaterThanOrEqual(0);
      expect(bStart).toBeGreaterThanOrEqual(0);
      // 期望：exclusive 调用在场时整批串行（B 不在 A 执行期间开始）
      expect(bStart).toBeGreaterThanOrEqual(aEnd);
    } finally {
      await stack.dispose();
    }
  });

  it('schema 可达性：宽松 schema 下三类非法形态应到达 execute（期望形态）', async () => {
    const host: HostBundle = await loadHost();
    const seen: unknown[] = [];
    let stage = 0;
    const genForCall = () => {
      stage += 1;
      if (stage === 1) return toolCallStream('p3s-1', 'probe_schema', { items: [{}] });
      if (stage === 3) return toolCallStream('p3s-2', 'probe_schema', { items: [{ ref: 'h0', toFile: 'x.txt' }] });
      if (stage === 5) return toolCallStream('p3s-3', 'probe_schema', { ref: 3 });
      return undefined;
    };
    const stack = await createAgentStack(host, { label: 'p3-probe-schema', genForCall });
    try {
      stack.ctx.tools.register({
        name: 'probe_schema',
        description: 'probe tool: loose schema reachability',
        parameters: {
          type: 'object',
          properties: {
            ref: { type: 'string' },
            toFile: { description: 'boolean switch (no type on purpose)' },
            items: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  ref: { type: 'string' },
                  toFile: { description: 'boolean switch (no type on purpose)' },
                  offset: { type: 'integer' },
                },
                additionalProperties: false,
              },
            },
          },
          additionalProperties: false,
        },
        output: {
          schema: { type: 'object', properties: { pong: { type: 'string' } }, required: ['pong'] },
          render: (_args: unknown, value: any) => [{ type: 'text', text: JSON.stringify(value) }],
        },
        execute: async (args: any) => {
          seen.push(args);
          return { pong: 'ok' };
        },
      });

      await driveOne(stack.agent, host, 'schema probe one');
      await driveOne(stack.agent, host, 'schema probe two');
      await driveOne(stack.agent, host, 'schema probe three');
      probeLog(`[P3-PROBE] schema execute seen=${JSON.stringify(seen)}`);
      expect(seen).toEqual([
        { items: [{}] },
        { items: [{ ref: 'h0', toFile: 'x.txt' }] },
        { ref: 3 },
      ]);
    } finally {
      await stack.dispose();
    }
  });

  it('基解析形态：native 与 ptc 两栈的 workingDirectory 在场性与 header.cwd 对照（形态事实记录）', async () => {
    const host: HostBundle = await loadHost();

    for (const executor of ['native', 'ptc'] as const) {
      const stack = await createAgentStack(host, {
        label: `p3-probe-base-${executor}`,
        ...(executor === 'ptc' ? { executor: 'ptc' as const } : {}),
      });
      try {
        await driveOne(stack.agent, host, `base probe ${executor}`);
        const session: any = stack.agent.session;
        const wd: any = (() => { try { return stack.ctx.get?.('workingDirectory'); } catch { return undefined; } })();
        let wdGet: unknown;
        let wdError = '';
        try { wdGet = wd?.get?.(session); } catch (e) { wdError = String(e); }
        probeLog(
          `[P3-PROBE] base form=${executor} wdPresent=${wd !== undefined && wd !== null}`
          + ` wdGet=${JSON.stringify(wdGet)} wdError=${wdError}`
          + ` headerCwd=${JSON.stringify(session?.header?.cwd)} sessionId=${JSON.stringify(String(session?.id))}`,
        );
        expect(typeof session?.id).toBe('string');
        expect(session.id.length).toBeGreaterThan(0);
      } finally {
        await stack.dispose();
      }
    }
  });

  it.skip('基解析 resume/fork/subagent 形态：harness 不可合成，证据层级=rc.1 源码（types.ts:107-112、bridge.spec.ts:103-114），结论登记 spec §14', () => {});
});
