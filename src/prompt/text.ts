/**
 * 文案资源（设计 §7）：宿主无 i18n 通道面，静态 section 与 nudge/status
 * 两版文案（zh/en）由本文件提供，`promptLocale` 配置选择
 * （`auto` 读进程 locale，读不到回退 en）。
 *
 * 本文件只放纯字符串资源（无宿主 import），渲染拼装在 core/render.ts。
 * §7 纪律：常驻 section 只放四类不变文本（哲学/工具用法/摘要规范/恢复面），
 * 动态数字一律不进 system prompt。
 */
import type { PluginConfig } from '../config.js';

export type PromptLocale = 'zh' | 'en';
export type PromptLocaleSetting = PluginConfig['promptLocale'];

export interface NudgeTexts {
  regularTitle: string;
  regularTitlePlain: string;
  emergencyTitle: string;
  escalatedLine: string;
  pressureLabel: string;
  windowLabel: string;
  percentLabel: string;
  blocksHeader: string;
  uncompressibleMark: string;
  tierLabel: string;
  maxBenefitLabel: string;
  summaryFloorHint: string;
  /** 清单汇总行（{tokens} = 可压总量、{blocks} = 可压块数），与 footer 同口径。 */
  compressibleTotalLabel: string;
  effectiveHint: string;
  tokensUnit: string;
}

export interface StatusTexts {
  title: string;
  pressureLabel: string;
  windowLabel: string;
  growthLabel: string;
  thresholdLabel: string;
  remainingLabel: string;
  anchorSourceLabel: string;
  deferLabel: string;
  pendingLabel: string;
  noPending: string;
  blocksLabel: string;
  compressibleLabel: string;
  protectedTailLabel: string;
  /** 块表小节标题（B1：status 直接列出块表并标注保护级别）。 */
  blockTableLabel: string;
  /** 硬保护标记（standing / 最新检查点，不可 force）。 */
  hardProtectedMark: string;
  /** 软保护标记（尾区最近 K 块，可 force）。 */
  softProtectedMark: string;
  /**
   * 被取代标记（`latest-only` 键的旧 standing 块，standing 分级设计 §4.5）：
   * 可压、无任何保护，但语义上是「已被同组新块取代」而非普通块。
   */
  supersededMark: string;
  /** 更早检查点折叠行（{n} = 折叠个数）。 */
  collapsedCheckpoints: string;
  transactionsLabel: string;
  noTransactions: string;
  /** 工具调用计数行（关键三项恒在场，0 也显示）。 */
  callsLabel: string;
  /** 已落地压缩数行（plugin / native 分列）。 */
  landedLabel: string;
  releasedLabel: string;
  lockLabel: string;
  lockFree: string;
  lockActive: string;
  lockOrphan: string;
}

/** 字段缺失标记（§8.2）：两语言同字面 `unknown`，不编造数值。 */
export const UNKNOWN_TEXT = 'unknown';

export interface PromptTexts {
  section: string;
  nudge: NudgeTexts;
  status: StatusTexts;
  unknowns: string;
}

const ZH_SECTION = [
  '## 上下文管理（strata）',
  '对话变长是常态。以下约定帮助你在不丢失关键信息的前提下管理上下文窗口。',
  '',
  '### 何时压缩',
  '内容被消费过（已汇报、已落盘、后续不再需要原文）后才压缩。压缩不丢原文：被压区间可随时用 `context_retrieve` 按 `hN` 逐字取回，摘要只是定位索引——需要原文行号或细节时压完再取回即可。提醒按增长量触发、与窗口占比无关：清单只是候选，未提交的区间会在下次提醒时再列出。压缩用工具 `context_compress`：按当前 surface 块号 `bN`（如 `b2`、`b2..b5`）给出区间并附自写摘要；多个区间在一次调用中批量提交，不要逐个区间反复调用。',
  'PTC 预设下不要直调顶层工具：经 `run_code` 以子调用形式调用同名工具（`context_compress`、`context_status` 等）。',
  '',
  '### 摘要写法',
  '摘要须自包含（禁止「见上文」式指代）：脱离原文后仍能独立读懂。逐字保留项：用户要求与纠正、确切路径/签名/标识符、报错原文、决策与理由、已完成/待办/下一步。措辞精炼但信息不丢。摘要长度下限见 context_compress 工具说明，提交前自检。',
  '',
  '### 恢复面',
  '被压原文不会消失：用 `context_retrieve` 按历史块号 `hN` 取回，也可以用 `context_search` 全局搜索定位。未知就先查，不要猜。',
  '检查点末尾的 [originals: hX..hY · context_retrieve] 行是插件附带的原文定位：hX..hY 是被该检查点压掉的原文块范围，需要细节时按 hN 取回。',
].join('\n');

const EN_SECTION = [
  '## Context management (strata)',
  'Conversations grow. The conventions below help you manage the context window without losing key information.',
  '',
  '### When to compress',
  'Compress only what has been consumed (already reported, persisted, and no longer needed verbatim). Compression never loses the original text: compressed ranges can be fetched back verbatim with `context_retrieve` by `hN`; the summary is only a locator index — retrieve after compressing when you need original line numbers or details. Nudges fire on growth, not on window occupancy; the list is only a set of candidates, and unsubmitted ranges will be listed again in a later reminder. Use `context_compress` with current surface block ids `bN` (e.g. `b2`, `b2..b5`) plus your own summary per range; submit multiple ranges in one batched call instead of repeated single-range calls.',
  'Under the PTC preset do not call top-level tools directly: invoke the same-named tools as subcalls inside `run_code` (`context_compress`, `context_status`, etc.).',
  '',
  '### Writing summaries',
  'Summaries must be self-contained (never refer to "see above"): readable on their own without the originals. Preserve verbatim: user requests and corrections, exact paths/signatures/identifiers, original error text, decisions and their rationale, done/TODO/next steps. Be concise, but drop no information. Check the summary length floor in the context_compress tool description before submitting.',
  '',
  '### Recovery surface',
  'Compressed originals are not gone: use `context_retrieve` with history block ids `hN` to fetch them back, or `context_search` to search globally. When unsure, look it up — do not guess.',
  'The [originals: hX..hY · context_retrieve] line appended to a checkpoint is a plugin locator: hX..hY is the range of original blocks that checkpoint replaced; retrieve by hN when you need the details.',
].join('\n');

const ZH: PromptTexts = {
  section: ZH_SECTION,
  unknowns: UNKNOWN_TEXT,
  nudge: {
    regularTitle: '上下文增长提醒：增长约 {growth} tokens，已达到提醒阈值 {threshold}。下列区间为压缩候选——已引用完、已汇报或已落盘的可先行提交（原文可按 hN 逐字取回，不用担心行号丢失），未提交的后续提醒会再列出。',
    regularTitlePlain: '上下文增长提醒：下列区间为压缩候选——已引用完、已汇报或已落盘的可先行提交（原文可按 hN 逐字取回，不用担心行号丢失），未提交的后续提醒会再列出。',
    emergencyTitle: '上下文即将触顶：继续工作前需要先压缩。',
    escalatedLine: '已连续忽略提醒 {streak} 次：继续忽略将由宿主原生自动压缩接管，且不经本插件的结构化摘要与取回面。',
    pressureLabel: '当前压力',
    windowLabel: '窗口',
    percentLabel: '占比',
    blocksHeader: '可压块清单：',
    uncompressibleMark: '不可压',
    tierLabel: 'tier',
    maxBenefitLabel: '收益最大区间（优先处理）：',
    summaryFloorHint: '若压整份清单，摘要参考约 {chars} 字符（下限公式见 context_compress 工具说明）；只压部分区间时按块量比例缩小。',
    compressibleTotalLabel: '可压总量 {tokens} tokens（{blocks} 块）',
    effectiveHint: '本提醒自下一步起生效。',
    tokensUnit: 'tokens',
  },
  status: {
    title: 'context_status：',
    pressureLabel: '压力',
    windowLabel: '窗口',
    growthLabel: '当前增长',
    thresholdLabel: '下次提醒阈值',
    remainingLabel: '距下次提醒还差',
    anchorSourceLabel: '锚定累计',
    deferLabel: 'defer 计数',
    pendingLabel: '待响应提醒',
    noPending: '无',
    blocksLabel: 'surface 块总数',
    compressibleLabel: '可压总量',
    protectedTailLabel: '保护尾区',
    blockTableLabel: '块表（bN 位置会漂移，压前先核对 node seqs/种类）',
    hardProtectedMark: '受保护·不可 force',
    softProtectedMark: '尾区·可 force',
  supersededMark: '已取代·可压',
    collapsedCheckpoints: '另有 {n} 个更早的检查点已折叠（blocks:all 全列）',
    transactionsLabel: '最近压缩事务',
    noTransactions: `${UNKNOWN_TEXT}（暂无最近压缩事务）`,
    callsLabel: '工具调用',
    landedLabel: '已落地压缩',
    releasedLabel: '释放',
    lockLabel: '锁状态',
    lockFree: 'free',
    lockActive: 'LOCKED',
    lockOrphan: 'ORPHAN_START',
  },
};

const EN: PromptTexts = {
  section: EN_SECTION,
  unknowns: UNKNOWN_TEXT,
  nudge: {
    regularTitle: 'Context growth reminder: growth is about {growth} tokens, reaching the reminder threshold {threshold}. The ranges below are compression candidates — the ones already cited, reported, or persisted may be submitted first (originals can be fetched back verbatim by hN, so line numbers are safe); unsubmitted ranges will be listed again in a later reminder.',
    regularTitlePlain: 'Context growth reminder: the ranges below are compression candidates — the ones already cited, reported, or persisted may be submitted first (originals can be fetched back verbatim by hN, so line numbers are safe); unsubmitted ranges will be listed again in a later reminder.',
    emergencyTitle: 'Context nearly exhausted: compression is needed before continuing.',
    escalatedLine: 'Ignored {streak} nudges in a row: further ignoring hands compaction over to host-native auto-compaction, without this plugin\'s structured summaries or retrieval surface.',
    pressureLabel: 'Current pressure',
    windowLabel: 'window',
    percentLabel: 'of window',
    blocksHeader: 'Blocks:',
    uncompressibleMark: 'uncompressible',
    tierLabel: 'tier',
    maxBenefitLabel: 'Largest-benefit range (handle first):',
    summaryFloorHint: 'Compressing the whole list at once references about {chars} characters of summary (floor formula in the context_compress tool description); scale down proportionally for partial ranges.',
    compressibleTotalLabel: 'Compressible total {tokens} tokens ({blocks} blocks)',
    effectiveHint: 'This reminder takes effect from the next step.',
    tokensUnit: 'tokens',
  },
  status: {
    title: 'context_status:',
    pressureLabel: 'pressure',
    windowLabel: 'window',
    growthLabel: 'growth',
    thresholdLabel: 'next-nudge threshold',
    remainingLabel: 'growth remaining until next nudge',
    anchorSourceLabel: 'anchor cumulative',
    deferLabel: 'defer streak',
    pendingLabel: 'pending nudge',
    noPending: 'none',
    blocksLabel: 'surface blocks',
    compressibleLabel: 'compressible tokens',
    protectedTailLabel: 'protected tail',
    blockTableLabel: 'block table (bN positions drift; check node seqs/kind before compressing)',
    hardProtectedMark: 'protected, cannot force',
    softProtectedMark: 'tail, force-able',
  supersededMark: 'superseded, compressible',
    collapsedCheckpoints: 'plus {n} earlier checkpoint(s) collapsed (blocks:all lists them)',
    transactionsLabel: 'recent compress transactions',
    noTransactions: `${UNKNOWN_TEXT} (no recent transactions)`,
    callsLabel: 'tool calls',
    landedLabel: 'compressions landed',
    releasedLabel: 'released',
    lockLabel: 'lock',
    lockFree: 'free',
    lockActive: 'LOCKED',
    lockOrphan: 'ORPHAN_START',
  },
};

export const PROMPT_TEXTS: Record<PromptLocale, PromptTexts> = { zh: ZH, en: EN };

/**
 * 解析 locale 设置（§7）：显式 zh/en 直选；`auto` 读进程 locale
 * （LANG/LC_ALL/LANGUAGE 或 Intl），zh* → zh，其余/读不到 → en。
 * 纯读全局环境，不 import 宿主；读失败 fail-safe 到 en。
 */
export function resolvePromptLocale(setting: PromptLocaleSetting): PromptLocale {
  if (setting === 'zh' || setting === 'en') return setting;
  try {
    const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
    const fromEnv = env?.LANG ?? env?.LC_ALL ?? env?.LANGUAGE;
    if (typeof fromEnv === 'string' && fromEnv.length > 0) {
      return fromEnv.toLowerCase().startsWith('zh') ? 'zh' : 'en';
    }
    const intlLocale = Intl.DateTimeFormat().resolvedOptions().locale;
    if (typeof intlLocale === 'string' && intlLocale.toLowerCase().startsWith('zh')) return 'zh';
  } catch {
    // fall through to en
  }
  return 'en';
}

export function getPromptTexts(locale: PromptLocale): PromptTexts {
  return PROMPT_TEXTS[locale];
}
