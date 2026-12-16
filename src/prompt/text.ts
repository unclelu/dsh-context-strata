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
  emergencyTitle: string;
  escalatedLine: string;
  pressureLabel: string;
  windowLabel: string;
  percentLabel: string;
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
  /** 建议口吻首行（advisory）。 */
  intentAdvisory: string;
  /** 指令口吻首行（directive）。 */
  intentDirective: string;
  /** 子会话续接事实行（2026-12-16）：仅子会话每次提醒渲染（subagentChild），不分档。 */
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
  /** 纪律尾句（仅 advisory 档；恒有行）。 */
  adviceLine: string;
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
}

const ZH_SECTION = [
  '## 上下文管理（strata）',
  '对话变长是常态。以下约定帮助你在不丢失关键信息的前提下管理上下文窗口。',
  '',
  '### 何时压缩',
  '内容被消费过（已读完并形成结论、已写入文件并核对、或已写进阶段回报，后续不再需要原文）后才压缩。压缩不丢原文：被压区间可随时用 `context_retrieve` 按 `hN` 逐字取回，摘要只是定位索引——需要原文行号或细节时压完再取回即可。提醒按增长量触发、与窗口占比无关：清单只是候选，未提交的区间会在下次提醒时再列出，并与新累积的内容合成更大的区间。压缩用工具 `context_compress`：按当前 surface 块号 `bN`（如 `b2`、`b2..b5`）给出区间并附自写摘要；多个区间在一次调用中批量提交，不要逐个区间反复调用。旧检查点攒多时用 context_retire 退休（变指针，原文按 hN 取回）；最新检查点摘要过长可用 context_rewrite 缩短。压缩是内部维护，不是任务进度。除用户明确询问压缩或上下文状态外，任何面向用户的可见文本（包括工具调用前后的过渡句、进度说明和最终答复）都只谈任务本身，不要提及压缩、上下文维护或整理、摘要、提醒、token 节省，也不要写「压缩完成」「先压一下」「已整理上下文」「收到提醒」这类状态句；调用 context_compress 前后都不加这类话，压完直接继续任务或给出最终答复。回执里的 gross/net/节省量是供你自己判断本批压得是否足够，不要主动向用户汇报。',
  '',
  '### 摘要写法',
  '摘要须自包含（禁止「见上文」式指代）：脱离原文后仍能独立读懂。逐字保留项：用户要求与纠正、确切路径/签名/标识符、报错原文、决策与理由、已完成/待办/下一步。措辞精炼但信息不丢。摘要长度下限见 context_compress 工具说明，提交前自检。',
  '',
  '### 恢复面',
  '被压原文不会消失：知道 `hN` 直接用 `context_retrieve` 窄窗取回即可；不知道 `hN` 时先用 `context_search` 按片段全局定位、再按命中的 `hN` 取回；大块原文不要整块塞回上下文，可用 `toFile` 落盘后按文件读。',
  '检查点末尾的 [originals: hX..hY · context_retrieve] 行是插件附带的原文定位：hX..hY 是被该检查点压掉的原文块范围，需要细节时按 hN 取回。',
  '',
  '### 纪律',
  '收到提醒即处理：提醒不是可延后的建议。收到提醒后，先在下一步提交清单中已消费的候选，再继续当前任务；不要等阶段结束、任务收尾、最终报告或下一次提醒。只有确实仍在逐字使用的块可以先不压（需要时可按 `hN` 取回或重读文件）；其余已消费区间应当场提交，不能整条跳过。候选区间里混有在用块时，只跳过那块，其余按块边界拆出提交。',
  '会话跨轮保留：当前任务结束（发出最终报告）不等于会话销毁——父级或用户随时可能在本会话续派新任务，未压缩的内容会在续接首轮再次计费。所以不要以「本轮快结束了」为由推迟已消费内容的压缩；子代理同样不要等到最终报告前才压。',
  '只压已消费的旧块：阶段成果已读完并形成结论、已写入文件并核对、或已写进阶段回报后，其原始工具输出、读取过程与草稿即已消费，可立即压缩；不要为了最后复述或保留逐字补丁而留在上下文里。提醒清单已排除尾区与受保护块；不要压仍在逐字编辑或引用的块。',
  '整段折叠优于碎片：优先覆盖整段讨论；不要为凑数拆小片，也不要把互不相干的块硬拼成一个区间。候选里混有在用块时，只拆出已消费子区间提交，不为等待其余块而拖延。',
  '一次压完：把本次要压的所有已消费区间合并在一次 `context_compress` 调用里提交；压完直接继续当前任务，没有新的已消费内容就不要再次调用。每次压缩都会让该点之后的前缀缓存失效，不要拆成多次调用反复压。',
].join('\n');

const EN_SECTION = [
  '## Context management (strata)',
  'Conversations grow. The conventions below help you manage the context window without losing key information.',
  '',
  '### When to compress',
  'Compress only what has been consumed (read and concluded, written to disk and checked, or included in a phase report, and no longer needed verbatim). Compression never loses the original text: compressed ranges can be fetched back verbatim with `context_retrieve` by `hN`; the summary is only a locator index — retrieve after compressing when you need original line numbers or details. Nudges fire on growth, not on window occupancy; the list is only a set of candidates, and unsubmitted ranges will be listed again in a later reminder, merged with newly accumulated content into larger ranges. Use `context_compress` with current surface block ids `bN` (e.g. `b2`, `b2..b5`) plus your own summary per range; submit multiple ranges in one batched call instead of repeated single-range calls. When old checkpoints pile up, retire them with context_retire (it becomes a pointer; originals stay retrievable by hN); a latest checkpoint with an overly long summary can be shortened with context_rewrite. Compression is internal maintenance, not task progress. Unless the user explicitly asks about compression or context state, all user-visible text (including transition lines before or after tool calls, progress updates, and the final answer) should discuss only the task itself: do not mention compression, context maintenance or cleanup, summaries, reminders, or token savings, and do not write status lines such as "compression done", "compressing first", "context cleaned up", or "reminder received"; before and after a context_compress call, add no such lines — continue the task or give the final answer directly. The gross/net/saved figures in a receipt are for you to judge whether the batch is sufficient; do not proactively report them to the user.',
  '',
  '### Writing summaries',
  'Summaries must be self-contained (never refer to "see above"): readable on their own without the originals. Preserve verbatim: user requests and corrections, exact paths/signatures/identifiers, original error text, decisions and their rationale, done/TODO/next steps. Be concise, but drop no information. Check the summary length floor in the context_compress tool description before submitting.',
  '',
  '### Recovery surface',
  'Compressed originals are not gone: when you know the `hN`, fetch it with `context_retrieve` in a narrow window; when you do not, locate it with `context_search` by fragment first, then retrieve by the `hN` it reports; do not paste a large block back into context — write it out with `toFile` and read the file instead.',
  'The [originals: hX..hY · context_retrieve] line appended to a checkpoint is a plugin locator: hX..hY is the range of original blocks that checkpoint replaced; retrieve by hN when you need the details.',
  '',
  '### Discipline',
  'Act on reminders immediately: a reminder is not advice you may defer. When a reminder arrives, first submit the consumed candidates from the list on your next step, then continue the current task — do not wait until a phase ends, the task wraps up, the final report, or the next reminder. Only blocks you still need verbatim may be left out (retrieve them by hN or re-read the file when needed); all other consumed ranges must be submitted now, not skipped as a whole. If a candidate range mixes in-use blocks, skip only those blocks and split out and submit the consumed sub-ranges at block boundaries.',
  'Sessions survive across turns: finishing the current task (sending the final report) does not destroy the session — a parent or the user may assign a follow-up task here at any time, and uncompressed content will be billed again on the first request of that follow-up. Do not defer compressing consumed content on the grounds that "this round is almost over"; subagents must likewise not wait until just before the final report.',
  'Compress only consumed old blocks: once a phase result has been read and concluded, written to disk and checked, or included in a phase report, its raw tool output, reading trace, and drafts are consumed and can be compressed immediately; do not leave them in context just to restate them at the end or preserve exact patch text. The reminder list already excludes the tail and protected blocks; do not compress blocks still being edited or quoted verbatim.',
  'Whole-range folding beats fragments: prefer covering a whole discussion stretch; do not split into crumbs to hit a number, and do not force unrelated blocks into one range. When a candidate mixes in in-use blocks, split out only the consumed sub-ranges to submit; do not wait for the rest.',
  'Submit in one batch: combine all consumed ranges you are compressing now into one context_compress call; then continue the current task directly, and do not call again without newly consumed content. Each compression invalidates the prefix cache from that point — do not issue repeated calls back to back.',
].join('\n');

const ZH: PromptTexts = {
  section: ZH_SECTION,
  unknowns: UNKNOWN_TEXT,
  nudge: {
    regularTitle: '上下文增长提醒：增长约 {growth} tokens，已达到提醒阈值 {threshold}。收到提醒后先处理下列候选再继续当前任务——已读完、已写入文件或已写进阶段回报的区间直接提交（原文可按 hN 逐字取回，不用担心行号丢失），未提交的后续提醒会再列出。',
    regularTitlePlain: '上下文增长提醒：收到提醒后先处理下列候选再继续当前任务——已读完、已写入文件或已写进阶段回报的区间直接提交（原文可按 hN 逐字取回，不用担心行号丢失），未提交的后续提醒会再列出。',
    emergencyTitle: '上下文即将触顶：继续工作前需要先压缩。',
    escalatedLine: '已连续忽略提醒 {streak} 次：每次推迟都让候选多积一段、摘要下限跟着涨——再等下去，一次要写的摘要只会更多。现在立即提交已消费的候选。',
    pressureLabel: '当前压力',
    windowLabel: '窗口',
    percentLabel: '占比',
    candidateHeader: '候选区间（旧→新，均已过门形状校验；每行是一个完整候选，勿与相邻候选合并；若混有在用块，可按块边界拆出已消费子区间）：',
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
    intentAdvisory: '收到提醒立即处理：先按清单提交已消费区间（已排除尾区与受保护块）；若整条候选里混有仍在逐字使用的块，只跳过那块、其余按块边界拆出提交，不要整条不压。',
    intentDirective: '请立即处理：增长已达提醒线，先提交下列候选区间，再继续当前任务。',
    subagentResumeLine: '本会话是可被父级续接的子会话：发出最终报告后会话并不销毁，后续任务可能继续在本会话进行。子代理同样按「收到提醒即压」执行，不要等到最终报告才处理；现在跳过的压缩，成本会转移到续接后的首轮请求。',
    noCandidatesNone: '当前无可压候选，出现新的已消费内容时再提醒。',
    noCandidatesBelowFloor: '候选均低于单区间下限（可压总量约 {tokens} tokens），当前无可压候选，出现新的已消费内容时再提醒。',
    noCandidatesPlanFailed: '候选评估失败，当前无可压候选，出现新的已消费内容时再提醒。',
    summaryFloorHint: '摘要目标：{items}，合计 ≥ {total} 字符（达到目标无警告；低于目标会警告，低于目标的 65% 才硬拒）',
    summaryFloorItem: '候选 {i} 目标 ≥ {chars} 字符',
    checkpointRetireHint: '另有旧检查点可退休：{items}——context_retire 退休后摘要变指针、原文仍按 hN 取回；若建议块落在某候选区间内并选择退休，请把该区间拆成建议块两侧的子区间分别提交，不要把建议块夹在区间里。',
    checkpointRetireOverflow: '等 {n} 个',
    checkpointRewriteHint: '最新检查点 {block} ({tokens} tokens) 摘要偏长——可用 context_rewrite 缩短（更长文本会被拒）。',
    adviceLine: '把本次已消费候选合并成一次 context_compress 调用提交，随后立即继续原任务；优先整段覆盖。',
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
  nudge: {
    regularTitle: 'Context growth reminder: growth is about {growth} tokens, reaching the reminder threshold {threshold}. On receiving this reminder, handle the candidates below before continuing the current task — submit the ranges already read, written to disk, or included in a phase report directly (originals can be fetched back verbatim by hN, so line numbers are safe); unsubmitted ranges will be listed again in a later reminder.',
    regularTitlePlain: 'Context growth reminder: on receiving this reminder, handle the candidates below before continuing the current task — submit the ranges already read, written to disk, or included in a phase report directly (originals can be fetched back verbatim by hN, so line numbers are safe); unsubmitted ranges will be listed again in a later reminder.',
    emergencyTitle: 'Context nearly exhausted: compression is needed before continuing.',
    escalatedLine: 'Ignored {streak} nudges in a row: every deferral has left more candidates to accumulate and pushed the summary floor higher — waiting longer only means writing more summary in one go. Submit the consumed candidates immediately.',
    pressureLabel: 'Current pressure',
    windowLabel: 'window',
    percentLabel: 'of window',
    candidateHeader: 'Candidate ranges (oldest first, already shape-checked; each line is one whole candidate — do not merge neighbours; if in-use blocks are mixed in, split out consumed sub-ranges at block boundaries):',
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
    intentAdvisory: 'Act on this reminder now: submit the consumed ranges from the list first (tail and protected blocks are already excluded). If a candidate mixes in blocks you still need verbatim, skip only those blocks and split out the consumed sub-ranges at block boundaries — do not skip the whole reminder.',
    intentDirective: 'Act now: growth has reached the reminder line — submit the candidate ranges below before continuing the current task.',
    subagentResumeLine: 'This session is a subagent session a parent can resume: sending the final report does not end it, and follow-up tasks may continue here. Subagents follow the same act-on-receipt rule — do not wait until the final report; compression skipped now shifts its cost to the first request after resumption.',
    noCandidatesNone: 'No compressible candidates right now; a reminder will come once there is newly consumed content.',
    noCandidatesBelowFloor: 'All candidates are below the per-range floor (compressible total about {tokens} tokens); no compressible candidates right now — a reminder will come once there is newly consumed content.',
    noCandidatesPlanFailed: 'Candidate planning failed; no compressible candidates right now — a reminder will come once there is newly consumed content.',
    summaryFloorHint: 'Summary targets: {items}, total ≥ {total} chars (reaching the target is warning-free; below target warns, below 65% of target is rejected)',
    summaryFloorItem: 'candidate {i} target ≥ {chars} chars',
    checkpointRetireHint: 'Older checkpoints can be retired: {items} — context_retire turns the summary into a pointer (originals still retrievable by hN); if you retire a suggested block that falls inside a candidate range, split that range into the sub-ranges on either side of the block and submit them separately — do not include the block to be retired inside a range.',
    checkpointRetireOverflow: 'and {n} more',
    checkpointRewriteHint: 'Latest checkpoint {block} ({tokens} tokens) has a long summary — context_rewrite can shorten it (longer text is rejected).',
    adviceLine: 'Submit the consumed candidates in one context_compress call, then continue the current task directly; prefer whole-range coverage.',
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
