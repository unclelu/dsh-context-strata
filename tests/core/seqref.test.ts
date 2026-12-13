/**
 * seq 记号的唯一出口（2026-12-13 seq 记号统一设计）。
 *
 * 逐字锁定四样：`seq` 只在集合语义下使用（裸跨度仅当连续）、稀疏集合加方括号、
 * 超限退成带计数的 `span`、入口规范化（升序去重，乱序不得打出 a..b 反区间）。
 */
import { describe, expect, it } from 'vitest';
import { isContiguous, seqLabel, spanLabel } from '../../src/core/seqref.js';

describe('isContiguous', () => {
  it('空与单元素视为连续', () => {
    expect(isContiguous([])).toBe(true);
    expect(isContiguous([5])).toBe(true);
  });

  it('相邻差恒为 1 才连续，乱序输入先排序', () => {
    expect(isContiguous([5, 6])).toBe(true);
    expect(isContiguous([5, 7])).toBe(false);
    expect(isContiguous([7, 6])).toBe(true);
  });
});

describe('seqLabel（块身份：集合语义）', () => {
  it('空集合写 no seqs，不产生空跨度', () => {
    expect(seqLabel([])).toBe('no seqs');
  });

  it('单值写 seq A，不写 A..A', () => {
    expect(seqLabel([113])).toBe('seq 113');
  });

  it('连续集合可写裸跨度', () => {
    expect(seqLabel([18, 19, 20])).toBe('seq 18..20');
  });

  it('稀疏集合加方括号，逗号只做元素分隔', () => {
    expect(seqLabel([89, 91])).toBe('seq [89,91]');
    expect(seqLabel([250, 254, 257, 258])).toBe('seq [250,254,257,258]');
  });

  it('稀疏恰 6 个仍在清单上限内', () => {
    expect(seqLabel([10, 12, 14, 16, 18, 20])).toBe('seq [10,12,14,16,18,20]');
  });

  it('稀疏恰 7 个退成带计数的 span，不再列元素', () => {
    expect(seqLabel([10, 12, 14, 16, 18, 20, 22])).toBe('span 10..22 nodes=7');
  });

  it('连续 7 个仍写裸跨度（连续与个数无关）', () => {
    expect(seqLabel([1, 2, 3, 4, 5, 6, 7])).toBe('seq 1..7');
  });

  it('乱序输入先排序去重，不打出反区间', () => {
    expect(seqLabel([9, 3])).toBe('seq [3,9]');
    expect(seqLabel([4, 3])).toBe('seq 3..4');
    expect(seqLabel([3, 3, 4, 4])).toBe('seq 3..4');
  });

  it('不改写入参', () => {
    const input = Object.freeze([9, 7, 8]) as readonly number[];
    expect(seqLabel(input)).toBe('seq 7..9');
    expect(input).toEqual([9, 7, 8]);
  });
});

describe('spanLabel（纯范围：永不作成员依据）', () => {
  it('恒带计数且不带括号，端点取 min/max', () => {
    expect(spanLabel([22, 24, 27, 31, 33, 36, 40], 'nodes')).toBe('span 22..40 nodes=7');
  });

  it('单位由调用点决定：原生事务行数的是 seqs', () => {
    expect(spanLabel([22, 40], 'seqs')).toBe('span 22..40 seqs=2');
  });

  it('单元素也保持 A..B 形态，避免与集合语义混淆', () => {
    expect(spanLabel([5], 'seqs')).toBe('span 5..5 seqs=1');
  });

  it('乱序输入取 min/max 而非首末', () => {
    expect(spanLabel([40, 22], 'nodes')).toBe('span 22..40 nodes=2');
  });

  it('空集合写 no seqs', () => {
    expect(spanLabel([], 'nodes')).toBe('no seqs');
  });
});
