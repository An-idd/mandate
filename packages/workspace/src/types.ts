import type { Result, TraceEventBody } from '@mandate/core';

/** verifier 定义只从 policy 来，运行期不可改（Hard rule #4） */
export interface VerifierSpec {
  name: string;
  /** 在 worktree 根执行，退出码 0 为通过 */
  cmd: string[];
  timeoutMs: number;
}

export type VerifierStatus = 'passed' | 'failed' | 'timeout';

export interface VerifierResult {
  name: string;
  status: VerifierStatus;
  exitCode: number | null;
  durationMs: number;
}

export interface SideEffectIntent {
  tool: string;
  args: Record<string, unknown>;
  jti: string;
  queuedAt: string;
}

export interface IntentResult {
  intent: SideEffectIntent;
  status: 'ok' | 'error';
  detail?: string;
}

export interface CommitReport {
  /** merge commit 的 sha；工作区无变更时是原 HEAD */
  commit: string;
  merged: boolean;
  verifiers: VerifierResult[];
  intents: IntentResult[];
}

export type CommitFailure =
  | { code: 'VERIFIER_FAILED'; verifiers: VerifierResult[] }
  | { code: 'MERGE_FAILED'; detail: string }
  | { code: 'CLOSED'; detail: string };

/** gateway 的 WorkspaceBinding 由 Transaction 结构性满足 */
export interface Transaction {
  id: string;
  /** worktree 绝对路径。所有路径参数重写后都必须落在这里 */
  root: string;
  rewrite(logicalPath: string): string;
  queueIntent(intent: SideEffectIntent): void;
  commit(): Promise<Result<CommitReport, CommitFailure>>;
  rollback(reason: string): Promise<void>;
}

export interface TraceAppender {
  append(body: TraceEventBody): void;
}

/** 副作用的真实执行器由编排方注入——handler 住在 gateway 的工具注册表里 */
export type IntentRunner = (intent: SideEffectIntent) => Promise<unknown>;
