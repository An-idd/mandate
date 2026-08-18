import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { parsePolicy } from './policy.js';

const SPEC_EXAMPLE = `
task_class: refactor
tools:
  - name: fs.read
    caveats: [{ kind: path_prefix, value: "{workspace}" }]
    read_only: true
  - name: fs.write
    caveats:
      - { kind: path_prefix, value: "{workspace}" }
      - { kind: max_calls, value: 50 }
  - name: shell.exec
    caveats:
      - { kind: arg_matches, key: bin, pattern: "^(pytest|ruff|git)$" }
      - { kind: max_calls, value: 30 }
  - name: git.push
    granted: false
    hint: "推送需人工批准，调用 mandate.request_exception"
verifiers:
  - { name: tests, cmd: ["pnpm", "test"], timeoutMs: 300000 }
ttl_ms: 3600000
`;

function reason(source: string): string {
  const r = parsePolicy(source);
  expect(r.ok).toBe(false);
  return r.ok ? '' : r.reason.detail;
}

describe('parsePolicy — SPEC §4.1 的例子', () => {
  test('原样解析出四个工具与一个 verifier', () => {
    const r = parsePolicy(SPEC_EXAMPLE);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.task_class).toBe('refactor');
    expect(r.value.ttl_ms).toBe(3_600_000);
    expect(r.value.tools.map((t) => t.name)).toEqual([
      'fs.read',
      'fs.write',
      'shell.exec',
      'git.push',
    ]);
    expect(r.value.verifiers).toEqual([
      { name: 'tests', cmd: ['pnpm', 'test'], timeoutMs: 300_000 },
    ]);
  });

  test('缺省值：granted 默认 true、caveats 默认空、read_only 默认 false', () => {
    const r = parsePolicy(SPEC_EXAMPLE);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const [read, write, , push] = r.value.tools;
    expect(read?.granted).toBe(true);
    expect(read?.read_only).toBe(true);
    expect(write?.read_only).toBe(false);
    expect(push?.granted).toBe(false);
    expect(push?.caveats).toEqual([]);
  });

  test('caveat 被解析成 core 的 Caveat 结构', () => {
    const r = parsePolicy(SPEC_EXAMPLE);
    expect(r.ok && r.value.tools[1]?.caveats).toEqual([
      { kind: 'path_prefix', value: '{workspace}' },
      { kind: 'max_calls', value: 50 },
    ]);
  });
});

describe('parsePolicy — 非法 policy 报错可读', () => {
  test('YAML 语法错误', () => {
    expect(reason('task_class: [unclosed')).toContain('YAML');
  });

  test('顶层不是对象', () => {
    expect(reason('- a\n- b').length).toBeGreaterThan(0);
    expect(reason('null').length).toBeGreaterThan(0);
  });

  test('缺 task_class / tools / ttl_ms', () => {
    expect(reason('tools: [{ name: fs.read }]\nttl_ms: 1000')).toContain('task_class');
    expect(reason('task_class: x\nttl_ms: 1000')).toContain('tools');
    expect(reason('task_class: x\ntools: [{ name: fs.read }]')).toContain('ttl_ms');
  });

  test('tools 为空数组', () => {
    expect(reason('task_class: x\ntools: []\nttl_ms: 1000').length).toBeGreaterThan(0);
  });

  test('未知 caveat kind 的报错点名 kind', () => {
    const detail = reason(`
task_class: x
ttl_ms: 1000
tools:
  - name: fs.write
    caveats: [{ kind: sudo, value: true }]
`);
    expect(detail).toContain('sudo');
    expect(detail).toContain('未知');
  });

  test('caveat 值域非法的报错说明哪里不对', () => {
    const detail = reason(`
task_class: x
ttl_ms: 1000
tools:
  - name: fs.write
    caveats: [{ kind: max_calls, value: -1 }]
`);
    expect(detail).toContain('max_calls');
  });

  test('顶层拼写错误的键不被静默忽略', () => {
    const detail = reason(`
task_class: x
ttl_ms: 1000
tool:
  - name: fs.write
`);
    expect(detail.length).toBeGreaterThan(0);
  });

  test('工具级拼写错误的键不被静默忽略（read_ony）', () => {
    const detail = reason(`
task_class: x
ttl_ms: 1000
tools:
  - name: fs.read
    read_ony: true
`);
    expect(detail).toContain('read_ony');
  });

  test('工具重名被拒（授权范围会有歧义）', () => {
    const detail = reason(`
task_class: x
ttl_ms: 1000
tools:
  - name: fs.write
  - name: fs.write
`);
    expect(detail).toContain('fs.write');
    expect(detail).toContain('重复');
  });

  test('granted 工具带 hint / denied 工具带 caveats 都被拒', () => {
    expect(
      reason(`
task_class: x
ttl_ms: 1000
tools:
  - name: fs.write
    hint: "随便写点什么"
`),
    ).toContain('hint');
    expect(
      reason(`
task_class: x
ttl_ms: 1000
tools:
  - name: git.push
    granted: false
    caveats: [{ kind: max_calls, value: 1 }]
`),
    ).toContain('caveats');
  });

  test('ttl_ms 必须是正整数', () => {
    for (const ttl of ['0', '-1', '1.5', '"1000"']) {
      expect(
        reason(`task_class: x\nttl_ms: ${ttl}\ntools: [{ name: a.b }]`).length,
      ).toBeGreaterThan(0);
    }
  });

  test('verifier 缺 cmd / cmd 为空 / timeoutMs 非法', () => {
    const head = 'task_class: x\nttl_ms: 1000\ntools: [{ name: a.b }]\nverifiers:\n';
    expect(reason(`${head}  - { name: t, timeoutMs: 1000 }`).length).toBeGreaterThan(0);
    expect(reason(`${head}  - { name: t, cmd: [], timeoutMs: 1000 }`).length).toBeGreaterThan(0);
    expect(reason(`${head}  - { name: t, cmd: ["x"], timeoutMs: 0 }`).length).toBeGreaterThan(0);
  });
});

describe('parsePolicy — policies/ 下的示例', () => {
  test.each(['refactor', 'docs-only'])('%s.yaml 可解析', (name) => {
    const source = readFileSync(new URL(`../../../policies/${name}.yaml`, import.meta.url), 'utf8');
    const r = parsePolicy(source);
    expect(r.ok).toBe(true);
    expect(r.ok && r.value.task_class).toBe(name);
  });

  test('docs-only 只有 fs.read/fs.write 两个授权工具，且路径限死在 docs 下', () => {
    const source = readFileSync(
      new URL('../../../policies/docs-only.yaml', import.meta.url),
      'utf8',
    );
    const r = parsePolicy(source);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const granted = r.value.tools.filter((t) => t.granted);
    expect(granted.map((t) => t.name)).toEqual(['fs.read', 'fs.write']);
    for (const tool of granted) {
      expect(tool.caveats).toContainEqual({ kind: 'path_prefix', value: '{workspace}/docs' });
    }
  });
});
