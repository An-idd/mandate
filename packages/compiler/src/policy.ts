import { parseCaveat } from '@mandate/core';
import type { Caveat, Result } from '@mandate/core';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';

/**
 * caveat 不另写一份 schema：直接调 core 的 parseCaveat，
 * policy 与运行时对"什么是合法 caveat"只有一个事实来源。
 */
const caveatSchema = z.unknown().transform((raw, ctx): Caveat => {
  const parsed = parseCaveat(raw);
  if (!parsed.ok) {
    ctx.addIssue({
      code: 'custom',
      message:
        parsed.reason.code === 'UNKNOWN_CAVEAT'
          ? `未知的 caveat kind: "${parsed.reason.kind}"`
          : `caveat 非法: ${parsed.reason.detail}`,
    });
    return z.NEVER;
  }
  return parsed.value;
});

const toolSchema = z
  .strictObject({
    name: z.string().min(1),
    caveats: z.array(caveatSchema).default([]),
    granted: z.boolean().default(true),
    hint: z.string().min(1).optional(),
    read_only: z.boolean().default(false),
  })
  .check((c) => {
    if (c.value.granted && c.value.hint !== undefined) {
      c.issues.push({
        code: 'custom',
        input: c.value,
        path: ['hint'],
        message: 'hint 只用于 granted: false 的工具',
      });
    }
    if (!c.value.granted && c.value.caveats.length > 0) {
      c.issues.push({
        code: 'custom',
        input: c.value,
        path: ['caveats'],
        message: 'granted: false 的工具不该带 caveats',
      });
    }
  });

const verifierSchema = z.strictObject({
  name: z.string().min(1),
  cmd: z.array(z.string().min(1)).min(1),
  timeoutMs: z.number().int().positive(),
});

export const policySchema = z
  .strictObject({
    task_class: z.string().min(1),
    tools: z.array(toolSchema).min(1),
    verifiers: z.array(verifierSchema).default([]),
    ttl_ms: z.number().int().positive(),
  })
  .check((c) => {
    const seen = new Set<string>();
    for (const [i, tool] of c.value.tools.entries()) {
      if (seen.has(tool.name)) {
        c.issues.push({
          code: 'custom',
          input: c.value,
          path: ['tools', i, 'name'],
          message: `工具 "${tool.name}" 重复声明，授权范围会有歧义`,
        });
      }
      seen.add(tool.name);
    }
  });

export type Policy = z.infer<typeof policySchema>;

export function parsePolicy(source: string): Result<Policy, { detail: string }> {
  let raw: unknown;
  try {
    raw = parseYaml(source);
  } catch (e) {
    return { ok: false, reason: { detail: `YAML 解析失败: ${String(e)}` } };
  }
  const parsed = policySchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, reason: { detail: z.prettifyError(parsed.error) } };
  }
  return { ok: true, value: parsed.data };
}
