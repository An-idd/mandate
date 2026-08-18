import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { execa } from 'execa';

import type { TraceEventBody } from '@mandate/core';
import type { TraceAppender } from './types.js';

const IDENTITY = [
  '-c',
  'user.name=mandate-test',
  '-c',
  'user.email=test@localhost',
  '-c',
  'commit.gpgsign=false',
];

export interface Fixture {
  repo: string;
  tmpRoot: string;
  trace: TraceEventBody[] & TraceAppender;
  git(...args: string[]): Promise<string>;
  cleanup(): void;
}

/** 真实的临时 git 仓库：一个初始提交，主分支名固定为 main */
export async function repoFixture(): Promise<Fixture> {
  const dir = mkdtempSync(join(tmpdir(), 'mandate-repo-'));
  const repo = join(dir, 'repo');
  const tmpRoot = join(dir, 'worktrees');
  mkdirSync(tmpRoot, { recursive: true });
  await execa('git', ['init', '-b', 'main', repo], { cwd: dir });
  writeFileSync(join(repo, 'README.md'), '# fixture\n');
  writeFileSync(join(repo, 'value.txt'), '1\n');
  await execa('git', ['add', '-A'], { cwd: repo });
  await execa('git', [...IDENTITY, 'commit', '-m', 'init'], { cwd: repo });

  const events: TraceEventBody[] = [];
  const trace = Object.assign(events, {
    append(body: TraceEventBody): void {
      events.push(body);
    },
  });

  return {
    repo,
    tmpRoot,
    trace,
    git: async (...args: string[]): Promise<string> =>
      (await execa('git', args, { cwd: repo })).stdout.trim(),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/** 一个可控的 verifier：读 worktree 里的 value.txt，等于期望值才通过 */
export function expectValue(
  expected: string,
  timeoutMs = 10_000,
): {
  name: string;
  cmd: string[];
  timeoutMs: number;
} {
  return {
    name: `value-is-${expected}`,
    cmd: ['sh', '-c', `test "$(cat value.txt)" = "${expected}"`],
    timeoutMs,
  };
}
