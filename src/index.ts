/**
 * cruise-muster-allocator 公共 API。
 *
 * 典型用法：
 * ```ts
 * import { allocateShip, createSampleScenario } from './index.js';
 * const { request } = createSampleScenario();
 * const allocation = allocateShip(request);
 * console.log(allocation.ok, allocation.stats);
 * ```
 */
export * from './types.js';
export { allocateShip, scopeShipForSideLoss } from './allocator.js';
export { solvePlan } from './solver.js';
export { validatePlan, validateAllocation } from './validate.js';
export { buildSafeGraph, shortestPath, dijkstra, pathFromDijkstra, pathTouchesCrewEmergency } from './graph.js';
export type { SafeGraph, PathResult, DijkstraResult, GraphEdge } from './graph.js';
export { buildBlocks, normalizeManifest, validateRequest } from './groups.js';
export type { Block } from './groups.js';
export { buildEligibility, resolveOptions } from './eligibility.js';
export type { EligibilityIndex, BlockBoatOption, CabinWalk } from './eligibility.js';
export { createSampleScenario, createReplanRequest, buildSample, mulberry32, STATION_SPECS } from './sample.js';
export type { SampleScenario, SampleMeta, ReplanMeta, BuiltSample } from './sample.js';
export { formatSummary, writeAllocationOutputs } from './report.js';
