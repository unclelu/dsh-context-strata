/**
 * 常驻恢复面格式说明：zh/en 恢复面段各含一条
 * 不变的索引行格式语义句——无具体块号（仅 hX..hY/hN 占位符）、无数字阈值、
 * 无催取回话术（反目标）。锚点字面与 text.ts 落盘句一致。
 * 2026-12-12 并入摘要下限契约化同名文件断言（摘要写法行定性指向、无数字）：
 * 两侧同名新文件在此 union，assertions 互不重叠。
 */
import { describe, expect, it } from 'vitest';
import { getPromptTexts } from '../../src/prompt/text.js';

function originalsLine(section: string): string {
  const line = section.split('\n').find((l) => l.includes('originals:'));
  if (line === undefined) throw new Error('section has no originals locator line');
  return line;
}

function allPromptText(locale: 'zh' | 'en'): string {
  const texts = getPromptTexts(locale);
  return [texts.section, ...Object.values(texts.nudge)].join('\n');
}

describe('恢复面索引行格式说明（zh/en）', () => {
  it('zh 恢复面含索引行格式语义句（占位符形态）', () => {
    const { section } = getPromptTexts('zh');
    expect(section).toContain('检查点末尾的 [originals: hX..hY · context_retrieve]');
    const line = originalsLine(section);
    expect(line).toContain('hX..hY');
    expect(line).not.toMatch(/h[0-9]/); // 无具体块号
    expect(line).not.toMatch(/\d/); // 无数字阈值/计数
  });

  it('en 恢复面含索引行格式语义句（占位符形态）', () => {
    const { section } = getPromptTexts('en');
    expect(section).toContain('The [originals: hX..hY · context_retrieve] line');
    const line = originalsLine(section);
    expect(line).toContain('hX..hY');
    expect(line).not.toMatch(/h[0-9]/);
    expect(line).not.toMatch(/\d/);
  });

  it('两版均无催取回话术（反目标）', () => {
    for (const locale of ['zh', 'en'] as const) {
      const line = originalsLine(getPromptTexts(locale).section);
      expect(line).not.toMatch(/请取回|核对|务必取回/);
      expect(line).not.toMatch(/should retrieve|make sure to|must retrieve/i);
    }
  });
});

/**
 * 取回恢复面改写：把「只用 retrieve」
 * 的定位语义改为 search-first 工作流，并点出大块出口（窄窗 / `toFile` 落盘）。
 * 断言口径：三点齐备（search 先行、`hN` 取回、`toFile` 落盘）、旧句已不在、
 * 无具体块号与数字阈值（常驻面纪律不变）。
 */
describe('恢复面工作流句（取回工效改写）', () => {
  const firstRecoveryLine = (section: string, anchor: string): string => {
    const line = section.split('\n').find((l) => l.includes(anchor));
    if (line === undefined) throw new Error(`section has no recovery line containing ${anchor}`);
    return line;
  };

  it('zh：search-first / 窄窗或落盘三点齐备，旧句已不在，无块号无数字', () => {
    const line = firstRecoveryLine(getPromptTexts('zh').section, '被压原文不会消失');
    expect(line).toContain('context_search');
    expect(line).toContain('context_retrieve');
    expect(line).toContain('hN');
    expect(line).toContain('toFile');
    // 旧句（只说「未知就先查」、无 search-first 路径）不得残留
    expect(line).not.toContain('未知就先查，不要猜');
    expect(line).not.toMatch(/h[0-9]/);
    expect(line).not.toMatch(/\d/);
  });

  it('en：三点齐备、旧句已不在、无块号无数字', () => {
    const line = firstRecoveryLine(getPromptTexts('en').section, 'Compressed originals are not gone');
    expect(line).toContain('context_search');
    expect(line).toContain('context_retrieve');
    expect(line).toContain('hN');
    expect(line).toContain('toFile');
    expect(line).not.toContain('When unsure, look it up');
    expect(line).not.toMatch(/h[0-9]/);
    expect(line).not.toMatch(/\d/);
  });
});

describe('status 增长行来源标识双语字段', () => {
  it('zh/en 成对存在且字面互异、与既有 status 字串风格一致（短标签无句号）', () => {
    const zh = getPromptTexts('zh').status.anchorSourceLabel;
    const en = getPromptTexts('en').status.anchorSourceLabel;
    expect(zh).toBe('锚定累计');
    expect(en).toBe('anchor cumulative');
    expect(zh).not.toBe(en);
    expect(zh.length).toBeGreaterThan(0);
    expect(en.length).toBeGreaterThan(0);
    expect(zh).not.toContain('。');
    expect(en).not.toContain('.');
  });
});

describe('prompt section 摘要写法行（摘要下限定性指向，无数字）', () => {
  it('zh 摘要写法行含长度下限指向且该行无数字', () => {
    const zh = getPromptTexts('zh').section;
    const line = zh.split('\n').find((l) => l.includes('摘要须自包含')) ?? '';
    expect(line).toContain('长度下限见 `context_compress` 工具说明。');
    expect(line).not.toContain('提交前自检');
    expect(line).not.toMatch(/\d/);
  });

  it('en Writing summaries line contains the equivalent floor pointer and no digits', () => {
    const en = getPromptTexts('en').section;
    const line = en.split('\n').find((l) => l.includes('Summaries must be self-contained')) ?? '';
    expect(line).not.toMatch(/\d/);
    expect(line).toContain('Check the length floor in the `context_compress` tool description.');
    expect(line).not.toContain('before submitting');
  });
});

describe('nudge/status 文案双语结构（keys zh≡en、非空、互异、占位符一致）', () => {
  /** 两语合法同形：单位词、外来标签与 status 枚举词在 zh/en 同字形，属既有设计内同值。 */
  const SAME_IN_BOTH = new Set(['tokensUnit', 'tierLabel', 'lockFree', 'lockActive', 'lockOrphan']);

  function placeholders(s: string): string[] {
    return [...new Set([...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]))].sort();
  }

  for (const part of ['nudge', 'status'] as const) {
    it(`${part}: zh/en keys 集合一致、全部非空、占位符集合逐字一致`, () => {
      const zh = getPromptTexts('zh')[part] as unknown as Record<string, string>;
      const en = getPromptTexts('en')[part] as unknown as Record<string, string>;
      expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort());
      for (const key of Object.keys(zh)) {
        expect(zh[key].trim().length, `${part}.${key} zh 非空`).toBeGreaterThan(0);
        expect(en[key].trim().length, `${part}.${key} en 非空`).toBeGreaterThan(0);
        expect(placeholders(en[key]), `${part}.${key} 占位符`).toEqual(placeholders(zh[key]));
        if (!SAME_IN_BOTH.has(key)) {
          expect(en[key], `${part}.${key} zh≠en`).not.toBe(zh[key]);
        }
      }
    });
  }
});

describe('section 新结构（现场压、提醒三步、摘要、恢复面、辅助工具）', () => {
  it('zh 五标题与现场压口径在场，旧四句与歧义时间单位清零', () => {
    const { section } = getPromptTexts('zh');
    expect(section).toContain('### 现在能压就当场压');
    expect(section).toContain('内容被消费后');
    expect(section).toContain('就立刻压');
    expect(section).toContain('不要等任务做完，不要往后拖');
    expect(section).toContain('### 收到提醒：三步提交');
    expect(section).toContain('读提醒列出的候选区间');
    expect(section).toContain('判断哪些已消费并写摘要');
    expect(section).toContain('直接调用 `context_compress`');
    expect(section).toContain('同一条提醒只做这一次批量提交（一次调用可包含多个区间）');
    expect(section).toContain('不要先查状态，也不要先回查原文');
    expect(section).toContain('摘要只基于当前上下文中已经可见的内容来写');
    expect(section).toContain('当前看不到、写不出摘要的候选跳过该区间');
    expect(section).toContain('### 摘要写法');
    expect(section).toContain('### 恢复面');
    expect(section).toContain('### 辅助工具（按需，不在提醒主流程里）');
    expect(section).toContain('只压已消费的旧块');
    expect(section).toContain('优先覆盖整段讨论');
    expect(section).not.toContain('提醒是建议不是命令');
    expect(section).not.toContain('每回合最多一批');
    expect(section).not.toMatch(/每回合|下一轮|本轮|首轮/);
  });

  it('en mirrors the new headings and clears ambiguous batch wording', () => {
    const { section } = getPromptTexts('en');
    expect(section).toContain('### Compress on the spot');
    expect(section).toContain('### When a reminder arrives: three steps');
    expect(section).toContain('One batch per reminder');
    expect(section).toContain('Do not call context_status first');
    expect(section).toContain('### Writing summaries');
    expect(section).toContain('### Recovery surface');
    expect(section).toContain("### Auxiliary tools (on demand, not in the reminder's main flow)");
    expect(section).toContain('Compress only consumed old blocks');
    expect(section).toContain('prefer whole discussion stretches');
    expect(section).not.toContain('Reminders are advice, not commands');
    expect(section).not.toContain('At most one batch per round');
    expect(section).not.toMatch(/one call per turn|At most one batch per round|per round/i);
  });
});

describe('增长提醒文案：事实标题、行动首句与三步流程', () => {
  it('zh：标题只陈述增长事实，行动首句承担紧迫度', () => {
    const n = getPromptTexts('zh').nudge;
    expect(n.regularTitle).toBe('上下文增长提醒：增长约 {growth} tokens，已达到提醒阈值 {threshold}。');
    expect(n.regularTitlePlain).toBe('上下文增长提醒。');
    expect(n.regularTitle).not.toContain('应当提交');
    expect(n.intentAdvisory).toContain('现在就压：');
    expect(n.intentAdvisory).toContain('当场提交，不要继续拖延');
    expect(n.intentAdvisory).toContain('未提交的区间会由后续提醒再次列出');
    expect(n.intentDirective).toContain('立即提交，不再拖延：');
    expect(n.intentDirective).toContain('现在就压');
    expect(n.intentAdvisory).not.toContain('请处理下列候选');
    expect(n.escalatedLine).toContain('现在立即提交已消费的候选。');
  });

  it('zh：三步流程含一次批量、拒绝重试、无前置检查与只看可见内容', () => {
    const n = getPromptTexts('zh').nudge;
    expect(n.actionSteps).toContain('收到提醒只做三步');
    expect(n.actionSteps).toContain('读候选 → 判断哪些已消费并写摘要');
    expect(n.actionSteps).toContain('直接调用 context_compress');
    expect(n.actionSteps).toContain('同一条提醒只做这一次批量提交（一次调用可包含多个区间）');
    expect(n.actionSteps).toContain('不要为它再补第二批');
    expect(n.actionSteps).toContain('被拒绝时按回执修正后重试，不算拆批');
    expect(n.actionSteps).toContain('不要先查状态，也不要先回查原文');
    expect(n.actionSteps).toContain('摘要只基于当前可见内容来写');
    expect(n.actionSteps).toContain('当前看不到、写不出摘要的候选跳过');
    expect(n.actionSteps).toContain('块号过期时 compress 会拒绝并附最新块表');
    expect(n.actionSteps).toContain('不要向用户汇报「已压缩」之类信息');
    expect(n.actionSteps).toContain('用户明确问起压缩情况时再简短说明');
    expect(n.actionSteps).not.toMatch(/每回合|下一轮|本轮|首轮/);
  });

  it('en：镜像事实标题、行动首句与三步流程，禁用歧义轮次说法', () => {
    const n = getPromptTexts('en').nudge;
    expect(n.regularTitle).toBe(
      'Context growth reminder: growth is about {growth} tokens, reaching the reminder threshold {threshold}.',
    );
    expect(n.regularTitlePlain).toBe('Context growth reminder.');
    expect(n.intentAdvisory).toContain('Compress now:');
    expect(n.intentAdvisory).toContain('on the spot');
    expect(n.intentAdvisory).toContain('Later reminders will list unsubmitted ranges again');
    expect(n.intentDirective).toContain('Submit immediately — no more deferring:');
    expect(n.intentDirective).toContain('must be compressed now');
    expect(n.actionSteps).toContain('A reminder takes three steps');
    expect(n.actionSteps).toContain('One batch per reminder');
    expect(n.actionSteps).toContain('do not send a second batch for the same reminder');
    expect(n.actionSteps).toContain('correct it from the receipt and retry');
    expect(n.actionSteps).toContain('Do not call context_status first');
    expect(n.actionSteps).toContain('write each summary from what is currently visible');
    expect(n.actionSteps).toContain('Compress silently: do not report the compression to the user');
    expect(n.actionSteps).toContain('only if the user explicitly asks about compression');
    expect(n.escalatedLine).toContain('Submit the consumed candidates immediately.');
    expect(n.actionSteps).not.toMatch(/one call per turn|At most one batch per round|per round/i);
  });

  it('子代理文案强调当场压，且与是否临近最终报告无关（zh/en）', () => {
    const zh = getPromptTexts('zh').nudge;
    expect(zh.subagentResumeLine).toContain('子会话同样当场压');
    expect(zh.subagentResumeLine).toContain('与是否即将发出最终报告无关');
    expect(zh.subagentResumeLine).toContain('父级续接后的第一次请求');
    expect(zh.subagentResumeLine).not.toContain('不要等到最终报告');
    expect(zh.subagentResumeLine).not.toContain('首轮');

    const en = getPromptTexts('en').nudge;
    expect(en.subagentResumeLine).toContain('Subagents compress on the spot too');
    expect(en.subagentResumeLine).toContain('whether the final report is near does not matter');
    expect(en.subagentResumeLine).toContain('first request after the parent resumes');
    expect(en.subagentResumeLine).not.toContain('Do not wait until the final report');
  });

  it('nudge 不再携带 adviceLine 字段（zh/en）', () => {
    for (const locale of ['zh', 'en'] as const) {
      expect('adviceLine' in getPromptTexts(locale).nudge).toBe(false);
    }
  });
});

describe('提示词禁歧义时间单位（跨字段）', () => {
  it('zh：nudge 字段与 section 不含每回合/下一轮/本轮/首轮', () => {
    expect(allPromptText('zh')).not.toMatch(/每回合|下一轮|本轮|首轮/);
  });

  it('en：nudge 字段与 section 不含 one call per turn / per round 等批量歧义句', () => {
    expect(allPromptText('en')).not.toMatch(/one call per turn|At most one batch per round|per round/i);
  });
});

describe('退休联动文案字段（excludedRetired/retiredMark/retiredSummary/collapsedRetired）', () => {
  it('retiredMark 双语定字', () => {
    expect(getPromptTexts('zh').status.retiredMark).toBe('已退休·仅取回');
    expect(getPromptTexts('en').status.retiredMark).toBe('retired · retrieve-only');
  });

  it('excludedRetired/retiredSummary 双语占位符为 {blocks}/{tokens}，collapsedRetired 为 {n}', () => {
    const ph = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
    for (const locale of ['zh', 'en'] as const) {
      const t = getPromptTexts(locale);
      expect(ph(t.nudge.excludedRetired)).toEqual(['blocks', 'tokens']);
      expect(ph(t.status.retiredSummary)).toEqual(['blocks', 'tokens']);
      expect(ph(t.status.collapsedRetired)).toEqual(['n']);
    }
  });
});

/**
 * 常驻面「辅助工具」段收录 retire/rewrite 分工句（工具名与一句话语义），
 * 不在提醒主流程里；子串锁定 + zh/en 成对。
 */
describe('常驻面辅助工具段（检查点处置分工）', () => {
  it('zh 辅助工具段收录 retire/rewrite 两条', () => {
    const zh = getPromptTexts('zh').section;
    expect(zh).toContain('### 辅助工具（按需，不在提醒主流程里）');
    expect(zh).toContain('- `context_retire`：清理旧检查点；退休后摘要变指针，原文仍按 `hN` 取回。');
    expect(zh).toContain('- `context_rewrite`：缩短已有检查点摘要（须严格更短且不低于下限），不重新压缩原文。');
    expect(zh).not.toContain('旧检查点攒多时用 context_retire 退休');
  });

  it('en 辅助工具段收录 retire/rewrite 两条', () => {
    const en = getPromptTexts('en').section;
    expect(en).toContain("### Auxiliary tools (on demand, not in the reminder's main flow)");
    expect(en).toContain(
      '- `context_retire`: clean up old checkpoints; retiring turns the summary into a pointer and originals remain retrievable by `hN`.',
    );
    expect(en).toContain(
      '- `context_rewrite`: shorten an existing checkpoint summary (must be strictly shorter and at least the floor) without re-compressing the originals.',
    );
    expect(en).not.toContain('When old checkpoints pile up, retire them with context_retire');
  });
});

/**
 * P0：常驻面「会话跨轮保留」事实句——当前任务结束不等于会话结束；未压缩内容
 * 会在续接后的第一次请求再次计费，不得以「当前任务快结束了」为由推迟。
 * 子串锁定，zh/en 成对。
 */
describe('常驻面会话跨轮保留句（P0）', () => {
  it('zh 纪律段含跨轮保留句三要素', () => {
    const zh = getPromptTexts('zh').section;
    expect(zh).toContain('会话跨轮保留：当前任务结束不代表会话结束');
    expect(zh).toContain('未压缩内容会在续接后的第一次请求中再次计费');
    expect(zh).toContain('不要以「当前任务快结束了」为由推迟');
  });

  it('en contains the cross-turn survival sentence', () => {
    const en = getPromptTexts('en').section;
    expect(en).toContain('Sessions persist across turns');
    expect(en).toContain('finishing the current task does not end the session');
    expect(en).toContain('will be billed again on the first request after resumption');
  });
});

/**
 * 禁宣告压缩动作：只禁向用户汇报节省量数字不够，模型仍会在回复里宣告
 * 「压缩完成」「先提交压缩」等动作本身。子串锁定补齐至动作层。
 */
describe('常驻面禁止宣告压缩动作', () => {
  it('zh 压完续任务段含禁宣告/禁报数句与明确问起例外', () => {
    const zh = getPromptTexts('zh').section;
    expect(zh).toContain('不要宣告压缩动作，也不要主动汇报节省了多少 tokens');
    expect(zh).toContain('用户明确问起压缩情况时再简短说明');
  });

  it('en After compressing paragraph bans announcing and proactive token-savings reports', () => {
    const en = getPromptTexts('en').section;
    expect(en).toContain('do not announce the compression action');
    expect(en).toContain('do not proactively report how many tokens were saved');
    expect(en).toContain('when the user explicitly asks about compression');
  });
});
