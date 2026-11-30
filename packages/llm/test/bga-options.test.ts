import { describe, expect, it } from 'vitest';
import { lostFleetEnabled } from '../../../tools/bga/options.js';

describe('BGA Lost Fleet 选项归一化', () => {
  it('新版 values 结构中 1=仅基础游戏、2=启用扩展', () => {
    const option = (value: number) => ({
      data: {
        options: {
          '107': {
            name: '失落舰队扩展',
            value,
            values: {
              '1': { name: '关闭' },
              '2': { name: '启用' },
            },
          },
        },
      },
    });
    expect(lostFleetEnabled(option(1))).toBe(false);
    expect(lostFleetEnabled(option(2))).toBe(true);
  });

  it('旧版扁平选项保留 0=关闭、其他值=启用', () => {
    const option = (value: string) => ({ data: { options: { lf: { name: 'The Lost Fleet', value } } } });
    expect(lostFleetEnabled(option('0'))).toBe(false);
    expect(lostFleetEnabled(option('off'))).toBe(false);
    expect(lostFleetEnabled(option('1'))).toBe(true);
    expect(lostFleetEnabled(option('2'))).toBe(true);
  });

  it('缺少 infos 时保持未知，不用旧蒸馏标记冒充 LF', () => {
    expect(lostFleetEnabled(null)).toBeNull();
    expect(lostFleetEnabled({ data: { options: {} } })).toBe(false);
    expect(lostFleetEnabled({ data: { options: { '107': { name: '失落舰队扩展', value: 1 } } } })).toBe(false);
  });
});
