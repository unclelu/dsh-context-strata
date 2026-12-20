/**
 * SessionProjectionMap 声明合并：登记只读压缩视图的 wire 条目。
 *
 * 与 adapter.ts #registerFresh 的运行时声明同行互指：`wire.summary=false`
 * 字面写死 ⇔ 此处 `SessionProjectionSummaryExcluded<CompressionView>` 包裹
 * （每会话快照总结面零构建）；wire.view 的返回值类型即包裹内层 CompressionView。
 */
import type { SessionProjectionSummaryExcluded } from '@deepseek-ai/dsh-session-projection/types';
import type { CompressionView } from '../core/viewmodel.js';

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    'context-strata:blocks': SessionProjectionSummaryExcluded<CompressionView>;
  }
}
