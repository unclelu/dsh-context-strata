/**
 * 插件装配层（设计 §4.1/§4.2；Task 6）：薄入口，只做依赖装配与事件接线，
 * 不含调度判断（判断在 `core/scheduler.decide`，渲染在 `core/render`）。
 *
 * pre-step 处理器职责（§6/§6.3，判定点只在 pre-step）：
 * 1. 不按会话类型分流：subagent/fork/普通会话同权调度（结构修复定案）；
 * 2. 取 step 快照；GateResult 失败时原样 `next(payload)` 放行（不阻断模型步）；
 * 3. M-1 游标差分：runtime.incrementsCursor 与快照累计计数之差即本轮增量，
 *    恰一次消费（消费后游标随整对象回写）；首次观测无游标时采纳当次计数
 *    （存量历史不回溯记 defer）；
 * 4. M-2 投递步排除：deferSkipArmed 时从本次模型步增量扣除 1（S5 落点：
 *    pre-step 投递次步可见，投递步自身完成不记 defer）；臂只在
 *    「无 pending 在途 → 本次发出」时置位，重复投递不叠加（保 I-3 口径）；
 * 5. decide 发出时以 calibrate 快照渲染（§5.3 校准口径），构造 strata-nudge
 *    消息经 adapter.injectNudge 投递；恒 `return next(payload)`。
 *
 * 锚定计量接线（Task 4，设计 §5.1/§5.6）：冻结配置 enabled 且解析模式 anchor
 * 时于 decide 前同步采样传入（三态语义见 scheduler），标题读 DecideResult
 * 触发值出口，命中档位时 calibrate 快照复用本轮样本总量（至多一次 measure）。
 *
 * `installStrata` 为可测装配入口（契约测试直调，不经 Service 生命周期，
 * 规避测试侧 cordis 双实例符号问题）；`ContextStrata` 为真实插件类。
 */
import { Service, type Context } from '@deepseek-ai/cordis';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { DEFAULT_PLUGIN_CONFIG, resolveGrowthMeasurement, type PluginConfig } from './config.js';
import { renderNudgeList } from './core/render.js';
import { decide, type SessionRuntime } from './core/scheduler.js';
import { HostAdapter, isGateFailure } from './host/adapter.js';
import { STRATA_NUDGE_SOURCE } from './host/sources.js';
import { createStrataSection } from './prompt/section.js';
import { resolvePromptLocale } from './prompt/text.js';
import { SessionRuntimeStore } from './runtime.js';
import { createContextCompressTool } from './tools/compress.js';
import { createContextRetrieveTool, createContextSearchTool } from './tools/retrieve.js';
import { createContextStatusTool, strataToolRegistrationOptions } from './tools/status.js';

export interface StrataInstallation {
  adapter: HostAdapter;
  store: SessionRuntimeStore;
  config: PluginConfig;
  handlePreStep(payload: any, next: any): Promise<any>;
  dispose(): Promise<void>;
}

/** 装配全部组件并接线（投影 unit 先行注册，其余服务面缺配时跳过）。 */
export async function installStrata(
  ctx: Context,
  rawConfig?: Partial<PluginConfig>,
): Promise<StrataInstallation> {
  const config: PluginConfig = Object.freeze({ ...DEFAULT_PLUGIN_CONFIG, ...(rawConfig ?? {}) });
  const adapter = new HostAdapter(ctx);
  await adapter.registerProjectionUnit();
  const store = new SessionRuntimeStore();
  const cleanups: Array<() => unknown> = [];

  // 会话销毁回收易失态（Important-2）：session/disposed 的 payload 为 Session
  // 对象（dsh-session 事件声明 + emitDisposed callbackArgs=[session]，与投影
  // 缓存服务同用法）；store.dispose 同清 scheduler 态与原文索引两表，后续同
  // id 调用由 getOrCreate/setOriginIndex 懒重建。退订入既有 cleanups 随销毁退订。
  const onDisposed = (ctx as any).on;
  if (typeof onDisposed === 'function') {
    const off = onDisposed.call(ctx, 'session/disposed', (session: any) => {
      const id = session?.id;
      if (id !== undefined && id !== null) store.dispose(String(id));
    });
    if (typeof off === 'function') cleanups.push(off);
  }

  // 静态 section（服务面可缺配，缺配时不注册）
  const promptService = (ctx as any).systemPrompt;
  if (promptService !== undefined && typeof promptService.section === 'function') {
    const off = promptService.section(createStrataSection(resolvePromptLocale(config.promptLocale)));
    if (typeof off === 'function') cleanups.push(off);
  }

  // context_status / context_compress 工具：条件激活走共用出口
  // strataToolRegistrationOptions（when 恒放行，子会话同权定案）；compress 为 exclusive 声明（§8 首段，
  // 不声明 isConcurrencySafe），PTC 子调用入口翻译归 Task 10
  const toolsService = (ctx as any).tools;
  if (toolsService !== undefined && typeof toolsService.register === 'function') {
    const offStatus = toolsService.register(
      createContextStatusTool({ adapter, store, config }),
      strataToolRegistrationOptions(adapter),
    );
    if (typeof offStatus === 'function') cleanups.push(offStatus);
    const offCompress = toolsService.register(
      createContextCompressTool({ adapter, store, config }),
      strataToolRegistrationOptions(adapter),
    );
    if (typeof offCompress === 'function') cleanups.push(offCompress);
    // Task 9：retrieve/search parallel-safe 只读（§8 首段）——同共用 `when` 出口
    // 注册，定义上声明 isConcurrencySafe；与 compress exclusive 刻意不声明成对
    const offRetrieve = toolsService.register(
      createContextRetrieveTool({ adapter, store, config }),
      strataToolRegistrationOptions(adapter),
    );
    if (typeof offRetrieve === 'function') cleanups.push(offRetrieve);
    const offSearch = toolsService.register(
      createContextSearchTool({ adapter, store, config }),
      strataToolRegistrationOptions(adapter),
    );
    if (typeof offSearch === 'function') cleanups.push(offSearch);
  }

  /**
   * pre-step 监听器（Minor-2）：调度主体 `applyPreStep` 全程不触 next；
   * 主体抛错时 catch 吞掉（catch 内不触 decide/render 写路径），
   * 无论成败恒单次 `return next(payload)` 放行——严禁双调 next。
   */
  async function handlePreStep(payload: any, next: any): Promise<any> {
    try {
      await applyPreStep(payload);
    } catch {
      // 调度主体异常不穿透监听器；状态以 apply 已回写部分为准
    }
    return next(payload);
  }

  async function applyPreStep(payload: any): Promise<void> {
    const agent = payload?.agent;
    const session = agent?.session;
    if (session === undefined || session === null) return;
    // 结构修复定案（2026-12-11）：子会话同权调度——不按会话类型分流，
    // subagent/fork/普通会话同走本路径（基线恒以步进口径建）。

    const snapshotResult = adapter.getSnapshot(session, agent, 'step');
    if (isGateFailure(snapshotResult)) return;
    const snapshot = snapshotResult;

    const sessionId = String(session.id);
    const runtime = store.getOrCreate(sessionId, config, snapshot.meter.stepTokens, snapshot.counts.modelStepsCompleted);

    // M-1：累计计数差分（首次观测采纳当次计数为游标）。游标只吃调度消费的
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

    // M-2：投递步排除（臂消耗一次性）
    let armed = runtime.deferSkipArmed === true;
    if (armed && increments.modelStepsCompleted > 0) {
      increments.modelStepsCompleted = Math.max(0, increments.modelStepsCompleted - 1);
      armed = false;
    }

    const hadPendingBefore = runtime.defer.pending !== undefined;
    // 锚定采样门控（锚定计量 §5.1/§5.7）：会话冻结配置 enabled 且解析模式为
    // anchor 时采样（样本或 null）传入 decide，其余情形传 undefined 整步
    // 跳过锚定轨（heuristic 模式零采样、零额外 measure 成本）。
    // 同步不变式：getSnapshot 与 sampleAnchor 均为同步求值，其间及至 decide/
    // calibrate 快照构建不得插入 await（同尾一致性前提，§5.2/§5.5 守卫条）。
    const anchorSample =
      runtime.configSnapshot.enabled && resolveGrowthMeasurement(runtime.configSnapshot) === 'anchor'
        ? adapter.sampleAnchor(session)
        : undefined;
    const { decision, newRuntime, growthTokens: triggerGrowth } = decide(snapshot, runtime, runtime.configSnapshot, snapshot.counts.modelStepsCompleted, increments, adapter.pressureRatio(session), anchorSample);
    if (decision !== 'none' && !hadPendingBefore) armed = true;

    const finalRuntime: SessionRuntime = {
      ...newRuntime,
      incrementsCursor: {
        modelStepsCompleted: snapshot.counts.modelStepsCompleted,
        compressCompleted: snapshot.counts.compressCompleted,
        nativeCompressCompleted: snapshot.counts.nativeCompressCompleted,
      },
      deferSkipArmed: armed,
    };
    store.set(sessionId, finalRuntime);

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
      // 标题读 decide 触发值出口（§5.6 同源）：显示 max(0,·) 纪律沿现行预算式；
      // undefined（计量缺失/校准早返回轮）经 render 既有回退落无数字标题。
      const text = renderNudgeList(renderSnapshot, runtime.configSnapshot, {
        decision,
        locale,
        streak: newRuntime.defer.streak,
        growthTokens: triggerGrowth !== undefined ? Math.max(0, triggerGrowth) : undefined,
        // 首提醒变体（nudgeCount 含本轮递增，恰为 1 即会话首个 emit）
        firstReminder: newRuntime.nudgeCount === 1,
      });
      try {
        const message = createUserMessage({
          source: STRATA_NUDGE_SOURCE,
          content: [{ type: 'text', text }],
        });
        adapter.injectNudge(session, message);
      } catch {
        // 投递失败不阻断主流程（fire-and-forget，§4.2）
      }
    }
  }

  const offPreStep = (ctx as any).on?.('agent/pre-step', handlePreStep);
  if (typeof offPreStep === 'function') cleanups.push(offPreStep);

  let disposed = false;
  return {
    adapter,
    store,
    config,
    handlePreStep,
    async dispose(): Promise<void> {
      if (disposed) return;
      disposed = true;
      for (const fn of cleanups.splice(0)) {
        try { fn(); } catch { /* 清理失败不阻断其余清理 */ }
      }
      store.clear();
      await adapter.dispose();
    },
  };
}

/** 真实插件类：装配委托 installStrata，初始化等待投影 unit 注册完成。 */
export class ContextStrata extends Service {
  // inject 必须覆盖装配与适配器经 ctx 属性访问的全部服务面（投影注册表、静态
  // section、工具注册面、计量器、agent 注册表）：Cordis 对未声明 inject 的服务
  // 属性访问直接抛错（link 安装实测：cannot get property "systemPrompt" without
  // inject），直调 installStrata 的测试面不经此门、测不出该问题。
  static inject = ['sessionProjections', 'systemPrompt', 'tools', 'tokenMeter', 'agents'];

  #installation: Promise<StrataInstallation> | undefined;

  constructor(ctx: Context, config?: Partial<PluginConfig>) {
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
