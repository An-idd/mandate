import fc from 'fast-check';
import { describe, expect, test } from 'vitest';
import { canonicalize } from './canonicalize.js';
import { checkCaveats } from './caveats.js';
import { attenuate, mint, verify } from './token.js';
import { ctx, forge, NOW, SECRET } from './testkit.js';
import type { Caveat, MandateToken } from './types.js';

const RUNS = { numRuns: 1000 };
const HOUR = 3_600_000;

const KNOWN_KINDS = [
  'path_prefix',
  'max_calls',
  'expires_at',
  'single_use',
  'arg_equals',
  'arg_matches',
] as const;

const arbCaveat: fc.Arbitrary<Caveat> = fc.oneof(
  fc
    .constantFrom('/workspace', '/workspace/docs', '/workspace/src')
    .map((value) => ({ kind: 'path_prefix' as const, value })),
  fc.integer({ min: 1, max: 50 }).map((value) => ({ kind: 'max_calls' as const, value })),
  fc.constant({ kind: 'single_use' as const, value: true as const }),
  fc.integer({ min: 1, max: HOUR }).map((ms) => ({
    kind: 'expires_at' as const,
    value: new Date(NOW.getTime() + ms).toISOString(),
  })),
  fc
    .constantFrom('git', 'ruff', 'pytest')
    .map((value) => ({ kind: 'arg_equals' as const, key: 'bin', value })),
  fc
    .constantFrom('^(git|ruff)$', '^pytest$', '^[a-z]+$')
    .map((pattern) => ({ kind: 'arg_matches' as const, key: 'bin', pattern })),
);

const arbCall = fc.record({
  tool: fc.constant('fs.write'),
  args: fc.record({
    path: fc.constantFrom(
      '/workspace/a.ts',
      '/workspace/docs/a.md',
      '/workspace/src/a.ts',
      '/workspace/../etc/passwd',
      '/workspace-evil/a',
      '/etc/passwd',
      'a.ts',
    ),
    bin: fc.constantFrom('git', 'ruff', 'pytest', 'rm', 'git; rm -rf /'),
  }),
  pathArgs: fc.constant(['path']),
});

describe('P1 单调性：衰减只会缩小可通过的调用集合', () => {
  test('checkCaveats 层面：衰减后放行 ⊆ 衰减前放行', () => {
    fc.assert(
      fc.property(
        fc.array(arbCaveat, { maxLength: 3 }),
        fc.array(arbCaveat, { minLength: 1, maxLength: 3 }),
        arbCall,
        (base, added, call) => {
          const token = mint({ tool: 'fs.write', caveats: base, ttlMs: HOUR }, SECRET, NOW);
          const r = attenuate(token, { caveats: added }, SECRET, { now: NOW });
          expect(r.ok).toBe(true);
          if (!r.ok) return;
          if (checkCaveats(r.value.caveats, call).ok) {
            expect(checkCaveats(token.caveats, call).ok).toBe(true);
          }
        },
      ),
      RUNS,
    );
  });

  test('verify 层面：衰减后通过 ⇒ 衰减前也通过（任意时钟/调用次数）', () => {
    fc.assert(
      fc.property(
        fc.array(arbCaveat, { maxLength: 3 }),
        fc.array(arbCaveat, { minLength: 1, maxLength: 3 }),
        fc.integer({ min: 0, max: 60 }),
        fc.integer({ min: 0, max: HOUR * 2 }),
        (base, added, calls, elapsed) => {
          const token = mint({ tool: 'fs.write', caveats: base, ttlMs: HOUR }, SECRET, NOW);
          const r = attenuate(token, { caveats: added }, SECRET, { now: NOW });
          if (!r.ok) return;
          const c = ctx({
            now: new Date(NOW.getTime() + elapsed),
            callCount: () => calls,
          });
          if (verify(r.value, c).ok) {
            expect(verify(token, c).ok).toBe(true);
          }
        },
      ),
      RUNS,
    );
  });

  test('衰减后的 caveat 集合始终是原集合的超集，exp 从不延后', () => {
    fc.assert(
      fc.property(
        fc.array(arbCaveat, { maxLength: 3 }),
        fc.array(arbCaveat, { minLength: 1, maxLength: 3 }),
        fc.integer({ min: 1, max: HOUR }),
        (base, added, ttlMs) => {
          const token = mint({ tool: 'fs.write', caveats: base, ttlMs: HOUR }, SECRET, NOW);
          const r = attenuate(token, { caveats: added, ttlMs }, SECRET, {
            now: NOW,
          });
          if (!r.ok) return;
          expect(r.value.caveats).toEqual(expect.arrayContaining(token.caveats));
          expect(Date.parse(r.value.exp)).toBeLessThanOrEqual(Date.parse(token.exp));
          expect(r.value.tool).toBe(token.tool);
        },
      ),
      RUNS,
    );
  });
});

describe('P2 防篡改：改任何字段都必须 BAD_SIG', () => {
  const arbMutation = fc.oneof(
    fc.string({ minLength: 1, maxLength: 12 }).map((s) => ({ tool: `fs.${s}` })),
    fc.uuid().map((jti) => ({ jti })),
    fc.integer({ min: 1, max: HOUR }).map((ms) => ({
      exp: new Date(NOW.getTime() + HOUR + ms).toISOString(),
    })),
    fc.integer({ min: 1, max: HOUR }).map((ms) => ({
      iat: new Date(NOW.getTime() - ms).toISOString(),
    })),
    fc.string({ minLength: 1, maxLength: 12 }).map((parent) => ({ parent })),
    fc.array(arbCaveat, { maxLength: 2 }).map((caveats) => ({ caveats })),
    fc.string({ minLength: 8, maxLength: 44 }).map((sig) => ({ sig })),
  );

  test('结构合法但内容被改 → BAD_SIG', () => {
    fc.assert(
      fc.property(fc.array(arbCaveat, { maxLength: 3 }), arbMutation, (caveats, patch) => {
        const token = mint({ tool: 'fs.write', caveats, ttlMs: HOUR }, SECRET, NOW);
        const mutated = { ...token, ...patch } as MandateToken;
        fc.pre(canonicalize(mutated) !== canonicalize(token));
        expect(verify(mutated, ctx())).toEqual({
          ok: false,
          reason: { code: 'BAD_SIG' },
        });
      }),
      RUNS,
    );
  });
});

describe('P3 fail-closed：未知 caveat kind 一律拒绝', () => {
  test('任意未知 kind（签名合法）→ UNKNOWN_CAVEAT，绝不跳过', () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1, maxLength: 20 }).filter((s) => !KNOWN_KINDS.includes(s as never)),
        fc.array(arbCaveat, { maxLength: 2 }),
        (kind, known) => {
          const token = forge({ caveats: [...known, { kind, value: true }] });
          const r = verify(token, ctx());
          expect(r).toEqual({
            ok: false,
            reason: { code: 'UNKNOWN_CAVEAT', kind },
          });
        },
      ),
      RUNS,
    );
  });

  test('checkCaveats 同样拒绝任意未知 kind', () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1, maxLength: 20 }).filter((s) => !KNOWN_KINDS.includes(s as never)),
        arbCall,
        (kind, call) => {
          const r = checkCaveats([{ kind, value: true } as unknown as Caveat], call);
          expect(r).toEqual({
            ok: false,
            reason: { code: 'UNKNOWN_CAVEAT', kind },
          });
        },
      ),
      RUNS,
    );
  });
});

describe('P4 无歧义序列化', () => {
  const arbJson: fc.Arbitrary<unknown> = fc.jsonValue();

  test('同一对象两次 canonicalize 字节相同', () => {
    fc.assert(
      fc.property(arbJson, (v) => {
        expect(canonicalize(v)).toBe(canonicalize(v));
      }),
      RUNS,
    );
  });

  test('打乱 key 顺序不改变输出', () => {
    fc.assert(
      fc.property(fc.dictionary(fc.string(), fc.jsonValue(), { maxKeys: 8 }), (obj) => {
        const shuffled = Object.fromEntries(Object.entries(obj).reverse());
        expect(canonicalize(shuffled)).toBe(canonicalize(obj));
      }),
      RUNS,
    );
  });

  test('token 的 canonical 形式与 sig 一一对应', () => {
    fc.assert(
      fc.property(fc.array(arbCaveat, { maxLength: 3 }), (caveats) => {
        const t = mint({ tool: 'fs.write', caveats, ttlMs: HOUR }, SECRET, NOW);
        const reordered = JSON.parse(
          JSON.stringify({
            sig: t.sig,
            exp: t.exp,
            caveats: t.caveats,
            tool: t.tool,
            iat: t.iat,
            jti: t.jti,
            v: t.v,
          }),
        ) as MandateToken;
        expect(canonicalize(reordered)).toBe(canonicalize(t));
        expect(verify(reordered, ctx()).ok).toBe(true);
      }),
      RUNS,
    );
  });
});
