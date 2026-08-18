import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { beginTransaction } from './transaction.js';
import { runVerifier, runVerifiers } from './verifier.js';
import { expectValue, repoFixture } from './testkit.js';
import type { Fixture } from './testkit.js';
import type { VerifierSpec } from './types.js';

let f: Fixture;

beforeEach(async () => {
  f = await repoFixture();
});
afterEach(() => {
  f.cleanup();
});

const spec = (name: string, cmd: string[], timeoutMs = 10_000): VerifierSpec => ({
  name,
  cmd,
  timeoutMs,
});

describe('runVerifier 三态', () => {
  test('退出码 0 → passed', async () => {
    const result = await runVerifier(spec('ok', ['sh', '-c', 'exit 0']), f.repo);
    expect(result).toMatchObject({ name: 'ok', status: 'passed', exitCode: 0 });
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  test('退出码非 0 → failed，带回退出码', async () => {
    const result = await runVerifier(spec('bad', ['sh', '-c', 'exit 3']), f.repo);
    expect(result).toMatchObject({ status: 'failed', exitCode: 3 });
  });

  test('超时 → timeout（独立一态，不混进 failed）', async () => {
    const result = await runVerifier(spec('slow', ['sh', '-c', 'sleep 5'], 300), f.repo);
    expect(result.status).toBe('timeout');
    expect(result.exitCode).toBeNull();
  });

  test('命令根本不存在 → failed（跑不起来的门等于没有门）', async () => {
    const result = await runVerifier(spec('missing', ['mandate-no-such-binary-xyz']), f.repo);
    expect(result.status).toBe('failed');
  });

  test('空命令 → failed（跑不起来的门不能当成没有门）', async () => {
    const result = await runVerifier({ name: 'empty', cmd: [], timeoutMs: 1000 }, f.repo);
    expect(result).toMatchObject({ status: 'failed', exitCode: null });
  });

  test('在指定的 cwd 里执行', async () => {
    const result = await runVerifier(spec('pwd', ['sh', '-c', 'test -f README.md']), f.repo);
    expect(result.status).toBe('passed');
  });

  test('durationMs 用注入的时钟算得出来', async () => {
    let t = 1000;
    const result = await runVerifier(spec('ok', ['sh', '-c', 'exit 0']), f.repo, () => (t += 250));
    expect(result.durationMs).toBe(250);
  });
});

describe('runVerifiers 套件语义', () => {
  test('全通过则跑完全部', async () => {
    const results = await runVerifiers(
      [spec('a', ['sh', '-c', 'exit 0']), spec('b', ['sh', '-c', 'exit 0'])],
      f.repo,
    );
    expect(results.map((r) => r.name)).toEqual(['a', 'b']);
  });

  test('第一个不通过就停，后面的门不再执行', async () => {
    const sentinel = join(f.repo, 'second-ran.txt');
    const results = await runVerifiers(
      [spec('fails', ['sh', '-c', 'exit 1']), spec('second', ['sh', '-c', `touch ${sentinel}`])],
      f.repo,
    );
    expect(results.map((r) => r.name)).toEqual(['fails']);
    expect(existsSync(sentinel)).toBe(false);
  });

  test('超时同样中断后续', async () => {
    const results = await runVerifiers(
      [spec('slow', ['sh', '-c', 'sleep 5'], 300), spec('never', ['sh', '-c', 'exit 0'])],
      f.repo,
    );
    expect(results).toHaveLength(1);
    expect(results[0]?.status).toBe('timeout');
  });

  test('空套件返回空数组', async () => {
    expect(await runVerifiers([], f.repo)).toEqual([]);
  });

  test('onResult 逐条回调，供落 trace', async () => {
    const seen: string[] = [];
    await runVerifiers([spec('a', ['sh', '-c', 'exit 0'])], f.repo, (r) => seen.push(r.name));
    expect(seen).toEqual(['a']);
  });
});

describe('verifier 在事务里的三态表现', () => {
  test('超时 → 事务按 rollback 处理，reason 区分得出是超时', async () => {
    const tx = await beginTransaction({
      id: 't1',
      repo: f.repo,
      tmpRoot: f.tmpRoot,
      trace: f.trace,
      verifiers: [spec('slow', ['sh', '-c', 'sleep 5'], 300)],
    });
    writeFileSync(join(tx.root, 'value.txt'), '2\n');

    const result = await tx.commit();
    expect(result.ok).toBe(false);
    if (result.ok || result.reason.code !== 'VERIFIER_FAILED') return;
    expect(result.reason.verifiers[0]?.status).toBe('timeout');
    expect(f.trace.find((e) => e.event === 'rollback')?.reason).toBe('VERIFIER_TIMEOUT:slow');
  });

  test('verifier 跑在 worktree 里，看到的是本事务的改动而不是主分支的', async () => {
    const tx = await beginTransaction({
      id: 't1',
      repo: f.repo,
      tmpRoot: f.tmpRoot,
      trace: f.trace,
      verifiers: [expectValue('2')],
    });
    writeFileSync(join(tx.root, 'value.txt'), '2\n');
    expect((await tx.commit()).ok).toBe(true);
  });

  test('每个 verifier 各落一条 verify trace，带状态与耗时', async () => {
    const tx = await beginTransaction({
      id: 't1',
      repo: f.repo,
      tmpRoot: f.tmpRoot,
      trace: f.trace,
      verifiers: [expectValue('1'), expectValue('999')],
    });
    await tx.commit();
    const events = f.trace.filter((e) => e.event === 'verify');
    expect(events.map((e) => [e.tool, e.reason])).toEqual([
      ['value-is-1', 'passed'],
      ['value-is-999', 'failed'],
    ]);
    expect(events[0]?.meta?.['durationMs']).toMatch(/^\d+$/);
    expect(events[0]?.meta?.['exitCode']).toBe('0');
  });
});

describe('Hard rule #4：没有任何运行时修改 verifier 的 API', () => {
  test('Transaction 上不存在任何暴露 verifier 的成员', async () => {
    const tx = await beginTransaction({
      id: 't1',
      repo: f.repo,
      tmpRoot: f.tmpRoot,
      verifiers: [expectValue('1')],
    });
    expect(Object.keys(tx).sort()).toEqual(
      ['commit', 'id', 'queueIntent', 'rewrite', 'rollback', 'root'].sort(),
    );
    for (const key of Object.keys(tx)) {
      expect(key.toLowerCase()).not.toContain('verif');
    }
    expect((tx as unknown as Record<string, unknown>)['verifiers']).toBeUndefined();
    await tx.rollback('done');
  });

  test('begin 之后改调用方手里的数组，不影响本次事务', async () => {
    const suite: VerifierSpec[] = [expectValue('999')];
    const tx = await beginTransaction({
      id: 't1',
      repo: f.repo,
      tmpRoot: f.tmpRoot,
      verifiers: suite,
    });
    suite.length = 0; // 想把门全撤掉
    suite.push(spec('always-ok', ['sh', '-c', 'exit 0']));

    const result = await tx.commit();
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.reason.code).toBe('VERIFIER_FAILED');
  });

  test('改调用方手里的 spec 对象本身，也不影响本次事务', async () => {
    const failing = expectValue('999');
    const tx = await beginTransaction({
      id: 't1',
      repo: f.repo,
      tmpRoot: f.tmpRoot,
      verifiers: [failing],
    });
    failing.cmd = ['sh', '-c', 'exit 0']; // 想把命令换成必过的
    expect((await tx.commit()).ok).toBe(false);
  });
});
