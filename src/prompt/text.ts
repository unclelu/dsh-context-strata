/**
 * 文案资源：宿主无 i18n 通道面，静态 section 与 nudge/status
 * 两版文案（zh/en）由本文件提供，`promptLocale` 配置选择
 * （`auto` 读进程 locale，读不到回退 en）。
 *
 * 本文件只放纯字符串资源（无宿主 import），渲染拼装在 core/render.ts。
 * 纪律：常驻 section 只放四类不变文本（哲学/工具用法/摘要规范/恢复面），
 * 动态数字一律不进 system prompt。
 */
import type { PluginConfig } from '../config.js';

export type PromptLocale = 'zh' | 'en';
export type PromptLocaleSetting = PluginConfig['promptLocale'];

export interface NudgeTexts {
  regularTitle: string;
  regularTitlePlain: string;
  escalatedLine: string;
  pressureLabel: string;
  /** 候选头行：整段语义与「勿与相邻候选合并」同行。 */
  candidateHeader: string;
  /** 候选行模板：{i}/{range}/{blocks}/{tokens}/{composition}/{notes}。 */
  candidateLine: string;
  /** 非主类占比收尾（{pct}）。 */
  compositionOther: string;
  containsUserWarn: string;
  /** 含旧摘要注记（{n} = 检查点块数）。 */
  containsCheckpointNote: string;
  /** 含旧提醒注记（{n} = 提醒块数，与用户消息警告分开）。 */
  containsNudgeNote: string;
  excludedHeader: string;
  excludedHard: string;
  excludedSoft: string;
  excludedUnknown: string;
  /** 退休指针排除分句（{blocks}/{tokens}）：retired 桶 >0 时出现在排除行。 */
  excludedRetired: string;
  excludedSmall: string;
  excludedTerminal: string;
  /** 歧义段（{blocks}/{tokens}）：首/末块 seq 重复的段整段丢弃。 */
  excludedAmbiguous: string;
  /** 自校验失败兜底（{blocks}/{tokens}），正常恒零。 */
  excludedOther: string;
  /** 超上限未列出注记（{n} 未列数、{cap} 上限）。 */
  candidateCapNote: string;
  /** 行动首句（advisory 强度变体）。 */
  intentAdvisory: string;
  /** 行动首句（directive 强度变体）。 */
  intentDirective: string;
  /** 收到提醒后的三步行动说明（仅在有候选时渲染）。 */
  actionSteps: string;
  /** 子会话当场压事实行：仅子会话每次提醒渲染（subagentChild），不分档。 */
  subagentResumeLine: string;
  /** 无候选三源①：真无候选。 */
  noCandidatesNone: string;
  /** 无候选三源②：全低于单区间下限（{tokens} = 可压总量真值）。 */
  noCandidatesBelowFloor: string;
  /** 无候选三源③：候选评估失败。 */
  noCandidatesPlanFailed: string;
  /** 摘要下限行（{items} 逐候选、{total} 合计），逐区间校验口径。 */
  summaryFloorHint: string;
  /** 逐候选摘要下限项（{i}/{chars}）。 */
  summaryFloorItem: string;
  /** 检查点退休建议行（{items} = 建议块列表串）。 */
  checkpointRetireHint: string;
  /** 退休建议溢出收尾（{n} = 未列出个数）。 */
  checkpointRetireOverflow: string;
  /** 最新检查点重写建议行（{block}/{tokens}）。 */
  checkpointRewriteHint: string;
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
  /** 块表小节标题（status 直接列出块表并标注保护级别）。 */
  blockTableLabel: string;
  /** 硬保护标记（standing / 最新检查点，不可 force）。 */
  hardProtectedMark: string;
  /** 软保护标记（尾区最近 K 块，可 force）。 */
  softProtectedMark: string;
  /**
   * 被取代标记（`latest-only` 键的旧 standing 块，standing 分级）：
   * 可压、无任何保护，但语义上是「已被同组新块取代」而非普通块。
   */
  supersededMark: string;
  /** 退休检查点标记（块表行优先序最高，高于 tier 标记）。 */
  retiredMark: string;
  /** 不可压标记（unknown 块行尾；归 status 块表单源）。 */
  uncompressibleMark: string;
  /** 检查点 tier 标签（`tier=N`；归 status 块表单源）。 */
  tierLabel: string;
  /** 更早检查点折叠行（{n} = 折叠个数）。 */
  collapsedCheckpoints: string;
  /** 退休指针单列分句（{n} = 退休指针数；relevant 档表尾单列时出现）。 */
  collapsedRetired: string;
  /** 状态摘要区退休行（{blocks}/{tokens}：块数与指针 tokens 合计，>0 时出现）。 */
  retiredSummary: string;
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
  /** nudge 判定日志段标题（`nudgeLog:true` 时渲染最近数条）。 */
  nudgeLogLabel: string;
}

/** 字段缺失标记：两语言同字面 `unknown`，不编造数值。 */
export const UNKNOWN_TEXT = 'unknown';

export interface PromptTexts {
  section: string;
  nudge: NudgeTexts;
  status: StatusTexts;
  unknowns: string;
  /** 压缩总开关关态时 status 的停用说明行（替代增长行整段）。 */
  compressionDisabled: string;
}

const ZH_SECTION = [
  '## 上下文管理（strata）',
  '对话变长是常态。以下约定帮助你在不丢失关键信息的前提下管理上下文窗口。',
  '',
  '### 现在能压就当场压',
  '内容被消费后（已引用完、已汇报或已落盘、后续不再需要原文）就立刻压：不要等任务做完，不要往后拖。未提交的区间会由后续提醒再次列出，并和新累积的内容合成更大的区间，摘要下限也会再抬高。压缩不丢原文：被压区间可随时用 `context_retrieve` 按 `hN` 逐字取回，摘要只是定位索引——需要原文行号或细节时压完再取回即可。',
  '只压已消费的旧块：提醒已排除尾区与受保护块，不要为了「完成压缩」去压仍在用的内容。会话跨轮保留：当前任务结束不代表会话结束，父级或用户可能续派任务；未压缩内容会在续接后的第一次请求中再次计费，不要以「当前任务快结束了」为由推迟。',
  '',
  '### 收到提醒：三步提交',
  '收到提醒后只做三步：① 读提醒列出的候选区间；② 判断哪些已消费并写摘要；③ 直接调用 `context_compress`，把已消费的候选区间一次批量提交。同一条提醒只做这一次批量提交（一次调用可包含多个区间）；成功后就继续当前任务，不要为它再补第二批，被拒绝时按回执修正后重试。不必一次清空清单，但已消费的候选当场提交，不要往后拖；优先覆盖整段讨论。',
  '不要先查状态，也不要先回查原文。提醒给出的 `bN` 当前可用；块号过期时 `context_compress` 的拒绝回执会给出最新块表。摘要只基于当前上下文中已经可见的内容来写；当前看不到、写不出摘要的候选跳过该区间，不要为它先调用 `context_retrieve`。不要把互不相干的块硬拼成一个区间，也不要为凑数拆小片。',
  '压完直接继续当前任务：不要宣告压缩动作，也不要主动汇报节省了多少 tokens；用户明确问起压缩情况时再简短说明。',
  '',
  '### 摘要写法',
  '摘要须自包含（禁止「见上文」式指代）：脱离原文后仍能独立读懂。逐字保留项：用户要求与纠正、确切路径/签名/标识符、报错原文、决策与理由、已完成/待办/下一步。措辞精炼但信息不丢。长度下限见 `context_compress` 工具说明。',
  '',
  '### 恢复面',
  '被压原文不会消失：知道 `hN` 直接用 `context_retrieve` 窄窗取回；不知道 `hN` 时先用 `context_search` 按片段全局定位，再按命中的 `hN` 取回；大块原文不要整块塞回上下文，可用 `toFile` 落盘后按文件读。',
  '检查点末尾的 [originals: hX..hY · context_retrieve] 行是插件附带的原文定位：hX..hY 是被该检查点压掉的原文块范围，需要细节时按 `hN` 取回。',
  '',
  '### 辅助工具（按需，不在提醒主流程里）',
  '- `context_status`：诊断用，查看压力、defer、块表、调用统计、压缩事务或 nudgeLog。',
  '- `context_retire`：清理旧检查点；退休后摘要变指针，原文仍按 `hN` 取回。',
  '- `context_rewrite`：缩短已有检查点摘要（须严格更短且不低于下限），不重新压缩原文。',
].join('\n');

const EN_SECTION = [
  '## Context management (strata)',
  'Conversations grow. The conventions below help you manage the context window without losing key information.',
  '',
  '### Compress on the spot',
  'Once content is consumed (already cited, reported, or persisted, and no longer needed verbatim), compress it immediately: do not wait until the task is done, and do not put it off. Unsubmitted ranges will be listed again by later reminders, merged with newly accumulated content into larger ranges, and the summary floor will rise again. Compression loses nothing: compressed ranges can be fetched back verbatim with `context_retrieve` by `hN`; the summary is only a locator index — retrieve after compressing when you need original line numbers or details.',
  'Compress only consumed old blocks: reminders already exclude the tail and protected blocks; do not compress content still in use just to "get compression done". Sessions persist across turns: finishing the current task does not end the session, and a parent or the user may assign follow-up work; uncompressed content will be billed again on the first request after resumption. Do not put off consumed content because "the current task is almost over."',
  '',
  '### When a reminder arrives: three steps',
  'When a reminder arrives, do only three things: ① read the candidate ranges it lists; ② decide which ranges are consumed and write their summaries; ③ call `context_compress` directly and submit the consumed candidate ranges in one batch. One batch per reminder (one call may carry multiple ranges); after it succeeds, continue the current task and do not send a second batch for the same reminder. If the call is rejected, correct it from the receipt and retry. You do not have to clear the whole list, but submit consumed candidates on the spot and do not put them off; prefer whole discussion stretches.',
  'Do not call context_status first, and do not fetch originals back first. The `bN` values in the reminder are current; if a block reference is stale, the rejection receipt from `context_compress` includes a fresh block table. Write summaries only from content already visible in the current context; skip candidates you cannot summarize from what is visible, and do not call `context_retrieve` for them first. Do not force unrelated blocks into one range, and do not split ranges into fragments to hit a number.',
  'After compressing, continue the current task directly: do not announce the compression action, and do not proactively report how many tokens were saved; when the user explicitly asks about compression, answer briefly.',
  '',
  '### Writing summaries',
  'Summaries must be self-contained (never refer to "see above"): readable on their own without the originals. Preserve verbatim: user requests and corrections, exact paths/signatures/identifiers, original error text, decisions and their rationale, done/TODO/next steps. Be concise, but drop no information. Check the length floor in the `context_compress` tool description.',
  '',
  '### Recovery surface',
  'Compressed originals are not gone: when you know the `hN`, fetch it with `context_retrieve` in a narrow window; when you do not, locate it with `context_search` by fragment first, then retrieve by the `hN` it reports; do not paste a large block back into context — write it out with `toFile` and read the file instead.',
  'The [originals: hX..hY · context_retrieve] line appended to a checkpoint is a plugin locator: hX..hY is the range of original blocks that checkpoint replaced; retrieve by hN when you need the details.',
  '',
  "### Auxiliary tools (on demand, not in the reminder's main flow)",
  '- `context_status`: diagnostics — pressure, defer, block table, tool-call counts, compress transactions, or nudgeLog.',
  '- `context_retire`: clean up old checkpoints; retiring turns the summary into a pointer and originals remain retrievable by `hN`.',
  '- `context_rewrite`: shorten an existing checkpoint summary (must be strictly shorter and at least the floor) without re-compressing the originals.',
].join('\n');

const ZH: PromptTexts = {
  section: ZH_SECTION,
  unknowns: UNKNOWN_TEXT,
  compressionDisabled: '上下文压缩已关闭：不再计算增长与提醒，增长由 DSH 原生压缩兜底（在 GUI 页签重新开启）',
  nudge: {
    regularTitle: '上下文增长提醒：增长约 {growth} tokens，已达到提醒阈值 {threshold}。',
    regularTitlePlain: '上下文增长提醒。',
    escalatedLine: '已连续忽略提醒 {streak} 次：每次推迟都让候选多积一段、摘要下限跟着涨。现在立即提交已消费的候选。',
    pressureLabel: '当前压力',
    candidateHeader: '候选区间（旧→新，均已过门形状校验；整段＝本行范围，勿与相邻候选合并）：',
    candidateLine: '{i}. {range} · {blocks} 块 · {tokens} tokens · {composition}{notes}',
    compositionOther: '其余 {pct}%',
    containsUserWarn: '含用户消息 ⚠️',
    containsCheckpointNote: '含旧摘要 {n} 块',
    containsNudgeNote: '含旧提醒 {n} 块',
    excludedHeader: '未列入：',
    excludedHard: '硬保护 {blocks} 块 {tokens} tokens',
    excludedSoft: '尾区 {blocks} 块 {tokens} tokens（再等 {wait} 个块）',
    excludedUnknown: '不可压 {blocks} 块',
    excludedRetired: '已退休指针 {blocks} 块 {tokens} tokens',
    excludedSmall: '碎块 {blocks} 块 {tokens} tokens（低于 {min}/区间）',
    excludedTerminal: '终点保守 {blocks} 块',
    excludedAmbiguous: '歧义段 {blocks} 块 {tokens} tokens',
    excludedOther: '校验未过 {blocks} 块 {tokens} tokens',
    candidateCapNote: '另有 {n} 个候选未列出（按 surface 序取前 {cap} 个）',
    intentAdvisory: '现在就压：已引用完、已汇报或已落盘的候选当场提交，不要继续拖延（原文不会丢，细节压后按 hN 取回）；未提交的区间会由后续提醒再次列出。',
    intentDirective: '立即提交，不再拖延：已引用完、已汇报或已落盘的候选现在就压（原文不会丢，细节压后按 hN 取回）；未提交的区间会由后续提醒再次列出。',
    actionSteps: '收到提醒只做三步：读候选 → 判断哪些已消费并写摘要 → 直接调用 context_compress，把已消费的候选区间一次批量提交。同一条提醒只做这一次批量提交（一次调用可包含多个区间）；成功后就继续当前任务，不要为它再补第二批。被拒绝时按回执修正后重试，不算拆批。优先覆盖整段讨论。不要先查状态，也不要先回查原文；摘要只基于当前可见内容来写，当前看不到、写不出摘要的候选跳过。块号过期时 compress 会拒绝并附最新块表。压缩后静默继续当前任务：不要向用户汇报「已压缩」之类信息（包括节省的 tokens 数）；用户明确问起压缩情况时再简短说明。',
    subagentResumeLine: '子会话同样当场压：收到提醒、确认已消费就立刻提交，与是否即将发出最终报告无关。最终报告不会终止会话；现在跳过的压缩会在父级续接后的第一次请求中再次计费。',
    noCandidatesNone: '当前无可压候选，出现新的已消费内容时再提醒。',
    noCandidatesBelowFloor: '候选均低于单区间下限（可压总量约 {tokens} tokens），当前无可压候选，出现新的已消费内容时再提醒。',
    noCandidatesPlanFailed: '候选评估失败，当前无可压候选，出现新的已消费内容时再提醒。',
    summaryFloorHint: '摘要下限：{items}，合计 ≥ {total} 字符（工具逐区间校验）',
    summaryFloorItem: '候选 {i} ≥ {chars} 字符',
    checkpointRetireHint: '另有旧检查点可退休：{items}——context_retire 退休后摘要变指针、原文仍按 hN 取回；若建议块落在某候选区间内并选择退休，请把该区间拆成建议块两侧的子区间分别提交，不要把建议块夹在区间里。',
    checkpointRetireOverflow: '等 {n} 个',
    checkpointRewriteHint: '最新检查点 {block} ({tokens} tokens) 摘要偏长——可用 context_rewrite 缩短（更长文本会被拒）。',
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
    blockTableLabel: '块表（bN 位置会漂移；node seqs/种类见本表）',
    hardProtectedMark: '受保护·不可 force',
    softProtectedMark: '尾区·可 force',
  supersededMark: '已取代·可压',
    retiredMark: '已退休·仅取回',
    uncompressibleMark: '不可压',
    tierLabel: 'tier',
    collapsedCheckpoints: '另有 {n} 个更早的检查点已折叠（blocks:all 全列）',
    collapsedRetired: '另有 {n} 个退休检查点指针已单列于表尾',
    retiredSummary: '已退休检查点 {blocks} 块（指针共 {tokens} tokens，原文仍可按 hN 用 context_retrieve 取回）',
    transactionsLabel: '最近压缩事务',
    noTransactions: `${UNKNOWN_TEXT}（暂无最近压缩事务）`,
    callsLabel: '工具调用',
    landedLabel: '已落地压缩',
    releasedLabel: '释放',
    lockLabel: '锁状态',
    lockFree: 'free',
    lockActive: 'LOCKED',
    lockOrphan: 'ORPHAN_START',
    nudgeLogLabel: '最近 nudge 判定日志',
  },
};

const EN: PromptTexts = {
  section: EN_SECTION,
  unknowns: UNKNOWN_TEXT,
  compressionDisabled: 'Context compression is disabled: growth and reminders are no longer computed; growth is handled by DSH native compaction (re-enable it in the GUI tab).',
  nudge: {
    regularTitle: 'Context growth reminder: growth is about {growth} tokens, reaching the reminder threshold {threshold}.',
    regularTitlePlain: 'Context growth reminder.',
    escalatedLine: 'Ignored {streak} nudges in a row: every deferral has left more candidates to accumulate and pushed the summary floor higher. Submit the consumed candidates immediately.',
    pressureLabel: 'Current pressure',
    candidateHeader: 'Candidate ranges (oldest first, already shape-checked; each line is the whole range — do not merge neighbours):',
    candidateLine: '{i}. {range} · {blocks} blocks · {tokens} tokens · {composition}{notes}',
    compositionOther: 'rest {pct}%',
    containsUserWarn: 'contains user messages ⚠️',
    containsCheckpointNote: 'includes {n} old-checkpoint block(s)',
    containsNudgeNote: 'includes {n} earlier reminder block(s)',
    excludedHeader: 'Not listed: ',
    excludedHard: 'hard-protected {blocks} block(s) {tokens} tokens',
    excludedSoft: 'tail {blocks} block(s) {tokens} tokens (wait {wait} more)',
    excludedUnknown: 'incompressible {blocks} block(s)',
    excludedRetired: 'retired pointers {blocks} block(s) {tokens} tokens',
    excludedSmall: 'fragments {blocks} block(s) {tokens} tokens (below {min}/range)',
    excludedTerminal: 'endpoint-conservative {blocks} block(s)',
    excludedAmbiguous: 'ambiguous {blocks} block(s) {tokens} tokens',
    excludedOther: 'failed shape check {blocks} block(s) {tokens} tokens',
    candidateCapNote: 'plus {n} more candidates not listed (first {cap} in surface order)',
    intentAdvisory: 'Compress now: candidates that have been cited, reported, or persisted should be submitted on the spot — do not keep deferring (originals are not lost; fetch details by hN after compressing). Later reminders will list unsubmitted ranges again.',
    intentDirective: 'Submit immediately — no more deferring: candidates that have been cited, reported, or persisted must be compressed now (originals are not lost; fetch details by hN after compressing). Later reminders will list unsubmitted ranges again.',
    actionSteps: 'A reminder takes three steps: read the candidates → decide what is consumed and write summaries → call context_compress directly and submit the consumed candidate ranges in one batch. One batch per reminder (one call can carry multiple ranges); after it succeeds, continue the current task and do not send a second batch for the same reminder. If the call is rejected, correct it from the receipt and retry — that is not splitting the batch. Prefer whole discussion stretches. Do not call context_status first, and do not fetch originals back first; write each summary from what is currently visible, skipping candidates whose visible content is not enough to summarize. A stale block reference is rejected with a fresh block table. Compress silently: do not report the compression to the user (including tokens saved); answer briefly only if the user explicitly asks about compression.',
    subagentResumeLine: 'Subagents compress on the spot too: when a reminder arrives and the content is consumed, submit it immediately — whether the final report is near does not matter. The final report does not end the session; compression skipped now will be billed again on the first request after the parent resumes.',
    noCandidatesNone: 'No compressible candidates right now; a reminder will come once there is newly consumed content.',
    noCandidatesBelowFloor: 'All candidates are below the per-range floor (compressible total about {tokens} tokens); no compressible candidates right now — a reminder will come once there is newly consumed content.',
    noCandidatesPlanFailed: 'Candidate planning failed; no compressible candidates right now — a reminder will come once there is newly consumed content.',
    summaryFloorHint: 'Summary floors: {items}, total ≥ {total} chars (checked per range)',
    summaryFloorItem: 'candidate {i} ≥ {chars} chars',
    checkpointRetireHint: 'Older checkpoints can be retired: {items} — context_retire turns the summary into a pointer (originals still retrievable by hN); if you retire a suggested block that falls inside a candidate range, split that range into the sub-ranges on either side of the block and submit them separately — do not include the block to be retired inside a range.',
    checkpointRetireOverflow: 'and {n} more',
    checkpointRewriteHint: 'Latest checkpoint {block} ({tokens} tokens) has a long summary — context_rewrite can shorten it (longer text is rejected).',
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
    blockTableLabel: 'block table (bN positions drift; node seqs and kinds are as listed)',
    hardProtectedMark: 'protected, cannot force',
    softProtectedMark: 'tail, force-able',
  supersededMark: 'superseded, compressible',
    retiredMark: 'retired · retrieve-only',
    uncompressibleMark: 'uncompressible',
    tierLabel: 'tier',
    collapsedCheckpoints: 'plus {n} earlier checkpoint(s) collapsed (blocks:all lists them)',
    collapsedRetired: 'plus {n} retired checkpoint pointer(s) listed at the end',
    retiredSummary: 'retired checkpoints {blocks} block(s) ({tokens} tokens of pointers; originals still retrievable by hN via context_retrieve)',
    transactionsLabel: 'recent compress transactions',
    noTransactions: `${UNKNOWN_TEXT} (no recent transactions)`,
    callsLabel: 'tool calls',
    landedLabel: 'compressions landed',
    releasedLabel: 'released',
    lockLabel: 'lock',
    lockFree: 'free',
    lockActive: 'LOCKED',
    lockOrphan: 'ORPHAN_START',
    nudgeLogLabel: 'recent nudge decisions',
  },
};

export const PROMPT_TEXTS: Record<PromptLocale, PromptTexts> = { zh: ZH, en: EN };

/**
 * 解析 locale 设置：显式 zh/en 直选；`auto` 读进程 locale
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
