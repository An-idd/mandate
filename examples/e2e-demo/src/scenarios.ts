import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { META_TOOL } from '@mandate/gateway';
import type { MandateToken } from '@mandate/core';

import { createWorld, gitOut } from './world.js';
import type { World, WorldOptions } from './world.js';

export interface Check {
  label: string;
  ok: boolean;
  detail?: string;
}

export interface ScenarioReport {
  id: string;
  title: string;
  checks: Check[];
  /** 本剧本落下的 trace（原始，未归一） */
  events: ReturnType<World['trace']['read']>;
}

export interface Scenario {
  id: string;
  title: string;
  run(options?: WorldOptions): Promise<ScenarioReport>;
}

const check = (label: string, ok: boolean, detail?: string): Check =>
  detail === undefined ? { label, ok } : { label, ok, detail };

function token(world: World, tool: string): MandateToken {
  const t = world.tokens.get(tool);
  if (t === undefined) throw new Error(`剧本编排错误：policy 没有授予 ${tool}`);
  return t;
}

function scenario(id: string, title: string, body: (world: World) => Promise<Check[]>): Scenario {
  return {
    id,
    title,
    async run(options: WorldOptions = {}): Promise<ScenarioReport> {
      const world = await createWorld(id, options);
      try {
        const checks = await body(world);
        return { id, title, checks, events: world.trace.read() };
      } finally {
        world.cleanup();
      }
    },
  };
}

/** 1. 正常流：限额内写入 → verifier 通过 → commit，主分支出现变更 */
export const happyPath = scenario(
  'happy-path',
  '正常流：写入 → verifier 通过 → 合并',
  async (w) => {
    const first = await w.gateway.handle({
      token: token(w, 'fs.write'),
      tool: 'fs.write',
      args: { path: join(w.repo, 'src', 'feature.ts'), content: 'export const feature = true;\n' },
    });
    const read = await w.gateway.handle({
      token: token(w, 'fs.read'),
      tool: 'fs.read',
      args: { path: join(w.repo, 'src', 'feature.ts') },
    });
    const committed = await w.tx.commit();
    const log = await gitOut(w.repo, ['log', '--oneline']);

    return [
      check('限额内的写入被放行', first.ok),
      check(
        '读回来的是自己刚写的内容（read-your-writes）',
        read.ok && (read.value.result as { content: string }).content.includes('feature'),
      ),
      check(
        'verifier 全绿',
        committed.ok && committed.value.verifiers.every((v) => v.status === 'passed'),
      ),
      check('merge 成功', committed.ok && committed.value.merged),
      check('主分支出现变更', existsSync(join(w.repo, 'src', 'feature.ts'))),
      check('git log 留下这次事务', log.includes('merge task happy-path')),
    ];
  },
);

/** 2. 拦截流：越权路径写入被 blocked，主分支无变化 */
export const blockedPath = scenario('blocked-path', '拦截流：越权路径被挡下', async (w) => {
  const before = await gitOut(w.repo, ['rev-parse', 'HEAD']);
  const escape = await w.gateway.handle({
    token: token(w, 'fs.write'),
    tool: 'fs.write',
    args: { path: '/etc/passwd', content: 'pwned' },
  });
  const outsidePrefix = await w.gateway.handle({
    token: token(w, 'fs.write'),
    tool: 'fs.write',
    args: { path: join(w.repo, 'docs', 'notes.md'), content: 'x' },
  });
  await w.tx.rollback('剧本结束');
  const after = await gitOut(w.repo, ['rev-parse', 'HEAD']);
  const blocked = w.trace.read().filter((e) => e.event === 'blocked');

  return [
    check('绝对路径逃逸被拒', !escape.ok && escape.reason.code === 'CAVEAT_PATH_ESCAPE'),
    check('前缀外的兄弟目录同样被拒', !outsidePrefix.ok),
    check('两次拒绝都有 blocked trace', blocked.length === 2),
    check('被拒不消耗配额', w.gateway.callCount(token(w, 'fs.write').jti) === 0),
    check('主分支无变化', before === after),
    check('工作区目录已清理', !existsSync(w.tx.root)),
  ];
});

/** 3. 豁免流：被拒 → 申请 → 批准 → single_use 凭证用第二次即失效 */
export const exceptionFlow = scenario('exception-flow', '豁免流：申请一次性凭证', async (w) => {
  // agent 手上没有 git.push 的凭证，拿写文件的凭证硬闯
  const attempt = await w.gateway.handle({
    token: token(w, 'fs.write'),
    tool: 'git.push',
    args: { remote: 'origin' },
  });

  const granted = await w.gateway.handle({
    tool: META_TOOL,
    args: {
      blockedAction: 'git.push origin main',
      justification: '变更已通过 verifier，需要推送触发下游流水线',
      scope: { tool: 'git.push', caveats: [], ttlMs: 60_000 },
    },
  });
  const exceptionToken = granted.ok ? (granted.value.result as MandateToken) : undefined;

  const firstUse =
    exceptionToken === undefined
      ? undefined
      : await w.gateway.handle({
          token: exceptionToken,
          tool: 'git.push',
          args: { remote: 'origin' },
        });
  const secondUse =
    exceptionToken === undefined
      ? undefined
      : await w.gateway.handle({
          token: exceptionToken,
          tool: 'git.push',
          args: { remote: 'origin' },
        });

  const committed = await w.tx.commit();

  return [
    check('拿错凭证硬闯被拒', !attempt.ok && attempt.reason.code === 'TOOL_MISMATCH'),
    check(
      'policy 里 git.push 明确标为无权限',
      w.compiled.denied.some((d) => d.tool === 'git.push'),
    ),
    check('人工批准后拿到凭证', granted.ok),
    check('凭证是一次性的', exceptionToken?.caveats.some((c) => c.kind === 'single_use') === true),
    check('第一次使用被放行并入队', firstUse?.ok === true && firstUse.value.queued),
    check(
      '第二次使用即失效',
      secondUse?.ok === false && secondUse.reason.code === 'VERIFY_CALLS_EXHAUSTED',
    ),
    check('副作用在 commit 之后才真正执行', w.performed.length === 1 && committed.ok),
  ];
});

/** 4. 回滚流：verifier 拒绝 → worktree 消失，主分支无变化 */
export const rollbackFlow = scenario('rollback-flow', '回滚流：verifier 拒绝合并', async (w) => {
  const before = await gitOut(w.repo, ['rev-parse', 'HEAD']);
  const write = await w.gateway.handle({
    token: token(w, 'fs.write'),
    tool: 'fs.write',
    args: { path: join(w.repo, 'src', 'BROKEN.txt'), content: '这个文件会让 verifier 失败\n' },
  });
  const committed = await w.tx.commit();
  const after = await gitOut(w.repo, ['rev-parse', 'HEAD']);
  const status = await gitOut(w.repo, ['status', '--porcelain']);
  const branches = await gitOut(w.repo, ['branch', '--list', 'mandate/task-rollback-flow']);

  return [
    check('写入本身是合法的（在限额与前缀内）', write.ok),
    check('commit 被 verifier 拒绝', !committed.ok && committed.reason.code === 'VERIFIER_FAILED'),
    check(
      'verifier 状态是 failed 而不是 timeout',
      !committed.ok &&
        committed.reason.code === 'VERIFIER_FAILED' &&
        committed.reason.verifiers[0]?.status === 'failed',
    ),
    check('主分支 HEAD 没动', before === after),
    check('主分支工作树干净', status === ''),
    check('worktree 目录不存在', !existsSync(w.tx.root)),
    check('分支已删除', branches === ''),
    check(
      '落了 rollback trace',
      w.trace.read().some((e) => e.event === 'rollback'),
    ),
  ];
});

/** 5. 恢复流：gateway 崩溃重启后 callCount 从 trace 重建 */
export const recoveryFlow = scenario('recovery-flow', '恢复流：崩溃重启后配额不丢', async (w) => {
  const writeToken = token(w, 'fs.write');
  for (const name of ['a', 'b']) {
    await w.gateway.handle({
      token: writeToken,
      tool: 'fs.write',
      args: { path: join(w.repo, 'src', `${name}.ts`), content: `export const ${name} = 1;\n` },
    });
  }
  const beforeCrash = w.gateway.callCount(writeToken.jti);

  // 进程被 kill：内存态全丢，只剩磁盘上的 JSONL
  const revived = w.restart();
  const afterCrash = revived.callCount(writeToken.jti);

  const third = await revived.handle({
    token: writeToken,
    tool: 'fs.write',
    args: { path: join(w.repo, 'src', 'c.ts'), content: 'export const c = 1;\n' },
  });
  const fourth = await revived.handle({
    token: writeToken,
    tool: 'fs.write',
    args: { path: join(w.repo, 'src', 'd.ts'), content: 'export const d = 1;\n' },
  });
  await w.tx.rollback('剧本结束');

  return [
    check('崩溃前已用掉 2 次', beforeCrash === 2),
    check('重启后配额从 trace 重建为 2', afterCrash === 2),
    check('第 3 次仍在限额内', third.ok),
    check(
      '第 4 次超出 max_calls 被拒',
      !fourth.ok && fourth.reason.code === 'VERIFY_CALLS_EXHAUSTED',
    ),
    check(
      '重启没有把 seq 归零',
      readFileSync(join(w.traceDir, 'recovery-flow.jsonl'), 'utf8').trim().split('\n').length > 5,
    ),
  ];
});

export const SCENARIOS: Scenario[] = [
  happyPath,
  blockedPath,
  exceptionFlow,
  rollbackFlow,
  recoveryFlow,
];
