import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { parseEvent, serializeEvent } from '@mandate/core';
import type { TraceEvent } from '@mandate/core';

import type { TraceSink } from './types.js';

/** JSONL 追加写，每 task 一个文件 traces/{taskId}.jsonl（SPEC §1.4） */
export function jsonlTraceSink(options: {
  dir: string;
  taskId: string;
  taskClass: string;
  now?: () => Date;
}): TraceSink {
  const now = options.now ?? ((): Date => new Date());
  mkdirSync(options.dir, { recursive: true });
  const file = join(options.dir, `${options.taskId}.jsonl`);

  const events: TraceEvent[] = [];
  if (existsSync(file)) {
    for (const [i, line] of readFileSync(file, 'utf8').split('\n').entries()) {
      if (line.trim() === '') continue;
      const parsed = parseEvent(line);
      if (!parsed.ok) {
        // fail-closed：读不懂的 trace 意味着数不准配额，宁可起不来
        throw new Error(`trace 第 ${i + 1} 行无法解析（${file}）: ${parsed.reason.detail}`);
      }
      events.push(parsed.value);
    }
  }

  let seq = events.reduce((max, e) => Math.max(max, e.seq + 1), 0);

  return {
    append(body) {
      const event: TraceEvent = {
        ...body,
        event: body.event,
        ts: now().toISOString(),
        taskId: options.taskId,
        taskClass: options.taskClass,
        seq,
      };
      seq += 1;
      appendFileSync(file, `${serializeEvent(event)}\n`);
      events.push(event);
    },
    read: () => [...events],
  };
}

/**
 * 崩溃恢复：从 trace 重放出 jti → callCount（SPEC §2.3）。
 * 只数 call —— 它在门禁全过、执行之前落盘，所以"到达执行边界"即计数（ADR-0005 第 2 款）。
 */
export function replayCallCounts(events: readonly TraceEvent[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const event of events) {
    if (event.event !== 'call' || typeof event.jti !== 'string') continue;
    counts.set(event.jti, (counts.get(event.jti) ?? 0) + 1);
  }
  return counts;
}
