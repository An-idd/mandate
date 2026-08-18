import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { serializeEvent } from '@mandate/core';
import type { Caveat, MandateToken } from '@mandate/core';

import { replayCallCounts } from './trace-sink.js';
import { harness } from './testkit.js';

const HOUR = 3_600_000;
let h: ReturnType<typeof harness>;

beforeEach(() => {
  h = harness();
});
afterEach(() => {
  h.cleanup();
});

function grant(caveats: Caveat[]): MandateToken {
  return h.gateway.mintGrant({ tool: 'fs.write', caveats, ttlMs: HOUR });
}

describe('崩溃恢复：从 trace 重放 callCount（SPEC §2.3）', () => {
  test('kill-restart 后 callCount 与崩溃前一致', async () => {
    const token = grant([
      { kind: 'path_prefix', value: h.repo },
      { kind: 'max_calls', value: 5 },
    ]);
    for (let i = 0; i < 3; i += 1) {
      await h.gateway.handle({
        token,
        tool: 'fs.write',
        args: { path: join(h.repo, `f${i}.txt`), content: 'x' },
      });
    }
    expect(h.gateway.callCount(token.jti)).toBe(3);

    // 进程被 kill：内存态全丢，只剩磁盘上的 JSONL
    const revived = h.restart();
    expect(revived.callCount(token.jti)).toBe(3);
  });

  test('重启后配额继续扣，用满即拒（不会白送一次）', async () => {
    const token = grant([
      { kind: 'path_prefix', value: h.repo },
      { kind: 'max_calls', value: 2 },
    ]);
    await h.gateway.handle({
      token,
      tool: 'fs.write',
      args: { path: join(h.repo, 'a.txt'), content: 'x' },
    });

    const revived = h.restart();
    expect(
      (
        await revived.handle({
          token,
          tool: 'fs.write',
          args: { path: join(h.repo, 'b.txt'), content: 'x' },
        })
      ).ok,
    ).toBe(true);

    const outcome = await revived.handle({
      token,
      tool: 'fs.write',
      args: { path: join(h.repo, 'c.txt'), content: 'x' },
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.ok === false && outcome.reason.code).toBe('VERIFY_CALLS_EXHAUSTED');
  });

  test('single_use 凭证跨重启依然只能用一次', async () => {
    const token = grant([
      { kind: 'path_prefix', value: h.repo },
      { kind: 'single_use', value: true },
    ]);
    await h.gateway.handle({
      token,
      tool: 'fs.write',
      args: { path: join(h.repo, 'a.txt'), content: 'x' },
    });
    const outcome = await h
      .restart()
      .handle({ token, tool: 'fs.write', args: { path: join(h.repo, 'b.txt'), content: 'x' } });
    expect(outcome.ok === false && outcome.reason.code).toBe('VERIFY_CALLS_EXHAUSTED');
  });

  test('被拒的调用不进恢复计数（blocked 不算配额）', async () => {
    const token = grant([
      { kind: 'path_prefix', value: h.repo },
      { kind: 'max_calls', value: 2 },
    ]);
    for (let i = 0; i < 4; i += 1) {
      await h.gateway.handle({ token, tool: 'fs.write', args: { path: '/etc/passwd' } });
    }
    expect(h.restart().callCount(token.jti)).toBe(0);
  });

  test('重启后 seq 接着往下走，不从 0 重来', async () => {
    const token = grant([{ kind: 'path_prefix', value: h.repo }]);
    await h.gateway.handle({
      token,
      tool: 'fs.write',
      args: { path: join(h.repo, 'a.txt'), content: 'x' },
    });
    const before = h.trace.read();
    const revived = h.restart();
    await revived.handle({
      token,
      tool: 'fs.write',
      args: { path: join(h.repo, 'b.txt'), content: 'x' },
    });

    const after = JSON.parse(
      readFileSync(join(h.traceDir, 'task-1.jsonl'), 'utf8').trim().split('\n').at(-1) ?? '{}',
    ) as { seq: number };
    expect(after.seq).toBeGreaterThan(before.at(-1)?.seq ?? 0);
  });

  test('吊销跨重启依然生效（控制面 sidecar，不进 trace）', async () => {
    const token = grant([{ kind: 'path_prefix', value: h.repo }]);
    h.gateway.revoke(token.jti, { reason: 'human_recall', by: 'cli-approver' });

    const revived = h.restart();
    const outcome = await revived.handle({
      token,
      tool: 'fs.write',
      args: { path: join(h.repo, 'a.txt'), content: 'x' },
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.ok === false && outcome.reason.code).toBe('VERIFY_REVOKED');
    // 重启后的 gateway 用的是新 sink，断言直接读文件最后一行
    const lastLine = readFileSync(join(h.traceDir, 'task-1.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .at(-1);
    expect((JSON.parse(lastLine ?? '{}') as { reason?: string }).reason).toBe('VERIFY_REVOKED');
  });

  test('吊销写进 state/revocations.jsonl，不污染 trace', () => {
    const token = grant([]);
    h.gateway.revoke(token.jti, { reason: 'human_recall', by: 'cli-approver' });

    const raw = readFileSync(join(h.stateDir, 'revocations.jsonl'), 'utf8').trim().split('\n');
    expect(raw).toHaveLength(1);
    expect(JSON.parse(raw[0] ?? '{}')).toEqual({
      jti: token.jti,
      ts: expect.any(String),
      reason: 'human_recall',
      by: 'cli-approver',
    });
    // 账本里不该出现吊销记录（Hard rule #5：trace schema 不动）
    expect(h.trace.read().some((e) => JSON.stringify(e).includes('human_recall'))).toBe(false);
  });

  test('吊销只追加：连续吊销两枚，两条都在', () => {
    const a = grant([]);
    const b = grant([]);
    h.gateway.revoke(a.jti);
    h.gateway.revoke(b.jti);
    expect(h.restart().callCount(a.jti)).toBe(0);
    expect(h.revocations.list().map((e) => e.jti)).toEqual([a.jti, b.jti]);
  });

  test('级联吊销：吊父凭证，衰减出去的子凭证一并失效', async () => {
    const parent = grant([{ kind: 'path_prefix', value: h.repo }]);
    const child = h.gateway.attenuate(parent, { caveats: [{ kind: 'single_use', value: true }] });
    expect(child.ok).toBe(true);
    if (!child.ok) return;
    expect(child.value.parent).toBe(parent.jti);

    h.gateway.revoke(parent.jti, { reason: 'human_recall', by: 'cli-approver' });

    const outcome = await h.gateway.handle({
      token: child.value,
      tool: 'fs.write',
      args: { path: join(h.repo, 'a.txt'), content: 'x' },
    });
    expect(outcome.ok === false && outcome.reason.code).toBe('VERIFY_REVOKED');
  });

  test('级联吊销覆盖整条委托链（孙子也失效）', async () => {
    const parent = grant([{ kind: 'path_prefix', value: h.repo }]);
    const child = h.gateway.attenuate(parent, { caveats: [{ kind: 'max_calls', value: 3 }] });
    if (!child.ok) return;
    const grandchild = h.gateway.attenuate(child.value, {
      caveats: [{ kind: 'single_use', value: true }],
    });
    if (!grandchild.ok) return;

    h.gateway.revoke(parent.jti);

    expect(
      h.revocations
        .list()
        .map((e) => e.jti)
        .sort(),
    ).toEqual([parent.jti, child.value.jti, grandchild.value.jti].sort());
  });

  test('级联吊销跨重启依然生效（谱系也从 trace 重放）', async () => {
    const parent = grant([{ kind: 'path_prefix', value: h.repo }]);
    const child = h.gateway.attenuate(parent, { caveats: [{ kind: 'single_use', value: true }] });
    if (!child.ok) return;

    // 先重启，再吊销：谱系必须从 trace 的 attenuate 事件重建出来
    const revived = h.restart();
    revived.revoke(parent.jti);

    const outcome = await revived.handle({
      token: child.value,
      tool: 'fs.write',
      args: { path: join(h.repo, 'a.txt'), content: 'x' },
    });
    expect(outcome.ok === false && outcome.reason.code).toBe('VERIFY_REVOKED');
  });

  test('已吊销的凭证不能再衰减（否则能靠"生孩子"复活权限）', () => {
    const parent = grant([{ kind: 'path_prefix', value: h.repo }]);
    h.gateway.revoke(parent.jti, { reason: 'human_recall', by: 'cli-approver' });

    const child = h.gateway.attenuate(parent, { caveats: [{ kind: 'single_use', value: true }] });
    expect(child.ok).toBe(false);
    expect(child.ok === false && child.reason.code).toBe('SOURCE_INVALID');
    expect(child.ok === false && child.reason).toMatchObject({ detail: 'REVOKED' });
  });

  test('吊销后不能衰减这条约束跨重启保持', () => {
    const parent = grant([{ kind: 'path_prefix', value: h.repo }]);
    h.gateway.revoke(parent.jti);
    const revived = h.restart();
    expect(revived.attenuate(parent, { caveats: [{ kind: 'single_use', value: true }] }).ok).toBe(
      false,
    );
  });

  test('谱系约定（jti 记子、meta.parent 记父）确实写进了 trace', () => {
    const parent = grant([]);
    const child = h.gateway.attenuate(parent, { caveats: [{ kind: 'single_use', value: true }] });
    if (!child.ok) return;
    const event = h.trace.read().find((e) => e.event === 'attenuate');
    expect(event?.jti).toBe(child.value.jti);
    expect(event?.meta?.['parent']).toBe(parent.jti);
  });

  test('三代委托链：重启后吊销祖父，三代全进登记簿', async () => {
    const grandparent = grant([{ kind: 'path_prefix', value: h.repo }]);
    const parent = h.gateway.attenuate(grandparent, {
      caveats: [{ kind: 'max_calls', value: 3 }],
    });
    if (!parent.ok) return;
    const child = h.gateway.attenuate(parent.value, {
      caveats: [{ kind: 'single_use', value: true }],
    });
    if (!child.ok) return;

    // 重启：谱系必须完全从 trace 的 attenuate 事件重建
    const revived = h.restart();
    revived.revoke(grandparent.jti, { reason: 'human_recall', by: 'cli-approver' });

    const ledger = readFileSync(join(h.stateDir, 'revocations.jsonl'), 'utf8');
    for (const jti of [grandparent.jti, parent.value.jti, child.value.jti]) {
      expect(ledger).toContain(`"jti":"${jti}"`);
    }
    const outcome = await revived.handle({
      token: child.value,
      tool: 'fs.write',
      args: { path: join(h.repo, 'a.txt'), content: 'x' },
    });
    expect(outcome.ok === false && outcome.reason.code).toBe('VERIFY_REVOKED');
  });

  test('衰减失败时不登记谱系，也不落 attenuate 事件', () => {
    const parent = grant([]);
    const bad = h.gateway.attenuate(parent, {});
    expect(bad.ok).toBe(false);
    expect(h.trace.read().some((e) => e.event === 'attenuate')).toBe(false);
  });

  test('重复吊销同一条链不写重复条目', () => {
    const parent = grant([]);
    const child = h.gateway.attenuate(parent, { caveats: [{ kind: 'single_use', value: true }] });
    if (!child.ok) return;
    h.gateway.revoke(parent.jti);
    h.gateway.revoke(parent.jti);
    expect(h.revocations.list()).toHaveLength(2);
  });

  test('谱系里出现自环时吊销不死循环（trace 可能被写坏或伪造）', () => {
    appendFileSync(
      join(h.traceDir, 'task-1.jsonl'),
      `${JSON.stringify({
        ts: '2026-01-01T00:00:00.000Z',
        taskId: 'task-1',
        taskClass: 'refactor',
        seq: 9999,
        event: 'attenuate',
        jti: 'loop',
        meta: { parent: 'loop' },
      })}\n`,
    );
    const revived = h.restart();
    revived.revoke('loop'); // 没有 seen 守卫的话这里就永远回不来
    const raw = readFileSync(join(h.stateDir, 'revocations.jsonl'), 'utf8');
    expect(raw).toContain('"jti":"loop"');
  });

  test('吊销登记簿被写坏时启动即失败，不静默当作"没人被吊销"', () => {
    h.gateway.revoke(grant([]).jti);
    appendFileSync(join(h.stateDir, 'revocations.jsonl'), 'not-json\n');
    expect(() => h.restart()).toThrow(/吊销登记簿/);
  });

  test('吊销条目结构非法同样启动即失败', () => {
    appendFileSync(join(h.stateDir, 'revocations.jsonl'), '{"jti":123}\n');
    expect(() => h.restart()).toThrow(/吊销登记簿/);
  });

  test('trace 文件被写坏一行时启动即失败，不静默从 0 开始（fail-closed）', () => {
    appendFileSync(join(h.traceDir, 'task-1.jsonl'), 'not-json\n');
    expect(() => h.restart()).toThrow();
  });

  test('未知 event 类型不影响计数（向后兼容，只数 call）', () => {
    const events = [
      { event: 'call', jti: 'a' },
      { event: 'call', jti: 'a' },
      { event: 'blocked', jti: 'a' },
      { event: 'ok', jti: 'a' },
      { event: 'call', jti: 'b' },
      { event: 'call' },
    ].map((e, i) => ({
      ts: '2026-01-01T00:00:00.000Z',
      taskId: 't',
      taskClass: 'c',
      seq: i,
      ...e,
    }));
    const counts = replayCallCounts(events as Parameters<typeof replayCallCounts>[0]);
    expect(counts.get('a')).toBe(2);
    expect(counts.get('b')).toBe(1);
    expect(counts.get('c')).toBeUndefined();
  });

  test('serializeEvent 写出的行能被自己读回来（往返一致）', async () => {
    await h.gateway.handle({
      token: grant([{ kind: 'path_prefix', value: h.repo }]),
      tool: 'fs.write',
      args: { path: join(h.repo, 'a.txt'), content: 'x' },
    });
    const raw = readFileSync(join(h.traceDir, 'task-1.jsonl'), 'utf8').trim().split('\n');
    const parsed = h.trace.read();
    expect(parsed.map(serializeEvent)).toEqual(raw);
  });
});
