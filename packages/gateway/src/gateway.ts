import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, sep } from 'node:path';

import {
  attenuate as attenuateToken,
  canonicalize,
  checkCaveats,
  mint,
  parseCaveat,
  verify,
} from '@mandate/core';
import type {
  AttenuateFailure,
  Caveat,
  CaveatViolation,
  MandateToken,
  Result,
} from '@mandate/core';
import { z } from 'zod';

import { replayCallCounts } from './trace-sink.js';
import type {
  CallDenied,
  CallOutcome,
  DenyReason,
  HumanApprover,
  PipelineStep,
  RevocationStore,
  ToolSpec,
  TraceSink,
  WorkspaceBinding,
} from './types.js';

export const META_TOOL = 'mandate.request_exception';

/** 每 task 的豁免申请上限（含被拒），防止 agent 用申请轰炸人工审批通道（ADR-0005 第 5 款） */
export const MAX_EXCEPTION_REQUESTS = 5;

export interface GatewayOptions {
  secret: Buffer;
  tools: readonly ToolSpec[];
  workspace: WorkspaceBinding;
  trace: TraceSink;
  revocations: RevocationStore;
  approver?: HumanApprover;
  now?: () => Date;
}

export interface Gateway {
  /** 七步管道的唯一入口。META_TOOL 走豁免申请分支 */
  handle(request: unknown): Promise<CallOutcome>;
  /** 按 compiler 的 grants 铸造凭证（密钥只在 gateway 侧） */
  mintGrant(grant: { tool: string; caveats: Caveat[]; ttlMs: number }): MandateToken;
  /** 衰减并登记谱系，供吊销级联使用 */
  attenuate(
    token: MandateToken,
    add: { caveats?: Caveat[]; ttlMs?: number },
  ): Result<MandateToken, AttenuateFailure>;
  /** 吊销 jti 及其全部已知后代（ADR-0005 第 1 款） */
  revoke(jti: string, meta?: { reason?: string; by?: string }): void;
  callCount(jti: string): number;
}

const requestSchema = z.object({
  token: z.looseObject({}).optional(),
  tool: z.string().min(1),
  args: z.record(z.string(), z.unknown()),
});

const caveatSchema = z.unknown().transform((raw, ctx): Caveat => {
  const parsed = parseCaveat(raw);
  if (!parsed.ok) {
    ctx.addIssue({
      code: 'custom',
      message: `scope 里的 caveat 非法: ${JSON.stringify(parsed.reason)}`,
    });
    return z.NEVER;
  }
  return parsed.value;
});

const exceptionSchema = z.object({
  blockedAction: z.string().min(1),
  justification: z.string().min(1),
  scope: z.object({
    tool: z.string().min(1),
    caveats: z.array(caveatSchema),
    ttlMs: z.number().int().positive(),
  }),
});

// 类型上穷尽：core 新增一种 violation 而这里没映射，编译期就报错
const CAVEAT_REASONS: Record<CaveatViolation['code'], DenyReason> = {
  PATH_ESCAPE: 'CAVEAT_PATH_ESCAPE',
  ARG_MISMATCH: 'CAVEAT_ARG_MISMATCH',
  ARG_MISSING: 'CAVEAT_ARG_MISSING',
  BAD_PATTERN: 'CAVEAT_BAD_PATTERN',
  ARG_TOO_LONG: 'CAVEAT_ARG_TOO_LONG',
  UNKNOWN_CAVEAT: 'CAVEAT_UNKNOWN',
  MALFORMED_CAVEAT: 'CAVEAT_MALFORMED',
};

function digest(value: unknown): string {
  try {
    return createHash('sha256').update(canonicalize(value)).digest('hex');
  } catch {
    return createHash('sha256').update(String(value)).digest('hex');
  }
}

/**
 * 重写结果的 realpath 前缀断言。不信任 workspace.rewrite 的返回值——
 * 逐级向上找到第一个真实存在的祖先做 realpath，再拼回缺失段，
 * 这样"尚不存在的目标文件"和"中途某段是 symlink"两种情况都能挡住。
 */
function insideRoot(target: string, root: string): boolean {
  try {
    // 必须是绝对路径：相对路径的含义取决于 handler 的 cwd，gateway 不猜
    if (!isAbsolute(target)) return false;

    // 关键：不做词法折叠。resolve() 会把 "link/../x" 折成 "x"，
    // 而内核先解 symlink 再解 ".."，两者结果不同——折叠会把逃逸藏起来。
    // 出现 ".." 或 "." 分段一律拒（ADR-0005 第 6 款）。
    const segments = target.split(sep).filter((seg) => seg !== '');
    if (segments.some((seg) => seg === '..' || seg === '.')) return false;

    const realRoot = realpathSync(root);
    let probe = target;
    const missing: string[] = [];
    for (;;) {
      let exists = true;
      try {
        lstatSync(probe);
      } catch {
        exists = false;
      }
      if (exists) {
        let real: string;
        try {
          real = realpathSync(probe);
        } catch {
          return false; // 悬空 symlink：写进去会落到链接指向的位置
        }
        const resolved = missing.length === 0 ? real : join(real, ...[...missing].reverse());
        return resolved === realRoot || resolved.startsWith(realRoot + sep);
      }
      const parent = dirname(probe);
      /* v8 ignore next -- 防御性：绝对路径向上一定走到 '/'，而 '/' 必然 lstat 得到 */
      if (parent === probe) return false;
      missing.push(basename(probe));
      probe = parent;
    }
  } catch {
    return false;
  }
}

export function createGateway(options: GatewayOptions): Gateway {
  const now = options.now ?? ((): Date => new Date());
  const registry = new Map(options.tools.map((spec) => [spec.name, spec]));
  const { trace, revocations, workspace, secret } = options;

  // 崩溃恢复：内存态从 trace 重放，吊销集从控制面 sidecar 加载（ADR-0005 第 1 款）
  const counts = replayCallCounts(trace.read());

  // 谱系：parent jti → 子 jti[]，用于吊销级联。从 trace 重放。
  // 约定（ADR-0005 第 1(b) 款）：attenuate 事件的 jti 记**子**，meta.parent 记**父**——
  // TraceEvent 只有一个 jti 字段，一条边需要两端，缺了这个约定级联就无从展开。
  const children = new Map<string, string[]>();
  const linkChild = (parent: string, child: string): void => {
    children.set(parent, [...(children.get(parent) ?? []), child]);
  };
  for (const event of trace.read()) {
    const parent = event.event === 'attenuate' ? event.meta?.['parent'] : undefined;
    if (typeof parent === 'string' && typeof event.jti === 'string') linkChild(parent, event.jti);
  }

  const callCount = (jti: string): number => counts.get(jti) ?? 0;

  function deny(
    code: DenyReason,
    step: PipelineStep,
    detail: string,
    context: { tool?: string; jti?: string } = {},
  ): CallOutcome {
    trace.append({
      event: 'blocked',
      reason: code,
      ...(context.tool === undefined ? {} : { tool: context.tool }),
      ...(context.jti === undefined ? {} : { jti: context.jti }),
    });
    const reason: CallDenied = { code, step, detail };
    return { ok: false, reason };
  }

  function mintGrant(grant: { tool: string; caveats: Caveat[]; ttlMs: number }): MandateToken {
    const token = mint(
      { tool: grant.tool, caveats: grant.caveats, ttlMs: grant.ttlMs },
      secret,
      now(),
    );
    trace.append({ event: 'mint', tool: token.tool, jti: token.jti });
    return token;
  }

  async function handleException(args: Record<string, unknown>): Promise<CallOutcome> {
    const parsed = exceptionSchema.safeParse(args);
    if (!parsed.success) {
      return deny('PARSE_MALFORMED', 'parse', z.prettifyError(parsed.error));
    }
    const request = parsed.data;

    const used = trace.read().filter((e) => e.event === 'exception_request').length;
    if (used >= MAX_EXCEPTION_REQUESTS) {
      return deny(
        'EXCEPTION_QUOTA_EXHAUSTED',
        'execute',
        `本任务的豁免申请已用满 ${MAX_EXCEPTION_REQUESTS} 次`,
        { tool: request.scope.tool },
      );
    }

    // 只记 scope，不记 justification —— 申请理由可能带敏感上下文
    trace.append({ event: 'exception_request', tool: request.scope.tool });

    let decision = { decision: 'deny', reason: '没有配置审批人' } as {
      decision: 'approve' | 'deny';
      reason?: string;
    };
    if (options.approver !== undefined) {
      try {
        decision = await options.approver.decide(request);
      } catch (e) {
        decision = { decision: 'deny', reason: `审批通道异常: ${String(e)}` };
      }
    }
    trace.append({ event: 'human_decision', tool: request.scope.tool, human: decision });

    if (decision.decision === 'deny') {
      return deny('EXCEPTION_DENIED', 'execute', decision.reason ?? '人工拒绝', {
        tool: request.scope.tool,
      });
    }

    const token = mintGrant({
      tool: request.scope.tool,
      caveats: [...request.scope.caveats, { kind: 'single_use', value: true }],
      ttlMs: request.scope.ttlMs,
    });
    return { ok: true, value: { result: token, queued: false } };
  }

  async function handle(request: unknown): Promise<CallOutcome> {
    // 1. parse
    const parsed = requestSchema.safeParse(request);
    if (!parsed.success) return deny('PARSE_MALFORMED', 'parse', z.prettifyError(parsed.error));
    const { token, tool, args } = parsed.data;

    if (tool === META_TOOL) {
      if (token !== undefined) {
        return deny('PARSE_MALFORMED', 'parse', '元工具不接受 token', { tool });
      }
      return handleException(args);
    }
    if (token === undefined) return deny('PARSE_MALFORMED', 'parse', '缺少 token', { tool });

    // 2. verify
    const verified = verify(token, {
      secret,
      now: now(),
      callCount,
      revoked: revocations.isRevoked,
    });
    if (!verified.ok) {
      const jti = typeof token['jti'] === 'string' ? token['jti'] : undefined;
      return deny(`VERIFY_${verified.reason.code}` as DenyReason, 'verify', verified.reason.code, {
        tool,
        ...(jti === undefined ? {} : { jti }),
      });
    }
    const mandate = token as unknown as MandateToken;
    const context = { tool, jti: mandate.jti };

    // 3. match
    if (mandate.tool !== tool) {
      return deny('TOOL_MISMATCH', 'match', `凭证签发给 ${mandate.tool}`, context);
    }
    const spec = registry.get(tool);
    if (spec === undefined) return deny('TOOL_UNKNOWN', 'match', '工具不在注册表里', context);

    // 4. caveats
    const pathArgs = spec.pathArgs ?? [];
    const caveats = checkCaveats(mandate.caveats, { tool, args, pathArgs });
    if (!caveats.ok) {
      const code = CAVEAT_REASONS[caveats.reason.code];
      return deny(code, 'caveats', JSON.stringify(caveats.reason), context);
    }

    // 5. rewrite —— readOnly 也走重写：worktree 是完整 checkout，
    //    读它天然等于"基线 + 自己刚写的修改"。跳过重写会打破 read-your-writes（ADR-0005 第 3 款）
    const root = workspace.root;
    const finalArgs: Record<string, unknown> = { ...args };
    for (const key of pathArgs) {
      if (!Object.prototype.hasOwnProperty.call(args, key)) continue;
      const logical = args[key];
      if (typeof logical !== 'string' || logical.length === 0 || logical.includes('\0')) {
        return deny('REWRITE_FAILED', 'rewrite', `路径参数 ${key} 不是可用字符串`, context);
      }
      let target: string;
      try {
        target = workspace.rewrite(logical);
      } catch (e) {
        return deny('REWRITE_FAILED', 'rewrite', `重写 ${key} 失败: ${String(e)}`, context);
      }
      if (!insideRoot(target, root)) {
        return deny('REWRITE_ESCAPE', 'rewrite', `${key} 解析后落在 ${root} 之外`, context);
      }
      finalArgs[key] = target;
    }

    // 6. execute —— call 先落盘再执行：崩溃时宁可多算一次（ADR-0005 第 2 款）
    trace.append({ event: 'call', tool, jti: mandate.jti, argsDigest: digest(args) });
    counts.set(mandate.jti, callCount(mandate.jti) + 1);

    if (spec.sideEffect === true) {
      workspace.queueIntent({
        tool,
        args: finalArgs,
        jti: mandate.jti,
        queuedAt: now().toISOString(),
      });
      trace.append({ event: 'ok', tool, jti: mandate.jti, meta: { queued: 'true' } });
      return { ok: true, value: { result: undefined, queued: true } };
    }

    try {
      const result = await spec.handler(finalArgs);
      trace.append({
        event: 'ok',
        tool,
        jti: mandate.jti,
        meta: { resultDigest: digest(result) },
      });
      return { ok: true, value: { result, queued: false } };
    } catch (e) {
      trace.append({ event: 'error', tool, jti: mandate.jti, reason: 'HANDLER_ERROR' });
      return { ok: false, reason: { code: 'HANDLER_ERROR', step: 'execute', detail: String(e) } };
    }
  }

  /**
   * 衰减服务入口。core 的 attenuate 是不碰登记簿的纯函数，
   * 所以"先跑完整 verify（含 revoked）"是服务层的义务——否则持有已吊销父凭证的一方
   * 可以靠"生孩子"造出不在登记簿里的新 jti，把吊销掉的权限复活（ADR-0005 第 1(b) 款）。
   */
  function attenuate(
    token: MandateToken,
    add: { caveats?: Caveat[]; ttlMs?: number },
  ): Result<MandateToken, AttenuateFailure> {
    const gate = verify(token, {
      secret,
      now: now(),
      callCount,
      revoked: revocations.isRevoked,
    });
    if (!gate.ok) {
      return { ok: false, reason: { code: 'SOURCE_INVALID', detail: gate.reason.code } };
    }
    const result = attenuateToken(token, add, secret, { now: now() });
    if (!result.ok) return result;
    linkChild(token.jti, result.value.jti);
    trace.append({
      event: 'attenuate',
      tool: result.value.tool,
      jti: result.value.jti,
      meta: { parent: token.jti },
    });
    return result;
  }

  /**
   * 级联吊销：衰减出去的子凭证是新 jti，只吊父的话权限并没有真正收回。
   * 展开写入登记簿而不是让 verify 追链——verify 保持 O(1) 查集合。
   */
  function revoke(jti: string, meta?: { reason?: string; by?: string }): void {
    const queue = [jti];
    const seen = new Set<string>();
    while (queue.length > 0) {
      const current = queue.shift() as string;
      if (seen.has(current)) continue;
      seen.add(current);
      if (!revocations.isRevoked(current)) revocations.revoke(current, meta);
      queue.push(...(children.get(current) ?? []));
    }
  }

  return { handle, mintGrant, attenuate, revoke, callCount };
}
