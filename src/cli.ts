#!/usr/bin/env node
/**
 * 命令行入口：
 *   npm run demo                         生成 720 舱样例船，跑首航 + 中途港复排并落盘报告
 *   node dist/cli.js solve --input r.json [--out out/xxx]
 *   node dist/cli.js sample --out sample-request.json [--cabins 120] [--seed 20261207]
 */
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { allocateShip } from './allocator.js';
import { createReplanRequest, createSampleScenario } from './sample.js';
import { formatSummary, writeAllocationOutputs } from './report.js';
import { AllocationInputError, type AllocationRequest } from './types.js';

interface ParsedArgs {
  command: string;
  flags: Map<string, string>;
  booleans: Set<string>;
}

function parseArgs(argv: string[]): ParsedArgs {
  const [command, ...rest] = argv;
  const flags = new Map<string, string>();
  const booleans = new Set<string>();
  for (let i = 0; i < rest.length; i += 1) {
    const a = rest[i]!;
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = rest[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags.set(key, next);
        i += 1;
      } else {
        booleans.add(key);
      }
    }
  }
  return { command: command ?? 'demo', flags, booleans };
}

function flagNum(flags: Map<string, string>, key: string, def: number): number {
  const v = flags.get(key);
  if (v === undefined) return def;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : def;
}

async function cmdDemo(args: ParsedArgs): Promise<number> {
  const cabinsPerDeck = flagNum(args.flags, 'cabins', 120);
  const seed = flagNum(args.flags, 'seed', 20261207);
  const outRoot = resolve(args.flags.get('out') ?? 'out/demo');

  console.log(`▶ 生成样例船（每层 ${cabinsPerDeck} 舱 × 6 层，seed=${seed}）…`);
  const scenario = createSampleScenario({ cabinsPerDeck, seed });
  console.log(
    `  舱房 ${scenario.meta.cabinCount} · 乘客 ${scenario.meta.passengerCount} · ` +
      `儿童 ${scenario.meta.children} · 行动不便 ${scenario.meta.mobilityPassengers}`,
  );
  console.log(
    `  救生艇 ${scenario.meta.lifeboatCount} 艘（总运力 ${scenario.meta.lifeboatCapacity}，` +
      `左 ${scenario.meta.portLifeboatCapacity}/右 ${scenario.meta.starboardLifeboatCapacity}）· ` +
      `救生筏 ${scenario.meta.raftCount} 只（${scenario.meta.raftCapacity}）`,
  );

  console.log('\n▶ 求解首航分配（V1）…');
  const alloc1 = allocateShip(scenario.request);
  console.log(formatSummary(scenario.request, alloc1, '首航 V1 分配摘要（样例船）'));
  const dir1 = resolve(outRoot, 'v1-initial');
  const files1 = await writeAllocationOutputs(dir1, scenario.request, alloc1, '首航 V1 分配摘要');
  console.log(`\n📁 V1 产物：${dir1}`);
  for (const f of files1) console.log(`   - ${f}`);

  console.log('\n▶ 构造中途港上下客场景并复排（V2，房卡锚点优化）…');
  const replan = createReplanRequest(scenario.request, alloc1, seed + 1);
  const m = replan.meta;
  console.log(
    `  下船：整舱 ${m.disembarkedCabins - m.partialDisembarkCabins} 间 + 部分下客 ${m.partialDisembarkCabins} 间，` +
      `共 ${m.disembarkedPassengers} 人；新上船 ${m.newPassengers} 人；在住舱新增同行者 ${m.joinedPassengers} 人` +
      `（含行动不便 ${m.addedMobility}、儿童 ${m.addedChildren}）`,
  );
  if (m.mobilityJoinCabins.length > 0) {
    console.log(`  新增行动不便成员且原艇非无障碍、必须改艇的舱房：${m.mobilityJoinCabins.join(', ')}`);
  }
  const alloc2 = allocateShip(replan.request);
  console.log(formatSummary(replan.request, alloc2, '中途港 V2 复排摘要（房卡稳定性）'));
  const dir2 = resolve(outRoot, 'v2-replan');
  const files2 = await writeAllocationOutputs(dir2, replan.request, alloc2, '中途港 V2 复排摘要');
  console.log(`\n📁 V2 产物：${dir2}`);
  for (const f of files2) console.log(`   - ${f}`);

  console.log(`\n🏁 结论：V1 ok=${alloc1.ok}；V2 ok=${alloc2.ok}`);
  return alloc1.ok && alloc2.ok ? 0 : 1;
}

async function cmdSolve(args: ParsedArgs): Promise<number> {
  const inputPath = args.flags.get('input');
  if (!inputPath) {
    console.error('用法：cli.js solve --input <request.json> [--out <dir>]');
    return 2;
  }
  const raw = await readFile(resolve(inputPath), 'utf8');
  const request = JSON.parse(raw) as AllocationRequest;
  const alloc = allocateShip(request);
  const outDir = resolve(args.flags.get('out') ?? 'out/solve');
  const files = await writeAllocationOutputs(outDir, request, alloc);
  console.log(formatSummary(request, alloc, '外部输入分配摘要'));
  console.log(`\n📁 产物：${outDir}`);
  for (const f of files) console.log(`   - ${f}`);
  return alloc.ok ? 0 : 1;
}

async function cmdSample(args: ParsedArgs): Promise<number> {
  const cabinsPerDeck = flagNum(args.flags, 'cabins', 120);
  const seed = flagNum(args.flags, 'seed', 20261207);
  const outPath = resolve(args.flags.get('out') ?? 'sample-request.json');
  const scenario = createSampleScenario({ cabinsPerDeck, seed });
  await writeFile(outPath, `${JSON.stringify(scenario.request, null, 2)}\n`);
  console.log(`样例请求已写入 ${outPath}（${scenario.meta.cabinCount} 舱 / ${scenario.meta.passengerCount} 人）`);
  return 0;
}

// 顶层入口
async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  try {
    switch (args.command) {
      case 'demo':
        return await cmdDemo(args);
      case 'solve':
        return await cmdSolve(args);
      case 'sample':
        return await cmdSample(args);
      case 'help':
      case '--help':
      case '-h':
        console.log('命令：demo | solve --input <json> | sample --out <json>\n参数：--cabins N（每层舱数，默认120）--seed N --out DIR/FILE');
        return 0;
      default:
        console.error(`未知命令：${args.command}（支持 demo / solve / sample / help）`);
        return 2;
    }
  } catch (e) {
    if (e instanceof AllocationInputError) {
      console.error(e.message);
      return 2;
    }
    throw e;
  }
}

main().then((code) => process.exit(code)).catch((e) => {
  console.error(e);
  process.exit(1);
});
