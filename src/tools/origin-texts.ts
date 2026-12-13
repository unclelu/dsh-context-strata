/**
 * 原文面解析单源（spec §8.2/§10）：`context_retrieve`/`context_search` 与
 * lifecycle（restore/rewrite）的原文可用性判定共用同一规则——adapter
 * 折叠期捕获（`getOriginTexts`）就绪且全覆盖当次快照 history seq 时写通
 * runtime 易失索引；adapter 面缺失时已就绪缓存覆盖可继续服务；两者皆无 →
 * undefined（调用方回 `INDEX_REBUILDING`，残缺索引永不服务）。
 *
 * 顺序契约（spec §8.2）：lifecycle 工具在取最终快照**之前**调用本解析
 * （解析可能触发 heal 全量重折并短暂注销投影句柄）；对最终快照的覆盖
 * 对账由规划层逐 seq 判定（缺失即逐项 INDEX_REBUILDING）。
 */
import type { Snapshot } from '../core/types.js';
import type { SessionRuntimeStore } from '../runtime.js';

/** §10 重建期回执码（Task 9 定案，设计未定名，登记供 §8.5 回填）。 */
export const INDEX_REBUILDING_CODE = 'INDEX_REBUILDING';

/** 原文面来源的最小结构面（adapter `getOriginTexts` 只读扩面）。 */
export interface OriginTextSource {
  getOriginTexts(session: any): Promise<ReadonlyMap<number, string> | undefined>;
}

/** 快照 history seq 全覆盖校验（残缺索引永不服务，§10）。 */
export function coversSnapshot(
  snapshot: Snapshot,
  texts: ReadonlyMap<number, string>,
): boolean {
  return snapshot.historyBlocks.every((b) => b.seqs.every((s) => texts.has(s)));
}

/**
 * 原文面解析（§10）：adapter 捕获就绪且覆盖当次快照 → 写通 runtime 索引
 * 并返回；否则已就绪 runtime 索引覆盖时返回之；皆无 → undefined
 * （调用方回 INDEX_REBUILDING）。adapter 面内部对检查点播种会话执行
 * heal-on-incomplete 全量重折（Critical-2），覆盖快照 seqs 校验口径不变。
 */
export async function resolveOriginTexts(
  adapter: OriginTextSource,
  store: SessionRuntimeStore,
  session: any,
  snapshot: Snapshot,
): Promise<ReadonlyMap<number, string> | undefined> {
  const live = await adapter.getOriginTexts(session);
  if (live !== undefined && coversSnapshot(snapshot, live)) {
    store.setOriginIndex(String(session.id), { texts: live, ready: true });
    return live;
  }
  const cached = store.getOriginIndex(String(session.id));
  if (cached?.ready === true && coversSnapshot(snapshot, cached.texts)) {
    return cached.texts;
  }
  return undefined;
}
