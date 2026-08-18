/**
 * 确定性 JSON 序列化：对象 key 排序、undefined 键丢弃、非 JSON 类型抛错。
 * 签名的唯一事实来源——同一对象两次序列化必须字节相同（SPEC 1.3 P4）。
 */
export function canonicalize(value: unknown): string {
  return write(value, new Set<object>());
}

function write(v: unknown, seen: Set<object>): string {
  if (v === null) return 'null';

  switch (typeof v) {
    case 'string':
      return JSON.stringify(v);
    case 'boolean':
      return v ? 'true' : 'false';
    case 'number':
      if (!Number.isFinite(v)) throw new TypeError(`canonicalize: non-finite number ${String(v)}`);
      return JSON.stringify(v);
    case 'object':
      break;
    default:
      throw new TypeError(`canonicalize: unsupported type ${typeof v}`);
  }

  const obj = v as object;
  if (seen.has(obj)) throw new TypeError('canonicalize: circular reference');
  seen.add(obj);
  try {
    if (Array.isArray(obj)) {
      // 数组顺序是语义的一部分，不排序；空洞与 undefined 记 null 以保长度
      return `[${obj.map((item) => (item === undefined ? 'null' : write(item, seen))).join(',')}]`;
    }
    const parts: string[] = [];
    for (const key of Object.keys(obj).sort()) {
      const val = (obj as Record<string, unknown>)[key];
      if (val === undefined) continue;
      parts.push(`${JSON.stringify(key)}:${write(val, seen)}`);
    }
    return `{${parts.join(',')}}`;
  } finally {
    seen.delete(obj);
  }
}
