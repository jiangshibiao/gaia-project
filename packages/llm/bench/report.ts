import type { GameRecord, PlayerProfile } from './trace.js';

export function summarize(records: GameRecord[], labels: string[]): void {
  console.log('\n========== bench 汇总 ==========');
  console.log(`总局数: ${records.length}`);
  const unique = [...new Set(labels)];
  for (const label of unique) {
    let games = 0;
    let wins = 0;
    let vpSum = 0;
    let marginSum = 0;
    let degraded = 0;
    let decisions = 0;
    let input = 0;
    let output = 0;
    for (const r of records) {
      r.seatLabels.forEach((l, seat) => {
        if (l !== label) return;
        games++;
        if (r.winner === null) wins += 0.5;
        else if (r.winner === seat) wins += 1;
        const vp = r.vps[seat]!;
        const others = r.vps.filter((_, i) => i !== seat);
        vpSum += vp;
        marginSum += vp - Math.max(...others);
        degraded += r.degraded[seat]!;
        decisions += r.decisions[seat]!;
        input += r.usage[seat]!.inputTokens;
        output += r.usage[seat]!.outputTokens;
      });
    }
    console.log(
      `${label}: 胜率 ${((wins / games) * 100).toFixed(1)}% (${wins}/${games})` +
        ` | 平均VP ${(vpSum / games).toFixed(1)}` +
        ` | 平均VP差 ${(marginSum / games).toFixed(1)}` +
        ` | degraded ${((degraded / Math.max(1, decisions)) * 100).toFixed(1)}%` +
        ` | token in=${input} out=${output}`,
    );
  }
}

export function summarizeProfiles(records: GameRecord[]): void {
  interface Aggregate { n: number; vp: number; firstAdvancedSum: number; firstAdvancedN: number; firstFederationSatelliteSum: number; firstFederationSatelliteN: number; profile: PlayerProfile }
  const zero = (): Aggregate => ({
    n: 0,
    vp: 0,
    firstFederationSatelliteSum: 0,
    firstFederationSatelliteN: 0,
    firstAdvancedSum: 0,
    firstAdvancedN: 0,
    profile: {
      faction: '', federations: 0, advancedTech: 0, ships: 0, researchLevels: 0,
      mines: 0, tradingStations: 0, labs: 0, piAcademies: 0, artifacts: 0,
      firstFederationRound: null, firstFederationSatellites: null, federationSatellites: 0, firstAdvancedRound: null,
      federationsByRound3: 0, advancedByRound3: 0, techTilesByRound3: 0,
    },
  });
  const add = (a: Aggregate, vp: number, p: PlayerProfile): void => {
    a.n++;
    a.vp += vp;
    a.profile.federations += p.federations;
    a.profile.advancedTech += p.advancedTech;
    a.profile.ships += p.ships;
    a.profile.researchLevels += p.researchLevels;
    a.profile.mines += p.mines;
    a.profile.tradingStations += p.tradingStations;
    a.profile.labs += p.labs;
    a.profile.piAcademies += p.piAcademies;
    a.profile.artifacts += p.artifacts;
    a.profile.federationSatellites += p.federationSatellites ?? 0;
    if (p.firstFederationSatellites != null) {
      a.firstFederationSatelliteSum += p.firstFederationSatellites;
      a.firstFederationSatelliteN++;
    }
    a.profile.federationsByRound3 += p.federationsByRound3;
    a.profile.advancedByRound3 += p.advancedByRound3;
    a.profile.techTilesByRound3 += p.techTilesByRound3;
    if (p.firstAdvancedRound !== null) {
      a.firstAdvancedSum += p.firstAdvancedRound;
      a.firstAdvancedN++;
    }
  };
  const overall = zero();
  const byFaction = new Map<string, Aggregate>();
  for (const r of records) {
    r.profiles.forEach((p, seat) => {
      add(overall, r.vps[seat]!, p);
      const a = byFaction.get(p.faction) ?? zero();
      add(a, r.vps[seat]!, p);
      byFaction.set(p.faction, a);
    });
  }
  const line = (a: Aggregate): string =>
    `VP ${(a.vp / a.n).toFixed(1)} | 联邦 ${(a.profile.federations / a.n).toFixed(2)}` +
    ` 高级片 ${(a.profile.advancedTech / a.n).toFixed(2)} 船 ${(a.profile.ships / a.n).toFixed(2)}` +
    ` 研究 ${(a.profile.researchLevels / a.n).toFixed(1)} 矿 ${(a.profile.mines / a.n).toFixed(1)}` +
    ` TS ${(a.profile.tradingStations / a.n).toFixed(1)} Lab ${(a.profile.labs / a.n).toFixed(1)}` +
    ` PI/AC ${(a.profile.piAcademies / a.n).toFixed(1)} 圣器 ${(a.profile.artifacts / a.n).toFixed(2)}` +
    ` | R3联邦 ${(a.profile.federationsByRound3 / a.n).toFixed(2)} R3高级 ${(a.profile.advancedByRound3 / a.n).toFixed(2)}` +
    ` R3科技 ${(a.profile.techTilesByRound3 / a.n).toFixed(2)} 首高级R${(a.firstAdvancedSum / Math.max(1, a.firstAdvancedN)).toFixed(1)}` +
    ` 首联邦卫星${(a.firstFederationSatelliteSum / Math.max(1, a.firstFederationSatelliteN)).toFixed(2)} 卫星/联邦${(a.profile.federationSatellites / Math.max(0.01, a.profile.federations)).toFixed(2)}`;
  console.log('\n========== 发展画像（每座位均值） ==========');
  console.log(`全体 (${overall.n}): ${line(overall)}`);
  for (const [faction, a] of [...byFaction.entries()].sort((x, y) => y[1].vp / y[1].n - x[1].vp / x[1].n)) {
    console.log(`${faction} (${a.n}): ${line(a)}`);
  }
}
