import { z } from 'zod';

import { canonicalize } from './canonicalize.js';
import { err, ok } from './types.js';
import type { Result } from './types.js';

export const TRACE_EVENT_KINDS = [
  'mint',
  'call',
  'ok',
  'error',
  'blocked',
  'attenuate',
  'exception_request',
  'human_decision',
  'verify',
  'commit',
  'rollback',
] as const;

/**
 * looseObject 而非 strict：trace 只追加、schema 只加可选字段（Hard rule #5），
 * 旧版本读到新版本写的行必须能解析并原样保留多余字段。
 */
export const traceEventSchema = z.looseObject({
  ts: z.string().min(1),
  taskId: z.string().min(1),
  taskClass: z.string(),
  seq: z.number().int().nonnegative(),
  event: z.enum(TRACE_EVENT_KINDS),
  tool: z.string().optional(),
  jti: z.string().optional(),
  argsDigest: z.string().optional(),
  reason: z.string().optional(),
  human: z
    .object({ decision: z.enum(['approve', 'deny']), reason: z.string().optional() })
    .optional(),
  meta: z.record(z.string(), z.string()).optional(),
});

export type TraceEvent = z.infer<typeof traceEventSchema>;

/**
 * 事件体：ts/taskId/taskClass/seq 由落盘方补齐。gateway 与 workspace 共用。
 * 用 Pick 逐字段列出而不是 Omit——TraceEvent 是 looseObject，带索引签名，
 * Omit 之后只剩索引签名，具名字段会全部消失。
 */
export type TraceEventBody = Pick<
  TraceEvent,
  'event' | 'tool' | 'jti' | 'argsDigest' | 'reason' | 'human' | 'meta'
>;

/** 一条 JSONL 行（不含换行）。key 顺序确定，供 M5 的 replay diff 使用。 */
export function serializeEvent(event: TraceEvent): string {
  return canonicalize(event);
}

export function parseEvent(line: string): Result<TraceEvent, { detail: string }> {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch (e) {
    return err({ detail: `invalid JSON: ${String(e)}` });
  }
  const parsed = traceEventSchema.safeParse(raw);
  if (!parsed.success) {
    return err({ detail: z.prettifyError(parsed.error) });
  }
  return ok(parsed.data);
}
