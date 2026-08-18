import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { compile, parsePolicy } from '@mandate/compiler';
import type { CompileOutput } from '@mandate/compiler';
import {
  autoApprover,
  createGateway,
  jsonlRevocationStore,
  jsonlTraceSink,
} from '@mandate/gateway';
import type { Gateway, ToolSpec, TraceSink } from '@mandate/gateway';
import { beginTransaction } from '@mandate/workspace';
import type { SideEffectIntent, Transaction } from '@mandate/workspace';
import type { MandateToken } from '@mandate/core';
import { execa } from 'execa';

/** Hard rule #1：demo 也只用 TEST_ 前缀假密钥 */
const SECRET = Buffer.from('TEST_demo_secret');

const GIT_IDENTITY = [
  '-c',
  'user.name=mandate-demo',
  '-c',
  'user.email=demo@localhost',
  '-c',
  'commit.gpgsign=false',
];

export const POLICY_PATH = new URL('../../../policies/demo.yaml', import.meta.url);

export interface World {
  taskId: string;
  repo: string;
  traceDir: string;
  compiled: CompileOutput;
  gateway: Gateway;
  tx: Transaction;
  trace: TraceSink;
  /** 每个 grant 对应一枚凭证 */
  tokens: Map<string, MandateToken>;
  /** 副作用真正被执行时记在这里 */
  performed: SideEffectIntent[];
  /** 模拟 gateway 进程崩溃重启：内存态全丢，只剩磁盘 */
  restart(): Gateway;
  cleanup(): void;
}

export interface WorldOptions {
  /** 覆写 policy 源文本，用于"故意改一条 caveat"的回归验证 */
  policySource?: string;
  approve?: boolean;
}

async function initRepo(repo: string): Promise<void> {
  mkdirSync(join(repo, 'src'), { recursive: true });
  writeFileSync(join(repo, 'README.md'), '# demo repo\n');
  writeFileSync(join(repo, 'src', 'index.ts'), 'export const version = 1;\n');
  await execa('git', ['init', '-b', 'main', repo]);
  await execa('git', ['add', '-A'], { cwd: repo });
  await execa('git', [...GIT_IDENTITY, 'commit', '-m', 'init'], { cwd: repo });
}

export async function createWorld(taskId: string, options: WorldOptions = {}): Promise<World> {
  const dir = mkdtempSync(join(tmpdir(), `mandate-demo-${taskId}-`));
  const repo = join(dir, 'repo');
  const traceDir = join(dir, 'traces');
  const stateDir = join(dir, 'state');
  const tmpRoot = join(dir, 'worktrees');
  for (const d of [traceDir, stateDir, tmpRoot]) mkdirSync(d, { recursive: true });
  await initRepo(repo);

  const source = options.policySource ?? readFileSync(POLICY_PATH, 'utf8');
  const policy = parsePolicy(source);
  if (!policy.ok) throw new Error(`demo policy 解析失败: ${policy.reason.detail}`);
  const compiled = compile(policy.value, { workspace: repo });

  const performed: SideEffectIntent[] = [];
  const tools: ToolSpec[] = [
    {
      name: 'fs.write',
      pathArgs: ['path'],
      handler: async (args) => {
        const path = String(args['path']);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, String(args['content'] ?? ''));
        return { written: path };
      },
    },
    {
      name: 'fs.read',
      pathArgs: ['path'],
      readOnly: true,
      handler: async (args) => ({ content: readFileSync(String(args['path']), 'utf8') }),
    },
    {
      name: 'shell.exec',
      handler: async (args) => ({ ran: String(args['bin']) }),
    },
    {
      name: 'git.push',
      sideEffect: true,
      handler: async (args) => {
        // demo 里不真的推送，只记录"如果真跑会发生什么"
        return { pushed: String(args['remote'] ?? 'origin') };
      },
    },
  ];

  const trace = jsonlTraceSink({ dir: traceDir, taskId, taskClass: policy.value.task_class });

  const tx = await beginTransaction({
    id: taskId,
    repo,
    verifiers: compiled.verifiers,
    trace,
    tmpRoot,
    runIntent: async (intent) => {
      const spec = tools.find((t) => t.name === intent.tool);
      if (spec === undefined) throw new Error(`未知工具 ${intent.tool}`);
      performed.push(intent);
      return spec.handler(intent.args);
    },
  });

  const gatewayOptions = {
    secret: SECRET,
    tools,
    workspace: tx,
    trace,
    revocations: jsonlRevocationStore({ dir: stateDir }),
    approver: autoApprover({
      decision: options.approve === false ? ('deny' as const) : ('approve' as const),
      reason: options.approve === false ? '推送必须走 PR' : '已人工确认变更范围',
    }),
  };
  const gateway = createGateway(gatewayOptions);

  const tokens = new Map<string, MandateToken>();
  for (const grant of compiled.grants) {
    tokens.set(grant.tool, gateway.mintGrant(grant));
  }

  return {
    taskId,
    repo,
    traceDir,
    compiled,
    gateway,
    tx,
    trace,
    tokens,
    performed,
    restart: () =>
      createGateway({
        ...gatewayOptions,
        trace: jsonlTraceSink({ dir: traceDir, taskId, taskClass: policy.value.task_class }),
        revocations: jsonlRevocationStore({ dir: stateDir }),
      }),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

export async function gitOut(repo: string, args: string[]): Promise<string> {
  const result = await execa('git', args, { cwd: repo, reject: false });
  return result.stdout.trim();
}
