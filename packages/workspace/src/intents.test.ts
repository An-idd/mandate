import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { beginTransaction } from './transaction.js';
import { expectValue, repoFixture } from './testkit.js';
import type { Fixture } from './testkit.js';
import type { SideEffectIntent } from './types.js';

let f: Fixture;

beforeEach(async () => {
  f = await repoFixture();
});
afterEach(() => {
  f.cleanup();
});

const intent = (tool: string): SideEffectIntent => ({
  tool,
  args: { remote: 'origin' },
  jti: `jti-${tool}`,
  queuedAt: '2026-01-01T00:00:00.000Z',
});

describe('副作用队列', () => {
  test('事务进行中一条都不执行', async () => {
    const ran: string[] = [];
    const tx = await beginTransaction({
      id: 't1',
      repo: f.repo,
      tmpRoot: f.tmpRoot,
      trace: f.trace,
      runIntent: async (i) => void ran.push(i.tool),
    });
    tx.queueIntent(intent('git.push'));
    tx.queueIntent(intent('slack.notify'));
    expect(ran).toEqual([]);
    await tx.rollback('done');
  });

  test('commit 后按入队顺序执行', async () => {
    const ran: string[] = [];
    const tx = await beginTransaction({
      id: 't1',
      repo: f.repo,
      tmpRoot: f.tmpRoot,
      trace: f.trace,
      runIntent: async (i) => void ran.push(i.tool),
    });
    writeFileSync(join(tx.root, 'value.txt'), '2\n');
    tx.queueIntent(intent('a'));
    tx.queueIntent(intent('b'));
    tx.queueIntent(intent('c'));

    const result = await tx.commit();
    expect(result.ok).toBe(true);
    expect(ran).toEqual(['a', 'b', 'c']);
    expect(result.ok && result.value.intents.map((r) => r.status)).toEqual(['ok', 'ok', 'ok']);
  });

  test('执行发生在 merge 之后（handler 里看得到已合并的主分支）', async () => {
    let headWhenRan = '';
    const tx = await beginTransaction({
      id: 't1',
      repo: f.repo,
      tmpRoot: f.tmpRoot,
      trace: f.trace,
      runIntent: async () => {
        headWhenRan = await f.git('log', '--oneline', '-1');
      },
    });
    writeFileSync(join(tx.root, 'value.txt'), '2\n');
    tx.queueIntent(intent('git.push'));
    await tx.commit();
    expect(headWhenRan).toContain('merge task t1');
  });

  test('某条失败不阻断后续，逐条上报，整体仍算 commit 成功', async () => {
    const ran: string[] = [];
    const tx = await beginTransaction({
      id: 't1',
      repo: f.repo,
      tmpRoot: f.tmpRoot,
      trace: f.trace,
      runIntent: async (i) => {
        ran.push(i.tool);
        if (i.tool === 'b') throw new Error('远端拒绝了推送');
      },
    });
    writeFileSync(join(tx.root, 'value.txt'), '2\n');
    for (const tool of ['a', 'b', 'c']) tx.queueIntent(intent(tool));

    const result = await tx.commit();
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(ran).toEqual(['a', 'b', 'c']);
    expect(result.value.intents.map((r) => r.status)).toEqual(['ok', 'error', 'ok']);
    expect(result.value.intents[1]?.detail).toContain('远端拒绝了推送');
  });

  test('失败的那条落 error trace，成功的落 ok trace', async () => {
    const tx = await beginTransaction({
      id: 't1',
      repo: f.repo,
      tmpRoot: f.tmpRoot,
      trace: f.trace,
      runIntent: async (i) => {
        if (i.tool === 'b') throw new Error('boom');
      },
    });
    writeFileSync(join(tx.root, 'value.txt'), '2\n');
    for (const tool of ['a', 'b']) tx.queueIntent(intent(tool));
    await tx.commit();

    const errors = f.trace.filter((e) => e.event === 'error');
    expect(errors.map((e) => [e.tool, e.jti, e.reason])).toEqual([['b', 'jti-b', 'INTENT_FAILED']]);
    expect(f.trace.filter((e) => e.event === 'ok').map((e) => e.tool)).toEqual(['a']);
  });

  test('Phase 1 简化：副作用失败不回滚已 merge 的文件变更', async () => {
    const tx = await beginTransaction({
      id: 't1',
      repo: f.repo,
      tmpRoot: f.tmpRoot,
      trace: f.trace,
      runIntent: async () => {
        throw new Error('boom');
      },
    });
    writeFileSync(join(tx.root, 'value.txt'), '2\n');
    tx.queueIntent(intent('git.push'));
    await tx.commit();
    expect(await f.git('show', 'HEAD:value.txt')).toBe('2');
  });

  test('verifier 拦下时一条副作用都不执行', async () => {
    const ran: string[] = [];
    const tx = await beginTransaction({
      id: 't1',
      repo: f.repo,
      tmpRoot: f.tmpRoot,
      trace: f.trace,
      verifiers: [expectValue('999')],
      runIntent: async (i) => void ran.push(i.tool),
    });
    writeFileSync(join(tx.root, 'value.txt'), '2\n');
    tx.queueIntent(intent('git.push'));

    expect((await tx.commit()).ok).toBe(false);
    expect(ran).toEqual([]);
  });

  test('rollback 直接丢弃队列', async () => {
    const ran: string[] = [];
    const tx = await beginTransaction({
      id: 't1',
      repo: f.repo,
      tmpRoot: f.tmpRoot,
      trace: f.trace,
      runIntent: async (i) => void ran.push(i.tool),
    });
    tx.queueIntent(intent('git.push'));
    await tx.rollback('放弃');
    expect(ran).toEqual([]);
  });

  test('没注入 runIntent 时逐条报错，而不是假装执行过', async () => {
    const tx = await beginTransaction({
      id: 't1',
      repo: f.repo,
      tmpRoot: f.tmpRoot,
      trace: f.trace,
    });
    writeFileSync(join(tx.root, 'value.txt'), '2\n');
    tx.queueIntent(intent('git.push'));

    const result = await tx.commit();
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.intents[0]).toMatchObject({ status: 'error' });
    expect(f.trace.find((e) => e.event === 'error')?.reason).toBe('NO_RUNNER');
  });

  test('CommitReport 里带回原样的 intent，便于人工补偿', async () => {
    const tx = await beginTransaction({
      id: 't1',
      repo: f.repo,
      tmpRoot: f.tmpRoot,
      trace: f.trace,
      runIntent: async () => {
        throw new Error('boom');
      },
    });
    writeFileSync(join(tx.root, 'value.txt'), '2\n');
    const queued = intent('git.push');
    tx.queueIntent(queued);
    const result = await tx.commit();
    expect(result.ok && result.value.intents[0]?.intent).toEqual(queued);
  });
});
