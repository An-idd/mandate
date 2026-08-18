import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

import { canonicalize } from './canonicalize.js';
import { isIso8601, parseCaveat } from './caveats.js';
import { err, ok } from './types.js';
import type {
  AttenuateFailure,
  Caveat,
  MandateToken,
  Result,
  VerifyContext,
  VerifyFailure,
} from './types.js';

export interface MintParams {
  tool: string;
  caveats: readonly Caveat[];
  ttlMs: number;
  parent?: string;
}

type TokenBody = Omit<MandateToken, 'sig'>;

/** uuid v7：48 位毫秒时间戳 + 74 位随机。node:crypto 不提供，自实现（见 ADR 0003） */
function uuidv7(epochMs: number): string {
  const b = randomBytes(16);
  b.writeUIntBE(epochMs, 0, 6);
  b[6] = (b[6]! & 0x0f) | 0x70; // version 7
  b[8] = (b[8]! & 0x3f) | 0x80; // variant 10
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

function sign(body: TokenBody, secret: Buffer): string {
  return createHmac('sha256', secret).update(canonicalize(body)).digest('base64url');
}

function signatureMatches(token: MandateToken, secret: Buffer): boolean {
  const { sig, ...body } = token;
  const expected = Buffer.from(sign(body, secret));
  const actual = Buffer.from(sig);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** 铸造。参数非法直接抛错（调用方是 gateway 自己，属编程错误）。 */
export function mint(params: MintParams, secret: Buffer, now: Date = new Date()): MandateToken {
  if (typeof params.tool !== 'string' || params.tool.length === 0) {
    throw new TypeError('mint: tool must be a non-empty string');
  }
  if (!Number.isFinite(params.ttlMs) || params.ttlMs <= 0) {
    throw new RangeError('mint: ttlMs must be > 0 (no permanent credentials)');
  }
  for (const raw of params.caveats) {
    const parsed = parseCaveat(raw);
    if (!parsed.ok) throw new TypeError(`mint: rejected caveat — ${JSON.stringify(parsed.reason)}`);
  }
  const body: TokenBody = {
    v: 1,
    jti: uuidv7(now.getTime()),
    tool: params.tool,
    caveats: [...params.caveats],
    iat: now.toISOString(),
    exp: new Date(now.getTime() + params.ttlMs).toISOString(),
    ...(params.parent === undefined ? {} : { parent: params.parent }),
  };
  return { ...body, sig: sign(body, secret) };
}

function parseToken(raw: unknown): Result<MandateToken, VerifyFailure> {
  const bad = (detail: string): Result<MandateToken, VerifyFailure> =>
    err({ code: 'MALFORMED', detail });

  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return bad('not an object');
  const t = raw as Record<string, unknown>;
  if (t['v'] !== 1) return bad('v must be 1');
  if (typeof t['jti'] !== 'string' || t['jti'].length === 0) return bad('jti must be a string');
  if (typeof t['tool'] !== 'string' || t['tool'].length === 0) return bad('tool must be a string');
  if (!Array.isArray(t['caveats'])) return bad('caveats must be an array');
  if (!isIso8601(t['iat'])) return bad('iat must be ISO8601');
  if (!isIso8601(t['exp'])) return bad('exp must be ISO8601');
  if (typeof t['sig'] !== 'string') return bad('sig must be a string');
  if (t['parent'] !== undefined && typeof t['parent'] !== 'string') {
    return bad('parent must be a string when present');
  }
  return ok(raw as MandateToken);
}

/**
 * 校验顺序固定：结构 → 签名 → caveat 合法性 → 吊销 → 过期 → 次数。
 * 任何异常路径（含注入回调抛错）都落在拒绝，绝不 catch 后放行（Hard rule #2）。
 */
export function verify(raw: unknown, ctx: VerifyContext): Result<void, VerifyFailure> {
  try {
    const parsed = parseToken(raw);
    if (!parsed.ok) return parsed;
    const token = parsed.value;

    if (!signatureMatches(token, ctx.secret)) return err({ code: 'BAD_SIG' });

    const caveats: Caveat[] = [];
    for (const rawCaveat of token.caveats) {
      const c = parseCaveat(rawCaveat);
      if (!c.ok) return err(c.reason);
      caveats.push(c.value);
    }

    if (ctx.revoked(token.jti)) return err({ code: 'REVOKED' });

    const now = ctx.now.getTime();
    if (!Number.isFinite(now)) return err({ code: 'MALFORMED', detail: 'ctx.now is invalid' });
    if (now >= Date.parse(token.exp)) return err({ code: 'EXPIRED' });

    const count = ctx.callCount(token.jti);
    if (!Number.isFinite(count) || count < 0) {
      return err({
        code: 'MALFORMED',
        detail: 'callCount is not a non-negative number',
      });
    }

    for (const c of caveats) {
      if (c.kind === 'expires_at' && now >= Date.parse(c.value)) return err({ code: 'EXPIRED' });
      if (c.kind === 'max_calls' && count >= c.value) return err({ code: 'CALLS_EXHAUSTED' });
      if (c.kind === 'single_use' && count >= 1) return err({ code: 'CALLS_EXHAUSTED' });
    }

    return ok(undefined);
  } catch (e) {
    // fail-closed：注入的 callCount/revoked 崩了也必须是拒绝
    return err({ code: 'MALFORMED', detail: `verify threw: ${String(e)}` });
  }
}

/** 单调衰减：只能加 caveat、只能缩短 TTL，tool 不可更改。 */
export function attenuate(
  token: MandateToken,
  add: { caveats?: readonly Caveat[]; ttlMs?: number },
  secret: Buffer,
  ctx: { now?: Date } = {},
): Result<MandateToken, AttenuateFailure> {
  const now = ctx.now ?? new Date();

  // 不给未通过校验的凭证续命；次数/吊销与衰减无关，此处只看签名与时效
  const source = verify(token, {
    secret,
    now,
    callCount: () => 0,
    revoked: () => false,
  });
  if (!source.ok) return err({ code: 'SOURCE_INVALID', detail: source.reason.code });

  const added = add.caveats ?? [];
  if (added.length === 0 && add.ttlMs === undefined) return err({ code: 'NO_OP' });

  for (const raw of added) {
    const parsed = parseCaveat(raw);
    if (!parsed.ok) return err(parsed.reason);
  }

  const remainingMs = Date.parse(token.exp) - now.getTime();
  if (add.ttlMs !== undefined) {
    if (!Number.isFinite(add.ttlMs) || add.ttlMs <= 0) {
      return err({ code: 'MALFORMED', detail: 'ttlMs must be > 0' });
    }
    if (add.ttlMs > remainingMs) return err({ code: 'TTL_EXTENDS' });
  }

  const body: TokenBody = {
    v: 1,
    jti: uuidv7(now.getTime()),
    tool: token.tool,
    caveats: [...token.caveats, ...added],
    iat: now.toISOString(),
    exp: add.ttlMs === undefined ? token.exp : new Date(now.getTime() + add.ttlMs).toISOString(),
    parent: token.jti,
  };
  return ok({ ...body, sig: sign(body, secret) });
}
