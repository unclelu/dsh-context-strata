/**
 * 双块投影 reducer（设计 §5.1、§5.2、§10；Task 4）。
 *
 * 纯函数：`CoreEvent[]`（append 序）→ `ProjectionState`（plain JSON，无全文文本）。
 * 双视图同源累加：
 * - history 视图只增：每个 surface 节点事件按 append 序进 `historyNodes`，永不删除；
 * - surface 视图随 replace 折叠：`replace` 按 span 起始下标 splice（位置连续 span，
 *   §5.2；seq 经历史 replace 后非单调，不可按数值区间反推，S7/S11）。
 *
 * 判别权威（Task 1 LESSONS 第 2 条定案）：分段只看 `nodeKind`，`type` 仅作粗粒度
 * 来源标记。检查点事件 `type='user/message'` + `nodeKind='checkpoint'` 必须走
 * 检查点分流，reducer 不做 type/nodeKind 双路猜测。适配层义务：有分段需求的
 * surface 节点事件必须填 `nodeKind`；无 `nodeKind` 的事件是非节点事件
 * （turn/compaction/request 等），只参与锁与 open-turn fold。
 * Task 6 义务（M5）：未知宿主节点 type → `nodeKind: 'unknown'` 的译文口径
 * 须以契约测试覆盖（核心层只认译文结果，不猜 type）。
 *
 * 原文文本只进易失 side-map 索引（`buildSideMap`，供 Task 9 retrieve/search），
 * `ProjectionState` 只存 seq/kind/估算 tokens（§10：无全文、plain JSON 可往返）。
 */
import type { CoreEvent, CoreNodeKind, LockState } from './types.js';

/** 投影内的单个节点（首个 system 头节点除外，见 §5.1 node0 豁免；其后 system 改标 unknown）。 */
export interface ProjectionNode {
  seq: number;
  kind: CoreNodeKind;
  /** 核心层启发式估算（`estimateNodeTokens`，块级为占位口径，见该函数注释）。 */
  tokens: number;
}

/** 结构投影持久态（plain JSON，§10）。由 `reduceEvents` 全量折叠或 unit 增量推进产出。 */
export interface ProjectionState {
  /** 已折叠的 replace 次数（Snapshot.generation 的来源）。 */
  generation: number;
  /** 原生 boundary 扫描口径的 open turn（§9 第 1 项）；两轮间为 null。 */
  openTurn: number | null;
  /** 事务锁 fold 结果（§8.5 G4；口径见 `foldLock`）。 */
  lock: LockState;
  /** 当前 surface 节点（surface 序，首个 system 除外，其后 system 以 unknown 计）。 */
  surfaceNodes: ProjectionNode[];
  /** append-origin 节点（append 序，只增不改，首个 system 除外）。 */
  historyNodes: ProjectionNode[];
  /** 已被 shadow 的 surface 节点 seq（首次出现序，去重）。 */
  shadowedSeqs: number[];
  /** 检查点节点 seq → 其 `sourceEventSeqs` 副本（tier 派生依据，§5.4）。 */
  checkpointSources: Record<string, number[]>;
}

/**
 * 核心层节点计量启发式：`ceil(text.length / 4)`，空文本 0。
 * 纯核心无宿主 `estimateMessage`，此为确定性占位口径；块 tokens 仅作调度
 * 参考（§5.3 增量计数由投影维护）。校准只到总量：Snapshot.meter 由 adapter
 * 填增量/全量总量值，但块级 tokens 始终是本占位口径，不与宿主逐块定价对齐（M4）。
 */
export function estimateNodeTokens(text: string): number {
  if (text.length === 0) return 0;
  return Math.ceil(text.length / 4);
}

/**
 * open-turn 折叠（S2 原生口径，与 rc.5 `inspectCompactionEntryState` 对拍）：
 * 正向扫描仅认 `turn/start`（置 open）与 `turn/end`（置闭）两类边界事件；
 * `tool/call` 不参与（原生无此分支），`session/end-seed` 不截断（原生扫描不停）。
 * 与原生逆向扫描等价：最后一条边界事件决定结果。
 */
export function foldOpenTurn(events: readonly CoreEvent[]): number | null {
  let open: number | null = null;
  for (const e of events) {
    if (e.type === 'turn/start') {
      if (typeof e.turn === 'number') open = e.turn;
    } else if (e.type === 'turn/end') {
      open = null;
    }
  }
  return open;
}

interface PendingStart {
  compactionId: string;
  seq: number;
  /** start 之后是否出现过 turn/end 事件（区分在途与遗留，见 foldLock）。 */
  sawTurnEndAfter: boolean;
  /** 是否被其后另一个不同 id 的 start 越过（更早的 start 已不可能在途）。 */
  superseded: boolean;
}

/**
 * 事务锁 fold（S4 实测口径纯重写，核心层自有实现，不 import 探针代码）：
 * - `session/end-seed` 是锁底（floor）：其前的 start 一律不再计数（S4c：
 *   end-seed 后折叠 free）——与 open-turn 的「end-seed 不截断」口径刻意不同，
 *   分别对齐原生锁检查（记录 seed seq）与 turn 扫描（不遇 seed 停）两个分支；
 * - 同 id 的后续 `compaction/end`（含 error-end）使 start 出队；
 * - 余下 pending：最后一个未被 turn/end 越过、也未被后继 start 越过的为
 *   `active`（在途事务）；其余（turn 已闭或已被越过）为崩溃遗留，
 *   最早的一个记为 `orphanStart`（G4 ORPHAN_START 检出用）。
 * 纯 log fold 无法区分「尾巴上的未闭合 start 是在途还是伪造」（S4b/S4c log
 * 形态相同），故尾巴 start 归 active；它随 turn 关闭后自然转 orphan。
 * 无 compactionId 的 start 不入账（适配层必须填 id；无则视为非事务事件）。
 * 与原生 latest-only 折叠的差异（有意 fail-closed 扩展，I4）：原生只看最新
 * start 是否未闭合，`start c1 → start c2 → end c2` 在原生口径下 fold 为
 * free（c1 被忽略）；本实现保留 c1 为 orphanStart——更早的未闭合 start
 * 在真实 log 中意味着事务被放弃或双写交错，静默放行会掩盖 REFUSE 窗口。
 * 消费优先级（供 Task 5 G4 直接消费）：`active` 优先回 LOCKED（busy）拒绝；
 * `orphanStart` 附 status 显示并以 ORPHAN_START 回执；两者同存时以 active
 * 为拒绝主码、orphan 为附带信息。
 */
export function foldLock(events: readonly CoreEvent[]): LockState {
  let pending: PendingStart[] = [];
  for (const e of events) {
    if (e.type === 'session/end-seed') {
      pending = [];
    } else if (e.type === 'turn/end') {
      for (const p of pending) p.sawTurnEndAfter = true;
    } else if (e.type === 'compaction/start') {
      if (e.compactionId === undefined) continue;
      for (const p of pending) {
        if (p.compactionId !== e.compactionId) p.superseded = true;
      }
      pending.push({
        compactionId: e.compactionId,
        seq: e.seq,
        sawTurnEndAfter: false,
        superseded: false,
      });
    } else if (e.type === 'compaction/end') {
      if (e.compactionId === undefined) continue;
      pending = pending.filter((p) => p.compactionId !== e.compactionId);
    }
  }
  if (pending.length === 0) return {};
  const last = pending[pending.length - 1];
  const lock: LockState = {};
  let orphan: PendingStart | undefined = pending.find((p) => p.sawTurnEndAfter || p.superseded);
  if (!last.sawTurnEndAfter && !last.superseded) {
    lock.active = { compactionId: last.compactionId, seq: last.seq };
  } else if (orphan === undefined) {
    orphan = last;
  }
  if (lock.active !== undefined) {
    const extra = pending.find(
      (p) => p !== last && (p.sawTurnEndAfter || p.superseded),
    );
    if (extra !== undefined) orphan = extra;
  }
  if (orphan !== undefined) {
    lock.orphanStart = { compactionId: orphan.compactionId, seq: orphan.seq };
  }
  return lock;
}

/**
 * 事件流 → 双视图结构状态（纯函数）。
 * replace 语义：按 `surfaceOp.startSeq..endSeq` 在当前 surface 节点表中的
 * 起止下标（含）splice 移除 span 并在 span 起始下标插入新节点（宿主 splice
 * 落点，S7）；下标找不到时退化为按 `shadowedSeqs ∪ sourceEventSeqs` 集合
 * 移除仍在 surface 上的节点、尾部插入。移除的 seq 与事件 `shadowedSeqs`
 * 并入 `shadowedSeqs`（history 块 shadowed 标记依据）。
 * 回退口径登记（M1）：锚点缺失在合法 log 中不应出现（span 由快照块界构造，
 * 锚点必在 surface 上）；Task 6 接线前须裁决保留回退（防御）还是改为显式
 * 报错——在此登记为待裁决点，不预设结论。
 */
export function reduceEvents(events: readonly CoreEvent[]): ProjectionState {
  const surfaceNodes: ProjectionNode[] = [];
  const historyNodes: ProjectionNode[] = [];
  const shadowed: number[] = [];
  const shadowedSet = new Set<number>();
  const checkpointSources: Record<string, number[]> = {};
  let generation = 0;
  // 只豁免首个 nodeKind 事件且其为 system 时（node0）；其后任何 system
  // 改标 unknown 入双视图（I2）：首个节点事件不是 system 时不存在豁免名额
  let seenNodeEvent = false;

  const markShadowed = (seqs: readonly number[]): void => {
    for (const s of seqs) {
      if (!shadowedSet.has(s)) {
        shadowedSet.add(s);
        shadowed.push(s);
      }
    }
  };

  for (const e of events) {
    if (e.shadowedSeqs !== undefined && e.shadowedSeqs.length > 0) {
      markShadowed(e.shadowedSeqs);
    }
    const kind = e.nodeKind;
    if (kind === undefined) continue;
    const isFirstNodeEvent = !seenNodeEvent;
    seenNodeEvent = true;
    if (kind === 'system' && isFirstNodeEvent) continue;
    const nodeKind: CoreNodeKind = kind === 'system' ? 'unknown' : kind;

    const node: ProjectionNode = { seq: e.seq, kind: nodeKind, tokens: estimateNodeTokens(e.text) };
    historyNodes.push(node);
    if (kind === 'checkpoint') {
      checkpointSources[String(e.seq)] = e.sourceEventSeqs ? [...e.sourceEventSeqs] : [];
    }

    const op = e.surfaceOp;
    if (op?.op === 'replace') {
      const startIdx = surfaceNodes.findIndex((n) => n.seq === op.startSeq);
      const endIdx = surfaceNodes.findIndex((n) => n.seq === op.endSeq);
      if (startIdx !== -1 && endIdx !== -1 && endIdx >= startIdx) {
        const removed = surfaceNodes.splice(startIdx, endIdx - startIdx + 1, node);
        markShadowed(removed.map((n) => n.seq));
      } else {
        // M1 回退路径（待 Task 6 裁决去留，见 reduceEvents 注释）
        const gone = new Set<number>([
          ...(e.shadowedSeqs ?? []),
          ...(e.sourceEventSeqs ?? []),
        ]);
        const removedSeqs: number[] = [];
        for (let i = surfaceNodes.length - 1; i >= 0; i--) {
          if (gone.has(surfaceNodes[i].seq)) {
            removedSeqs.push(surfaceNodes[i].seq);
            surfaceNodes.splice(i, 1);
          }
        }
        markShadowed(removedSeqs);
        surfaceNodes.push(node);
      }
      generation++;
    } else {
      surfaceNodes.push(node);
    }
  }

  return {
    generation,
    openTurn: foldOpenTurn(events),
    lock: foldLock(events),
    surfaceNodes,
    historyNodes,
    shadowedSeqs: shadowed,
    checkpointSources,
  };
}

/**
 * 易失文本索引（side-map）：seq → 节点原文，供 Task 9 retrieve/search 按
 * history 块 seq 取回（含被 shadow 的节点）。只收 nodeKind 事件（含 system
 * 与检查点）；不入 `ProjectionState`，重启后随 log 重放重建（§10）。
 */
export function buildSideMap(events: readonly CoreEvent[]): Record<number, string> {
  const map: Record<number, string> = {};
  for (const e of events) {
    if (e.nodeKind !== undefined) map[e.seq] = e.text;
  }
  return map;
}
