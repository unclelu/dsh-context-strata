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

describe('section 纪律五句', () => {
  it('zh 五句在场且旧的软/含糊句已删', () => {
    const { section } = getPromptTexts('zh');
    expect(section).toContain('收到提醒即处理');
    expect(section).toContain('只压已消费的旧块');
    expect(section).toContain('整段折叠优于碎片');
    expect(section).toContain('一次压完');
    expect(section).toContain('会话跨轮保留');
    expect(section).not.toContain('提醒是建议不是命令');
    expect(section).not.toContain('每回合最多一批');
  });

  it('en 五句在场（与 zh 一一对应，旧句已删）', () => {
    const { section } = getPromptTexts('en');
    expect(section).toContain('Act on reminders immediately');
    expect(section).toContain('Compress only consumed old blocks');
    expect(section).toContain('Whole-range folding beats fragments');
    expect(section).toContain('Submit in one batch');
    expect(section).toContain('Sessions survive across turns');
    expect(section).not.toContain('Reminders are advice, not commands');
    expect(section).not.toContain('At most one batch per round');
  });
});

describe('nudge 收到提醒即处理与子代理同权文案', () => {
  it('zh：意图句为立即处理且无软措辞，子代理与摘要目标口径就位', () => {
    const n = getPromptTexts('zh').nudge;
    expect(n.intentAdvisory).toContain('收到提醒立即处理');
    expect(n.intentAdvisory).toContain('不要整条不压');
    expect(n.intentAdvisory).not.toContain('建议处理');
    expect(n.intentAdvisory).not.toContain('不必一次清完');
    expect(n.intentDirective).toContain('请立即处理');
    expect(n.adviceLine).toContain('合并成一次 context_compress 调用提交');
    expect(n.adviceLine).not.toContain('若压');
    expect(n.adviceLine).not.toContain('每回合');
    expect(n.subagentResumeLine).toContain('子代理同样按「收到提醒即压」执行');
    expect(n.subagentResumeLine).toContain('不要等到最终报告才处理');
    expect(n.summaryFloorHint).toContain('低于目标的 65% 才硬拒');
    expect(n.summaryFloorItem).toContain('目标 ≥');
  });

  it('en：对应文案同口径且旧句已删', () => {
    const n = getPromptTexts('en').nudge;
    expect(n.intentAdvisory).toContain('Act on this reminder now');
    expect(n.intentAdvisory).toContain('do not skip the whole reminder');
    expect(n.intentAdvisory).not.toContain('Handle the candidates below');
    expect(n.intentAdvisory).not.toContain('you do not have to clear the list at once');
    expect(n.intentDirective).toContain('Act now');
    expect(n.adviceLine).toContain('one context_compress call');
    expect(n.adviceLine).not.toContain('If compressing');
    expect(n.subagentResumeLine).toContain('Subagents follow the same act-on-receipt rule');
    expect(n.subagentResumeLine).toContain('do not wait until the final report');
    expect(n.summaryFloorHint).toContain('below 65% of target is rejected');
    expect(n.summaryFloorItem).toContain('target ≥');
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
    expect(para).toContain('压缩是内部维护，不是任务进度');
    expect(para).toContain('不要主动向用户汇报');
  });

  it('en 在 When to compress 段尾含对应分工句', () => {
    const en = getPromptTexts('en').section;
    const para = en.split('\n').find((l) => l.includes('Compress only what has been consumed')) ?? '';
    expect(para).toContain('context_retire');
    expect(para).toContain('context_rewrite');
    expect(para).toContain('retire them with context_retire');
    expect(para).toContain('Compression is internal maintenance, not task progress');
    expect(para).toContain('do not proactively report them to the user');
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
    expect(zh).toContain('子代理同样不要等到最终报告前才压');
  });

  it('en contains the cross-turn survival sentence', () => {
    const en = getPromptTexts('en').section;
    expect(en).toContain('Sessions survive across turns');
    expect(en).toContain('does not destroy the session');
    expect(en).toContain('will be billed again on the first request');
    expect(en).toContain('subagents must likewise not wait until just before the final report');
  });
});

/**
 * 面向用户的可见文本只谈任务本身（2026-12-16 扩面）：不只禁「压缩完成」，
 * 也禁同义改写（上下文维护/整理、收到提醒等）；落在「何时压缩」段尾。
 */
describe('常驻面禁止提及压缩与内部维护（表面文本总规则）', () => {
  it('zh 何时压缩段尾含总规则与同义说法举例', () => {
    const zh = getPromptTexts('zh').section;
    const para = zh.split('\n').find((l) => l.includes('内容被消费过')) ?? '';
    expect(para).toContain('压缩是内部维护，不是任务进度');
    expect(para).toContain('任何面向用户的可见文本');
    expect(para).toContain('不要提及压缩、上下文维护或整理、摘要、提醒、token 节省');
    expect(para).toContain('已整理上下文');
    expect(para).toContain('收到提醒');
  });

  it('en When to compress paragraph bans mentioning compression and internal maintenance', () => {
    const en = getPromptTexts('en').section;
    const para = en.split('\n').find((l) => l.includes('Compress only what has been consumed')) ?? '';
    expect(para).toContain('Compression is internal maintenance, not task progress');
    expect(para).toContain('all user-visible text');
    expect(para).toContain('do not mention compression, context maintenance or cleanup, summaries, reminders, or token savings');
    expect(para).toContain('context cleaned up');
    expect(para).toContain('reminder received');
  });
});
