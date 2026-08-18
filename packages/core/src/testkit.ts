import { createHmac } from 'node:crypto';

import { canonicalize } from './canonicalize.js';
import type { MandateToken, VerifyContext } from './types.js';

/** Hard rule #1：测试里只用 TEST_ 前缀假密钥 */
export const SECRET = Buffer.from('TEST_secret_do_not_use_in_prod');
export const OTHER_SECRET = Buffer.from('TEST_other_secret');

export const NOW = new Date('2026-01-01T00:00:00.000Z');

export function ctx(over: Partial<VerifyContext> = {}): VerifyContext {
  return {
    secret: SECRET,
    now: NOW,
    callCount: () => 0,
    revoked: () => false,
    ...over,
  };
}

/** 深拷贝后改一个字段，用于篡改检测 */
export function tamper<K extends keyof MandateToken>(
  token: MandateToken,
  key: K,
  value: MandateToken[K],
): MandateToken {
  return { ...structuredClone(token), [key]: value };
}

/**
 * 用真实算法给任意 body 签名——用于构造 mint 拒绝铸造、但攻击者可能伪造的
 * "签名合法 + 内容非法" 凭证（旧 gateway 收到新版凭证也是同一形态）。
 * 故意不复用实现里的 sign()，作为对签名算法的独立复算。
 */
export function forge(body: Record<string, unknown>, secret: Buffer = SECRET): MandateToken {
  const full = {
    v: 1,
    jti: '01890a5d-ac96-774b-bcce-b302099a8057',
    tool: 'fs.write',
    caveats: [],
    iat: NOW.toISOString(),
    exp: new Date(NOW.getTime() + 3_600_000).toISOString(),
    ...body,
  };
  const sig = createHmac('sha256', secret).update(canonicalize(full)).digest('base64url');
  return { ...full, sig } as MandateToken;
}
