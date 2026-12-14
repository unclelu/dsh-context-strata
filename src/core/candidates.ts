/**
 * 层 B：候选规划（P1 设计 §5）。
 *
 * `planCandidates(assessment, config)`：把 surface 上的最大连续可压段做成
 * 「已通过门形状校验的区间清单」——提醒的是区间而不是块库存（§3 关键决定）。
 * 每段依次过：终点保守化（剔单 seq assistant 尾块）→ 单候选下限
 * （`minCandidateTokens`，B9）→ 首/末块 ambiguous 丢弃 → `assessRangeShape`
 * 自校验（清单 ⊆ 过门集合，不变量 P1）；被拒段按原因计入 excluded 桶。
 * 数量超 `MAX_LISTED_CANDIDATES` 按 surface 序取前 N（稳定轮换，不按大小截断）。
 *
 * 纯函数：只读 assessment 与 config，不读时钟/随机数/宿主面（不变量 P4）。
 * `bestEffort` 为全部极大段（过滤下限之前、终点保守化之后）的 tokens argmax，
 * 供紧急档使用（P7）；与 listed 截断无关。
 */
import { resolveTokenFloor, type PluginConfig } from '../config.js';
import {
  assessRangeShape,
  type RangeShapeInput,
} from './gates.js';
import type { BlockAssessment, SurfaceAssessment } from './assessment.js';
import type { SurfaceBlockId } from './types.js';
import { summaryFloorChars } from './types.js';

/** 提醒清单最多列出的候选数（P1 §5.1）。保留 8 的依据见台账源码核查裁决。 */
export const MAX_LISTED_CANDIDATES = 8;

/**
 * 检查点处置建议门槛（P2 决策点引导设计 §5 L1，独立常量、不复用
 * `minCandidateTokens`——后者是单区间 tokens 下限、量纲不同，且用户调大它
 * 防碎片时建议会静默消失）。依据：退休指针基文本恒在（lifecycle.ts），门槛
 * 保证净省量级为正；rewrite 500 按已登记样本分布（167–733）折中（裁决 2）。
 */
export const RETIRE_SUGGEST_MIN_TOKENS = 300;
export const REWRITE_SUGGEST_MIN_TOKENS = 500;

/** 建议列举上限（retire 集）；余数计 retireOverflow。 */
export const MAX_SUGGESTED_RETIRE = 3;

export interface CheckpointSuggestion {
  blockId: SurfaceBlockId;
  tokens: number;
}

export interface LifecycleSuggestions {
  retire: CheckpointSuggestion[];
  retireOverflow: number;
  rewrite: CheckpointSuggestion[];
}

/** 排除计数行：块数 + tokens（行文展示与下限对照用）。 */
export interface CountTokens {
  count: number;
  tokens: number;
}

export interface CandidateRange {
  fromId: SurfaceBlockId;
  toId: SurfaceBlockId;
  fromIndex: number;
  toIndex: number;
  /** surface 序块号集合。 */
  blockIds: readonly SurfaceBlockId[];
  tokens: number;
  /** 组成按块种类聚合（tokens）；提醒块单列 nudge 桶。 */
  composition: {
    assistant: number;
    user: number;
    developer: number;
    checkpoint: number;
    standing: number;
    nudge: number;
  };
  /** 只认真实用户消息（isNudge 不算，P5）。 */
  containsUser: boolean;
  checkpointCount: number;
  /** = summaryFloorChars(tokens)，与 G6 同源（逐候选，§6.3）。 */
  summaryFloorChars: number;
}

export interface CandidatePlan {
  /** 全部入选候选（≥ 下限且过自校验），surface 序（旧→新）。 */
  ranges: CandidateRange[];
  /** 受 MAX_LISTED_CANDIDATES 截断后的展示集（surface 序前 N）。 */
  listed: CandidateRange[];
  /** ranges 中未列出的个数（cap 提示用）。 */
  overflowCount: number;
  /** 全部极大段（过滤下限之前）tokens 最大者；无段时 undefined（紧急档用）。 */
  bestEffort?: CandidateRange;
  /** listed 之和（B2 判定输入，§6.2）。 */
  totalTokens: number;
  totalCount: number;
  /** 评估口径可压总量（assessment.compressibleTokens）：BelowFloor 三源文案真值。 */
  compressibleTokens: number;
  excluded: {
    hard: CountTokens;
    soft: CountTokens;
    unknown: CountTokens;
    /** 退休指针块（P2 §7.1）：单桶记账——最新检查点为退休指针时只入此桶不入 hard。 */
    retired: CountTokens;
    small: CountTokens;
    terminal: CountTokens;
    ambiguous: CountTokens;
    /** 自校验失败等兜底，正常情况下恒零（缺陷信号，测试锁定）。 */
    other: CountTokens;
    /** 软保护块 waitFor 的最小..最大区间（展示「再等 1..3 个块」）。 */
    softWait?: { min: number; max: number };
  };
  /** 快照级阻断（G4 锁；active 优先于 orphan，与 G4 detail 同序）。候选仍照算。 */
  blocked?: 'locked' | 'orphan';
  /** 检查点处置建议（P2 §5 L1，与候选同批派生；锁阻断时照常派生，动作待锁释放）。 */
  lifecycleSuggestions: LifecycleSuggestions;
}

/**
 * 派生检查点处置建议（P2 设计 §5 L1）：纯函数，规划与 status 路径共用同一份。
 * latest = surface 序最后一个 checkpoint 块（含退休指针本身，与
 * classifyProtection/lifecycle/render 三处既有口径一致），以 id 主判据派生：
 * 非最新未退休块且 tokens ≥ RETIRE 门槛 → retire 集（降序、同值 surface 序、
 * 上限 3）；最新块未退休且 tokens ≥ REWRITE 门槛 → rewrite 集（至多 1）。
 * 两集均排除 ambiguous（AMBIGUOUS_TARGET 防误导）。本建议是引导收窄、
 * 不是资格限制：lifecycle 放行 retire 最新/rewrite 非最新，实施不得据此加门。
 * config 入参仅为与 planCandidates 对称（门槛已独立常量化，当前不读）。
 */
export function deriveSuggestions(
  assessment: SurfaceAssessment,
  _config?: PluginConfig,
): LifecycleSuggestions {
  const checkpoints = assessment.blocks.filter((a) => a.block.kind === 'checkpoint');
  const latestId = checkpoints.length > 0
    ? checkpoints[checkpoints.length - 1].block.id
    : undefined;
  const retireCandidates = checkpoints
    .map((a, index) => ({ a, index }))
    .filter(({ a }) => !a.retired
      && !a.ambiguous
      && a.block.id !== latestId
      && a.block.tokens >= RETIRE_SUGGEST_MIN_TOKENS)
    .sort((x, y) => (y.a.block.tokens - x.a.block.tokens) || (x.index - y.index))
    .map(({ a }) => ({ blockId: a.block.id, tokens: a.block.tokens }));
  const retire = retireCandidates.slice(0, MAX_SUGGESTED_RETIRE);
  const latest = latestId !== undefined ? assessment.byId.get(latestId) : undefined;
  const rewrite: CheckpointSuggestion[] = latest !== undefined
    && !latest.retired
    && !latest.ambiguous
    && latest.block.tokens >= REWRITE_SUGGEST_MIN_TOKENS
    ? [{ blockId: latest.block.id, tokens: latest.block.tokens }]
    : [];
  return {
    retire,
    retireOverflow: Math.max(0, retireCandidates.length - retire.length),
    rewrite,
  };
}

function emptyCount(): CountTokens {
  return { count: 0, tokens: 0 };
}

function addCount(into: CountTokens, blocks: readonly BlockAssessment[]): void {
  into.count += blocks.length;
  into.tokens += blocks.reduce((sum, b) => sum + b.block.tokens, 0);
}

function toCandidateRange(segment: readonly BlockAssessment[], fromIndex: number): CandidateRange {
  const blocks = segment.map((b) => b.block);
  const tokens = blocks.reduce((sum, b) => sum + b.tokens, 0);
  const composition = { assistant: 0, user: 0, developer: 0, checkpoint: 0, standing: 0, nudge: 0 };
  let containsUser = false;
  let checkpointCount = 0;
  for (const a of segment) {
    const b = a.block;
    if (a.isNudge) {
      composition.nudge += b.tokens;
      continue;
    }
    switch (b.kind) {
      case 'assistant': composition.assistant += b.tokens; break;
      case 'user': composition.user += b.tokens; containsUser = true; break;
      case 'developer': composition.developer += b.tokens; break;
      case 'checkpoint': composition.checkpoint += b.tokens; checkpointCount += 1; break;
      case 'standing': composition.standing += b.tokens; break;
      default: break; // unknown/system 不可能在可压段内（system 由自校验兜底）
    }
  }
  return {
    fromId: blocks[0].id,
    toId: blocks[blocks.length - 1].id,
    fromIndex,
    toIndex: fromIndex + blocks.length - 1,
    blockIds: blocks.map((b) => b.id),
    tokens,
    composition,
    containsUser,
    checkpointCount,
    summaryFloorChars: summaryFloorChars(tokens),
  };
}

/**
 * 候选规划（§5.1 算法）：一次扫描产出全部极大段，再逐段过四道工序。
 * 锁阻断不挡规划（候选照算供说明「锁定释放后可用」），只置 `blocked`。
 */
export function planCandidates(assessment: SurfaceAssessment, config: PluginConfig): CandidatePlan {
  const minCandidateTokens = resolveTokenFloor(config, 'minCandidateTokens');
  const excluded: CandidatePlan['excluded'] = {
    hard: emptyCount(),
    soft: emptyCount(),
    unknown: emptyCount(),
    retired: emptyCount(),
    small: emptyCount(),
    terminal: emptyCount(),
    ambiguous: emptyCount(),
    other: emptyCount(),
  };
  // 硬/软/unknown/退休块逐块入排除桶（段切分点）。P2 单桶记账：先退休桶、
  // 后硬桶——最新检查点为退休指针时（tier==='hard' 且 retired）只入 retired
  // 桶，避免双记（spec §7.1，用例锁定）。
  for (const a of assessment.blocks) {
    if (a.retired) addCount(excluded.retired, [a]);
    else if (a.tier === 'hard') addCount(excluded.hard, [a]);
    else if (a.tier === 'soft') addCount(excluded.soft, [a]);
    else if (a.block.kind === 'unknown') addCount(excluded.unknown, [a]);
  }
  const softWaits = assessment.blocks
    .filter((a) => a.tier === 'soft' && a.waitFor !== undefined)
    .map((a) => a.waitFor as number);
  if (softWaits.length > 0) {
    excluded.softWait = { min: Math.min(...softWaits), max: Math.max(...softWaits) };
  }

  // 极大段扫描：可压块连续成段；index 记录段首在 surface 中的位置（fromIndex）。
  interface RawSegment {
    blocks: BlockAssessment[];
    fromIndex: number;
  }
  const rawSegments: RawSegment[] = [];
  let run: BlockAssessment[] = [];
  let runStart = 0;
  const flush = (): void => {
    if (run.length > 0) rawSegments.push({ blocks: run, fromIndex: runStart });
    run = [];
  };
  assessment.blocks.forEach((a, index) => {
    if (!a.compressible) {
      flush();
      return;
    }
    if (run.length === 0) runStart = index;
    run.push(a);
  });
  flush();

  const ranges: CandidateRange[] = [];
  let bestEffort: CandidateRange | undefined;
  for (const seg of rawSegments) {
    // 终点保守化（§5.1 第 2 步，用户拍板）：末块单 seq assistant 逐块剔除。
    const blocks = [...seg.blocks];
    while (blocks.length > 0 && blocks[blocks.length - 1].singleSeqAssistant) {
      const cut = blocks.pop() as BlockAssessment;
      addCount(excluded.terminal, [cut]);
    }
    if (blocks.length === 0) continue;
    const candidate = toCandidateRange(blocks, seg.fromIndex);
    if (bestEffort === undefined || candidate.tokens > bestEffort.tokens) {
      bestEffort = candidate;
    }
    // 单候选下限（B9）：低于之进碎块桶。
    if (candidate.tokens < minCandidateTokens) {
      addCount(excluded.small, blocks);
      continue;
    }
    // 首/末块 ambiguous（重复 seq 域）：整段丢弃（§5.1 第 5 步）。
    const first = blocks[0];
    const last = blocks[blocks.length - 1];
    if (first.ambiguous || last.ambiguous) {
      addCount(excluded.ambiguous, blocks);
      continue;
    }
    // 自校验：候选必须过形状域七门（不变量 P1：清单 ⊆ 过门集合）。
    const shapeInput: RangeShapeInput = { fromBlock: candidate.fromId, toBlock: candidate.toId };
    const shape = assessRangeShape(assessment.snapshot, config, shapeInput, { assessment });
    if (!shape.ok) {
      addCount(excluded.other, blocks);
      continue;
    }
    ranges.push(candidate);
  }

  const listed = ranges.slice(0, MAX_LISTED_CANDIDATES);
  const totalTokens = listed.reduce((sum, r) => sum + r.tokens, 0);
  const lock = assessment.lock;
  const blocked = lock.active !== undefined
    ? 'locked'
    : lock.orphanStart !== undefined
      ? 'orphan'
      : undefined;
  return {
    ranges,
    listed,
    overflowCount: ranges.length - listed.length,
    ...(bestEffort !== undefined ? { bestEffort } : {}),
    totalTokens,
    totalCount: listed.length,
    compressibleTokens: assessment.compressibleTokens,
    excluded,
    ...(blocked !== undefined ? { blocked } : {}),
    lifecycleSuggestions: deriveSuggestions(assessment, config),
  };
}
