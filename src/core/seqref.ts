/**
 * seq 记号的唯一出口（2026-12-13 seq 记号统一设计）。
 *
 * 病灶：`seq A..B` 曾经同时承担两种语义——块内节点 seq 的**集合**（可作成员依据）
 * 与首末节点之间的**事件跨度**（连续，含 tool/call、step/*、job/* 等非节点事件）。
 * 二者常不相等（走工具的 assistant 块，块内节点集合 ⊊ 跨度），于是
 * `expectSeq 90 is not inside b15(seq 89..91, …)` 这类自相矛盾的提示出现。
 *
 * 本模块建立单点定义，全仓 seq 文案只从这里出（`tests/core/seqref-discipline.test.ts`
 * 扫描强制）：
 * - `seq …`  精确集合，唯一可作成员依据的形态；裸跨度仅当集合连续；
 * - `span …` 纯范围描述，恒带计数，永不作成员依据。
 *
 * 纪律：纯函数、零快照依赖、零宿主 import、不改写入参（内部排序去重）。
 */
import type { SeqCountUnit } from './types.js';

/** 稀疏集合列元素的上限；超过即退成 `span … nodes=N`。 */
export const SEQ_LIST_LIMIT = 6;

/** 升序去重（不改写入参；非有限数丢弃）。 */
function normalize(seqs: readonly number[]): number[] {
  const seen = new Set<number>();
  const out: number[] = [];
  for (const seq of seqs) {
    if (!Number.isFinite(seq) || seen.has(seq)) continue;
    seen.add(seq);
    out.push(seq);
  }
  out.sort((a, b) => a - b);
  return out;
}

/** 升序去重后相邻差恒为 1（空与单元素为 true）。 */
export function isContiguous(seqs: readonly number[]): boolean {
  const sorted = normalize(seqs);
  for (let i = 1; i < sorted.length; i += 1) {
    if (sorted[i]! - sorted[i - 1]! !== 1) return false;
  }
  return true;
}

/**
 * 纯范围：`span A..B <unit>=N`。
 *
 * 端点取 min/max（不是「第一个/最后一个」——乱序输入会取反）；恒带计数、不带括号
 * （外层可能已是 `bN(…)`，嵌括号难读）。`unit` 由调用点决定：块节点聚合用 `nodes`，
 * 抄自宿主事件的影子集合用 `seqs`（那种来源可能含非节点 seq，标 nodes 即为不实）。
 */
export function spanLabel(seqs: readonly number[], unit: SeqCountUnit): string {
  const sorted = normalize(seqs);
  if (sorted.length === 0) return 'no seqs';
  return `span ${sorted[0]}..${sorted[sorted.length - 1]} ${unit}=${sorted.length}`;
}

/**
 * 块身份里的 seq 段（集合语义）。
 *
 * 空 → `no seqs`；单值 → `seq A`（不写 `A..A`）；连续 → `seq A..B`；
 * 稀疏且 ≤ {@link SEQ_LIST_LIMIT} → `seq [A,B,C]`（方括号把集合与后面的
 * 字段分隔逗号分开）；稀疏且超限 → 退成 `span A..B nodes=N`。
 */
export function seqLabel(seqs: readonly number[]): string {
  const sorted = normalize(seqs);
  if (sorted.length === 0) return 'no seqs';
  if (sorted.length === 1) return `seq ${sorted[0]}`;
  if (isContiguous(sorted)) return `seq ${sorted[0]}..${sorted[sorted.length - 1]}`;
  if (sorted.length <= SEQ_LIST_LIMIT) return `seq [${sorted.join(',')}]`;
  return spanLabel(sorted, 'nodes');
}
