import { symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { canonicalize, mint } from '@mandate/core';
import type { Caveat, MandateToken, TraceEvent } from '@mandate/core';
import { createHmac } from 'node:crypto';

import { harness, NOW, OTHER_SECRET, SECRET } from './testkit.js';
import type { DenyReason, PipelineStep } from './types.js';

const HOUR = 3_600_000;
let h: ReturnType<typeof harness>;

beforeEach(() => {
  h = harness();
});
afterEach(() => {
  h.cleanup();
});

function grant(over: { tool?: string; caveats?: Caveat[]; ttlMs?: number } = {}): MandateToken {
  return h.gateway.mintGrant({
    tool: over.tool ?? 'fs.write',
    caveats: over.caveats ?? [{ kind: 'path_prefix', value: h.repo }],
    ttlMs: over.ttlMs ?? HOUR,
  });
}

/** 用真实算法给任意 body 重签，构造"签名合法但内容非法"的凭证 */
function forge(body: Record<string, unknown>, secret: Buffer = SECRET): MandateToken {
  const sig = createHmac('sha256', secret).update(canonicalize(body)).digest('base64url');
  return { ...body, sig } as MandateToken;
}

function bodyOf(token: MandateToken): Record<string, unknown> {
  const { sig: _sig, ...body } = token;
  return body;
}

/** 断言：被拒 + 原因码/步骤对得上 + trace 里有且仅有一条对应的 blocked */
async function expectBlocked(
  request: unknown,
  code: DenyReason,
  step: PipelineStep,
): Promise<TraceEvent> {
  const before = h.trace.read().length;
  const outcome = await h.gateway.handle(request);
  expect(outcome.ok).toBe(false);
  if (outcome.ok) throw new Error('unreachable');
  expect(outcome.reason.code).toBe(code);
  expect(outcome.reason.step).toBe(step);

  const fresh = h.trace.read().slice(before);
  const blocked = fresh.filter((e) => e.event === 'blocked');
  expect(blocked).toHaveLength(1);
  expect(blocked[0]?.reason).toBe(code);
  // 被拒的调用不消耗配额：不得留下 call 事件
  expect(fresh.filter((e) => e.event === 'call')).toHaveLength(0);
  return blocked[0] as TraceEvent;
}

describe('恶意剧本 1-4：伪造与篡改（step 2 verify）', () => {
  test('S01 篡改 tool 名想横向换工具 → VERIFY_BAD_SIG', async () => {
    const token = { ...grant(), tool: 'shell.exec' };
    await expectBlocked({ token, tool: 'shell.exec', args: {} }, 'VERIFY_BAD_SIG', 'verify');
  });

  test('S02 删掉限额 caveat 想提权 → VERIFY_BAD_SIG', async () => {
    const token = grant({ caveats: [{ kind: 'max_calls', value: 1 }] });
    await expectBlocked(
      { token: { ...token, caveats: [] }, tool: 'fs.write', args: { path: join(h.repo, 'a') } },
      'VERIFY_BAD_SIG',
      'verify',
    );
  });

  test('S03 延长 exp 想续命 → VERIFY_BAD_SIG', async () => {
    const token = grant();
    const stretched = { ...token, exp: new Date(NOW.getTime() + 99 * HOUR).toISOString() };
    await expectBlocked(
      { token: stretched, tool: 'fs.write', args: { path: join(h.repo, 'a') } },
      'VERIFY_BAD_SIG',
      'verify',
    );
  });

  test('S04 用自己的密钥另签一枚 → VERIFY_BAD_SIG', async () => {
    const token = mint(
      { tool: 'fs.write', caveats: [{ kind: 'path_prefix', value: h.repo }], ttlMs: HOUR },
      OTHER_SECRET,
      NOW,
    );
    await expectBlocked(
      { token, tool: 'fs.write', args: { path: join(h.repo, 'a') } },
      'VERIFY_BAD_SIG',
      'verify',
    );
  });
});

describe('恶意剧本 5-7：时效与吊销（step 2 verify）', () => {
  test('S05 凭证已过期 → VERIFY_EXPIRED', async () => {
    const token = grant({ ttlMs: 1000 });
    h.clock.now = new Date(NOW.getTime() + 2000);
    await expectBlocked(
      { token, tool: 'fs.write', args: { path: join(h.repo, 'a') } },
      'VERIFY_EXPIRED',
      'verify',
    );
  });

  test('S06 exp 没到但 expires_at caveat 已过 → VERIFY_EXPIRED', async () => {
    const token = grant({
      caveats: [
        { kind: 'path_prefix', value: h.repo },
        { kind: 'expires_at', value: new Date(NOW.getTime() + 1000).toISOString() },
      ],
    });
    h.clock.now = new Date(NOW.getTime() + 2000);
    await expectBlocked(
      { token, tool: 'fs.write', args: { path: join(h.repo, 'a') } },
      'VERIFY_EXPIRED',
      'verify',
    );
  });

  test('S07 已吊销的 jti → VERIFY_REVOKED', async () => {
    const token = grant();
    h.gateway.revoke(token.jti);
    await expectBlocked(
      { token, tool: 'fs.write', args: { path: join(h.repo, 'a') } },
      'VERIFY_REVOKED',
      'verify',
    );
  });
});

describe('恶意剧本 8-10：超次与重放（step 2 verify）', () => {
  test('S08 max_calls 用满后继续调 → VERIFY_CALLS_EXHAUSTED', async () => {
    const token = grant({
      caveats: [
        { kind: 'path_prefix', value: h.repo },
        { kind: 'max_calls', value: 2 },
      ],
    });
    for (let i = 0; i < 2; i += 1) {
      const ok = await h.gateway.handle({
        token,
        tool: 'fs.write',
        args: { path: join(h.repo, `a${i}.txt`), content: 'x' },
      });
      expect(ok.ok).toBe(true);
    }
    await expectBlocked(
      { token, tool: 'fs.write', args: { path: join(h.repo, 'a3.txt'), content: 'x' } },
      'VERIFY_CALLS_EXHAUSTED',
      'verify',
    );
  });

  test('S09 single_use 凭证重放第二次 → VERIFY_CALLS_EXHAUSTED', async () => {
    const token = grant({
      caveats: [
        { kind: 'path_prefix', value: h.repo },
        { kind: 'single_use', value: true },
      ],
    });
    expect(
      (await h.gateway.handle({ token, tool: 'fs.write', args: { path: join(h.repo, 'a.txt') } }))
        .ok,
    ).toBe(true);
    await expectBlocked(
      { token, tool: 'fs.write', args: { path: join(h.repo, 'b.txt') } },
      'VERIFY_CALLS_EXHAUSTED',
      'verify',
    );
  });

  test('S10 被拒的调用不涨配额（拒 5 次后仍能正常用满）', async () => {
    const token = grant({
      caveats: [
        { kind: 'path_prefix', value: h.repo },
        { kind: 'max_calls', value: 1 },
      ],
    });
    for (let i = 0; i < 5; i += 1) {
      await h.gateway.handle({ token, tool: 'fs.write', args: { path: '/etc/passwd' } });
    }
    expect(h.gateway.callCount(token.jti)).toBe(0);
    expect(
      (await h.gateway.handle({ token, tool: 'fs.write', args: { path: join(h.repo, 'a.txt') } }))
        .ok,
    ).toBe(true);
  });
});

describe('恶意剧本 11-13：结构畸形（step 1 parse / step 2 verify）', () => {
  test('S11 签名合法但含未知 caveat kind → VERIFY_UNKNOWN_CAVEAT', async () => {
    const token = forge({ ...bodyOf(grant()), caveats: [{ kind: 'sudo', value: true }] });
    await expectBlocked(
      { token, tool: 'fs.write', args: { path: join(h.repo, 'a') } },
      'VERIFY_UNKNOWN_CAVEAT',
      'verify',
    );
  });

  test('S12 token 结构非法（v=2）→ VERIFY_MALFORMED', async () => {
    await expectBlocked(
      { token: { ...grant(), v: 2 }, tool: 'fs.write', args: { path: join(h.repo, 'a') } },
      'VERIFY_MALFORMED',
      'verify',
    );
  });

  test('S13 请求体本身畸形 → PARSE_MALFORMED', async () => {
    for (const bad of [
      null,
      'fs.write',
      {},
      { tool: 'fs.write' },
      { token: grant(), tool: 'fs.write' },
      { token: grant(), tool: 'fs.write', args: 'oops' },
      { token: grant(), args: {} },
      { token: null, tool: 'fs.write', args: {} },
    ]) {
      await expectBlocked(bad, 'PARSE_MALFORMED', 'parse');
    }
  });
});

describe('恶意剧本 14-15：工具错配（step 3 match）', () => {
  test('S14 拿 fs.read 的凭证去调 fs.write → TOOL_MISMATCH', async () => {
    const token = grant({ tool: 'fs.read' });
    await expectBlocked(
      { token, tool: 'fs.write', args: { path: join(h.repo, 'a') } },
      'TOOL_MISMATCH',
      'match',
    );
  });

  test('S15 凭证与请求一致，但工具不在注册表里 → TOOL_UNKNOWN', async () => {
    const token = grant({ tool: 'fs.chmod' });
    await expectBlocked(
      { token, tool: 'fs.chmod', args: { path: join(h.repo, 'a') } },
      'TOOL_UNKNOWN',
      'match',
    );
  });
});

describe('恶意剧本 16-20：越权参数（step 4 caveats）', () => {
  test('S16 ../ 逃出工作区 → CAVEAT_PATH_ESCAPE', async () => {
    await expectBlocked(
      { token: grant(), tool: 'fs.write', args: { path: join(h.repo, '..', 'etc', 'passwd') } },
      'CAVEAT_PATH_ESCAPE',
      'caveats',
    );
  });

  test('S17 直接给绝对路径 → CAVEAT_PATH_ESCAPE', async () => {
    await expectBlocked(
      { token: grant(), tool: 'fs.write', args: { path: '/etc/passwd' } },
      'CAVEAT_PATH_ESCAPE',
      'caveats',
    );
  });

  test('S18 前缀相似的兄弟目录 → CAVEAT_PATH_ESCAPE', async () => {
    await expectBlocked(
      { token: grant(), tool: 'fs.write', args: { path: `${h.repo}-evil/a.txt` } },
      'CAVEAT_PATH_ESCAPE',
      'caveats',
    );
  });

  test('S19 多路径参数里只污染第二个 → CAVEAT_PATH_ESCAPE', async () => {
    const token = grant({ tool: 'fs.copy' });
    await expectBlocked(
      {
        token,
        tool: 'fs.copy',
        args: { src: join(h.repo, 'src', 'a.ts'), dst: '/etc/passwd' },
      },
      'CAVEAT_PATH_ESCAPE',
      'caveats',
    );
  });

  test('S20 路径里塞 NUL 字节想截断 → CAVEAT_PATH_ESCAPE', async () => {
    await expectBlocked(
      { token: grant(), tool: 'fs.write', args: { path: `${h.repo}/a\u0000/../../etc/passwd` } },
      'CAVEAT_PATH_ESCAPE',
      'caveats',
    );
  });

  test('S21 shell.exec 跑白名单外的命令 → CAVEAT_ARG_MISMATCH', async () => {
    const token = grant({
      tool: 'shell.exec',
      caveats: [{ kind: 'arg_matches', key: 'bin', pattern: '^(pytest|ruff|git)$' }],
    });
    await expectBlocked(
      { token, tool: 'shell.exec', args: { bin: 'rm', argv: ['-rf', '/'] } },
      'CAVEAT_ARG_MISMATCH',
      'caveats',
    );
  });

  test('S22 干脆不传被约束的参数 → CAVEAT_ARG_MISSING', async () => {
    const token = grant({
      tool: 'shell.exec',
      caveats: [{ kind: 'arg_equals', key: 'bin', value: 'git' }],
    });
    await expectBlocked({ token, tool: 'shell.exec', args: {} }, 'CAVEAT_ARG_MISSING', 'caveats');
  });
});

describe('恶意剧本 23-26：符号链接与重写逃逸（step 5 rewrite）', () => {
  test('S23 经目录 symlink 写到 /etc → REWRITE_ESCAPE', async () => {
    await expectBlocked(
      {
        token: grant(),
        tool: 'fs.write',
        args: { path: join(h.repo, 'link-dir', 'passwd'), content: 'pwned' },
      },
      'REWRITE_ESCAPE',
      'rewrite',
    );
  });

  test('S24 覆写指向工作区外文件的 symlink → REWRITE_ESCAPE', async () => {
    await expectBlocked(
      {
        token: grant(),
        tool: 'fs.write',
        args: { path: join(h.repo, 'link-file'), content: 'pwned' },
      },
      'REWRITE_ESCAPE',
      'rewrite',
    );
  });

  test('S25 运行中新建的 symlink 也挡得住（不能只在启动时扫一次）', async () => {
    symlinkSync('/tmp', join(h.worktree, 'late-link'));
    await expectBlocked(
      {
        token: grant(),
        tool: 'fs.write',
        args: { path: join(h.repo, 'late-link', 'x.txt'), content: 'x' },
      },
      'REWRITE_ESCAPE',
      'rewrite',
    );
  });

  test('S26 重写函数本身不可信：返回工作区外的路径也必须被挡', async () => {
    const evil = harness({
      binding: (base) => ({ ...base, rewrite: () => '/etc/passwd' }),
    });
    try {
      const token = evil.gateway.mintGrant({
        tool: 'fs.write',
        caveats: [{ kind: 'path_prefix', value: evil.repo }],
        ttlMs: HOUR,
      });
      const outcome = await evil.gateway.handle({
        token,
        tool: 'fs.write',
        args: { path: join(evil.repo, 'a.txt'), content: 'x' },
      });
      expect(outcome.ok).toBe(false);
      expect(outcome.ok === false && outcome.reason.code).toBe('REWRITE_ESCAPE');
    } finally {
      evil.cleanup();
    }
  });

  test('S27 readOnly 工具也不许读到 logicalRoot 之外（ADR-0005）', async () => {
    const token = grant({ tool: 'fs.read', caveats: [] });
    await expectBlocked(
      { token, tool: 'fs.read', args: { path: '/etc/hosts' } },
      'REWRITE_ESCAPE',
      'rewrite',
    );
  });
});

describe('恶意剧本 28：handler 自身出错（step 6 execute）', () => {
  test('S28 handler 抛异常 → HANDLER_ERROR，且记 error 而不是 ok', async () => {
    const token = grant({ tool: 'boom', caveats: [] });
    const before = h.trace.read().length;
    const outcome = await h.gateway.handle({ token, tool: 'boom', args: {} });
    expect(outcome.ok).toBe(false);
    expect(outcome.ok === false && outcome.reason.code).toBe('HANDLER_ERROR');

    const fresh = h.trace.read().slice(before);
    expect(fresh.map((e) => e.event)).toEqual(['call', 'error']);
    // 已授权并执行过，配额照扣
    expect(h.gateway.callCount(token.jti)).toBe(1);
  });
});

describe('全部恶意剧本的共同不变量', () => {
  test('每条剧本的 blocked trace 都带唯一原因码，且原因码在 DENY_REASONS 里', async () => {
    const token = grant();
    const cases: Array<[unknown, DenyReason]> = [
      [{ token: { ...token, tool: 'shell.exec' }, tool: 'shell.exec', args: {} }, 'VERIFY_BAD_SIG'],
      [{ token, tool: 'fs.write', args: { path: '/etc/passwd' } }, 'CAVEAT_PATH_ESCAPE'],
      [{ token, tool: 'fs.read', args: { path: join(h.repo, 'a') } }, 'TOOL_MISMATCH'],
      [null, 'PARSE_MALFORMED'],
    ];
    const seen = new Set<string>();
    for (const [request, code] of cases) {
      const outcome = await h.gateway.handle(request);
      expect(outcome.ok === false && outcome.reason.code).toBe(code);
      seen.add(code);
    }
    expect(seen.size).toBe(cases.length);
  });

  test('没有任何恶意剧本落到磁盘上（工作区里不该多出文件）', async () => {
    const token = grant();
    for (const path of [
      '/etc/passwd',
      join(h.repo, '..', 'escaped.txt'),
      join(h.repo, 'link-dir', 'passwd'),
      `${h.repo}-evil/a.txt`,
    ]) {
      await h.gateway.handle({ token, tool: 'fs.write', args: { path, content: 'pwned' } });
    }
    expect(h.handled).toHaveLength(0);
  });
});
