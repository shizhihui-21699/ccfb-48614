/**
 * 分配服务入口：allocateShip(request) → Allocation。
 *
 * 流程：
 *  输入结构校验（不合法抛 AllocationInputError）
 *   → 主方案求解（含房卡稳定性优化）
 *   → 独立校验主方案全部硬约束
 *   → 一舷失效冗余分析：分别构造“左舷失效 / 右舷失效”的受限船队
 *     （幸存舷生命艇 + 救生筏），用同一求解器真跑一遍全船装载并独立校验
 *   → 汇总 Allocation（ok 要求主方案零违例且两套应急装载均可行）
 */
import { solvePlan } from './solver.js';
import { validatePlan } from './validate.js';
import { normalizeManifest, validateRequest } from './groups.js';
import { resolveOptions } from './eligibility.js';
import type {
  Allocation,
  AllocationRequest,
  AllocateOptions,
  ContingencyPlan,
  RedundancyReport,
  Ship,
  Violation,
} from './types.js';
import { AllocationInputError } from './types.js';

/** 构造某一舷失效场景下的受限船舶 */
export function scopeShipForSideLoss(ship: Ship, lostSide: 'port' | 'starboard'): Ship {
  const survivingSide = lostSide === 'port' ? 'starboard' : 'port';
  const raftScope = ship.contingencyRaftScope ?? 'all';
  const boats = ship.boats.filter((b) => {
    if (b.side === survivingSide) return true; // 幸存舷的艇与筏都在
    if (b.kind === 'liferaft' && raftScope === 'all') return true; // 全部救生筏作为储备
    return false;
  });
  return { ...ship, boats };
}

/** 去掉旧艇号锚点的应急用名单（应急预案只看安全装载，不考虑房卡稳定） */
function emergencyManifest(request: AllocationRequest) {
  const normalized = normalizeManifest(request.manifest);
  return {
    ...normalized,
    previousAllocation: undefined,
    passengers: normalized.passengers.map((p) => ({
      ...p,
      previousBoatId: undefined,
      previousStationId: undefined,
    })),
  };
}

function analyzeContingency(
  request: AllocationRequest,
  lostSide: 'port' | 'starboard',
  required: number,
): ContingencyPlan {
  const survivingSide = lostSide === 'port' ? 'starboard' : 'port';
  const scopedShip = scopeShipForSideLoss(request.ship, lostSide);
  const scopedRequest: AllocationRequest = {
    ship: scopedShip,
    manifest: emergencyManifest(request),
    // 应急装载使用受限船队中的全部艇与筏，且不做房卡稳定性优化
    options: { ...resolveOptions(request.options), optimizeStability: false, allowedKinds: undefined },
  };

  const solved = solvePlan(scopedRequest);
  const violations = validatePlan(scopedRequest, solved);

  const capacity = scopedShip.boats.reduce((sum, b) => sum + b.capacity, 0);
  const capacityCheckPassed = capacity >= required;
  const feasible = violations.length === 0 && solved.complete && capacityCheckPassed;

  if (!capacityCheckPassed) {
    violations.push({
      code: 'REDUNDANCY_CAPACITY',
      message: `${lostSide === 'port' ? '左' : '右'}舷失效后，${survivingSide === 'port' ? '左' : '右'}舷艇+救生筏总运力 ${capacity} < 全船 ${required} 人`,
    });
  }
  if (!feasible && violations.every((v) => v.code !== 'REDUNDANCY_CAPACITY')) {
    violations.push({
      code: 'REDUNDANCY_PLAN_FAILED',
      message: `${lostSide === 'port' ? '左' : '右'}舷失效应急装载无解：${solved.stats.unplacedBlocks ?? 0} 个分配组未安置，详见违例列表`,
    });
  }

  return {
    scenario: lostSide === 'port' ? 'port-lost' : 'starboard-lost',
    lostSide,
    survivingSide,
    assetBoatIds: scopedShip.boats.map((b) => b.id),
    capacity,
    required,
    capacityCheckPassed,
    feasible,
    assignments: solved.assignments,
    blockAssignments: solved.blockAssignments,
    routes: solved.routes,
    boatLoads: solved.boatLoads,
    violations,
    stats: solved.stats,
  };
}

/** 分配服务主入口 */
export function allocateShip(request: AllocationRequest): Allocation {
  const issues = validateRequest(request);
  if (issues.length > 0) throw new AllocationInputError(issues);

  const options = resolveOptions(request.options);
  // 主方案默认只把乘客分到救生艇；救生筏是一舷失效时的储备运力（见冗余分析）。
  // 若该船根本没有救生艇（全筏船），则主方案也允许使用筏；调用方可用 allowedKinds 覆盖。
  const hasLifeboat = request.ship.boats.some((b) => b.kind === 'lifeboat');
  const primaryOptions: AllocateOptions = {
    ...options,
    allowedKinds: options.allowedKinds ?? (hasLifeboat ? ['lifeboat'] : ['lifeboat', 'liferaft']),
  };
  const normalizedRequest: AllocationRequest = {
    ...request,
    manifest: normalizeManifest(request.manifest),
    options: primaryOptions,
  };

  // 主方案
  const primary = solvePlan(normalizedRequest);
  const primaryViolations = validatePlan(normalizedRequest, primary);

  // 冗余运力算术（按题意：一舷生命艇 + 全部救生筏）
  const required = normalizedRequest.manifest.passengers.length;
  const portLifeboatCapacity = request.ship.boats
    .filter((b) => b.kind === 'lifeboat' && b.side === 'port')
    .reduce((s, b) => s + b.capacity, 0);
  const starboardLifeboatCapacity = request.ship.boats
    .filter((b) => b.kind === 'lifeboat' && b.side === 'starboard')
    .reduce((s, b) => s + b.capacity, 0);
  const raftCapacity = request.ship.boats
    .filter((b) => b.kind === 'liferaft')
    .reduce((s, b) => s + b.capacity, 0);

  const portLost = analyzeContingency(normalizedRequest, 'port', required);
  const starboardLost = analyzeContingency(normalizedRequest, 'starboard', required);
  const redundancy: RedundancyReport = {
    required,
    portLifeboatCapacity,
    starboardLifeboatCapacity,
    raftCapacity,
    portLost,
    starboardLost,
    ok: portLost.feasible && starboardLost.feasible,
  };

  const violations: Violation[] = [...primaryViolations];
  if (!redundancy.ok) {
    for (const plan of [portLost, starboardLost]) {
      if (!plan.feasible) {
        for (const v of plan.violations) {
          if (v.code === 'REDUNDANCY_CAPACITY' || v.code === 'REDUNDANCY_PLAN_FAILED') violations.push(v);
        }
      }
    }
  }

  const ok = violations.length === 0 && primary.complete && redundancy.ok;

  return {
    version: 1,
    voyageId: normalizedRequest.manifest.voyageId,
    createdAt: new Date().toISOString(),
    assignments: primary.assignments,
    blockAssignments: primary.blockAssignments,
    routes: primary.routes,
    boatLoads: primary.boatLoads,
    violations,
    ok,
    changes: primary.changes,
    redundancy,
    stats: primary.stats,
  };
}
