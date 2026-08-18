#!/usr/bin/env node
// 变异测试抽查：逐一注释掉 core.verify 里的关键检查，确认每次都有测试变红。
// 绿的变异 = 一个没人守着的安全检查。用法：node scripts/mutation-check.mjs
import { execFile } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const TOKEN_TS = fileURLToPath(new URL('../packages/core/src/token.ts', import.meta.url));
const ROOT = fileURLToPath(new URL('..', import.meta.url));

/** 每条变异把一个检查改成永远不触发，其余逻辑原样保留 */
const MUTATIONS = [
  {
    id: 'M1a',
    check: '结构校验：删掉这一步',
    find: '    if (!parsed.ok) return parsed;',
    replace: '    if (false && !parsed.ok) return parsed;',
    // 预期存活：删掉之后 token 变 undefined，signatureMatches 解构即抛，
    // 被 fail-closed 的 catch 兜成 MALFORMED —— 语义等价变异，见 MUTATION-REPORT.md
    expectSurvival: true,
  },
  {
    id: 'M1b',
    check: '结构校验：改成放行（真正的 fail-open）',
    find: '    if (!parsed.ok) return parsed;',
    replace: '    if (!parsed.ok) return ok(undefined);',
  },
  {
    id: 'M2',
    check: '签名校验（BAD_SIG）',
    find: "    if (!signatureMatches(token, ctx.secret)) return err({ code: 'BAD_SIG' });",
    replace:
      "    if (false && !signatureMatches(token, ctx.secret)) return err({ code: 'BAD_SIG' });",
  },
  {
    id: 'M3',
    check: 'caveat 合法性 / 未知 kind（UNKNOWN_CAVEAT）',
    find: '      if (!c.ok) return err(c.reason);',
    replace: '      if (!c.ok) continue;',
  },
  {
    id: 'M4',
    check: '吊销（REVOKED）',
    find: "    if (ctx.revoked(token.jti)) return err({ code: 'REVOKED' });",
    replace: "    if (false && ctx.revoked(token.jti)) return err({ code: 'REVOKED' });",
  },
  {
    id: 'M5',
    check: '过期（EXPIRED）',
    find: "    if (now >= Date.parse(token.exp)) return err({ code: 'EXPIRED' });",
    replace: "    if (false && now >= Date.parse(token.exp)) return err({ code: 'EXPIRED' });",
  },
  {
    id: 'M6',
    check: '调用次数（CALLS_EXHAUSTED）',
    find:
      "      if (c.kind === 'max_calls' && count >= c.value) return err({ code: 'CALLS_EXHAUSTED' });\n" +
      "      if (c.kind === 'single_use' && count >= 1) return err({ code: 'CALLS_EXHAUSTED' });",
    replace:
      "      if (false && c.kind === 'max_calls' && count >= c.value) return err({ code: 'CALLS_EXHAUSTED' });\n" +
      "      if (false && c.kind === 'single_use' && count >= 1) return err({ code: 'CALLS_EXHAUSTED' });",
  },
];

async function build() {
  // gateway / e2e 通过 dist 引用 core，不重新构建的话变异根本传不过去
  await run('pnpm', ['exec', 'tsc', '-b'], { cwd: ROOT }).catch(() => undefined);
}

async function suite(filter) {
  try {
    const { stdout } = await run('pnpm', ['-F', filter, 'exec', 'vitest', 'run'], { cwd: ROOT });
    return { failed: 0, summary: summarize(stdout) };
  } catch (e) {
    const out = `${e.stdout ?? ''}${e.stderr ?? ''}`;
    return { failed: countFailed(out), summary: summarize(out) };
  }
}

const countFailed = (out) => Number(/Tests\s+(\d+) failed/.exec(out)?.[1] ?? 0);
const summarize = (out) => (/Tests\s+.*$/m.exec(out)?.[0] ?? '').trim();

const original = readFileSync(TOKEN_TS, 'utf8');
const rows = [];

try {
  for (const mutation of MUTATIONS) {
    if (!original.includes(mutation.find)) {
      throw new Error(`${mutation.id}: 找不到目标代码，token.ts 可能改过了，请更新本脚本`);
    }
    writeFileSync(TOKEN_TS, original.replace(mutation.find, mutation.replace));

    const core = await suite('@mandate/core');
    await build();
    const gateway = await suite('@mandate/gateway');
    rows.push({ ...mutation, core, gateway });

    const killed = core.failed + gateway.failed > 0;
    const expected = mutation.expectSurvival === true ? !killed : killed;
    console.log(
      `${killed ? '✓ 被杀死' : mutation.expectSurvival === true ? '= 等价变异' : '✗ 存活'}` +
        `  ${mutation.id} ${mutation.check} — core ${core.failed} 红 / gateway ${gateway.failed} 红` +
        `${expected ? '' : '  ← 与预期不符'}`,
    );
  }
} finally {
  writeFileSync(TOKEN_TS, original);
  await build();
  console.log('\ntoken.ts 已还原并重新构建。');
}

const survived = rows.filter(
  (r) => r.core.failed + r.gateway.failed === 0 && r.expectSurvival !== true,
);
console.log(
  survived.length === 0
    ? `\n${rows.length} 条变异全部被测试杀死。`
    : `\n有 ${survived.length} 条变异存活：${survived.map((r) => r.id).join(', ')}`,
);
process.exit(survived.length === 0 ? 0 : 1);
