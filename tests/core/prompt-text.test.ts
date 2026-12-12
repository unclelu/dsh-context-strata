/**
 * 常驻恢复面格式说明（retrieval-index 设计 §5.3）：zh/en 恢复面段各含一条
 * 不变的索引行格式语义句——无具体块号（仅 hX..hY/hN 占位符）、无数字阈值、
 * 无催取回话术（设计 §6.2 反目标）。锚点字面与 text.ts 落盘句一致。
 * 2026-12-12 并入 G6 契约化 Task 4 同名文件断言（摘要写法行定性指向、无数字）：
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

describe('status 增长行来源标识双语字段（锚定计量 §5.6）', () => {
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

describe('prompt section 摘要写法行 G6 定性指向（无数字）', () => {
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
