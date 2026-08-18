import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import type { Caveat, MandateToken } from '@mandate/core';

import { autoApprover, cliApprover } from './approver.js';
import { createGateway } from './gateway.js';
import { jsonlRevocationStore } from './revocations.js';
import { jsonlTraceSink } from './trace-sink.js';
import { harness, SECRET } from './testkit.js';
import { DENY_REASONS } from './types.js';
import type { ExceptionRequest } from './types.js';

const HOUR = 3_600_000;
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function fresh(options: Parameters<typeof harness>[0] = {}): ReturnType<typeof harness> {
  const h = harness(options);
  cleanups.push(h.cleanup);
  return h;
}

function grantOn(
  h: ReturnType<typeof harness>,
  tool: string,
  caveats: Caveat[] = [],
): MandateToken {
  return h.gateway.mintGrant({ tool, caveats, ttlMs: HOUR });
}

describe('原因码表本身', () => {
  test('DENY_REASONS 无重复', () => {
    expect(new Set(DENY_REASONS).size).toBe(DENY_REASONS.length);
  });

  test('每个原因码都是可读的大写下划线常量', () => {
    for (const code of DENY_REASONS) {
      expect(code).toMatch(/^[A-Z][A-Z_]+$/);
    }
  });
});

describe('step 5 的其余拒绝路径', () => {
  test('路径参数不是字符串 → REWRITE_FAILED', async () => {
    const h = fresh();
    const token = grantOn(h, 'fs.write');
    for (const path of [42, null, '', { toString: () => '/x' }]) {
      const outcome = await h.gateway.handle({ token, tool: 'fs.write', args: { path } });
      expect(outcome.ok === false && outcome.reason.code).toBe('REWRITE_FAILED');
    }
  });

  test('声明了 pathArg 但调用没传该参数 → 跳过重写，其余照常执行', async () => {
    const h = fresh();
    const outcome = await h.gateway.handle({
      token: grantOn(h, 'fs.copy'),
      tool: 'fs.copy',
      args: { src: join(h.repo, 'src', 'a.ts') },
    });
    expect(outcome.ok).toBe(true);
    expect(h.handled[0]?.args).toEqual({ src: join(h.worktree, 'src', 'a.ts') });
  });

  test('重写函数自己抛异常 → REWRITE_FAILED（不放行）', async () => {
    const h = fresh({
      binding: (base) => ({
        ...base,
        rewrite: () => {
          throw new Error('worktree 已被删除');
        },
      }),
    });
    const outcome = await h.gateway.handle({
      token: grantOn(h, 'fs.write'),
      tool: 'fs.write',
      args: { path: join(h.repo, 'a.txt') },
    });
    expect(outcome.ok === false && outcome.reason.code).toBe('REWRITE_FAILED');
  });

  test('重写结果里出现 .. 分段 → REWRITE_ESCAPE（不做词法折叠）', async () => {
    const h = fresh({
      binding: (base) => ({
        ...base,
        rewrite: () => `${base.root}/nope/../../../etc/passwd`,
      }),
    });
    const outcome = await h.gateway.handle({
      token: grantOn(h, 'fs.write'),
      tool: 'fs.write',
      args: { path: join(h.repo, 'a.txt') },
    });
    expect(outcome.ok === false && outcome.reason.code).toBe('REWRITE_ESCAPE');
  });

  test('".." 紧跟 symlink 的经典藏匿手法必须被挡（词法折叠会放过它）', async () => {
    // link-dir -> /etc。词法上 "link-dir/../passwd" 折成工作区内的 "passwd"，
    // 但内核先解链接再解 ..，真实落点是 /passwd。
    const h = fresh({
      binding: (base) => ({ ...base, rewrite: () => `${base.root}/link-dir/../passwd` }),
    });
    const outcome = await h.gateway.handle({
      token: grantOn(h, 'fs.write'),
      tool: 'fs.write',
      args: { path: join(h.repo, 'a.txt'), content: 'pwned' },
    });
    expect(outcome.ok === false && outcome.reason.code).toBe('REWRITE_ESCAPE');
  });

  test('"." 分段同样拒（一并挡掉，不去分辨哪种无害）', async () => {
    const h = fresh({ binding: (base) => ({ ...base, rewrite: () => `${base.root}/./a.txt` }) });
    const outcome = await h.gateway.handle({
      token: grantOn(h, 'fs.write'),
      tool: 'fs.write',
      args: { path: join(h.repo, 'a.txt') },
    });
    expect(outcome.ok === false && outcome.reason.code).toBe('REWRITE_ESCAPE');
  });

  test('重写结果不是绝对路径 → REWRITE_ESCAPE（含义取决于 handler 的 cwd）', async () => {
    const h = fresh({ binding: (base) => ({ ...base, rewrite: () => 'relative/a.txt' }) });
    const outcome = await h.gateway.handle({
      token: grantOn(h, 'fs.write'),
      tool: 'fs.write',
      args: { path: join(h.repo, 'a.txt') },
    });
    expect(outcome.ok === false && outcome.reason.code).toBe('REWRITE_ESCAPE');
  });

  test('工作区根本身不存在 → REWRITE_ESCAPE（realpath 失败即拒）', async () => {
    const h = fresh({ binding: (base) => ({ ...base, root: join(base.root, 'gone') }) });
    const outcome = await h.gateway.handle({
      token: grantOn(h, 'fs.write'),
      tool: 'fs.write',
      args: { path: join(h.repo, 'a.txt') },
    });
    expect(outcome.ok === false && outcome.reason.code).toBe('REWRITE_ESCAPE');
  });

  test('悬空 symlink（指向不存在的目标）也被挡住', async () => {
    const h = fresh();
    symlinkSync('/nowhere/nothing', join(h.worktree, 'dangling'));
    const outcome = await h.gateway.handle({
      token: grantOn(h, 'fs.write'),
      tool: 'fs.write',
      args: { path: join(h.repo, 'dangling'), content: 'x' },
    });
    expect(outcome.ok === false && outcome.reason.code).toBe('REWRITE_ESCAPE');
  });
});

describe('step 1/2 的边角', () => {
  test('结构完整但没带 token 的普通工具调用 → PARSE_MALFORMED', async () => {
    const h = fresh();
    const outcome = await h.gateway.handle({ tool: 'fs.write', args: { path: '/x' } });
    expect(outcome.ok === false && outcome.reason.code).toBe('PARSE_MALFORMED');
  });

  test('token 连 jti 都没有时，blocked trace 不带 jti 字段', async () => {
    const h = fresh();
    const outcome = await h.gateway.handle({ token: { v: 1 }, tool: 'fs.write', args: {} });
    expect(outcome.ok === false && outcome.reason.code).toBe('VERIFY_MALFORMED');
    expect(h.trace.read().at(-1)).not.toHaveProperty('jti');
  });
});

describe('trace 摘要的兜底', () => {
  test('handler 返回不可序列化的结果时仍能算出 resultDigest', async () => {
    const h = fresh({
      tools: (base) => [...base, { name: 'weird', handler: async () => (): void => undefined }],
    });
    const outcome = await h.gateway.handle({
      token: grantOn(h, 'weird'),
      tool: 'weird',
      args: {},
    });
    expect(outcome.ok).toBe(true);
    expect(h.trace.read().at(-1)?.meta?.['resultDigest']).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('默认参数（不注入时钟/IO 时的真实路径）', () => {
  test('createGateway 不传 now 时用真实时钟，铸出的凭证当场可用', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mandate-default-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const gateway = createGateway({
      secret: SECRET,
      tools: [{ name: 'noop', handler: async () => 'done' }],
      workspace: {
        root: dir,
        rewrite: (p) => p,
        queueIntent: () => undefined,
      },
      trace: jsonlTraceSink({ dir: join(dir, 'traces'), taskId: 't', taskClass: 'c' }),
      revocations: jsonlRevocationStore({ dir: join(dir, 'state') }),
    });
    const token = gateway.mintGrant({ tool: 'noop', caveats: [], ttlMs: HOUR });
    const outcome = await gateway.handle({ token, tool: 'noop', args: {} });
    expect(outcome.ok && outcome.value.result).toBe('done');
  });

  test('jsonlRevocationStore 不传 now 时也能写出带时间戳的条目', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mandate-revoke-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = jsonlRevocationStore({ dir });
    store.revoke('some-jti');
    expect(store.list()[0]).toMatchObject({ jti: 'some-jti', reason: 'unspecified' });
    expect(Date.parse(store.list()[0]?.ts ?? '')).toBeGreaterThan(0);
  });
});

describe('approver 的其余分支', () => {
  const withCaveats = {
    blockedAction: 'git.push',
    justification: '需要推送',
    scope: {
      tool: 'git.push',
      caveats: [{ kind: 'arg_equals' as const, key: 'remote', value: 'origin' }],
      ttlMs: 60_000,
    },
  } satisfies ExceptionRequest;

  test('带 caveat 的申请会把约束原样展示给审批人', async () => {
    const chunks: string[] = [];
    const output = { write: (c: string): boolean => (chunks.push(c), true) };
    const input = new (await import('node:stream')).PassThrough();
    const pending = cliApprover({
      input,
      output: output as unknown as NodeJS.WritableStream,
    }).decide(withCaveats);
    input.write('y\n');
    await pending;
    expect(chunks.join('')).toContain('arg_equals');
  });

  test('cliApprover 不传 io 时默认接 process 的 stdin/stderr', () => {
    expect(cliApprover()).toHaveProperty('decide');
  });

  test('autoApprover 返回的是拷贝，调用方改不动预设', async () => {
    const approver = autoApprover({ decision: 'approve' });
    const first = await approver.decide(withCaveats);
    first.decision = 'deny';
    expect((await approver.decide(withCaveats)).decision).toBe('approve');
  });
});
