/**
 * 插件装配层：薄入口，只做依赖装配与事件接线，
 * 不含调度判断（判断在 `core/scheduler.decide`，渲染在 `core/render`）。
 *
 * pre-step 处理器职责（判定点只在 pre-step）：
 * 1. 不按会话类型分流：subagent/fork/普通会话同权调度（结构修复定案）；
 * 2. 取 step 快照；GateResult 失败时原样 `next(payload)` 放行（不阻断模型步）；
 * 3. 游标差分：runtime.incrementsCursor 与快照累计计数之差即本轮增量，
 *    恰一次消费（消费后游标随整对象回写）；首次观测无游标时采纳当次计数
 *    （存量历史不回溯记 defer）；
 * 4. 投递步排除：deferSkipArmed 时从本次模型步增量扣除 1（投递落点：
 *    pre-step 投递次步可见，投递步自身完成不记 defer）；臂只在
 *    「无 pending 在途 → 本次发出」时置位，重复投递不叠加；
 * 5. decide 发出时以 calibrate 快照渲染（校准口径），构造 strata-nudge
 *    消息经 adapter.injectNudge 投递；恒 `return next(payload)`。
 *
 * 锚定计量接线：冻结配置 enabled 且解析模式 anchor
 * 时于 decide 前同步采样传入（三态语义见 scheduler），标题读 DecideResult
 * 触发值出口，命中档位时 calibrate 快照复用本轮样本总量（至多一次 measure）。
 *
 * `installStrata` 为可测装配入口（契约测试直调，不经 Service 生命周期，
 * 规避测试侧 cordis 双实例符号问题）；`ContextStrata` 为真实插件类。
 */
import { Service, type Context, type Volatile } from '@deepseek-ai/cordis';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { normalizePluginConfig, resolveGrowthMeasurement, type PluginConfig } from './config.js';
import { StrataConfigSchema } from './config-schema.js';
import { assessSurface } from './core/assessment.js';
import { planCandidates, type CandidatePlan } from './core/candidates.js';
import { classifyIntent } from './core/nudge.js';
import { renderNudgeList } from './core/render.js';
import { decide, reseedRuntimeForReenable, type SessionRuntime } from './core/scheduler.js';
import { HostAdapter, isGateFailure } from './host/adapter.js';
import {
  acceptSnapshot,
  runtimeFromSnapshot,
  type PersistedAnchorSnapshot,
} from './host/anchor-store.js';
import { AnchorGateway, type AnchorHandle } from './host/anchor-gateway.js';
import { importLegacyAnchorsOnce } from './host/legacy-anchor-importer.js';
import { createSessionLogSource, type SessionLogPersistence } from './host/session-log-source.js';
import { registerStatsRoutes } from './host/stats-route.js';
import { registerSettingsRoute } from './host/settings-route.js';
import { StatsInvalidationHub } from './host/stats-events.js';
import { AnchorRepository } from './store/anchor-repository.js';
import { IndexRepository } from './store/index-repository.js';
import { acquireStoreLifecycle } from './store/lifecycle.js';
import { openStoreWithRecovery, type CorruptStoreRecovery } from './store/recovery.js';
import { StoreFailureError, type StoreClient } from './store/store-client.js';
import { resolveStorePath } from './store/store-path.js';
import { IndexCoordinator } from './indexing/coordinator.js';
import { StatsReadService } from './stats/read-service.js';
import { createSessionIdentityResolver } from './stats/session-title-resolver.js';
import { createSummaryResolver } from './stats/summary-resolver.js';
import { STRATA_NUDGE_SOURCE } from './host/sources.js';
import { createWarnOnce } from './host/warn-once.js';
import { createStrataSection } from './prompt/section.js';
import { resolvePromptLocale } from './prompt/text.js';
import { SessionRuntimeStore } from './runtime.js';
import { createContextCompressTool } from './tools/compress.js';
import { createContextRetireTool } from './tools/retire.js';
import { createContextRewriteTool } from './tools/rewrite.js';
import { createContextRetrieveTool, createContextSearchTool } from './tools/retrieve.js';
import { createContextStatusTool } from './tools/status.js';

export interface StrataInstallation {
  adapter: HostAdapter;
  store: SessionRuntimeStore;
  /** Absent only when the SQLite store could not be opened (volatile fallback). */
  anchorStore: AnchorGateway | undefined;
  /** 压缩总开关实时读函数：volatile 引用直读宿主原地值，其余为装配初值常量。 */
  compressionLive: () => boolean;
  /** 增长阈值实时读函数：volatile 引用经归一域实时读，其余为装配初值常量。 */
  growthLive: () => number;
  /** Present for the lifetime of the installation; closed first on dispose. */
  statsEvents: StatsInvalidationHub;
  /** Absent in trimmed test stacks without a session persistence service. */
  indexCoordinator: IndexCoordinator | undefined;
  /** Present only when a corrupt store family was quarantined and reopened. */
  storeRecovery?: CorruptStoreRecovery;
  config: PluginConfig;
  handlePreStep(payload: any, next: any): Promise<any>;
  dispose(): Promise<void>;
}

/** 装配层原始配置：compressionEnabled 与 growthTokens 可为 volatile 引用
 * （宿主加载器产物），其余键与 PluginConfig 同面；解包后一律经
 * normalizePluginConfig 归一。 */
export type RawStrataConfig = Omit<Partial<PluginConfig>, 'compressionEnabled' | 'growthTokens'>
  & {
    compressionEnabled?: boolean | Volatile<boolean>;
    growthTokens?: number | Volatile<number>;
  };

/** volatile 引用双条件探测（cosmokit 同式 + get 函数面）：宿主公开面无导出
 * isVolatile（Task 0 核定），双条件自检避免误认同形对象。 */
function isVolatileRef<T>(value: unknown): value is Volatile<T> {
  return typeof value === 'object' && value !== null
    && typeof (value as { get?: unknown }).get === 'function'
    && Symbol.for('cosmokit.volatile.write') in value;
}

/** 装配全部组件并接线（投影 unit 先行注册，其余服务面缺配时跳过）。 */
export async function installStrata(
  ctx: Context,
  rawConfig?: RawStrataConfig,
): Promise<StrataInstallation> {
  // 压缩总开关提取优先解包：volatile 引用必须在归一之前解出当前值（归一
  // 只认布尔字面量，引用原样传入会被吞成默认 true、开关永远关不掉）；
  // 直写布尔走常量读函数；双缺省回落归一后的冻结配置。
  const rawRecord = (rawConfig ?? {}) as unknown as Record<string, unknown>;
  const rawCompression = rawRecord.compressionEnabled;
  let liveFromRef: (() => boolean) | undefined;
  let normalizeInput: Record<string, unknown> = rawRecord;
  if (isVolatileRef(rawCompression)) {
    const ref = rawCompression;
    liveFromRef = (): boolean => {
      const value = ref.get();
      return typeof value === 'boolean' ? value : true;
    };
    normalizeInput = { ...rawRecord, compressionEnabled: liveFromRef() };
  }
  // 增长阈值同纪律提取：get() 当前值须先解出再冻结；实时读每次经
  // normalizePluginConfig 归一域净化（有限正数原样、期望外回默认），与
  // 初值同一口径，不另写净化式。
  const rawGrowth = rawRecord.growthTokens;
  let growthLiveFromRef: (() => number) | undefined;
  if (isVolatileRef<number>(rawGrowth)) {
    const ref = rawGrowth;
    growthLiveFromRef = (): number => normalizePluginConfig({ growthTokens: ref.get() }).growthTokens;
    normalizeInput = { ...normalizeInput, growthTokens: growthLiveFromRef() };
  }
  // 配置归一单一入口：未类型化宿主配置先逐键净化再冻结，坏值回默认不进消费面。
  const config: PluginConfig = Object.freeze(normalizePluginConfig(normalizeInput));
  const compressionLive: () => boolean = liveFromRef
    ?? (typeof rawCompression === 'boolean' ? () => rawCompression : () => config.compressionEnabled);
  const growthLive: () => number = growthLiveFromRef
    ?? (typeof rawGrowth === 'number'
      ? () => normalizePluginConfig({ growthTokens: rawGrowth }).growthTokens
      : () => config.growthTokens);
  // 失败吞没点告警：调度主体/投递失败同键只报一次，不再静默无痕。
  const warnOnce = createWarnOnce();
  const statsEvents = new StatsInvalidationHub();
  let anchorStore: AnchorGateway | undefined;
  let storeClient: StoreClient | undefined;
  let storeRecovery: CorruptStoreRecovery | undefined;
  let releaseStoreSlot: (() => void) | undefined;
  let indexCoordinator: IndexCoordinator | undefined;
  let disposed = false;
  const dbPath = resolveStorePath(config);
  try {
    releaseStoreSlot = await acquireStoreLifecycle(dbPath);
    const opened = await openStoreWithRecovery({ dbPath });
    storeClient = opened.store;
    storeRecovery = opened.recovery;
    if (storeRecovery !== undefined) {
      warnOnce('store.corrupt', new Error(
        `corrupt store quarantined to ${storeRecovery.diagnostics.join(', ')}; `
        + `original error: ${storeRecovery.originalError.message}`,
      ));
    }
    // 先完成旧锚定的校验、事务导入/归档或空库激活，再允许新写入和对外
    // 装配。blocked 绝不创建 AnchorGateway：旧数据不激活、不半导入。
    const imported = await importLegacyAnchorsOnce({ store: storeClient });
    if (imported.status === 'blocked') {
      warnOnce('anchor.import', new Error(`${imported.code}: ${imported.detail}`));
    } else {
      const repository = new AnchorRepository(storeClient);
      anchorStore = new AnchorGateway(repository, {
        onWarn: (stage, error) => warnOnce(stage, error),
        onSealed: (agent, sessionId) => store.disposeOwned(agent, sessionId),
      });
    }
  } catch (err) {
    // A broken store must not take the scheduling plugin down. Volatile
    // runtime remains available, but no unread fresh state is persisted.
    warnOnce('anchor.open', err);
    anchorStore = undefined;
    try { await storeClient?.close(); } catch { /* already failed */ }
    storeClient = undefined;
    releaseStoreSlot?.();
    releaseStoreSlot = undefined;
  }
  // config 注入：与本函数冻结归一配置同值，adapter 缺省时候选集恒空（仅
  // 测试接缝），生产路径必传。投影 unit 在库/旧错定导入完成之后才注册。
  const adapter = new HostAdapter(ctx);
  try {
    await adapter.registerProjectionUnit();
  } catch (error) {
    try { await storeClient?.close(); } catch { /* startup already failing */ }
    storeClient = undefined;
    releaseStoreSlot?.();
    releaseStoreSlot = undefined;
    statsEvents.close();
    throw error;
  }
  const store = new SessionRuntimeStore();
  const cleanups: Array<() => unknown> = [];
  const persistence = (ctx as any).sessionPersistence as SessionLogPersistence | undefined;
  const hasPersistencePort = persistence !== undefined
    && typeof persistence.list === 'function'
    && typeof persistence.stat === 'function'
    && typeof persistence.open === 'function';
  const indexRepository = storeClient !== undefined ? new IndexRepository(storeClient) : undefined;
  const resolveLiveIdentity = createSessionIdentityResolver(ctx);
  const offStatsRoutes = await registerStatsRoutes(ctx, {
    reader: new StatsReadService(
      storeClient ?? {
        read: () => Promise.reject(new StoreFailureError({
          code: 'unavailable', retryable: true, detail: '统计库当前不可用',
        })),
      },
      {
        resolveSessionIdentity: resolveLiveIdentity,
        // Read-repair: live identity wins; stale or missing snapshots are
        // written back best-effort so titles survive session-log deletion.
        ...(indexRepository !== undefined ? {
          recordTitleSnapshot: async (sessionId: string, identity) => {
            await indexRepository.recordTitleSnapshot({ sessionId, ...identity });
          },
        } : {}),
        ...(hasPersistencePort ? { resolveSummary: createSummaryResolver(persistence!) } : {}),
      },
    ),
    hub: statsEvents,
    readCompressionEnabled: compressionLive,
    readGrowthTokens: growthLive,
  });

  // 双键设置写路由：fiber entry 与 configEditor 惰性读取，逐请求判定可用性；
  // volatile 引用存在时优先直读作现值比对与写后回显（与 compressionLive /
  // growthLive 同源）。
  const offSettingsRoute = await registerSettingsRoute(ctx, {
    getEntry: () => (ctx as any).fiber?.entry,
    getEditor: () => (ctx as any).get?.('configEditor'),
    readLive: compressionLive,
    readGrowthLive: growthLive,
    ...(liveFromRef !== undefined ? { readRefValue: liveFromRef } : {}),
    ...(growthLiveFromRef !== undefined ? { readGrowthRefValue: growthLiveFromRef } : {}),
  });

  // 读 Worker 的 data_version 提示只标失效，不携带任何事实或 revision。
  const offStoreChanges = storeClient?.watchChanges(() => { statsEvents.invalidate(); });
  if (offStoreChanges !== undefined) cleanups.push(offStoreChanges);

  // 独立索引协调器只在库与宿主持久化只读端口同时可用时启动；读池或写
  // Worker 后来退出由协调器自身重试/退避，页面统计则显式报库不可用。
  if (storeClient !== undefined && hasPersistencePort) {
    try {
      indexCoordinator = new IndexCoordinator({
        repository: indexRepository!,
        logSource: createSessionLogSource(persistence!),
        onInvalidated: () => { statsEvents.invalidate(); },
        // Snapshot the display identity into the same transaction as new
        // facts, so a later session-log deletion cannot blank the title.
        resolveSessionIdentity: async (sessionId) => {
          const identity = await resolveLiveIdentity(sessionId);
          return identity !== null && identity.name !== null
            ? { sessionKind: identity.sessionKind, name: identity.name, parentSessionId: identity.parentSessionId }
            : null;
        },
      });
    } catch (error) {
      warnOnce('index.setup', error);
      indexCoordinator = undefined;
    }
  }

  const safeNotifyPersisted = (sessionId: string, priority: boolean): void => {
    if (disposed || indexCoordinator === undefined) return;
    try {
      indexCoordinator.notifyPersisted(sessionId, { priority });
    } catch (error) {
      // A hint is advisory; it must never change a tool receipt or block a step.
      warnOnce('index.hint', error);
    }
  };

  // 宿主 session/event 是提交后的 fire-and-forget feed；它只是让索引尽快
  // 核对，不保证持久化后端已写完，也不直接写事实。周期发现是最终保底。
  const onHostEvent = (ctx as any).on;
  if (typeof onHostEvent === 'function' && indexCoordinator !== undefined) {
    const off = onHostEvent.call(ctx, 'session/event', (session: any) => {
      const id = session?.id;
      if (id !== undefined && id !== null) safeNotifyPersisted(String(id), false);
    });
    if (typeof off === 'function') cleanups.push(off);
  }
  indexCoordinator?.start();

  // 会话销毁回收易失态：session/disposed 的 payload 为 Session
  // 对象（dsh-session 事件声明 + emitDisposed callbackArgs=[session]，与投影
  // 缓存服务同用法）；store.dispose 同清 scheduler 态与原文索引两表，后续同
  // id 调用由 getOrCreate/setOriginIndex 懒重建。退订入既有 cleanups 随销毁退订。
  const onDisposed = (ctx as any).on;
  if (typeof onDisposed === 'function') {
    const off = onDisposed.call(ctx, 'session/disposed', (session: any) => {
      const id = session?.id;
      if (id !== undefined && id !== null) store.disposeUnowned(String(id));
    });
    if (typeof off === 'function') cleanups.push(off);
  }

  // 静态 section（服务面可缺配，缺配时不注册）
  const promptService = (ctx as any).systemPrompt;
  if (promptService !== undefined && typeof promptService.section === 'function') {
    const off = promptService.section(createStrataSection(resolvePromptLocale(config.promptLocale)));
    if (typeof off === 'function') cleanups.push(off);
  }

  // context_status / context_compress 工具：0.3.0-rc.1 起宿主已移除条件激活
  // `when`（tool-registry-roots），四工具走 `ctx.tools.register(tool)` 无条件
  // 注册（子会话同权定案：旧 when 恒放行 ≡ 无条件）；compress 为 exclusive 声明
  // （不声明 isConcurrencySafe），PTC 子调用入口翻译不在本层做
  const toolsService = (ctx as any).tools;
  if (toolsService !== undefined && typeof toolsService.register === 'function') {
    const offStatus = toolsService.register(
      createContextStatusTool({ adapter, store, config, isCompressionEnabled: compressionLive, readGrowthTokens: growthLive }),
    );
    if (typeof offStatus === 'function') cleanups.push(offStatus);
    const offCompress = toolsService.register(
      createContextCompressTool({
        adapter, store, config,
        isCompressionEnabled: compressionLive,
        onPersisted: (sessionId) => safeNotifyPersisted(sessionId, true),
      }),
    );
    if (typeof offCompress === 'function') cleanups.push(offCompress);
    // context_retire 检查点生命周期三动作编排（retire/restore 面）——同无条件
    // 出口注册；exclusive 不声明 isConcurrencySafe（落盘后块表迁移，与 compress 同纪律）。
    // adapter 结构面满足 RetireAdapter（getOriginTexts 前置解析面为既有只读扩面）。
    const offRetire = toolsService.register(
      createContextRetireTool({
        adapter, store, config,
        isCompressionEnabled: compressionLive,
        onPersisted: (sessionId) => safeNotifyPersisted(sessionId, true),
      }),
    );
    if (typeof offRetire === 'function') cleanups.push(offRetire);
    // context_rewrite 检查点生命周期文本动作编排（rewrite 面）——同无条件
    // 出口注册；exclusive 不声明 isConcurrencySafe（恒先解析后快照 + 落盘后块表迁移）。
    const offRewrite = toolsService.register(
      createContextRewriteTool({
        adapter, store, config,
        isCompressionEnabled: compressionLive,
        onPersisted: (sessionId) => safeNotifyPersisted(sessionId, true),
      }),
    );
    if (typeof offRewrite === 'function') cleanups.push(offRewrite);
    // retrieve/search parallel-safe 只读——同无条件出口注册，
    // 定义上声明 isConcurrencySafe；与 compress exclusive 刻意不声明成对
    //
    // `toFile` 落盘的 workspace 基主来源——`workingDirectory` 是会话目录的单一所有者（相对路径解析根），
    // 在场时注入其 `get(session)`；服务缺配（如精简栈）时不注入，工具内回退
    // `session.header.cwd`（创建时可选 canonical 绝对目录），两者皆无则
    // `TO_FILE_UNAVAILABLE` 结构化拒绝，绝不回退到进程 cwd。
    const workingDirectory = (ctx as any).get?.('workingDirectory');
    const resolveWorkspaceCwd = typeof workingDirectory?.get === 'function'
      ? (target: unknown) => workingDirectory.get(target) as string
      : undefined;
    const offRetrieve = toolsService.register(
      createContextRetrieveTool({
        adapter,
        store,
        config,
        ...(resolveWorkspaceCwd !== undefined ? { resolveWorkspaceCwd } : {}),
      }),
    );
    if (typeof offRetrieve === 'function') cleanups.push(offRetrieve);
    const offSearch = toolsService.register(
      createContextSearchTool({ adapter, store, config }),
    );
    if (typeof offSearch === 'function') cleanups.push(offSearch);
  }

  /**
   * pre-step 监听器：调度主体 `applyPreStep` 全程不触 next；
   * 主体抛错时 catch 吞掉（catch 内不触 decide/render 写路径），
   * 无论成败恒单次 `return next(payload)` 放行——严禁双调 next。
   */
  async function handlePreStep(payload: any, next: any): Promise<any> {
    if (disposed) return next(payload);
    try {
      await applyPreStep(payload);
    } catch (err) {
      // 调度主体异常不穿透监听器；状态以 apply 已回写部分为准。告警一次留痕。
      warnOnce('index.preStep', err);
    }
    return next(payload);
  }

  async function applyPreStep(payload: any): Promise<void> {
    const agent = payload?.agent;
    const session = agent?.session;
    if (session === undefined || session === null) return;
    // 子会话同权调度——不按会话类型分流，
    // subagent/fork/普通会话同走本路径（基线恒以步进口径建）。

    const sessionId = String(session.id);
    // Production agents always carry their scope context. A real context
    // that refuses registration grants no permit and no runtime handoff.
    // Older direct fixtures omit ctx entirely; they remain volatile-only and
    // never reach the durable write path.
    let permit: AnchorHandle | undefined;
    if (anchorStore !== undefined && agent?.ctx !== undefined) {
      permit = anchorStore.acquire(agent, sessionId);
      if (permit === undefined) return;
    }
    const owned = permit !== undefined && typeof agent === 'object' && agent !== null;

    // 恢复（锚定状态持久化）：进程内首次遇到该会话时异步读一次
    // 快照；这是本流程唯一的 await，且必须发生在 getSnapshot/采样之前——
    // getSnapshot → sampleAnchor → decide 之间不得插 await（同尾一致性前提）。
    let runtime = owned ? store.getOwned(agent, sessionId) : store.get(sessionId);
    let seed: PersistedAnchorSnapshot | undefined;
    if (runtime === undefined && permit !== undefined) {
      seed = await permit.load();
      // await 期间同 session 可能已被另一 pre-step 建链：以内存态为准。
      runtime = store.getOwned(agent, sessionId);
    }

    // 本轮实时开关值只读一次（规格「每 pre-step 至多读两次，设计为一次」）：
    // 采样门、翻转判定、effEnabled 合成与 finalRuntime 落账同源复用。
    const compressionLiveNow = compressionLive();

    const snapshotResult = adapter.getSnapshot(session, agent, 'step');
    if (isGateFailure(snapshotResult)) return;
    const snapshot = snapshotResult;

    // 采样门控（锚定计量）：已有运行态用其冻结配置，恢复候选轮
    // 用当前配置（seed 恢复后 configSnapshot 按当前配置重新冻结）；
    // 至多一次 measure，且采样在 decide/校准快照之间保持同步。
    const gatingConfig = runtime?.configSnapshot ?? config;
    const anchorSample =
      gatingConfig.enabled && compressionLiveNow && resolveGrowthMeasurement(gatingConfig) === 'anchor'
        ? adapter.sampleAnchor(session)
        : undefined;

    // 恢复守卫六条：全过才恢复；任一不过丢弃整条记录、从头建链。
    let restored: SessionRuntime | undefined;
    if (
      runtime === undefined
      && seed !== undefined
      && acceptSnapshot(seed, anchorSample, snapshot.counts)
    ) {
      restored = runtimeFromSnapshot(seed, config, snapshot.meter.stepTokens);
    }
    runtime = owned
      ? store.getOrCreateOwned(agent, sessionId, config, snapshot.meter.stepTokens, snapshot.counts.modelStepsCompleted, restored)
      : store.getOrCreate(sessionId, config, snapshot.meter.stepTokens, snapshot.counts.modelStepsCompleted, restored);

    // 压缩总开关关→开重锚：上一轮存值 false、本轮实时 true 且存值存在
    //（=== false 已排除 undefined：新会话/旧快照零重锚，一次性偏差）→
    // 以本轮计量重锚整对象回写 store；decide 随后消费新 runtime，
    // 本轮实时值由 finalRuntime 组装处统一写入（恒 true 本轮起）。
    if (runtime.compressionLiveAtLastStep === false && compressionLiveNow) {
      runtime = reseedRuntimeForReenable(
        runtime,
        snapshot.meter.stepTokens,
        snapshot.counts.modelStepsCompleted,
      );
      if (owned) store.setOwned(agent, sessionId, runtime);
      else store.set(sessionId, runtime);
    }

    // 压缩总开关合成有效使能：会话冻结快照 enabled 与 volatile 实时值取与
    //（实时读只在此处与采样门合成，不回写快照）；候选规划/planStatus/decide 同源。
    const effEnabled = runtime.configSnapshot.enabled && compressionLiveNow;

    // 累计计数差分（首次观测采纳当次计数为游标）。游标只吃调度消费的
    // 三项；工具调用计数（counts.toolCalls）是只读观测面，不入游标也不参与差分。
    const cursor = runtime.incrementsCursor ?? {
      modelStepsCompleted: snapshot.counts.modelStepsCompleted,
      compressCompleted: snapshot.counts.compressCompleted,
      nativeCompressCompleted: snapshot.counts.nativeCompressCompleted,
    };
    const increments = {
      modelStepsCompleted: Math.max(0, snapshot.counts.modelStepsCompleted - cursor.modelStepsCompleted),
      compressCompleted: Math.max(0, snapshot.counts.compressCompleted - cursor.compressCompleted),
      nativeCompressCompleted: Math.max(0, snapshot.counts.nativeCompressCompleted - cursor.nativeCompressCompleted),
    };

    // 投递步排除（臂消耗一次性）
    let armed = runtime.deferSkipArmed === true;
    if (armed && increments.modelStepsCompleted > 0) {
      increments.modelStepsCompleted = Math.max(0, increments.modelStepsCompleted - 1);
      armed = false;
    }

    const hadPendingBefore = runtime.defer.pending !== undefined;
    // 候选规划接线：decide 前同步评估候选（只读快照块表，不触 measure）。
    // 失败降级 fail-open：plan=undefined、planStatus='failed'，decide 照旧
    // （无候选抑制不生效），渲染走评估失败三源句，绝不阻断模型步。
    let plan: CandidatePlan | undefined;
    if (effEnabled) {
      try {
        plan = planCandidates(assessSurface(snapshot, runtime.configSnapshot), runtime.configSnapshot);
      } catch {
        plan = undefined;
      }
    }
    const planStatus: 'ok' | 'empty' | 'failed' | undefined = !effEnabled
      ? undefined
      : plan === undefined
        ? 'failed'
        : plan.totalCount === 0
          ? 'empty'
          : 'ok';
    // 双键每轮现算：总开关与增长阈值同源于 volatile 实时读（保存返回后
    // 下一轮步即新值）；与快照全等时原样传快照，零分配常态不变。
    const effGrowth = growthLive();
    const effConfig = effEnabled === runtime.configSnapshot.enabled
        && effGrowth === runtime.configSnapshot.growthTokens
      ? runtime.configSnapshot
      : { ...runtime.configSnapshot, enabled: effEnabled, growthTokens: effGrowth };
    const { decision, newRuntime, growthTokens: triggerGrowth, reason, threshold, anchorBuilding } = decide(snapshot, runtime, effConfig, snapshot.counts.modelStepsCompleted, {
      increments,
      anchorSample,
      ...(plan !== undefined ? { candidates: { tokens: plan.totalTokens, count: plan.totalCount } } : {}),
      ...(planStatus !== undefined ? { planStatus } : {}),
      ...(plan?.blocked !== undefined ? { blocked: plan.blocked } : {}),
    });
    if (decision !== 'none' && !hadPendingBefore) armed = true;

    // 分级：intent 只改措辞不改判定。pending 未响应取
    // 入口口径（hadPendingBefore，decide 前捕获）——newRuntime.pending 每轮
    // emit 都新建，不能作未响应证据。
    const signals = {
      candidateTokens: plan?.totalTokens ?? 0,
      candidateCount: plan?.totalCount ?? 0,
      pendingUnresponded: hadPendingBefore,
    };
    const intent = decision === 'none'
      ? undefined
      : classifyIntent(decision, newRuntime, runtime.configSnapshot, signals).intent;

    // 判定日志：decide 后合成 entry 落会话侧表（不进 runtime、
    // 不落锚定记录）；lastNudgeStep/baseline 取 newRuntime 供抑制轮对照。
    store.appendNudgeLog(sessionId, {
      step: snapshot.counts.modelStepsCompleted,
      turn: snapshot.openTurn,
      decision,
      reason,
      ...(triggerGrowth !== undefined ? { growth: triggerGrowth } : {}),
      ...(threshold !== undefined ? { threshold } : {}),
      ...(intent !== undefined ? { intent } : {}),
      ...(anchorBuilding === true ? { anchorBuilding: true } : {}),
      ...(plan !== undefined ? { candidateTokens: plan.totalTokens, candidateCount: plan.totalCount } : {}),
      ...(planStatus !== undefined ? { planStatus } : {}),
      streak: newRuntime.defer.streak,
      pending: newRuntime.defer.pending !== undefined,
      lastNudgeStep: newRuntime.lastNudgeStep,
      baseline: Number.isFinite(newRuntime.stepBaselineTokens)
        ? Number(newRuntime.stepBaselineTokens)
        : null,
    });

    const finalRuntime: SessionRuntime = {
      ...newRuntime,
      incrementsCursor: {
        modelStepsCompleted: snapshot.counts.modelStepsCompleted,
        compressCompleted: snapshot.counts.compressCompleted,
        nativeCompressCompleted: snapshot.counts.nativeCompressCompleted,
      },
      deferSkipArmed: armed,
      // 本轮实时开关值落账（每轮恒写，含 false）：供下轮翻转判定与恒存捕获。
      compressionLiveAtLastStep: compressionLiveNow,
    };
    if (owned) store.setOwned(agent, sessionId, finalRuntime);
    else store.set(sessionId, finalRuntime);

    // 持久化：跳变点立即写，其余 250ms 防抖合并、只写最新值。
    const resyncFlipped =
      (runtime.anchorResyncPending === true) !== (finalRuntime.anchorResyncPending === true);
    permit?.save(finalRuntime, {
      immediate:
        decision !== 'none'
        || increments.compressCompleted > 0
        || increments.nativeCompressCompleted > 0
        || resyncFlipped,
    });

    if (decision !== 'none') {
      const locale = resolvePromptLocale(runtime.configSnapshot.promptLocale);
      // 判定轮 calibrate 复用本轮样本总量（已铸品牌）：已有采样时至多一次
      // measure；未采样（heuristic）时不传复用值，走既有校准路径。
      // 锚定模式样本为 null（采样失败）时跳过校准快照、回退 step 快照渲染：
      // 守「每 pre-step 至多一次 measure」字面不变式——失败同源下二次调用
      // 几乎必再失败，压力行标 unknown（render 既有降级）即可。
      const calibrated = anchorSample === null
        ? snapshot
        : adapter.getSnapshot(session, agent, 'calibrate', anchorSample?.total);
      const renderSnapshot = isGateFailure(calibrated) ? snapshot : calibrated;
      // 标题读 decide 触发值出口（同源触发值）：显示 max(0,·) 纪律沿现行预算式；
      // undefined（计量缺失/校准早返回轮）经 render 既有回退落无数字标题。
      // 仅 header.origin==='subagent' 的子会话带续接事实行（fork/普通会话 fail-open 不带）
      const subagentChild = (session as any)?.header?.origin === 'subagent';
      const text = renderNudgeList(renderSnapshot, effConfig, {
        decision,
        locale,
        streak: newRuntime.defer.streak,
        growthTokens: triggerGrowth !== undefined ? Math.max(0, triggerGrowth) : undefined,
        plan,
        ...(subagentChild ? { subagentChild: true } : {}),
        ...(intent !== undefined ? { intent } : {}),
        ...(planStatus !== undefined ? { planStatus } : {}),
        ...(threshold !== undefined ? { threshold } : {}),
      });
      try {
        const message = createUserMessage({
          source: STRATA_NUDGE_SOURCE,
          content: [{ type: 'text', text }],
        });
        adapter.injectNudge(session, message);
      } catch (err) {
        // 投递失败不阻断主流程（fire-and-forget），告警一次留痕。
        warnOnce('index.nudgeInject', err);
      }
    }
  }

  const offPreStep = (ctx as any).on?.('agent/pre-step', handlePreStep);
  if (typeof offPreStep === 'function') cleanups.push(offPreStep);

  const installation: StrataInstallation = {
    adapter,
    store,
    anchorStore,
    compressionLive,
    growthLive,
    config,
    statsEvents,
    indexCoordinator,
    ...(storeRecovery !== undefined ? { storeRecovery } : {}),
    handlePreStep,
    async dispose(): Promise<void> {
      if (disposed) return;
      disposed = true;
      // 逆序：先拒新工作并中止统计读/事件流，再停索引与工具/事件提示，
      // 然后封存锚定写入许可等其结算，最后有界关库。
      try {
        await offStatsRoutes?.();
      } catch { /* 路由卸载失败不阻断其余清理 */ }
      try {
        await offSettingsRoute?.();
      } catch { /* 路由卸载失败不阻断其余清理 */ }
      statsEvents.close();
      for (const fn of cleanups.splice(0)) {
        try { await fn(); } catch { /* 清理失败不阻断其余清理 */ }
      }
      try {
        await indexCoordinator?.stop();
      } catch { /* 停止索引失败仍须封存写入许可 */ }
      try {
        await anchorStore?.sealAll();
      } catch {
        // 写入许可结算失败不阻断关库；Worker 关闭会让在途写失败返回。
      }
      try {
        await storeClient?.close();
      } catch { /* 存储关闭失败仍须释放槽位与内存 */ }
      releaseStoreSlot?.();
      releaseStoreSlot = undefined;
      store.clear();
      await adapter.dispose();
    },
  };
  return installation;
}

/** 真实插件类：装配委托 installStrata，初始化等待投影 unit 注册完成。 */
export class ContextStrata extends Service {
  // inject 必须覆盖装配与适配器经 ctx 属性访问的全部服务面（投影注册表、静态
  // section、工具注册面、计量器、agent 注册表、会话注册表、Connection Fetch）：
  // Cordis 对未声明 inject 的服务属性访问直接抛错（link 安装实测：cannot get
  // property "systemPrompt" without inject），直调 installStrata 的测试面不经
  // 此门、测不出该问题。
  static inject = ['sessionProjections', 'systemPrompt', 'tools', 'tokenMeter', 'agents', 'sessions', 'sessionPersistence', 'connection'];

  // 宿主配置面镜像：加载器以此解析 profile 配置，compressionEnabled 为
  // 唯一 volatile 键（原地更新不重启 fiber，装配层解包为实时读函数）。
  static Config = StrataConfigSchema;

  #installation: Promise<StrataInstallation> | undefined;

  constructor(ctx: Context, config?: RawStrataConfig) {
    super(ctx, 'context-strata');
    this.#installation = installStrata(ctx, config);
  }

  async [Service.init](): Promise<void> {
    await this.#installation;
  }

  async dispose(): Promise<void> {
    const installation = await this.#installation;
    await installation?.dispose();
  }
}

export default ContextStrata;
