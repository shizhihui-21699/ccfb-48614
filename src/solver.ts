/**
 * 分配求解器（确定性、零依赖）。
 *
 * 三阶段：
 *  1. 构造：稳定性锚点（旧房卡艇）按约束紧度顺序先行占位；其余块按
 *     “适任艇数少 → 含行动不便 → 体积大”排序，用加权增量代价逐块选艇：
 *        score = 变动房卡人数 × W_CHANGE + 步行代价 W + 负载不均衡增量 × W_BAL
 *     （W_CHANGE 取 1e6，远大于其余项的总量级，因此“房卡尽量不动”仍是词典序第一目标；
 *      W_BAL 默认 2，让负载均衡与步行距离在同一量纲下可权衡——这是任务授权的取舍点。）
 *  2. 修复/精确兜底：构造失败的块先尝试“迁移一个已放置块腾位”的单步修复；
 *     仍失败则启动带前向检查与最佳适配排序的 DFS 精确打包（节点预算封顶，绝不挂死）。
 *  3. 局部优化：在合法解上做爬山，邻域 = 单块迁移 + 两块换艇，仅接受加权总代价严格下降的移动；
 *     迁移先收敛，再稀疏执行换艇轮次（换艇扫描 O(B²)，用评估预算封顶）。
 */
import { buildBlocks, buildBlockAssignment, normalizeManifest, type Block } from './groups.js';
import { buildEligibility, getOption, resolveOptions, type EligibilityIndex } from './eligibility.js';
import type {
  AllocationRequest,
  Assignment,
  BlockAssignment,
  BoatLoad,
  ChangeSummary,
  CabinRoute,
  SolveStats,
  Violation,
} from './types.js';

export interface SolvedPlan {
  assignments: Assignment[];
  blockAssignments: BlockAssignment[];
  routes: CabinRoute[];
  boatLoads: BoatLoad[];
  violations: Violation[];
  changes?: ChangeSummary;
  stats: SolveStats;
  /** 是否所有块都已合法放置 */
  complete: boolean;
  hillClimbMoves: number;
  exactFallbackUsed: boolean;
  exactNodes?: number;
  algorithm: string;
  finalCost: number;
}

interface ExactResult {
  status: 'ok' | 'infeasible' | 'budget';
  placement?: Map<string, string>;
  nodes: number;
}

interface CostDelta {
  dc: number;
  dw: number;
  db: number;
  cost: number;
}

const K_BAL = 10_000;

/** 块的求解紧度排序键：越紧越先处理 */
function tightnessOrder(blocks: Block[], elig: EligibilityIndex): Block[] {
  const rank = (m: Block['mobility']): number => (m === 'wheelchair' ? 2 : m === 'reduced-mobility' ? 1 : 0);
  return [...blocks].sort((a, b) => {
    const ea = elig.eligibleBoats.get(a.id)!.length;
    const eb = elig.eligibleBoats.get(b.id)!.length;
    if (ea !== eb) return ea - eb;
    if (rank(a.mobility) !== rank(b.mobility)) return rank(b.mobility) - rank(a.mobility);
    if (a.size !== b.size) return b.size - a.size;
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  });
}

function changedCountFor(block: Block, boatId: string): number {
  let n = 0;
  for (const p of block.passengers) {
    if (p.previousBoatId && p.previousBoatId !== boatId) n += 1;
  }
  return n;
}

/**
 * 精确回溯打包：固定块序 + 候选艇最佳适配排序 + 前向检查。
 * 只保证容量与静态适任，不做优化。
 */
function exactPack(
  blocks: Block[],
  elig: EligibilityIndex,
  capacities: Map<string, number>,
  budget: number,
): ExactResult {
  const order = tightnessOrder(blocks, elig);
  const load = new Map<string, number>();
  for (const id of capacities.keys()) load.set(id, 0);
  const placement = new Map<string, string>();
  let nodes = 0;
  let budgetHit = false;

  const canFit = (block: Block, boatId: string): boolean => {
    const opt = getOption(elig, block.id, boatId);
    return opt.eligible && (load.get(boatId) ?? 0) + block.size <= (capacities.get(boatId) ?? 0);
  };

  const dfs = (idx: number): boolean => {
    if (idx === order.length) return true;
    nodes += 1;
    if (nodes > budget) {
      budgetHit = true;
      return false;
    }
    const block = order[idx]!;

    // 前向检查：每个剩余块至少有一个当前装得下的适任艇
    for (let j = idx; j < order.length; j += 1) {
      const b2 = order[j]!;
      let ok = false;
      for (const boatId of elig.eligibleBoats.get(b2.id)!) {
        if ((load.get(boatId) ?? 0) + b2.size <= (capacities.get(boatId) ?? 0)) {
          ok = true;
          break;
        }
      }
      if (!ok) return false;
    }

    const cands = elig
      .eligibleBoats.get(block.id)!
      .filter((boatId) => canFit(block, boatId))
      .sort((x, y) => {
        const rx = (capacities.get(x) ?? 0) - (load.get(x) ?? 0) - block.size;
        const ry = (capacities.get(y) ?? 0) - (load.get(y) ?? 0) - block.size;
        if (rx !== ry) return rx - ry;
        return x < y ? -1 : x > y ? 1 : 0;
      });

    for (const boatId of cands) {
      placement.set(block.id, boatId);
      load.set(boatId, (load.get(boatId) ?? 0) + block.size);
      if (dfs(idx + 1)) return true;
      load.set(boatId, (load.get(boatId) ?? 0) - block.size);
      placement.delete(block.id);
      if (budgetHit) return false;
    }
    return false;
  };

  const found = dfs(0);
  if (budgetHit && !found) return { status: 'budget', nodes };
  if (found) return { status: 'ok', placement, nodes };
  return { status: 'infeasible', nodes };
}

/** 求解一个分配计划（主方案或应急预案共用） */
export function solvePlan(request: AllocationRequest): SolvedPlan {
  const started = performance.now();
  const opts = resolveOptions(request.options);
  const req: AllocationRequest = {
    ...request,
    manifest: normalizeManifest(request.manifest),
    options: opts,
  };
  const { ship, manifest } = req;

  const wChange = opts.stabilityWeight;
  const wBal = opts.balanceWeight;

  const blocks = buildBlocks(manifest);
  const blockById = new Map(blocks.map((b) => [b.id, b]));
  // 本次求解实际可用的艇（主方案默认只用救生艇；应急预案包含救生筏）
  const activeBoats = ship.boats.filter((b) => (opts.allowedKinds ? opts.allowedKinds.includes(b.kind) : true));
  const elig = buildEligibility(ship.graph, manifest.cabins, ship.stations, ship.boats, blocks, {
    requireStepFreeForMobility: opts.requireStepFreeForMobility,
    allowedKinds: opts.allowedKinds,
  });

  const boatIds = activeBoats.map((b) => b.id);
  const capacity = new Map(activeBoats.map((b) => [b.id, b.capacity]));
  const boatById = elig.boatById;

  // 每块在每艇的“变动人数”代价
  const changedCost = new Map<string, Map<string, number>>();
  for (const b of blocks) {
    const m = new Map<string, number>();
    for (const bid of boatIds) m.set(bid, changedCountFor(b, bid));
    changedCost.set(b.id, m);
  }

  const place = new Map<string, string>();
  const load = new Map<string, number>(boatIds.map((id) => [id, 0]));
  const onBoat = new Map<string, Set<string>>(boatIds.map((id) => [id, new Set<string>()]));

  const put = (block: Block, boatId: string): void => {
    place.set(block.id, boatId);
    load.set(boatId, (load.get(boatId) ?? 0) + block.size);
    onBoat.get(boatId)!.add(block.id);
  };
  const removeBlock = (block: Block): string => {
    const boatId = place.get(block.id)!;
    load.set(boatId, (load.get(boatId) ?? 0) - block.size);
    onBoat.get(boatId)!.delete(block.id);
    place.delete(block.id);
    return boatId;
  };
  const canPlaceNow = (block: Block, boatId: string): boolean => {
    const opt = getOption(elig, block.id, boatId);
    return opt.eligible && (load.get(boatId) ?? 0) + block.size <= (capacity.get(boatId) ?? 0);
  };

  // 负载不均衡项（整数基点）：Σ (load/cap)^2 * K_BAL
  const balanceTerm = (boatId: string): number => {
    const cap = capacity.get(boatId) ?? 1;
    return Math.round(((load.get(boatId) ?? 0) / cap) ** 2 * K_BAL);
  };

  /** 块 block 从 fromBoat 迁到 toBoat 的加权代价增量（基于当前负载） */
  const moveDelta = (block: Block, fromBoat: string, toBoat: string): CostDelta => {
    const dc = changedCost.get(block.id)!.get(toBoat)! - changedCost.get(block.id)!.get(fromBoat)!;
    const dw = getOption(elig, block.id, toBoat).walkCost - getOption(elig, block.id, fromBoat).walkCost;
    const balBefore = balanceTerm(fromBoat) + balanceTerm(toBoat);
    const capFrom = capacity.get(fromBoat) ?? 1;
    const capTo = capacity.get(toBoat) ?? 1;
    const loadFrom = load.get(fromBoat) ?? 0;
    const loadTo = load.get(toBoat) ?? 0;
    const db =
      Math.round(((loadFrom - block.size) / capFrom) ** 2 * K_BAL) +
      Math.round(((loadTo + block.size) / capTo) ** 2 * K_BAL) -
      balBefore;
    return { dc, dw, db, cost: dc * wChange + dw + db * wBal };
  };

  const order = tightnessOrder(blocks, elig);

  // ---------- 阶段 1a：稳定性锚点占位（紧度顺序） ----------
  let anchorSeeded = 0;
  if (opts.optimizeStability) {
    for (const b of order) {
      const anchor = b.anchorBoatId;
      if (!anchor || !boatIds.includes(anchor)) continue;
      if (canPlaceNow(b, anchor)) {
        put(b, anchor);
        anchorSeeded += 1;
      }
    }
  }

  // ---------- 阶段 1b：贪心构造剩余块 ----------
  const greedyScore = (b: Block, boatId: string): number => {
    const c = opts.optimizeStability ? changedCost.get(b.id)!.get(boatId)! : 0;
    const w = getOption(elig, b.id, boatId).walkCost;
    const before = balanceTerm(boatId);
    const after = Math.round((((load.get(boatId) ?? 0) + b.size) / (capacity.get(boatId) ?? 1)) ** 2 * K_BAL);
    return c * wChange + w + (after - before) * wBal;
  };

  const chooseGreedyBoat = (b: Block): string | null => {
    let best: string | null = null;
    let bestScore = Number.POSITIVE_INFINITY;
    let bestRem = Number.POSITIVE_INFINITY;
    for (const boatId of elig.eligibleBoats.get(b.id)!) {
      if (!canPlaceNow(b, boatId)) continue;
      const score = greedyScore(b, boatId);
      const rem = (capacity.get(boatId) ?? 0) - (load.get(boatId) ?? 0) - b.size;
      if (score < bestScore || (score === bestScore && rem < bestRem)) {
        bestScore = score;
        bestRem = rem;
        best = boatId;
      }
    }
    return best;
  };

  const unplaced: Block[] = [];
  for (const b of order) {
    if (place.has(b.id)) continue;
    const boatId = chooseGreedyBoat(b);
    if (boatId) put(b, boatId);
    else unplaced.push(b);
  }

  // ---------- 阶段 2a：单步迁移修复 ----------
  let repairMoves = 0;
  const relocateBlockToBest = (x: Block, fromBoat: string): string | null => {
    let best: string | null = null;
    let bestCost = Number.POSITIVE_INFINITY;
    for (const target of elig.eligibleBoats.get(x.id)!) {
      if (target === fromBoat) continue;
      if (!canPlaceNow(x, target)) continue;
      const d = moveDelta(x, fromBoat, target);
      if (d.cost < bestCost) {
        bestCost = d.cost;
        best = target;
      }
    }
    return best;
  };

  for (const t of unplaced) {
    if (place.has(t.id)) continue;
    const candidateBoats = elig.eligibleBoats
      .get(t.id)!
      .map((bid) => ({
        bid,
        deficit: t.size - ((capacity.get(bid) ?? 0) - (load.get(bid) ?? 0)),
      }))
      .sort((x, y) => x.deficit - y.deficit || (x.bid < y.bid ? -1 : x.bid > y.bid ? 1 : 0));

    let resolved = false;
    for (const { bid: B, deficit } of candidateBoats) {
      if (deficit <= 0) {
        if (canPlaceNow(t, B)) {
          put(t, B);
          resolved = true;
          break;
        }
      }
      // 在 B 上找一个可迁走且体积足够的块（优先体积刚好够、扰动小的）
      const occupants = [...(onBoat.get(B)?.values() ?? [])]
        .map((bid) => blockById.get(bid)!)
        .filter((x) => x !== undefined && x.id !== t.id)
        .sort((x, y) => {
          const sx = Math.abs(x.size - Math.max(0, deficit));
          const sy = Math.abs(y.size - Math.max(0, deficit));
          if (sx !== sy) return sx - sy;
          return x.key < y.key ? -1 : x.key > y.key ? 1 : 0;
        });
      for (const x of occupants) {
        const target = relocateBlockToBest(x, B);
        if (!target) continue;
        removeBlock(x);
        put(x, target);
        repairMoves += 1;
        const tb = chooseGreedyBoat(t);
        if (tb) {
          put(t, tb);
          resolved = true;
          break;
        }
      }
      if (resolved) break;
    }
  }

  // ---------- 阶段 2b：精确回溯兜底 ----------
  let exactFallbackUsed = false;
  let exactNodes: number | undefined;
  let algorithm = `anchor-seed=${anchorSeeded},greedy,repair-moves=${repairMoves}`;
  if (blocks.some((b) => !place.has(b.id))) {
    const exact = exactPack(blocks, elig, capacity, opts.exactNodeBudget);
    exactNodes = exact.nodes;
    if (exact.status === 'ok' && exact.placement) {
      place.clear();
      for (const id of boatIds) {
        load.set(id, 0);
        onBoat.get(id)!.clear();
      }
      for (const b of blocks) put(b, exact.placement.get(b.id)!);
      exactFallbackUsed = true;
      algorithm = `exact-DFS(nodes=${exact.nodes})`;
    } else {
      algorithm += `,exact-DFS(${exact.status},nodes=${exact.nodes})`;
    }
  }

  const complete = blocks.every((b) => place.has(b.id));

  // ---------- 目标聚合 ----------
  let changedTotal = 0;
  let walkTotal = 0;
  let balanceTotal = 0;
  for (const b of blocks) {
    const bid = place.get(b.id);
    if (!bid) continue;
    changedTotal += changedCost.get(b.id)!.get(bid)!;
    walkTotal += getOption(elig, b.id, bid).walkCost;
  }
  for (const bid of boatIds) balanceTotal += balanceTerm(bid);
  const currentCost = (): number => changedTotal * wChange + walkTotal + balanceTotal * wBal;
  let finalCost = currentCost();

  let evaluations = 0;
  let hillMoves = 0;
  const budget = opts.evaluationBudget;
  const budgetExceeded = (): boolean => evaluations >= budget;

  /** 单块迁移爬山一轮：每块选当前加权增量最优且严格下降的目标 */
  const relocatePass = (): number => {
    let movesThisPass = 0;
    for (const b of blocks) {
      if (budgetExceeded()) break;
      const fromBoat = place.get(b.id)!;
      let bestTarget: string | null = null;
      let bestDelta: CostDelta | null = null;
      for (const toBoat of elig.eligibleBoats.get(b.id)!) {
        evaluations += 1;
        if (toBoat === fromBoat) continue;
        if ((load.get(toBoat) ?? 0) + b.size > (capacity.get(toBoat) ?? 0)) continue;
        const d = moveDelta(b, fromBoat, toBoat);
        if (d.cost < 0 && (bestDelta === null || d.cost < bestDelta.cost)) {
          bestDelta = d;
          bestTarget = toBoat;
        }
        if (evaluations >= budget) break;
      }
      if (bestTarget && bestDelta) {
        changedTotal += bestDelta.dc;
        walkTotal += bestDelta.dw;
        balanceTotal += bestDelta.db;
        removeBlock(b);
        put(b, bestTarget);
        hillMoves += 1;
        movesThisPass += 1;
      }
    }
    return movesThisPass;
  };

  /** 扫描全部换艇邻域，应用加权代价最优的一个改善交换；无改善返回 null */
  const bestSwap = (): { x: Block; y: Block; a: string; b: string; delta: CostDelta } | null => {
    let best: { x: Block; y: Block; a: string; b: string; delta: CostDelta } | null = null;
    scan: for (let i = 0; i < boatIds.length; i += 1) {
      for (let j = i + 1; j < boatIds.length; j += 1) {
        const A = boatIds[i]!;
        const B = boatIds[j]!;
        const listA = [...(onBoat.get(A)?.values() ?? [])].map((bid) => blockById.get(bid)!);
        const listB = [...(onBoat.get(B)?.values() ?? [])].map((bid) => blockById.get(bid)!);
        for (const x of listA) {
          for (const y of listB) {
            evaluations += 1;
            if (evaluations >= budget) break scan;
            if (!getOption(elig, x.id, B).eligible || !getOption(elig, y.id, A).eligible) continue;
            const loadA = load.get(A) ?? 0;
            const loadB = load.get(B) ?? 0;
            if (loadA - x.size + y.size > (capacity.get(A) ?? 0)) continue;
            if (loadB - y.size + x.size > (capacity.get(B) ?? 0)) continue;
            const dc =
              (changedCost.get(x.id)!.get(B)! - changedCost.get(x.id)!.get(A)!) +
              (changedCost.get(y.id)!.get(A)! - changedCost.get(y.id)!.get(B)!);
            const dw =
              (getOption(elig, x.id, B).walkCost - getOption(elig, x.id, A).walkCost) +
              (getOption(elig, y.id, A).walkCost - getOption(elig, y.id, B).walkCost);
            const capA = capacity.get(A) ?? 1;
            const capB = capacity.get(B) ?? 1;
            const db =
              Math.round(((loadA - x.size + y.size) / capA) ** 2 * K_BAL) +
              Math.round(((loadB - y.size + x.size) / capB) ** 2 * K_BAL) -
              (balanceTerm(A) + balanceTerm(B));
            const delta: CostDelta = { dc, dw, db, cost: dc * wChange + dw + db * wBal };
            if (delta.cost < 0 && (!best || delta.cost < best.delta.cost)) {
              best = { x, y, a: A, b: B, delta };
            }
          }
        }
      }
    }
    return best;
  };

  if (complete) {
    // ---------- 阶段 3：加权局部搜索 ----------
    const relocateToConverge = (): void => {
      for (let pass = 0; pass < opts.maxSearchPasses; pass += 1) {
        if (budgetExceeded()) break;
        if (relocatePass() === 0) break;
      }
    };
    relocateToConverge();
    for (let round = 0; round < 12; round += 1) {
      if (budgetExceeded()) break;
      const swap = bestSwap();
      if (!swap) break;
      const { x, y, a: A, b: B, delta } = swap;
      changedTotal += delta.dc;
      walkTotal += delta.dw;
      balanceTotal += delta.db;
      removeBlock(x);
      removeBlock(y);
      put(x, B);
      put(y, A);
      hillMoves += 1;
      relocateToConverge();
    }
    finalCost = currentCost();
  }

  // ---------- 组装输出 ----------
  const assignments: Assignment[] = [];
  const blockAssignments: BlockAssignment[] = [];
  const routes: CabinRoute[] = [];
  const violations: Violation[] = [];

  for (const b of blocks) {
    const boatId = place.get(b.id);
    if (!boatId) {
      violations.push({
        code: 'PASSENGER_UNASSIGNED',
        message: `分配组 ${b.id}（${b.size} 人，含 ${b.children} 名儿童，mobility=${b.mobility}）无法放入任何适任艇`,
        blockId: b.id,
        passengerIds: b.passengerIds,
      });
      continue;
    }
    const opt = getOption(elig, b.id, boatId);
    const boat = boatById.get(boatId)!;
    blockAssignments.push(
      buildBlockAssignment(
        b,
        boatId,
        opt.stationId,
        opt.walkCost === Number.POSITIVE_INFINITY ? 0 : opt.walkCost,
        opt.walks.map((w) => ({ cabinId: w.cabinId, distance: w.distance, stepFree: w.stepFree })),
      ),
    );

    for (const p of b.passengers) {
      assignments.push({
        passengerId: p.id,
        cabinId: p.cabinId,
        blockId: b.id,
        stationId: opt.stationId,
        boatId,
        side: boat.side,
      });
    }

    if (opts.computeRoutes) {
      for (const w of opt.walks) {
        routes.push({
          cabinId: w.cabinId,
          stationId: opt.stationId,
          boatId,
          distance: w.distance,
          pathNodeIds: w.path,
          usesElevator: w.usesElevator,
          hasSteps: w.hasSteps,
          stepFree: w.stepFree,
        });
      }
    }
  }

  assignments.sort((x, y) => (x.passengerId < y.passengerId ? -1 : x.passengerId > y.passengerId ? 1 : 0));
  blockAssignments.sort((x, y) => (x.blockId < y.blockId ? -1 : 1));
  routes.sort((x, y) => (x.cabinId < y.cabinId ? -1 : x.stationId < y.stationId ? -1 : 1));

  const boatLoads: BoatLoad[] = activeBoats.map((boat) => {
    const bids = [...(onBoat.get(boat.id)?.values() ?? [])].sort();
    const pids: string[] = [];
    for (const bid of bids) pids.push(...blockById.get(bid)!.passengerIds);
    pids.sort();
    const loaded = load.get(boat.id) ?? 0;
    return {
      boatId: boat.id,
      kind: boat.kind,
      side: boat.side,
      stationId: boat.stationId,
      capacity: boat.capacity,
      loaded,
      loadRatio: boat.capacity > 0 ? loaded / boat.capacity : 0,
      blockIds: bids,
      passengerIds: pids,
    };
  });

  // 中途港房卡变动统计
  let changes: ChangeSummary | undefined;
  if (opts.optimizeStability && manifest.passengers.some((p) => p.previousBoatId)) {
    const prevByPassenger = new Map(manifest.passengers.map((p) => [p.id, p.previousBoatId]));
    const moveMap = new Map<string, { fromBoatId: string; toBoatId: string; count: number }>();
    let changed = 0;
    let unchanged = 0;
    const changedCabins = new Set<string>();
    const changedBlocks = new Set<string>();
    for (const a of assignments) {
      const prev = prevByPassenger.get(a.passengerId);
      if (!prev) continue; // 新上船乘客没有旧房卡
      if (prev === a.boatId) {
        unchanged += 1;
      } else {
        changed += 1;
        changedCabins.add(a.cabinId);
        changedBlocks.add(a.blockId);
        const key = `${prev}->${a.boatId}`;
        const cur = moveMap.get(key) ?? { fromBoatId: prev, toBoatId: a.boatId, count: 0 };
        cur.count += 1;
        moveMap.set(key, cur);
      }
    }
    const moves = [...moveMap.values()].sort(
      (x, y) => y.count - x.count || (x.fromBoatId < y.fromBoatId ? -1 : x.fromBoatId > y.fromBoatId ? 1 : x.toBoatId < y.toBoatId ? -1 : 1),
    );
    changes = {
      totalPassengers: manifest.passengers.length,
      changedPassengers: changed,
      changedBlocks: changedBlocks.size,
      cabinsWithChanges: changedCabins.size,
      moves,
      unchangedPassengers: unchanged,
    };
  }

  const stats: SolveStats = {
    elapsedMs: Math.round(performance.now() - started),
    passengers: manifest.passengers.length,
    cabins: manifest.cabins.length,
    blocks: blocks.length,
    boats: activeBoats.length,
    boatsTotal: ship.boats.length,
    stations: ship.stations.length,
    graphNodes: ship.graph.nodes.length,
    graphEdges: ship.graph.edges.length,
    algorithm: `${algorithm}; weighted-local-search moves=${hillMoves}, evaluations=${evaluations}, cost=${Math.round(finalCost)}`,
    hillClimbMoves: hillMoves,
    exactFallbackUsed,
    exactNodes,
    unplacedBlocks: blocks.filter((b) => !place.has(b.id)).length,
  };

  return {
    assignments,
    blockAssignments,
    routes,
    boatLoads,
    violations,
    changes,
    stats,
    complete,
    hillClimbMoves: hillMoves,
    exactFallbackUsed,
    exactNodes,
    algorithm: stats.algorithm,
    finalCost,
  };
}
