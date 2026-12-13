/**
 * 校验门管线 G1–G9（设计 §8.5、§4.3；Task 7）。
 *
 * 注册表驱动：`GATES` 有序数组即管线，新增门只注册 + 补正反用例，编排层
 * （runGates / 工具入口）不改。每门只读传入的不可变 `Snapshot`（不读 log、
 * 不调宿主计量），无副作用；失败一律结构化 `GateResult` 越界（§4.1 规则 3）。
 * 整批语义在 runGates：任一区间任一门失败 → 整批 `ok:false`，failures 按
 * rangeIndex 聚合、单区间多门失败全报（不短路首错），顺序为区间序 × 门序。
 *
 * 警告通道定案（Task 7）：G6「摘要长于源文本只警告」走独立 `warnings`
 * 数组（`GateWarning {rangeIndex, gate, code, detail}`），与 failures 完全
 * 分离、永不阻断；整批失败时 warnings 仍照常返回供回执呈现。
 * `runGates` 返回形状 = `{ok:true, warnings} | {ok:false, failures, warnings}`
 * （brief 的 `{ok:true}` 因警告通道需要而扩展此字段，特此登记）。
 *
 * 错误码全表（Task 7 定死，controller 据此回填设计 §8.5）见设计 §8.5。
 * retryable 口径：true = 同一份快照上改正入参（区间/摘要）或等锁释放即可
 * 重试成功；false = 快照/会话状态本身阻断（orphan 待宿主清理、unknown 形态
 * 不支持、配对不可检、受保护头节点不变量被破坏）。
 *
 * 关键定案登记：
 * - G1 配对视图（假设域登记，复审 I-1）：纯核心零宿主 import（§4.1），本文件的
 *   `toolPairingBalancedBefore/After` 是 Snapshot 块表数据面上的近似镜像，仅在
 *   假设域内与宿主累计计数语义等价：每个 assistant 块 calls==results 且配对已
 *   闭合（单 caller 对其后全部 results）。宿主平衡为累计计数 fold
 *   （calls−results，任意位置在途未答即不平衡、负计数抛错），而 Snapshot 丢失
 *   逐 seq tool-call 计数，故以下 4 类盲区镜像放行、宿主拒绝/抛错：(1) 单 seq
 *   assistant 块（call 未答、其后非 result）After 镜像 true、宿主 false——
 *   「块对齐结构性安全」只对已闭合配对成立，preserveRecentBlocks=0 时 G5 也不
 *   兜底；(2) calls>results 被构建器同块吸收（如 2 calls 1 result）末 seq 镜像
 *   true、宿主 false；(3) results>calls（如纯文本 assistant 后跟 2 个 result）
 *   宿主 fold 负计数抛错，镜像放行且 G7/G9 亦不检（同块 kind=assistant）；
 *   (4) 跨块 open-call 污染（前块 call 未答）宿主 Before(后块首 seq)=false，
 *   镜像恒 true。配对视图派生规则：assistant 块 seq[0]=caller、seq[1..]=其
 *   tool-result，unknown 块为无主代理信号（见下）。§8.5 G1 明文范围——seq 不在
 *   surface（或重复出现不可唯一定义边缘）时助手抛错、门内捕获映射为
 *   `PAIRING_CHECK_FAILED` 不外泄——仍忠实实现。统一根治议题：Snapshot 保留逐
 *   seq nodeKind／tool-call 计数（types/snapshot 变更），同时根治本盲区、G7/G9
 *   代理判别与 G1+G7+G9 同根多码（M-5）。
 * - G7/G9 与 unknown 代理（Task 4 I1 信号保真定案的下游消费）：Snapshot
 *   无法区分「无主 tool-result 块」与「真 unknown 节点块」——两者同为
 *   `kind:'unknown'`。但构建器规则给出判别面：tool-result 紧跟 assistant
 *   必被并入 assistant 块，故 unknown 块前一块为 assistant 时必为真
 *   unknown（只报 G9）；前一块非 assistant（或无前块）时作无主 tool-result
 *   代理信号（G7+ G9 双报，fail-closed）。精确区分需 Snapshot 保留逐 seq
 *   节点类别，属类型变更，不在本任务范围（顾虑登记报告）。
 * - G4 消费 Task 4 登记优先级（projection.ts deriveLock 注释）：active 与
 *   orphan 同存时以 active 为主码 `LOCKED`、orphan 附 detail（字面
 *   `(ORPHAN_START)` 随行，复审 M-1）；仅 orphan 时 `ORPHAN_START`。与 adapter
 *   锁门（§4.2）同码同 retryable 口径。共存时 retryable:true 仅指主码忙等待
 *   （等 active 释放后重查）：orphan 残留仍在、届时回 `ORPHAN_START`，Task 8
 *   不得把共存回执当纯 busy 无限重试。G4 按区间逐个报（§8.1 逐区间跑管线），
 *   同锁多区间各报一次。
 * - G5 尾区集合复用 assessment 的 `classifyProtection` 单源（最近 K 个非
 *   检查点非 standing 块 + 最新检查点块 + standing 块按 key 分级：`latest-only`
 *   键只保表面最新一块、表外键全保，standing 分级设计 §4.4），不在门内复制第二
 *   份派生（standing 不占 K；被取代的旧块可压但不得跨过其同键最新块，2026-12-12）。
 * - G6 源量代理与三分判定（§5.3.1）：常数与 `summaryFloorChars` 单源于
 *   `types.ts`（本文件仅 re-export 保既有 import 路径零破坏）。Snapshot 无
 *   原文字符数，只有块 tokens，源字符数以 `tokens×4` 估算（与核心计量
 *   `ceil(len/4)` 互逆；真实链路 tokens 含宿主 framing 开销，代理偏高 →
 *   下限偏严，fail-safe 方向）。下限 `floor = max(50, ceil(源字符×1%))`，
 *   摘要长度取 `trim()` 后字符数；以比值计三分：`< G6_WARNING_RATE (0.65)`
 *   硬拒、警告带内放行并产 `SUMMARY_NEAR_FLOOR`、`≥1` 干净放行；长于源量
 *   严格大于才警告（`SUMMARY_LONGER_THAN_SOURCE`），等于不警告，与近失警告
 *   互斥（先近失）。区间不可解析（G8 主责）时 G6 只判 50 字符绝对下限、
 *   不报警告。
 * - G3/G8 分工：未解析（块号畸形/不存在/重复/空 span）的越界根因单码主归
 *   G8 `STALE_REF`（避免同因双报）；G3 只判已解析区间的 `RANGE_INVERTED`
 *   与区间间 `RANGE_OVERLAP`（重复区间计入重叠，报在后出现的 rangeIndex）。
 * - G2 node0：构建器已把 node0 system 豁免出块表（§5.1），任何块对齐
 *   区间结构性不可能含 node0；门再做防御性检查——手工损坏快照若混入
 *   `kind:'system'` 块（BlockKind 之外）命中即 `PROTECTED_NODE`。
 *   user/developer/checkpoint 显式包含不由本门拒绝（处置归 G5/G9，§8.5 G2）。
 */
import type { PluginConfig } from '../config.js';
import {
  classifyProtection,
  toolPairingBalancedAfter,
  toolPairingBalancedBefore,
  type ProtectionTiers,
  type SurfaceAssessment,
} from './assessment.js';
import { blockIdentity, legalRangeSegments, rangeIdentity } from './identity.js';
import type {
  CompressRangeInput,
  GateResult,
  Snapshot,
  SurfaceBlock,
  SurfaceBlockId,
} from './types.js';
import {
  G6_WARNING_RATE,
  MIN_SUMMARY_CHARS,
  SOURCE_CHARS_PER_TOKEN,
  summaryFloorChars,
} from './types.js';

/** 校验门编号（管线顺序即 §8.5 表序）。 */
export type GateId = 'G1' | 'G2' | 'G3' | 'G4' | 'G5' | 'G6' | 'G7' | 'G8' | 'G9';

/** 一条门失败（runGates 聚合单元）。 */
export interface GateFailure {
  rangeIndex: number;
  gate: GateId;
  result: GateResult;
}

/** 一条门警告（独立通道，永不阻断；Task 7 定案见文件头）。 */
export interface GateWarning {
  rangeIndex: number;
  gate: GateId;
  code: string;
  detail: string;
}

/** runGates 返回：warnings 在成功与失败两侧都携带（可能为空数组）。 */
export type RunGatesResult =
  | { ok: true; warnings: GateWarning[] }
  | { ok: false; failures: GateFailure[]; warnings: GateWarning[] };

/** G6 常数与下限函数单源于 types.ts（§5.3.1）；此处 re-export 保既有 import 路径（`core/gates.js`）零破坏。 */
export { G6_FLOOR_RATE, G6_WARNING_RATE, MIN_SUMMARY_CHARS, SOURCE_CHARS_PER_TOKEN, summaryFloorChars } from './types.js';

/** 单区间解析结果（runGates 预计算后供各门共享，避免逐门重复找块）。 */
export interface RangeResolution {
  fromIndex?: number;
  toIndex?: number;
  /** 两端皆解析成功但 from>to（G3 主责）。 */
  inverted: boolean;
  /** 端点不可解析的原因串（G8 主责，含畸形/不存在/重复/空 span）；可解析时为空。 */
  problems: string[];
  /** 可解析且非 inverted 时的区间块切片（surface 序）；否则空数组（各门跳过块级判定）。 */
  blocks: SurfaceBlock[];
}

/** 单门上下文：只读快照 + 本区间解析 + 全区间解析（G3 跨区间判重叠用）。 */
export interface GateContext {
  snapshot: Snapshot;
  config: PluginConfig;
  ranges: readonly CompressRangeInput[];
  rangeIndex: number;
  range: CompressRangeInput;
  resolution: RangeResolution;
  resolutions: readonly RangeResolution[];
  /** G5 两级保护派生（硬/软/waitFor，单源于 render 的 `classifyProtection`）。 */
  tiers: ProtectionTiers;
}

/** 单门产出（warnings 为草稿，rangeIndex/gate 由 runGates 补齐）。 */
export interface GateOutcome {
  failures: GateResult[];
  warnings: Array<{ code: string; detail: string }>;
}

/** 一道校验门：纯函数式判定，无副作用（§4.3）。 */
export interface Gate {
  id: GateId;
  run: (ctx: GateContext) => GateOutcome;
}

function outcome(
  failures: GateResult[] = [],
  warnings: Array<{ code: string; detail: string }> = [],
): GateOutcome {
  return { failures, warnings };
}

function fail(code: string, detail: string, retryable: boolean): GateResult {
  return { ok: false, code, detail, retryable };
}

const BLOCK_ID_PATTERN = /^b\d+$/;

interface EndpointResolution {
  index?: number;
  problem?: string;
}

function resolveEndpoint(snapshot: Snapshot, id: string, label: 'fromBlock' | 'toBlock'): EndpointResolution {
  if (!BLOCK_ID_PATTERN.test(id)) {
    return { problem: `${label} '${id}' is malformed (expected bN)` };
  }
  const hits: number[] = [];
  snapshot.surfaceBlocks.forEach((b, i) => {
    if (b.id === id) hits.push(i);
  });
  if (hits.length === 0) {
    return { problem: `${label} '${id}' not found in current snapshot` };
  }
  if (hits.length > 1) {
    return { problem: `${label} '${id}' is ambiguous (${hits.length} surface blocks share the id)` };
  }
  const index = hits[0];
  if (snapshot.surfaceBlocks[index].seqs.length === 0) {
    return { problem: `${label} '${id}' has no seqs (no mappable span)` };
  }
  return { index };
}

/**
 * 单区间解析（导出供入口层回执复用同一派生，避免第二份块解析逻辑）：
 * 端点定位、inverted 标记、不可解析原因、可解析时的块切片。
 */
export function resolveRange(snapshot: Snapshot, range: CompressRangeInput): RangeResolution {
  const from = resolveEndpoint(snapshot, range.fromBlock, 'fromBlock');
  const to = resolveEndpoint(snapshot, range.toBlock, 'toBlock');
  const problems = [from.problem, to.problem].filter((p): p is string => p !== undefined);
  const inverted =
    from.index !== undefined && to.index !== undefined && from.index > to.index;
  const blocks =
    from.index !== undefined && to.index !== undefined && !inverted
      ? snapshot.surfaceBlocks.slice(from.index, to.index + 1)
      : [];
  return { fromIndex: from.index, toIndex: to.index, inverted, problems, blocks };
}

/** 新鲜块表紧凑串（G8 拒绝时附在 detail；编排层回执可复用同一格式）。 */
export function formatFreshBlockTable(snapshot: Snapshot): string {
  if (snapshot.surfaceBlocks.length === 0) return '(none)';
  return snapshot.surfaceBlocks.map((b) => `${b.id}:${b.kind}:${b.tokens}tok`).join(' ');
}

// ---------------------------------------------------------------------------
// G1 配对视图助手已迁入层 A（assessment.ts，P1 §4.1）：本文件只消费
// `toolPairingBalancedBefore/After`（近似镜像的假设域与盲区登记见 assessment
// 与文件头）；唯 §8.5 明文的「seq 不在 surface 时抛错」语义由助手忠实实现，
// G1 在此捕获映射，不外泄。
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// G1–G9（顺序即注册表顺序，§8.5）
// ---------------------------------------------------------------------------

const gateG1: Gate = {
  id: 'G1',
  run(ctx) {
    const { blocks } = ctx.resolution;
    if (blocks.length === 0) return outcome(); // 不可解析归 G8、inverted 归 G3
    const first = blocks[0];
    const last = blocks[blocks.length - 1];
    const firstSeq = first.seqs[0];
    const lastSeq = last.seqs[last.seqs.length - 1];
    let before: boolean;
    let after: boolean;
    try {
      before = toolPairingBalancedBefore(firstSeq, ctx.snapshot.surfaceBlocks);
      after = toolPairingBalancedAfter(lastSeq, ctx.snapshot.surfaceBlocks);
    } catch (err) {
      // §8.5 G1：捕获助手抛错映射为结构化拒绝，不外泄异常
      const detail = err instanceof Error ? err.message : String(err);
      return outcome([fail('PAIRING_CHECK_FAILED', `pairing check failed for range ${ctx.rangeIndex}: ${detail}`, false)]);
    }
    const failures: GateResult[] = [];
    if (!before) {
      failures.push(fail(
        'PAIRING_TRUNCATED',
        `range ${ctx.rangeIndex} (${ctx.range.fromBlock}..${ctx.range.toBlock}) starts at seq ${firstSeq} (${first.id}) and truncates assistant/tool-result pairing`,
        true,
      ));
    }
    if (!after) {
      failures.push(fail(
        'PAIRING_TRUNCATED',
        `range ${ctx.rangeIndex} (${ctx.range.fromBlock}..${ctx.range.toBlock}) ends at seq ${lastSeq} (${last.id}) and truncates assistant/tool-result pairing`,
        true,
      ));
    }
    return outcome(failures);
  },
};

const gateG2: Gate = {
  id: 'G2',
  run(ctx) {
    // node0 已由构建器豁免出块表（结构性不可含）；此门防御手工损坏快照：
    // BlockKind 之外的 'system' 块混入块表即命中（运行时字符串判定）。
    const hits = ctx.resolution.blocks.filter((b) => (b.kind as string) === 'system');
    if (hits.length === 0) return outcome();
    return outcome([fail(
      'PROTECTED_NODE',
      `range ${ctx.rangeIndex} includes protected system head node block(s): ${hits.map((b) => b.id).join(', ')}`,
      false,
    )]);
  },
};

const gateG3: Gate = {
  id: 'G3',
  run(ctx) {
    const res = ctx.resolution;
    if (res.inverted) {
      return outcome([fail(
        'RANGE_INVERTED',
        `range ${ctx.rangeIndex} is inverted: fromBlock '${ctx.range.fromBlock}' comes after toBlock '${ctx.range.toBlock}'`,
        true,
      )]);
    }
    if (res.fromIndex === undefined || res.toIndex === undefined) return outcome(); // 越界根因归 G8
    for (let j = 0; j < ctx.rangeIndex; j++) {
      const prev = ctx.resolutions[j];
      if (prev === undefined || prev.fromIndex === undefined || prev.toIndex === undefined || prev.inverted) continue;
      if (res.fromIndex <= prev.toIndex && prev.fromIndex <= res.toIndex) {
        return outcome([fail(
          'RANGE_OVERLAP',
          `range ${ctx.rangeIndex} (${ctx.range.fromBlock}..${ctx.range.toBlock}) overlaps range ${j} (${ctx.ranges[j].fromBlock}..${ctx.ranges[j].toBlock})`,
          true,
        )]);
      }
    }
    return outcome();
  },
};

const gateG4: Gate = {
  id: 'G4',
  run(ctx) {
    // 消费优先级（Task 4 登记）：active 主报 LOCKED，orphan 附 detail；仅 orphan 报 ORPHAN_START
    const { active, orphanStart } = ctx.snapshot.lock;
    if (active !== undefined) {
      let detail = `compaction ${active.compactionId} in flight (seq ${active.seq})`;
      if (orphanStart !== undefined) {
        detail += `; also (ORPHAN_START) orphan compaction start ${orphanStart.compactionId} (seq ${orphanStart.seq})`;
      }
      return outcome([fail('LOCKED', detail, true)]);
    }
    if (orphanStart !== undefined) {
      return outcome([fail(
        'ORPHAN_START',
        `orphan compaction start ${orphanStart.compactionId} (seq ${orphanStart.seq}); refusing new transaction, waiting for host cleanup`,
        false,
      )]);
    }
    return outcome();
  },
};

const gateG5: Gate = {
  id: 'G5',
  run(ctx) {
    const { blocks } = ctx.resolution;
    if (blocks.length === 0) return outcome(); // 不可解析归 G8、inverted 归 G3
    const { hard, soft, waitFor } = ctx.tiers;
    const hardHits = blocks.filter((b) => hard.has(b.id));
    const softHits = blocks.filter((b) => soft.has(b.id));
    if (hardHits.length === 0 && (softHits.length === 0 || ctx.range.force === true)) return outcome();
    // B3.1 四段式：违规块身份 → 合法切分建议 → 分级专属说明。切分建议是纯展示
    // 派生（不参与判定）；全受阻时不给假建议。
    const segments = legalRangeSegments(blocks, (b) => hard.has(b.id) || soft.has(b.id));
    const legal =
      segments.length === 0
        ? '; no legal sub-range inside this range'
        : `; legal sub-ranges: ${segments.join(', ')}`;
    const failures: GateResult[] = [];
    if (hardHits.length > 0) {
      failures.push(fail(
        'HARD_PROTECTED',
        `range ${ctx.rangeIndex} touches hard-protected block(s): ${hardHits.map(blockIdentity).join(', ')}${legal}; hard-protected blocks cannot be forced (latest-only keys' newest block, protect-all standing blocks, and the latest checkpoint)`,
        false,
      ));
    }
    if (softHits.length > 0) {
      const waits = [...new Set(softHits.map((b) => waitFor.get(b.id) ?? 0))].sort((a, b) => a - b);
      const first = waits[0] ?? 0;
      const last = waits[waits.length - 1] ?? first;
      const waitText = first === last ? `${first}` : `${first}..${last}`;
      failures.push(fail(
        'TAIL_PROTECTED',
        `range ${ctx.rangeIndex} touches soft-protected tail block(s): ${softHits.map(blockIdentity).join(', ')}${legal}; needs ${waitText} more non-checkpoint block(s) to leave the tail window, or pass force:true (content leaves the surface; retrieve by hN afterwards)`,
        true,
      ));
    }
    return outcome(failures);
  },
};

const gateG6: Gate = {
  id: 'G6',
  run(ctx) {
    const raw = typeof ctx.range.summary === 'string' ? ctx.range.summary : '';
    const trimmedLen = raw.trim().length;
    const { blocks, problems, inverted } = ctx.resolution;
    const resolvable = blocks.length > 0 && problems.length === 0 && !inverted;
    if (!resolvable) {
      // 不可解析归 G8、inverted 归 G3：此处只判无条件 50 字符绝对下限
      if (trimmedLen < MIN_SUMMARY_CHARS) {
        return outcome([fail(
          'SUMMARY_TOO_SHORT',
          `summary length ${trimmedLen} is below minimum ${MIN_SUMMARY_CHARS}`,
          true,
        )]);
      }
      return outcome();
    }
    const sourceTokens = blocks.reduce((sum, b) => sum + b.tokens, 0);
    const sourceCharsEst = sourceTokens * SOURCE_CHARS_PER_TOKEN;
    const floor = summaryFloorChars(sourceTokens);
    // 硬拒 iff trimmedLen / floor < G6_WARNING_RATE；用交叉乘法整数比较
    // （trimmedLen*1000 < floor*650，等价于 ratio < 0.65）避免浮点边界误差，
    // 如 floor=100 时 64 拒、65 进警告带，floor=50 时 32 拒、33 进警告带。
    const warningNumerator = Math.round(G6_WARNING_RATE * 1000);
    if (trimmedLen * 1000 < floor * warningNumerator) {
      const why = trimmedLen === 0 ? 'summary is empty; ' : '';
      return outcome([fail(
        'SUMMARY_TOO_SHORT',
        `${why}summary length ${trimmedLen} is below minimum ${floor} (max(50, 1% of ~${sourceCharsEst} source chars))`,
        true,
      )]);
    }
    if (trimmedLen < floor) {
      const ratio = trimmedLen / floor;
      return outcome([], [{
        code: 'SUMMARY_NEAR_FLOOR',
        detail: `summary length ${trimmedLen} is near the minimum ${floor} (ratio ${ratio.toFixed(2)} of floor; est. from ${sourceTokens} tokens); accepted with warning`,
      }]);
    }
    if (trimmedLen > sourceCharsEst) {
      return outcome([], [{
        code: 'SUMMARY_LONGER_THAN_SOURCE',
        detail: `summary length ${trimmedLen} exceeds source size ~${sourceCharsEst} chars (est. from ${sourceTokens} tokens x${SOURCE_CHARS_PER_TOKEN}); accepted with warning`,
      }]);
    }
    return outcome();
  },
};

const gateG7: Gate = {
  id: 'G7',
  run(ctx) {
    // 无主 tool-result 代理判定（见文件头）：unknown 块前一块为 assistant 时
    // 必非 tool-result（会被构建器并入 assistant 块），不报；其余 unknown 块报。
    const hits: string[] = [];
    const fromIndex = ctx.resolution.fromIndex ?? 0;
    ctx.resolution.blocks.forEach((block, offset) => {
      if (block.kind !== 'unknown') return;
      const prev = ctx.snapshot.surfaceBlocks[fromIndex + offset - 1];
      if (prev !== undefined && prev.kind === 'assistant') return;
      hits.push(block.id);
    });
    if (hits.length === 0) return outcome();
    return outcome([fail(
      'ORPHAN_TOOL_RESULT',
      `range ${ctx.rangeIndex} contains orphan tool-result block(s) without an in-range call: ${hits.join(', ')}`,
      true,
    )]);
  },
};

const gateG8: Gate = {
  id: 'G8',
  run(ctx) {
    const { problems, blocks, inverted } = ctx.resolution;
    if (problems.length > 0) {
      return outcome([fail(
        'STALE_REF',
        `stale surface block reference in range ${ctx.rangeIndex}: ${problems.join('; ')}; fresh surface blocks: ${formatFreshBlockTable(ctx.snapshot)}`,
        true,
      )]);
    }
    // B2 身份校验：模型附带的「必须落在此范围内」的 seq 与解析结果不符 → 拒，
    // 并回显实际解析出的块身份（这是唯一能让模型发现自己记错块号的通道）。
    // 2026-12-13：断言句改说「不是任一解析块的节点 seq」——旧文案
    // `is not inside b6..b29(seq 43..161, …)` 把被拒的 seq 圈进了自称的范围里，
    // 而块内节点集合是稀疏的（中间夹 tool/call、step/*、job/*，不进块）。
    const expectSeq = ctx.range.expectSeq;
    if (expectSeq === undefined || inverted || blocks.length === 0) return outcome();
    if (blocks.some((b) => b.seqs.includes(expectSeq))) return outcome();
    return outcome([fail(
      'RANGE_IDENTITY_MISMATCH',
      `range ${ctx.rangeIndex} identity mismatch: expectSeq ${expectSeq} is not a node seq of any resolved block; resolved range ${rangeIdentity(blocks)}; resolved blocks: ${blocks.map(blockIdentity).join(', ')}`,
      true,
    )]);
  },
};

const gateG9: Gate = {
  id: 'G9',
  run(ctx) {
    const hits = ctx.resolution.blocks.filter((b) => b.kind === 'unknown');
    if (hits.length === 0) return outcome();
    return outcome([fail(
      'UNKNOWN_BLOCK',
      `range ${ctx.rangeIndex} contains unknown block(s): ${hits.map((b) => b.id).join(', ')}; session shape unsupported (fail-closed)`,
      false,
    )]);
  },
};

/** 有序门注册表（§8.5 表序 G1–G9；新增门只在此注册 + 补用例）。 */
export const GATES: readonly Gate[] = [
  gateG1,
  gateG2,
  gateG3,
  gateG4,
  gateG5,
  gateG6,
  gateG7,
  gateG8,
  gateG9,
];

/**
 * 门上下文共享构造器（P1 §4.2）：`runGates` 与 `assessRangeShape` 共用同一
 * 构造路径，门函数体一行不改——两条调用面的失败码/detail 构造上同源。
 */
export function buildGateContext(
  snapshot: Snapshot,
  config: PluginConfig,
  ranges: readonly CompressRangeInput[],
  rangeIndex: number,
  resolutions: readonly RangeResolution[],
  tiers: ProtectionTiers,
): GateContext {
  const range = ranges[rangeIndex];
  const resolution = resolutions[rangeIndex];
  if (range === undefined || resolution === undefined) {
    throw new Error(`buildGateContext: rangeIndex ${rangeIndex} out of bounds`);
  }
  return { snapshot, config, ranges, rangeIndex, range, resolution, resolutions, tiers };
}

/** `runGatesOn` 单门产出（带 gate 身份，P1 §4.2）。 */
export interface RunGatesOnEntry {
  gate: GateId;
  failures: GateResult[];
  warnings: Array<{ code: string; detail: string }>;
}

/**
 * 对单个已构造上下文跑指定门子集（按 GATES 注册序输出，与 ids 入参顺序无关）。
 * 门内异常只有 G1 助手抛错被捕获映射（§8.5 G1），其余门抛错原样穿透。
 */
export function runGatesOn(
  ids: readonly GateId[],
  ctx: GateContext,
): readonly RunGatesOnEntry[] {
  const wanted = new Set<GateId>(ids);
  const entries: RunGatesOnEntry[] = [];
  for (const gate of GATES) {
    if (!wanted.has(gate.id)) continue;
    const o = gate.run(ctx);
    entries.push({ gate: gate.id, failures: o.failures, warnings: o.warnings });
  }
  return entries;
}

/**
 * 形状域门集（P1 §4.2）：只依赖快照与区间入参（端点 + force + expectSeq，
 * 不含 summary）的七门。G4 是快照锁、G6 是摘要文本属性，均不在域内。
 * 零漂移政策：新增门默认不进形状域；要进必须在此登记并补子集 vs 全门对拍测试。
 */
export const SHAPE_GATE_IDS: readonly GateId[] = ['G1', 'G2', 'G3', 'G5', 'G7', 'G8', 'G9'];

/** 形状判定的区间入参（= 提交入参去掉 summary；G6 不在形状域）。 */
export type RangeShapeInput = Omit<CompressRangeInput, 'summary'>;

export type RangeShapeResult =
  | { ok: true; grossTokens: number }
  | { ok: false; failures: GateFailure[] };

/**
 * 单区间形状判定（P1 §4.2）：与全门 `runGates` 共用同一批门函数与上下文构造。
 * 不变量 A1：ok ⇔ 全门 failures 不含 SHAPE_GATE_IDS 项；单区间批时 detail 逐字相等。
 */
export function assessRangeShape(
  snapshot: Snapshot,
  config: PluginConfig,
  range: RangeShapeInput,
  opts?: { assessment?: SurfaceAssessment },
): RangeShapeResult {
  const tiers = opts?.assessment?.tiers ?? classifyProtection(snapshot, config);
  const fullRange: CompressRangeInput = { ...range, summary: '' };
  const resolutions = [resolveRange(snapshot, fullRange)];
  const ctx = buildGateContext(snapshot, config, [fullRange], 0, resolutions, tiers);
  const failures: GateFailure[] = [];
  for (const entry of runGatesOn(SHAPE_GATE_IDS, ctx)) {
    for (const result of entry.failures) failures.push({ rangeIndex: 0, gate: entry.gate, result });
  }
  if (failures.length > 0) return { ok: false, failures };
  const grossTokens = (resolutions[0]?.blocks ?? []).reduce((sum, b) => sum + b.tokens, 0);
  return { ok: true, grossTokens };
}

/**
 * 对全部区间跑一遍门管线（纯函数，无副作用）。
 * failures 按 rangeIndex 聚合、区间序 × 门序排列，单区间多门失败全报；
 * warnings 独立通道（G6 长于源量/近失下限），成功/失败两侧均携带、永不阻断。
 * 空 ranges 真空通过。实现 = buildGateContext + 全门 runGatesOn + 聚合（P1 §4.2）。
 */
export function runGates(
  snapshot: Snapshot,
  ranges: readonly CompressRangeInput[],
  config: PluginConfig,
): RunGatesResult {
  const resolutions = ranges.map((r) => resolveRange(snapshot, r));
  const tiers = classifyProtection(snapshot, config);
  const failures: GateFailure[] = [];
  const warnings: GateWarning[] = [];
  ranges.forEach((range, rangeIndex) => {
    const ctx = buildGateContext(snapshot, config, ranges, rangeIndex, resolutions, tiers);
    for (const entry of runGatesOn(GATES.map((g) => g.id), ctx)) {
      for (const result of entry.failures) failures.push({ rangeIndex, gate: entry.gate, result });
      for (const w of entry.warnings) warnings.push({ rangeIndex, gate: entry.gate, code: w.code, detail: w.detail });
    }
  });
  if (failures.length > 0) return { ok: false, failures, warnings };
  return { ok: true, warnings };
}
