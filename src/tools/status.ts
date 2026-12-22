/**
 * `context_status` 工具：
 * 只读校准快照 + 运行态 → `renderStatus` 全字段回执。parallel-safe
 * （只读同一不可变快照）。
 *
 * 子会话同权：0.3.0-rc.1 起宿主已移除条件激活
 * `when`（tool-registry-roots），四工具改走 `ctx.tools.register(tool)` 无条件
 * 注册——恒放行语义与旧 `when: () => true` 等价，父/fork/subagent 会话步进
 * 声明集均含本工具；execute 无子会话防御，子会话走正常路径返回其自身状态。
 *
 * execute 的 session 解析：优先 `exec.agent.session`（实测 PTC 子调用下该路径在场），
 * 回落 `exec.session`。快照走 adapter calibrate 意图（校准口径）；
 * GateResult 失败回执文本携带失败码，不编造数值。渲染配置读 runtime 的
 * 会话冻结快照 `configSnapshot`（无 runtime 时回退闭包 config）。
 *
 * anchor 模式：执行时以新鲜快照的 session 采样一次只读现算增长行
 * （累计 + computeAnchorDelta 同源规则），不回写 runtime；链未建立/现算
 * 非有限回退现行步进差行（heuristic 字节面不变）。
 */
import { resolveGrowthMeasurement, type PluginConfig } from '../config.js';
import { assessSurface } from '../core/assessment.js';
import { deriveSuggestions } from '../core/candidates.js';
import { renderStatus } from '../core/render.js';
import { computeAnchorDelta, NUDGE_LOG_SHOWN } from '../core/scheduler.js';
import type { HostAdapter } from '../host/adapter.js';
import { isGateFailure } from '../host/adapter.js';
import { resolvePromptLocale } from '../prompt/text.js';
import type { SessionRuntimeStore } from '../runtime.js';

export const CONTEXT_STATUS_TOOL_NAME = 'context_status';

/** execute 整体兜底码（与 COMPRESS_INTERNAL_ERROR 同口径）。 */
export const STATUS_INTERNAL_ERROR_CODE = 'STATUS_INTERNAL_ERROR';

export interface ContextStatusDeps {
  adapter: HostAdapter;
  store: SessionRuntimeStore;
  config: PluginConfig;
  /** 压缩总开关实时读（装配注入）：缺省不门控；false 时关态文案（无增长行、无处置建议）。 */
  isCompressionEnabled?: () => boolean;
  /** 增长阈值实时读（装配注入）：缺省回快照/冻结配置值；注入时增长行阈值
   * 与处置建议派生同源于实时值。 */
  readGrowthTokens?: () => number;
}

export interface ContextStatusValue {
  text: string;
  visible: boolean;
}

/** 块表模式：relevant 缺省；非法/缺失值一律回 relevant（不报错、不静默给空表）。 */
type BlockTableMode = 'relevant' | 'all' | 'none';

function resolveBlockMode(args: unknown): BlockTableMode {
  const raw = (args as { blocks?: unknown } | null | undefined)?.blocks;
  return raw === 'all' || raw === 'none' ? raw : 'relevant';
}

/** nudge 判定日志开关：仅严格 `true` 渲染最近数条判定（含抑制 reason）。 */
function resolveNudgeLog(args: unknown): boolean {
  return (args as { nudgeLog?: unknown } | null | undefined)?.nudgeLog === true;
}

/** context_status 工具定义（宿主 ToolDefinition 契约：output 必填声明）。 */
export function createContextStatusTool(deps: ContextStatusDeps) {
  const { adapter, store, config } = deps;

  /** status 实现体（入口 execute 整体兜底，裸异常不越界）。 */
  async function executeStatus(args: unknown, exec: any): Promise<ContextStatusValue> {
    const session = (exec?.agent?.session ?? exec?.session) as any;
    if (session === undefined || session === null) {
      return { text: `${CONTEXT_STATUS_TOOL_NAME} unavailable: no session in execution context`, visible: true };
    }
    const snapshot = adapter.getSnapshot(session, exec?.agent, 'calibrate');
    if (isGateFailure(snapshot)) {
      return {
        text: `${CONTEXT_STATUS_TOOL_NAME} unavailable: ${snapshot.code} (${snapshot.detail})`,
        visible: true,
      };
    }
    const sessionId = String(session.id);
    const runtime = store.get(sessionId)
      ?? store.getOrCreate(sessionId, config, snapshot.meter.stepTokens, snapshot.counts.modelStepsCompleted);
    // 阈值同源覆盖：实时读优先（与判定面 effConfig 同口径），缺省原样。
    const baseConfig = runtime.configSnapshot ?? config;
    const liveGrowth = deps.readGrowthTokens?.() ?? baseConfig.growthTokens;
    const effectiveConfig = liveGrowth === baseConfig.growthTokens
      ? baseConfig
      : { ...baseConfig, growthTokens: liveGrowth };
    const locale = resolvePromptLocale(effectiveConfig.promptLocale);
    // 压缩总开关关态：render 增长行替换为停用说明，且关态不传处置建议
    // （双保险：render 跳过 + 本处不传，规格口径）。
    const compressionDisabled = deps.isCompressionEnabled?.() === false;
    // anchor 模式只读现算：以执行时刻新鲜 calibrate 快照的 session
    // 采样一次（工具面单次调用），现算 = 累计 + 同源差分规则。全程不回写
    // runtime（步内调用中心算不落账，下个 pre-step 由 decide 正式消费）；
    // 累计非有限 / 链未建立 / 现算非有限 → 不传 override，render 回退现行
    // 步进差现算式（步进差亦不可得时标 unknown，与现行缺失口径一致）。
    let anchorGrowthOverride: number | undefined;
    // 压缩后重锚挂起期：prev 刻意停在压前口径、本轮样本含
    // 压缩一次性跳变，不现算（否则 status 会打出上万的假增长），回退步进差行。
    if (resolveGrowthMeasurement(effectiveConfig) === 'anchor' && runtime.anchorResyncPending !== true) {
      try {
        const sample = typeof adapter.sampleAnchor === 'function' ? adapter.sampleAnchor(session) : null;
        const anchorGrowth = runtime.anchorGrowthTokens;
        if (
          runtime.anchorPrevStepTokens !== undefined
          && typeof anchorGrowth === 'number'
          && Number.isFinite(anchorGrowth)
        ) {
          const computed = anchorGrowth + computeAnchorDelta(
            sample,
            {
              prevStep: runtime.anchorPrevStepTokens,
              prevTotal: runtime.anchorPrevTotalTokens,
              prevKind: runtime.anchorPrevKind,
              prevLogRevision: runtime.anchorPrevLogRevision,
              lastRho: runtime.anchorLastRho,
            },
            Number(snapshot.meter.stepTokens),
          );
          if (Number.isFinite(computed)) anchorGrowthOverride = computed;
        }
      } catch {
        anchorGrowthOverride = undefined;
      }
    }
    return {
      text: renderStatus(snapshot, runtime, effectiveConfig, {
        locale,
        ...(compressionDisabled ? { compressionDisabled: true } : {}),
        // 检查点处置建议：与规划同一 deriveSuggestions 派生
        // （status 已付一次 measure，百块级 assessSurface 成本可忽略）。
        // 关态不传（见上双保险注）。
        ...(compressionDisabled
          ? {}
          : { lifecycleSuggestions: deriveSuggestions(assessSurface(snapshot, effectiveConfig), effectiveConfig) }),
        anchorGrowthOverride,
        blocks: resolveBlockMode(args),
        ...(resolveNudgeLog(args)
          ? { nudgeLogEntries: store.nudgeLog.recent(sessionId, NUDGE_LOG_SHOWN) }
          : {}),
      }),
      visible: true,
    };
  }

  return {
    name: CONTEXT_STATUS_TOOL_NAME,
    description:
      'Diagnostics for the context-strata plugin: report context pressure, growth to the next nudge, '
      + 'defer count, block-table summary, tool call counts '
      + '(context_compress / context_retrieve / context_search plus any other tool used '
      + 'in this session — 0 means that path was never used), '
      + 'landed compressions, recent compress transactions and lock state. '
      + 'Missing fields are reported as unknown. '
      + 'This tool is for diagnostics and manual inspection — a compression does not require a status check: '
      + 'reminders list the current candidates, and a rejected range returns a fresh block table. '
      + 'By default it also lists the block table (every non-checkpoint block with its node seqs, '
      + 'kind, tokens and protection level, plus the latest checkpoint; earlier checkpoints are '
      + 'collapsed to a count): pass blocks:"all" '
      + 'to list every block, blocks:"none" to omit the table.'
      + ' Pass nudgeLog:true to append the most recent nudge decisions '
      + '(per-step decision/reason/threshold/candidates, including suppressed rounds).',
    parameters: {
      type: 'object',
      properties: {
        blocks: {
          type: 'string',
          enum: ['relevant', 'all', 'none'],
          description:
            'Block table mode: relevant (default) = all non-checkpoint blocks + the latest '
            + 'checkpoint, earlier checkpoints collapsed to a count; all = every surface block; '
            + 'none = omit the table.',
        },
        nudgeLog: {
          type: 'boolean',
          description:
            'Append the most recent nudge decisions (default false): per-step '
            + 'decision/reason/threshold/candidate totals, so a suppressed round '
            + '(cooldown / below threshold / insufficient candidates / locked) is visible.',
        },
      },
      additionalProperties: false,
    },
    // 0.3.0-rc.1 起 isConcurrencySafe 为函数签名（宿主逐次以 args 调用求值），
    // 布尔字面量会被调用点当函数执行而抛错落 exclusive——恒真以函数声明。
    isConcurrencySafe: () => true,
    output: {
      schema: {
        type: 'object',
        properties: {
          text: { type: 'string' },
          visible: { type: 'boolean' },
        },
        required: ['text', 'visible'],
        additionalProperties: true,
      },
      render: (_args: unknown, value: ContextStatusValue) => [
        { type: 'text', text: value.text },
      ],
    },
    async execute(args: unknown, exec: any): Promise<ContextStatusValue> {
      try {
        return await executeStatus(args, exec);
      } catch (err) {
        // 整体兜底：adapter/render 任何意外 → STATUS_INTERNAL_ERROR
        // 结构化回执（与 COMPRESS_INTERNAL_ERROR 同口径，裸异常不越界）。
        const detail = err instanceof Error ? err.message : String(err);
        return {
          text: `${CONTEXT_STATUS_TOOL_NAME} unavailable: ${STATUS_INTERNAL_ERROR_CODE} (${detail})`,
          visible: true,
        };
      }
    },
  };
}
