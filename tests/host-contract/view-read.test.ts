/**
 * 压缩页签按需读取契约（先于实现落盘）：
 * - 覆盖完整时不触发 heal，直接返回 ready；
 * - 检查点播种导致原文索引缺失时，读取必须 await 单飞 heal 后返回完整视图；
 * - 并发读取共享同一次 heal，不因每次请求反复 dispose/register；
 * - heal 注册失败返回明确 error；重折成功但仍无覆盖返回 pending，绝不把残缺视图标成 ready。
 *
 * fake registry 模拟框架关键时序：首个 handle 返回结构完整但原文捕获缺失的状态；
 * heal 重注册后的 handle 首次 stateOf 以新 definition 全量重折事件，自然逐步填充
 * adapter 的原文 side-map（不直接改 adapter 私有字段）。
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_PLUGIN_CONFIG } from '../../src/config.js';
import { emptyProjectionState, type ProjectionState } from '../../src/core/projection.js';
import { HostAdapter, type HostSessionEventLike } from '../../src/host/adapter.js';

interface Def {
  key: string;
  wire?: { view: (state: ProjectionState) => unknown };
  init: () => ProjectionState;
  apply: (state: ProjectionState, event: unknown) => ProjectionState;
}

const userEv = (seq: number, text: string): HostSessionEventLike => ({
  seq,
  type: 'user/message',
  data: { content: [{ type: 'text', text }] },
});

const SUMMARY = 'checkpoint summary captured from apply during full replay';

const checkpointEv = (seq: number): HostSessionEventLike => ({
  seq,
  type: 'user/message',
  sourceEventSeqs: [1, 2],
  surfaceOp: { op: 'replace', startSeq: 1, endSeq: 2 },
  data: {
    content: [{ type: 'text', text: SUMMARY }],
    source: {
      kind: 'compact-checkpoint',
      compactionId: 'strata:test-checkpoint',
      sourceEventSeqs: [1, 2],
    },
  },
});

const EVENTS: HostSessionEventLike[] = [
  userEv(1, 'alpha original text'),
  userEv(2, 'beta original text'),
  checkpointEv(3),
];

function fold(def: Def, events: HostSessionEventLike[]): ProjectionState {
  let state = def.init();
  for (const event of events) state = def.apply(state, event);
  return state;
}

interface FakeOpts {
  /** 首次 handle 的 state 是否剥离捕获面（模拟检查点/恢复行播种跳过前缀 apply）。 */
  incompleteFirst?: boolean;
  /** 每次重注册后的 handle 也返回无捕获状态。 */
  alwaysIncomplete?: boolean;
  /** 第几个 register 调用起抛错（1 基）。 */
  failFromRegistration?: number;
}

function makeFake(opts: FakeOpts = {}) {
  const defs: Def[] = [];
  const session = { id: 's1' };
  let disposed = 0;
  let registerCalls = 0;
  const registry = {
    register: async (def: Def) => {
      registerCalls += 1;
      if (opts.failFromRegistration !== undefined && registerCalls >= opts.failFromRegistration) {
        throw new Error('simulated register failure');
      }
      defs.push(def);
      const registrationIndex = defs.length;
      let cached: ProjectionState | undefined;
      return {
        stateOf: (_session: unknown) => {
          if (registrationIndex > 1 && cached !== undefined) return cached;
          const state = fold(def, EVENTS);
          const strip =
            opts.alwaysIncomplete === true
            || (opts.incompleteFirst === true && registrationIndex === 1);
          if (strip) return JSON.parse(JSON.stringify(state)) as ProjectionState;
          cached = state;
          return state;
        },
        dispose: async () => {
          disposed += 1;
        },
      };
    },
    onChanged: () => undefined,
    getProjections: () => new Map(),
  };
  const ctx = {
    sessionProjections: registry,
    sessions: { get: (id: unknown) => (id === 's1' ? session : undefined) },
  } as never;
  return {
    ctx,
    session,
    defs,
    get disposed() {
      return disposed;
    },
  };
}

function adapterFor(opts: FakeOpts = {}) {
  const fake = makeFake(opts);
  const adapter = new HostAdapter(fake.ctx, undefined, { config: DEFAULT_PLUGIN_CONFIG });
  return { fake, adapter };
}

describe('HostAdapter.readCompressionView', () => {
  it('覆盖完整：不触发 heal，返回 ready 的完整视图（检查点摘要来自捕获面）', async () => {
    const { fake, adapter } = adapterFor();
    await adapter.registerProjectionUnit();
    expect(fake.defs).toHaveLength(1);

    const result = await adapter.readCompressionView(fake.session as never);

    expect(result.status).toBe('ready');
    if (result.status !== 'ready') return;
    expect(fake.defs).toHaveLength(1);
    expect(fake.disposed).toBe(0);
    expect(result.view.textsPending).toBe(false);
    const checkpoint = result.view.blocks.find((block) => block.kind === 'checkpoint');
    expect(checkpoint?.summaryText).toBe(SUMMARY);
  });

  it('检查点播种缺捕获：await heal 后返回补齐的完整视图，而不是先返回 pending 帧', async () => {
    const { fake, adapter } = adapterFor({ incompleteFirst: true });
    await adapter.registerProjectionUnit();
    expect(fake.defs).toHaveLength(1);

    const result = await adapter.readCompressionView(fake.session as never);

    expect(result.status).toBe('ready');
    if (result.status !== 'ready') return;
    expect(fake.defs).toHaveLength(2);
    expect(fake.disposed).toBe(1);
    expect(result.view.textsPending).toBe(false);
    const checkpoint = result.view.blocks.find((block) => block.kind === 'checkpoint');
    expect(checkpoint?.summaryText).toBe(SUMMARY);
  });

  it('并发读取共享单飞 heal，且两边都拿到完整视图', async () => {
    const { fake, adapter } = adapterFor({ incompleteFirst: true });
    await adapter.registerProjectionUnit();

    const [first, second, third] = await Promise.all([
      adapter.readCompressionView(fake.session as never),
      adapter.readCompressionView(fake.session as never),
      adapter.readCompressionView(fake.session as never),
    ]);

    expect(fake.defs).toHaveLength(2);
    expect(fake.disposed).toBe(1);
    for (const result of [first, second, third]) {
      expect(result.status).toBe('ready');
      if (result.status !== 'ready') continue;
      expect(result.view.textsPending).toBe(false);
      expect(result.view.blocks.find((block) => block.kind === 'checkpoint')?.summaryText).toBe(SUMMARY);
    }
  });

  it('heal 重注册失败：返回明确 error（retryable），不谎报 ready/pending', async () => {
    const { fake, adapter } = adapterFor({
      incompleteFirst: true,
      failFromRegistration: 2,
    });
    await adapter.registerProjectionUnit();

    const result = await adapter.readCompressionView(fake.session as never);

    expect(result).toMatchObject({
      status: 'error',
      code: 'VIEW_REBUILD_FAILED',
      retryable: true,
    });
    if (result.status === 'error') expect(result.message.length).toBeGreaterThan(0);
  });

  it('重折成功但覆盖仍不足：返回 pending，绝不把残缺视图装成 ready', async () => {
    const { fake, adapter } = adapterFor({ alwaysIncomplete: true });
    await adapter.registerProjectionUnit();

    const result = await adapter.readCompressionView(fake.session as never);

    expect(result).toEqual({ status: 'pending' });
    expect(fake.defs).toHaveLength(2);
  });
});
