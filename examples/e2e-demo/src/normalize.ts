import { serializeEvent } from '@mandate/core';
import type { TraceEvent } from '@mandate/core';

/**
 * 每次跑都会变、但与"行为是否改变"无关的字段。
 * 忽略它们之后，trace 序列就成了一份可 diff 的行为基线。
 */
const VOLATILE_FIELDS = ['ts', 'argsDigest'] as const;
const VOLATILE_META = ['commit', 'durationMs', 'resultDigest', 'queuedAt'] as const;

/**
 * jti 是 uuid v7，每次都不同，但**出现顺序**是行为的一部分。
 * 按首次出现的顺序换成 jti#1 / jti#2……既稳定又保留了"哪几条事件同属一枚凭证"。
 */
function aliaser(): (jti: string) => string {
  const seen = new Map<string, string>();
  return (jti) => {
    const existing = seen.get(jti);
    if (existing !== undefined) return existing;
    const alias = `jti#${seen.size + 1}`;
    seen.set(jti, alias);
    return alias;
  };
}

export function normalizeEvents(events: readonly TraceEvent[]): string[] {
  const alias = aliaser();
  return events.map((event) => {
    const normalized: Record<string, unknown> = { ...event };
    for (const field of VOLATILE_FIELDS) delete normalized[field];
    if (typeof event.jti === 'string') normalized['jti'] = alias(event.jti);

    if (event.meta !== undefined) {
      const meta: Record<string, string> = { ...event.meta };
      for (const key of VOLATILE_META) delete meta[key];
      if (typeof meta['parent'] === 'string') meta['parent'] = alias(meta['parent']);
      if (Object.keys(meta).length === 0) delete normalized['meta'];
      else normalized['meta'] = meta;
    }
    return serializeEvent(normalized as TraceEvent);
  });
}

export function diffLines(expected: readonly string[], actual: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < Math.max(expected.length, actual.length); i += 1) {
    const want = expected[i];
    const got = actual[i];
    if (want === got) continue;
    if (want !== undefined) out.push(`- [${i}] ${want}`);
    if (got !== undefined) out.push(`+ [${i}] ${got}`);
  }
  return out;
}
