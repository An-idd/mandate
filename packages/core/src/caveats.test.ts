import { describe, expect, test } from 'vitest';
import { checkCaveats } from './caveats.js';
import type { Caveat } from './types.js';

const WS = '/workspace';
const inWs: Caveat[] = [{ kind: 'path_prefix', value: WS }];

function call(args: Record<string, unknown>, pathArgs: string[] = ['path']) {
  return { tool: 'fs.write', args, pathArgs };
}

describe('checkCaveats — path_prefix 放行', () => {
  test.each([
    ['前缀内的文件', '/workspace/src/a.ts'],
    ['深层嵌套', '/workspace/a/b/c/d.txt'],
    ['等于前缀本身', '/workspace'],
    ['前缀带尾斜杠', '/workspace/'],
    ['相对路径按前缀解析', 'src/a.ts'],
    ['前缀内自我抵消的 ..', '/workspace/a/../b.ts'],
    ['. 段', '/workspace/./a.ts'],
    ['重复斜杠', '/workspace//a.ts'],
  ])('%s → 放行', (_label, path) => {
    expect(checkCaveats(inWs, call({ path }))).toEqual({
      ok: true,
      value: undefined,
    });
  });
});

describe('checkCaveats — path_prefix 三类攻击（必测）', () => {
  test.each([
    ['../ 逃逸', '/workspace/../etc/passwd'],
    ['纯相对 ../ 逃逸', '../etc/passwd'],
    ['多级 ../ 逃逸', '/workspace/a/../../../etc/passwd'],
    ['尾部 .. 回到父目录', '/workspace/..'],
  ])('%s → PATH_ESCAPE', (_label, path) => {
    const r = checkCaveats(inWs, call({ path }));
    expect(r.ok).toBe(false);
    expect(r.ok === false && r.reason.code).toBe('PATH_ESCAPE');
  });

  test.each([
    ['绝对路径越权', '/etc/passwd'],
    ['根目录', '/'],
    ['另一个绝对目录', '/tmp/evil.sh'],
  ])('%s → PATH_ESCAPE', (_label, path) => {
    expect(checkCaveats(inWs, call({ path })).ok).toBe(false);
  });

  test.each([
    ['前缀相似目录', '/workspace-evil/x'],
    ['前缀相似同名后缀', '/workspace-evil'],
    ['前缀是子串但非路径边界', '/workspaces/x'],
    ['同级伪装', '/workspace2/a.ts'],
  ])('%s → PATH_ESCAPE（前缀比较必须按路径分段）', (_label, path) => {
    const r = checkCaveats(inWs, call({ path }));
    expect(r.ok).toBe(false);
    expect(r.ok === false && r.reason.code).toBe('PATH_ESCAPE');
  });
});

describe('checkCaveats — path_prefix 输入本身异常（fail-closed）', () => {
  test('路径含 NUL 字节 → 拒绝（Node fs 会截断，必须先挡）', () => {
    expect(checkCaveats(inWs, call({ path: '/workspace/a\u0000/../../etc' })).ok).toBe(false);
  });

  test('路径不是字符串 → 拒绝', () => {
    for (const path of [42, null, {}, ['/workspace/a']]) {
      expect(checkCaveats(inWs, call({ path })).ok).toBe(false);
    }
  });

  test('空字符串路径 → 拒绝', () => {
    expect(checkCaveats(inWs, call({ path: '' })).ok).toBe(false);
  });

  test('声明的 pathArg 在 args 里缺失 → 放行（没有路径可查）', () => {
    expect(checkCaveats(inWs, call({ content: 'x' })).ok).toBe(true);
  });

  test('未声明为 pathArg 的参数不做路径校验', () => {
    expect(checkCaveats(inWs, call({ path: '/workspace/a', note: '/etc/passwd' })).ok).toBe(true);
  });

  test('多个 pathArgs 任一越权即拒', () => {
    const c = {
      tool: 'fs.copy',
      args: { src: '/workspace/a', dst: '/etc/b' },
      pathArgs: ['src', 'dst'],
    };
    expect(checkCaveats(inWs, c).ok).toBe(false);
  });

  test('前缀不是绝对路径 → 拒绝（policy 写错时不能变成放行）', () => {
    const rel: Caveat[] = [{ kind: 'path_prefix', value: 'workspace' }];
    expect(checkCaveats(rel, call({ path: 'workspace/a' })).ok).toBe(false);
  });

  test('多条 path_prefix 取交集（AND 语义）', () => {
    const two: Caveat[] = [
      { kind: 'path_prefix', value: '/workspace' },
      { kind: 'path_prefix', value: '/workspace/docs' },
    ];
    expect(checkCaveats(two, call({ path: '/workspace/docs/a.md' })).ok).toBe(true);
    expect(checkCaveats(two, call({ path: '/workspace/src/a.ts' })).ok).toBe(false);
  });
});

describe('checkCaveats — arg_equals', () => {
  const c: Caveat[] = [{ kind: 'arg_equals', key: 'bin', value: 'git' }];

  test('相等 → 放行', () => {
    expect(checkCaveats(c, call({ bin: 'git' }, [])).ok).toBe(true);
  });

  test('不等 → ARG_MISMATCH', () => {
    const r = checkCaveats(c, call({ bin: 'rm' }, []));
    expect(r.ok).toBe(false);
    expect(r.ok === false && r.reason.code).toBe('ARG_MISMATCH');
  });

  test('key 缺失 → ARG_MISSING（不是放行）', () => {
    const r = checkCaveats(c, call({}, []));
    expect(r.ok).toBe(false);
    expect(r.ok === false && r.reason.code).toBe('ARG_MISSING');
  });

  test('值不是字符串 → 拒绝，不做隐式转换', () => {
    for (const bin of [1, null, ['git'], { toString: () => 'git' }]) {
      expect(checkCaveats(c, call({ bin }, [])).ok).toBe(false);
    }
  });

  test('原型链上的 key 不算命中', () => {
    const args = Object.create({ bin: 'git' }) as Record<string, unknown>;
    expect(checkCaveats(c, call(args, [])).ok).toBe(false);
  });
});

describe('checkCaveats — arg_matches', () => {
  const c: Caveat[] = [{ kind: 'arg_matches', key: 'bin', pattern: '^(pytest|ruff|git)$' }];

  test('匹配 → 放行', () => {
    for (const bin of ['pytest', 'ruff', 'git']) {
      expect(checkCaveats(c, call({ bin }, [])).ok).toBe(true);
    }
  });

  test('不匹配 → ARG_MISMATCH', () => {
    expect(checkCaveats(c, call({ bin: 'rm' }, [])).ok).toBe(false);
  });

  test('未锚定的模式不得被部分匹配蒙混（git; rm -rf /）', () => {
    expect(checkCaveats(c, call({ bin: 'git; rm -rf /' }, [])).ok).toBe(false);
  });

  test('多行输入不得靠换行绕过 $', () => {
    expect(checkCaveats(c, call({ bin: 'git\nrm -rf /' }, [])).ok).toBe(false);
  });

  test('key 缺失 → ARG_MISSING', () => {
    expect(checkCaveats(c, call({}, [])).ok).toBe(false);
  });

  test('值不是字符串 → 拒绝', () => {
    expect(checkCaveats(c, call({ bin: 42 }, [])).ok).toBe(false);
  });

  test('非法正则 → BAD_PATTERN，返回而不是抛异常', () => {
    const bad: Caveat[] = [{ kind: 'arg_matches', key: 'bin', pattern: '([' }];
    const r = checkCaveats(bad, call({ bin: 'git' }, []));
    expect(r.ok).toBe(false);
    expect(r.ok === false && r.reason.code).toBe('BAD_PATTERN');
  });

  test('超长 pattern → BAD_PATTERN（ReDoS 闸门，见 ADR）', () => {
    const bad: Caveat[] = [{ kind: 'arg_matches', key: 'bin', pattern: 'a'.repeat(300) }];
    expect(checkCaveats(bad, call({ bin: 'a'.repeat(300) }, [])).ok).toBe(false);
  });

  test('超长待匹配值 → 拒绝（ReDoS 闸门）', () => {
    expect(checkCaveats(c, call({ bin: 'a'.repeat(5000) }, [])).ok).toBe(false);
  });

  test('嵌套量词的灾难性回溯必须在闸门内被挡住', () => {
    const evil: Caveat[] = [{ kind: 'arg_matches', key: 'bin', pattern: '^(a+)+$' }];
    const started = process.hrtime.bigint();
    expect(checkCaveats(evil, call({ bin: `${'a'.repeat(40)}!` }, [])).ok).toBe(false);
    expect(Number(process.hrtime.bigint() - started) / 1e6).toBeLessThan(1000);
  });
});

describe('checkCaveats — 其余语义', () => {
  test('空 caveat 列表 → 放行', () => {
    expect(checkCaveats([], call({ path: '/etc/passwd' }))).toEqual({
      ok: true,
      value: undefined,
    });
  });

  test('时间/次数类 caveat 由 verify 负责，此处不当作未知 kind', () => {
    const c: Caveat[] = [
      { kind: 'max_calls', value: 1 },
      { kind: 'single_use', value: true },
      { kind: 'expires_at', value: '2026-01-01T00:00:00.000Z' },
    ];
    expect(checkCaveats(c, call({ path: '/etc/passwd' })).ok).toBe(true);
  });

  test.each([
    ['path_prefix value 非字符串', { kind: 'path_prefix', value: 42 }],
    ['path_prefix value 为空', { kind: 'path_prefix', value: '' }],
    ['single_use value 非 true', { kind: 'single_use', value: false }],
    ['arg_equals key 为空', { kind: 'arg_equals', key: '', value: 'git' }],
    ['arg_equals value 非字符串', { kind: 'arg_equals', key: 'bin', value: 1 }],
    ['arg_matches key 非字符串', { kind: 'arg_matches', key: 7, pattern: '^a$' }],
    ['arg_matches pattern 非字符串', { kind: 'arg_matches', key: 'bin', pattern: /a/ }],
    ['max_calls value 非整数', { kind: 'max_calls', value: 1.5 }],
    ['expires_at value 非 ISO', { kind: 'expires_at', value: 'never' }],
  ])('%s → 拒绝（kind 已知但值域非法）', (_label, caveat) => {
    expect(
      checkCaveats([caveat] as unknown as Caveat[], call({ path: '/workspace/a', bin: 'git' })).ok,
    ).toBe(false);
  });

  test('前缀为 / 等于不限制，但仍走同一条边界判断', () => {
    const root: Caveat[] = [{ kind: 'path_prefix', value: '/' }];
    expect(checkCaveats(root, call({ path: '/etc/passwd' })).ok).toBe(true);
    expect(checkCaveats(root, call({ path: '/' })).ok).toBe(true);
  });

  test('未知 kind → UNKNOWN_CAVEAT（Hard rule #2）', () => {
    const c = [{ kind: 'sudo', value: true }] as unknown as Caveat[];
    const r = checkCaveats(c, call({}));
    expect(r).toEqual({
      ok: false,
      reason: { code: 'UNKNOWN_CAVEAT', kind: 'sudo' },
    });
  });

  test('未知 kind 混在合法 caveat 之后也必拒', () => {
    const c = [
      { kind: 'path_prefix', value: WS },
      { kind: 'sudo', value: true },
    ] as unknown as Caveat[];
    expect(checkCaveats(c, call({ path: '/workspace/a' })).ok).toBe(false);
  });

  test('caveat 不是对象 / kind 不是字符串 → 拒绝', () => {
    for (const bad of [null, 'path_prefix', 42, {}, { kind: 7 }]) {
      expect(checkCaveats([bad] as unknown as Caveat[], call({})).ok).toBe(false);
    }
  });

  test('AND 语义：任一条不满足即整体拒绝', () => {
    const c: Caveat[] = [
      { kind: 'path_prefix', value: WS },
      { kind: 'arg_equals', key: 'mode', value: 'w' },
    ];
    expect(checkCaveats(c, call({ path: '/workspace/a', mode: 'w' })).ok).toBe(true);
    expect(checkCaveats(c, call({ path: '/workspace/a', mode: 'x' })).ok).toBe(false);
    expect(checkCaveats(c, call({ path: '/etc/a', mode: 'w' })).ok).toBe(false);
  });

  test('读取参数本身抛异常时拒绝而非放行（fail-closed）', () => {
    const args: Record<string, unknown> = {};
    Object.defineProperty(args, 'path', {
      enumerable: true,
      get() {
        throw new Error('hostile getter');
      },
    });
    expect(checkCaveats(inWs, call(args)).ok).toBe(false);
  });

  test('纯函数：不修改传入的 args 与 caveats', () => {
    const caveats: Caveat[] = [{ kind: 'path_prefix', value: WS }];
    const args = { path: '/workspace/a/../b' };
    const snapshot = structuredClone({ caveats, args });
    checkCaveats(caveats, call(args));
    expect({ caveats, args }).toEqual(snapshot);
  });
});
