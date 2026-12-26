/**
 * Host-contract probe harness (transaction/surface/compaction probes and
 * retrieval checks).
 *
 * Loads the installed DSH 0.3.0-rc.2 host packages by absolute file URL (the
 * project intentionally has no host dependencies in package.json) and
 * builds detached in-memory Sessions to exercise the real Session.append /
 * surface / compaction-engine surfaces. No real model is ever called:
 * summarizers are subclass stubs (createProbeEngine) or the native
 * summarize path wired to a recording fake llm (createSummarizerProbe,
 * for provider/model resolution probes), and agent-stack probes
 * (delivery-point, PTC sub-call, dual-listener and section-registration
 * checks) use a fake LlmRuntime
 * service (createAgentStack).
 *
 * Host root resolution (hygiene, mirrors vitest.config.ts):
 * generated tsconfig.host.json (scripts/gen-host-paths.mjs) first, then env
 * DSH_HOST_MODULES; both missing -> explicit throw. No machine-absolute
 * fallback remains (pnpm test/typecheck run the generator first).
 */

// @ts-ignore -- no Node types in project lib; node:fs exists at runtime only
import { readFileSync } from 'node:fs';

type AnyRecord = Record<string, any>;

function hostRootFromGenerated(): string | undefined {
  try {
    const raw = readFileSync('tsconfig.host.json', 'utf8') as unknown as string;
    const parsed = JSON.parse(raw) as {
      compilerOptions?: { paths?: Record<string, string[] | undefined> };
    };
    const cordisPath = parsed?.compilerOptions?.paths?.['@deepseek-ai/cordis']?.[0];
    if (typeof cordisPath === 'string') {
      return cordisPath.replace(/\/cordis\/lib\/types\/index\.d\.ts$/, '');
    }
  } catch {
    // generated file missing/corrupt -> env fallback below
  }
  return undefined;
}

const HOST_ROOT: string = (
  hostRootFromGenerated()
  ?? (globalThis as AnyRecord).process?.env?.DSH_HOST_MODULES
  ?? (() => {
    throw new Error(
      '[harness] host root unresolved: tsconfig.host.json missing and DSH_HOST_MODULES unset; '
      + 'run `node scripts/gen-host-paths.mjs` (pnpm test/typecheck do this automatically)',
    );
  })()
).replaceAll('\\', '/');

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

/** Import any installed host package file by package-relative path (lib entry, nested deps like zod). */
export function loadHostModule(rel: string): Promise<any> {
  return import(hostUrl(rel));
}

/** Probe evidence logging (tsconfig lib has no DOM/node console declaration). */
export const probeLog: (...args: unknown[]) => void = (...args) => {
  (globalThis as any).console?.log(...args);
};

/** Millisecond clock for cost probes (performance is not in the tsconfig lib either). */
export const performanceNow = (): number =>
  typeof (globalThis as any).performance?.now === 'function' ? (globalThis as any).performance.now() : Date.now();

export function loadHost(): Promise<HostBundle> {
  hostPromise ??= (async () => {
    const sessionMod = await import(hostUrl('dsh-session/lib/index.js'));
    // 0.3.0-rc.1：Session 类与 foldSurface 迁入 @deepseek-ai/dsh-session-store
    // （dsh-session 只剩接口与纯函数；见升级指南 session-store-package）。
    const storeMod = await import(hostUrl('dsh-session-store/lib/index.js'));
    const compactionMod = await import(hostUrl('dsh-compaction/lib/index.js'));
    const llmMod = await import(hostUrl('dsh-llm/lib/index.js'));
    const cordisMod = await import(hostUrl('cordis/lib/index.js'));
    const basicMod = await import(hostUrl('dsh-compaction-basic/lib/index.js'));
    const tmMod = await import(hostUrl('dsh-token-meter/lib/index.js'));
    return {
      Session: storeMod.Session,
      SessionId: sessionMod.SessionId,
      CompactionId: compactionMod.CompactionId,
      foldSurface: storeMod.foldSurface,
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
 * Shared detached root for probe sessions (0.3.0-rc.1)：会话须经 sessionData
 * 构造（Session.create 已移除）。挂 PersistedSessionDataService 且不装持久化
 * 后端——其 createData 在无 persistence 时返回纯内存数据（宿主源码定案），
 * 恰合测试用无持久化会话的语义。ctx 常驻不销毁（数据对象绑定其服务实例）。
 */
let detachedCtxPromise: Promise<any> | undefined;
async function detachedRoot(host: HostBundle): Promise<any> {
  detachedCtxPromise ??= (async () => {
    const persistedMod = await loadHostModule('dsh-session-data-persisted/lib/index.js');
    const ctx = new host.Context();
    await ctx.plugin(persistedMod.default ?? persistedMod.PersistedSessionDataService);
    // SessionStore 向 sessionData 注册内核状态（requestHeader 等经其求值）：
    // detached 会话同样需要——否则 session.requestHeader() 恒 undefined，
    // adapter route 解析回落 agent.options 与真实部署行为分叉。
    const storeMod = await loadHostModule('dsh-session-store/lib/index.js');
    await ctx.plugin(storeMod.default ?? storeMod.SessionStore);
    return ctx;
  })();
  return detachedCtxPromise;
}

/**
 * Create a detached probe session (no persistence backend).
 * The session starts empty; callers seed events with the helpers below.
 */
export async function createProbeSession(label = 'probe'): Promise<ProbeSession> {
  const host = await loadHost();
  const ctx = await detachedRoot(host);
  const unique = `${label}-${Date.now()}-${++probeCounter}`;
  const data = await ctx.sessionData.create(host.SessionId(unique));
  const session = host.Session.fromData(data, { mode: 'create' });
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
  opts: {
    turn: number; step: number; userText: string; assistantText: string;
    /** assistant source 路由（0.3.0-rc.1 answered-route 投影按此折叠路由；缺省测试路由） */
    assistantProvider?: string; assistantModel?: string;
  },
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
      // 真实宿主 assistant 消息 source 恒带 provider/model（createAssistantMessage）；
      // 缺字段时 rc.1 compaction answered-route 折叠会空读崩溃（provider/model
      // 取值经实测确认）——保真补齐。
      message: {
        role: 'assistant', content: [{ type: 'text', text: opts.assistantText }],
        source: { kind: 'model', provider: opts.assistantProvider ?? PROBE_PROVIDER, model: opts.assistantModel ?? PROBE_MODEL },
      },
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
  /**
   * Checkpoint (`user/message`) text when it diverges from the summary
   * event text. Defaults to `summaryText` (all pre-existing probes keep
   * the identical-two-copies shape). Retrieval-index contract probe uses
   * a divergent value (pure summary + suffix line).
   */
  checkpointText?: string;
  provider?: string;
  model?: string;
  shadowedTokenCount?: number;
  /**
   * 'native' mirrors dsh-compaction-basic: sourceEventSeqs =
   * [compaction/start seq, compaction/summary seq, ...shadowed].
   * 'shadowed-only' carries only the shadowed seqs (spelling).
   * Both are accepted by Session validation (probe-verified).
   */
  variant?: 'native' | 'shadowed-only';
}

/** Build the four-connected transaction inputs (native region.ts spelling). */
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
  const checkpoint = [{ type: 'text', text: opts.checkpointText ?? opts.summaryText }];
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
        // distinct copy: deep-frozen by the host, must not alias the summary payload
        content: checkpoint,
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
 * The earlier tool/call-aware dual fold was a mislabel —
 * native has no tool/call branch (0.3.0-rc.1 region.ts 逐行核对一致）。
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
 * Session.append itself performs NO lock check (transaction-lock probe
 * evidence), so this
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
  // 0.3.0-rc.1：TokenMeter.init 经 sessionProjections 注册投影单元，而注册表
  // 注入 sessionData——顺序须为 sessionData → registry → TokenMeter。
  const persistedMod = await loadHostModule('dsh-session-data-persisted/lib/index.js');
  await ctx.plugin(persistedMod.default ?? persistedMod.PersistedSessionDataService);
  const projMod = await loadHostModule('dsh-session-projection/lib/index.js');
  await ctx.plugin(projMod.default ?? projMod.SessionProjectionRegistry);
  await ctx.plugin(host.TokenMeter);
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
 * fixed short summary. Used by the provider/model resolution probe to
 * measure the real target chain:
 * config.summarizationProvider/Model ?? session.requestHeader().config
 * ?? agent.options — requestContext plays no part.
 */
export async function createSummarizerProbe(
  host: HostBundle,
  opts: { summarizationProvider?: string; summarizationModel?: string; summaryText?: string } = {},
): Promise<SummarizerProbeHandle> {
  const ctx = new host.Context();
  // 同 createProbeEngine：sessionData → registry → TokenMeter 前置挂载。
  const persistedMod = await loadHostModule('dsh-session-data-persisted/lib/index.js');
  await ctx.plugin(persistedMod.default ?? persistedMod.PersistedSessionDataService);
  const projMod = await loadHostModule('dsh-session-projection/lib/index.js');
  await ctx.plugin(projMod.default ?? projMod.SessionProjectionRegistry);
  await ctx.plugin(host.TokenMeter);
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

export interface AgentStackOptions {
  /** 'native' (default) mounts the native executor globally; 'ptc' mounts the concrete local backends + NodePtcRuntime and applies the PTC executor on the agent scope. */
  executor?: 'native' | 'ptc';
  /** Per-call fake-llm script: return the stream chunks generator for call number `callNo` (1-based), or undefined for the default text reply. */
  genForCall?: (callNo: number, options: AnyRecord) => AsyncGenerator<any> | undefined;
  /** Reply text factory for default text replies (callNo-based). */
  replyText?: (callNo: number) => string;
  /** Session id label (uniqueness suffix appended from Date.now()). */
  label?: string;
  /**
   * Optional JSONL persistence root. When set the real rc.4 JSONL backend is
   * mounted before the persisted session-data service and agents are created,
   * so live session/event traffic is written by the host's own writer.
   */
  persistenceRoot?: string;
}

/**
 * Stand up the real agent stack (sessionProjections, sessions,
 * systemPrompt, tools + executor, agents, agent-loop) with a fake
 * LlmRuntime service. The fake llm counts calls and records each
 * request's message texts; zero real inference. Used by the delivery-point
 * checks (native, default reply), PTC sub-call and section-registration
 * checks (ptc executor + scripted tool-call streams), and the
 * dual-listener checks (native + scripted long replies).
 */
export async function createAgentStack(host: HostBundle, opts: AgentStackOptions = {}): Promise<{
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
  // 0.3.0-rc.1：tool-executor-* 更名为 tool-registry-*（根注册表模型，
  // 见升级指南 tool-registry-roots）；SessionStore 插件迁入 dsh-session-store。
  const execMod = await imp('dsh-tool-registry-native/lib/index.js');
  const storeMod = await imp('dsh-session-store/lib/index.js');
  const persistedMod = await imp('dsh-session-data-persisted/lib/index.js');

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
    const callNo = calls.length;
    const scripted = opts.genForCall?.(callNo, options);
    if (scripted !== undefined) return scripted;
    const reply = opts.replyText?.(callNo) ?? `fake-reply-${callNo}`;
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
    // TokenMeter._routeImagePricing calls ctx.get('llm')?.imageRequestPricing(...)
    // unguarded on the method: without it measure() throws inside the
    // native engine's pre-step listener and compaction silently never
    // fires (dual-listener probe-verified). Text-only fake: no image pricing.
    imageRequestPricing() { return undefined; }
    stream(options: AnyRecord) { return gen(options); }
  }

  const ctx = new host.Context();
  // 顺序定案（0.3.0-rc.1）：sessionData provider 须先于 session-store 与
  // session-projection 注册表（两者均注入 sessionData，未挂时不激活）。
  // 默认不装持久化后端：会话数据纯内存（persisted 服务无后端时内存降级）。
  // 验收栈按需挂真实 JSONL 后端（须先于 persisted 服务）。
  if (opts.persistenceRoot !== undefined) {
    const jsonl = await imp('dsh-session-persistence-jsonl/lib/index.js');
    await ctx.plugin(jsonl.default ?? jsonl, { root: opts.persistenceRoot, compression: 'none' });
  }
  await ctx.plugin(persistedMod.default ?? persistedMod.PersistedSessionDataService);
  await ctx.plugin(storeMod.default ?? storeMod.SessionStore);
  await ctx.plugin(projMod.default ?? projMod.SessionProjectionRegistry);
  await ctx.plugin(spMod.default ?? spMod.SystemPrompt);
  await ctx.plugin(toolsMod.default ?? toolsMod.ToolsService);
  await ctx.plugin(agentMod.default ?? agentMod.AgentRegistry);
  await ctx.plugin(FakeLlm);
  // TokenMeter resident (the dual-listener checks' native engine injects
  // it; harmless elsewhere).
  await ctx.plugin(host.TokenMeter);
  let ptcMod: any;
  if (opts.executor === 'ptc') {
    // Concrete local backends behind the abstract fs/subprocess/sandbox
    // services (probe-verified mount order; the abstract base packages
    // alone leave resolve/resolveExecutable/confine unimplemented).
    await ctx.plugin((await imp('dsh-fs-local/lib/index.js')).default);
    await ctx.plugin((await imp('dsh-subprocess-local/lib/index.js')).default);
    await ctx.plugin((await imp('dsh-sandbox-local/lib/index.js')).default);
    await ctx.plugin((await imp('dsh-sandbox-policy/lib/index.js')).default);
    await ctx.plugin((await imp('dsh-working-directory/lib/index.js')).default);
    await ctx.plugin((await imp('dsh-ptc-runtime-node/lib/index.js')).default);
    ptcMod = await imp('dsh-tool-registry-ptc/lib/index.js');
  } else {
    await ctx.plugin(execMod);
  }
  await ctx.plugin(loopMod.default ?? loopMod.AgentLoop);

  const id = host.SessionId(`${opts.label ?? 'probe-delivery'}-${Date.now()}`);
  // alpha.2 起 AgentLoop.create 已删除（升级指南 agent-loop-create）：改走
  // agents.create（AgentLoop 挂载时注册默认工厂），经 handle.agent 取 Agent，
  // 与 alpha.1 时 agentLoop.create 的委托实现等价。
  const handle = await ctx.agents.create({
    sessionId: id,
    agentOptions: { provider: PROBE_PROVIDER, model: PROBE_MODEL },
    meta: {},
  });
  const agent = handle.agent;
  if (ptcMod !== undefined) ptcMod.apply(agent.ctx, {});
  const dispose = async () => {
    try { await agent.dispose?.(); } catch { /* best effort probe teardown */ }
    try { await ctx.dispose?.(); } catch { /* best effort probe teardown */ }
  };
  return { ctx, agent, calls, dispose };
}

/** Stream one tool-call from the scripted fake llm (assembler chunk contract, dsh-llm types.ts StreamChunk). */
export async function* toolCallStream(callId: string, name: string, args: AnyRecord): AsyncGenerator<any> {
  const raw = JSON.stringify(args);
  yield { type: 'block-start', index: 0, blockType: 'tool-call' };
  yield { type: 'tool-call-delta', index: 0, id: callId, name, argumentsDelta: raw };
  yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: callId, name, arguments: raw } };
  yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } };
  yield { type: 'finish', reason: { kind: 'tool-calls' } };
}

/** Minimal valid ToolDefinition (host register() mandates output{,_schema,render}). */
export function makeProbeToolDef(
  name: string,
  execute: (args: any, exec: any) => Promise<any>,
): AnyRecord {
  return {
    name,
    description: `probe tool ${name}`,
    parameters: { type: 'object', properties: { hello: { type: 'string' } } },
    output: {
      schema: { type: 'object', properties: { pong: { type: 'string' } }, required: ['pong'] },
      render: (_args: unknown, value: unknown) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute,
  };
}

/**
 * Bare ctx with the projection registry + TokenMeter plugin awaited
 * (pressure-signal probe's proper meter face). Unlike createProbeEngine
 * (which constructs
 * TokenMeter directly on a ctx without a registry), this mounts the
 * registry first so TokenMeter.init can register its units and both
 * measure() and contextPressure() answer from real projection state.
 */
export async function createMeterStack(host: HostBundle): Promise<{
  ctx: any;
  meter: any;
  dispose: () => Promise<void>;
}> {
  const projMod = await loadHostModule('dsh-session-projection/lib/index.js');
  const persistedMod = await loadHostModule('dsh-session-data-persisted/lib/index.js');
  const ctx = new host.Context();
  // 注册表注入 sessionData：provider 必须先挂（0.3.0-rc.1），否则不激活。
  await ctx.plugin(persistedMod.default ?? persistedMod.PersistedSessionDataService);
  await ctx.plugin(projMod.default ?? projMod.SessionProjectionRegistry);
  await ctx.plugin(host.TokenMeter);
  const meter = ctx.tokenMeter;
  const dispose = async () => {
    try { await ctx.dispose?.(); } catch { /* best effort probe teardown */ }
  };
  return { ctx, meter, dispose };
}
