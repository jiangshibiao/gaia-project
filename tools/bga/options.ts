export interface BgaOption {
  name?: string;
  value?: string | number;
  values?: Record<string, { name?: string }> | { name?: string }[];
}

export interface BgaInfoOptions {
  data?: { options?: Record<string, BgaOption> };
}

/** 统一识别旧版扁平 options 与新版带 values 的 tableinfos；107=1 是仅基础游戏。 */
export function lostFleetEnabled(info: BgaInfoOptions | null | undefined): boolean | null {
  const options = info?.data?.options;
  if (options === undefined) return null;
  const entry = Object.entries(options).find(([id, option]) =>
    id === '107' || /lost fleet|失落舰队/i.test(option.name ?? ''),
  );
  if (entry === undefined) return false;
  const option = entry[1];
  if (option.value === undefined) return null;
  const value = String(option.value);
  if (option.values === undefined && entry[0] !== '107') return !/^(0|off|false|no|disabled)$/i.test(value);
  const choices = Array.isArray(option.values) ? option.values.entries() : Object.entries(option.values ?? {});
  const label = [...choices].find(([id]) => id === value)?.[1]?.name ?? '';
  if (/仅基础|关闭|^off$|disabled/i.test(label)) return false;
  if (/失落舰队|lost fleet|启用|enabled/i.test(label)) return true;
  if (value === '1') return false;
  if (value === '2') return true;
  return null;
}
