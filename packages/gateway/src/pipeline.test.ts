import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { Caveat, MandateToken } from '@mandate/core';

import { harness } from './testkit.js';

const HOUR = 3_600_000;
let h: ReturnType<typeof harness>;

beforeEach(() => {
  h = harness();
});
afterEach(() => {
  h.cleanup();
});

function grant(over: { tool?: string; caveats?: Caveat[] } = {}): MandateToken {
  return h.gateway.mintGrant({
    tool: over.tool ?? 'fs.write',
    caveats: over.caveats ?? [{ kind: 'path_prefix', value: h.repo }],
    ttlMs: HOUR,
  });
}

describe('正常流：七步全过', () => {
  test('写入被重写到工作区，原始仓库不受影响', async () => {
    const token = grant();
    const outcome = await h.gateway.handle({
      token,
      tool: 'fs.write',
      args: { path: join(h.repo, 'src', 'b.ts'), content: 'export const b = 2;' },
    });
    expect(outcome.ok).toBe(true);
    expect(existsSync(join(h.worktree, 'src', 'b.ts'))).toBe(true);
    expect(existsSync(join(h.repo, 'src', 'b.ts'))).toBe(false);
    expect(readFileSync(join(h.worktree, 'src', 'b.ts'), 'utf8')).toBe('export const b = 2;');
  });

  test('handler 收到的是重写后的真实路径，不是逻辑路径', async () => {
    await h.gateway.handle({
      token: grant(),
      tool: 'fs.write',
      args: { path: join(h.repo, 'src', 'c.ts'), content: 'x' },
    });
    expect(h.handled[0]?.args['path']).toBe(join(h.worktree, 'src', 'c.ts'));
  });

  test('非路径参数原样透传', async () => {
    const token = grant({
      tool: 'shell.exec',
      caveats: [{ kind: 'arg_equals', key: 'bin', value: 'git' }],
    });
    await h.gateway.handle({ token, tool: 'shell.exec', args: { bin: 'git', argv: ['status'] } });
    expect(h.handled[0]?.args).toEqual({ bin: 'git', argv: ['status'] });
  });

  test('readOnly 工具同样走重写（读的是工作区）', async () => {
    const token = grant({ tool: 'fs.read', caveats: [{ kind: 'path_prefix', value: h.repo }] });
    const outcome = await h.gateway.handle({
      token,
      tool: 'fs.read',
      args: { path: join(h.repo, 'src', 'a.ts') },
    });
    expect(outcome.ok).toBe(true);
    expect(h.handled[0]?.args['path']).toBe(join(h.worktree, 'src', 'a.ts'));
  });

  test('read-your-writes：读得到自己刚写进去的内容', async () => {
    const path = join(h.repo, 'src', 'a.ts');
    await h.gateway.handle({
      token: grant(),
      tool: 'fs.write',
      args: { path, content: 'export const a = 2;' },
    });
    await h.gateway.handle({
      token: grant({ tool: 'fs.read', caveats: [{ kind: 'path_prefix', value: h.repo }] }),
      tool: 'fs.read',
      args: { path },
    });
    // handler 拿到的是工作区里的那份，而不是仓库里的旧版本
    const readPath = String(h.handled[1]?.args['path']);
    expect(readPath).toBe(join(h.worktree, 'src', 'a.ts'));
    expect(readFileSync(readPath, 'utf8')).toBe('export const a = 2;');
    expect(readFileSync(join(h.repo, 'src', 'a.ts'), 'utf8')).toBe('export const a = 1;\n');
  });

  test('sideEffect 工具入队而不执行', async () => {
    const token = grant({ tool: 'git.push', caveats: [] });
    const outcome = await h.gateway.handle({ token, tool: 'git.push', args: { remote: 'origin' } });
    expect(outcome.ok).toBe(true);
    expect(outcome.ok && outcome.value.queued).toBe(true);
    expect(h.handled).toHaveLength(0);
    expect(h.intents).toEqual([
      {
        tool: 'git.push',
        args: { remote: 'origin' },
        jti: token.jti,
        queuedAt: expect.any(String),
      },
    ]);
  });

  test('入队同样消耗配额（授权已经用掉了）', async () => {
    const token = grant({ tool: 'git.push', caveats: [] });
    await h.gateway.handle({ token, tool: 'git.push', args: {} });
    expect(h.gateway.callCount(token.jti)).toBe(1);
  });
});

describe('trace 落盘', () => {
  test('成功调用留下 call + ok，且记 argsDigest 与 resultDigest', async () => {
    const token = grant();
    await h.gateway.handle({
      token,
      tool: 'fs.write',
      args: { path: join(h.repo, 'a.txt'), content: 'x' },
    });
    const events = h.trace.read();
    const call = events.find((e) => e.event === 'call');
    const ok = events.find((e) => e.event === 'ok');
    expect(call?.tool).toBe('fs.write');
    expect(call?.jti).toBe(token.jti);
    expect(call?.argsDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(ok?.meta?.['resultDigest']).toMatch(/^[0-9a-f]{64}$/);
  });

  test('trace 里不出现原始参数内容（只留摘要）', async () => {
    await h.gateway.handle({
      token: grant(),
      tool: 'fs.write',
      args: { path: join(h.repo, 'secret.txt'), content: 'TEST_super_secret_value' },
    });
    const raw = readFileSync(join(h.traceDir, 'task-1.jsonl'), 'utf8');
    expect(raw).not.toContain('TEST_super_secret_value');
  });

  test('mint 也落 trace', async () => {
    const token = grant();
    const mintEvent = h.trace.read().find((e) => e.event === 'mint');
    expect(mintEvent?.jti).toBe(token.jti);
    expect(mintEvent?.tool).toBe('fs.write');
  });

  test('seq 在同一 task 内单调递增且无重复', async () => {
    const token = grant({
      caveats: [{ kind: 'path_prefix', value: h.repo }],
    });
    for (let i = 0; i < 5; i += 1) {
      await h.gateway.handle({
        token,
        tool: 'fs.write',
        args: { path: join(h.repo, `f${i}.txt`), content: 'x' },
      });
      await h.gateway.handle({ token, tool: 'fs.write', args: { path: '/etc/passwd' } });
    }
    const seqs = h.trace.read().map((e) => e.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(new Set(seqs).size).toBe(seqs.length);
  });

  test('每行都是合法 JSONL，taskId/taskClass 一致', async () => {
    await h.gateway.handle({
      token: grant(),
      tool: 'fs.write',
      args: { path: join(h.repo, 'a.txt') },
    });
    const lines = readFileSync(join(h.traceDir, 'task-1.jsonl'), 'utf8').trim().split('\n');
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      const event = JSON.parse(line) as Record<string, unknown>;
      expect(event['taskId']).toBe('task-1');
      expect(event['taskClass']).toBe('refactor');
    }
  });
});
