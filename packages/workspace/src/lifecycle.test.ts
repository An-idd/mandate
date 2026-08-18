import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { beginTransaction } from './transaction.js';
import { expectValue, repoFixture } from './testkit.js';
import type { Fixture } from './testkit.js';
import type { Transaction } from './types.js';

let f: Fixture;

beforeEach(async () => {
  f = await repoFixture();
});
afterEach(() => {
  f.cleanup();
});

function begin(
  id: string,
  over: Partial<Parameters<typeof beginTransaction>[0]> = {},
): Promise<Transaction> {
  return beginTransaction({ id, repo: f.repo, tmpRoot: f.tmpRoot, trace: f.trace, ...over });
}

describe('begin：worktree 与分支', () => {
  test('建出独立 worktree 和 mandate/task-{id} 分支', async () => {
    const tx = await begin('t1');
    expect(tx.root).toContain('task-t1');
    expect(existsSync(join(tx.root, 'README.md'))).toBe(true);
    expect(await f.git('branch', '--list', 'mandate/task-t1')).toContain('mandate/task-t1');
    await tx.rollback('done');
  });

  test('worktree 是完整 checkout，读得到基线内容', async () => {
    const tx = await begin('t1');
    expect(readFileSync(join(tx.root, 'value.txt'), 'utf8')).toBe('1\n');
    await tx.rollback('done');
  });

  test('rewrite 把逻辑路径映射进 worktree', async () => {
    const tx = await begin('t1');
    expect(tx.rewrite(join(f.repo, 'src', 'a.ts'))).toBe(join(tx.root, 'src', 'a.ts'));
    expect(tx.rewrite('src/a.ts')).toBe(join(tx.root, 'src', 'a.ts'));
    await tx.rollback('done');
  });

  test('区外路径原样返回，由 gateway 的 realpath 断言去拦', async () => {
    const tx = await begin('t1');
    expect(tx.rewrite('/etc/passwd')).toBe('/etc/passwd');
    await tx.rollback('done');
  });
});

describe('begin 失败时不掩盖 git 的报错', () => {
  test('同一个 id 开两次事务 → 分支已存在，直接抛', async () => {
    const tx = await begin('dup');
    await expect(begin('dup')).rejects.toThrow(/git worktree add/);
    await tx.rollback('done');
  });

  test('repo 不是 git 仓库 → 抛', async () => {
    await expect(
      beginTransaction({ id: 't1', repo: f.tmpRoot, tmpRoot: f.tmpRoot }),
    ).rejects.toThrow();
  });
});

describe('commit：全绿路径', () => {
  test('verifier 通过 → merge，主分支出现变更', async () => {
    const tx = await begin('t1', { verifiers: [expectValue('2')] });
    writeFileSync(join(tx.root, 'value.txt'), '2\n');

    const result = await tx.commit();
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.merged).toBe(true);
    expect(result.value.verifiers.map((v) => v.status)).toEqual(['passed']);
    expect(readFileSync(join(f.repo, 'value.txt'), 'utf8')).toBe('2\n');
    expect(await f.git('log', '--oneline')).toContain('merge task t1');
  });

  test('merge 用 --no-ff，历史上留得下这次事务', async () => {
    const tx = await begin('t1');
    writeFileSync(join(tx.root, 'value.txt'), '2\n');
    await tx.commit();
    const parents = await f.git('rev-list', '--parents', '-n', '1', 'HEAD');
    expect(parents.split(' ')).toHaveLength(3); // merge commit：自己 + 两个父
  });

  test('提交成功后 worktree 目录与分支都清掉', async () => {
    const tx = await begin('t1');
    writeFileSync(join(tx.root, 'value.txt'), '2\n');
    await tx.commit();
    expect(existsSync(tx.root)).toBe(false);
    expect(await f.git('branch', '--list', 'mandate/task-t1')).toBe('');
  });

  test('工作区没有任何改动时不造空提交', async () => {
    const tx = await begin('t1');
    const before = await f.git('rev-parse', 'HEAD');
    const result = await tx.commit();
    expect(result.ok).toBe(true);
    expect(result.ok && result.value.merged).toBe(false);
    expect(await f.git('rev-parse', 'HEAD')).toBe(before);
  });

  test('没有 verifier 时照常提交（空套件不等于失败）', async () => {
    const tx = await begin('t1', { verifiers: [] });
    writeFileSync(join(tx.root, 'value.txt'), '2\n');
    expect((await tx.commit()).ok).toBe(true);
  });

  test('不传 tmpRoot 时落在系统临时目录，不传 now 时用真实时钟', async () => {
    const tx = await beginTransaction({ id: 'default', repo: f.repo, trace: f.trace });
    expect(tx.root).toContain(tmpdir());
    writeFileSync(join(tx.root, 'value.txt'), '2\n');
    expect((await tx.commit()).ok).toBe(true);
    expect(existsSync(tx.root)).toBe(false);
  });

  test('注入时钟时提交时间跟着走', async () => {
    const tx = await begin('t1', { now: () => new Date('2026-03-04T05:06:07.000Z') });
    writeFileSync(join(tx.root, 'value.txt'), '2\n');
    await tx.commit();
    expect(await f.git('log', '-1', '--format=%ad', '--date=iso-strict', 'HEAD^2')).toContain(
      '2026-03-04',
    );
  });

  test('commit trace 记下 merge 后的 HEAD', async () => {
    const tx = await begin('t1');
    writeFileSync(join(tx.root, 'value.txt'), '2\n');
    const result = await tx.commit();
    const event = f.trace.find((e) => e.event === 'commit');
    expect(event?.meta?.['commit']).toBe(result.ok ? result.value.commit : '');
    expect(event?.meta?.['commit']).toBe(await f.git('rev-parse', 'HEAD'));
  });
});

describe('commit：verifier 拒绝路径（主分支必须毫发无损）', () => {
  test('verifier 失败 → 不 merge，主分支 log 与工作树都无痕迹', async () => {
    const before = await f.git('rev-parse', 'HEAD');
    const tx = await begin('t1', { verifiers: [expectValue('999')] });
    writeFileSync(join(tx.root, 'value.txt'), '2\n');

    const result = await tx.commit();
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.reason.code).toBe('VERIFIER_FAILED');

    expect(await f.git('rev-parse', 'HEAD')).toBe(before);
    expect(readFileSync(join(f.repo, 'value.txt'), 'utf8')).toBe('1\n');
    expect(await f.git('status', '--porcelain')).toBe('');
    expect(await f.git('branch', '--list', 'mandate/task-t1')).toBe('');
  });

  test('verifier 失败 → worktree 目录不存在', async () => {
    const tx = await begin('t1', { verifiers: [expectValue('999')] });
    writeFileSync(join(tx.root, 'value.txt'), '2\n');
    await tx.commit();
    expect(existsSync(tx.root)).toBe(false);
  });

  test('verifier 失败 → 落 rollback trace，且没有 commit trace', async () => {
    const tx = await begin('t1', { verifiers: [expectValue('999')] });
    await tx.commit();
    expect(f.trace.find((e) => e.event === 'rollback')?.reason).toBe(
      'VERIFIER_FAILED:value-is-999',
    );
    expect(f.trace.some((e) => e.event === 'commit')).toBe(false);
  });

  test('CommitFailure 里带回每个 verifier 的结果', async () => {
    const tx = await begin('t1', { verifiers: [expectValue('1'), expectValue('999')] });
    const result = await tx.commit();
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason.code).toBe('VERIFIER_FAILED');
    if (result.reason.code !== 'VERIFIER_FAILED') return;
    expect(result.reason.verifiers.map((v) => [v.name, v.status])).toEqual([
      ['value-is-1', 'passed'],
      ['value-is-999', 'failed'],
    ]);
  });
});

describe('rollback', () => {
  test('worktree 与分支都消失，主分支无变化', async () => {
    const before = await f.git('rev-parse', 'HEAD');
    const tx = await begin('t1');
    writeFileSync(join(tx.root, 'value.txt'), '2\n');
    await tx.rollback('agent 放弃');

    expect(existsSync(tx.root)).toBe(false);
    expect(await f.git('branch', '--list', 'mandate/task-t1')).toBe('');
    expect(await f.git('rev-parse', 'HEAD')).toBe(before);
    expect(f.trace.find((e) => e.event === 'rollback')?.reason).toBe('agent 放弃');
  });

  test('重复 rollback 是幂等的，不重复落 trace', async () => {
    const tx = await begin('t1');
    await tx.rollback('第一次');
    await tx.rollback('第二次');
    expect(f.trace.filter((e) => e.event === 'rollback')).toHaveLength(1);
  });

  test('rollback 之后 commit 返回 CLOSED', async () => {
    const tx = await begin('t1');
    await tx.rollback('done');
    const result = await tx.commit();
    expect(result.ok === false && result.reason.code).toBe('CLOSED');
  });

  test('commit 之后再 commit 返回 CLOSED（事务不可重入）', async () => {
    const tx = await begin('t1');
    writeFileSync(join(tx.root, 'value.txt'), '2\n');
    await tx.commit();
    const again = await tx.commit();
    expect(again.ok === false && again.reason.code).toBe('CLOSED');
  });

  test('事务结束后 rewrite / queueIntent 抛错，不静默接受', async () => {
    const tx = await begin('t1');
    await tx.rollback('done');
    expect(() => tx.rewrite('a.ts')).toThrow(/已结束/);
    expect(() =>
      tx.queueIntent({ tool: 'git.push', args: {}, jti: 'x', queuedAt: '2026-01-01' }),
    ).toThrow(/已结束/);
  });
});

describe('并行事务互不污染', () => {
  test('两个事务各写各的文件，双双提交后主分支都有', async () => {
    const a = await begin('a');
    const b = await begin('b');
    expect(a.root).not.toBe(b.root);

    writeFileSync(join(a.root, 'a.txt'), 'from-a\n');
    writeFileSync(join(b.root, 'b.txt'), 'from-b\n');
    // b 看不到 a 的改动
    expect(existsSync(join(b.root, 'a.txt'))).toBe(false);

    expect((await a.commit()).ok).toBe(true);
    expect((await b.commit()).ok).toBe(true);
    expect(readFileSync(join(f.repo, 'a.txt'), 'utf8')).toBe('from-a\n');
    expect(readFileSync(join(f.repo, 'b.txt'), 'utf8')).toBe('from-b\n');
  });

  test('一个事务回滚不影响另一个提交', async () => {
    const a = await begin('a');
    const b = await begin('b');
    writeFileSync(join(a.root, 'a.txt'), 'from-a\n');
    writeFileSync(join(b.root, 'b.txt'), 'from-b\n');

    await a.rollback('放弃');
    expect((await b.commit()).ok).toBe(true);

    expect(existsSync(join(f.repo, 'a.txt'))).toBe(false);
    expect(readFileSync(join(f.repo, 'b.txt'), 'utf8')).toBe('from-b\n');
  });

  test('两个事务改同一文件造成冲突 → 第二个 MERGE_FAILED，主分支停在第一个', async () => {
    const a = await begin('a');
    const b = await begin('b');
    writeFileSync(join(a.root, 'value.txt'), 'from-a\n');
    writeFileSync(join(b.root, 'value.txt'), 'from-b\n');

    expect((await a.commit()).ok).toBe(true);
    const second = await b.commit();
    expect(second.ok).toBe(false);
    expect(second.ok === false && second.reason.code).toBe('MERGE_FAILED');

    expect(readFileSync(join(f.repo, 'value.txt'), 'utf8')).toBe('from-a\n');
    expect(await f.git('status', '--porcelain')).toBe('');
    expect(existsSync(b.root)).toBe(false);
  });
});
