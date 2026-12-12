/**
 * 块身份回显（2026-12-12 块引用身份化设计 B2/B3.1/B4）。
 *
 * `bN` 是位置坐标：块表增长或压缩后同一块会换号，模型记忆里的号会指向别的
 * 块，而回执照常 `ok`——压缩收益静默丢失。因此凡引用块的地方都成对给出
 * 「位置 + 身份」：位置用于定位，身份（id + seq 跨度 + 种类 + tokens）用于
 * 核对。本模块只做纯格式化与纯切分派生，零快照依赖、零宿主 import。
 */
import type { SurfaceBlock } from './types.js';

/** 单块身份三元组：`b5(seq 18..20, assistant, 2682 tokens)`。 */
export function blockIdentity(block: SurfaceBlock): string {
  const seqs = block.seqs;
  const seqLabel = seqs.length > 0 ? `seq ${seqs[0]}..${seqs[seqs.length - 1]}` : 'no seqs';
  return `${block.id}(${seqLabel}, ${block.kind}, ${block.tokens} tokens)`;
}

/**
 * 区间身份：单块走 `blockIdentity`；多块给出端点与聚合三元组
 * `b5..b9(seq 18..40, 11711 tokens, 5 blocks)`；空切片给出 `(no blocks)`。
 */
export function rangeIdentity(blocks: readonly SurfaceBlock[]): string {
  if (blocks.length === 0) return '(no blocks)';
  const first = blocks[0];
  if (blocks.length === 1) return blockIdentity(first);
  const last = blocks[blocks.length - 1];
  const total = blocks.reduce((sum, b) => sum + b.tokens, 0);
  const firstSeq = first.seqs.length > 0 ? first.seqs[0] : 0;
  const lastSeq = last.seqs.length > 0 ? last.seqs[last.seqs.length - 1] : 0;
  return `${first.id}..${last.id}(seq ${firstSeq}..${lastSeq}, ${total} tokens, ${blocks.length} blocks)`;
}

/**
 * 合法切分建议（B3.1）：把解析出的块切片按「是否受阻」切成连续可压段。
 * 受阻块两侧各自成段；全受阻或无受阻时按实际结果返回（调用方判断是否值得
 * 附在拒绝消息里——全是受阻块时不给假建议）。超过 `max` 段折叠尾部为
 * `… and N more segments`。
 */
export function legalRangeSegments(
  blocks: readonly SurfaceBlock[],
  blocked: (block: SurfaceBlock) => boolean,
  max = 4,
): string[] {
  const segments: string[] = [];
  let start: SurfaceBlock | undefined;
  let end: SurfaceBlock | undefined;
  const flush = (): void => {
    if (start === undefined) return;
    segments.push(start.id === end!.id ? start.id : `${start.id}..${end!.id}`);
    start = undefined;
    end = undefined;
  };
  for (const block of blocks) {
    if (blocked(block)) {
      flush();
      continue;
    }
    if (start === undefined) start = block;
    end = block;
  }
  flush();
  if (segments.length <= max) return segments;
  const extra = segments.length - max;
  return [...segments.slice(0, max), `… and ${extra} more segment${extra === 1 ? '' : 's'}`];
}
