/**
 * 多进程随机种子跑批：run.ts 的 agent 决策是同步 CPU 工作，单进程 --concurrency
 * 只能交错不能利用多核。本入口把不重叠的种子段分给多个 Node 进程，最后合并结果。
 *
 *   npx vite-node packages/llm/bench/run-shards.ts \
 *     --agents heuristic2,heuristic2,heuristic2,heuristic2 \
 *     --games 40 --processes 4 --seed-base 1001 --factions random --out bench/out/run-large
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { summarize, summarizeProfiles } from './report.js';
import type { GameRecord } from './trace.js';

interface Options {
  agents: string;
  games: number;
  processes: number;
  seedBase: number;
  factions: 'default' | 'random';
  lostFleet: boolean;
  mirror: boolean;
  out: string;
}

function parseArgs(argv: string[]): Options {
  const opts: Options = {
    agents: 'heuristic2,heuristic2,heuristic2,heuristic2',
    games: 40,
    processes: 4,
    seedBase: 1001,
    factions: 'random',
    lostFleet: true,
    mirror: false,
    out: `bench/out/shards-${new Date().toISOString().replace(/[:.]/g, '-')}`,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const take = (): string => {
      const value = argv[++i];
      if (value === undefined) throw new Error(`${arg} 缺参数值`);
      return value;
    };
    switch (arg) {
      case '--agents': opts.agents = take(); break;
      case '--games': opts.games = Number(take()); break;
      case '--processes': opts.processes = Number(take()); break;
      case '--seed-base': opts.seedBase = Number(take()); break;
      case '--out': opts.out = take(); break;
      case '--factions': {
        const value = take();
        if (value !== 'default' && value !== 'random') throw new Error('--factions 只支持 default|random');
        opts.factions = value;
        break;
      }
      case '--no-lf': opts.lostFleet = false; break;
      case '--mirror': opts.mirror = true; break;
      default: throw new Error(`未知参数: ${arg}`);
    }
  }
  if (!Number.isInteger(opts.games) || opts.games < 1) throw new Error('--games 须为正整数');
  if (!Number.isInteger(opts.processes) || opts.processes < 1 || opts.processes > 16) {
    throw new Error('--processes 须为 1..16');
  }
  return opts;
}

export function seedShards(seedBase: number, games: number, processes: number): number[][] {
  const count = Math.min(games, processes);
  const shards = Array.from({ length: count }, () => [] as number[]);
  for (let i = 0; i < count; i++) {
    const start = Math.floor((i * games) / count);
    const end = Math.floor(((i + 1) * games) / count);
    for (let j = start; j < end; j++) shards[i]!.push(seedBase + j);
  }
  return shards;
}

function runShard(opts: Options, seeds: number[], index: number): Promise<string> {
  const out = join(opts.out, `shard-${index}`);
  const args = [
    process.argv[1]!,
    join(__dirname, 'run.ts'),
    '--agents', opts.agents,
    '--games', String(seeds.length),
    '--seed-base', String(seeds[0]),
    '--concurrency', '1',
    '--factions', opts.factions,
    '--out', out,
  ];
  if (!opts.lostFleet) args.push('--no-lf');
  if (!opts.mirror) args.push('--no-mirror');
  console.log(`[shard ${index}] seeds=${seeds.join(',')} out=${out}`);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { stdio: 'inherit', env: process.env });
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (code === 0) resolve(out);
      else reject(new Error(`shard ${index} 失败: code=${String(code)} signal=${String(signal)}`));
    });
  });
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  if (existsSync(opts.out) && statSync(opts.out).isDirectory() && existsSync(join(opts.out, 'games.jsonl'))) {
    throw new Error(`输出目录已有汇总: ${opts.out}`);
  }
  mkdirSync(opts.out, { recursive: true });
  const shards = seedShards(opts.seedBase, opts.games, opts.processes);
  const dirs = await Promise.all(shards.map((seeds, index) => runShard(opts, seeds, index)));
  const records: GameRecord[] = [];
  for (const dir of dirs) {
    const path = join(dir, 'games.jsonl');
    if (!existsSync(path)) continue;
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      if (line.trim() !== '') records.push(JSON.parse(line) as GameRecord);
    }
  }
  records.sort((a, b) => a.seed - b.seed || Number(a.mirrored) - Number(b.mirrored));
  writeFileSync(join(opts.out, 'games.jsonl'), records.map((r) => JSON.stringify(r)).join('\n') + '\n');
  console.log(`\n[shards] 合并 ${records.length} 局 → ${join(opts.out, 'games.jsonl')}`);
  summarize(records, opts.agents.split(','));
  summarizeProfiles(records);
}

main().catch((error: unknown) => {
  console.error('[shards] 失败', error);
  process.exit(1);
});
