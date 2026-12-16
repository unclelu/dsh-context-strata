/**
 * 纯渲染（设计 §6.2 nudge 两档文案、§8.2 context_status 全字段；Task 6）。
 *
 * 入口：`renderNudgeList(snapshot, config, opts)` / `renderStatus(snapshot,
 * runtime, config, opts)`。消费既有不可变快照，只拼字符串——不读 log、
 * 不调宿主计量（块 tokens 由快照给出，§5.3/calibrate 在适配层完成）。
 * 文案资源来自 `../prompt/text.ts`（纯数据），locale 由调用方解析后传入。
 *
 * 保护尾区派生（G5，两处共用 `computeProtectedBlocks`）：
 * 保护分级单源在 `assessment.ts`（P1 §4.1 层 A）：最近 `preserveRecentBlocks`
 * 个**非检查点、非 standing** surface 块 + 最新一个检查点块 + standing 块
 * （按 key 分级）；被取代的 standing 旧块按无保护处理，观测面单列「已取代·可压」。
 */
import { resolveTokenFloor, type PluginConfig } from '../config.js';
import {
  UNKNOWN_TEXT,
  getPromptTexts,
  type NudgeTexts,
  type PromptLocale,
} from '../prompt/text.js';
import {
  classifyProtection,
  computeProtectedBlocks,
  type ProtectionTiers,
} from './assessment.js';
import {
  MAX_LISTED_CANDIDATES,
  type CandidatePlan,
  type CandidateRange,
  type LifecycleSuggestions,
} from './candidates.js';
import {
  effectiveGrowthThreshold,
  NUDGE_LOG_SHOWN,
  type DeferState,
  type NudgeLogEntry,
  type NudgeIntent,
  type SessionRuntime,
} from './scheduler.js';
import { seqLabel, spanLabel } from './seqref.js';
import type { Snapshot, SurfaceBlock, SurfaceBlockId } from './types.js';
import { summaryFloorChars } from './types.js';

/**
 * status 恒显示的工具调用项（恢复面三件：压/取回/搜索）。计数为 0 也照显示——
 * 「这条路径从未行使」必须是可见事实，而不是只有翻会话日志才知道的隐藏状态。
 */
const OBSERVED_TOOLS = ['context_compress', 'context_retrieve', 'context_search'];

export interface RenderOptions {
  decision?: 'regular' | 'emergency';
  locale?: PromptLocale;
  streak?: number;
  /** 本轮触发增长量（decide 出口值；锚定模式为锚定累计量）；常规档标题的触发依据，缺失时回退无数字标题。 */
  growthTokens?: number;
  /**
   * status 增长行的只读现算覆盖值（锚定计量 §5.6）：status 工具以执行时刻
   * 新鲜样本现算后传入，render 仅展示。在场（有限）时增长行用该值并携带
   * 来源标识；缺省/非有限时与现行步进差口径逐字一致（heuristic 字节面不变）。
   */
  anchorGrowthOverride?: number;
  /**
   * status 块表模式（B1，2026-12-12）：`relevant`（缺省）列出全部非检查点块 +
   * 最新检查点一行，更早的检查点折叠为一行计数；`all` 全列；`none` 不出块表。
   * 行格式与 nudge 同源，保护标记区分硬/软两级。
   */
  blocks?: 'relevant' | 'all' | 'none';
  /**
   * nudge 判定日志（P1 §6.5）：status 工具在 `nudgeLog:true` 时传入最近条目，
   * render 只取末 `NUDGE_LOG_SHOWN` 条逐行渲染；缺省/空数组不出该段。
   */
  nudgeLogEntries?: readonly NudgeLogEntry[];
  /**
   * 候选规划（P1 §5/§7.2）：index 与 decide 同源传入；缺省（评估失败降级）
   * 时走三源文案的失败句。标题阈值优先 opts.threshold，缺省回现算口径。
   */
  plan?: CandidatePlan;
  /** 提醒口吻（P1 §6.4）：缺省 advisory。 */
  intent?: NudgeIntent;
  /**
   * 子会话标志（P1，2026-12-16）：接线层按 header.origin==='subagent' 传入；
   * 在场（true）时每次提醒在意图行后追加续接事实行，不分档；
   * 缺省/false 时逐字不变（普通会话与旧调用方）。
   */
  subagentChild?: boolean;
  /** turn 阶段（P1 §6.4）：吃 pre-step payload 的 messages 判定；缺省不渲染该行。 */
  /** 候选评估状态（与 plan 冗余一致，缺省时由 plan 派生）。 */
  planStatus?: 'ok' | 'empty' | 'failed';
  /** 本轮生效增长阈值（decide 出口；缺省回 effectiveGrowthThreshold 现算）。 */
  threshold?: number;
  /**
   * 检查点处置建议（P2 §5 L4）：status 工具以 deriveSuggestions 现算传入，
   * renderStatus 在 relevant/all 块表后回显（none 不出）；缺省不出。
   */
  lifecycleSuggestions?: LifecycleSuggestions;
}

function finiteNumber(v: number | undefined): number | undefined {
  return v !== undefined && typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function pressureText(
  snapshot: Snapshot,
  opts: { label: string; windowLabel: string; percentLabel: string; includeWindow?: boolean },
): string {
  // 压力行读校准口径（结构修复 §3.4）；缺失标 unknown，不回落步进口径数。
  // includeWindow=false（常规档 nudge）只报压力总量：触发依据是增长量，
  // 窗口占比在常规档会诱导「离上限还远」的错误推论，仅紧急档与 status 保留。
  const total = finiteNumber(snapshot.meter.calibrateTokens);
  const window = finiteNumber(snapshot.meter.contextWindow);
  const usableWindow = window !== undefined && window > 0 ? window : undefined;
  const parts: string[] = [`${opts.label} ${total !== undefined ? String(total) : UNKNOWN_TEXT}`];
  if (opts.includeWindow === false) return parts[0];
  if (total !== undefined && usableWindow !== undefined) {
    parts.push(`${opts.windowLabel} ${String(usableWindow)} (${((total / usableWindow) * 100).toFixed(1)}% ${opts.percentLabel})`);
  } else {
    parts.push(`${opts.windowLabel} ${UNKNOWN_TEXT}`);
  }
  return parts.join(' · ');
}

function blockBase(
  block: SurfaceBlock,
  texts: { tierLabel: string; tokensUnit: string },
): string {
  const tier = block.kind === 'checkpoint' && block.tier > 0 ? ` ${texts.tierLabel}=${block.tier}` : '';
  return `${block.id} [${block.kind}] ${block.tokens} ${texts.tokensUnit}${tier} (${seqLabel(block.seqs)})`;
}

/** nudge 判定日志单行（字段恒在场者直出，缺省数值标 unknown，不编造）。 */
function nudgeLogLine(entry: NudgeLogEntry): string {
  const parts: string[] = [
    `step ${entry.step}`,
    entry.decision,
    `reason=${entry.reason}`,
  ];
  if (entry.intent !== undefined) parts.push(`intent=${entry.intent}`);
  if (entry.growth !== undefined) parts.push(`growth=${Math.round(entry.growth)}`);
  if (entry.threshold !== undefined) parts.push(`threshold=${Math.round(entry.threshold)}`);
  if (entry.candidateTokens !== undefined) {
    parts.push(`candidates=${entry.candidateTokens}/${entry.candidateCount ?? 0}`);
  }
  parts.push(`streak=${entry.streak}`);
  parts.push(`pending=${entry.pending}`);
  parts.push(`lastNudgeStep=${entry.lastNudgeStep}`);
  parts.push(`baseline=${entry.baseline !== null ? Math.round(entry.baseline) : UNKNOWN_TEXT}`);
  parts.push(`planStatus=${entry.planStatus ?? UNKNOWN_TEXT}`);
  if (entry.emergencySuppressed === true) parts.push('emergencySuppressed=true');
  if (entry.anchorBuilding === true) parts.push('anchorBuilding=true');
  return parts.join(' · ');
}

/**
 * status 块表行（B1）：与 nudge 同源块格式，五级标记——退休（P2 §7.2 优先序
 * 最高：退休指针是本行最强状态事实，高于 tier 标记）、硬保护（`protect-all`
 * standing / latest-only 最新块 / 最新检查点，不可 force）、被取代（同组旧
 * standing 块，可压）、软保护（尾区，可 force）、其余无标记。
 */
function statusBlockLine(
  block: SurfaceBlock,
  tiers: ProtectionTiers,
  texts: { retiredMark: string; hardProtectedMark: string; supersededMark: string; softProtectedMark: string; uncompressibleMark: string; tierLabel: string; tokensUnit: string },
): string {
  const mark = block.retired === true
    ? ` · ${texts.retiredMark}`
    : tiers.hard.has(block.id)
      ? ` · ${texts.hardProtectedMark}`
      : tiers.superseded.has(block.id)
        ? ` · ${texts.supersededMark}`
        : tiers.soft.has(block.id)
          ? ` · ${texts.softProtectedMark}`
          : '';
  const uncompressibleMark = block.kind === 'unknown' ? ` · ${texts.uncompressibleMark}` : '';
  return `${blockBase(block, texts)}${mark}${uncompressibleMark}`;
}

/**
 * 候选行组成串（P1 §5.2）：最大类占比（按块种类 tokens）+ 其余合并口径；
 * 全段同一类时只报该类 100%。空段不可达（候选恒有块），防御回 unknown。
 */
function compositionLabel(range: CandidateRange, otherTemplate: string): string {
  const entries: Array<[string, number]> = [
    ['assistant', range.composition.assistant] as [string, number],
    ['user', range.composition.user] as [string, number],
    ['developer', range.composition.developer] as [string, number],
    ['checkpoint', range.composition.checkpoint] as [string, number],
    ['standing', range.composition.standing] as [string, number],
    ['nudge', range.composition.nudge] as [string, number],
  ].filter(([, t]) => t > 0);
  if (entries.length === 0 || range.tokens <= 0) return UNKNOWN_TEXT;
  let main = entries[0] as [string, number];
  for (const e of entries) if (e[1] > main[1]) main = e;
  const pct = Math.round((main[1] / range.tokens) * 100);
  const base = `${main[0]} ${pct}%`;
  return main[1] < range.tokens
    ? `${base} ${otherTemplate.replace('{pct}', String(100 - pct))}`
    : base;
}

/**
 * 检查点处置建议行（P2 §5 L2）：retire 聚合一行（前 3 + overflow 收尾，含
 * 拆分指令的双路径缓解）+ rewrite 一行。建议集为空时返回空数组（逐字不变）。
 * 仅供 plan 在场时调用——failed 路径（plan 缺失）结构上不出。
 */
function suggestionLines(s: LifecycleSuggestions | undefined, n: NudgeTexts, zh: boolean): string[] {
  if (s === undefined || (s.retire.length === 0 && s.rewrite.length === 0)) return [];
  const lines: string[] = [];
  if (s.retire.length > 0) {
    let items = s.retire
      .map((x) => `${x.blockId} (${x.tokens} ${n.tokensUnit})`)
      .join(zh ? '、' : ', ');
    if (s.retireOverflow > 0) {
      items += ` ${n.checkpointRetireOverflow.replace('{n}', String(s.retireOverflow))}`;
    }
    lines.push(` ${n.checkpointRetireHint.replace('{items}', items)}`);
  }
  const rewrite = s.rewrite[0];
  if (rewrite !== undefined) {
    lines.push(` ${n.checkpointRewriteHint
      .replace('{block}', rewrite.blockId)
      .replace('{tokens}', String(rewrite.tokens))}`);
  }
  return lines;
}

/**
 * nudge 文案（P1 §7.2 恒有行契约）：标题行（增长/阈值）→ intent 首行
 * → 压力行（紧急档带窗口占比）→ 候选头 → 候选行 → 排除行 →
 * 摘要下限行（逐候选合计）→ 检查点处置建议行（P2 §5 L2，有建议时）→
 * effectiveHint → 纪律尾句（仅 advisory）。
 * 无候选时按 planStatus 三源分述（真无/全低于下限/评估失败）。plan 缺省即
 * 评估失败降级（fail-open：decide 照旧发提醒，渲染不抛错）。
 */
export function renderNudgeList(
  snapshot: Snapshot,
  config: PluginConfig,
  opts: RenderOptions = {},
): string {
  const texts = getPromptTexts(opts.locale ?? 'en');
  const n = texts.nudge;
  const zh = (opts.locale ?? 'en') === 'zh';
  const plan = opts.plan;
  const planStatus: 'ok' | 'empty' | 'failed' = opts.planStatus
    ?? (plan === undefined ? 'failed' : plan.totalCount === 0 ? 'empty' : 'ok');
  const intent: NudgeIntent = opts.intent ?? 'advisory';
  const lines: string[] = [];

  if (opts.decision === 'emergency') {
    lines.push(n.emergencyTitle);
  } else {
    const growth = finiteNumber(opts.growthTokens);
    const threshold = finiteNumber(opts.threshold)
      ?? effectiveGrowthThreshold(config, snapshot.meter.contextWindow);
    if (growth !== undefined && Number.isFinite(threshold)) {
      const title = n.regularTitle;
      lines.push(
        title
          .replace('{growth}', String(Math.round(growth)))
          .replace('{threshold}', String(Math.round(threshold))),
      );
    } else {
      lines.push(n.regularTitlePlain);
    }
  }

  lines.push(intent === 'directive' ? n.intentDirective : n.intentAdvisory);
  if (opts.subagentChild === true) {
    lines.push(n.subagentResumeLine);
  }
  lines.push(pressureText(snapshot, {
    label: n.pressureLabel,
    windowLabel: n.windowLabel,
    percentLabel: n.percentLabel,
    includeWindow: opts.decision === 'emergency',
  }));
  if (opts.decision === 'regular' && (opts.streak ?? 0) >= config.deferThreshold) {
    lines.push(' ' + n.escalatedLine.replace('{streak}', String(opts.streak ?? 0)));
  }

  if (plan !== undefined && plan.listed.length > 0) {
    lines.push(n.candidateHeader);
    const byId = new Map(snapshot.surfaceBlocks.map((b) => [b.id, b]));
    plan.listed.forEach((range, idx) => {
      const rangeText = range.fromId === range.toId ? range.fromId : `${range.fromId}..${range.toId}`;
      const nudgeBlocks = range.blockIds.filter((id) => byId.get(id)?.sourceKind === 'strata-nudge').length;
      const notes: string[] = [];
      if (range.containsUser) notes.push(n.containsUserWarn);
      if (range.checkpointCount > 0) {
        let note = n.containsCheckpointNote.replace('{n}', String(range.checkpointCount));
        if (nudgeBlocks > 0) {
          note += `（${n.containsNudgeNote.replace('{n}', String(nudgeBlocks))}）`;
        }
        notes.push(note);
      } else if (nudgeBlocks > 0) {
        notes.push(n.containsNudgeNote.replace('{n}', String(nudgeBlocks)));
      }
      lines.push(' ' + n.candidateLine
        .replace('{i}', String(idx + 1))
        .replace('{range}', rangeText)
        .replace('{blocks}', String(range.blockIds.length))
        .replace('{tokens}', String(range.tokens))
        .replace('{composition}', compositionLabel(range, n.compositionOther))
        .replace('{notes}', notes.length > 0 ? ` · ${notes.join(' · ')}` : ''));
    });
    // 排除汇总（§5.1）：五类主桶 + 歧义/校验兜底，恒有桶才出片段。
    const ex = plan.excluded;
    const ct = (template: string, c: { count: number; tokens: number }): string =>
      template.replace('{blocks}', String(c.count)).replace('{tokens}', String(c.tokens));
    const parts: string[] = [];
    if (ex.hard.count > 0) parts.push(ct(n.excludedHard, ex.hard));
    if (ex.soft.count > 0) {
      const wait = ex.softWait === undefined
        ? UNKNOWN_TEXT
        : ex.softWait.min === ex.softWait.max
          ? String(ex.softWait.min)
          : `${ex.softWait.min}..${ex.softWait.max}`;
      parts.push(ct(n.excludedSoft, ex.soft).replace('{wait}', wait));
    }
    if (ex.unknown.count > 0) parts.push(n.excludedUnknown.replace('{blocks}', String(ex.unknown.count)));
    if (ex.retired.count > 0) parts.push(ct(n.excludedRetired, ex.retired));
    if (ex.small.count > 0) {
      parts.push(ct(n.excludedSmall, ex.small).replace('{min}', String(resolveTokenFloor(config, 'minCandidateTokens'))));
    }
    if (ex.terminal.count > 0) parts.push(n.excludedTerminal.replace('{blocks}', String(ex.terminal.count)));
    if (ex.ambiguous.count > 0) parts.push(ct(n.excludedAmbiguous, ex.ambiguous));
    if (ex.other.count > 0) parts.push(ct(n.excludedOther, ex.other));
    if (parts.length > 0) {
      lines.push(` ${n.excludedHeader}${parts.join(zh ? '；' : '; ')}`);
    }
    if (plan.overflowCount > 0) {
      lines.push(' ' + n.candidateCapNote
        .replace('{n}', String(plan.overflowCount))
        .replace('{cap}', String(MAX_LISTED_CANDIDATES)));
    }
    // 摘要下限逐候选合计（§6.3）：G6 逐区间判，整批总量会低估多头小候选。
    const items = plan.listed
      .map((r, i) => n.summaryFloorItem.replace('{i}', String(i + 1)).replace('{chars}', String(r.summaryFloorChars)))
      .join(zh ? '、' : ', ');
    const totalFloor = plan.listed.reduce((sum, r) => sum + r.summaryFloorChars, 0);
    lines.push(' ' + n.summaryFloorHint
      .replace('{items}', items)
      .replace('{total}', String(totalFloor)));
  } else if (planStatus === 'failed') {
    lines.push(n.noCandidatesPlanFailed);
  } else if (plan !== undefined && plan.excluded.small.tokens > 0) {
    lines.push(n.noCandidatesBelowFloor.replace('{tokens}', String(plan.compressibleTokens)));
  } else {
    lines.push(n.noCandidatesNone);
  }
  // 检查点处置建议行（P2 §5 L2）：三源分支之后、effectiveHint 之前；
  // ok/empty/emergency 均可出，failed（plan 缺失）结构上不出。
  if (plan !== undefined) lines.push(...suggestionLines(plan.lifecycleSuggestions, n, zh));
  lines.push(n.effectiveHint);
  if (intent === 'advisory') lines.push(n.adviceLine);
  return lines.join('\n');
}

/**
 * context_status 全字段渲染（§8.2）：压力/窗口、距下次 nudge 增长量（阈值恒为基数）、
 * defer 计数、块表概要（总数/可压总量/保护尾区大小）、最近压缩事务、锁状态。
 * 缺失字段标 `unknown`，不编造数值（基线未校准、计量无效、窗口缺失等）。
 */
export function renderStatus(
  snapshot: Snapshot,
  runtime: SessionRuntime,
  config: PluginConfig,
  opts: RenderOptions = {},
): string {
  const texts = getPromptTexts(opts.locale ?? 'en');
  const s = texts.status;
  const zh = (opts.locale ?? 'en') === 'zh';
  const lines: string[] = [s.title];

  const stTotal = finiteNumber(snapshot.meter.calibrateTokens);
  const stWindowRaw = finiteNumber(snapshot.meter.contextWindow);
  const stWindow = stWindowRaw !== undefined && stWindowRaw > 0 ? stWindowRaw : undefined;
  const stPct = stTotal !== undefined && stWindow !== undefined
    ? ` (${((stTotal / stWindow) * 100).toFixed(1)}%)`
    : '';
  lines.push(
    `${s.pressureLabel}: ${stTotal !== undefined ? String(stTotal) : UNKNOWN_TEXT}${stPct} `
    + `· ${s.windowLabel}: ${stWindow !== undefined ? String(stWindow) : UNKNOWN_TEXT}`,
  );

  // 增长行与判定同口径（结构修复 §3.4）：当前 stepTokens − stepBaselineTokens。
  const total = finiteNumber(snapshot.meter.stepTokens);
  const baseline = finiteNumber(runtime.stepBaselineTokens);
  const streak: number = runtime.defer.streak;
  const threshold = effectiveGrowthThreshold(config, snapshot.meter.contextWindow);
  const thresholdText = Number.isFinite(threshold) ? String(Math.round(threshold)) : UNKNOWN_TEXT;
  const anchorGrowth = finiteNumber(opts.anchorGrowthOverride);
  if (anchorGrowth !== undefined) {
    // anchor 模式只读现算（§5.6）：growth 原值代入（含负值），remaining 公式不变，
    // 行尾携带来源标识；取整纪律与现行步进差行同式。
    const remaining = Math.max(0, threshold - anchorGrowth);
    lines.push(
      `${s.growthLabel}: ${Math.round(anchorGrowth)} · ${s.thresholdLabel}: ${thresholdText} `
      + `· ${s.remainingLabel}: ${Math.round(remaining)} · ${s.anchorSourceLabel}`,
    );
  } else if (total !== undefined && baseline !== undefined) {
    const growth = total - baseline;
    const remaining = Math.max(0, threshold - growth);
    lines.push(
      `${s.growthLabel}: ${Math.round(growth)} · ${s.thresholdLabel}: ${thresholdText} `
      + `· ${s.remainingLabel}: ${Math.round(remaining)}`,
    );
  } else {
    lines.push(
      `${s.growthLabel}: ${UNKNOWN_TEXT} · ${s.thresholdLabel}: ${thresholdText} `
      + `· ${s.remainingLabel}: ${UNKNOWN_TEXT}`,
    );
  }

  const defer: DeferState = runtime.defer;
  // pending.step 为投影累计模型步（写入点 src/core/scheduler.ts:499）。
  const pending = defer.pending !== undefined
    ? `${s.pendingLabel}: step ${defer.pending.step}, turn ${defer.pending.turn === null ? 'null' : String(defer.pending.turn)}`
    : `${s.pendingLabel}: ${s.noPending}`;
  lines.push(`${s.deferLabel}: ${streak} · ${pending}`);

  const protectedIds = computeProtectedBlocks(snapshot, config);
  // 概要行可压总量与 assessment 同式收口（P2 §7.2 双轨决定：自算式补同一排除，
  // 不改走 assessment 以免动 renderStatus 入参面；两式相等由用例锁定）。
  const compressibleTokens = snapshot.surfaceBlocks
    .filter((b) => !protectedIds.has(b.id) && b.kind !== 'unknown' && b.retired !== true)
    .reduce((sum, b) => sum + b.tokens, 0);
  const protectedBlocks = snapshot.surfaceBlocks.filter((b) => protectedIds.has(b.id));
  const protectedTokens = protectedBlocks.reduce((sum, b) => sum + b.tokens, 0);
  lines.push(
    `${s.blocksLabel}: ${snapshot.surfaceBlocks.length} · ${s.compressibleLabel}: ${compressibleTokens} `
    + `${texts.nudge.tokensUnit} · ${s.protectedTailLabel}: ${protectedBlocks.length} (${protectedTokens} ${texts.nudge.tokensUnit})`,
  );
  // 状态摘要区退休行（P2 §7.2）：退休指针 >0 时出现（块数/指针 tokens/取回说明）。
  const retiredBlocks = snapshot.surfaceBlocks.filter((b) => b.retired === true);
  if (retiredBlocks.length > 0) {
    const retiredTokens = retiredBlocks.reduce((sum, b) => sum + b.tokens, 0);
    lines.push(` ${s.retiredSummary
      .replace('{blocks}', String(retiredBlocks.length))
      .replace('{tokens}', String(retiredTokens))}`);
  }

  // 块表（B1）：模型引用的 bN 是位置坐标、会随表增删漂移，故 status 直接把表
  // 打出来并逐块标注保护级别——「我还得自己去核对 b22 是什么块」的往返因此消失。
  const blockMode = opts.blocks ?? 'relevant';
  if (blockMode !== 'none') {
    const tiers = classifyProtection(snapshot, config);
    const blockTexts = {
      retiredMark: s.retiredMark,
      hardProtectedMark: s.hardProtectedMark,
      supersededMark: s.supersededMark,
      softProtectedMark: s.softProtectedMark,
      uncompressibleMark: s.uncompressibleMark,
      tierLabel: s.tierLabel,
      tokensUnit: texts.nudge.tokensUnit,
    };
    lines.push(`${s.blockTableLabel}:`);
    const nonCheckpoints = snapshot.surfaceBlocks.filter((b) => b.kind !== 'checkpoint');
    const checkpoints = snapshot.surfaceBlocks.filter((b) => b.kind === 'checkpoint');
    if (blockMode === 'all') {
      for (const block of snapshot.surfaceBlocks) {
        lines.push(` ${statusBlockLine(block, tiers, blockTexts)}`);
      }
    } else {
      // relevant 行序（P2 §7.2 写死）：非检查点（surface 序）→ 最新检查点
      // （未退休时单独一行；最新本身为退休指针时它只在退休行出现一次）→
      // 退休指针殿后（surface 序）。折叠计数只数非退休的更早检查点，
      // 退休指针数由 collapsedRetired 分句另行报告（>0 时）。
      for (const block of nonCheckpoints) {
        lines.push(` ${statusBlockLine(block, tiers, blockTexts)}`);
      }
      const latest = checkpoints[checkpoints.length - 1];
      const retiredCheckpoints = checkpoints.filter((b) => b.retired === true);
      if (latest !== undefined && latest.retired !== true) {
        lines.push(` ${statusBlockLine(latest, tiers, blockTexts)}`);
      }
      for (const block of retiredCheckpoints) {
        lines.push(` ${statusBlockLine(block, tiers, blockTexts)}`);
      }
      const activeCount = checkpoints.length - retiredCheckpoints.length;
      const collapsed = latest !== undefined && latest.retired !== true
        ? Math.max(0, activeCount - 1)
        : activeCount;
      if (collapsed > 0) lines.push(` ${s.collapsedCheckpoints.replace('{n}', String(collapsed))}`);
      if (retiredCheckpoints.length > 0) {
        lines.push(` ${s.collapsedRetired.replace('{n}', String(retiredCheckpoints.length))}`);
      }
    }
    // 检查点处置建议回显（P2 §5 L4）：紧随块表/折叠行之后；none 模式整段不出（本块内）。
    lines.push(...suggestionLines(opts.lifecycleSuggestions, texts.nudge, zh));
  }

  // 工具调用计数（2026-12-12 可观测性改进）：恢复面三件恒在场——`context_retrieve 0`
  // 与 `context_compress N` 并排显示，「取回从未行使」不再只能翻日志才发现。
  // 其余实际用过的工具名按字典序追加在后（只列出现过的，不铺满工具表）。
  const calls = snapshot.counts.toolCalls;
  const callParts: string[] = OBSERVED_TOOLS.map((name) => `${name} ${calls[name] ?? 0}`);
  for (const name of Object.keys(calls).sort()) {
    if (!OBSERVED_TOOLS.includes(name)) callParts.push(`${name} ${calls[name]}`);
  }
  lines.push(`${s.callsLabel}: ${callParts.join(' · ')}`);
  lines.push(
    `${s.landedLabel}: plugin ${snapshot.counts.compressCompleted} · native ${snapshot.counts.nativeCompressCompleted}`,
  );

  const recent = snapshot.compressTransactions.slice(-5);
  if (recent.length === 0) {
    lines.push(`${s.transactionsLabel}: ${s.noTransactions}`);
  } else {
    lines.push(`${s.transactionsLabel}:`);
    for (const tx of recent) {
      // 数的是影子集合元素个数（可能含非节点 seq），故单位用 `seqs` 而非 `nodes`。
      const range = tx.shadowedSeqs.length > 0 ? spanLabel(tx.shadowedSeqs, 'seqs') : UNKNOWN_TEXT;
      const released = tx.shadowedTokenCount !== undefined ? String(tx.shadowedTokenCount) : UNKNOWN_TEXT;
      // kind 标签（P2 §9.2）：retire/rewrite/restore 出标，compress 与无 kind 老行无标。
      const kindTag = tx.kind !== undefined && tx.kind !== 'compress' ? ` [${tx.kind}]` : '';
      lines.push(` ${tx.compactionId} ${range} · ${s.releasedLabel} ${released} [${tx.origin}]${kindTag}`);
    }
  }

  const lockParts: string[] = [`${s.lockLabel}:`];
  if (snapshot.lock.active !== undefined) {
    lockParts.push(`${s.lockActive} ${snapshot.lock.active.compactionId} (seq ${snapshot.lock.active.seq})`);
  }
  if (snapshot.lock.orphanStart !== undefined) {
    lockParts.push(`${s.lockOrphan} ${snapshot.lock.orphanStart.compactionId} (seq ${snapshot.lock.orphanStart.seq})`);
  }
  if (snapshot.lock.active === undefined && snapshot.lock.orphanStart === undefined) {
    lockParts.push(s.lockFree);
  }
  lines.push(lockParts.join(' '));

  // nudge 判定日志（P1 §6.5）：只在工具传参时出现，置于状态尾部。
  const logEntries = opts.nudgeLogEntries;
  if (logEntries !== undefined && logEntries.length > 0) {
    lines.push(`${s.nudgeLogLabel}:`);
    for (const entry of logEntries.slice(-NUDGE_LOG_SHOWN)) {
      lines.push(` ${nudgeLogLine(entry)}`);
    }
  }

  return lines.join('\n');
}
