/** 统一 Result 风格：gateway 内不用异常做控制流 */
export type Result<T, E> = { ok: true; value: T } | { ok: false; reason: E };

export const ok = <T>(value: T): Result<T, never> => ({ ok: true, value });
export const err = <E>(reason: E): Result<never, E> => ({ ok: false, reason });

export type Caveat =
  | { kind: 'path_prefix'; value: string }
  | { kind: 'max_calls'; value: number }
  | { kind: 'expires_at'; value: string }
  | { kind: 'single_use'; value: true }
  | { kind: 'arg_equals'; key: string; value: string }
  | { kind: 'arg_matches'; key: string; pattern: string };

export interface MandateToken {
  v: 1;
  jti: string;
  tool: string;
  caveats: Caveat[];
  iat: string;
  exp: string;
  parent?: string;
  sig: string;
}

export type VerifyFailure =
  | { code: 'BAD_SIG' }
  | { code: 'EXPIRED' }
  | { code: 'REVOKED' }
  | { code: 'CALLS_EXHAUSTED' }
  | { code: 'UNKNOWN_CAVEAT'; kind: string }
  | { code: 'MALFORMED'; detail: string };

export type AttenuateFailure =
  | { code: 'TTL_EXTENDS' }
  | { code: 'NO_OP' }
  | { code: 'UNKNOWN_CAVEAT'; kind: string }
  | { code: 'MALFORMED'; detail: string }
  | { code: 'SOURCE_INVALID'; detail: string };

export type CaveatViolation =
  | { code: 'PATH_ESCAPE'; kind: 'path_prefix'; arg: string }
  | { code: 'ARG_MISMATCH'; kind: 'arg_equals' | 'arg_matches'; key: string }
  | {
      code: 'ARG_MISSING';
      kind: 'arg_equals' | 'arg_matches' | 'path_prefix';
      key: string;
    }
  | { code: 'BAD_PATTERN'; kind: 'arg_matches'; detail: string }
  | { code: 'ARG_TOO_LONG'; kind: 'arg_matches'; key: string }
  | { code: 'UNKNOWN_CAVEAT'; kind: string }
  | { code: 'MALFORMED_CAVEAT'; detail: string };

export interface VerifyContext {
  secret: Buffer;
  now: Date;
  callCount: (jti: string) => number;
  revoked: (jti: string) => boolean;
}

export interface CallDescriptor {
  tool: string;
  args: Record<string, unknown>;
  pathArgs: readonly string[];
}
