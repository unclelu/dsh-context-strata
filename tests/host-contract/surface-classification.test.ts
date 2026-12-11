/**
 * S13 — exhaustive surface classification contract probe
 * （docs/superpowers/specs/2026-12-11-ptc-surface-classification-design.md §5.3）。
 *
 * 对宿主 `KNOWN_SESSION_EVENT_TYPES` 全集逐类型断言：strata 翻译的节点资格
 * （`translateSessionEvent` 的 `nodeKind` 是否定义）与宿主
 * `isSurfaceEligibleType` 完全一致。宿主新增任何事件类型自动进入枚举，
 * 用例数随宿主增长而增长，无需人手补清单。
 *
 * 样本构造：每类型合成富载荷 data（同时带 `message.content` 与顶层
 * `content` 数组、text 块各一份），专测形状撞名——节点资格不得由 payload
 * 形状决定；eligible 五类型另断言 kind 映射确切值。检查点 source 不注入，
 * 故 `user/message` 断言 `user`（非 `checkpoint`）。
 */
import { describe, expect, it } from 'vitest';
import { translateSessionEvent } from '../../src/host/adapter.js';
import { loadHostModule, probeLog } from './harness.js';

describe('S13 exhaustive surface classification', () => {
  it('node eligibility matches host isSurfaceEligibleType for every known event type', async () => {
    const mod = await loadHostModule('dsh-session/lib/index.js');
    const known: Set<string> = mod.KNOWN_SESSION_EVENT_TYPES;
    const eligible: (t: string) => boolean = mod.isSurfaceEligibleType;
    const KIND_OF: Record<string, string> = {
      'system/message': 'system', 'developer/message': 'developer',
      'user/message': 'user', 'assistant/message': 'assistant', 'tool/result': 'tool-result',
    };
    const eligibleSeen: string[] = [];
    for (const type of known) {
      const ev = translateSessionEvent({
        seq: 1, type,
        data: {
          message: { role: 'user', content: [{ type: 'text', text: 'probe' }] },
          content: [{ type: 'text', text: 'probe' }],
        },
      } as never);
      const isEligible = eligible(type);
      if (isEligible) eligibleSeen.push(type);
      expect(ev.nodeKind !== undefined, type).toBe(isEligible);
      if (type in KIND_OF) expect(ev.nodeKind, type).toBe(KIND_OF[type]);
    }
    expect(known.size).toBeGreaterThan(0);
    expect([...eligibleSeen].sort()).toEqual(Object.keys(KIND_OF).sort());
    probeLog(`[S13] enumerated ${known.size} known event types`);
  });

  it('eligible event with empty content keeps its nodeKind', async () => {
    // 前序评审 carry 的 Minor 闭合：空 content 的 eligible 事件节点资格保留规则
    // 无锁定用例——资格只由类型 eligibility 决定，与消息内容是否为空无关。
    const ev = translateSessionEvent({
      seq: 1, type: 'system/message',
      data: {
        message: { role: 'system', content: [] },
        content: [],
      },
    } as never);
    expect(ev.nodeKind).toBeDefined();
    expect(ev.nodeKind).toBe('system');
    probeLog('[S13] empty-content eligible event (system/message) keeps nodeKind=system');
  });
});
