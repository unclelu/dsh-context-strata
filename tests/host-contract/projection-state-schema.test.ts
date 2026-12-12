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
import { projectionStateSchema } from '../../src/host/adapter.js';
import {
  deserializeProjectionState,
  serializeProjectionState,
} from '../../src/host/projection-unit.js';
import { makeStanding, makeSystem, makeUser } from '../fixtures/fake-events.js';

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
    expect(parsed.surfaceNodes.map((n: { standingKey?: string }) => n.standingKey)).toEqual([
      undefined,
      'runtime-context:snapshot',
    ]);
  });

  it('无 key 的节点仍合法（旧会话增量折叠后不带该字段）', () => {
    const { parsed } = roundTripViaSchema([makeSystem(0, 'sys!!!'), makeStanding(1, 'legacy')]);
    expect(parsed.surfaceNodes).toHaveLength(1);
    expect('standingKey' in parsed.surfaceNodes[0]).toBe(false);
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
