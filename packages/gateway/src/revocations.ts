import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';

import { z } from 'zod';

import type { RevocationEntry, RevocationStore } from './types.js';

const entrySchema = z.object({
  jti: z.string().min(1),
  ts: z.string().min(1),
  reason: z.string(),
  by: z.string(),
});

/**
 * 控制面 sidecar：state/revocations.jsonl，只追加，与 traces/ 平级。
 * Phase 1 不提供解吊销——想恢复权限就重新 mint，parent 链留审计痕迹。
 */
export function jsonlRevocationStore(options: { dir: string; now?: () => Date }): RevocationStore {
  const now = options.now ?? ((): Date => new Date());
  mkdirSync(options.dir, { recursive: true });
  const file = join(options.dir, 'revocations.jsonl');
  let fileExists = existsSync(file);

  const entries: RevocationEntry[] = [];
  const revoked = new Set<string>();

  if (fileExists) {
    for (const [i, line] of readFileSync(file, 'utf8').split('\n').entries()) {
      if (line.trim() === '') continue;
      let raw: unknown;
      try {
        raw = JSON.parse(line);
      } catch (e) {
        // fail-closed：宁可起不来，也不能静默当作"没人被吊销"
        throw new Error(`吊销登记簿第 ${i + 1} 行不是合法 JSON（${file}）: ${String(e)}`);
      }
      const parsed = entrySchema.safeParse(raw);
      if (!parsed.success) {
        throw new Error(
          `吊销登记簿第 ${i + 1} 行结构非法（${file}）: ${z.prettifyError(parsed.error)}`,
        );
      }
      entries.push(parsed.data);
      revoked.add(parsed.data.jti);
    }
  }

  return {
    revoke(jti, meta = {}) {
      const entry: RevocationEntry = {
        jti,
        ts: now().toISOString(),
        reason: meta.reason ?? 'unspecified',
        by: meta.by ?? 'operator',
      };
      // fsync：revoke() 一旦返回成功，操作员就形成了"这枚凭证已死"的信念。
      // 让这条记录停在页缓存里，等于把复活窗口从"必然"缩到"几毫秒"——
      // 而信念不区分窗口大小（ADR-0005 第 1 款）。吊销是低频操作，同步开销无所谓。
      const fd = openSync(file, 'a');
      try {
        writeSync(fd, `${JSON.stringify(entry)}\n`);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      // 首次创建时目录项本身也要 fsync：部分文件系统上只 fsync 文件 fd，
      // 掉电后整个文件会消失。低频路径，不做平台兜底——真失败就该响
      if (!fileExists) {
        const dirFd = openSync(options.dir, 'r');
        try {
          fsyncSync(dirFd);
        } finally {
          closeSync(dirFd);
        }
        fileExists = true;
      }
      entries.push(entry);
      revoked.add(jti);
    },
    isRevoked: (jti) => revoked.has(jti),
    list: () => [...entries],
  };
}
