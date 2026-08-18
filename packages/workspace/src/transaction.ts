import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';

import { execa } from 'execa';

import { runVerifiers } from './verifier.js';
import type {
  CommitFailure,
  CommitReport,
  IntentResult,
  IntentRunner,
  SideEffectIntent,
  TraceAppender,
  Transaction,
  VerifierResult,
  VerifierSpec,
} from './types.js';
import type { Result } from '@mandate/core';

export interface BeginOptions {
  /** = taskId */
  id: string;
  /** 原始仓库绝对路径 */
  repo: string;
  /**
   * verifier 套件。**只在这里传一次**——Transaction 上没有任何读写它的 API，
   * 传进来的数组会被拷贝，调用方之后改自己那份也不影响本次事务（Hard rule #4）。
   */
  verifiers?: readonly VerifierSpec[];
  trace?: TraceAppender;
  runIntent?: IntentRunner;
  now?: () => Date;
  /** 放 worktree 的父目录，默认系统临时目录 */
  tmpRoot?: string;
}

const IDENTITY = [
  '-c',
  'user.name=mandate',
  '-c',
  'user.email=mandate@localhost',
  '-c',
  'commit.gpgsign=false',
];

async function git(cwd: string, args: string[]): Promise<string> {
  const result = await execa('git', args, { cwd, reject: false, all: true });
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(' ')} 失败 (exit ${String(result.exitCode)}): ${result.all}`);
  }
  return result.stdout.trim();
}

async function gitTry(cwd: string, args: string[]): Promise<{ ok: boolean; output: string }> {
  const result = await execa('git', args, { cwd, reject: false });
  return { ok: result.exitCode === 0, output: `${result.stdout}\n${result.stderr}`.trim() };
}

export async function beginTransaction(options: BeginOptions): Promise<Transaction> {
  const now = options.now ?? ((): Date => new Date());
  const repo = resolve(options.repo);
  // 拷贝一份并冻结：调用方手里的数组之后怎么改都与本事务无关
  const verifiers: readonly VerifierSpec[] = Object.freeze(
    (options.verifiers ?? []).map((v) => Object.freeze({ ...v, cmd: Object.freeze([...v.cmd]) })),
  ) as readonly VerifierSpec[];
  const trace = options.trace;
  const runIntent = options.runIntent;

  const branch = `mandate/task-${options.id}`;
  const parent = mkdtempSync(join(options.tmpRoot ?? tmpdir(), 'mandate-tx-'));
  const root = join(parent, `task-${options.id}`);

  await git(repo, ['worktree', 'add', root, '-b', branch]);

  const intents: SideEffectIntent[] = [];
  let closed: string | null = null;

  const ensureOpen = (): void => {
    if (closed !== null) throw new Error(`事务 ${options.id} 已结束（${closed}）`);
  };

  /** 逻辑路径（原仓库下）→ worktree 内的真实路径。区外路径原样返回，交给 gateway 的断言拦 */
  function rewrite(logicalPath: string): string {
    ensureOpen();
    const rel = relative(repo, resolve(repo, logicalPath));
    return rel.startsWith('..') ? logicalPath : join(root, rel);
  }

  function queueIntent(intent: SideEffectIntent): void {
    ensureOpen();
    intents.push(intent);
  }

  async function teardown(): Promise<void> {
    await gitTry(repo, ['worktree', 'remove', '--force', root]);
    await gitTry(repo, ['branch', '-D', branch]);
    rmSync(parent, { recursive: true, force: true });
  }

  async function rollback(reason: string): Promise<void> {
    if (closed !== null) return;
    closed = `rollback: ${reason}`;
    intents.length = 0; // intent 队列直接丢弃
    await teardown();
    trace?.append({ event: 'rollback', reason });
  }

  async function runIntents(): Promise<IntentResult[]> {
    const results: IntentResult[] = [];
    for (const intent of intents) {
      if (runIntent === undefined) {
        const detail = '没有注入 runIntent，副作用无人执行';
        results.push({ intent, status: 'error', detail });
        trace?.append({ event: 'error', tool: intent.tool, jti: intent.jti, reason: 'NO_RUNNER' });
        continue;
      }
      try {
        await runIntent(intent);
        results.push({ intent, status: 'ok' });
        trace?.append({ event: 'ok', tool: intent.tool, jti: intent.jti });
      } catch (e) {
        // Phase 1 简化：不回滚已 merge 的文件变更，但必须逐条上报
        results.push({ intent, status: 'error', detail: String(e) });
        trace?.append({
          event: 'error',
          tool: intent.tool,
          jti: intent.jti,
          reason: 'INTENT_FAILED',
        });
      }
    }
    return results;
  }

  async function commit(): Promise<Result<CommitReport, CommitFailure>> {
    if (closed !== null) {
      return { ok: false, reason: { code: 'CLOSED', detail: closed } };
    }

    // 1. verifier 套件先跑，跑的是 worktree 里的工作树状态
    const verifierResults: VerifierResult[] = await runVerifiers(verifiers, root, (result) => {
      trace?.append({
        event: 'verify',
        tool: result.name,
        reason: result.status,
        meta: {
          durationMs: String(result.durationMs),
          exitCode: result.exitCode === null ? 'none' : String(result.exitCode),
        },
      });
    });
    const failed = verifierResults.find((r) => r.status !== 'passed');
    if (failed !== undefined) {
      // 不 merge、不执行 intents、worktree remove --force
      await rollback(`VERIFIER_${failed.status.toUpperCase()}:${failed.name}`);
      return { ok: false, reason: { code: 'VERIFIER_FAILED', verifiers: verifierResults } };
    }

    // 2. 全绿才落 commit 并 merge
    await git(root, ['add', '-A']);
    const dirty = await gitTry(root, ['diff', '--cached', '--quiet']);
    const merged = !dirty.ok;
    if (merged) {
      await git(root, [
        ...IDENTITY,
        'commit',
        '-m',
        `mandate: task ${options.id}`,
        '--date',
        now().toISOString(),
      ]);
      const merge = await gitTry(repo, [
        ...IDENTITY,
        'merge',
        '--no-ff',
        '-m',
        `mandate: merge task ${options.id}`,
        branch,
      ]);
      if (!merge.ok) {
        await gitTry(repo, ['merge', '--abort']);
        await rollback('MERGE_FAILED');
        return { ok: false, reason: { code: 'MERGE_FAILED', detail: merge.output } };
      }
    }

    const head = await git(repo, ['rev-parse', 'HEAD']);

    // 3. merge 成功之后才逐条执行副作用队列
    const intentResults = await runIntents();

    closed = 'committed';
    await teardown();
    trace?.append({
      event: 'commit',
      reason: 'COMMITTED',
      meta: { commit: head, merged: String(merged), intents: String(intentResults.length) },
    });

    return {
      ok: true,
      value: { commit: head, merged, verifiers: verifierResults, intents: intentResults },
    };
  }

  return { id: options.id, root, rewrite, queueIntent, commit, rollback };
}
