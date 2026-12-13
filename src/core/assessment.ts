/**
 * 层 A：共享块级判据（P1 设计 §3/§4.1）。
 *
 * 单一口径：保护分级（`classifyProtection`/`computeProtectedBlocks`，原在
 * render.ts）、配对助手（原在 gates.ts）、逐块事实（`assessSurface`）全部
 * 收在这一叶子模块——不 import gates/render（import 图由
 * `tests/core/assessment.test.ts` 锁死）。render 从这里取 tiers 渲染，
 * gates 从这里取 tiers 与配对助手，候选规划（candidates.ts）从这里取
 * 逐块事实；任何反向 import 都是缺陷。
 *
 * `classifyProtection` 的判定逻辑自 render.ts 原样迁入（不变量 A2：对同一
 * 快照逐位相同，由保护分级既有测试矩阵对拍锁定）。
 */
import type { PluginConfig } from '../config.js';
import { policyFor } from './standing-policy.js';
import type { LockState, Snapshot, SurfaceBlock, SurfaceBlockId } from './types.js';

/** 插件自己提醒块的 sourceKind 字面（与 host/sources.ts 的 STRATA_NUDGE_SOURCE 同值）。 */
export const STRATA_NUDGE_SOURCE_KIND = 'strata-nudge';

/**
 * G5 保护分级（2026-12-12 块引用身份化设计 B3 + standing 分级设计 §4.4）：
 * 硬（`protect-all` standing / `latest-only` 键的最新块 / 最新检查点，`force`
 * 不可越）与软（最近 K 个非检查点非 standing 块，`force` 可越）。
 */
export interface ProtectionTiers {
  /** 硬保护：`protect-all` 键的 standing 块 + 各 `latest-only` 键的表面最新块 + 最新检查点；`force` 无法越过。 */
  hard: ReadonlySet<SurfaceBlockId>;
  /** 软保护：最近 `preserveRecentBlocks` 个非检查点、非 standing 块。 */
  soft: ReadonlySet<SurfaceBlockId>;
  /**
   * 被取代的 standing 块（`latest-only` 键的非最新块，standing 分级设计 §4.5）：
   * 既不在 `hard` 也不占 `soft` 名额——属**无保护**可压块，观测面单列一级标记。
   * 不进 `computeProtectedBlocks`（union 面仍是 hard ∪ soft）。
   */
  superseded: ReadonlySet<SurfaceBlockId>;
  /**
   * 软保护块还需新增多少个非检查点块才能脱离尾区（拒绝消息里的可执行等待量）。
   * 块在非检查点序列中从末尾数的排名为 rank、序列长为 C、保留数为 K 时，
   * 保护条件是 rank ≤ K；新增 N 个块后 rank+N > K 才解除，故
   * `waitFor = max(0, K − rank + 1)`。硬保护块不在表内。
   */
  waitFor: ReadonlyMap<SurfaceBlockId, number>;
}

export function classifyProtection(snapshot: Snapshot, config: PluginConfig): ProtectionTiers {
  const hard = new Set<SurfaceBlockId>();
  const soft = new Set<SurfaceBlockId>();
  const waitFor = new Map<SurfaceBlockId, number>();
  const superseded = new Set<SurfaceBlockId>();
  // 硬保护之一：最新检查点（surface 序最后一个）。
  for (let i = snapshot.surfaceBlocks.length - 1; i >= 0; i--) {
    if (snapshot.surfaceBlocks[i].kind === 'checkpoint') {
      hard.add(snapshot.surfaceBlocks[i].id);
      break;
    }
  }
  // 硬保护之二：standing 块按 key 分级（standing 分级设计 §4.4）。
  // `latest-only` 键（登记表里已证实「producer 只认表面最新一份」的键）只保
  // surface 序最后一块；其余键（含表外、含 `:unknown`、含缺键）全部恒保。
  //
  // 前提与引理（同 §4.3.6，勿删）：
  // 1) `segmentNodes` 对 standing 节点一律每节点自成一块，故 standing 块恒单节点、
  //    块键良定义（`buildSnapshot` 取块内首节点键）；
  // 2) append 单调 + replace 为保序连续 span ⇒ surface 上 standing 块的相对顺序
  //    恒等于 seq 序，故「surface 序最后一块」与 producer 的「seq 最大且可见」等价。
  //    若未来允许 standing 合块，须改为「块内键全等才按 latest-only 判，否则全保」。
  // 判定不缓存：每次调用按当次快照现算（压缩后块号漂移，缓存即错）。
  const lastByKey = new Map<string, SurfaceBlockId>();
  for (const block of snapshot.surfaceBlocks) {
    if (block.kind === 'standing' && block.standingKey !== undefined) {
      lastByKey.set(block.standingKey, block.id);
    }
  }
  for (const block of snapshot.surfaceBlocks) {
    if (block.kind !== 'standing') continue;
    const key = block.standingKey;
    if (key !== undefined && policyFor(key) === 'latest-only') {
      if (lastByKey.get(key) === block.id) hard.add(block.id);
      else superseded.add(block.id); // 被取代：可压，观测面单列第四级标记（§4.5）
    } else {
      hard.add(block.id); // protect-all：表外 key、未验证 form、缺键一律恒保（fail-closed）
    }
  }
  // 软保护：非检查点、非 standing 序列的最后 K 个（检查点与 standing 不占名额，
  // 被取代的 standing 旧块亦不占——它不属该序列）。
  const k = config.preserveRecentBlocks;
  if (k > 0) {
    const sequence = snapshot.surfaceBlocks.filter((b) => b.kind !== 'checkpoint' && b.kind !== 'standing');
    const total = sequence.length;
    sequence.forEach((block, index) => {
      const rank = total - index; // 从末尾数、1-based
      if (rank <= k) {
        soft.add(block.id);
        waitFor.set(block.id, Math.max(0, k - rank + 1));
      }
    });
  }
  return { hard, soft, waitFor, superseded };
}

/** G5 保护集（调用面兼容）：`classifyProtection` 的 hard ∪ soft。 */
export function computeProtectedBlocks(
  snapshot: Snapshot,
  config: PluginConfig,
): Set<SurfaceBlockId> {
  const { hard, soft } = classifyProtection(snapshot, config);
  const protectedIds = new Set<SurfaceBlockId>(hard);
  for (const id of soft) protectedIds.add(id);
  return protectedIds;
}

// ---------------------------------------------------------------------------
// G1 配对视图助手（自 gates.ts 迁入，P1 §4.1）：`toolPairingBalanced*` 是
// Snapshot 块表数据面上的近似镜像，仅在假设域内与宿主累计计数语义等价——
// 盲区登记见 gates.ts 文件头（镜像域登记）。派生规则：assistant 块
// seq[0]=caller、seq[1..]=其 tool-result，unknown 块 seq 为无主代理信号。
// 重复 seq 无法唯一定义边缘，同样抛错——由 G1 捕获映射，不外泄。
// ---------------------------------------------------------------------------

export interface PairingEntry {
  seq: number;
  offset: number;
  kind: string;
  blockSeqCount: number;
}

export function uniquePairingEntry(seq: number, blocks: readonly SurfaceBlock[]): PairingEntry {
  const hits: PairingEntry[] = [];
  for (const block of blocks) {
    block.seqs.forEach((s, offset) => {
      if (s === seq) {
        hits.push({ seq, offset, kind: block.kind, blockSeqCount: block.seqs.length });
      }
    });
  }
  if (hits.length !== 1) {
    throw new Error(`seq ${seq} not on surface (expected exactly one occurrence, found ${hits.length})`);
  }
  return hits[0];
}

/**
 * 区间起点编辑是否配对平衡（假设域内）：起点 seq 是 tool-result（assistant
 * 块内非首 seq，其 caller 在起点之前）或无主代理信号（unknown 块）时不平衡。
 * 跨块 open-call 污染不检：前块 call 未答时宿主判 false、本镜像恒 true（盲区 4）。
 */
export function toolPairingBalancedBefore(seq: number, blocks: readonly SurfaceBlock[]): boolean {
  const e = uniquePairingEntry(seq, blocks);
  if (e.kind === 'assistant' && e.offset > 0) return false;
  if (e.kind === 'unknown') return false;
  return true;
}

/**
 * 区间终点是否配对平衡（假设域内）：终点 seq 是 caller（assistant 块首 seq）
 * 且同块其后还有 tool-result seq 时不平衡（结果落在终点之后）。单 seq
 * assistant 块（blockSeqCount===1）镜像返回 true——与宿主分歧：宿主按在途
 * call 计数判 false，本镜像无 call 计数、仅对已闭合配对成立（盲区 1、2；
 * 现行行为由直测锁定，文件头登记根治议题）。
 */
export function toolPairingBalancedAfter(seq: number, blocks: readonly SurfaceBlock[]): boolean {
  const e = uniquePairingEntry(seq, blocks);
  if (e.kind === 'assistant' && e.offset === 0 && e.blockSeqCount > 1) return false;
  return true;
}

// ---------------------------------------------------------------------------
// 逐块事实（P1 §4.1）：保护分级 + 可压性 + 配对边界事实 + 候选保守化事实。
// ---------------------------------------------------------------------------

export type BlockProtectionTier = 'hard' | 'soft' | 'superseded' | 'none';

export interface BlockAssessment {
  block: SurfaceBlock;
  tier: BlockProtectionTier;
  /** 仅 soft：还需新增几个非检查点块才解除（沿用现公式）。 */
  waitFor?: number;
  /**
   * 退休指针块（P2 §7.1）：块 `retired` 为真。退休块恒不可压——再圈进压缩只会
   * 产生「指针的指针」；`compressibleTokens` 随之只计非退休量（P1 BelowFloor
   * 三源文案以此总量为真值，口径与本式一致，见 candidates.ts 同步登记）。
   */
  retired: boolean;
  /** 非 hard、非 soft、kind !== 'unknown'、非 retired（与 render 汇总口径一致，P2 收紧）。 */
  compressible: boolean;
  /** 以本块首 seq 为区间起点是否配对平衡（镜像域内对候选首块恒 true，见 §4.1 镜像域登记）。 */
  pairBefore: boolean;
  /** 以本块末 seq 为区间终点是否配对平衡（镜像域内对候选末块恒 true）。 */
  pairAfter: boolean;
  /** 本块是单 seq 的 assistant 块（宿主配对语义盲区，候选终点保守排除）。 */
  singleSeqAssistant: boolean;
  /** 本块是插件自己的提醒（sourceKind === 'strata-nudge'）。 */
  isNudge: boolean;
  /** 本块任一 seq 在 surface 上出现次数不为恰一次（G1 助手抛错域）。 */
  ambiguous: boolean;
}

export interface SurfaceAssessment {
  tiers: ProtectionTiers;
  blocks: readonly BlockAssessment[];
  byId: ReadonlyMap<SurfaceBlockId, BlockAssessment>;
  /** 可压块 token 总和（观测/日志用，不参与判定）。 */
  compressibleTokens: number;
  /**
   * 源快照只读引用（P1 阶段 2 扩展）：候选自校验（assessRangeShape）与锁阻断
   * 派生都以它为据；planner 签名不带快照入参，评估结果即其持有者。
   */
  snapshot: Snapshot;
  /** 快照锁状态透传（blocked 派生用）。 */
  lock: LockState;
}

/** 一次评估：纯函数，只读快照。重复/缺失 seq 不抛错——置 ambiguous 并按 false 处理配对事实。 */
export function assessSurface(snapshot: Snapshot, config: PluginConfig): SurfaceAssessment {
  const tiers = classifyProtection(snapshot, config);
  const seqCounts = new Map<number, number>();
  for (const block of snapshot.surfaceBlocks) {
    for (const s of block.seqs) seqCounts.set(s, (seqCounts.get(s) ?? 0) + 1);
  }
  const pairing = (fn: (seq: number, blocks: readonly SurfaceBlock[]) => boolean, seq: number | undefined): boolean => {
    if (seq === undefined) return false;
    try {
      return fn(seq, snapshot.surfaceBlocks);
    } catch {
      return false;
    }
  };
  const blocks: BlockAssessment[] = snapshot.surfaceBlocks.map((block) => {
    const tier: BlockProtectionTier = tiers.hard.has(block.id)
      ? 'hard'
      : tiers.soft.has(block.id)
        ? 'soft'
        : tiers.superseded.has(block.id)
          ? 'superseded'
          : 'none';
    const firstSeq = block.seqs[0];
    const lastSeq = block.seqs[block.seqs.length - 1];
    const waitFor = tier === 'soft' ? tiers.waitFor.get(block.id) : undefined;
    return {
      block,
      tier,
      ...(waitFor !== undefined ? { waitFor } : {}),
      retired: block.retired === true,
      compressible: tier !== 'hard' && tier !== 'soft' && block.kind !== 'unknown' && block.retired !== true,
      pairBefore: pairing(toolPairingBalancedBefore, firstSeq),
      pairAfter: pairing(toolPairingBalancedAfter, lastSeq),
      singleSeqAssistant: block.kind === 'assistant' && block.seqs.length === 1,
      isNudge: block.sourceKind === STRATA_NUDGE_SOURCE_KIND,
      ambiguous: block.seqs.some((s) => (seqCounts.get(s) ?? 0) !== 1),
    };
  });
  const byId = new Map<SurfaceBlockId, BlockAssessment>(blocks.map((b) => [b.block.id, b]));
  const compressibleTokens = blocks.reduce((sum, b) => (b.compressible ? sum + b.block.tokens : sum), 0);
  return { tiers, blocks, byId, compressibleTokens, snapshot, lock: snapshot.lock };
}
