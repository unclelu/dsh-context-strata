/**
 * Characterization — stats cursor 接受面矩阵（结构重构阶段 0 锁网）。
 *
 * 在手工 decode（stats/cursor.ts:40-87）上钉住现行接受/拒绝面，后续 zod 化
 * （Task 6b）必须逐格等价，包括易错点：
 * - 超安全整数拒（`Number.isSafeInteger`，裸 `z.number().int()` 会放行
 *   JSON 圆整后的 2^53）；
 * - sessions value 允许负安全整数；count 排序 + null value 拒（其余排序允许）；
 * - facts 键必填但可 null；completedAt 须 ≥0 安全整数；from≤to（同值允许）；
 * - 空 dv/sessionId/sessionIdAt/compactionId 拒；缺键拒；非字符串输入拒；
 * - 未知字段被忽略（decode 重建载荷时丢弃）；超长（>4096）拒。
 */
import { describe, expect, it } from 'vitest';
import {
  decodeStatsCursor,
  encodeStatsCursor,
  type FactsCursorPayload,
  type SessionsCursorPayload,
} from '../../src/stats/cursor.js';

const enc = (payload: unknown): string =>
  Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');

const sessions = (patch: Record<string, unknown> = {}): Record<string, unknown> => ({
  v: 1, shape: 'sessions', sort: 'recent', dv: 'dv1', value: 123, sessionId: 's1', ...patch,
});

const facts = (patch: Record<string, unknown> = {}): Record<string, unknown> => ({
  v: 1, shape: 'facts', from: 10, to: 20, sessionId: 's1', dv: 'dv1',
  completedAt: 100, sessionIdAt: 's1', compactionId: 'c1', ...patch,
});

describe('cursor roundtrip 两形态', () => {
  it('sessions 形态：encode→decode 逐字等价', () => {
    const payload: SessionsCursorPayload = {
      v: 1, shape: 'sessions', sort: 'net', dv: 'dv1', value: -42, sessionId: 's1',
    };
    expect(decodeStatsCursor(encodeStatsCursor(payload))).toEqual(payload);
  });

  it('facts 形态：from/to/sessionId 可 null 且 roundtrip 等价', () => {
    const payload: FactsCursorPayload = {
      v: 1, shape: 'facts', from: null, to: null, sessionId: null, dv: 'dv1',
      completedAt: 0, sessionIdAt: 's1', compactionId: 'c1',
    };
    expect(decodeStatsCursor(encodeStatsCursor(payload))).toEqual(payload);
  });
});

describe('cursor 校验面（sessions）', () => {
  it('未知字段被忽略（decode 重建载荷不带回）', () => {
    const decoded = decodeStatsCursor(enc(sessions({ extra: 'x', other: 1 })));
    expect(decoded).toEqual({
      v: 1, shape: 'sessions', sort: 'recent', dv: 'dv1', value: 123, sessionId: 's1',
    });
  });

  it('count 排序 + null value 拒；recent/net + null value 放行', () => {
    expect(decodeStatsCursor(enc(sessions({ sort: 'count', value: null })))).toBeNull();
    expect(decodeStatsCursor(enc(sessions({ sort: 'recent', value: null })))).not.toBeNull();
    expect(decodeStatsCursor(enc(sessions({ sort: 'net', value: null })))).not.toBeNull();
  });

  it('sessions value 负值允许（仅要求安全整数）', () => {
    expect(decodeStatsCursor(enc(sessions({ value: -5 })))).not.toBeNull();
  });

  it('超安全整数拒：2^53 拒，MAX_SAFE_INTEGER 放行', () => {
    expect(decodeStatsCursor(enc(sessions({ value: 2 ** 53 })))).toBeNull();
    expect(decodeStatsCursor(enc(sessions({ value: Number.MAX_SAFE_INTEGER })))).not.toBeNull();
  });

  it('value 非整数拒（1.5）', () => {
    expect(decodeStatsCursor(enc(sessions({ value: 1.5 })))).toBeNull();
  });

  it('非法 sort、v≠1、空 dv、空 sessionId 拒', () => {
    expect(decodeStatsCursor(enc(sessions({ sort: 'bogus' })))).toBeNull();
    expect(decodeStatsCursor(enc(sessions({ v: 2 })))).toBeNull();
    expect(decodeStatsCursor(enc(sessions({ dv: '' })))).toBeNull();
    expect(decodeStatsCursor(enc(sessions({ sessionId: '' })))).toBeNull();
  });

  it('缺键拒：value/sessionId/sort/dv 任一缺失', () => {
    for (const key of ['value', 'sessionId', 'sort', 'dv']) {
      const obj = sessions();
      delete obj[key];
      expect(decodeStatsCursor(enc(obj)), key).toBeNull();
    }
  });
});

describe('cursor 校验面（facts）', () => {
  it('未知字段被忽略', () => {
    const decoded = decodeStatsCursor(enc(facts({ extra: true })));
    expect(decoded).toEqual({
      v: 1, shape: 'facts', from: 10, to: 20, sessionId: 's1', dv: 'dv1',
      completedAt: 100, sessionIdAt: 's1', compactionId: 'c1',
    });
  });

  it('from>to 拒；from==to 放行', () => {
    expect(decodeStatsCursor(enc(facts({ from: 21, to: 20 })))).toBeNull();
    expect(decodeStatsCursor(enc(facts({ from: 20, to: 20 })))).not.toBeNull();
  });

  it('from/to 键必填但可 null；缺键拒', () => {
    expect(decodeStatsCursor(enc(facts({ from: null, to: null })))).not.toBeNull();
    for (const key of ['from', 'to']) {
      const obj = facts();
      delete obj[key];
      expect(decodeStatsCursor(enc(obj)), key).toBeNull();
    }
  });

  it('from/to 负值与非整数拒', () => {
    expect(decodeStatsCursor(enc(facts({ from: -1 })))).toBeNull();
    expect(decodeStatsCursor(enc(facts({ to: 1.5 })))).toBeNull();
  });

  it('超安全整数拒（from = 2^53）', () => {
    expect(decodeStatsCursor(enc(facts({ from: 2 ** 53 })))).toBeNull();
  });

  it('completedAt：负值拒、缺键拒、0 放行', () => {
    expect(decodeStatsCursor(enc(facts({ completedAt: -1 })))).toBeNull();
    expect(decodeStatsCursor(enc(facts({ completedAt: 0 })))).not.toBeNull();
    const obj = facts();
    delete obj.completedAt;
    expect(decodeStatsCursor(enc(obj))).toBeNull();
  });

  it('facts sessionId：null 放行（键必填）、空串拒、缺键拒', () => {
    expect(decodeStatsCursor(enc(facts({ sessionId: null })))).not.toBeNull();
    expect(decodeStatsCursor(enc(facts({ sessionId: '' })))).toBeNull();
    const obj = facts();
    delete obj.sessionId;
    expect(decodeStatsCursor(enc(obj))).toBeNull();
  });

  it('空 dv/sessionIdAt/compactionId 拒', () => {
    expect(decodeStatsCursor(enc(facts({ dv: '' })))).toBeNull();
    expect(decodeStatsCursor(enc(facts({ sessionIdAt: '' })))).toBeNull();
    expect(decodeStatsCursor(enc(facts({ compactionId: '' })))).toBeNull();
  });
});

describe('cursor 输入面（整体）', () => {
  it('超长拒：decode >4096 字符回 null；encode 越界抛 RangeError', () => {
    expect(decodeStatsCursor('a'.repeat(4097))).toBeNull();
    const big: SessionsCursorPayload = {
      v: 1, shape: 'sessions', sort: 'net', dv: 'd'.repeat(5000), value: 1, sessionId: 's1',
    };
    expect(() => encodeStatsCursor(big)).toThrow(RangeError);
  });

  it('非字符串输入拒（number/null/undefined）', () => {
    expect(decodeStatsCursor(123 as never)).toBeNull();
    expect(decodeStatsCursor(null as never)).toBeNull();
    expect(decodeStatsCursor(undefined as never)).toBeNull();
  });

  it('空串、非法 base64url 字符、非对象 JSON、数组载荷、未知 shape 拒', () => {
    expect(decodeStatsCursor('')).toBeNull();
    expect(decodeStatsCursor('!!!not-base64url!!!')).toBeNull();
    expect(decodeStatsCursor(enc(123))).toBeNull();
    expect(decodeStatsCursor(enc([1, 2]))).toBeNull();
    expect(decodeStatsCursor(enc({ v: 1, shape: 'bogus', dv: 'dv1' }))).toBeNull();
  });
});
