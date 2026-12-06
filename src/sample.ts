/**
 * 样例船生成器（确定性，无随机源之外的不确定性）。
 *
 * “海岚号”样例船：
 *  - 甲板 D2（船员甲板，含船员应急通道网络）~ D9（艇甲板/集合甲板），共 8 层；
 *  - 客舱甲板 D3–D8 每层 120 间，共 720 间舱房，约 2000 名乘客（含儿童与行动不便者）；
 *  - 每层一条 400m 主走廊（21 个节点、20 段），4 部电梯 + 4 部楼梯 + 1 部船员应急梯；
 *  - D9 上 6 个集合站（左右舷各 3），其中 MS-P1 / MS-S3 紧邻电梯且对应艇可平地登艇（无障碍站）；
 *  - 12 艘救生艇（每站 2 艘，左右舷运力各 1310）+ 12 只救生筏（每站 2 只，各 110 人，总 1320）；
 *  - 50 组跨舱同行关系（分别用 companionGroupId / 关系边 / familyId 三种输入方式表达）。
 *
 * 冗余算术（默认参数、种子 20261207）：
 *  全船约 2000 人；单舷救生艇 1310 + 全部筏 1320 = 2630 ≥ 全船，两套应急装载均可解。
 */
import type {
  Allocation,
  AllocationRequest,
  Boat,
  Cabin,
  CompanionRelation,
  Deck,
  Manifest,
  MusterStation,
  Passenger,
  RouteEdge,
  RouteGraph,
  RouteNode,
  Ship,
} from './types.js';

/** 确定性伪随机数（mulberry32） */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SURNAMES = ['王', '李', '张', '刘', '陈', '杨', '赵', '黄', '周', '吴', '徐', '孙', '胡', '朱', '高', '林', '何', '郭', '马', '罗'];
const GIVEN = ['伟', '芳', '娜', '敏', '静', '磊', '军', '洋', '勇', '艳', '杰', '娟', '涛', '明', '超', '霞', '平', '刚', '桂英', '子涵', '梓萱', '雨泽', '欣怡', '浩然', '诗涵', '一诺', '依诺', '沐宸', '若曦', '建国'];

function makeName(rng: () => number): string {
  return SURNAMES[Math.floor(rng() * SURNAMES.length)]! + GIVEN[Math.floor(rng() * GIVEN.length)]!;
}

export interface StationSpec {
  id: string;
  name: string;
  x: number;
  y: number;
  side: 'port' | 'starboard';
  nearElevator: boolean;
  elevatorId?: string;
  lifeboatCaps: [number, number];
  lifeboatLevel: boolean;
}

/** 6 个集合站规格（坐标与走廊网格对齐到 20m 节点；4 个站紧邻电梯且可平地登艇） */
export const STATION_SPECS: StationSpec[] = [
  { id: 'MS-P1', name: '左舷1号集合站（近1号电梯·无障碍平地登艇）', x: 40, y: -18, side: 'port', nearElevator: true, elevatorId: 'EL1', lifeboatCaps: [240, 220], lifeboatLevel: true },
  { id: 'MS-P2', name: '左舷2号集合站（近2号电梯·无障碍平地登艇）', x: 160, y: -18, side: 'port', nearElevator: true, elevatorId: 'EL2', lifeboatCaps: [220, 200], lifeboatLevel: true },
  { id: 'MS-P3', name: '左舷3号集合站（近3号电梯·无障碍平地登艇）', x: 280, y: -18, side: 'port', nearElevator: true, elevatorId: 'EL3', lifeboatCaps: [210, 220], lifeboatLevel: true },
  { id: 'MS-S1', name: '右舷1号集合站（近1号楼梯）', x: 80, y: 18, side: 'starboard', nearElevator: false, lifeboatCaps: [220, 210], lifeboatLevel: false },
  { id: 'MS-S2', name: '右舷2号集合站（近3号楼梯）', x: 240, y: 18, side: 'starboard', nearElevator: false, lifeboatCaps: [200, 220], lifeboatLevel: false },
  { id: 'MS-S3', name: '右舷3号集合站（近4号电梯·无障碍平地登艇）', x: 360, y: 18, side: 'starboard', nearElevator: true, elevatorId: 'EL4', lifeboatCaps: [240, 220], lifeboatLevel: true },
];

interface ShaftSpec {
  id: string;
  kind: 'elevator' | 'stair' | 'crew-stair';
  x: number;
  spineIndex: number;
}

const SHAFTS: ShaftSpec[] = [
  { id: 'EL1', kind: 'elevator', x: 40, spineIndex: 2 },
  { id: 'ST1', kind: 'stair', x: 20, spineIndex: 1 },
  { id: 'EL2', kind: 'elevator', x: 160, spineIndex: 8 },
  { id: 'ST2', kind: 'stair', x: 120, spineIndex: 6 },
  { id: 'CR1', kind: 'crew-stair', x: 200, spineIndex: 10 },
  { id: 'ST3', kind: 'stair', x: 240, spineIndex: 12 },
  { id: 'EL3', kind: 'elevator', x: 280, spineIndex: 14 },
  { id: 'ST4', kind: 'stair', x: 380, spineIndex: 19 },
  { id: 'EL4', kind: 'elevator', x: 360, spineIndex: 18 },
];

const DECK_IDS = ['D2', 'D3', 'D4', 'D5', 'D6', 'D7', 'D8', 'D9'];
const CABIN_DECKS = ['D3', 'D4', 'D5', 'D6', 'D7', 'D8'];
const DECK_NAMES: Record<string, string> = {
  D2: '船员/服务甲板',
  D3: '3层客舱',
  D4: '4层客舱',
  D5: '5层客舱',
  D6: '6层客舱',
  D7: '7层客舱',
  D8: '8层客舱',
  D9: '艇甲板·集合站',
};

export interface BuiltSample {
  ship: Ship;
  cabins: Cabin[];
  passengers: Passenger[];
  companionRelations: CompanionRelation[];
  cabinPassengers: Map<string, Passenger[]>;
}

/** 生成一间舱房的乘客（2~4 人，含儿童/行动不便概率） */
function generateCabinPassengers(
  cabin: Cabin,
  seq: number,
  rng: () => number,
  idPrefix: string,
): Passenger[] {
  const roll = rng();
  const people: { age: number; child: boolean; mobility: Passenger['mobility'] }[] = [];
  const adultMobility = (): Passenger['mobility'] => {
    const u = rng();
    if (u < 0.012) return 'wheelchair';
    if (u < 0.06) return 'reduced-mobility';
    return 'none';
  };
  const adult = (ageMin: number, ageMax: number): { age: number; child: boolean; mobility: Passenger['mobility'] } => ({
    age: ageMin + Math.floor(rng() * (ageMax - ageMin)),
    child: false,
    mobility: adultMobility(),
  });
  const child = (): { age: number; child: boolean; mobility: Passenger['mobility'] } => ({
    age: 2 + Math.floor(rng() * 10),
    child: true,
    mobility: 'none',
  });

  if (roll < 0.06) {
    people.push(adult(21, 72)); // 独行乘客
  } else if (roll < 0.40) {
    people.push(adult(22, 68), adult(20, 65)); // 双人舱
  } else if (roll < 0.70) {
    people.push(adult(28, 55), adult(26, 52), child()); // 2大1小
  } else if (roll < 0.92) {
    people.push(adult(30, 58), adult(28, 55), child(), child()); // 2大2小家庭舱
  } else {
    people.push(adult(45, 70), adult(42, 68), adult(60, 82)); // 三代同行三人间
  }

  return people.map((p, k) => ({
    id: `${idPrefix}-P${seq}-${k + 1}`,
    name: makeName(rng),
    cabinId: cabin.id,
    age: p.age,
    isChild: p.child,
    mobility: p.mobility,
  }));
}

/** 构建样例船（图 + 设施 + 名单 + 同行关系） */
export function buildSample(cabinsPerDeck = 120, seed = 20261207): BuiltSample {
  const rng = mulberry32(seed);
  const decks: Deck[] = DECK_IDS.map((id, i) => ({ id, name: DECK_NAMES[id]!, level: 2 + i }));

  const nodes: RouteNode[] = [];
  const edges: RouteEdge[] = [];
  const nodeIds = new Set<string>();
  const addNode = (n: RouteNode): void => {
    if (nodeIds.has(n.id)) throw new Error(`重复节点 ${n.id}`);
    nodeIds.add(n.id);
    nodes.push(n);
  };
  const addEdge = (e: RouteEdge): void => {
    edges.push(e);
  };

  // 1) 每层主走廊脊柱 + 竖井节点与连接 + 垂直交通
  for (const deckId of DECK_IDS) {
    // 走廊脊柱 21 节点（x=0..400，步长 20）
    for (let i = 0; i <= 20; i += 1) {
      addNode({ id: `SPINE-${deckId}-${i}`, deckId, kind: 'corridor', x: i * 20, y: 0, name: `${DECK_NAMES[deckId]}走廊${i}` });
    }
    for (let i = 0; i < 20; i += 1) {
      addEdge({ from: `SPINE-${deckId}-${i}`, to: `SPINE-${deckId}-${i + 1}`, length: 20 });
    }
    // 竖井节点 + 与走廊的连接
    for (const shaft of SHAFTS) {
      const isCrew = shaft.kind === 'crew-stair';
      // 船员应急梯只在 D2..D9 都有；公共竖井在客舱层与艇甲板（D3..D9）
      if (!isCrew && deckId === 'D2') continue;
      const nid = `SHAFT-${shaft.id}-${deckId}`;
      addNode({
        id: nid,
        deckId,
        kind: shaft.kind === 'elevator' ? 'elevator' : isCrew ? 'crew-stair' : 'stair',
        x: shaft.x,
        y: 0,
        crewEmergency: isCrew,
        name: `${shaft.id} ${shaft.kind === 'elevator' ? '电梯' : isCrew ? '船员应急梯' : '楼梯'}`,
      });
      addEdge({ from: nid, to: `SPINE-${deckId}-${shaft.spineIndex}`, length: 3 });
    }
  }

  // 垂直交通边（相邻甲板）
  const orderedLevels = DECK_IDS; // 已按 level 升序
  for (let di = 0; di + 1 < orderedLevels.length; di += 1) {
    const lower = orderedLevels[di]!;
    const upper = orderedLevels[di + 1]!;
    for (const shaft of SHAFTS) {
      const isCrew = shaft.kind === 'crew-stair';
      if (!isCrew && lower === 'D2') continue; // 公共竖井不到 D2
      const a = `SHAFT-${shaft.id}-${lower}`;
      const b = `SHAFT-${shaft.id}-${upper}`;
      if (!nodeIds.has(a) || !nodeIds.has(b)) continue;
      if (shaft.kind === 'elevator') {
        addEdge({ from: a, to: b, length: 7, isElevator: true });
      } else if (isCrew) {
        addEdge({ from: a, to: b, length: 12, hasSteps: true, crewEmergency: true });
      } else {
        addEdge({ from: a, to: b, length: 14, hasSteps: true });
      }
    }
  }

  // 2) D2 船员应急通道网络（乘客禁入；与 CR1 船员梯相连）
  addNode({ id: 'CREW-CORR-A', deckId: 'D2', kind: 'crew-passage', x: 120, y: 34, crewEmergency: true, name: '船员应急通道A' });
  addNode({ id: 'CREW-CORR-B', deckId: 'D2', kind: 'crew-passage', x: 280, y: 34, crewEmergency: true, name: '船员应急通道B' });
  addEdge({ from: 'CREW-CORR-A', to: 'CREW-CORR-B', length: 160, crewEmergency: true });
  addEdge({ from: 'SHAFT-CR1-D2', to: 'CREW-CORR-A', length: 40, crewEmergency: true });
  addEdge({ from: 'SHAFT-CR1-D2', to: 'CREW-CORR-B', length: 90, crewEmergency: true });

  // 3) 集合站节点 + 连接
  const stations: MusterStation[] = [];
  for (const spec of STATION_SPECS) {
    addNode({ id: spec.id, deckId: 'D9', kind: 'muster', x: spec.x, y: spec.y, name: spec.name });
    const spineIndex = Math.round(spec.x / 20);
    addEdge({ from: spec.id, to: `SPINE-D9-${spineIndex}`, length: 12 });
    if (spec.nearElevator && spec.elevatorId) {
      addEdge({ from: spec.id, to: `SHAFT-${spec.elevatorId}-D9`, length: 6 });
    }
    stations.push({
      id: spec.id,
      name: spec.name,
      deckId: 'D9',
      nodeId: spec.id,
      nearElevator: spec.nearElevator,
      elevatorNodeIds: spec.elevatorId ? [`SHAFT-${spec.elevatorId}-D9`] : [],
    });
  }

  // 4) 救生艇与救生筏（含登艇点节点与连接）
  const boats: Boat[] = [];
  let lbSeq = 0;
  let rfSeq = 0;
  for (const spec of STATION_SPECS) {
    for (let k = 0; k < 2; k += 1) {
      lbSeq += 1;
      const id = `LB-${String(lbSeq).padStart(2, '0')}`;
      const cap = spec.lifeboatCaps[k]!;
      const embarkId = `EMB-${id}`;
      const ey = spec.y + (spec.y < 0 ? -10 : 10);
      addNode({ id: embarkId, deckId: 'D9', kind: 'embarkation', x: spec.x + (k === 0 ? -6 : 6), y: ey, name: `${id} 登艇点` });
      addEdge({ from: spec.id, to: embarkId, length: 6 });
      boats.push({
        id,
        label: `${spec.id} 救生艇 ${lbSeq}`,
        kind: 'lifeboat',
        side: spec.side,
        deckId: 'D9',
        capacity: cap,
        stationId: spec.id,
        embarkNodeId: embarkId,
        levelEmbarkation: spec.lifeboatLevel,
      });
    }
    for (let k = 0; k < 2; k += 1) {
      rfSeq += 1;
      const id = `RF-${String(rfSeq).padStart(2, '0')}`;
      const embarkId = `EMB-${id}`;
      const ey = spec.y + (spec.y < 0 ? -22 : 22);
      addNode({ id: embarkId, deckId: 'D9', kind: 'embarkation', x: spec.x + (k === 0 ? -14 : 14), y: ey, name: `${id} 筏登乘点` });
      addEdge({ from: spec.id, to: embarkId, length: 9 });
      boats.push({
        id,
        label: `${spec.id} 救生筏 ${rfSeq}`,
        kind: 'liferaft',
        side: spec.side,
        deckId: 'D9',
        capacity: 110,
        stationId: spec.id,
        embarkNodeId: embarkId,
        // 仅无障碍站上的筏配平接登筏平台
        levelEmbarkation: spec.lifeboatLevel,
      });
    }
  }

  // 5) 舱房与乘客
  const cabins: Cabin[] = [];
  const passengers: Passenger[] = [];
  const cabinPassengers = new Map<string, Passenger[]>();
  for (const deckId of CABIN_DECKS) {
    const level = decks.find((d) => d.id === deckId)!.level;
    for (let c = 1; c <= cabinsPerDeck; c += 1) {
      const cabinId = `C-${deckId}-${String(c).padStart(3, '0')}`;
      // 确定性铺开的舱门位置（步长 37 与 384 互质，近似均匀）
      const x = 8 + ((c * 37 + seed) % 384);
      const y = c % 2 === 0 ? 9 : -9;
      const spineIndex = Math.max(0, Math.min(20, Math.round(x / 20)));
      const doorNode = `DOOR-${cabinId}`;
      addNode({ id: doorNode, deckId, kind: 'cabin-door', x, y, name: `舱房 ${level}${String(c).padStart(2, '0')} 舱门` });
      addEdge({ from: doorNode, to: `SPINE-${deckId}-${spineIndex}`, length: 6 });
      const categoryRoll = rng();
      const category: Cabin['category'] =
        categoryRoll < 0.12 ? 'suite' : categoryRoll < 0.4 ? 'balcony' : categoryRoll < 0.62 ? 'family' : categoryRoll < 0.8 ? 'oceanview' : 'inside';
      const cabin: Cabin = {
        id: cabinId,
        number: `${level}${String(c).padStart(2, '0')}`,
        deckId,
        nodeId: doorNode,
        category,
      };
      cabins.push(cabin);
      const occ = generateCabinPassengers(cabin, c, rng, cabinId);
      cabinPassengers.set(cabinId, occ);
      passengers.push(...occ);
    }
  }

  // 6) 跨舱同行关系：50 对，三种表达各约 1/3
  const companionRelations: CompanionRelation[] = [];
  const totalCabins = cabins.length;
  for (let k = 0; k < 50; k += 1) {
    const aIdx = (k * 29 + 5) % totalCabins;
    const bIdx = (k * 29 + 137) % totalCabins;
    if (bIdx === aIdx) continue;
    const ca = cabins[aIdx]!;
    const cb = cabins[bIdx]!;
    const pa = cabinPassengers.get(ca.id)![0]!;
    const pb = cabinPassengers.get(cb.id)![0]!;
    const mode = k % 3;
    if (mode === 0) {
      const gid = `CG-${String(k + 1).padStart(2, '0')}`;
      pa.companionGroupId = gid;
      pb.companionGroupId = gid;
    } else if (mode === 1) {
      companionRelations.push({ passengerA: pa.id, passengerB: pb.id, type: 'family' });
    } else {
      const fid = `FAM-X${String(k + 1).padStart(2, '0')}`;
      pa.familyId = fid;
      pb.familyId = fid;
    }
  }

  const graph: RouteGraph = { nodes, edges };
  const ship: Ship = {
    name: '海岚号 MS Hailan',
    decks,
    graph,
    stations,
    boats,
    contingencyRaftScope: 'all',
  };

  return { ship, cabins, passengers, companionRelations, cabinPassengers };
}

export interface SampleMeta {
  seed: number;
  cabinsPerDeck: number;
  cabinCount: number;
  passengerCount: number;
  lifeboatCount: number;
  raftCount: number;
  lifeboatCapacity: number;
  raftCapacity: number;
  portLifeboatCapacity: number;
  starboardLifeboatCapacity: number;
  mobilityPassengers: number;
  children: number;
  crossCabinRelations: number;
}

export interface SampleScenario {
  request: AllocationRequest;
  built: BuiltSample;
  meta: SampleMeta;
}

/** 生成完整样例请求（默认 720 舱 / 约 2000 人） */
export function createSampleScenario(opts?: { cabinsPerDeck?: number; seed?: number }): SampleScenario {
  const cabinsPerDeck = opts?.cabinsPerDeck ?? 120;
  const seed = opts?.seed ?? 20261207;
  const built = buildSample(cabinsPerDeck, seed);
  const manifest: Manifest = {
    voyageId: 'HL-20261207-V1',
    cabins: built.cabins,
    passengers: built.passengers,
    companionRelations: built.companionRelations,
    childAgeThreshold: 12,
  };
  const request: AllocationRequest = {
    ship: built.ship,
    manifest,
    options: {
      requireStepFreeForMobility: true,
      maxSearchPasses: 80,
      evaluationBudget: 1_500_000,
      exactNodeBudget: 200_000,
      computeRoutes: true,
      optimizeStability: true,
      stabilityWeight: 1_000_000,
      balanceWeight: 2,
    },
  };
  const lifeboats = built.ship.boats.filter((b) => b.kind === 'lifeboat');
  const rafts = built.ship.boats.filter((b) => b.kind === 'liferaft');
  const meta: SampleMeta = {
    seed,
    cabinsPerDeck,
    cabinCount: built.cabins.length,
    passengerCount: built.passengers.length,
    lifeboatCount: lifeboats.length,
    raftCount: rafts.length,
    lifeboatCapacity: lifeboats.reduce((s, b) => s + b.capacity, 0),
    raftCapacity: rafts.reduce((s, b) => s + b.capacity, 0),
    portLifeboatCapacity: lifeboats.filter((b) => b.side === 'port').reduce((s, b) => s + b.capacity, 0),
    starboardLifeboatCapacity: lifeboats.filter((b) => b.side === 'starboard').reduce((s, b) => s + b.capacity, 0),
    mobilityPassengers: built.passengers.filter((p) => p.mobility && p.mobility !== 'none').length,
    children: built.passengers.filter((p) => p.isChild).length,
    crossCabinRelations: 50,
  };
  return { request, built, meta };
}

export interface ReplanMeta {
  seed: number;
  disembarkedCabins: number;
  disembarkedPassengers: number;
  partialDisembarkCabins: number;
  newPassengers: number;
  joinedPassengers: number;
  addedMobility: number;
  addedChildren: number;
  /** 因新增行动不便成员而必须改艇的舱房（原房卡艇非无障碍） */
  mobilityJoinCabins: string[];
}

/**
 * 构造中途港上下客后的第二航次请求：
 *  - 约 48 间舱整舱下客，由新乘客入住（新 ID，无旧艇号）；
 *  - 约 10 间舱各有 1 名乘客下船；
 *  - 8 间在住舱新增同行者（其中 3 人行动不便、5 名儿童）——
 *    行动不便加入会迫使原锚定非无障碍艇的舱组改艇，用于检验“尽量不动”的取舍；
 *  - 所有延续乘客带上一方案的 boatId/stationId 作为房卡锚点。
 */
export function createReplanRequest(
  prev: AllocationRequest,
  prevAllocation: Allocation,
  seed = 20261208,
): { request: AllocationRequest; meta: ReplanMeta } {
  const rng = mulberry32(seed);
  const prevManifest = prev.manifest;
  const anchor = new Map<string, { boatId: string; stationId: string }>();
  for (const a of prevAllocation.assignments) anchor.set(a.passengerId, { boatId: a.boatId, stationId: a.stationId });

  const cabinById = new Map(prevManifest.cabins.map((c) => [c.id, c]));
  const passengersByCabin = new Map<string, Passenger[]>();
  for (const p of prevManifest.passengers) {
    const arr = passengersByCabin.get(p.cabinId) ?? [];
    arr.push(p);
    passengersByCabin.set(p.cabinId, arr);
  }

  // 整舱下客：索引满足 i % 15 === 7 的舱（720 舱 → 48 间）
  const fullLeaveCabinIds = new Set<string>();
  prevManifest.cabins.forEach((c, i) => {
    if (i % 15 === 7) fullLeaveCabinIds.add(c.id);
  });
  // 部分下客：i % 37 === 3 的前 10 间非整舱下客舱
  const partialLeaveCabinIds = new Set<string>();
  prevManifest.cabins.forEach((c, i) => {
    if (i % 37 === 3 && !fullLeaveCabinIds.has(c.id) && partialLeaveCabinIds.size < 10) {
      partialLeaveCabinIds.add(c.id);
    }
  });
  // 新增儿童同行者的在住舱：i % 90 === 11 的前 5 间（与下客公式不重合）
  const childJoinCabinIds = prevManifest.cabins.filter((_, i) => i % 90 === 11).map((c) => c.id).slice(0, 5);

  // 新增行动不便同行者的舱房：从上一方案中“锚定在非无障碍艇”的在住舱里，
  // 按候选序列均匀挑 3 间 —— 这些舱新增轮椅/行动不便成员后，原房卡艇号必然不再合规，
  // 求解器必须让这些组改艇，从而真实检验“尽量不动”的取舍。
  const boatById = new Map(prev.ship.boats.map((b) => [b.id, b]));
  const stationById = new Map(prev.ship.stations.map((s) => [s.id, s]));
  const cabinBoat = new Map<string, string>();
  for (const a of prevAllocation.assignments) {
    if (!cabinBoat.has(a.cabinId)) cabinBoat.set(a.cabinId, a.boatId);
  }
  const boatAccessible = (boatId: string | undefined): boolean => {
    if (!boatId) return false;
    const boat = boatById.get(boatId);
    const station = boat ? stationById.get(boat.stationId) : undefined;
    return Boolean(station?.nearElevator && boat?.levelEmbarkation);
  };
  const mobilityCandidates = prevManifest.cabins
    .map((c) => c.id)
    .filter((cid) => !fullLeaveCabinIds.has(cid) && !partialLeaveCabinIds.has(cid))
    .filter((cid) => {
      const b = cabinBoat.get(cid);
      return Boolean(b) && !boatAccessible(b);
    });
  const mobilityJoinCabinIds: string[] = [];
  if (mobilityCandidates.length > 0) {
    const pickPositions = new Set([0, Math.floor((mobilityCandidates.length - 1) / 2), mobilityCandidates.length - 1]);
    for (const pos of pickPositions) {
      const cid = mobilityCandidates[pos];
      if (cid && !mobilityJoinCabinIds.includes(cid)) mobilityJoinCabinIds.push(cid);
    }
  }
  // 避免与儿童新增舱重合
  const childJoins = childJoinCabinIds.filter((cid) => !mobilityJoinCabinIds.includes(cid));

  const removedIds = new Set<string>();
  let disembarkedPassengers = 0;
  for (const cid of fullLeaveCabinIds) {
    for (const p of passengersByCabin.get(cid) ?? []) {
      removedIds.add(p.id);
      disembarkedPassengers += 1;
    }
  }
  for (const cid of partialLeaveCabinIds) {
    const arr = passengersByCabin.get(cid) ?? [];
    // 移除第二名成人（数组中通常第 2 个）
    const victim = arr[1] ?? arr[0];
    if (victim) {
      removedIds.add(victim.id);
      disembarkedPassengers += 1;
    }
  }

  // 延续乘客（携带房卡锚点与同行标记）
  const nextPassengers: Passenger[] = [];
  for (const p of prevManifest.passengers) {
    if (removedIds.has(p.id)) continue;
    const a = anchor.get(p.id);
    nextPassengers.push({
      ...p,
      previousBoatId: a?.boatId ?? p.previousBoatId,
      previousStationId: a?.stationId ?? p.previousStationId,
    });
  }

  // 新入住乘客（整舱替换）
  let newPassengers = 0;
  for (const cid of fullLeaveCabinIds) {
    const cabin = cabinById.get(cid)!;
    const occ = generateCabinPassengers(cabin, Math.floor(rng() * 100000), rng, `NEW-${cid}`);
    nextPassengers.push(...occ);
    newPassengers += occ.length;
  }

  // 在住舱新增行动不便同行者（3 间原锚定非无障碍艇的舱 → 强制改艇）
  let addedMobility = 0;
  let addedChildren = 0;
  let joinedPassengers = 0;
  mobilityJoinCabinIds.forEach((cid, idx) => {
    const mobility: Passenger['mobility'] = idx === 0 ? 'wheelchair' : 'reduced-mobility';
    nextPassengers.push({
      id: `JOIN-${cid}-M${idx + 1}`,
      name: makeName(rng),
      cabinId: cid,
      age: idx === 0 ? 71 : 66,
      isChild: false,
      mobility,
    });
    addedMobility += 1;
    joinedPassengers += 1;
  });
  // 在住舱新增儿童同行者（5 间，不改变艇的硬约束）
  childJoins.forEach((cid, idx) => {
    nextPassengers.push({
      id: `JOIN-${cid}-K${idx + 1}`,
      name: makeName(rng),
      cabinId: cid,
      age: 5 + (idx % 4),
      isChild: true,
      mobility: 'none',
    });
    addedChildren += 1;
    joinedPassengers += 1;
  });

  // 同行关系：丢弃含下船乘客的边
  const aliveIds = new Set(nextPassengers.map((p) => p.id));
  const relations = (prevManifest.companionRelations ?? []).filter(
    (r) => aliveIds.has(r.passengerA) && aliveIds.has(r.passengerB),
  );

  const manifest: Manifest = {
    voyageId: `${prevManifest.voyageId ?? 'HL-V1'}-P2`,
    cabins: prevManifest.cabins,
    passengers: nextPassengers,
    companionRelations: relations,
    childAgeThreshold: prevManifest.childAgeThreshold ?? 12,
  };

  const request: AllocationRequest = {
    ship: prev.ship,
    manifest,
    options: prev.options ?? { optimizeStability: true },
  };

  return {
    request,
    meta: {
      seed,
      disembarkedCabins: fullLeaveCabinIds.size + partialLeaveCabinIds.size,
      disembarkedPassengers,
      partialDisembarkCabins: partialLeaveCabinIds.size,
      newPassengers,
      joinedPassengers,
      addedMobility,
      addedChildren,
      mobilityJoinCabins: mobilityJoinCabinIds,
    },
  };
}
