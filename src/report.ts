/**
 * 结果报告：人类可读的中文摘要 + CSV/JSON 产物落盘。
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { buildSafeGraph } from './graph.js';
import type { Allocation, AllocationRequest } from './types.js';

function csvCell(value: unknown): string {
  const s = value === null || value === undefined ? '' : String(value);
  if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

function toCsv(headers: string[], rows: (string | number | undefined)[][]): string {
  const lines = [headers.map(csvCell).join(',')];
  for (const row of rows) lines.push(row.map(csvCell).join(','));
  return `${lines.join('\r\n')}\r\n`;
}

function pct(ratio: number): string {
  return `${(ratio * 100).toFixed(1)}%`;
}

/** 生成中文摘要文本 */
export function formatSummary(req: AllocationRequest, alloc: Allocation, title = '分配结果摘要'): string {
  const { ship, manifest } = req;
  const lines: string[] = [];
  const push = (s = ''): void => {
    lines.push(s);
  };

  push(`================ ${title} ================`);
  push(`船舶：${ship.name ?? '(未命名)'}　航次：${manifest.voyageId ?? '-'}　生成时间：${alloc.createdAt}`);
  push(`总体结论：${alloc.ok ? '✅ 全部硬约束与一舷失效冗余要求均满足' : '❌ 存在违例，见下方明细'}`);
  push('');

  const s = alloc.stats;
  push('【输入规模与求解】');
  push(
    `  舱房 ${s.cabins} 间 · 乘客 ${s.passengers} 人 · 不可拆分分配组 ${s.blocks} 个 · ` +
      `集合站 ${s.stations} 个 · 参与艇筏 ${s.boats}${s.boatsTotal ? `/${s.boatsTotal}` : ''} 艘`,
  );
  push(`  路线图节点 ${s.graphNodes} / 边 ${s.graphEdges}；安全图剔除船员应急节点 ${buildSafeGraph(ship.graph).forbiddenNodeIds.size} 个`);
  push(`  求解耗时 ${s.elapsedMs} ms；算法：${s.algorithm}`);
  push(`  局部搜索接受移动 ${s.hillClimbMoves} 次；精确兜底=${s.exactFallbackUsed}${s.exactNodes !== undefined ? `（DFS 节点 ${s.exactNodes}）` : ''}；未安置组=${s.unplacedBlocks ?? 0}`);
  push('');

  push('【艇/筏负载（主方案）】');
  push('  艇号      类型      舷别        站号      容量  装载  负载率');
  for (const bl of alloc.boatLoads) {
    push(
      `  ${bl.boatId.padEnd(9)} ${(bl.kind === 'lifeboat' ? '救生艇' : '救生筏').padEnd(6)} ` +
        `${(bl.side === 'port' ? '左舷' : '右舷').padEnd(6)} ${bl.stationId.padEnd(9)} ` +
        `${String(bl.capacity).padStart(4)}  ${String(bl.loaded).padStart(4)}  ${pct(bl.loadRatio).padStart(6)}`,
    );
  }
  const usedLifeboats = alloc.boatLoads.filter((b) => b.kind === 'lifeboat' && b.loaded > 0).length;
  const totalLifeboats = alloc.boatLoads.filter((b) => b.kind === 'lifeboat').length;
  push(`  主方案使用救生艇 ${usedLifeboats}/${totalLifeboats} 艘；救生筏作为一舷失效储备（见冗余分析）。`);
  push('');

  push('【路线与无障碍】');
  const routes = alloc.routes;
  if (routes.length > 0) {
    const dists = routes.map((r) => r.distance);
    const avg = dists.reduce((a, b) => a + b, 0) / dists.length;
    const max = Math.max(...dists);
    const elev = routes.filter((r) => r.usesElevator).length;
    const stepFree = routes.filter((r) => r.stepFree).length;
    const withSteps = routes.filter((r) => r.hasSteps && !r.stepFree).length;
    push(`  舱房→集合站路线 ${routes.length} 条；平均代价 ${avg.toFixed(1)}m，最大 ${max}m`);
    push(`  途经电梯 ${elev} 条；按无台阶要求规划 ${stepFree} 条；普通路线中含台阶 ${withSteps} 条（仅非无障碍组）`);
  }
  const accessBlocks = alloc.blockAssignments.filter((b) => b.mobility !== 'none');
  push(`  含行动不便乘客的分配组 ${accessBlocks.length} 个，全部安排在“近电梯 + 平地登艇”的站/艇：`);
  for (const b of accessBlocks.slice(0, 12)) {
    push(`    - ${b.blockId}（${b.mobility}，${b.size}人）→ ${b.stationId} / ${b.boatId}，最远步行 ${b.walkDistance}m`);
  }
  if (accessBlocks.length > 12) push(`    …… 其余 ${accessBlocks.length - 12} 组见 allocation.json`);
  push('');

  if (alloc.changes) {
    const c = alloc.changes;
    push('【中途港房卡稳定性】');
    push(
      `  有旧房卡锚点乘客 ${c.unchangedPassengers + c.changedPassengers} 人：保持原艇 ${c.unchangedPassengers} 人，` +
        `艇号变动 ${c.changedPassengers} 人（涉及 ${c.changedBlocks} 个组、${c.cabinsWithChanges} 间舱房需重印房卡）`,
    );
    if (c.moves.length > 0) {
      push('  主要变动流向（旧艇→新艇 × 人次）：');
      for (const m of c.moves.slice(0, 15)) push(`    ${m.fromBoatId ?? '-'} → ${m.toBoatId}：${m.count} 人`);
    }
    push('');
  }

  push('【一舷失效冗余分析】');
  const r = alloc.redundancy;
  push(
    `  全船 ${r.required} 人；左舷救生艇运力 ${r.portLifeboatCapacity}；右舷 ${r.starboardLifeboatCapacity}；救生筏总运力 ${r.raftCapacity}`,
  );
  push(
    `  不等式校验：左艇+筏=${r.portLifeboatCapacity + r.raftCapacity} ≥ ${r.required} ? ` +
      `${r.portLifeboatCapacity + r.raftCapacity >= r.required ? '是' : '否'}；` +
      `右艇+筏=${r.starboardLifeboatCapacity + r.raftCapacity} ≥ ${r.required} ? ` +
      `${r.starboardLifeboatCapacity + r.raftCapacity >= r.required ? '是' : '否'}`,
  );
  for (const plan of [r.portLost, r.starboardLost]) {
    push(
      `  · ${plan.scenario === 'port-lost' ? '左舷失效' : '右舷失效'}：可用资产 ${plan.assetBoatIds.length} 艘、运力 ${plan.capacity}；` +
        `应急装载 ${plan.feasible ? '可行 ✅' : '不可行 ❌'}（${plan.stats.elapsedMs}ms，组 ${plan.stats.blocks}，未安置 ${plan.stats.unplacedBlocks ?? 0}）`,
    );
  }
  push('');

  if (alloc.violations.length > 0) {
    push('【违例明细】');
    for (const v of alloc.violations.slice(0, 100)) push(`  [${v.code}] ${v.message}`);
    if (alloc.violations.length > 100) push(`  …… 其余 ${alloc.violations.length - 100} 条见 allocation.json`);
    push('');
  } else {
    push('【校验】独立校验器逐条复核：分组同艇、容量、无障碍、路线禁穿船员通道、无台阶要求 —— 0 违例。');
  }

  return lines.join('\n');
}

/** 把分配结果写成 JSON + 3 个 CSV + 摘要 txt 到 outDir */
export async function writeAllocationOutputs(
  outDir: string,
  req: AllocationRequest,
  alloc: Allocation,
  summaryTitle?: string,
): Promise<string[]> {
  await mkdir(outDir, { recursive: true });
  const paths: string[] = [];
  const write = async (name: string, content: string): Promise<void> => {
    const p = join(outDir, name);
    await writeFile(p, content, 'utf8');
    paths.push(p);
  };

  await write('allocation.json', `${JSON.stringify(alloc, null, 2)}\n`);
  await write('request.json', `${JSON.stringify(req, null, 2)}\n`);

  const passengerById = new Map(req.manifest.passengers.map((p) => [p.id, p]));
  const cabinById = new Map(req.manifest.cabins.map((c) => [c.id, c]));
  const prevBoat = new Map(req.manifest.passengers.map((p) => [p.id, p.previousBoatId]));

  const passengerCsv = toCsv(
    ['passengerId', 'name', 'cabinId', 'cabinNumber', 'blockId', 'stationId', 'boatId', 'side', 'previousBoatId', 'boatChanged'],
    alloc.assignments.map((a) => {
      const p = passengerById.get(a.passengerId);
      const cabin = cabinById.get(a.cabinId);
      const prev = prevBoat.get(a.passengerId);
      return [
        a.passengerId, p?.name ?? '', a.cabinId, cabin?.number ?? '', a.blockId, a.stationId, a.boatId,
        a.side === 'port' ? '左舷' : '右舷', prev ?? '', prev && prev !== a.boatId ? '是' : '',
      ];
    }),
  );
  await write('passenger-assignments.csv', passengerCsv);

  const loadsCsv = toCsv(
    ['boatId', 'kind', 'side', 'stationId', 'capacity', 'loaded', 'loadRatio', 'blockCount'],
    alloc.boatLoads.map((b) => [
      b.boatId, b.kind === 'lifeboat' ? '救生艇' : '救生筏', b.side, b.stationId,
      b.capacity, b.loaded, b.loadRatio.toFixed(4), b.blockIds.length,
    ]),
  );
  await write('boat-loads.csv', loadsCsv);

  const routesCsv = toCsv(
    ['cabinId', 'stationId', 'boatId', 'distanceM', 'stepFree', 'usesElevator', 'hasSteps', 'pathNodeIds'],
    alloc.routes.map((r) => [
      r.cabinId, r.stationId, r.boatId, r.distance, r.stepFree ? '是' : '否',
      r.usesElevator ? '是' : '否', r.hasSteps ? '是' : '否', r.pathNodeIds.join('>'),
    ]),
  );
  await write('routes.csv', routesCsv);

  await write('summary.txt', `${formatSummary(req, alloc, summaryTitle)}\n`);
  return paths;
}
