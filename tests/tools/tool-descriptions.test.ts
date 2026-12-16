/**
 * 工具说明的流程口径：压缩主流程不依赖 context_status 前置或后置查询；
 * 提醒直接给出候选，一步提交；retire/rewrite 是提醒流程之外的辅助操作。
 * 只断言模型可见的 description，不触达 execute。
 */
import { describe, expect, it } from 'vitest';
import { createContextCompressTool } from '../../src/tools/compress.js';
import { createContextRetireTool } from '../../src/tools/retire.js';
import { createContextRewriteTool } from '../../src/tools/rewrite.js';
import { createContextStatusTool } from '../../src/tools/status.js';

const status = createContextStatusTool({} as never);
const compress = createContextCompressTool({} as never);
const retire = createContextRetireTool({} as never);
const rewrite = createContextRewriteTool({} as never);

describe('工具说明：诊断不是压缩前置', () => {
  it('context_status 定位为诊断/手动检查，不再建议压前调用', () => {
    const description = status.description;
    expect(description).toContain('Diagnostics for the context-strata plugin');
    expect(description).toContain('diagnostics and manual inspection');
    expect(description).toContain('does not require a status check');
    expect(description).toContain('reminders list the current candidates');
    expect(description).not.toContain('verify a bN before compressing it');
  });
});

describe('工具说明：提醒直接压缩', () => {
  it('context_compress 以提醒候选为来源，不先查状态也不先回查原文', () => {
    const description = compress.description;
    expect(description).toContain("from the reminder's candidates");
    expect(description).toContain('content already visible in your context');
    expect(description).toContain('do not call context_retrieve or other read tools');
    expect(description).toContain('Do not call context_status first');
    expect(description).toContain('no context_status re-check is needed');
  });

  it('context_compress 声明独占并发与每提醒单批，不按回合计数', () => {
    const description = compress.description;
    expect(description).toContain('calls do not run concurrently');
    expect(description).toContain('Submit all ranges for one reminder in a single call');
    expect(description).toContain('do not send a second batch for the same reminder');
    expect(description).not.toContain('one call per turn');
    expect(description).not.toContain('from the current context_status block table');
    expect(description).not.toContain('after a call, re-check context_status');
  });
});

describe('工具说明：retire/rewrite 不在提醒主流程', () => {
  it.each([
    ['retire', retire.description],
    ['rewrite', rewrite.description],
  ])('%s 只要求手头已有或随回执给出的块号，并声明独占单批', (_name, description) => {
    expect(description).toContain('not part of the normal reminder flow');
    expect(description).toContain('use a current bN you already have');
    expect(description).toContain('A stale reference is rejected with a fresh block table.');
    expect(description).toContain('calls do not run concurrently');
    expect(description).not.toContain('fresh context_status');
    expect(description).not.toContain('after a call, re-check context_status');
    expect(description).not.toContain('one call per turn');
  });
});
