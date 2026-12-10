/**
 * Host-contract probe harness (Task 2 / M1 Spike S1–S6).
 *
 * Loads the installed DSH rc.5 host packages by absolute file URL (the
 * project intentionally has no host dependencies in package.json) and
 * builds detached in-memory Sessions to exercise the real Session.append /
 * surface / compaction-engine surfaces. No real model is ever called:
 * summarizers are subclass stubs and S5 uses a fake LlmRuntime service.
 *
 * Host root resolution: env DSH_HOST_MODULES overrides, else the standard
 * npm-global install location for this machine.
 */

type AnyRecord = Record<string, any>;

const HOST_ROOT: string =
  (globalThis as AnyRecord).process?.env?.DSH_HOST_MODULES
  ?? 'C:/Users/<user>/AppData/Roaming/npm/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai';

export interface HostBundle {
  Session: any;
  SessionId: (value: string) => string;
  CompactionId: (value: string) => string;
  foldSurface: (events: readonly any[]) => any;
  createUserMessage: (input: AnyRecord) => AnyRecord;
  compactCheckpointSource: (compactionId: string, sourceCommandId?: string) => AnyRecord;
  isCompactCheckpointSource: (source: AnyRecord) => boolean;
  Context: any;
  Service: any;
  BasicCompactionEngine: any;
  TokenMeter: any;
}

let hostPromise: Promise<HostBundle> | undefined;

function hostUrl(rel: string): string {
  return `file:///${HOST_ROOT}/${rel}`;
}

export function loadHost(): Promise<HostBundle> {
  hostPromise ??= (async () => {
    const sessionMod = await import(hostUrl('dsh-session/lib/index.js'));
    const compactionMod = await import(hostUrl('dsh-compaction/lib/index.js'));
    const llmMod = await import(hostUrl('dsh-llm/lib/index.js'));
    const cordisMod = await import(hostUrl('cordis/lib/index.js'));
    const basicMod = await import(hostUrl('dsh-compaction-basic/lib/index.js'));
    const tmMod = await import(hostUrl('dsh-token-meter/lib/index.js'));
    return {
      Session: sessionMod.Session,
      SessionId: sessionMod.SessionId,
      CompactionId: compactionMod.CompactionId,
      foldSurface: sessionMod.foldSurface,
      createUserMessage: llmMod.createUserMessage,
      compactCheckpointSource: compactionMod.compactCheckpointSource,
      isCompactCheckpointSource: compactionMod.isCompactCheckpointSource,
      Context: cordisMod.Context,
      Service: cordisMod.Service,
      BasicCompactionEngine: basicMod.BasicCompactionEngine,
      TokenMeter: tmMod.TokenMeter,
    } as HostBundle;
  })();
  return hostPromise;
}

export const PROBE_PROVIDER = 'probe-provider';
export const PROBE_MODEL = 'probe-model';
/** Long filler so token estimates and shrink guards behave like real history. */
export const LONG_TEXT = 'lorem ipsum dolor sit amet consectetur adipiscing '.repeat(16);

/** Append one intent tuple (batch-of-one; Session.append returns an array for batches — unwrap). */
export function append1(session: any, input: readonly any[]): any {
  const committed = session.append([input]);
  return Array.isArray(committed) ? committed[0] : committed;
}

/** Seq readback for a single committed event. */
export function seqOf(event: any): number {
  return event.seq as number;
}

export interface ProbeSession {
  host: HostBundle;
  session: any;
  label: string;
}

let probeCounter = 0;

/**
 * Create a detached probe session (no persistence, no Cordis wiring).
 * The session starts empty; callers seed events with the helpers below.
 */
export async function createProbeSession(label = 'probe'): Promise<ProbeSession> {
  const host = await loadHost();
  const unique = `${label}-${Date.now()}-${++probeCounter}`;
  const session = host.Session.create(host.SessionId(unique));
  return { host, session, label: unique };
}

/** Append a system head node (seq 0 in every seed below). */
export function appendSystem(session: any): any {
  return append1(session, [
    'system/message',
    { turn: 0, step: 0, message: { role: 'system', content: [{ type: 'text', text: 'probe system' }] } },
    { surfaceOp: 'append' },
  ]);
}

/** Log a request/header envelope (route pricing face read by token-meter). */
export function appendRequestHeader(session: any, provider = PROBE_PROVIDER, model = PROBE_MODEL): any {
  return append1(session, [
    'request/header',
    { header: { config: { provider, model } }, reason: 'initial' },
  ]);
}

export interface ExchangeSeqs {
  userSeq: number;
  assistantSeq: number;
}

/**
 * Append one closed step exchange inside an already-open turn:
 * user/message, step/start, assistant/message, step/end.
 */
export function appendExchange(
  session: any,
  host: HostBundle,
  opts: { turn: number; step: number; userText: string; assistantText: string },
): ExchangeSeqs {
  const user = append1(session, [
    'user/message',
    host.createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: opts.userText }] }),
    { surfaceOp: 'append' },
  ]);
  append1(session, ['step/start', { turn: opts.turn, step: opts.step }]);
  const assistant = append1(session, [
    'assistant/message',
    {
      turn: opts.turn,
      step: opts.step,
      message: { role: 'assistant', content: [{ type: 'text', text: opts.assistantText }], source: { kind: 'model' } },
      stream: [],
    },
    { surfaceOp: 'append' },
  ]);
  append1(session, ['step/end', { turn: opts.turn, step: opts.step }]);
  return { userSeq: seqOf(user), assistantSeq: seqOf(assistant) };
}

export type AppendInput = readonly any[];

/**
 * Append inputs (single event tuple or a batch) and fold-check the live
 * surface against a fresh foldSurface replay of the whole log.
 * Returns committed events (also for a single tuple, a one-element array
 * is NOT returned by Session.append — hence normalized here).
 */
export function appendAndFold(session: any, host: HostBundle, inputs: AppendInput | AppendInput[]): any[] {
  const isBatch = Array.isArray(inputs) && inputs.length > 0 && Array.isArray(inputs[0]);
  // Session.append accepts either a batch (array of tuples) or varargs
  // (type, data, intent) — a bare tuple is neither, so normalize to batch-of-one.
  const committed = session.append((isBatch ? inputs : [inputs]) as any);
  const events = Array.isArray(committed) ? committed : [committed];
  const folded = host.foldSurface(session.snapshotEvents());
  const liveNodes = [...session.surface.nodes];
  if (JSON.stringify(folded.nodes) !== JSON.stringify(liveNodes)) {
    throw new Error(
      `appendAndFold: live surface ${JSON.stringify(liveNodes)} != folded ${JSON.stringify(folded.nodes)}`,
    );
  }
  return events;
}

export interface FourConnectedOptions {
  host: HostBundle;
  compactionId: string;
  /** Surface seqs being shadowed, in surface order. */
  shadowedSeqs: readonly number[];
  /** Predicted seq of compaction/start (session.seq at build time + batch offset). */
  baseSeq: number;
  turn: number | null;
  summaryText: string;
  provider?: string;
  model?: string;
  shadowedTokenCount?: number;
  /**
   * 'native' mirrors dsh-compaction-basic: sourceEventSeqs =
   * [compaction/start seq, compaction/summary seq, ...shadowed].
   * 'shadowed-only' carries only the shadowed seqs (design §9.3 spelling).
   * Both are accepted by Session validation (probe-verified).
   */
  variant?: 'native' | 'shadowed-only';
}

/** Build the four-connected transaction inputs (design §8.1 / native region.ts spelling). */
export function buildFourConnected(opts: FourConnectedOptions): AppendInput[] {
  const { host } = opts;
  const provider = opts.provider ?? PROBE_PROVIDER;
  const model = opts.model ?? PROBE_MODEL;
  const shadowed = [...opts.shadowedSeqs];
  const startSeq = opts.baseSeq;
  const summarySeq = opts.baseSeq + 1;
  const sourceEventSeqs = opts.variant === 'shadowed-only'
    ? shadowed
    : [startSeq, summarySeq, ...shadowed];
  const summary = [{ type: 'text', text: opts.summaryText }];
  return [
    ['compaction/start', { compactionId: host.CompactionId(opts.compactionId), turn: opts.turn }],
    ['compaction/summary', {
      compactionId: host.CompactionId(opts.compactionId),
      // distinct copy: createUserMessage below deep-freezes its content
      summary: JSON.parse(JSON.stringify(summary)),
      shadowedRange: { start: shadowed[0], end: shadowed[shadowed.length - 1] },
      shadowedSeqs: shadowed,
      shadowedTokenCount: opts.shadowedTokenCount ?? 100,
      provider,
      model,
    }],
    ['user/message',
      host.createUserMessage({
        content: summary,
        source: host.compactCheckpointSource(host.CompactionId(opts.compactionId)),
      }),
      {
        surfaceOp: { op: 'replace', startSeq: shadowed[0], endSeq: shadowed[shadowed.length - 1] },
        sourceEventSeqs,
      },
    ],
    ['compaction/end', { compactionId: host.CompactionId(opts.compactionId), turn: opts.turn }],
  ];
}

/** Build + append one transaction in a single batch; baseSeq predicted from the live tail. */
export function appendOurTransaction(
  session: any,
  host: HostBundle,
  opts: Omit<FourConnectedOptions, 'host' | 'baseSeq'>,
): any[] {
  const inputs = buildFourConnected({ ...opts, host, baseSeq: session.seq });
  return appendAndFold(session, host, inputs);
}

/**
 * Fold open-turn by the single native oracle: dsh-compaction-basic
 * inspectCompactionEntryState (lib/index.js:706-734) backward scan with
 * exactly two branches — turn/start ⇒ openTurn = turn, turn/end ⇒ closed.
 * tool/call is ignored (no branch), and the scan does NOT stop at
 * session/end-seed (the seed seq is only recorded for the lock check).
 * Review fix C1: the earlier tool/call-aware dual fold was a mislabel —
 * native rc.5 has no tool/call branch.
 */
export function foldOpenTurn(events: readonly any[]): number | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.type === 'turn/start') return e.data.turn as number;
    if (e.type === 'turn/end') return null;
  }
  return null;
}

export type CompactionLockFold =
  | { state: 'free'; compactionId?: string }
  | { state: 'held'; compactionId: string; startSeq: number };

/**
 * Fold the session compaction lock with the native inspectCompactionEntryState
 *口径: after the last session/end-seed, take the latest compaction/start;
 * a later compaction/end with the same id frees the lock, else it is held
 * (an unmatched start is the orphan case).
 */
export function foldCompactionLock(events: readonly any[]): CompactionLockFold {
  let floor = 0;
  for (let i = 0; i < events.length; i++) {
    if (events[i].type === 'session/end-seed') floor = i + 1;
  }
  let startIdx = -1;
  for (let i = events.length - 1; i >= floor; i--) {
    if (events[i].type === 'compaction/start') { startIdx = i; break; }
  }
  if (startIdx === -1) return { state: 'free' };
  const start = events[startIdx];
  const id = String(start.data.compactionId);
  for (let i = startIdx + 1; i < events.length; i++) {
    const e = events[i];
    if (e.type === 'compaction/end' && String(e.data.compactionId) === id) {
      return { state: 'free', compactionId: id };
    }
  }
  return { state: 'held', compactionId: id, startSeq: start.seq };
}

export interface GatedResult {
  ok: boolean;
  reason?: string;
  events?: any[];
}

/**
 * Probe-side adapter gate mirroring the future strata writer: refuse to
 * open a second transaction while the folded lock is held. The host
 * Session.append itself performs NO lock check (S4b evidence), so this
 * gate is load-bearing.
 */
export function appendOurTransactionGated(
  session: any,
  host: HostBundle,
  opts: Omit<FourConnectedOptions, 'host' | 'baseSeq'>,
): GatedResult {
  const lock = foldCompactionLock(session.snapshotEvents());
  if (lock.state === 'held') {
    return { ok: false, reason: `compaction lock held by ${lock.compactionId} at seq ${lock.startSeq}` };
  }
  const events = appendOurTransaction(session, host, opts);
  return { ok: true, events };
}

export interface ProbeEngineHandle {
  ctx: any;
  engine: any;
  summarizeCalls: AnyRecord[];
  /** Mutable fake context window read by the stubbed llm.resolveModelInfo. */
  windowTokens: { value: number };
}

/**
 * Build a bare Cordis Context hosting TokenMeter + a subclassed
 * BasicCompactionEngine whose `summarize` is stubbed (zero model calls).
 * ctx.llm is replaced with a window-only stub.
 */
export async function createProbeEngine(
  host: HostBundle,
  opts: { config?: AnyRecord; summaryText?: string; windowTokens?: number } = {},
): Promise<ProbeEngineHandle> {
  const ctx = new host.Context();
  new host.TokenMeter(ctx);
  const summarizeCalls: AnyRecord[] = [];
  const windowTokens = { value: opts.windowTokens ?? 200_000 };
  ctx.llm = {
    resolveModelInfo: async () => ({
      context: { contextWindow: windowTokens.value },
      defaultMaxTokens: undefined,
    }),
  };
  const summaryText = opts.summaryText ?? 'probe native summary';
  class ProbeEngine extends host.BasicCompactionEngine {
    protected async summarize(input: AnyRecord): Promise<AnyRecord> {
      summarizeCalls.push({ messages: input.messages?.length ?? 0, purpose: input.purpose ?? null });
      return {
        summary: [{ type: 'text', text: summaryText }],
        provider: PROBE_PROVIDER,
        model: PROBE_MODEL,
      };
    }
  }
  const engine = new (ProbeEngine as any)(ctx, { auto: false, ...(opts.config ?? {}) });
  return { ctx, engine, summarizeCalls, windowTokens };
}

export interface SummarizerProbeHandle {
  ctx: any;
  engine: any;
  /** Every ctx.llm.stream call the native summarizer made, in order. */
  streamCalls: { provider: string; model: string; purpose: string; messages: number }[];
}

/**
 * Build an engine with the NATIVE summarize path intact (no subclass
 * override) wired to a fake llm whose `stream` records the exact options
 * the native summarizeWithLlm passes (lib/index.js:323) and returns a
 * fixed short summary. Used by S6 to measure the real target chain:
 * config.summarizationProvider/Model ?? session.requestHeader().config
 * ?? agent.options — requestContext plays no part (review fix C2).
 */
export async function createSummarizerProbe(
  host: HostBundle,
  opts: { summarizationProvider?: string; summarizationModel?: string; summaryText?: string } = {},
): Promise<SummarizerProbeHandle> {
  const ctx = new host.Context();
  new host.TokenMeter(ctx);
  const streamCalls: SummarizerProbeHandle['streamCalls'] = [];
  const summaryText = opts.summaryText ?? 'fake native summary text';
  const gen = (options: AnyRecord) => {
    streamCalls.push({
      provider: options.provider,
      model: options.model,
      purpose: options.purpose,
      messages: options.messages?.length ?? 0,
    });
    return (async function* () {
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield { type: 'text-delta', index: 0, text: summaryText };
      yield { type: 'block-end', index: 0, block: { type: 'text', text: summaryText } };
      yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } };
      yield { type: 'finish', reason: { kind: 'stop' } };
    })();
  };
  ctx.llm = {
    stream: (options: AnyRecord) => gen(options),
    prepareCall: async (config: AnyRecord) => ({ config, stream: (options: AnyRecord) => gen(options) }),
    resolveModelInfo: async () => ({ context: { contextWindow: 200_000 }, defaultMaxTokens: undefined }),
  };
  const engine = new (host.BasicCompactionEngine as any)(ctx, {
    auto: false,
    summarizationProvider: opts.summarizationProvider ?? '',
    summarizationModel: opts.summarizationModel ?? '',
    maxTokens: 100_000,
  });
  return { ctx, engine, streamCalls };
}

/**
 * Stand up the real agent stack (sessionProjections, sessions,
 * systemPrompt, tools + native executor, agents, agent-loop) with a fake
 * LlmRuntime service — used only by S5. The fake llm counts calls and
 * records each request's message texts; zero real inference.
 */
export async function createAgentStack(host: HostBundle): Promise<{
  ctx: any;
  agent: any;
  calls: { messages: string[] }[];
  dispose: () => Promise<void>;
}> {
  const imp = (rel: string) => import(hostUrl(rel));
  const projMod = await imp('dsh-session-projection/lib/index.js');
  const spMod = await imp('dsh-system-prompt/lib/index.js');
  const toolsMod = await imp('dsh-tools/lib/index.js');
  const agentMod = await imp('dsh-agent/lib/index.js');
  const loopMod = await imp('dsh-agent-loop/lib/index.js');
  const execMod = await imp('dsh-tool-executor-native/lib/index.js');
  const sessionMod = await imp('dsh-session/lib/index.js');

  const calls: { messages: string[] }[] = [];
  const gen = (options: AnyRecord) => {
    const texts = (options.messages ?? []).map((m: AnyRecord) => {
      try {
        return (m.content ?? []).filter((b: AnyRecord) => b.type === 'text').map((b: AnyRecord) => b.text).join(' ');
      } catch {
        return '';
      }
    });
    calls.push({ messages: texts });
    const reply = `fake-reply-${calls.length}`;
    return (async function* () {
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield { type: 'text-delta', index: 0, text: reply };
      yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } };
      yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } };
      yield { type: 'finish', reason: { kind: 'stop' } };
    })();
  };
  class FakeLlm extends host.Service {
    constructor(ctx: any) { super(ctx, 'llm'); }
    async prepareCall(config: AnyRecord) { return { config, stream: (options: AnyRecord) => gen(options) }; }
    async resolveModelInfo() { return { context: { contextWindow: 200_000 }, defaultMaxTokens: undefined }; }
    stream(options: AnyRecord) { return gen(options); }
  }

  const ctx = new host.Context();
  await ctx.plugin(projMod.default ?? projMod.SessionProjectionRegistry);
  await ctx.plugin(sessionMod.SessionStore);
  await ctx.plugin(spMod.default ?? spMod.SystemPrompt);
  await ctx.plugin(toolsMod.default ?? toolsMod.ToolsService);
  await ctx.plugin(agentMod.default ?? agentMod.AgentRegistry);
  await ctx.plugin(FakeLlm);
  await ctx.plugin(execMod);
  await ctx.plugin(loopMod.default ?? loopMod.AgentLoop);

  const id = host.SessionId(`probe-s5-${Date.now()}`);
  const agent = await ctx.agentLoop.create(id, { provider: PROBE_PROVIDER, model: PROBE_MODEL }, {});
  const dispose = async () => {
    try { await agent.dispose?.(); } catch { /* best effort probe teardown */ }
    try { await ctx.dispose?.(); } catch { /* best effort probe teardown */ }
  };
  return { ctx, agent, calls, dispose };
}
