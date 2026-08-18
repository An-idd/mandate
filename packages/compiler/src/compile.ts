import { posix } from 'node:path';

import type { Caveat } from '@mandate/core';

import type { Policy } from './policy.js';

/** SPEC §2.4 的内建元工具。contextText 里唯一允许出现的非 policy 工具名。 */
export const META_TOOL = 'mandate.request_exception';

const DEFAULT_DENY_HINT = `没有此权限。如确有必要，调用 ${META_TOOL} 申请豁免。`;

export interface Grant {
  tool: string;
  caveats: Caveat[];
  ttlMs: number;
  readOnly: boolean;
}

export interface Denial {
  tool: string;
  hint: string;
}

export interface VerifierSpec {
  name: string;
  cmd: string[];
  timeoutMs: number;
}

export interface CompileOutput {
  grants: Grant[];
  denied: Denial[];
  contextText: string;
  verifiers: VerifierSpec[];
}

const PLACEHOLDER = /\{[a-z_]+\}/i;

/**
 * policy → {凭证参数, 可读约束文本} 双编译。
 * 参数非法直接抛错（policy 已过 schema，剩下的都是编排错误，见 ADR-0003 第 3 条）。
 */
export function compile(policy: Policy, ctx: { workspace: string }): CompileOutput {
  if (!posix.isAbsolute(ctx.workspace)) {
    throw new TypeError(`compile: workspace 必须是绝对路径，收到 "${ctx.workspace}"`);
  }
  const workspace = posix.normalize(ctx.workspace).replace(/\/+$/, '') || '/';

  const grants: Grant[] = [];
  const denied: Denial[] = [];

  for (const tool of policy.tools) {
    if (!tool.granted) {
      denied.push({ tool: tool.name, hint: tool.hint ?? DEFAULT_DENY_HINT });
      continue;
    }
    grants.push({
      tool: tool.name,
      caveats: tool.caveats.map((c) => resolve(c, tool.name, workspace)),
      ttlMs: policy.ttl_ms,
      readOnly: tool.read_only,
    });
  }

  return {
    grants,
    denied,
    contextText: renderContext(policy.task_class, policy.ttl_ms, grants, denied),
    verifiers: policy.verifiers.map((v) => ({ ...v, cmd: [...v.cmd] })),
  };
}

/** 只在 path_prefix 里替换 {workspace}：往正则/参数值里插路径会引入转义歧义 */
function resolve(caveat: Caveat, tool: string, workspace: string): Caveat {
  const resolved: Caveat =
    caveat.kind === 'path_prefix'
      ? {
          kind: 'path_prefix',
          value: posix.normalize(caveat.value.replaceAll('{workspace}', workspace)),
        }
      : caveat;

  for (const value of Object.values(resolved)) {
    if (typeof value === 'string' && PLACEHOLDER.test(value)) {
      throw new TypeError(
        `compile: 工具 "${tool}" 的 ${resolved.kind} caveat 残留未解析的占位符: ${value}`,
      );
    }
  }
  return resolved;
}

function formatTtl(ms: number): string {
  if (ms % 3_600_000 === 0) return `${ms / 3_600_000} 小时`;
  if (ms % 60_000 === 0) return `${ms / 60_000} 分钟`;
  return `${Math.round(ms / 1000)} 秒`;
}

function describe(caveat: Caveat): string {
  switch (caveat.kind) {
    case 'path_prefix':
      return `路径必须在 ${caveat.value} 之内`;
    case 'max_calls':
      return `最多调用 ${caveat.value} 次`;
    case 'expires_at':
      return `${caveat.value} 之后失效`;
    case 'single_use':
      return '只能使用一次';
    case 'arg_equals':
      return `参数 ${caveat.key} 必须等于 ${caveat.value}`;
    case 'arg_matches':
      return `参数 ${caveat.key} 必须匹配正则 ${caveat.pattern}`;
  }
}

/**
 * 唯一事实来源：这里只读 grants/denied，不存在任何手写的平行文案。
 * 新增一个 caveat kind 而不更新 describe()，TypeScript 会在此处报穷尽性错误。
 */
function renderContext(
  taskClass: string,
  ttlMs: number,
  grants: Grant[],
  denied: Denial[],
): string {
  const lines = [
    `# 本次任务的权限说明（task_class: ${taskClass}）`,
    '',
    `所有凭证在 ${formatTtl(ttlMs)}后失效。`,
    '',
    '## 你可以使用的工具',
    '',
  ];

  if (grants.length === 0) {
    lines.push('（无）本次任务没有被授予任何工具。');
  } else {
    for (const grant of grants) {
      const limits = grant.caveats.map(describe);
      if (grant.readOnly) limits.push('只读，不得写入');
      lines.push(`- ${grant.tool}：${limits.length === 0 ? '无额外限制' : limits.join('；')}。`);
    }
  }

  if (denied.length > 0) {
    lines.push('', '## 你没有的权限', '');
    for (const denial of denied) {
      lines.push(`- ${denial.tool}：${denial.hint}`);
    }
  }

  lines.push(
    '',
    `如需临时豁免，调用 ${META_TOOL}，并自带最小化 scope（工具名、caveats、ttlMs）。`,
    '',
    '被拒绝的调用不消耗配额，但会被记录。',
  );

  return lines.join('\n');
}
