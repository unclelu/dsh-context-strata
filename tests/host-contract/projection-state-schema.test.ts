/**
 * 投影状态 schema 与 v5 恢复路径（standing 分级设计 §4.3.4，评审 B2）。
 *
 * 注册面 node schema 是 `.strict()`：v5 行里节点多出 `standingKey` 时，
 * 恢复期 `stateSchema.parse` 会抛错——表现是「装上当天好用、重启后整片坏」。
 * 这条只能在恢复路径暴露，故直接对注册用 schema 断言。
 */
import { describe, expect, it } from 'vitest';

import { reduceEvents } from '../../src/core/projection.js';
import { buildSnapshot } from '../../src/core/snapshot.js';
import { mintStepTokens } from '../../src/core/types.js';
import { mintStrataCompactionId, projectionStateSchema } from '../../src/host/adapter.js';
import {
  deserializeProjectionState,
  serializeProjectionState,
} from '../../src/host/projection-unit.js';
import { makeReplaceCheckpoint, makeStanding, makeSystem, makeUser, makeAssistant } from '../fixtures/fake-events.js';

/** 走一遍「持久化 → 反序列化 → 注册面 parse」，即重启恢复的实际顺序。 */
function roundTripViaSchema(events: Parameters<typeof reduceEvents>[0]) {
  const state = reduceEvents(events);
  const json = serializeProjectionState(state);
  const restored = deserializeProjectionState(json);
  return { restored, parsed: projectionStateSchema().parse(restored) };
}

describe('投影状态 schema 接受 standingKey（B2）', () => {
  it('带 key 的 v5 节点通过 .strict() schema，key 原样保留', () => {
    const { parsed } = roundTripViaSchema([
      makeSystem(0, 'sys!!!'),
      makeUser(1, 'u1'),
      makeStanding(2, 'snap-1', 'runtime-context:snapshot'),
    ]);
    expect(parsed.surfaceChunks.flat().map((n: { standingKey?: string }) => n.standingKey)).toEqual([
      undefined,
      'runtime-context:snapshot',
    ]);
  });

  it('无 key 的节点仍合法（旧会话增量折叠后不带该字段）', () => {
    const { parsed } = roundTripViaSchema([makeSystem(0, 'sys!!!'), makeStanding(1, 'legacy')]);
    const surface = parsed.surfaceChunks.flat();
    expect(surface).toHaveLength(1);
    expect('standingKey' in surface[0]).toBe(false);
  });

  it('快照侧同源：恢复后的 state 仍能构建出带 key 的 SurfaceBlock（派生面拿得到 key）', () => {
    const { restored } = roundTripViaSchema([
      makeSystem(0, 'sys!!!'),
      makeStanding(1, 'snap-1', 'runtime-context:snapshot'),
    ]);
    const snap = buildSnapshot(restored, { stepTokens: mintStepTokens(1) });
    expect(snap.surfaceBlocks.map((b) => b.standingKey)).toEqual(['runtime-context:snapshot']);
  });
});

/** v7（P2 §6.1）：retiredCheckpointSeqs 与台账 kind 进严格 schema，缺字段在恢复期显形。 */
describe('投影状态 schema 接受 v7 退休集合与台账 kind（P2）', () => {
  it('带退休集合与 kind 的 v7 状态往返 parse 不抛且字段保留', () => {
    const { restored, parsed } = roundTripViaSchema([
      makeSystem(0, 'sys!!!'),
      makeUser(1, 'u1'),
      makeAssistant(2, 'a1'),
      makeReplaceCheckpoint(5, 'strata:retire:t1-rand', [2], 'retired checkpoint pointer'),
    ]);
    expect(restored.retiredCheckpointSeqs).toEqual([5]);
    expect(parsed.retiredCheckpointSeqs).toEqual([5]);
  });

  it('缺 retiredCheckpointSeqs 的旧形状 JSON 被 deserialize 拒绝', () => {
    const state = reduceEvents([makeUser(1, 'u1')]);
    const rec = JSON.parse(serializeProjectionState(state)) as Record<string, unknown>;
    delete rec.retiredCheckpointSeqs;
    expect(() => deserializeProjectionState(JSON.stringify(rec))).toThrow(/retiredCheckpointSeqs/);
  });

  it('mintStrataCompactionId：无参形状不变，带种类段插在前缀之后', () => {
    expect(mintStrataCompactionId()).toMatch(/^strata:[0-9a-z]+-[0-9a-z]+$/);
    expect(mintStrataCompactionId('compress')).toMatch(/^strata:[0-9a-z]+-[0-9a-z]+$/);
    expect(mintStrataCompactionId('retire')).toMatch(/^strata:retire:[0-9a-z]+-[0-9a-z]+$/);
    expect(mintStrataCompactionId('rewrite')).toMatch(/^strata:rewrite:/);
    expect(mintStrataCompactionId('restore')).toMatch(/^strata:restore:/);
  });
});

/** v8（clone 分块）：两视图节点表为 chunks 分组形状，旧 v7 形状须被双面拒绝。 */
describe('projection state schema v8', () => {
  it('chunks 正例 parse 成功且 flat seqs 与构造一致', () => {
    const { restored, parsed } = roundTripViaSchema([
      makeSystem(0, 'sys!!!'),
      makeUser(1, 'u1'),
      makeAssistant(2, 'a1'),
    ]);
    expect(restored.surfaceChunks.every((chunk) => Array.isArray(chunk))).toBe(true);
    expect(parsed.surfaceChunks.flat().map((n: { seq: number }) => n.seq)).toEqual([1, 2]);
    expect(parsed.historyChunks.flat().map((n: { seq: number }) => n.seq)).toEqual([1, 2]);
  });

  it('嵌套 bogus 字段被 .strict() 拒收', () => {
    const { restored } = roundTripViaSchema([makeUser(1, 'u1')]);
    // @ts-ignore -- structuredClone 运行时存在，项目 lib 无 DOM/Node 类型面
    const broken = structuredClone(restored) as any;
    broken.surfaceChunks[0][0].bogus = 1;
    expect(() => projectionStateSchema().parse(broken)).toThrow(/unrecognized key/i);
  });

  it('deserializeProjectionState 缺 surfaceChunks 抛错且信息含字段名', () => {
    const state = reduceEvents([makeUser(1, 'u1')]);
    const rec = JSON.parse(serializeProjectionState(state)) as Record<string, unknown>;
    delete rec.surfaceChunks;
    expect(() => deserializeProjectionState(JSON.stringify(rec))).toThrow(/surfaceChunks/);
  });

  it('deserializeProjectionState 错型（string）抛错且信息含字段名', () => {
    const state = reduceEvents([makeUser(1, 'u1')]);
    const rec = JSON.parse(serializeProjectionState(state)) as Record<string, unknown>;
    rec.surfaceChunks = 'not-an-array';
    expect(() => deserializeProjectionState(JSON.stringify(rec))).toThrow(/surfaceChunks/);
  });

  it('v7 形状 JSON（旧键 + flat 节点）parse 与 deserialize 俱拒', () => {
    const state = reduceEvents([makeUser(1, 'u1'), makeAssistant(2, 'a1')]);
    const rec = JSON.parse(serializeProjectionState(state)) as Record<string, unknown>;
    // v7 形状样本（豁免 grep 清零）：旧键手工重塑为 flat 节点、删 chunks 键，模拟升级前的持久化行。
    rec.surfaceNodes = state.surfaceChunks.flat(); // v7 形状样本（豁免 grep 清零）
    rec.historyNodes = state.historyChunks.flat(); // v7 形状样本（豁免 grep 清零）
    delete rec.surfaceChunks;
    delete rec.historyChunks;
    expect(() => projectionStateSchema().parse(rec)).toThrow();
    expect(() => deserializeProjectionState(JSON.stringify(rec))).toThrow(/surfaceChunks/);
  });
});
