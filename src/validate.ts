/**
 * 独立校验器：不相信求解器输出，从原始请求 + 方案重新推导并逐条核对硬约束。
 * 主方案与应急预案方案都用它复核，是交付前的第二道防线（测试也直接调用它）。
 */
import { pathTouchesCrewEmergency, shortestPath, buildSafeGraph } from './graph.js';
import { buildBlocks, normalizeManifest } from './groups.js';
import { resolveOptions } from './eligibility.js';
import type { AllocationRequest, PlanResult, Violation } from './types.js';

/** 校验任意 PlanResult（主分配或应急装载），返回违例列表；空数组即全部通过 */
export function validatePlan(request: AllocationRequest, plan: PlanResult): Violation[] {
  const violations: Violation[] = [];
  const req: AllocationRequest = { ...request, manifest: normalizeManifest(request.manifest) };
  const opts = resolveOptions(req.options);
  const { ship, manifest } = req;

  const nodeIds = new Set(ship.graph.nodes.map((n) => n.id));
  const stationById = new Map(ship.stations.map((s) => [s.id, s]));
  const boatById = new Map(ship.boats.map((b) => [b.id, b]));
  const cabinById = new Map(manifest.cabins.map((c) => [c.id, c]));
  const passengerById = new Map(manifest.passengers.map((p) => [p.id, p]));
  const blocks = buildBlocks(manifest);
  const blockById = new Map(blocks.map((b) => [b.id, b]));

  // 1. 每个乘客恰好一条分配，且引用合法
  const seen = new Set<string>();
  const passengerBoat = new Map<string, string>();
  for (const a of plan.assignments) {
    if (!passengerById.has(a.passengerId)) {
      violations.push({ code: 'UNKNOWN_BOAT', message: `分配引用未知乘客 ${a.passengerId}`, passengerIds: [a.passengerId] });
      continue;
    }
    if (seen.has(a.passengerId)) {
      violations.push({ code: 'PASSENGER_UNASSIGNED', message: `乘客 ${a.passengerId} 存在多条分配`, passengerIds: [a.passengerId] });
    }
    seen.add(a.passengerId);
    passengerBoat.set(a.passengerId, a.boatId);

    const boat = boatById.get(a.boatId);
    if (!boat) {
      violations.push({ code: 'UNKNOWN_BOAT', message: `乘客 ${a.passengerId} 分到未知艇 ${a.boatId}`, boatId: a.boatId, passengerIds: [a.passengerId] });
      continue;
    }
    const station = stationById.get(a.stationId);
    if (!station) {
      violations.push({ code: 'UNKNOWN_STATION', message: `乘客 ${a.passengerId} 的集合站 ${a.stationId} 不存在`, stationId: a.stationId });
    } else if (boat.stationId !== a.stationId) {
      violations.push({
        code: 'STATION_BOAT_MISMATCH',
        message: `乘客 ${a.passengerId}：艇 ${boat.id} 对应站 ${boat.stationId}，分配却写站 ${a.stationId}`,
        boatId: boat.id, stationId: a.stationId, passengerIds: [a.passengerId],
      });
    }
    if (!nodeIds.has(station?.nodeId ?? '')) {
      violations.push({ code: 'UNKNOWN_STATION', message: `集合站 ${a.stationId} 的路线节点缺失`, stationId: a.stationId });
    }
    const p = passengerById.get(a.passengerId)!;
    if (p.cabinId !== a.cabinId) {
      violations.push({ code: 'INPUT_ERROR', message: `乘客 ${a.passengerId} 的舱房 ${p.cabinId} 与分配记录 ${a.cabinId} 不一致`, passengerIds: [a.passengerId] });
    }
    if (a.blockId && blockById.has(a.blockId) && !blockById.get(a.blockId)!.passengerIds.includes(a.passengerId)) {
      violations.push({ code: 'GROUP_SPLIT', message: `乘客 ${a.passengerId} 不属于分配组 ${a.blockId}`, blockId: a.blockId, passengerIds: [a.passengerId] });
    }
  }
  for (const p of manifest.passengers) {
    if (!seen.has(p.id)) {
      violations.push({ code: 'PASSENGER_UNASSIGNED', message: `乘客 ${p.id}（舱 ${p.cabinId}）没有分配结果`, passengerIds: [p.id], cabinId: p.cabinId });
    }
  }

  // 2. 容量（按实际分配人数复核）
  const loaded = new Map<string, number>(ship.boats.map((b) => [b.id, 0]));
  for (const a of plan.assignments) {
    if (boatById.has(a.boatId)) loaded.set(a.boatId, (loaded.get(a.boatId) ?? 0) + 1);
  }
  for (const b of ship.boats) {
    const n = loaded.get(b.id) ?? 0;
    if (n > b.capacity) {
      violations.push({
        code: 'CAPACITY_EXCEEDED',
        message: `艇 ${b.id} 装载 ${n} 人超过额定容量 ${b.capacity}`,
        boatId: b.id,
      });
    }
  }
  // boatLoads 与 assignments 一致性
  for (const bl of plan.boatLoads) {
    const recomputed = loaded.get(bl.boatId) ?? 0;
    if (bl.loaded !== recomputed) {
      violations.push({ code: 'CAPACITY_EXCEEDED', message: `boatLoads.${bl.boatId}.loaded=${bl.loaded} 与分配明细 ${recomputed} 不一致`, boatId: bl.boatId });
    }
  }

  // 3. 分组完整性：每个并查集组必须同艇
  for (const b of blocks) {
    const boats = new Set(b.passengerIds.map((pid) => passengerBoat.get(pid) ?? '__NONE__'));
    if (boats.size > 1) {
      violations.push({
        code: 'GROUP_SPLIT',
        message: `分配组 ${b.id}（${b.size} 人）被拆分：${[...boats].join(', ')}；同舱/同行必须同艇`,
        blockId: b.id, passengerIds: b.passengerIds,
      });
    }
    const ba = plan.blockAssignments.find((x) => x.blockId === b.id);
    if (!ba) {
      violations.push({ code: 'GROUP_SPLIT', message: `分配组 ${b.id} 缺少 blockAssignment`, blockId: b.id });
    } else {
      const assignedBoat = passengerBoat.get(b.passengerIds[0]!);
      if (assignedBoat && ba.boatId !== assignedBoat) {
        violations.push({ code: 'GROUP_SPLIT', message: `组 ${b.id} 的 blockAssignment 艇 ${ba.boatId} 与乘客明细 ${assignedBoat} 不一致`, blockId: b.id });
      }
      if (ba.size !== b.size) {
        violations.push({ code: 'INPUT_ERROR', message: `组 ${b.id} 人数记录 ${ba.size} 与实际 ${b.size} 不一致`, blockId: b.id });
      }
    }
  }
  // blockAssignments 不得引用不存在的组
  for (const ba of plan.blockAssignments) {
    if (!blockById.has(ba.blockId)) {
      violations.push({ code: 'GROUP_SPLIT', message: `blockAssignment 引用未知组 ${ba.blockId}`, blockId: ba.blockId });
    }
  }

  // 4. 无障碍硬约束
  for (const b of blocks) {
    if (b.mobility === 'none') continue;
    const boatId = passengerBoat.get(b.passengerIds[0]!);
    const boat = boatId ? boatById.get(boatId) : undefined;
    const station = boat ? stationById.get(boat.stationId) : undefined;
    if (!boat || !station) continue; // 引用错误已记录
    if (!station.nearElevator || !boat.levelEmbarkation) {
      violations.push({
        code: 'ACCESSIBLE_STATION_REQUIRED',
        message: `行动不便组 ${b.id}（mobility=${b.mobility}）被分到艇 ${boat.id}/站 ${station.id}，但站近电梯=${station.nearElevator}、平地登艇=${boat.levelEmbarkation}`,
        blockId: b.id, boatId: boat.id, stationId: station.id, passengerIds: b.passengerIds,
      });
    }
  }

  // 5. 路线：提供的路径必须真实连通、不碰船员应急通道；且安全图上确有可达路径
  const safeGraph = buildSafeGraph(ship.graph);
  const routeByCabinStation = new Map(plan.routes.map((r) => [`${r.cabinId}=>${r.stationId}`, r]));
  const checkedPairs = new Set<string>();
  for (const a of plan.assignments) {
    const boat = boatById.get(a.boatId);
    if (!boat) continue;
    const station = stationById.get(a.stationId);
    const cabin = cabinById.get(a.cabinId);
    if (!station || !cabin) continue;
    const pairKey = `${a.cabinId}=>${a.stationId}`;
    if (checkedPairs.has(pairKey)) continue;
    checkedPairs.add(pairKey);

    const route = routeByCabinStation.get(pairKey);
    if (!route) {
      violations.push({ code: 'NO_SAFE_ROUTE', message: `缺少舱房 ${a.cabinId} → 站 ${a.stationId} 的路线明细`, cabinId: a.cabinId, stationId: a.stationId });
      continue;
    }
    // 5a. 路径端点与逐边连通性（在原始图上核对）
    if (route.pathNodeIds[0] !== cabin.nodeId || route.pathNodeIds[route.pathNodeIds.length - 1] !== station.nodeId) {
      violations.push({ code: 'NO_SAFE_ROUTE', message: `舱 ${a.cabinId}→${a.stationId} 路径端点不匹配`, cabinId: a.cabinId, stationId: a.stationId });
    }
    const rawEdgeExists = (u: string, v: string): boolean =>
      ship.graph.edges.some((e) => (e.from === u && e.to === v) || (e.directed !== true && e.from === v && e.to === u));
    for (let i = 0; i + 1 < route.pathNodeIds.length; i += 1) {
      if (!rawEdgeExists(route.pathNodeIds[i]!, route.pathNodeIds[i + 1]!)) {
        violations.push({ code: 'NO_SAFE_ROUTE', message: `路径 ${pairKey} 第 ${i} 段 ${route.pathNodeIds[i]}→${route.pathNodeIds[i + 1]} 在图中不存在`, cabinId: a.cabinId });
        break;
      }
    }
    // 5b. 不得触碰船员应急通道
    const touched = pathTouchesCrewEmergency(ship.graph, route.pathNodeIds);
    if (touched.touchedNodes.length > 0 || touched.touchedEdges.length > 0) {
      violations.push({
        code: 'CREW_PASSAGE_ON_ROUTE',
        message: `舱 ${a.cabinId}→${a.stationId} 路线穿过船员应急通道（节点 ${touched.touchedNodes.join(',')} / 边 ${touched.touchedEdges.join(',')}）`,
        cabinId: a.cabinId, stationId: a.stationId,
      });
    }
    // 5c. 安全图上必须存在路径（独立重算）
    const safe = shortestPath(safeGraph, cabin.nodeId, station.nodeId);
    if (!safe) {
      violations.push({ code: 'NO_SAFE_ROUTE', message: `舱 ${a.cabinId} 到站 ${a.stationId} 在剔除船员通道后不可达`, cabinId: a.cabinId, stationId: a.stationId });
    }
    // 5d. 行动不便组的无台阶要求
    const block = blockById.get(a.blockId);
    if (opts.requireStepFreeForMobility && block && block.mobility !== 'none') {
      const sf = shortestPath(safeGraph, cabin.nodeId, station.nodeId, { avoidSteps: true });
      if (!sf) {
        violations.push({ code: 'STEP_FREE_REQUIRED', message: `行动不便组 ${block.id} 的舱 ${a.cabinId}→${a.stationId} 无全程无台阶路线`, cabinId: a.cabinId, stationId: a.stationId, blockId: block.id });
      } else if (!route.stepFree || route.hasSteps) {
        violations.push({ code: 'STEP_FREE_REQUIRED', message: `行动不便组 ${block.id} 的推荐路线含台阶（舱 ${a.cabinId}）`, cabinId: a.cabinId, blockId: block.id });
      }
    }
  }

  return violations;
}

/** 校验完整 Allocation（主方案）——等价于 validatePlan，冗余部分由 allocator 另行组装 */
export function validateAllocation(request: AllocationRequest, allocation: PlanResult): Violation[] {
  return validatePlan(request, allocation);
}
