import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { compile, META_TOOL } from './compile.js';
import { parsePolicy } from './policy.js';
import type { Policy } from './policy.js';

const WS = '/ws';

function policyFile(name: string): Policy {
  const source = readFileSync(new URL(`../../../policies/${name}.yaml`, import.meta.url), 'utf8');
  const r = parsePolicy(source);
  if (!r.ok) throw new Error(r.reason.detail);
  return r.value;
}

function fromYaml(source: string): Policy {
  const r = parsePolicy(source);
  if (!r.ok) throw new Error(r.reason.detail);
  return r.value;
}

/**
 * 从文本里抠出"看起来像工具名"的点分标识符。
 * 唯一事实来源约束的执行手段：contextText 里不该出现任何 grants/denied 之外的工具名。
 */
function toolNamesIn(text: string): string[] {
  return [...text.matchAll(/[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+/gi)].map((m) => m[0]);
}

describe('compile — grants / denied / verifiers', () => {
  const out = compile(policyFile('refactor'), { workspace: WS });

  test('授权工具进 grants，附 policy 的 ttl', () => {
    expect(out.grants.map((g) => g.tool)).toEqual(['fs.read', 'fs.write', 'shell.exec']);
    expect(out.grants.every((g) => g.ttlMs === 3_600_000)).toBe(true);
  });

  test('granted: false 的工具进 denied，带上 policy 里的 hint', () => {
    expect(out.denied).toEqual([
      { tool: 'git.push', hint: '推送需人工批准，调用 mandate.request_exception 并说明理由' },
    ]);
  });

  test('read_only 透传给 gateway 的工具注册表', () => {
    expect(out.grants.find((g) => g.tool === 'fs.read')?.readOnly).toBe(true);
    expect(out.grants.find((g) => g.tool === 'fs.write')?.readOnly).toBe(false);
  });

  test('{workspace} 在 path_prefix 里被替换成真实路径', () => {
    expect(out.grants.find((g) => g.tool === 'fs.write')?.caveats).toEqual([
      { kind: 'path_prefix', value: '/ws' },
      { kind: 'max_calls', value: 50 },
    ]);
  });

  test('非 path_prefix 的 caveat 原样透传，不做占位符替换', () => {
    expect(out.grants.find((g) => g.tool === 'shell.exec')?.caveats).toEqual([
      { kind: 'arg_matches', key: 'bin', pattern: '^(pytest|ruff|git)$' },
      { kind: 'max_calls', value: 30 },
    ]);
  });

  test('verifiers 原样输出且是拷贝（不与 policy 共享数组）', () => {
    expect(out.verifiers).toEqual([{ name: 'tests', cmd: ['pnpm', 'test'], timeoutMs: 300_000 }]);
    const policy = policyFile('refactor');
    const compiled = compile(policy, { workspace: WS });
    compiled.verifiers[0]?.cmd.push('--bail');
    expect(policy.verifiers[0]?.cmd).toEqual(['pnpm', 'test']);
  });

  test('docs-only：路径被限死在 workspace 的 docs 子目录', () => {
    const docs = compile(policyFile('docs-only'), { workspace: WS });
    expect(docs.grants.map((g) => g.tool)).toEqual(['fs.read', 'fs.write']);
    for (const grant of docs.grants) {
      expect(grant.caveats).toContainEqual({ kind: 'path_prefix', value: '/ws/docs' });
    }
    expect(docs.denied.map((d) => d.tool)).toEqual(['shell.exec']);
  });

  test('denied 工具没写 hint 时给默认申请指引', () => {
    const out2 = compile(
      fromYaml('task_class: x\nttl_ms: 1000\ntools:\n  - name: git.push\n    granted: false'),
      { workspace: WS },
    );
    expect(out2.denied[0]?.hint).toContain(META_TOOL);
  });
});

describe('compile — 编排错误直接抛（不静默产出一份错凭证）', () => {
  test('workspace 不是绝对路径', () => {
    expect(() => compile(policyFile('refactor'), { workspace: 'ws' })).toThrow(/绝对路径/);
  });

  test('未解析的占位符（policy 写错字）', () => {
    const policy = fromYaml(`
task_class: x
ttl_ms: 1000
tools:
  - name: fs.write
    caveats: [{ kind: path_prefix, value: "{workspce}/src" }]
`);
    expect(() => compile(policy, { workspace: WS })).toThrow(/占位符/);
  });

  test('workspace 是根目录时不产出 //src', () => {
    const policy = fromYaml(`
task_class: x
ttl_ms: 1000
tools:
  - name: fs.write
    caveats: [{ kind: path_prefix, value: "{workspace}/src" }]
`);
    expect(compile(policy, { workspace: '/' }).grants[0]?.caveats).toEqual([
      { kind: 'path_prefix', value: '/src' },
    ]);
  });

  test('workspace 尾斜杠被归一，不产出 /ws//src', () => {
    const policy = fromYaml(`
task_class: x
ttl_ms: 1000
tools:
  - name: fs.write
    caveats: [{ kind: path_prefix, value: "{workspace}/src" }]
`);
    expect(compile(policy, { workspace: '/ws/' }).grants[0]?.caveats).toEqual([
      { kind: 'path_prefix', value: '/ws/src' },
    ]);
  });
});

describe('contextText — 唯一事实来源约束', () => {
  test('出现的每个工具名都来自 grants 或 denied（内建元工具除外）', () => {
    for (const name of ['refactor', 'docs-only']) {
      const out = compile(policyFile(name), { workspace: WS });
      const allowed = new Set([
        ...out.grants.map((g) => g.tool),
        ...out.denied.map((d) => d.tool),
        META_TOOL,
      ]);
      const found = toolNamesIn(out.contextText);
      expect(found.length).toBeGreaterThan(0);
      for (const tool of found) {
        expect(allowed).toContain(tool);
      }
    }
  });

  test('grants 与 denied 里的每个工具名都出现在文本里（不漏说）', () => {
    const out = compile(policyFile('refactor'), { workspace: WS });
    for (const tool of [...out.grants.map((g) => g.tool), ...out.denied.map((d) => d.tool)]) {
      expect(out.contextText).toContain(tool);
    }
  });

  test('改 grants 必致 contextText 变化——删一个工具', () => {
    const full = compile(policyFile('refactor'), { workspace: WS });
    const trimmed = compile(
      { ...policyFile('refactor'), tools: policyFile('refactor').tools.slice(1) },
      { workspace: WS },
    );
    expect(trimmed.contextText).not.toBe(full.contextText);
    expect(trimmed.contextText).not.toContain('fs.read');
  });

  test('改 grants 必致 contextText 变化——改一条 caveat 的限额', () => {
    const base = policyFile('refactor');
    const bumped: Policy = {
      ...base,
      tools: base.tools.map((t) =>
        t.name === 'fs.write' ? { ...t, caveats: [{ kind: 'max_calls' as const, value: 999 }] } : t,
      ),
    };
    const out = compile(bumped, { workspace: WS });
    expect(out.contextText).toContain('最多调用 999 次');
    expect(out.contextText).not.toBe(compile(base, { workspace: WS }).contextText);
  });

  test('改 workspace 必致 contextText 变化', () => {
    const a = compile(policyFile('refactor'), { workspace: '/ws' });
    const b = compile(policyFile('refactor'), { workspace: '/other' });
    expect(a.contextText).not.toBe(b.contextText);
    expect(b.contextText).toContain('/other');
  });

  test('结尾固定一句"被拒绝的调用不消耗配额，但会被记录"', () => {
    for (const name of ['refactor', 'docs-only']) {
      expect(compile(policyFile(name), { workspace: WS }).contextText.trimEnd()).toMatch(
        /被拒绝的调用不消耗配额，但会被记录。$/,
      );
    }
  });

  test('每个 caveat kind 都有对应的中文说法', () => {
    const policy = fromYaml(`
task_class: x
ttl_ms: 1000
tools:
  - name: a.every
    caveats:
      - { kind: path_prefix, value: "{workspace}/x" }
      - { kind: max_calls, value: 3 }
      - { kind: expires_at, value: "2026-01-01T00:00:00.000Z" }
      - { kind: single_use, value: true }
      - { kind: arg_equals, key: bin, value: git }
      - { kind: arg_matches, key: bin, pattern: "^git$" }
`);
    const text = compile(policy, { workspace: WS }).contextText;
    for (const fragment of [
      '路径必须在 /ws/x 之内',
      '最多调用 3 次',
      '2026-01-01T00:00:00.000Z 之后失效',
      '只能使用一次',
      '参数 bin 必须等于 git',
      '参数 bin 必须匹配正则 ^git$',
    ]) {
      expect(text).toContain(fragment);
    }
  });

  test('没有 caveat 的工具说明"无额外限制"，没有 denied 时不出现该小节', () => {
    const out = compile(fromYaml('task_class: x\nttl_ms: 1000\ntools: [{ name: a.b }]'), {
      workspace: WS,
    });
    expect(out.contextText).toContain('a.b：无额外限制');
    expect(out.contextText).not.toContain('你没有的权限');
  });

  test('全部工具都被拒时也说得清楚', () => {
    const out = compile(
      fromYaml('task_class: x\nttl_ms: 1000\ntools:\n  - name: a.b\n    granted: false'),
      { workspace: WS },
    );
    expect(out.contextText).toContain('没有被授予任何工具');
  });

  test('refactor 的 contextText 快照', () => {
    expect(compile(policyFile('refactor'), { workspace: WS }).contextText).toMatchSnapshot();
  });

  test('docs-only 的 contextText 快照', () => {
    expect(compile(policyFile('docs-only'), { workspace: WS }).contextText).toMatchSnapshot();
  });
});
