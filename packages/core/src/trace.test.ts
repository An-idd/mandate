import { describe, expect, test } from 'vitest';
import { parseEvent, serializeEvent } from './trace.js';
import type { TraceEvent } from './trace.js';

const base: TraceEvent = {
  ts: '2026-01-01T00:00:00.000Z',
  taskId: 'task-1',
  taskClass: 'refactor',
  seq: 0,
  event: 'call',
};

describe('serializeEvent', () => {
  test('产出单行 JSON，不含换行（JSONL 前提）', () => {
    const line = serializeEvent(base);
    expect(line).not.toContain('\n');
    expect(JSON.parse(line)).toEqual(base);
  });

  test('key 顺序确定，与字段书写顺序无关（replay diff 的前提）', () => {
    const shuffled = {
      seq: 0,
      event: 'call',
      taskClass: 'refactor',
      taskId: 'task-1',
      ts: '2026-01-01T00:00:00.000Z',
    } as TraceEvent;
    expect(serializeEvent(shuffled)).toBe(serializeEvent(base));
  });

  test('可选字段全带上也能序列化', () => {
    const full: TraceEvent = {
      ...base,
      event: 'human_decision',
      tool: 'git.push',
      jti: '01890a5d-ac96-774b-bcce-b302099a8057',
      argsDigest: 'a'.repeat(64),
      reason: 'NEEDS_APPROVAL',
      human: { decision: 'approve', reason: 'ok' },
      meta: { branch: 'main' },
    };
    expect(parseEvent(serializeEvent(full))).toEqual({ ok: true, value: full });
  });

  test('undefined 的可选字段不出现在输出里', () => {
    expect(serializeEvent({ ...base, tool: undefined })).toBe(serializeEvent(base));
  });
});

describe('parseEvent', () => {
  test('往返一致', () => {
    expect(parseEvent(serializeEvent(base))).toEqual({ ok: true, value: base });
  });

  test('向后兼容：未知的多余字段可解析且被保留', () => {
    const line = JSON.stringify({ ...base, futureField: 'x', nested: { a: 1 } });
    const r = parseEvent(line);
    expect(r.ok).toBe(true);
    expect(r.ok && r.value).toMatchObject({ ...base, futureField: 'x' });
  });

  test.each([
    ['不是 JSON', 'not json'],
    ['空行', ''],
    ['JSON 但不是对象', '[1,2]'],
    ['缺 taskId', JSON.stringify({ ...base, taskId: undefined })],
    ['event 不在枚举内', JSON.stringify({ ...base, event: 'sudo' })],
    ['seq 是负数', JSON.stringify({ ...base, seq: -1 })],
    ['seq 不是整数', JSON.stringify({ ...base, seq: 1.5 })],
    ['human.decision 非法', JSON.stringify({ ...base, human: { decision: 'maybe' } })],
    ['meta 值不是字符串', JSON.stringify({ ...base, meta: { k: 1 } })],
  ])('%s → 解析失败并给出可读原因', (_label, line) => {
    const r = parseEvent(line);
    expect(r.ok).toBe(false);
    expect(r.ok === false && r.reason.detail.length).toBeGreaterThan(0);
  });
});
