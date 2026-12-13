/**
 * 层 A 共享可压判据（P1 设计 §4.1）：`assessSurface` 的 tiers 须与迁移前的
 * `classifyProtection` 逐位相同（不变量 A2）；compressible/isNudge/终点保守化
 * 所需事实（singleSeqAssistant/ambiguous/pairBefore/pairAfter）逐项钉死；
 * A 层为叶子（不 import gates/render，import 图断言）。
 */
// @ts-ignore -- no Node types in project lib; node:fs exists at runtime only
import { readFileSync } from 'node:fs';
// @ts-ignore -- no Node types in project lib; node:path exists at runtime only
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_PLUGIN_CONFIG, type PluginConfig } from '../../src/config.js';
import { assessSurface } from '../../src/core/assessment.js';
import {
  mintStepTokens,
  type BlockKind,
  type Snapshot,
  type SurfaceBlockId,
} from '../../src/core/types.js';

interface BlockSpec {
  kind: BlockKind;
  seqs: number[];
  tokens?: number;
  standingKey?: string;
  sourceKind?: string;
  retired?: boolean;
}

function makeSnap(specs: BlockSpec[]): Snapshot {
  const surfaceBlocks = specs.map((s, i) => ({
    id: `b${i}` as SurfaceBlockId,
    kind: s.kind,
    seqs: [...s.seqs],
    tokens: s.tokens ?? 100,
    tier: 0,
    ...(s.standingKey !== undefined ? { standingKey: s.standingKey } : {}),
    ...(s.sourceKind !== undefined ? { sourceKind: s.sourceKind } : {}),
    ...(s.retired !== undefined ? { retired: s.retired } : {}),
  }));
  const historyBlocks = surfaceBlocks.map((b, i) => ({ ...b, id: `h${i}` as `h${number}`, shadowed: false }));
  return {
    generation: 0,
    surfaceBlocks,
    historyBlocks,
    bridge: new Map(surfaceBlocks.map((b, i) => [b.id, [historyBlocks[i].id]])),
    meter: { stepTokens: mintStepTokens(surfaceBlocks.reduce((sum, b) => sum + b.tokens, 0)) },
    lock: {},
    openTurn: null,
    counts: { modelStepsCompleted: 0, compressCompleted: 0, nativeCompressCompleted: 0, toolCalls: {} },
    compressTransactions: [],
  };
}

const cfg = (patch: Partial<PluginConfig> = {}): PluginConfig => ({
  ...DEFAULT_PLUGIN_CONFIG,
  preserveRecentBlocks: 3,
  ...patch,
});

const sorted = (s: ReadonlySet<unknown>): string[] => [...s].sort() as string[];

describe('assessSurface tiers 与旧 classifyProtection 逐位对拍（A2）', () => {
  it('混合面：hard/soft/superseded/waitFor 与迁移前期望一致', () => {
    const snap = makeSnap([
      { kind: 'standing', seqs: [1], standingKey: 'runtime-context:snapshot' },
      { kind: 'user', seqs: [2] },
      { kind: 'standing', seqs: [3], standingKey: 'runtime-context:snapshot' },
      { kind: 'checkpoint', seqs: [4] },
      { kind: 'user', seqs: [5] },
      { kind: 'assistant', seqs: [6, 7] },
    ]);
    const a = assessSurface(snap, cfg({ preserveRecentBlocks: 2 }));
    // 硬：latest-only 最新块 b2 + 最新检查点 b3；被取代 b0；软：最近2个非检查点非standing = b4,b5
    expect(sorted(a.tiers.hard)).toEqual(['b2', 'b3']);
    expect(sorted(a.tiers.superseded)).toEqual(['b0']);
    expect(sorted(a.tiers.soft)).toEqual(['b4', 'b5']);
    expect(a.tiers.waitFor.get('b5' as SurfaceBlockId)).toBe(2);
    expect(a.tiers.waitFor.get('b4' as SurfaceBlockId)).toBe(1);
  });
});

describe('assessSurface 块级事实', () => {
  it('compressible 表：被取代/普通user/旧检查点/提醒块可压；硬保护/unknown 不可压', () => {
    const snap = makeSnap([
      { kind: 'standing', seqs: [1], tokens: 10, standingKey: 'runtime-context:snapshot' },
      { kind: 'user', seqs: [2], tokens: 20 },
      { kind: 'checkpoint', seqs: [3], tokens: 30 },
      { kind: 'user', seqs: [4], tokens: 40, sourceKind: 'strata-nudge' },
      { kind: 'unknown', seqs: [5], tokens: 50 },
      { kind: 'standing', seqs: [6], tokens: 60, standingKey: 'runtime-context:snapshot' },
      { kind: 'checkpoint', seqs: [7], tokens: 70 },
    ]);
    const a = assessSurface(snap, cfg({ preserveRecentBlocks: 0 }));
    const byIndex = a.blocks.map((b) => b.compressible);
    expect(byIndex).toEqual([true, true, true, true, false, false, false]);
    expect(a.blocks.map((b) => b.tier)).toEqual([
      'superseded', 'none', 'none', 'none', 'none', 'hard', 'hard',
    ]);
    expect(a.compressibleTokens).toBe(10 + 20 + 30 + 40);
    expect(a.blocks[3].isNudge).toBe(true);
    expect(a.blocks[1].isNudge).toBe(false);
    // byId 与 blocks 同源
    expect(a.byId.get('b3' as SurfaceBlockId)).toBe(a.blocks[3]);
  });

  it('waitFor 只出现在 soft 块上', () => {
    const snap = makeSnap([
      { kind: 'user', seqs: [1] },
      { kind: 'user', seqs: [2] },
      { kind: 'user', seqs: [3] },
    ]);
    const a = assessSurface(snap, cfg({ preserveRecentBlocks: 2 }));
    expect(a.blocks.map((b) => b.tier)).toEqual(['none', 'soft', 'soft']);
    expect(a.blocks[0].waitFor).toBeUndefined();
    expect(a.blocks[1].waitFor).toBe(1);
    expect(a.blocks[2].waitFor).toBe(2);
  });

  it('singleSeqAssistant：单 seq assistant 为真，多 seq/user 为假', () => {
    const snap = makeSnap([
      { kind: 'assistant', seqs: [1] },
      { kind: 'assistant', seqs: [2, 3] },
      { kind: 'user', seqs: [4] },
    ]);
    const a = assessSurface(snap, cfg({ preserveRecentBlocks: 0 }));
    expect(a.blocks.map((b) => b.singleSeqAssistant)).toEqual([true, false, false]);
  });

  it('pairBefore/pairAfter：镜像域事实（assistant 整块两侧平衡、无主块起点不平衡）', () => {
    const snap = makeSnap([
      { kind: 'assistant', seqs: [2, 3] },
      { kind: 'unknown', seqs: [4] },
      { kind: 'user', seqs: [5] },
    ]);
    const a = assessSurface(snap, cfg({ preserveRecentBlocks: 0 }));
    expect(a.blocks[0].pairBefore).toBe(true);
    expect(a.blocks[0].pairAfter).toBe(true);
    expect(a.blocks[1].pairBefore).toBe(false); // unknown 无主代理信号
    expect(a.blocks[2].pairBefore).toBe(true);
  });

  it('重复 seq：ambiguous 置位、pair* 按 false 处理且不抛错', () => {
    const snap = makeSnap([
      { kind: 'user', seqs: [9] },
      { kind: 'user', seqs: [9] },
      { kind: 'user', seqs: [10] },
    ]);
    const a = assessSurface(snap, cfg({ preserveRecentBlocks: 0 }));
    expect(a.blocks.map((b) => b.ambiguous)).toEqual([true, true, false]);
    expect(a.blocks[0].pairBefore).toBe(false);
    expect(a.blocks[0].pairAfter).toBe(false);
    expect(a.blocks[2].pairBefore).toBe(true);
  });
});

describe('A 层叶子约束（import 图）', () => {
  it('assessment.ts 不 import gates/render', () => {
    const cwd = (globalThis as { process?: { cwd(): string } }).process?.cwd() ?? '.';
    const content = readFileSync(join(cwd, 'src/core/assessment.ts'), 'utf8');
    const modules = [...content.matchAll(/^[ \t]*import\b[^;]*?from[ \t]*['"]([^'"]+)['"]/gm)].map((m) => m[1]);
    expect(modules.length).toBeGreaterThan(0);
    expect(modules.some((m) => m.endsWith('gates.js') || m.endsWith('render.js'))).toBe(false);
  });
});

describe('退休块评估（P2 §7.1：retired 事实 + compressible 收紧）', () => {
  it('退休检查点 retired===true 且 compressible===false（含最新检查点亦然之外的普通检查点恒 false 事实）', () => {
    const snap = makeSnap([
      { kind: 'user', seqs: [1], tokens: 10 },
      { kind: 'checkpoint', seqs: [2], tokens: 20, retired: true },
      { kind: 'checkpoint', seqs: [3], tokens: 30 },
      { kind: 'user', seqs: [4], tokens: 40 },
      { kind: 'checkpoint', seqs: [5], tokens: 50 },
    ]);
    const a = assessSurface(snap, cfg({ preserveRecentBlocks: 0 }));
    expect(a.blocks.map((b) => b.retired)).toEqual([false, true, false, false, false]);
    // b1 退休不可压；b2 普通旧检查点可压；b4 最新检查点硬保护不可压（既有口径不变）
    expect(a.blocks.map((b) => b.compressible)).toEqual([true, false, true, true, false]);
    // compressibleTokens 只计非退休可压量：10 + 30 + 40（指针 20 不计）
    expect(a.compressibleTokens).toBe(80);
  });

  it('最新检查点为退休指针：retired===true、tier 仍 hard、compressible===false（双事实并存，桶记账归 planner）', () => {
    const snap = makeSnap([
      { kind: 'user', seqs: [1], tokens: 10 },
      { kind: 'checkpoint', seqs: [2], tokens: 20, retired: true },
    ]);
    const a = assessSurface(snap, cfg({ preserveRecentBlocks: 0 }));
    expect(a.blocks[1].retired).toBe(true);
    expect(a.blocks[1].tier).toBe('hard');
    expect(a.blocks[1].compressible).toBe(false);
    expect(a.compressibleTokens).toBe(10);
  });
});
