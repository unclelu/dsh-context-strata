/**
 * 压缩总开关关态三写工具拒执行（定案）：
 * - 关态（isCompressionEnabled() === false）时 compress/retire/rewrite 定序拒绝：
 *   NO_SESSION 之后、双压检测与取快照之前 → adapter 零调用（抛错 stub 证），
 *   码 COMPRESSION_DISABLED（adapter 单源常量）、retryable=false；
 * - 开态/缺省注入：门控放行（=== false 语义，非 false 不拒），流程进入取快照前置面；
 * - 定序锁：无 session 时 NO_SESSION 优先于关态拒绝。
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_PLUGIN_CONFIG } from '../../src/config.js';
import { COMPRESSION_DISABLED_CODE } from '../../src/host/adapter.js';
import { createContextCompressTool } from '../../src/tools/compress.js';
import { createContextRetireTool } from '../../src/tools/retire.js';
import { createContextRewriteTool } from '../../src/tools/rewrite.js';

/** 任何调用即抛错的 adapter——关态拒绝若误入快照面会以异常现形而非结构化码。 */
const throwingAdapter = {
  getSnapshot: () => { throw new Error('adapter.getSnapshot must not be called'); },
  appendBatch: () => { throw new Error('adapter.appendBatch must not be called'); },
  isSelectorPrunerPresent: () => { throw new Error('adapter.isSelectorPrunerPresent must not be called'); },
  getOriginTexts: async () => { throw new Error('adapter.getOriginTexts must not be called'); },
};

const stubStore = {} as never;
const execWithSession = { session: { id: 's1' } } as never;

function compressTool(isCompressionEnabled?: () => boolean) {
  return createContextCompressTool({
    adapter: throwingAdapter as never,
    store: stubStore,
    config: DEFAULT_PLUGIN_CONFIG,
    ...(isCompressionEnabled !== undefined ? { isCompressionEnabled } : {}),
  });
}

function retireTool(isCompressionEnabled?: () => boolean) {
  return createContextRetireTool({
    adapter: throwingAdapter as never,
    store: stubStore,
    config: DEFAULT_PLUGIN_CONFIG,
    ...(isCompressionEnabled !== undefined ? { isCompressionEnabled } : {}),
  });
}

function rewriteTool(isCompressionEnabled?: () => boolean) {
  return createContextRewriteTool({
    adapter: throwingAdapter as never,
    store: stubStore,
    config: DEFAULT_PLUGIN_CONFIG,
    ...(isCompressionEnabled !== undefined ? { isCompressionEnabled } : {}),
  });
}

const COMPRESS_ARGS = { ranges: [{ fromBlock: 'b1', toBlock: 'b2', summary: 'x' }] };
const RETIRE_ARGS = { items: [{ block: 'b1' }] };
const REWRITE_ARGS = { items: [{ block: 'b1', summary: 'x' }] };

describe('压缩总开关关态拒执行', () => {
  it('compress 关态定序拒绝（adapter 零调用）', async () => {
    const value = await compressTool(() => false).execute(COMPRESS_ARGS, execWithSession);
    expect(value.ok).toBe(false);
    expect(value.code).toBe(COMPRESSION_DISABLED_CODE);
    expect(value.retryable).toBe(false);
    expect(value.detail).toContain('compression master switch');
  });

  it('retire 关态定序拒绝（adapter 零调用）', async () => {
    const value = await retireTool(() => false).execute(RETIRE_ARGS, execWithSession);
    expect(value.ok).toBe(false);
    expect(value.code).toBe(COMPRESSION_DISABLED_CODE);
    expect(value.retryable).toBe(false);
  });

  it('rewrite 关态定序拒绝（adapter 零调用）', async () => {
    const value = await rewriteTool(() => false).execute(REWRITE_ARGS, execWithSession);
    expect(value.ok).toBe(false);
    expect(value.code).toBe(COMPRESSION_DISABLED_CODE);
    expect(value.retryable).toBe(false);
  });

  it('开态放行：compress 不被总开关拒（进入后续流程面）', async () => {
    const value = await compressTool(() => true).execute(COMPRESS_ARGS, execWithSession);
    expect(value.code).not.toBe(COMPRESSION_DISABLED_CODE);
  });

  it('缺省注入放行：compress 不被总开关拒', async () => {
    const value = await compressTool().execute(COMPRESS_ARGS, execWithSession);
    expect(value.code).not.toBe(COMPRESSION_DISABLED_CODE);
  });

  it('定序锁：无 session 时 NO_SESSION 优先于关态拒绝', async () => {
    const value = await compressTool(() => false).execute(COMPRESS_ARGS, {} as never);
    expect(value.code).toBe('NO_SESSION');
  });

  it('双开关同在：总开关关压过 pruner 在场（compress 回 COMPRESSION_DISABLED）', async () => {
    const adapter = {
      getSnapshot: () => { throw new Error('adapter.getSnapshot must not be called'); },
      appendBatch: () => { throw new Error('adapter.appendBatch must not be called'); },
      isSelectorPrunerPresent: () => true,
      getOriginTexts: async () => { throw new Error('adapter.getOriginTexts must not be called'); },
    };
    const tool = createContextCompressTool({
      adapter: adapter as never,
      store: stubStore,
      config: DEFAULT_PLUGIN_CONFIG,
      isCompressionEnabled: () => false,
    });
    const value = await tool.execute(COMPRESS_ARGS, execWithSession);
    expect(value.code).toBe(COMPRESSION_DISABLED_CODE);
    expect(value.retryable).toBe(false);
  });

  it('双开关同在：总开关关压过 pruner 在场（retire 回 COMPRESSION_DISABLED）', async () => {
    const adapter = {
      getSnapshot: () => { throw new Error('adapter.getSnapshot must not be called'); },
      appendBatch: () => { throw new Error('adapter.appendBatch must not be called'); },
      isSelectorPrunerPresent: () => true,
      getOriginTexts: async () => { throw new Error('adapter.getOriginTexts must not be called'); },
    };
    const tool = createContextRetireTool({
      adapter: adapter as never,
      store: stubStore,
      config: DEFAULT_PLUGIN_CONFIG,
      isCompressionEnabled: () => false,
    });
    const value = await tool.execute(RETIRE_ARGS, execWithSession);
    expect(value.code).toBe(COMPRESSION_DISABLED_CODE);
    expect(value.retryable).toBe(false);
  });
});
