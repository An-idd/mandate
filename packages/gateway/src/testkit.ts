import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';

import { createGateway } from './gateway.js';
import { jsonlRevocationStore } from './revocations.js';
import { jsonlTraceSink } from './trace-sink.js';
import type { Gateway } from './gateway.js';
import type {
  RevocationStore,
  SideEffectIntent,
  ToolSpec,
  TraceSink,
  WorkspaceBinding,
} from './types.js';

/** Hard rule #1：测试里只用 TEST_ 前缀假密钥 */
export const SECRET = Buffer.from('TEST_gateway_secret');
export const OTHER_SECRET = Buffer.from('TEST_other_secret');

export const NOW = new Date('2026-01-01T00:00:00.000Z');
export const TASK_ID = 'task-1';
export const TASK_CLASS = 'refactor';

export interface Harness {
  /** 逻辑仓库根，agent 眼里的路径都在这下面 */
  repo: string;
  /** 事务工作区，写操作重写后的落点 */
  worktree: string;
  traceDir: string;
  stateDir: string;
  revocations: RevocationStore;
  gateway: Gateway;
  trace: TraceSink;
  intents: SideEffectIntent[];
  handled: Array<{ tool: string; args: Record<string, unknown> }>;
  clock: { now: Date };
  cleanup(): void;
  /** 用同一个 trace 目录重开一个 gateway，模拟崩溃重启 */
  restart(): Gateway;
}

export interface HarnessOptions {
  /** 覆写工作区绑定，用于构造"重写函数本身不可信"的剧本 */
  binding?: (base: WorkspaceBinding) => WorkspaceBinding;
  tools?: (base: ToolSpec[]) => ToolSpec[];
  approver?: Parameters<typeof createGateway>[0]['approver'];
}

export function harness(options: HarnessOptions = {}): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'mandate-gw-'));
  const repo = join(dir, 'repo');
  const worktree = join(dir, 'worktree');
  const traceDir = join(dir, 'traces');
  const stateDir = join(dir, 'state');
  for (const d of [repo, worktree, traceDir, stateDir, join(repo, 'src'), join(worktree, 'src')]) {
    mkdirSync(d, { recursive: true });
  }
  writeFileSync(join(repo, 'src', 'a.ts'), 'export const a = 1;\n');
  writeFileSync(join(worktree, 'src', 'a.ts'), 'export const a = 1;\n');

  // 两个逃逸诱饵：目录 symlink 与文件 symlink，都指向工作区之外
  symlinkSync('/etc', join(worktree, 'link-dir'));
  symlinkSync('/etc/hosts', join(worktree, 'link-file'));
  mkdirSync(join(dir, 'worktree-evil'), { recursive: true });

  const intents: SideEffectIntent[] = [];
  const handled: Array<{ tool: string; args: Record<string, unknown> }> = [];
  const clock = { now: NOW };

  const base: WorkspaceBinding = {
    root: worktree,
    rewrite(logicalPath) {
      const rel = relative(repo, resolve(repo, logicalPath));
      return rel.startsWith('..') ? logicalPath : join(worktree, rel);
    },
    queueIntent(intent) {
      intents.push(intent);
    },
  };
  const binding = options.binding ? options.binding(base) : base;

  const record =
    (name: string) =>
    async (args: Record<string, unknown>): Promise<unknown> => {
      handled.push({ tool: name, args });
      if (name === 'fs.write') {
        const path = String(args['path']);
        mkdirSync(path.slice(0, path.lastIndexOf(sep)) || sep, { recursive: true });
        writeFileSync(path, String(args['content'] ?? ''));
        return { written: path };
      }
      return { tool: name };
    };

  const baseTools: ToolSpec[] = [
    { name: 'fs.write', handler: record('fs.write'), pathArgs: ['path'] },
    { name: 'fs.read', handler: record('fs.read'), pathArgs: ['path'], readOnly: true },
    { name: 'fs.copy', handler: record('fs.copy'), pathArgs: ['src', 'dst'] },
    { name: 'shell.exec', handler: record('shell.exec') },
    { name: 'git.push', handler: record('git.push'), sideEffect: true },
    {
      name: 'boom',
      handler: async () => {
        throw new Error('handler exploded');
      },
    },
  ];
  const tools = options.tools ? options.tools(baseTools) : baseTools;

  const now = (): Date => clock.now;
  const trace = jsonlTraceSink({ dir: traceDir, taskId: TASK_ID, taskClass: TASK_CLASS, now });
  const revocations = jsonlRevocationStore({ dir: stateDir, now });
  const gatewayOptions = {
    secret: SECRET,
    tools,
    workspace: binding,
    trace,
    revocations,
    now,
    ...(options.approver ? { approver: options.approver } : {}),
  };

  return {
    repo,
    worktree,
    traceDir,
    stateDir,
    revocations,
    gateway: createGateway(gatewayOptions),
    trace,
    intents,
    handled,
    clock,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
    // 模拟 kill：内存态全丢，只剩磁盘上的 JSONL 与控制面 sidecar
    restart: () =>
      createGateway({
        ...gatewayOptions,
        trace: jsonlTraceSink({ dir: traceDir, taskId: TASK_ID, taskClass: TASK_CLASS, now }),
        revocations: jsonlRevocationStore({ dir: stateDir, now }),
      }),
  };
}
