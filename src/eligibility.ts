/**
 * 块 × 艇 适任性与代价预计算。
 *
 * 对每个分配组 B 和每艘艇/筏 V，判定：
 *  - size(B) <= capacity(V)（静态容量，动态剩余容量由求解器在装载时检查）；
 *  - 路线：B 内每个舱房门到 V 对应集合站在安全图上可达（不穿船员通道）；
 *  - 无障碍：B 含行动不便乘客时，站 nearElevator 且艇 levelEmbarkation；
 *    若开启 requireStepFreeForMobility，还要求每个相关舱房存在无台阶路线；
 *  - 代价 walkCost = 组内各舱路线代价的最大值（瓶颈：整组以走得最远的舱为准集结），
 *    无障碍组使用无台阶代价。
 *
 * 性能：每个集合站只跑两次全图 Dijkstra（普通 / 避台阶），之后所有舱房 O(1) 查距离、
 * O(path) 重建路径，避免“舱×艇”重复最短路（同站多艇共享）。
 */
import {
  buildSafeGraph,
  dijkstra,
  pathFromDijkstra,
  type DijkstraResult,
  type SafeGraph,
} from './graph.js';
import type {
  AllocateOptions,
  Boat,
  BoatKind,
  Cabin,
  MusterStation,
  RouteGraph,
} from './types.js';
import type { Block } from './groups.js';

export interface CabinWalk {
  cabinId: string;
  distance: number;
  stepFree: boolean;
  /** 舱门 → 集合站方向的节点路径 */
  path: string[];
  usesElevator: boolean;
  hasSteps: boolean;
}

export interface BlockBoatOption {
  blockId: string;
  boatId: string;
  stationId: string;
  /** 静态适任（不含动态剩余容量） */
  eligible: boolean;
  /** 不适任原因（eligible=false 时） */
  reasons: string[];
  /** 优化用步行代价（米当量，越大越差）；不可达为 Infinity */
  walkCost: number;
  /** 组内各舱路线明细 */
  walks: CabinWalk[];
  /** 该艇是否满足无障碍硬条件 */
  accessibleOk: boolean;
  /** 静态容量是否装得下整组 */
  sizeFits: boolean;
}

export interface EligibilityIndex {
  graph: SafeGraph;
  cabinById: Map<string, Cabin>;
  stationById: Map<string, MusterStation>;
  boatById: Map<string, Boat>;
  /** blockId -> (boatId -> option) */
  options: Map<string, Map<string, BlockBoatOption>>;
  /** blockId -> 适任艇 ID 列表（按 walkCost 升序、boatId 字典序） */
  eligibleBoats: Map<string, string[]>;
}

export type ResolvedOptions = Required<
  Pick<
    AllocateOptions,
    | 'requireStepFreeForMobility'
    | 'maxSearchPasses'
    | 'evaluationBudget'
    | 'exactNodeBudget'
    | 'computeRoutes'
    | 'optimizeStability'
    | 'stabilityWeight'
    | 'balanceWeight'
  >
> &
  AllocateOptions;

export const DEFAULT_OPTIONS: ResolvedOptions = {
  requireStepFreeForMobility: true,
  maxSearchPasses: 80,
  evaluationBudget: 1_500_000,
  exactNodeBudget: 200_000,
  computeRoutes: true,
  optimizeStability: true,
  stabilityWeight: 1_000_000,
  balanceWeight: 2,
};

export function resolveOptions(opts?: AllocateOptions): ResolvedOptions {
  return { ...DEFAULT_OPTIONS, ...(opts ?? {}) };
}

interface StationDistance {
  normal: DijkstraResult;
  stepFree: DijkstraResult;
}

export function buildEligibility(
  routeGraph: RouteGraph,
  cabins: Cabin[],
  stations: MusterStation[],
  boats: Boat[],
  blocks: Block[],
  options: { requireStepFreeForMobility: boolean; allowedKinds?: BoatKind[] },
): EligibilityIndex {
  const graph = buildSafeGraph(routeGraph);
  const cabinById = new Map(cabins.map((c) => [c.id, c]));
  const stationById = new Map(stations.map((s) => [s.id, s]));
  const boatById = new Map(boats.map((b) => [b.id, b]));

  const activeBoats = options.allowedKinds ? boats.filter((b) => options.allowedKinds!.includes(b.kind)) : boats;

  // 每站两份全图距离索引
  const stationDist = new Map<string, StationDistance>();
  for (const s of stations) {
    stationDist.set(s.id, {
      normal: dijkstra(graph, s.nodeId),
      stepFree: dijkstra(graph, s.nodeId, { avoidSteps: true }),
    });
  }

  /** 取 舱门 → 站 的路线（索引以站为源，重建后反转方向） */
  const walkCabinToStation = (
    station: MusterStation,
    cabinNodeId: string,
    wantStepFree: boolean,
  ): CabinWalk | null => {
    const sd = stationDist.get(station.id)!;
    const res = wantStepFree ? sd.stepFree : sd.normal;
    const p = pathFromDijkstra(res, station.nodeId, cabinNodeId);
    if (!p) return null;
    return {
      cabinId: '', // 由调用方填
      distance: p.distance,
      stepFree: wantStepFree,
      path: [...p.path].reverse(), // 站→舱 反转为 舱→站
      usesElevator: p.usesElevator,
      hasSteps: p.hasSteps,
    };
  };

  const optionsByBlock = new Map<string, Map<string, BlockBoatOption>>();
  const eligibleBoats = new Map<string, string[]>();

  for (const block of blocks) {
    const perBoat = new Map<string, BlockBoatOption>();
    const eligibleList: string[] = [];
    const needsAccess = block.mobility !== 'none';

    for (const boat of activeBoats) {
      const station = stationById.get(boat.stationId);
      const reasons: string[] = [];
      if (!station) {
        const opt: BlockBoatOption = {
          blockId: block.id, boatId: boat.id, stationId: boat.stationId,
          eligible: false, reasons, walkCost: Infinity, walks: [],
          accessibleOk: false, sizeFits: block.size <= boat.capacity,
        };
        perBoat.set(boat.id, opt);
        continue;
      }

      const sizeFits = block.size <= boat.capacity;
      if (!sizeFits) reasons.push(`组 ${block.size} 人超过艇容量 ${boat.capacity}`);

      // 无障碍硬条件（任务书明文）：站靠电梯 + 艇可平地登艇
      const accessibleOk = !needsAccess || (station.nearElevator && boat.levelEmbarkation);
      if (needsAccess && !accessibleOk) {
        reasons.push(
          `组含${block.mobility === 'wheelchair' ? '轮椅' : '行动不便'}乘客，` +
            `站 ${station.id}${station.nearElevator ? '' : '不紧邻电梯'}、艇 ${boat.id}` +
            `${boat.levelEmbarkation ? '' : '不能平地登艇'}`,
        );
      }

      // 逐舱计算安全路线
      const walks: CabinWalk[] = [];
      let walkCost = 0;
      let routeAllOk = true;
      let stepFreeAllOk = true;
      for (const cabinId of block.cabinIds) {
        const cabin = cabinById.get(cabinId);
        if (!cabin) {
          reasons.push(`舱房 ${cabinId} 不在名单中`);
          routeAllOk = false;
          continue;
        }
        const wantStepFree = needsAccess && options.requireStepFreeForMobility;
        let w = walkCabinToStation(station, cabin.nodeId, wantStepFree);
        if (!w) {
          // 无台阶不可达时再试普通安全路线以给出诊断
          const normal = walkCabinToStation(station, cabin.nodeId, false);
          if (!normal) {
            reasons.push(`舱房 ${cabinId} 到集合站 ${station.id} 无不经船员通道的安全路线`);
            routeAllOk = false;
          } else if (wantStepFree) {
            reasons.push(`舱房 ${cabinId} 到无障碍站 ${station.id} 无全程无台阶路线`);
            stepFreeAllOk = false;
            w = normal; // 记录普通路线用于诊断，但该艇最终不适任
          }
          if (!w) continue;
        }
        w.cabinId = cabinId;
        walks.push(w);
        if (w.distance > walkCost) walkCost = w.distance;
      }
      if (!routeAllOk) reasons.push('存在不可达舱房');
      if (!stepFreeAllOk) reasons.push('无台阶路线不满足');

      const eligible = sizeFits && accessibleOk && routeAllOk && stepFreeAllOk;
      const opt: BlockBoatOption = {
        blockId: block.id,
        boatId: boat.id,
        stationId: station.id,
        eligible,
        reasons,
        walkCost: eligible ? walkCost : Infinity,
        walks,
        accessibleOk,
        sizeFits,
      };
      perBoat.set(boat.id, opt);
      if (eligible) eligibleList.push(boat.id);
    }

    eligibleList.sort((a, b) => {
      const oa = perBoat.get(a)!;
      const ob = perBoat.get(b)!;
      if (oa.walkCost !== ob.walkCost) return oa.walkCost - ob.walkCost;
      return a < b ? -1 : a > b ? 1 : 0;
    });
    optionsByBlock.set(block.id, perBoat);
    eligibleBoats.set(block.id, eligibleList);
  }

  return { graph, cabinById, stationById, boatById, options: optionsByBlock, eligibleBoats };
}

/** 取某块在某艇上的适任选项（该艇被 allowedKinds 过滤或缺失时返回全否对象） */
export function getOption(index: EligibilityIndex, blockId: string, boatId: string): BlockBoatOption {
  return index.options.get(blockId)?.get(boatId) ?? {
    blockId, boatId, stationId: '', eligible: false, reasons: ['该艇不在本次求解的可用艇种范围内'],
    walkCost: Infinity, walks: [], accessibleOk: false, sizeFits: false,
  };
}
