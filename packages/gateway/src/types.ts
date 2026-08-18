import type { Caveat, TraceEvent } from '@mandate/core';

export interface ToolSpec {
  name: string;
  handler: (args: Record<string, unknown>) => Promise<unknown>;
  /** 哪些参数是文件路径（用于 path_prefix 校验与工作区重写） */
  pathArgs?: readonly string[];
  /** true → 事务内不执行，入 intent 队列 */
  sideEffect?: boolean;
  /**
   * 声明该工具不修改文件。**不影响路径重写**——所有路径参数一律重写到工作区，
   * 否则读会绕开自己刚写的内容（ADR-0005 第 3 款）。目前仅作声明用途。
   */
  readOnly?: boolean;
}

export interface SideEffectIntent {
  tool: string;
  args: Record<string, unknown>;
  jti: string;
  queuedAt: string;
}

/** M4 的 Transaction 会实现这个接口；gateway 只依赖这四样 */
export interface WorkspaceBinding {
  /** 事务工作区绝对路径，所有路径参数重写后都必须落在这里 */
  root: string;
  rewrite(logicalPath: string): string;
  queueIntent(intent: SideEffectIntent): void;
}

export interface ExceptionRequest {
  blockedAction: string;
  justification: string;
  scope: { tool: string; caveats: Caveat[]; ttlMs: number };
}

export interface HumanDecision {
  decision: 'approve' | 'deny';
  reason?: string;
}

export interface HumanApprover {
  decide(request: ExceptionRequest): Promise<HumanDecision>;
}

export type PipelineStep = 'parse' | 'verify' | 'match' | 'caveats' | 'rewrite' | 'execute';

/** 每一步的每种拒绝都有独立原因码，直接进 TraceEvent.reason */
export const DENY_REASONS = [
  'PARSE_MALFORMED',
  'VERIFY_BAD_SIG',
  'VERIFY_EXPIRED',
  'VERIFY_REVOKED',
  'VERIFY_CALLS_EXHAUSTED',
  'VERIFY_UNKNOWN_CAVEAT',
  'VERIFY_MALFORMED',
  'TOOL_UNKNOWN',
  'TOOL_MISMATCH',
  'CAVEAT_PATH_ESCAPE',
  'CAVEAT_ARG_MISMATCH',
  'CAVEAT_ARG_MISSING',
  'CAVEAT_BAD_PATTERN',
  'CAVEAT_ARG_TOO_LONG',
  'CAVEAT_UNKNOWN',
  'CAVEAT_MALFORMED',
  'REWRITE_ESCAPE',
  'REWRITE_FAILED',
  'HANDLER_ERROR',
  'EXCEPTION_DENIED',
  'EXCEPTION_QUOTA_EXHAUSTED',
] as const;

export type DenyReason = (typeof DENY_REASONS)[number];

export interface CallDenied {
  code: DenyReason;
  step: PipelineStep;
  detail?: string;
}

/** 元工具被批准时 result 是新铸的 single_use 凭证 */
export type CallOutcome =
  { ok: true; value: { result: unknown; queued: boolean } } | { ok: false; reason: CallDenied };

/** gateway 传给 sink 的事件体，ts/taskId/taskClass/seq 由 sink 补齐 */
export type TraceEventBody = Omit<TraceEvent, 'ts' | 'taskId' | 'taskClass' | 'seq'> &
  Pick<TraceEvent, 'event'>;

export interface TraceSink {
  append(body: TraceEventBody): void;
  read(): TraceEvent[];
}

/**
 * 吊销登记簿。与 trace（账本，记"发生过什么"）分开：
 * 这里记的是"此刻什么在生效"，两者生命周期不同（ADR-0005 第 1 款）。
 */
export interface RevocationEntry {
  jti: string;
  ts: string;
  reason: string;
  by: string;
}

export interface RevocationStore {
  revoke(jti: string, meta?: { reason?: string; by?: string }): void;
  isRevoked(jti: string): boolean;
  list(): RevocationEntry[];
}
