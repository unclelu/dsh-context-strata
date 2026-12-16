/**
 * warn-once 共享告警机制（2026-12-16 审计 C-MINOR-6 收编）：
 * 调度主体/投递/持久化等「失败吞没点」统一经此告警——同键只报一次
 * （防持续故障下每步刷屏），告警面自身失败不反噬调用方。
 * 消息格式 `${key}: ${detail}`；缺省 sink 加 `[dsh-context-strata] ` 前缀
 * 写全局 console.warn（与 AnchorStore 既有缺省出口一致）。
 */

/** 单键去重告警函数：首次调用发消息，后续同键静默。 */
export type WarnOnce = (key: string, err: unknown) => void;

function defaultSink(message: string): void {
  try {
    (globalThis as unknown as { console?: { warn?: (m: string) => void } }).console?.warn?.(
      `[dsh-context-strata] ${message}`,
    );
  } catch {
    // 告警面本身失败不改变调用方结果
  }
}

export function createWarnOnce(sink: (message: string) => void = defaultSink): WarnOnce {
  const warned = new Set<string>();
  return (key, err) => {
    if (warned.has(key)) return;
    warned.add(key);
    const detail = err instanceof Error ? err.message : String(err);
    try {
      sink(`${key}: ${detail}`);
    } catch {
      // sink 失败不反噬调用方
    }
  };
}
