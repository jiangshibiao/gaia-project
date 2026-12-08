/**
 * 资源收益图标化展示：
 * - 矿 / 钱 / 知 / Q / VP / 魔力豆（Power.png 实体紫豆）/ 充能（↻+紫豆）/ 盖亚形成器 一律用图标 + 数量；
 * - income=true 时在图标行正下方垫原版「小手」图标（Hand.png，桌游收入标识）；
 * - TileRewardSummary 按科技板 / 高级板 / 助推器定义输出对应的图标行（供选择按钮与持有板块悬停浮层共用）。
 */
import type { ReactElement } from 'react';
import { ADV_TECH_TILES, BOOSTERS, TECH_TILES } from '@gaia/engine';
import type { AdvTechTileId, BoosterId, ResourceGain, TechTileId } from '@gaia/engine';
import { buildingImageTrimmed, markerImage } from '../assets';

export function ResourceGainIcons({ gain, income = false }: { gain: ResourceGain; income?: boolean }): ReactElement | null {
  const items: ReactElement[] = [];
  const push = (key: string, icon: string, n: number, label: string, prefix = ''): void => {
    items.push(
      <span key={key} className="rg-item" title={label}>
        <img className="rg-icon" src={icon} alt={label} />
        <b>{prefix}{n}</b>
      </span>,
    );
  };
  if (gain.ore) push('o', markerImage('Ores'), gain.ore, '矿石');
  if (gain.credits) push('c', markerImage('Credits'), gain.credits, '信用点');
  if (gain.knowledge) push('k', markerImage('Knowledge'), gain.knowledge, '知识');
  if (gain.qic) push('q', markerImage('Qic'), gain.qic, 'QIC');
  if (gain.powerToken) push('t', markerImage('Power'), gain.powerToken, `获得 ${gain.powerToken} 魔力豆（入 I 区）`, '+');
  if (gain.chargePower) push('pw', markerImage('Power'), gain.chargePower, `充能 ${gain.chargePower}（魔力豆向 III 区推进）`, '↻');
  if (gain.vp) push('vp', markerImage('VP'), gain.vp, '胜利分');
  if (gain.gaiaformer) push('gf', buildingImageTrimmed('gf', 'white'), gain.gaiaformer, '盖亚形成器', '+');
  if (items.length === 0) return null;
  return (
    <span className={`rg-wrap${income ? ' income' : ''}`} data-testid={income ? 'rg-income' : 'rg-once'}>
      <span className="rg-row">{items}</span>
      {income ? <img className="rg-hand" src={markerImage('Hand')} alt="每轮收入" title="每轮收入" /> : null}
    </span>
  );
}

const PER_LABEL: Record<string, string> = {
  mine: '每矿',
  ts: '每贸易站',
  lab: '每实验室',
  'pi-academy': '每要塞/学院',
  sector: '每扇区',
  'deep-space-sector': '每深空扇区',
  'gaia-planet': '每盖亚星',
  'planet-type': '每星球类型',
  'federation-token': '每联邦标记',
  asteroid: '每小行星',
  gaiaformer: '每盖亚机',
};

const TRIGGER_LABEL: Record<string, string> = {
  'build-mine': '建矿时',
  'build-mine-gaia': '盖亚星建矿时',
  'upgrade-ts': '升贸易站时',
  research: '研究时',
  'terraform-step': '每地改步',
  'qic-action': 'QIC 行动时',
};

export function TileRewardSummary({ kind, id }: { kind: 'tech' | 'adv' | 'booster'; id: string }): ReactElement | null {
  if (kind === 'booster') {
    const def = BOOSTERS[id as BoosterId];
    if (def === undefined) return null;
    return (
      <span className="tile-reward-summary">
        <ResourceGainIcons gain={def.income} income />
        {def.passVp !== undefined ? (
          <span className="rg-sub">
            跳过 {PER_LABEL[def.passVp.per] ?? def.passVp.per}
            <ResourceGainIcons gain={{ vp: def.passVp.vp }} />
          </span>
        ) : null}
      </span>
    );
  }
  const def = kind === 'tech' ? TECH_TILES[id as TechTileId] : ADV_TECH_TILES[id as AdvTechTileId];
  if (def === undefined) return null;
  const eff = def.effect;
  if (eff.kind === 'income' && eff.gain !== undefined) {
    return <ResourceGainIcons gain={eff.gain} income />;
  }
  if (eff.kind === 'special' && eff.gain !== undefined) {
    return (
      <span className="tile-reward-summary">
        <span className="rg-tag">行动</span>
        <ResourceGainIcons gain={eff.gain} />
      </span>
    );
  }
  if (eff.kind === 'once' || eff.kind === 'pass') {
    const g = eff.perGain ?? eff.gain;
    if (g === undefined) return null;
    const prefix = eff.kind === 'pass' ? `跳过 ${eff.per !== undefined ? (PER_LABEL[eff.per] ?? '') : ''}` : eff.per !== undefined ? `立即 ${PER_LABEL[eff.per] ?? ''}` : '立即';
    return (
      <span className="tile-reward-summary">
        {prefix.trim() !== '' ? <span className="rg-tag">{prefix.trim()}</span> : null}
        <ResourceGainIcons gain={g} />
      </span>
    );
  }
  if (eff.kind === 'trigger' && eff.gain !== undefined) {
    return (
      <span className="tile-reward-summary">
        <span className="rg-tag">{TRIGGER_LABEL[eff.on ?? ''] ?? '触发'}</span>
        <ResourceGainIcons gain={eff.gain} />
      </span>
    );
  }
  return null;
}
