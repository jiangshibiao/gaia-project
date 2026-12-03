/**
 * 确定性序列化：递归排序对象 key，数组保序。
 * 用于 action log 重放逐字节一致性校验。
 * 实现为单次递归直接拼接字符串（利用 V8 cons-string），避免 sortValue 为每个节点
 * 分配中间排序对象/数组后再由 JSON.stringify 二次遍历；输出与 JSON.stringify(sortValue(v))
 * 逐字节一致（含对象 undefined 键省略、数组 undefined/函数/符号转 null、NaN/Infinity 转 null、toJSON）。
 */
export function stableStringify(value: unknown): string {
  return stringifySorted(value) as string;
}

function stringifySorted(value: unknown): string | undefined {
  if (value === null) return 'null';
  const t = typeof value;
  if (t === 'string' || t === 'boolean') return JSON.stringify(value);
  if (t === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null';
  if (t === 'bigint') {
    throw new TypeError('Do not know how to serialize a BigInt');
  }
  if (t !== 'object') return undefined;

  const obj = value as Record<string, unknown> & { toJSON?: (key?: string) => unknown };
  if (typeof obj.toJSON === 'function') {
    return stringifySorted(obj.toJSON());
  }
  if (Array.isArray(value)) {
    const parts = new Array<string>(value.length);
    for (let i = 0; i < value.length; i++) {
      parts[i] = stringifySorted(value[i]) ?? 'null';
    }
    return `[${parts.join(',')}]`;
  }
  const keys = Object.keys(obj).sort();
  const parts: string[] = [];
  for (const key of keys) {
    const encoded = stringifySorted(obj[key]);
    if (encoded !== undefined) parts.push(`${JSON.stringify(key)}:${encoded}`);
  }
  return `{${parts.join(',')}}`;
}
