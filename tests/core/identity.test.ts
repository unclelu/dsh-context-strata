/**
 * 块身份回显纯函数（2026-12-12 块引用身份化设计 B2/B3.1/B4）。
 *
 * 逐字锁定三样：身份三元组格式（回执与拒绝消息共用）、区间身份的多块形态、
 * 合法切分建议的边界（全受阻不给假建议、超 4 段折叠）。
 */
import { describe, expect, it } from 'vitest';
import { blockIdentity, legalRangeSegments, rangeIdentity } from '../../src/core/identity.js';
import type { BlockKind, SurfaceBlock, SurfaceBlockId } from '../../src/core/types.js';

function block(id: string, kind: BlockKind, seqs: number[], tokens: number): SurfaceBlock {
  return { id: id as SurfaceBlockId, kind, seqs, tokens, tier: 0 };
}

const b5 = block('b5', 'assistant', [18, 19, 20], 2682);
const b7 = block('b7', 'assistant', [28, 30], 215);

describe('blockIdentity / rangeIdentity', () => {
  it('单块身份三元组逐字：b5(seq 18..20, assistant, 2682 tokens)', () => {
    expect(blockIdentity(b5)).toBe('b5(seq 18..20, assistant, 2682 tokens)');
  });

  it('seq 不连续（中间被吸入同块的 tool-result）时列集合而非跨度', () => {
    expect(blockIdentity(b7)).toBe('b7(seq [28,30], assistant, 215 tokens)');
  });

  it('单值写 seq A，不写 A..A', () => {
    expect(blockIdentity(block('b17', 'standing', [113], 255))).toBe(
      'b17(seq 113, standing, 255 tokens)',
    );
  });

  it('无 seq 的畸形块标 no seqs，不伪造跨度', () => {
    expect(blockIdentity(block('b9', 'unknown', [], 42))).toBe('b9(no seqs, unknown, 42 tokens)');
  });

  it('节点超过清单上限（7 个稀疏）退成带计数的 span', () => {
    const many = block('b31', 'assistant', [10, 12, 14, 16, 18, 20, 22], 900);
    expect(blockIdentity(many)).toBe('b31(span 10..22 nodes=7, assistant, 900 tokens)');
  });

  it('多块区间给端点 + 聚合三元组：b5..b7(span 18..30 nodes=6, 2897 tokens, 3 blocks)', () => {
    const b6 = block('b6', 'user', [21], 0);
    expect(rangeIdentity([b5, b6, b7])).toBe('b5..b7(span 18..30 nodes=6, 2897 tokens, 3 blocks)');
  });

  it('多块但并集只有 1 个节点时照样写计数（不退回集合形）', () => {
    const a = block('b1', 'user', [5], 10);
    const b = block('b2', 'assistant', [], 20);
    expect(rangeIdentity([a, b])).toBe('b1..b2(span 5..5 nodes=1, 30 tokens, 2 blocks)');
  });

  it('多块且全无 seq 时标 no seqs，不伪造 0..0', () => {
    const a = block('b9', 'unknown', [], 10);
    const b = block('b10', 'unknown', [], 20);
    expect(rangeIdentity([a, b])).toBe('b9..b10(no seqs, 30 tokens, 2 blocks)');
  });

  it('空切片给 (no blocks)，不抛错', () => {
    expect(rangeIdentity([])).toBe('(no blocks)');
  });
});

describe('legalRangeSegments（B3.1 切分建议）', () => {
  const seq = (n: number, kind: BlockKind = 'user'): SurfaceBlock =>
    block(`b${n}`, kind, [n], 100);
  const blocks = [seq(16), seq(17), seq(21), seq(22), seq(23), seq(24)];

  it('穿越中部受阻块时切成两段（真实反例：b16..b134 穿越 b22）', () => {
    const segs = legalRangeSegments(blocks, (b) => b.id === 'b22' || b.id === 'b21');
    expect(segs).toEqual(['b16..b17', 'b23..b24']);
  });

  it('受阻块在开头/结尾时只剩单段', () => {
    expect(legalRangeSegments(blocks, (b) => b.id === 'b16')).toEqual(['b17..b24']);
    expect(legalRangeSegments(blocks, (b) => b.id === 'b24')).toEqual(['b16..b23']);
  });

  it('全部受阻时不给出任何假建议（空数组）', () => {
    expect(legalRangeSegments(blocks, () => true)).toEqual([]);
  });

  it('单块区间合法时给单个块号，不拼 ..', () => {
    expect(legalRangeSegments([b5], () => false)).toEqual(['b5']);
  });

  it('超过 4 段时折叠尾部（… and 1 more segment，单数）', () => {
    const many = [seq(1), seq(2), seq(3), seq(4), seq(5), seq(6), seq(7), seq(8), seq(9)];
    const blocked = new Set(['b2', 'b4', 'b6', 'b8']);
    const segs = legalRangeSegments(many, (b) => blocked.has(b.id));
    expect(segs).toEqual(['b1', 'b3', 'b5', 'b7', '… and 1 more segment']);
  });
});
