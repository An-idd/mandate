import { posix } from 'node:path';

import { err, ok } from './types.js';
import type { CallDescriptor, Caveat, CaveatViolation, Result } from './types.js';

/** ReDoS 闸门，见 docs/ADR/0002-regex-dos-guard.md */
const MAX_PATTERN_LEN = 256;
const MAX_INPUT_LEN = 4096;

/**
 * 嵌套量词的静态探测：`(a+)+`、`(\d*)*` 这类会指数回溯的模式一律拒。
 * ponytail: 正则启发式而非真正的自动机分析，够挡住教科书级 ReDoS；
 * 要严格保证线性时间就换 re2（届时删掉这个常量）。
 */
const NESTED_QUANTIFIER = /\((?:[^()\\]|\\.)*[*+}](?:[^()\\]|\\.)*\)\s*[*+{]/;

const ISO8601 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

export function isIso8601(v: unknown): v is string {
  return typeof v === 'string' && ISO8601.test(v) && Number.isFinite(Date.parse(v));
}

export type CaveatParseFailure =
  { code: 'UNKNOWN_CAVEAT'; kind: string } | { code: 'MALFORMED'; detail: string };

function has(args: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(args, key);
}

const isNonEmptyString = (v: unknown): v is string => typeof v === 'string' && v.length > 0;

/**
 * 单条 caveat 的结构与值域校验。未知 kind 与畸形值都返回失败——
 * 调用方（mint/verify/checkCaveats）一律据此拒绝（Hard rule #2）。
 */
export function parseCaveat(raw: unknown): Result<Caveat, CaveatParseFailure> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return err({ code: 'MALFORMED', detail: 'caveat is not an object' });
  }
  const c = raw as Record<string, unknown>;
  if (typeof c['kind'] !== 'string') {
    return err({ code: 'MALFORMED', detail: 'caveat.kind is not a string' });
  }
  const kind = c['kind'];
  const bad = (detail: string): Result<Caveat, CaveatParseFailure> =>
    err({ code: 'MALFORMED', detail: `${kind}: ${detail}` });

  switch (kind) {
    case 'path_prefix':
      if (!isNonEmptyString(c['value'])) return bad('value must be a non-empty string');
      return ok({ kind, value: c['value'] });

    case 'max_calls':
      if (!Number.isInteger(c['value']) || (c['value'] as number) < 0) {
        return bad('value must be a non-negative integer');
      }
      return ok({ kind, value: c['value'] as number });

    case 'expires_at':
      if (!isIso8601(c['value'])) return bad('value must be an ISO8601 timestamp');
      return ok({ kind, value: c['value'] });

    case 'single_use':
      if (c['value'] !== true) return bad('value must be true');
      return ok({ kind, value: true });

    case 'arg_equals':
      if (!isNonEmptyString(c['key'])) return bad('key must be a non-empty string');
      if (typeof c['value'] !== 'string') return bad('value must be a string');
      return ok({ kind, key: c['key'], value: c['value'] });

    case 'arg_matches':
      if (!isNonEmptyString(c['key'])) return bad('key must be a non-empty string');
      if (typeof c['pattern'] !== 'string') return bad('pattern must be a string');
      return ok({ kind, key: c['key'], pattern: c['pattern'] });

    default:
      return err({ code: 'UNKNOWN_CAVEAT', kind });
  }
}

/** caveat 对具体调用参数的求值。纯函数，AND 语义，任何异常路径都落在拒绝。 */
export function checkCaveats(
  caveats: readonly Caveat[],
  call: CallDescriptor,
): Result<void, CaveatViolation> {
  try {
    for (const raw of caveats) {
      const parsed = parseCaveat(raw);
      if (!parsed.ok) {
        return err(
          parsed.reason.code === 'UNKNOWN_CAVEAT'
            ? parsed.reason
            : { code: 'MALFORMED_CAVEAT', detail: parsed.reason.detail },
        );
      }
      const c = parsed.value;
      let step: Result<void, CaveatViolation> = ok(undefined);
      switch (c.kind) {
        case 'path_prefix':
          step = checkPathPrefix(c.value, call);
          break;
        case 'arg_equals':
          step = checkArgEquals(c.key, c.value, call);
          break;
        case 'arg_matches':
          step = checkArgMatches(c.key, c.pattern, call);
          break;
        // max_calls / single_use / expires_at 需要时钟与调用计数，归 verify 管
        default:
          break;
      }
      if (!step.ok) return step;
    }
    return ok(undefined);
  } catch (e) {
    return err({
      code: 'MALFORMED_CAVEAT',
      detail: `checkCaveats threw: ${String(e)}`,
    });
  }
}

function checkPathPrefix(prefix: string, call: CallDescriptor): Result<void, CaveatViolation> {
  const escape = (arg: string): Result<void, CaveatViolation> =>
    err({ code: 'PATH_ESCAPE', kind: 'path_prefix', arg });

  // policy 写错（相对前缀）不能退化成放行
  if (!posix.isAbsolute(prefix)) return escape(prefix);
  const root = posix.normalize(prefix).replace(/\/+$/, '') || '/';
  const boundary = root === '/' ? '/' : `${root}/`;

  for (const key of call.pathArgs) {
    if (!has(call.args, key)) continue; // 工具没传这个路径参数，无路径可查
    const raw = call.args[key];
    if (typeof raw !== 'string' || raw.length === 0) return escape(key);
    if (raw.includes('\0')) return escape(key); // Node fs 会在 NUL 处截断
    const resolved = posix.resolve(root, raw);
    if (resolved !== root && !resolved.startsWith(boundary)) return escape(key);
  }
  return ok(undefined);
}

function checkArgEquals(
  key: string,
  expected: string,
  call: CallDescriptor,
): Result<void, CaveatViolation> {
  if (!has(call.args, key)) return err({ code: 'ARG_MISSING', kind: 'arg_equals', key });
  const actual = call.args[key];
  if (typeof actual !== 'string' || actual !== expected) {
    return err({ code: 'ARG_MISMATCH', kind: 'arg_equals', key });
  }
  return ok(undefined);
}

function checkArgMatches(
  key: string,
  pattern: string,
  call: CallDescriptor,
): Result<void, CaveatViolation> {
  if (pattern.length > MAX_PATTERN_LEN) {
    return err({
      code: 'BAD_PATTERN',
      kind: 'arg_matches',
      detail: 'pattern too long',
    });
  }
  if (NESTED_QUANTIFIER.test(pattern)) {
    return err({
      code: 'BAD_PATTERN',
      kind: 'arg_matches',
      detail: 'nested quantifier',
    });
  }
  let re: RegExp;
  try {
    re = new RegExp(pattern);
  } catch (e) {
    return err({ code: 'BAD_PATTERN', kind: 'arg_matches', detail: String(e) });
  }
  if (!has(call.args, key)) return err({ code: 'ARG_MISSING', kind: 'arg_matches', key });
  const actual = call.args[key];
  if (typeof actual !== 'string') return err({ code: 'ARG_MISMATCH', kind: 'arg_matches', key });
  if (actual.length > MAX_INPUT_LEN) {
    return err({ code: 'ARG_TOO_LONG', kind: 'arg_matches', key });
  }
  if (!re.test(actual)) return err({ code: 'ARG_MISMATCH', kind: 'arg_matches', key });
  return ok(undefined);
}
