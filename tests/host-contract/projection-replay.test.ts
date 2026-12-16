/**
 * Cold-replay parity (reading face): projection late-registration replay.
 *
 * Given a pre-existing session log (closed turn + one landed strata
 * transaction, both before any registry exists), When a host-only
 * projection unit is registered afterwards (late plugin install on an
 * existing session), Then handle.stateOf(session) must lazily replay the
 * whole log and agree with host foldSurface + the live surface, the
 * side-map must return every shadowed original verbatim, live appends
 * after registration must advance the same handle, and the retained
 * handle must keep folding after dispose().
 *
 * Unit mirrors the design intent: state carries the live
 * surface seqs/texts folded from append/replace surfaceOp events plus a
 * seq→text side-map (the future strata side-map is rebuilt the same way
 * on replay). Zero model calls.
 */
import { describe, expect, it } from 'vitest';
import {
  append1,
  appendExchange,
  appendOurTransaction,
  appendRequestHeader,
  appendSystem,
  createProbeSession,
  loadHost,
  loadHostModule,
  LONG_TEXT,
  probeLog,
  seqOf,
  type HostBundle,
} from './harness.js';

interface ProbeState {
  surface: { seq: number; text: string }[];
  texts: Record<string, string>;
}

function eventText(event: any): string {
  const content = event.data?.message?.content ?? event.data?.content ?? [];
  return (content as any[])
    .filter((b) => b.type === 'text')
    .map((b) => b.text as string)
    .join('');
}

/** Mirror foldSurface's append/replace rules over committed surfaceOp fields. */
function applyProbe(state: ProbeState, event: any): ProbeState {
  const op = event.surfaceOp;
  if (op === undefined) return state;
  const text = eventText(event);
  const texts = { ...state.texts, [String(event.seq)]: text };
  if (op === 'append') {
    return { surface: [...state.surface, { seq: event.seq, text }], texts };
  }
  const start = op.startSeq as number;
  const end = op.endSeq as number;
  // Host splice semantics (dsh-session surface.ts): the replacing node
  // takes the span's start index, later nodes shift after it.
  const startIdx = state.surface.findIndex((n) => n.seq === start);
  const surface = state.surface.filter((n) => n.seq < start || n.seq > end);
  surface.splice(startIdx < 0 ? surface.length : startIdx, 0, { seq: event.seq, text });
  return { surface, texts };
}

describe('Projection late-registration replay (cold replay parity)', () => {
  it('replays a pre-existing log to foldSurface parity, retrieves shadowed verbatim, advances live, survives dispose', async () => {
    const sessionMod = await loadHostModule('dsh-session/lib/index.js');
    void sessionMod;
    const host: HostBundle = await loadHost();
    // 0.3.0-rc.1：注册表状态按 sessionData 服务实例键控——会话须与注册表同
    // ctx 构造（跨实例时 registry.stateOf(session,key) 按视图所属服务解析为
    // 未注册）。注册表服务先挂、unit 仍在播种后晚注册（late-registration 不变）。
    const projMod = await loadHostModule('dsh-session-projection/lib/index.js');
    const persistedMod = await loadHostModule('dsh-session-data-persisted/lib/index.js');
    const ctx = new host.Context();
    await ctx.plugin(persistedMod.default ?? persistedMod.PersistedSessionDataService);
    await ctx.plugin(projMod.default ?? projMod.SessionProjectionRegistry);
    const registry = ctx.sessionProjections;
    const probeData = await ctx.sessionData.create(host.SessionId(`replay-${Date.now()}`));
    const session = host.Session.fromData(probeData, { mode: 'create' });

    appendSystem(session);
    appendRequestHeader(session);
    append1(session, ['turn/start', { turn: 0 }]);
    const ex1 = appendExchange(session, host, {
      turn: 0,
      step: 1,
      userText: 'REPLAY shadowed user alpha',
      assistantText: `REPLAY shadowed assistant beta ${LONG_TEXT}`,
    });
    const ex2 = appendExchange(session, host, {
      turn: 0,
      step: 2,
      userText: 'REPLAY live user gamma',
      assistantText: 'REPLAY live assistant delta',
    });
    append1(session, ['turn/end', { turn: 0 }]);

    // One landed transaction BEFORE any projection registry exists.
    appendOurTransaction(session, host, {
      compactionId: 'replay-tx-1',
      shadowedSeqs: [ex1.userSeq, ex1.assistantSeq],
      turn: null,
      summaryText: 'REPLAY summary alpha beta',
      shadowedTokenCount: 120,
    });
    const liveSeqs = [...(session.surface.nodes as readonly number[])];
    const foldedSeqs = [...(host.foldSurface(session.snapshotEvents()).nodes as readonly number[])];
    expect(foldedSeqs).toEqual(liveSeqs);
    probeLog('[cold-replay] seeded live surface seqs:', liveSeqs.join(','));

    // Late registration (post-install on an existing session).
    // 0.3.0-rc.1：zod 提升至 dsh 包根 node_modules（../zod，相对 @deepseek-ai 根）。
    const zod = await loadHostModule('../zod/index.js');
    const z = zod.z ?? zod.default;

    const unit = {
      key: 'strata-cold-replay',
      stateVersion: 1,
      stateSchema: z
        .object({
          surface: z.array(z.object({ seq: z.number(), text: z.string() })),
          texts: z.record(z.string(), z.string()),
        })
        .strict(),
      init: (): ProbeState => ({ surface: [], texts: {} }),
      apply: applyProbe,
    };
    const handle = await registry.register(unit);

    const state = handle.stateOf(session) as ProbeState;
    expect(state.surface.map((n) => n.seq)).toEqual(foldedSeqs);
    // Side-map verbatim retrieval, including shadowed originals.
    expect(state.texts[String(ex1.userSeq)]).toBe('REPLAY shadowed user alpha');
    expect(state.texts[String(ex1.assistantSeq)]).toBe(`REPLAY shadowed assistant beta ${LONG_TEXT}`);
    expect(state.texts[String(ex2.userSeq)]).toBe('REPLAY live user gamma');
    // Plain-JSON state (checkpoint-cloneable).
    expect(JSON.parse(JSON.stringify(state))).toEqual(state);
    // Determinism: manual refold of the same log equals lazy replay.
    let manual: ProbeState = { surface: [], texts: {} };
    for (const e of session.snapshotEvents()) manual = applyProbe(manual, e);
    expect(manual).toEqual(state);
    probeLog('[cold-replay] late replay parity ok; shadowed texts verbatim');

    // Live advance after registration (same handle, no re-register).
    append1(session, ['turn/start', { turn: 1 }]);
    const ex3 = appendExchange(session, host, {
      turn: 1,
      step: 1,
      userText: 'REPLAY post-install user epsilon',
      assistantText: 'REPLAY post-install assistant zeta',
    });
    append1(session, ['turn/end', { turn: 1 }]);
    const advanced = handle.stateOf(session) as ProbeState;
    const folded2 = [...(host.foldSurface(session.snapshotEvents()).nodes as readonly number[])];
    expect(advanced.surface.map((n) => n.seq)).toEqual(folded2);
    expect(advanced.texts[String(ex3.userSeq)]).toBe('REPLAY post-install user epsilon');
    probeLog('[cold-replay] post-install appends advance the retained handle');

    // Deprecated registry.stateOf(session, key) face returns the same fold.
    const viaRegistry = registry.stateOf(session, 'strata-cold-replay') as ProbeState;
    expect(viaRegistry.surface.map((n) => n.seq)).toEqual(folded2);

    // readerFor(session) face agrees too.
    const reader = handle.readerFor(session);
    expect((reader() as ProbeState).surface.map((n) => n.seq)).toEqual(folded2);

    // Disposed handle keeps folding (retained original unit) — unregister semantics probe.
    await handle.dispose();
    append1(session, ['turn/start', { turn: 2 }]);
    appendExchange(session, host, { turn: 2, step: 1, userText: 'REPLAY after dispose user', assistantText: 'REPLAY after dispose assistant' });
    append1(session, ['turn/end', { turn: 2 }]);
    const afterDispose = handle.stateOf(session) as ProbeState;
    const folded3 = [...(host.foldSurface(session.snapshotEvents()).nodes as readonly number[])];
    expect(afterDispose.surface.map((n) => n.seq)).toEqual(folded3);
    probeLog('[cold-replay] disposed handle still folds; registry.stateOf deprecated face agrees');

    await ctx.dispose?.();
  });
});
