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
  it('zh 摘要写法行含「摘要长度下限见 context_compress 工具说明，提交前自检。」且该行无数字', () => {
    const zh = getPromptTexts('zh').section;
    const line = zh.split('\n').find((l) => l.includes('摘要须自包含')) ?? '';
    expect(line).toContain('摘要长度下限见 context_compress 工具说明，提交前自检。');
    expect(line).not.toMatch(/\d/);
  });

  it('en Writing summaries line contains the equivalent floor pointer and no digits', () => {
    const en = getPromptTexts('en').section;
    const line = en.split('\n').find((l) => l.includes('Summaries must be self-contained')) ?? '';
    expect(line).not.toMatch(/\d/);
    expect(line).toContain(
      'Check the summary length floor in the context_compress tool description before submitting.',
    );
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

describe('section 纪律四句', () => {
  it('zh 四句在场', () => {
    const { section } = getPromptTexts('zh');
    expect(section).toContain('收到提醒应当处理，不要忽略');
    expect(section).not.toContain('提醒是建议不是命令');
    expect(section).toContain('只压已消费的旧块');
    expect(section).toContain('整段折叠优于碎片');
    expect(section).toContain('每回合最多一批');
  });

  it('en 四句在场（与 zh 一一对应）', () => {
    const { section } = getPromptTexts('en');
    expect(section).toContain('Reminders should be acted on, not ignored');
    expect(section).not.toContain('Reminders are advice, not commands');
    expect(section).toContain('Compress only consumed old blocks');
    expect(section).toContain('Whole-range folding beats fragments');
    expect(section).toContain('At most one batch per round');
  });
});

describe('语气加强 7 处（旧提示词结构与规则不变）', () => {
  it('zh：标题、升级行、意图句、子代理续接句改为应当处理的语气', () => {
    const n = getPromptTexts('zh').nudge;
    expect(n.regularTitle).toContain('应当提交，不要继续拖延');
    expect(n.regularTitlePlain).toContain('应当提交，不要继续拖延');
    expect(n.regularTitle).not.toContain('可先行提交');
    expect(n.escalatedLine).toContain('现在立即提交已消费的候选');
    expect(n.intentAdvisory).toContain('请处理下列候选');
    expect(n.intentAdvisory).toContain('先提交已消费的部分');
    expect(n.intentAdvisory).toContain('不要继续推迟');
    expect(n.intentAdvisory).not.toContain('建议处理');
    expect(n.intentDirective).toBe('请立即处理：增长已达提醒线，先提交下列候选区间。');
    expect(n.subagentResumeLine).toContain('不要等到最终报告才处理已消费内容');
  });

  it('en：镜像语气同口径', () => {
    const n = getPromptTexts('en').nudge;
    expect(n.regularTitle).toContain('should be submitted, do not keep deferring');
    expect(n.regularTitlePlain).toContain('should be submitted, do not keep deferring');
    expect(n.regularTitle).not.toContain('may be submitted first');
    expect(n.escalatedLine).toContain('Submit the consumed candidates immediately.');
    expect(n.intentAdvisory).toContain('Please handle the candidates below');
    expect(n.intentAdvisory).toContain('submit the consumed part first');
    expect(n.intentAdvisory).toContain('do not keep deferring');
    expect(n.intentDirective).toBe('Please handle this immediately: growth has reached the reminder line — submit the candidate ranges below first.');
    expect(n.subagentResumeLine).toContain('Do not wait until the final report to handle consumed content');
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
 * 常驻面「何时压缩」段尾补 retire/rewrite 分工句（工具名层面，
 * 参数规则仍只留在工具参数面）。子串锁定 + zh/en 成对，落在压缩段内。
 */
describe('常驻面检查点处置分工句', () => {
  it('zh 在何时压缩段尾含分工句且含两工具名', () => {
    const zh = getPromptTexts('zh').section;
    const para = zh.split('\n').find((l) => l.includes('内容被消费过')) ?? '';
    expect(para).toContain('旧检查点攒多时用 context_retire 退休');
    expect(para).toContain('最新检查点摘要过长可用 context_rewrite 缩短');
    expect(para).toContain('不要主动在回复里向用户汇报压缩了多少 tokens');
  });

  it('en 在 When to compress 段尾含对应分工句', () => {
    const en = getPromptTexts('en').section;
    const para = en.split('\n').find((l) => l.includes('Compress only what has been consumed')) ?? '';
    expect(para).toContain('context_retire');
    expect(para).toContain('context_rewrite');
    expect(para).toContain('retire them with context_retire');
    expect(para).toContain('do not proactively report token savings to the user');
  });
});

/**
 * P0（2026-12-16 用户拍板试行）：常驻面补「会话跨轮保留」事实句——当前任务
 * 结束（发出最终报告）不等于会话销毁；未压缩内容会在续接首轮再次计费，
 * 不得以「本轮快结束了」为由推迟。子串锁定，zh/en 成对。
 */
describe('常驻面会话跨轮保留句（P0）', () => {
  it('zh 纪律段含跨轮保留句三要素', () => {
    const zh = getPromptTexts('zh').section;
    expect(zh).toContain('会话跨轮保留：当前任务结束（发出最终报告）不等于会话销毁');
    expect(zh).toContain('未压缩的内容会在续接首轮再次计费');
    expect(zh).toContain('不要以「本轮快结束了」为由推迟已消费内容的压缩');
  });

  it('en contains the cross-turn survival sentence', () => {
    const en = getPromptTexts('en').section;
    expect(en).toContain('Sessions survive across turns');
    expect(en).toContain('does not destroy the session');
    expect(en).toContain('will be billed again on the first request');
  });
});

/**
 * 禁宣告压缩动作（2026-12-16 补漏）：2026-12-15 修复只禁向用户汇报节省量
 * 数字，模型仍会在回复里宣告「压缩完成」「先提交压缩」等动作本身。子串
 * 锁定补齐至动作层，落在「何时压缩」段尾（与既有数字禁令同段）。
 */
describe('常驻面禁止宣告压缩动作（补漏）', () => {
  it('zh 何时压缩段尾含禁宣告句且举例出声', () => {
    const zh = getPromptTexts('zh').section;
    const para = zh.split('\n').find((l) => l.includes('内容被消费过')) ?? '';
    expect(para).toContain('不要主动在回复里向用户汇报压缩了多少 tokens');
    expect(para).toContain('也不要宣告压缩动作本身');
    expect(para).toContain('压缩完成');
  });

  it('en When to compress paragraph bans announcing the compression itself', () => {
    const en = getPromptTexts('en').section;
    const para = en.split('\n').find((l) => l.includes('Compress only what has been consumed')) ?? '';
    expect(para).toContain('do not proactively report token savings to the user');
    expect(para).toContain('do not announce the compression itself');
    expect(para).toContain('compression done');
  });
});
