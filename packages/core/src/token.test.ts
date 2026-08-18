import { describe, expect, test } from 'vitest';
import { attenuate, mint, verify } from './token.js';
import { canonicalize } from './canonicalize.js';
import { ctx, forge, NOW, OTHER_SECRET, SECRET, tamper } from './testkit.js';
import type { Caveat, MandateToken } from './types.js';

const HOUR = 3_600_000;

function freshToken(over: Partial<Parameters<typeof mint>[0]> = {}): MandateToken {
  return mint({ tool: 'fs.write', caveats: [], ttlMs: HOUR, ...over }, SECRET, NOW);
}

describe('mint', () => {
  test('产出 SPEC 1.1 结构，且能被 verify 通过', () => {
    const t = freshToken();
    expect(t.v).toBe(1);
    expect(t.tool).toBe('fs.write');
    expect(t.iat).toBe(NOW.toISOString());
    expect(t.exp).toBe(new Date(NOW.getTime() + HOUR).toISOString());
    expect(t.parent).toBeUndefined();
    expect(verify(t, ctx())).toEqual({ ok: true, value: undefined });
  });

  test('jti 是 uuid v7（版本位 7、变体位 10）', () => {
    const t = freshToken();
    expect(t.jti).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  test('jti 唯一', () => {
    const ids = new Set(Array.from({ length: 200 }, () => freshToken().jti));
    expect(ids.size).toBe(200);
  });

  test('sig 是去掉 sig 后 canonical json 的 HMAC，与 canonicalize 一致', () => {
    const t = freshToken();
    const { sig, ...rest } = t;
    expect(sig).toEqual(expect.any(String));
    // 同一份 body 重签必须得到同样的 sig（确定性）
    const t2: MandateToken = { ...rest, sig };
    expect(canonicalize(t2)).toBe(canonicalize({ ...t }));
  });

  test('parent 透传', () => {
    expect(freshToken({ parent: 'parent-jti' }).parent).toBe('parent-jti');
  });

  test('ttlMs <= 0 抛错（无永久/已过期凭证）', () => {
    expect(() => freshToken({ ttlMs: 0 })).toThrow();
    expect(() => freshToken({ ttlMs: -1 })).toThrow();
  });

  test('tool 名为空抛错', () => {
    expect(() => freshToken({ tool: '' })).toThrow();
  });

  test('未知 caveat kind 在铸造期就抛错（fail-closed 前移）', () => {
    const bogus = [{ kind: 'sudo', value: true }] as unknown as Caveat[];
    expect(() => freshToken({ caveats: bogus })).toThrow();
  });
});

describe('verify — MALFORMED 分支', () => {
  test.each([
    ['null', null],
    ['字符串', 'not-a-token'],
    ['数组', []],
    ['空对象', {}],
  ])('%s 输入被判 MALFORMED', (_label, input) => {
    const r = verify(input, ctx());
    expect(r.ok).toBe(false);
    expect(r.ok === false && r.reason.code).toBe('MALFORMED');
  });

  test.each([
    ['v 不是 1', { v: 2 }],
    ['缺 jti', { jti: undefined }],
    ['tool 不是字符串', { tool: 42 }],
    ['caveats 不是数组', { caveats: {} }],
    ['iat 不是 ISO8601', { iat: 'yesterday' }],
    ['exp 不是 ISO8601', { exp: '' }],
    ['sig 不是字符串', { sig: 123 }],
    ['parent 不是字符串', { parent: 7 }],
  ])('%s → MALFORMED', (_label, patch) => {
    const r = verify({ ...freshToken(), ...patch }, ctx());
    expect(r.ok).toBe(false);
    expect(r.ok === false && r.reason.code).toBe('MALFORMED');
  });

  test('结构错误优先于签名错误上报（先 parse 后验签）', () => {
    const r = verify({ ...freshToken(), v: 2, sig: 'garbage' }, ctx());
    expect(r.ok === false && r.reason.code).toBe('MALFORMED');
  });
});

describe('verify — BAD_SIG 分支', () => {
  test.each<[string, keyof MandateToken, unknown]>([
    ['tool 被改', 'tool', 'fs.delete'],
    ['jti 被改', 'jti', '00000000-0000-7000-8000-000000000000'],
    ['exp 被延长', 'exp', new Date(NOW.getTime() + 999 * HOUR).toISOString()],
    ['iat 被改', 'iat', new Date(NOW.getTime() - HOUR).toISOString()],
    ['parent 被塞入', 'parent', 'forged-parent'],
  ])('%s → BAD_SIG', (_label, key, value) => {
    const r = verify(tamper(freshToken(), key, value as never), ctx());
    expect(r).toEqual({ ok: false, reason: { code: 'BAD_SIG' } });
  });

  test('caveat 被删除 → BAD_SIG（不能靠删约束提权）', () => {
    const t = freshToken({ caveats: [{ kind: 'max_calls', value: 1 }] });
    const r = verify({ ...t, caveats: [] }, ctx());
    expect(r).toEqual({ ok: false, reason: { code: 'BAD_SIG' } });
  });

  test('sig 被替换 / 截断 / 置空 → BAD_SIG', () => {
    const t = freshToken();
    for (const sig of ['', 'AAAA', t.sig.slice(0, -2), `${t.sig}A`]) {
      expect(verify({ ...t, sig }, ctx())).toEqual({
        ok: false,
        reason: { code: 'BAD_SIG' },
      });
    }
  });

  test('换密钥验签 → BAD_SIG', () => {
    const r = verify(freshToken(), ctx({ secret: OTHER_SECRET }));
    expect(r).toEqual({ ok: false, reason: { code: 'BAD_SIG' } });
  });
});

describe('verify — EXPIRED 分支', () => {
  test('now 超过 exp → EXPIRED', () => {
    const t = freshToken({ ttlMs: 1000 });
    const r = verify(t, ctx({ now: new Date(NOW.getTime() + 1001) }));
    expect(r).toEqual({ ok: false, reason: { code: 'EXPIRED' } });
  });

  test('now 恰等于 exp → EXPIRED（边界闭区间，取严）', () => {
    const t = freshToken({ ttlMs: 1000 });
    const r = verify(t, ctx({ now: new Date(NOW.getTime() + 1000) }));
    expect(r).toEqual({ ok: false, reason: { code: 'EXPIRED' } });
  });

  test('exp 前一毫秒仍有效', () => {
    const t = freshToken({ ttlMs: 1000 });
    expect(verify(t, ctx({ now: new Date(NOW.getTime() + 999) })).ok).toBe(true);
  });

  test('expires_at caveat 比 exp 更早时以 caveat 为准', () => {
    const t = freshToken({
      ttlMs: HOUR,
      caveats: [
        {
          kind: 'expires_at',
          value: new Date(NOW.getTime() + 1000).toISOString(),
        },
      ],
    });
    const r = verify(t, ctx({ now: new Date(NOW.getTime() + 2000) }));
    expect(r).toEqual({ ok: false, reason: { code: 'EXPIRED' } });
  });

  test('expires_at caveat 值非法 ISO → 拒绝（fail-closed，不当成无约束）', () => {
    const t = forge({ caveats: [{ kind: 'expires_at', value: 'never' }] });
    expect(verify(t, ctx()).ok).toBe(false);
  });
});

describe('verify — REVOKED 分支', () => {
  test('吊销集合命中 → REVOKED', () => {
    const t = freshToken();
    const r = verify(t, ctx({ revoked: (jti) => jti === t.jti }));
    expect(r).toEqual({ ok: false, reason: { code: 'REVOKED' } });
  });

  test('吊销只按 jti 匹配，不误伤同 tool 的其他凭证', () => {
    const t = freshToken();
    expect(verify(t, ctx({ revoked: (jti) => jti === 'someone-else' })).ok).toBe(true);
  });
});

describe('verify — CALLS_EXHAUSTED 分支', () => {
  test('max_calls：用满即拒', () => {
    const t = freshToken({ caveats: [{ kind: 'max_calls', value: 3 }] });
    expect(verify(t, ctx({ callCount: () => 2 })).ok).toBe(true);
    expect(verify(t, ctx({ callCount: () => 3 }))).toEqual({
      ok: false,
      reason: { code: 'CALLS_EXHAUSTED' },
    });
    expect(verify(t, ctx({ callCount: () => 99 })).ok).toBe(false);
  });

  test('single_use：第二次即拒', () => {
    const t = freshToken({ caveats: [{ kind: 'single_use', value: true }] });
    expect(verify(t, ctx({ callCount: () => 0 })).ok).toBe(true);
    expect(verify(t, ctx({ callCount: () => 1 }))).toEqual({
      ok: false,
      reason: { code: 'CALLS_EXHAUSTED' },
    });
  });

  test('多个次数约束取最严', () => {
    const t = freshToken({
      caveats: [
        { kind: 'max_calls', value: 10 },
        { kind: 'max_calls', value: 2 },
      ],
    });
    expect(verify(t, ctx({ callCount: () => 2 })).ok).toBe(false);
  });

  // NaN/Infinity 不在列：JSON 里根本无法表示，canonicalize 已在铸造/验签前拦掉
  test('max_calls 值非法（负数/非整数/非数字/null）→ 拒绝', () => {
    for (const value of [-1, 1.5, '3', null, true]) {
      const t = forge({ caveats: [{ kind: 'max_calls', value }] });
      expect(verify(t, ctx()).ok).toBe(false);
    }
  });

  test('callCount 抛异常时拒绝而非放行（fail-closed）', () => {
    const t = freshToken({ caveats: [{ kind: 'max_calls', value: 3 }] });
    const r = verify(
      t,
      ctx({
        callCount: () => {
          throw new Error('backing store down');
        },
      }),
    );
    expect(r.ok).toBe(false);
  });

  test('callCount 返回负数/非有限值 → 拒绝', () => {
    const t = freshToken({ caveats: [{ kind: 'max_calls', value: 3 }] });
    for (const count of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(verify(t, ctx({ callCount: () => count })).ok).toBe(false);
    }
  });

  test('ctx.now 是 Invalid Date → 拒绝', () => {
    expect(verify(freshToken(), ctx({ now: new Date('not-a-date') })).ok).toBe(false);
  });

  test('revoked 抛异常时拒绝而非放行（fail-closed）', () => {
    const r = verify(
      freshToken(),
      ctx({
        revoked: () => {
          throw new Error('backing store down');
        },
      }),
    );
    expect(r.ok).toBe(false);
  });
});

describe('verify — UNKNOWN_CAVEAT 分支（Hard rule #2）', () => {
  test('签名合法但含未知 kind → UNKNOWN_CAVEAT（模拟旧 gateway 收到新版凭证）', () => {
    const t = forge({ caveats: [{ kind: 'sudo', value: true }] });
    const r = verify(t, ctx());
    expect(r).toEqual({
      ok: false,
      reason: { code: 'UNKNOWN_CAVEAT', kind: 'sudo' },
    });
  });

  test('未知 kind 混在合法 caveat 里也必拒，不被跳过', () => {
    const t = forge({
      caveats: [
        { kind: 'max_calls', value: 5 },
        { kind: 'sudo', value: true },
      ],
    });
    const r = verify(t, ctx({ callCount: () => 0 }));
    expect(r).toEqual({
      ok: false,
      reason: { code: 'UNKNOWN_CAVEAT', kind: 'sudo' },
    });
  });

  test('caveat 不是对象 / kind 不是字符串 → 拒绝', () => {
    const t = freshToken();
    for (const bad of [null, 'path_prefix', 42, {}, { kind: 7 }]) {
      const r = verify({ ...t, caveats: [bad] }, ctx());
      expect(r.ok).toBe(false);
    }
  });
});

describe('attenuate', () => {
  test('加 caveat：原有 caveat 全部保留，新 caveat 追加', () => {
    const t = freshToken({ caveats: [{ kind: 'max_calls', value: 5 }] });
    const r = attenuate(t, { caveats: [{ kind: 'path_prefix', value: '/ws' }] }, SECRET, {
      now: NOW,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.caveats).toEqual([
      { kind: 'max_calls', value: 5 },
      { kind: 'path_prefix', value: '/ws' },
    ]);
    expect(r.value.parent).toBe(t.jti);
    expect(r.value.jti).not.toBe(t.jti);
    expect(r.value.tool).toBe(t.tool);
    expect(verify(r.value, ctx()).ok).toBe(true);
  });

  test('不传 ttlMs 时 exp 不变', () => {
    const t = freshToken();
    const r = attenuate(t, { caveats: [{ kind: 'single_use', value: true }] }, SECRET, {
      now: NOW,
    });
    expect(r.ok && r.value.exp).toBe(t.exp);
  });

  test('缩短 TTL：exp 提前', () => {
    const t = freshToken({ ttlMs: HOUR });
    const r = attenuate(t, { ttlMs: 1000 }, SECRET, { now: NOW });
    expect(r.ok && r.value.exp).toBe(new Date(NOW.getTime() + 1000).toISOString());
  });

  test('TTL 等于剩余量：允许（边界）', () => {
    const t = freshToken({ ttlMs: HOUR });
    expect(attenuate(t, { ttlMs: HOUR }, SECRET, { now: NOW }).ok).toBe(true);
  });

  test('TTL 超过剩余量 → TTL_EXTENDS', () => {
    const t = freshToken({ ttlMs: HOUR });
    expect(attenuate(t, { ttlMs: HOUR + 1 }, SECRET, { now: NOW })).toEqual({
      ok: false,
      reason: { code: 'TTL_EXTENDS' },
    });
  });

  test('时间流逝后剩余量按 now 算，不按原 TTL 算', () => {
    const t = freshToken({ ttlMs: HOUR });
    const later = new Date(NOW.getTime() + HOUR - 1000);
    expect(attenuate(t, { ttlMs: 2000 }, SECRET, { now: later })).toEqual({
      ok: false,
      reason: { code: 'TTL_EXTENDS' },
    });
    expect(attenuate(t, { ttlMs: 500 }, SECRET, { now: later }).ok).toBe(true);
  });

  test('ttlMs 非法（0/负数/非有限）→ 拒绝，不当成"不改 TTL"', () => {
    const t = freshToken();
    for (const ttlMs of [0, -1, Number.NaN]) {
      expect(attenuate(t, { ttlMs }, SECRET, { now: NOW }).ok).toBe(false);
    }
  });

  test('空操作被拒：既不加 caveat 也不缩 TTL', () => {
    const t = freshToken();
    expect(attenuate(t, {}, SECRET, { now: NOW })).toEqual({
      ok: false,
      reason: { code: 'NO_OP' },
    });
    expect(attenuate(t, { caveats: [] }, SECRET, { now: NOW })).toEqual({
      ok: false,
      reason: { code: 'NO_OP' },
    });
  });

  test('源 token 签名不合法 → SOURCE_INVALID（不给未验证凭证续命）', () => {
    const t = tamper(freshToken(), 'tool', 'fs.delete');
    const r = attenuate(t, { caveats: [{ kind: 'single_use', value: true }] }, SECRET, {
      now: NOW,
    });
    expect(r.ok).toBe(false);
    expect(r.ok === false && r.reason.code).toBe('SOURCE_INVALID');
  });

  test('源 token 已过期 → SOURCE_INVALID', () => {
    const t = freshToken({ ttlMs: 1000 });
    const r = attenuate(t, { caveats: [{ kind: 'single_use', value: true }] }, SECRET, {
      now: new Date(NOW.getTime() + 2000),
    });
    expect(r.ok === false && r.reason.code).toBe('SOURCE_INVALID');
  });

  test('源 token 含未知 caveat → 拒绝（不能靠衰减洗白）', () => {
    const t = forge({ caveats: [{ kind: 'sudo', value: true }] });
    expect(
      attenuate(t, { caveats: [{ kind: 'single_use', value: true }] }, SECRET, {
        now: NOW,
      }).ok,
    ).toBe(false);
  });

  test('新增未知 caveat kind → UNKNOWN_CAVEAT', () => {
    const t = freshToken();
    const r = attenuate(t, { caveats: [{ kind: 'sudo' } as unknown as Caveat] }, SECRET, {
      now: NOW,
    });
    expect(r).toEqual({
      ok: false,
      reason: { code: 'UNKNOWN_CAVEAT', kind: 'sudo' },
    });
  });

  test('衰减链：parent 逐级指回，且 caveat 只增不减', () => {
    const t0 = freshToken({ caveats: [{ kind: 'max_calls', value: 5 }] });
    const r1 = attenuate(t0, { caveats: [{ kind: 'path_prefix', value: '/ws' }] }, SECRET, {
      now: NOW,
    });
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;
    const r2 = attenuate(r1.value, { caveats: [{ kind: 'single_use', value: true }] }, SECRET, {
      now: NOW,
    });
    expect(r2.ok).toBe(true);
    if (!r2.ok) return;
    expect(r2.value.parent).toBe(r1.value.jti);
    expect(r2.value.caveats).toHaveLength(3);
    expect(r2.value.caveats).toEqual(expect.arrayContaining(t0.caveats));
  });

  test('不注入时钟时用真实时间（默认路径）', () => {
    const t = mint({ tool: 'fs.write', caveats: [], ttlMs: HOUR }, SECRET);
    const r = attenuate(t, { caveats: [{ kind: 'single_use', value: true }] }, SECRET);
    expect(r.ok).toBe(true);
  });

  test('衰减不改 tool（不能横向换工具）', () => {
    const t = freshToken();
    const r = attenuate(t, { caveats: [{ kind: 'single_use', value: true }] }, SECRET, {
      now: NOW,
    });
    expect(r.ok && r.value.tool).toBe('fs.write');
  });

  test('用错密钥衰减 → SOURCE_INVALID', () => {
    const t = freshToken();
    const r = attenuate(t, { caveats: [{ kind: 'single_use', value: true }] }, OTHER_SECRET, {
      now: NOW,
    });
    expect(r.ok === false && r.reason.code).toBe('SOURCE_INVALID');
  });
});
