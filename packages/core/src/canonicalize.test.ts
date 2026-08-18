import { describe, expect, test } from 'vitest';
import { canonicalize } from './canonicalize.js';

describe('canonicalize', () => {
  test('key 顺序不影响输出', () => {
    expect(canonicalize({ b: 1, a: 2 })).toBe(canonicalize({ a: 2, b: 1 }));
    expect(canonicalize({ b: 1, a: 2 })).toBe('{"a":2,"b":1}');
  });

  test('嵌套对象递归排序', () => {
    expect(canonicalize({ z: { y: 1, x: 2 } })).toBe('{"z":{"x":2,"y":1}}');
  });

  test('数组保持原顺序（顺序是语义的一部分）', () => {
    expect(canonicalize([3, 1, 2])).toBe('[3,1,2]');
    expect(canonicalize([{ b: 1, a: 2 }])).toBe('[{"a":2,"b":1}]');
  });

  test('undefined 值的键被丢弃，null 保留', () => {
    expect(canonicalize({ a: 1, b: undefined })).toBe('{"a":1}');
    expect(canonicalize({ a: null })).toBe('{"a":null}');
  });

  test('数组里的 undefined 变 null（不能静默改变长度）', () => {
    expect(canonicalize([1, undefined, 2])).toBe('[1,null,2]');
  });

  test('unicode 与需转义字符稳定', () => {
    expect(canonicalize({ k: '中文"\n\\' })).toBe(JSON.stringify({ k: '中文"\n\\' }));
  });

  test('非 JSON 类型抛错，不静默降级', () => {
    expect(() => canonicalize({ f: () => 1 })).toThrow();
    expect(() => canonicalize({ s: Symbol('x') })).toThrow();
    expect(() => canonicalize({ n: 1n })).toThrow();
    expect(() => canonicalize({ n: Number.NaN })).toThrow();
    expect(() => canonicalize({ n: Number.POSITIVE_INFINITY })).toThrow();
  });

  test('循环引用抛错而非无限递归', () => {
    const a: Record<string, unknown> = {};
    a['self'] = a;
    expect(() => canonicalize(a)).toThrow();
  });

  test('顶层标量可序列化', () => {
    expect(canonicalize('x')).toBe('"x"');
    expect(canonicalize(1)).toBe('1');
    expect(canonicalize(true)).toBe('true');
    expect(canonicalize(null)).toBe('null');
  });
});
