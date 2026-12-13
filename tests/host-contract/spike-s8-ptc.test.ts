/**
 * S8 (M1 Spike, ptc preset): run_code sub-call reachability.
 *
 * Given the ptc executor mounted on the agent scope (real NodePtcRuntime
 * + concrete local fs/subprocess/sandbox backends) and a fake llm that
 * first calls run_code (whose program calls a registered probe tool),
 * then calls the probe tool directly, Then:
 *  - the run_code sub-call reaches the native tool with exec.agent AND
 *    exec.parent (outer token) present, logged as tool/ptc-dispatch(-start);
 *  - the model-direct native call is denied UNKNOWN_TOOL before dispatch
 *    (probe execute count stays 1);
 *  - the request/header tool presentation lists run_code only.
 * Zero real model calls (scripted fake llm streams).
 */
import { describe, expect, it } from 'vitest';
import {
  createAgentStack,
  loadHost,
  loadHostModule,
  makeProbeToolDef,
  probeLog,
  toolCallStream,
  type HostBundle,
} from './harness.js';

async function* textStream(text: string): AsyncGenerator<any> {
  yield { type: 'block-start', index: 0, blockType: 'text' };
  yield { type: 'text-delta', index: 0, text };
  yield { type: 'block-end', index: 0, block: { type: 'text', text } };
  yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } };
  yield { type: 'finish', reason: { kind: 'stop' } };
}

describe('S8 ptc run_code sub-call reachability', () => {
  it('routes run_code sub-calls to native tools with agent+parent present and denies direct calls', async () => {
    const host: HostBundle = await loadHost();
    const stack = await createAgentStack(host, {
      executor: 'ptc',
      label: 's8',
      genForCall: (callNo) => {
        if (callNo === 1) {
          return toolCallStream('call-1', 'run_code', {
            // 0.3.0-rc.1 scoped REPL：顶层 return 被拒，取值走 inspect()。
            code: "inspect(await tools.probe_ping({ hello: 's8' }));",
            description: 'probe ping via run_code',
          });
        }
        if (callNo === 2) return toolCallStream('call-2', 'probe_ping', { hello: 'direct' });
        return textStream('s8 done');
      },
    });
    const { ctx, agent } = stack;
    try {
      const execs: any[] = [];
      ctx.tools.register(
        makeProbeToolDef('probe_ping', async (args, exec) => {
          execs.push({
            args,
            hasAgent: exec.agent !== undefined,
            agentSessionId: exec.agent?.session?.id ?? null,
            hasParent: exec.parent !== undefined,
            parentType: typeof exec.parent,
            name: exec.name,
            callId: exec.callId,
          });
          return { pong: `pong:${args?.hello ?? ''}` };
        }),
      );

      await agent.followup(
        host.createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'go ptc s8' }] }),
      );
      await agent.whenIdle();

      // Sub-call reached the native tool exactly once.
      expect(execs).toHaveLength(1);
      expect(execs[0].args).toEqual({ hello: 's8' });
      expect(execs[0].name).toBe('probe_ping');
      expect(execs[0].hasAgent).toBe(true);
      expect(execs[0].agentSessionId).toBe(String(agent.session.id));
      expect(execs[0].hasParent).toBe(true);
      expect(String(execs[0].callId)).toContain('call-1');
      probeLog('[S8] sub-call exec record:', JSON.stringify(execs[0]));

      const events = agent.session.snapshotEvents();
      const dispatchStart = events.find((e: any) => e.type === 'tool/ptc-dispatch-start');
      const dispatch = events.find((e: any) => e.type === 'tool/ptc-dispatch');
      expect(dispatchStart?.data?.name).toBe('probe_ping');
      expect(dispatch?.data?.isError).toBe(false);
      expect(dispatch?.data?.parentCallId).toBe('call-1');

      const runCodeResult = events.find((e: any) => e.type === 'tool/result' && e.data.message?.toolCallId === 'call-1');
      expect(runCodeResult?.data?.message?.isError).toBe(false);
      expect(JSON.stringify(runCodeResult?.data?.message?.content)).toContain('pong:s8');

      // Direct call denied before dispatch: UNKNOWN_TOOL, probe count unchanged.
      const directResult = events.find((e: any) => e.type === 'tool/result' && e.data.message?.toolCallId === 'call-2');
      expect(directResult?.data?.message?.isError).toBe(true);
      expect(directResult?.data?.error?.code).toBe('UNKNOWN_TOOL');
      expect(execs).toHaveLength(1);
      probeLog('[S8] direct call denied:', directResult?.data?.error?.code, JSON.stringify(directResult?.data?.error).slice(0, 200));

      // Presentation: request/header lists run_code only.
      const header = events.find((e: any) => e.type === 'request/header');
      const presented = (header?.data?.header?.tools ?? []).map((t: any) => t.name);
      expect(presented).toEqual(['run_code']);

      // 0.3.0-rc.1：executor.describe() 与 definitions() 已移除（tool-registry-roots）。
      // 呈现面即根注册表 getAll(agent)：PTC 根下只有 run_code；端工具绑定无公开
      // 列举面（get 直查返回 undefined direct 不可达，与上文 UNKNOWN_TOOL 互证）。
      expect(ctx.tools.getAll(agent).map((d: any) => d.name)).toEqual(['run_code']);
      expect(ctx.tools.get('probe_ping', agent)).toBeUndefined();
      probeLog('[S8] ptc presentation = run_code only; end tools not directly reachable');
    } finally {
      await stack.dispose();
    }
  });
});
