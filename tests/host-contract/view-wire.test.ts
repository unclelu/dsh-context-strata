/**
 * 只读压缩视图 wire 接线契约测试（Task 4）。
 *
 * fake registry 捕获注册 definition：锁 wire 存在与 summary=false、能力探测
 * 缺失时降级无 wire、wire.view 与 core 纯派生同输入深等、覆盖不足触发 heal
 * 单飞重注册、坏 state 回空视图不抛、无 config 时候选集恒空不抛、schema 对
 * 视图输出 parse 通过（含 null 分支与 textsPending 两态）。
 * 状态经 definition.apply fold 真实翻译事件构造（原文索引由捕获面自然播种）。
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_PLUGIN_CONFIG } from '../../src/config.js';
import { emptyProjectionState, type ProjectionState } from '../../src/core/projection.js';
import { buildSnapshot } from '../../src/core/snapshot.js';
import { mintStepTokens } from '../../src/core/types.js';
import { buildCompressionView, emptyCompressionView } from '../../src/core/viewmodel.js';
import {
  HostAdapter,
  surfaceTokensOf,
  textsCoverHistory,
  type HostSessionEventLike,
} from '../../src/host/adapter.js';
import { compressionViewSchema } from '../../src/host/view-schema.js';

interface Def {
  key: string;
  wire?: { view: (state: ProjectionState) => unknown; viewSchema: unknown; summary: unknown };
  init: () => ProjectionState;
  apply: (state: ProjectionState, event: unknown) => ProjectionState;
  [k: string]: unknown;
}

function makeFake(opts: { wireCaps: boolean }) {
  const defs: Def[] = [];
  let current: ProjectionState = emptyProjectionState();
  const handle = {
    stateOf: (_session: unknown) => current,
    dispose: async () => {
      /* fake */
    },
  };
  const registry: Record<string, unknown> = {
    register: async (def: Def) => {
      defs.push(def);
      return handle;
    },
  };
  if (opts.wireCaps) {
    registry.onChanged = () => undefined;
    registry.getProjections = () => new Map();
  }
  const ctx = { sessionProjections: registry } as never;
  return {
    ctx,
    defs,
    handle,
    setCurrent: (s: ProjectionState) => {
      current = s;
    },
  };
}

const userEv = (seq: number, text: string): HostSessionEventLike => ({
  seq,
  type: 'user/message',
  data: { content: [{ type: 'text', text }] },
});

function fold(def: Def, events: HostSessionEventLike[]): ProjectionState {
  let s = def.init();
  for (const e of events) s = def.apply(s, e);
  return s;
}

async function flush(times = 6): Promise<void> {
  for (let i = 0; i < times; i++) await new Promise((r) => setImmediate(r));
}

describe('view wire registration', () => {
  it('能力齐备时 definition 带 wire 且 summary=false、viewSchema 为 zod schema', async () => {
    const fake = makeFake({ wireCaps: true });
    const adapter = new HostAdapter(fake.ctx, undefined, { config: DEFAULT_PLUGIN_CONFIG });
    await adapter.registerProjectionUnit();
    expect(fake.defs).toHaveLength(1);
    const def = fake.defs[0] as Def;
    expect(def.key).toBe('context-strata:blocks');
    expect(def.wire).toBeDefined();
    expect(def.wire?.summary).toBe(false);
    expect(typeof def.wire?.view).toBe('function');
    expect(def.wire?.viewSchema).toBe(compressionViewSchema);
    // schema 可解析的最小面：object 带 parse
    expect(typeof (compressionViewSchema as { parse: unknown }).parse).toBe('function');
  });

  it('能力探测缺失（registry 无 onChanged/getProjections）→ 无 wire 仍注册成功', async () => {
    const fake = makeFake({ wireCaps: false });
    const adapter = new HostAdapter(fake.ctx, undefined, { config: DEFAULT_PLUGIN_CONFIG });
    await adapter.registerProjectionUnit();
    expect(fake.defs).toHaveLength(1);
    expect((fake.defs[0] as Def).wire).toBeUndefined();
  });
});

describe('wire.view 派生', () => {
  it('与同输入直调 buildCompressionView 深等（原子接线同源）', async () => {
    const fake = makeFake({ wireCaps: true });
    const adapter = new HostAdapter(fake.ctx, undefined, { config: DEFAULT_PLUGIN_CONFIG });
    await adapter.registerProjectionUnit();
    const def = fake.defs[0] as Def;
    const state = fold(def, [
      userEv(1, 'first user message with some length to it'),
      userEv(2, 'second user message also reasonably long'),
    ]);
    const viewFn = def.wire?.view as (s: ProjectionState) => ReturnType<typeof buildCompressionView>;
    const got = viewFn(state);
    fake.setCurrent(state);
    const texts = await adapter.getOriginTexts({} as never);
    expect(texts).toBeDefined();
    const expected = buildCompressionView({
      snapshot: buildSnapshot(state, { stepTokens: mintStepTokens(surfaceTokensOf(state)) }),
      texts: texts ?? new Map(),
      candidateIds: new Set(),
      checkpointSources: state.checkpointSources,
    });
    // 无事务夹具：候选在真实 config 下可能非空，仅在 candidateTokens 上放行
    expect({ ...got, totals: { ...got.totals, candidateTokens: 0 } }).toEqual({
      ...expected,
      totals: { ...expected.totals, candidateTokens: 0 },
    });
    expect(compressionViewSchema.parse(got)).toEqual(got);
  });

  it('覆盖不足触发 heal 单飞重注册；重放后 textsPending=false', async () => {
    const fake = makeFake({ wireCaps: true });
    const adapter = new HostAdapter(fake.ctx, undefined, { config: DEFAULT_PLUGIN_CONFIG });
    await adapter.registerProjectionUnit();
    const def = fake.defs[0] as Def;
    const covered = fold(def, [userEv(1, 'covered user text')]);
    // 注入未捕获的历史 seq（模拟播种会话前缀缺失）
    covered.historyChunks[0]?.push({ seq: 99, kind: 'user', tokens: 3 });
    const viewFn = def.wire?.view as (s: ProjectionState) => ReturnType<typeof buildCompressionView>;
    const v1 = viewFn(covered);
    expect(v1.textsPending).toBe(true);
    await flush();
    expect(fake.defs.length).toBeGreaterThanOrEqual(2); // heal 释放重注册
    // 重放：新 definition 全量 fold 同事件，捕获完整
    const def2 = fake.defs[fake.defs.length - 1] as Def;
    const replayed = fold(def2, [userEv(1, 'covered user text')]);
    const v2 = (def2.wire?.view as typeof viewFn)(replayed);
    expect(v2.textsPending).toBe(false);
    expect(compressionViewSchema.parse(v2)).toEqual(v2);
  });

  it('坏 state → 空视图不抛（R6）', async () => {
    const fake = makeFake({ wireCaps: true });
    const adapter = new HostAdapter(fake.ctx, undefined, { config: DEFAULT_PLUGIN_CONFIG });
    await adapter.registerProjectionUnit();
    const def = fake.defs[0] as Def;
    const viewFn = def.wire?.view as (s: ProjectionState) => ReturnType<typeof buildCompressionView>;
    expect(() => viewFn({} as ProjectionState)).not.toThrow();
    expect(viewFn({} as ProjectionState)).toEqual(emptyCompressionView());
    expect(() => viewFn(null as unknown as ProjectionState)).not.toThrow();
  });

  it('无 config 构造 → candidateTokens=0 不抛', async () => {
    const fake = makeFake({ wireCaps: true });
    const adapter = new HostAdapter(fake.ctx);
    await adapter.registerProjectionUnit();
    const def = fake.defs[0] as Def;
    const state = fold(def, [userEv(1, 'some user text that could be a candidate')]);
    const viewFn = def.wire?.view as (s: ProjectionState) => ReturnType<typeof buildCompressionView>;
    const v = viewFn(state);
    expect(v.totals.candidateTokens).toBe(0);
    expect(v.blocks.every((x) => x.status !== 'candidate')).toBe(true);
  });

  it('单源抽取：surfaceTokensOf 与 #computeStepTokens 同口径、textsCoverHistory 与 getOriginTexts covered 同语义', async () => {
    const fake = makeFake({ wireCaps: true });
    const adapter = new HostAdapter(fake.ctx, undefined, { config: DEFAULT_PLUGIN_CONFIG });
    await adapter.registerProjectionUnit();
    const def = fake.defs[0] as Def;
    const state = fold(def, [userEv(1, 'alpha text'), userEv(2, 'beta text')]);
    const total = state.surfaceChunks.flat().reduce((a, n) => a + n.tokens, 0);
    expect(surfaceTokensOf(state)).toBe(total);
    fake.setCurrent(state);
    const texts = await adapter.getOriginTexts({} as never);
    expect(textsCoverHistory(state, texts ?? new Map())).toBe(true);
    expect(textsCoverHistory(state, new Map())).toBe(false);
  });
});
