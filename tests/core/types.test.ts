import { describe, expect, expectTypeOf, it } from 'vitest';

import { DEFAULT_PLUGIN_CONFIG, type PluginConfig } from '../../src/config.js';
import type {
  GateResult,
  HistoryBlockId,
  Snapshot,
  SurfaceBlockId,
} from '../../src/core/types.js';
import { mintStepTokens } from '../../src/core/types.js';
import {
  makeAssistant,
  makeCheckpoint,
  makeToolResult,
  makeUser,
} from '../fixtures/fake-events.js';

describe('PluginConfig defaults (§12)', () => {
  it('matches the 8 default values from design §12', () => {
    const config: PluginConfig = DEFAULT_PLUGIN_CONFIG;

    expect(config.enabled).toBe(true);
    expect(config.growthTokens).toBe(50000);
    expect(config.growthMeasurement).toBe('anchor');
    expect(config.emergencyPct).toBe(0.95);
    expect(config.preserveRecentBlocks).toBe(3);
    expect(config.nudgeCooldownSteps).toBe(5);
    expect(config.deferThreshold).toBe(3);
    expect(config.maxDeferBackoff).toBe(8);
    expect(config.promptLocale).toBe('auto');
  });

  it('has exactly the 11 fields of §12+P1 §9 (no extra, no missing)', () => {
    expect(Object.keys(DEFAULT_PLUGIN_CONFIG).sort()).toEqual([
      'deferThreshold',
      'emergencyPct',
      'enabled',
      'growthMeasurement',
      'growthTokens',
      'maxDeferBackoff',
      'minCandidateTokens',
      'minNudgeTokens',
      'nudgeCooldownSteps',
      'preserveRecentBlocks',
      'promptLocale',
    ]);
  });
});

describe('block id types', () => {
  it('SurfaceBlockId is b<number> and HistoryBlockId is h<number>', () => {
    const surfaceId: SurfaceBlockId = 'b3';
    const historyId: HistoryBlockId = 'h7';

    expect(surfaceId).toBe('b3');
    expect(historyId).toBe('h7');
    expectTypeOf<SurfaceBlockId>().toEqualTypeOf<`b${number}`>();
    expectTypeOf<HistoryBlockId>().toEqualTypeOf<`h${number}`>();
  });
});

describe('Snapshot bridge type', () => {
  it('bridge is ReadonlyMap<SurfaceBlockId, HistoryBlockId[]>', () => {
    expectTypeOf<Snapshot['bridge']>().toEqualTypeOf<
      ReadonlyMap<SurfaceBlockId, HistoryBlockId[]>
    >();
  });

  it('carries generation, blocks, meter, lock, openTurn and optional route', () => {
    const snapshot: Snapshot = {
      generation: 1,
      surfaceBlocks: [
        { id: 'b0', kind: 'user', seqs: [1], tokens: 10, tier: 0 },
      ],
      historyBlocks: [
        { id: 'h0', kind: 'user', seqs: [1], tokens: 10, tier: 0, shadowed: false },
      ],
      bridge: new Map<SurfaceBlockId, HistoryBlockId[]>([['b0', ['h0']]]),
      meter: { stepTokens: mintStepTokens(10), contextWindow: 200000 },
      lock: {},
      openTurn: 2,
      counts: { modelStepsCompleted: 0, compressCompleted: 0, nativeCompressCompleted: 0, toolCalls: {} },
      compressTransactions: [],
    };

    expect(snapshot.bridge.get('b0')).toEqual(['h0']);
    expect(snapshot.lock.active).toBeUndefined();
    expect(snapshot.route).toBeUndefined();
    expect(snapshot.openTurn).toBe(2);
    expect(Object.keys(snapshot).sort()).toEqual([
      'bridge',
      'compressTransactions',
      'counts',
      'generation',
      'historyBlocks',
      'lock',
      'meter',
      'openTurn',
      'surfaceBlocks',
    ]);
  });

  it('openTurn is null between turns', () => {
    expectTypeOf<Snapshot['openTurn']>().toEqualTypeOf<number | null>();
    const snapshot: Snapshot = {
      generation: 0,
      surfaceBlocks: [],
      historyBlocks: [],
      bridge: new Map(),
      meter: { stepTokens: mintStepTokens(0) },
      lock: {},
      openTurn: null,
      counts: { modelStepsCompleted: 0, compressCompleted: 0, nativeCompressCompleted: 0, toolCalls: {} },
      compressTransactions: [],
    };
    expect(snapshot.openTurn).toBeNull();
  });
});

describe('GateResult', () => {
  it('is ok/code/detail/retryable', () => {
    const result: GateResult = {
      ok: false,
      code: 'G7_EMPTY',
      detail: 'empty summary',
      retryable: true,
    };

    expect(result).toEqual({
      ok: false,
      code: 'G7_EMPTY',
      detail: 'empty summary',
      retryable: true,
    });
  });
});

describe('fixture factories', () => {
  it('makeUser builds a user CoreEvent', () => {
    expect(makeUser(1, 'hello')).toEqual({
      seq: 1,
      type: 'user/message',
      nodeKind: 'user',
      text: 'hello',
    });
  });

  it('makeAssistant builds an assistant CoreEvent', () => {
    expect(makeAssistant(2, 'hi')).toEqual({
      seq: 2,
      type: 'assistant/message',
      nodeKind: 'assistant',
      text: 'hi',
    });
  });

  it('makeToolResult builds a tool-result CoreEvent', () => {
    expect(makeToolResult(3, 'result')).toEqual({
      seq: 3,
      type: 'tool/result',
      nodeKind: 'tool-result',
      text: 'result',
    });
  });

  it('makeCheckpoint builds a checkpoint CoreEvent carrying compactionId and sourceEventSeqs', () => {
    expect(makeCheckpoint(4, 'c1', [1, 2, 3])).toEqual({
      seq: 4,
      type: 'user/message',
      nodeKind: 'checkpoint',
      text: '',
      compactionId: 'c1',
      sourceEventSeqs: [1, 2, 3],
    });
  });

  it('makeCheckpoint copies sourceEventSeqs (no aliasing of the caller array)', () => {
    const sources = [1, 2];
    const event = makeCheckpoint(5, 'c2', sources);
    sources.push(99);

    expect(event.sourceEventSeqs).toEqual([1, 2]);
  });
});
