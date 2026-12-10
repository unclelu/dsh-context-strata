/**
 * S12 (M1 Spike, preset visibility): tool tables for the three preset
 * shapes + system-prompt section order non-conflict.
 *
 * Preset compositions (standard/minimal/ptc plugin lists) are deployment
 * config, not host constants; what the host guarantees — and what this
 * probe pins — is the visibility mechanism each shape relies on:
 *  - standard shape: native executor, unrestricted globals — probe tools
 *    in definitions(agent), schemas(agent), executor presentation;
 *  - minimal shape: native executor + agent-scoped tools.restrict(allow)
 *    — restricted-away tool absent from definitions/executable/get;
 *  - ptc shape: PTC executor on the agent scope — definitions(agent)
 *    still enumerates end tools, but presentation (describe) is
 *    run_code only (detail in S8);
 *  - reserved name/run_code restrictions throw; empty restrict throws;
 *  - section orders: the builtin table has no 700 (strata 定案 order,
 *    §7) and registering a section at 700 alongside ptc sections
 *    (800/5000) succeeds.
 * Zero model calls.
 */
import { describe, expect, it } from 'vitest';
import {
  createAgentStack,
  loadHost,
  loadHostModule,
  makeProbeToolDef,
  probeLog,
  type HostBundle,
} from './harness.js';

/** Strata static-section 定案 order (design §7; S12 verifies non-conflict). */
export const STRATA_SECTION_ORDER = 700;
export const STRATA_SECTION_NAME = 'strata:context-policy';

const noopExec = async () => ({ pong: 'pong' });

function registerProbes(ctx: any): void {
  ctx.tools.register(makeProbeToolDef('probe_keep', noopExec));
  ctx.tools.register(makeProbeToolDef('probe_drop', noopExec));
}

describe('S12 preset tool tables + section order', () => {
  it('standard shape: unrestricted globals visible end-to-end', async () => {
    const host: HostBundle = await loadHost();
    const stack = await createAgentStack(host, { label: 's12-std' });
    try {
      registerProbes(stack.ctx);
      const { ctx, agent } = stack;
      const defNames = ctx.tools.definitions(agent).map((d: any) => d.name);
      expect(defNames).toContain('probe_keep');
      expect(defNames).toContain('probe_drop');
      const schemaNames = ctx.tools.schemas(agent).map((s: any) => s.name);
      expect(schemaNames).toContain('probe_keep');
      expect(ctx.tools.executable('probe_keep', agent)).toBeDefined();
      const nativeMod = await loadHostModule('dsh-tool-executor-native/lib/index.js');
      const executor = new nativeMod.NativeToolExecutor(ctx);
      const described = executor.describe(ctx.tools.definitions(agent));
      expect(described.schemas.map((s: any) => s.name)).toEqual(expect.arrayContaining(['probe_keep', 'probe_drop']));
      probeLog('[S12] standard definitions:', defNames.join(','), '| presentation includes probes');
    } finally {
      await stack.dispose();
    }
  });

  it('minimal shape: agent-scoped restrict(allow) hides probe_drop everywhere', async () => {
    const host: HostBundle = await loadHost();
    const stack = await createAgentStack(host, { label: 's12-min' });
    try {
      registerProbes(stack.ctx);
      const { ctx, agent } = stack;
      agent.ctx.tools.restrict({ allow: ['probe_keep'] });
      const defNames = ctx.tools.definitions(agent).map((d: any) => d.name);
      expect(defNames).toContain('probe_keep');
      expect(defNames).not.toContain('probe_drop');
      expect(ctx.tools.executable('probe_drop', agent)).toBeUndefined();
      expect(ctx.tools.get('probe_drop', agent)).toBeUndefined();
      // Global view unaffected (restriction is agent-scoped).
      expect(ctx.tools.definitions().map((d: any) => d.name)).toContain('probe_drop');
      probeLog('[S12] minimal restrict: definitions(agent) =', defNames.join(','), '| global view intact');
    } finally {
      await stack.dispose();
    }
  });

  it('ptc shape: definitions enumerate end tools, presentation is run_code only', async () => {
    const host: HostBundle = await loadHost();
    const stack = await createAgentStack(host, { label: 's12-ptc', executor: 'ptc' });
    try {
      registerProbes(stack.ctx);
      const { ctx, agent } = stack;
      expect(ctx.tools.definitions(agent).map((d: any) => d.name)).toEqual(
        expect.arrayContaining(['probe_keep', 'probe_drop']),
      );
      const ptcMod = await loadHostModule('dsh-tool-executor-ptc/lib/index.js');
      const executor = new ptcMod.PtcExecutor(ctx, {});
      const described = executor.describe(ctx.tools.definitions(agent));
      expect(described.schemas.map((s: any) => s.name)).toEqual(['run_code']);
      expect([...described.knownNames]).toEqual(['run_code']);
      probeLog('[S12] ptc definitions enumerate probes; describe() = [run_code]');
    } finally {
      await stack.dispose();
    }
  });

  it('reserved transport + empty restrict throw; section order 700 free and registrable', async () => {
    const host: HostBundle = await loadHost();
    const stack = await createAgentStack(host, { label: 's12-sec' });
    try {
      const { ctx, agent } = stack;
      registerProbes(ctx);
      expect(() => ctx.tools.register(makeProbeToolDef('run_code', noopExec))).toThrow(/run_code/);
      expect(() => agent.ctx.tools.restrict({})).toThrow();
      expect(() => agent.ctx.tools.restrict({ allow: ['run_code'] })).toThrow(/run_code/);
      expect(() => agent.ctx.tools.restrict({ allow: ['probe_nope'] })).toThrow(/unknown/);
      probeLog('[S12] run_code reserved + restrict guards throw as documented');

      const sp = ctx.systemPrompt;
      // M-4: enumerate the FULL host SECTION_ORDERS table (35 names,
      // transcribed from dsh-system-prompt/src/index.ts:136-172 — the
      // const itself is not exported). Every name must resolve, all
      // orders distinct, and 700 absent from the whole table.
      const builtinNames = [
        'HARNESS_IDENTITY', 'DEPLOYMENT_PERSONA_PREFIX', 'PLAN_POLICY', 'TEAM_POLICY',
        'PTC_ONLY', 'FILE_REFERENCE', 'TOOL_BASH', 'TOOL_PWSH', 'TOOL_READ', 'TOOL_WRITE',
        'TOOL_EDIT', 'TOOL_APPLY_PATCH', 'TOOL_GLOB', 'TOOL_GREP', 'TOOL_JOBS',
        'TOOL_PTY', 'TOOL_PTY_PANEL', 'TOOL_WEB_SEARCH', 'TOOL_WEB_FETCH', 'TOOL_LSP',
        'TOOL_SESSION_QUERY', 'TOOL_GOAL', 'TOOL_SCHEDULE', 'TOOL_WORKFLOW', 'TOOL_RALPH',
        'TOOL_SUBAGENT', 'TOOL_REPORT', 'TOOL_COMPUTER_USE', 'MCP_SERVERS', 'TOOLS_SDK',
        'DELIVERABLE_FILE_REFERENCES', 'STRUCTURED_OUTPUT', 'HARNESS_SOURCE',
        'WEB_SURFACE', 'DEPLOYMENT_PERSONA_SUFFIX',
      ] as const;
      expect(builtinNames.length).toBe(35);
      const orders = builtinNames.map((n) => sp.getSectionOrder(n) as number);
      probeLog('[S12] builtin orders:', builtinNames.map((n, i) => `${n}=${orders[i]}`).join(' '));
      for (const o of orders) {
        expect(typeof o).toBe('number');
      }
      expect(new Set(orders).size).toBe(orders.length);
      expect(orders).not.toContain(STRATA_SECTION_ORDER);

      const dispose = sp.section({ name: STRATA_SECTION_NAME, order: STRATA_SECTION_ORDER, text: 'strata probe section' });
      expect(typeof dispose).toBe('function');
      dispose();
      probeLog(`[S12] strata section ${STRATA_SECTION_NAME}@${STRATA_SECTION_ORDER} registers cleanly`);
    } finally {
      await stack.dispose();
    }
  });
});
