/**
 * 纯渲染（设计 §6.2 nudge 两档文案、§8.2 context_status 全字段；Task 6）。
 *
 * 入口：`renderNudgeList(snapshot, config, opts)` / `renderStatus(snapshot,
 * runtime, config, opts)`。消费既有不可变快照，只拼字符串——不读 log、
 * 不调宿主计量（块 tokens 由快照给出，§5.3/calibrate 在适配层完成）。
 * 文案资源来自 `../prompt/text.ts`（纯数据），locale 由调用方解析后传入。
 *
 * 保护尾区派生（G5，两处共用 `computeProtectedBlocks`）：
 * 最近 `preserveRecentBlocks` 个**非检查点、非 standing** surface 块 + 最新一个
 * 检查点块 + standing 块（按 key 分级：`latest-only` 键只保表面最新一块，
 * 表外键与 `protect-all` 键全部恒保）。检查点块与 standing 块均不计入 K
 * （§8.5 G5）；被取代的 standing 旧块按无保护处理，观测面单列「已取代·可压」。
 */
import type { PluginConfig } from '../config.js';
import {
  UNKNOWN_TEXT,
  getPromptTexts,
  type PromptLocale,
} from '../prompt/text.js';
import { effectiveGrowthThreshold, type DeferState, type SessionRuntime } from './scheduler.js';
import { policyFor } from './standing-policy.js';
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
   * 首提醒变体选择：true 时常规带数值标题用 firstTitle（「自会话开始以来…」）；
   * 由 index 按 newRuntime.nudgeCount===1 传入。缺省/false 走 regularTitle
   * （「自上次提醒以来…」）。无数值时两路同落 plain（plain 版不含相对表述，
   * 无须首/后续区分）；紧急档不受影响。次数值本身永不入文案。
   */
  firstReminder?: boolean;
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
}

/**
 * G5 保护分级（2026-12-12 块引用身份化设计 B3 + standing 分级设计 §4.4）：把尾区
 * 保护拆成两级——硬（`protect-all` standing / `latest-only` 键的最新块 / 最新检查点，
 * `force` 不可越）与软（最近 K 个非检查点非 standing 块，`force` 可越）。
 * `computeProtectedBlocks` 保留为两者并集：render、nudge、`maxBenefitInterval`
 * 与既有门判定的调用面因此零改动，派生源仍只有一份。
 */
export interface ProtectionTiers {
  /** 硬保护：`protect-all` 键的 standing 块 + 各 `latest-only` 键的表面最新块 + 最新检查点；`force` 无法越过。 */
  hard: ReadonlySet<SurfaceBlockId>;
  /** 软保护：最近 `preserveRecentBlocks` 个非检查点、非 standing 块。 */
  soft: ReadonlySet<SurfaceBlockId>;
  /**
   * 被取代的 standing 块（`latest-only` 键的非最新块，standing 分级设计 §4.5）：
   * 既不在 `hard` 也不占 `soft` 名额——属**无保护**可压块，观测面单列一级标记。
   * 不进 `computeProtectedBlocks`（union 面仍是 hard ∪ soft）。
   */
  superseded: ReadonlySet<SurfaceBlockId>;
  /**
   * 软保护块还需新增多少个非检查点块才能脱离尾区（拒绝消息里的可执行等待量）。
   * 块在非检查点序列中从末尾数的排名为 rank、序列长为 C、保留数为 K 时，
   * 保护条件是 rank ≤ K；新增 N 个块后 rank+N > K 才解除，故
   * `waitFor = max(0, K − rank + 1)`。硬保护块不在表内。
   */
  waitFor: ReadonlyMap<SurfaceBlockId, number>;
}

export function classifyProtection(snapshot: Snapshot, config: PluginConfig): ProtectionTiers {
  const hard = new Set<SurfaceBlockId>();
  const soft = new Set<SurfaceBlockId>();
  const waitFor = new Map<SurfaceBlockId, number>();
  const superseded = new Set<SurfaceBlockId>();
  // 硬保护之一：最新检查点（surface 序最后一个）。
  for (let i = snapshot.surfaceBlocks.length - 1; i >= 0; i--) {
    if (snapshot.surfaceBlocks[i].kind === 'checkpoint') {
      hard.add(snapshot.surfaceBlocks[i].id);
      break;
    }
  }
  // 硬保护之二：standing 块按 key 分级（standing 分级设计 §4.4）。
  // `latest-only` 键（登记表里已证实「producer 只认表面最新一份」的键）只保
  // surface 序最后一块；其余键（含表外、含 `:unknown`、含缺键）全部恒保。
  //
  // 前提与引理（同 §4.3.6，勿删）：
  // 1) `segmentNodes` 对 standing 节点一律每节点自成一块，故 standing 块恒单节点、
  //    块键良定义（`buildSnapshot` 取块内首节点键）；
  // 2) append 单调 + replace 为保序连续 span ⇒ surface 上 standing 块的相对顺序
  //    恒等于 seq 序，故「surface 序最后一块」与 producer 的「seq 最大且可见」等价。
  //    若未来允许 standing 合块，须改为「块内键全等才按 latest-only 判，否则全保」。
  // 判定不缓存：每次调用按当次快照现算（压缩后块号漂移，缓存即错）。
  const lastByKey = new Map<string, SurfaceBlockId>();
  for (const block of snapshot.surfaceBlocks) {
    if (block.kind === 'standing' && block.standingKey !== undefined) {
      lastByKey.set(block.standingKey, block.id);
    }
  }
  for (const block of snapshot.surfaceBlocks) {
    if (block.kind !== 'standing') continue;
    const key = block.standingKey;
    if (key !== undefined && policyFor(key) === 'latest-only') {
      if (lastByKey.get(key) === block.id) hard.add(block.id);
      else superseded.add(block.id); // 被取代：可压，观测面单列第四级标记（§4.5）
    } else {
      hard.add(block.id); // protect-all：表外 key、未验证 form、缺键一律恒保（fail-closed）
    }
  }
  // 软保护：非检查点、非 standing 序列的最后 K 个（检查点与 standing 不占名额，
  // 被取代的 standing 旧块亦不占——它不属该序列）。
  const k = config.preserveRecentBlocks;
  if (k > 0) {
    const sequence = snapshot.surfaceBlocks.filter((b) => b.kind !== 'checkpoint' && b.kind !== 'standing');
    const total = sequence.length;
    sequence.forEach((block, index) => {
      const rank = total - index; // 从末尾数、1-based
      if (rank <= k) {
        soft.add(block.id);
        waitFor.set(block.id, Math.max(0, k - rank + 1));
      }
    });
  }
  return { hard, soft, waitFor, superseded };
}

/** G5 保护集（调用面兼容）：`classifyProtection` 的 hard ∪ soft。 */
export function computeProtectedBlocks(
  snapshot: Snapshot,
  config: PluginConfig,
): Set<SurfaceBlockId> {
  const { hard, soft } = classifyProtection(snapshot, config);
  const protectedIds = new Set<SurfaceBlockId>(hard);
  for (const id of soft) protectedIds.add(id);
  return protectedIds;
}

export interface BenefitInterval {
  fromId: SurfaceBlockId;
  toId: SurfaceBlockId;
  blockIds: SurfaceBlockId[];
  totalTokens: number;
}

/**
 * 收益最大可压区间：非保护、非 unknown 块的最长连续段中 tokens 总和最大者（紧急档前置用）。
 * unknown 块与保护块同界处理（§5.5）：任何返回区间永不含 unknown 块。
 * 无符合条件块时返回 undefined。
 */
export function maxBenefitInterval(
  snapshot: Snapshot,
  protectedIds: ReadonlySet<SurfaceBlockId>,
): BenefitInterval | undefined {
  let best: BenefitInterval | undefined;
  let run: SurfaceBlock[] = [];
  const flush = (): void => {
    if (run.length === 0) return;
    const totalTokens = run.reduce((sum, b) => sum + b.tokens, 0);
    if (best === undefined || totalTokens > best.totalTokens) {
      best = {
        fromId: run[0].id,
        toId: run[run.length - 1].id,
        blockIds: run.map((b) => b.id),
        totalTokens,
      };
    }
    run = [];
  };
  for (const block of snapshot.surfaceBlocks) {
    if (protectedIds.has(block.id) || block.kind === 'unknown') flush();
    else run.push(block);
  }
  flush();
  return best;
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
  const seqs = block.seqs;
  const seqRange = seqs.length > 0 ? `seq ${seqs[0]}..${seqs[seqs.length - 1]}` : '';
  const tier = block.kind === 'checkpoint' && block.tier > 0 ? ` ${texts.tierLabel}=${block.tier}` : '';
  return `${block.id} [${block.kind}] ${block.tokens} ${texts.tokensUnit}${tier} (${seqRange})`;
}

function blockLine(
  block: SurfaceBlock,
  protectedIds: ReadonlySet<SurfaceBlockId>,
  texts: { protectedMark: string; uncompressibleMark: string; tierLabel: string; tokensUnit: string },
): string {
  const mark = protectedIds.has(block.id) ? ` · ${texts.protectedMark}` : '';
  const uncompressibleMark = block.kind === 'unknown' ? ` · ${texts.uncompressibleMark}` : '';
  return `${blockBase(block, texts)}${mark}${uncompressibleMark}`;
}

/**
 * status 块表行（B1）：与 nudge 同源块格式，四级标记——硬保护（`protect-all`
 * standing / latest-only 最新块 / 最新检查点，不可 force）、被取代（同组旧
 * standing 块，可压）、软保护（尾区，可 force）、其余无标记。
 */
function statusBlockLine(
  block: SurfaceBlock,
  tiers: ProtectionTiers,
  texts: { hardProtectedMark: string; supersededMark: string; softProtectedMark: string; uncompressibleMark: string; tierLabel: string; tokensUnit: string },
): string {
  const mark = tiers.hard.has(block.id)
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
 * nudge 文案（§6.2）：常规档 = 增长触发依据标题 + 压力行（不带窗口占比）+ 块清单
 *（块号 + 每块 tokens + 保护标记）+ 子集提交要点；清单只是候选，模型只提交
 * 已消费完的子集。紧急档在清单之前前置收益最大区间，首行触顶语，压力行保留占比。
 * 文案只用快照块 tokens，不二次计量（§5.3）。
 */
export function renderNudgeList(
  snapshot: Snapshot,
  config: PluginConfig,
  opts: RenderOptions = {},
): string {
  const texts = getPromptTexts(opts.locale ?? 'en');
  const n = texts.nudge;
  const protectedIds = computeProtectedBlocks(snapshot, config);
  const lines: string[] = [];

  if (opts.decision === 'emergency') {
    lines.push(n.emergencyTitle);
    const best = maxBenefitInterval(snapshot, protectedIds);
    if (best !== undefined) {
      const range = best.fromId === best.toId ? best.fromId : `${best.fromId}..${best.toId}`;
      let largest = '';
      if (best.blockIds.length > 1) {
        let top: SurfaceBlock | undefined;
        for (const id of best.blockIds) {
          const b = snapshot.surfaceBlocks.find((x) => x.id === id);
          if (b !== undefined && (top === undefined || b.tokens > top.tokens)) top = b;
        }
        if (top !== undefined) largest = ` (${top.id} · ${top.tokens} ${n.tokensUnit})`;
      }
      lines.push(` ${n.maxBenefitLabel} ${range} · ${best.totalTokens} ${n.tokensUnit}${largest}`);
    }
  } else {
    const growth = finiteNumber(opts.growthTokens);
    const threshold = effectiveGrowthThreshold(config, snapshot.meter.contextWindow);
    if (growth !== undefined && Number.isFinite(threshold)) {
      const title = opts.firstReminder === true ? n.firstTitle : n.regularTitle;
      lines.push(
        title
          .replace('{growth}', String(Math.round(growth)))
          .replace('{threshold}', String(Math.round(threshold))),
      );
    } else {
      lines.push(n.regularTitlePlain);
    }
  }

  if (opts.decision === 'regular' && (opts.streak ?? 0) >= config.deferThreshold) {
    lines.push(' ' + n.escalatedLine.replace('{streak}', String(opts.streak ?? 0)));
  }

  lines.push(pressureText(snapshot, {
    label: n.pressureLabel,
    windowLabel: n.windowLabel,
    percentLabel: n.percentLabel,
    includeWindow: opts.decision === 'emergency',
  }));
  lines.push(n.blocksHeader);
  for (const block of snapshot.surfaceBlocks) {
    lines.push(` ${blockLine(block, protectedIds, n)}`);
  }
  // G6 契约前移：可压总量口径与 status 行同式（非受保护且非 unknown 块 tokens 和）；
  // 总量 >0 时在 submitHint 前加 footer 行，{chars} 与门判定同源 summaryFloorChars。
  const compressibleTokens = snapshot.surfaceBlocks
    .filter((b) => !protectedIds.has(b.id) && b.kind !== 'unknown')
    .reduce((sum, b) => sum + b.tokens, 0);
  if (compressibleTokens > 0) {
    lines.push(n.summaryFloorHint.replace('{chars}', String(summaryFloorChars(compressibleTokens))));
  }
  lines.push(n.submitHint);
  lines.push(n.effectiveHint);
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
  const compressibleTokens = snapshot.surfaceBlocks
    .filter((b) => !protectedIds.has(b.id) && b.kind !== 'unknown')
    .reduce((sum, b) => sum + b.tokens, 0);
  const protectedBlocks = snapshot.surfaceBlocks.filter((b) => protectedIds.has(b.id));
  const protectedTokens = protectedBlocks.reduce((sum, b) => sum + b.tokens, 0);
  lines.push(
    `${s.blocksLabel}: ${snapshot.surfaceBlocks.length} · ${s.compressibleLabel}: ${compressibleTokens} `
    + `${texts.nudge.tokensUnit} · ${s.protectedTailLabel}: ${protectedBlocks.length} (${protectedTokens} ${texts.nudge.tokensUnit})`,
  );

  // 块表（B1）：模型引用的 bN 是位置坐标、会随表增删漂移，故 status 直接把表
  // 打出来并逐块标注保护级别——「我还得自己去核对 b22 是什么块」的往返因此消失。
  const blockMode = opts.blocks ?? 'relevant';
  if (blockMode !== 'none') {
    const tiers = classifyProtection(snapshot, config);
    const blockTexts = {
      hardProtectedMark: s.hardProtectedMark,
      supersededMark: s.supersededMark,
      softProtectedMark: s.softProtectedMark,
      uncompressibleMark: texts.nudge.uncompressibleMark,
      tierLabel: texts.nudge.tierLabel,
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
      for (const block of nonCheckpoints) {
        lines.push(` ${statusBlockLine(block, tiers, blockTexts)}`);
      }
      const latest = checkpoints[checkpoints.length - 1];
      if (latest !== undefined) lines.push(` ${statusBlockLine(latest, tiers, blockTexts)}`);
      const collapsed = Math.max(0, checkpoints.length - 1);
      if (collapsed > 0) lines.push(` ${s.collapsedCheckpoints.replace('{n}', String(collapsed))}`);
    }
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
      const seqs = tx.shadowedSeqs;
      const range = seqs.length > 0 ? `seq ${Math.min(...seqs)}..${Math.max(...seqs)}` : UNKNOWN_TEXT;
      const released = tx.shadowedTokenCount !== undefined ? String(tx.shadowedTokenCount) : UNKNOWN_TEXT;
      lines.push(` ${tx.compactionId} ${range} · ${s.releasedLabel} ${released} [${tx.origin}]`);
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

  return lines.join('\n');
}

