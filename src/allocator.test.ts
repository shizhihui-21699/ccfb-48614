import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { allocateShip, AllocationInputError } from './index.js';
import { solvePlan } from './solver.js';
import { validatePlan } from './validate.js';
import { createSampleScenario, createReplanRequest } from './sample.js';
import type {
  AllocationRequest,
  Boat,
  Cabin,
  Manifest,
  MusterStation,
  Passenger,
  RouteGraph,
  Ship,
} from './types.js';

/**
 * 构造一个满足冗余要求的最小对称世界：
 * 单甲板走廊 SP0..SP6；4 间舱；4 艘救生艇（每舷 1 普通 + 1 无障碍），
 * 每舷运力 10，任一舷失效后另一舷（含无障碍艇）都能装下测试规模。
 */
function buildWorld(): { ship: Ship; cabins: Cabin[]; graph: RouteGraph } {
  const nodes: RouteGraph['nodes'] = [];
  const edges: RouteGraph['edges'] = [];
  const addNode = (id: string, kind: RouteGraph['nodes'][number]['kind'], x: number, extra: Partial<RouteGraph['nodes'][number]> = {}): void => {
    nodes.push({ id, deckId: 'D1', kind, x, ...extra });
  };
  const addEdge = (from: string, to: string, length = 5, extra: Partial<RouteGraph['edges'][number]> = {}): void => {
    edges.push({ from, to, length, ...extra });
  };

  for (let i = 0; i <= 6; i += 1) addNode(`SP${i}`, 'corridor', i * 10);
  for (let i = 0; i < 6; i += 1) addEdge(`SP${i}`, `SP${i + 1}`, 10);

  const cabinAt = (cid: string, spine: number): void => {
    addNode(`CD-${cid}`, 'cabin-door', spine * 10);
    addEdge(`CD-${cid}`, `SP${spine}`, 2);
  };
  cabinAt('C1', 0);
  cabinAt('C2', 2);
  cabinAt('C3', 4);
  cabinAt('C4', 6);

  // 普通站 MS-P（左舷，SP1）
  addNode('MS-P', 'muster', 10, { name: '左舷普通站' });
  addEdge('MS-P', 'SP1', 4);
  addNode('EMB-P', 'embarkation', 4, { y: -12 });
  addEdge('MS-P', 'EMB-P', 2);

  // 无障碍站 MS-PA（左舷，SP3 + 电梯 EL-P）
  addNode('EL-P', 'elevator', 30, { name: '1号电梯' });
  addEdge('EL-P', 'SP3', 1);
  addNode('MS-PA', 'muster', 30, { name: '左舷无障碍站' });
  addEdge('MS-PA', 'EL-P', 3);
  addNode('EMB-PA', 'embarkation', 24, { y: -12 });
  addEdge('MS-PA', 'EMB-PA', 2);

  // 普通站 MS-S（右舷，SP5）
  addNode('MS-S', 'muster', 50, { name: '右舷普通站' });
  addEdge('MS-S', 'SP5', 4);
  addNode('EMB-S', 'embarkation', 56, { y: 12 });
  addEdge('MS-S', 'EMB-S', 2);

  // 无障碍站 MS-SA（右舷，SP6 + 电梯 EL-S）
  addNode('EL-S', 'elevator', 60);
  addEdge('EL-S', 'SP6', 1);
  addNode('MS-SA', 'muster', 60, { name: '右舷无障碍站' });
  addEdge('MS-SA', 'EL-S', 3);
  addNode('EMB-SA', 'embarkation', 66, { y: 12 });
  addEdge('MS-SA', 'EMB-SA', 2);

  const graph: RouteGraph = { nodes, edges };
  const stations: MusterStation[] = [
    { id: 'MS-P', name: '左舷普通站', deckId: 'D1', nodeId: 'MS-P', nearElevator: false },
    { id: 'MS-PA', name: '左舷无障碍站', deckId: 'D1', nodeId: 'MS-PA', nearElevator: true, elevatorNodeIds: ['EL-P'] },
    { id: 'MS-S', name: '右舷普通站', deckId: 'D1', nodeId: 'MS-S', nearElevator: false },
    { id: 'MS-SA', name: '右舷无障碍站', deckId: 'D1', nodeId: 'MS-SA', nearElevator: true, elevatorNodeIds: ['EL-S'] },
  ];
  const boats: Boat[] = [
    { id: 'B-P', label: '左普通艇', kind: 'lifeboat', side: 'port', deckId: 'D1', capacity: 4, stationId: 'MS-P', embarkNodeId: 'EMB-P', levelEmbarkation: false },
    { id: 'B-PA', label: '左无障碍艇', kind: 'lifeboat', side: 'port', deckId: 'D1', capacity: 6, stationId: 'MS-PA', embarkNodeId: 'EMB-PA', levelEmbarkation: true },
    { id: 'B-S', label: '右普通艇', kind: 'lifeboat', side: 'starboard', deckId: 'D1', capacity: 4, stationId: 'MS-S', embarkNodeId: 'EMB-S', levelEmbarkation: false },
    { id: 'B-SA', label: '右无障碍艇', kind: 'lifeboat', side: 'starboard', deckId: 'D1', capacity: 6, stationId: 'MS-SA', embarkNodeId: 'EMB-SA', levelEmbarkation: true },
  ];
  const cabins: Cabin[] = [
    { id: 'C1', number: '101', deckId: 'D1', nodeId: 'CD-C1' },
    { id: 'C2', number: '102', deckId: 'D1', nodeId: 'CD-C2' },
    { id: 'C3', number: '103', deckId: 'D1', nodeId: 'CD-C3' },
    { id: 'C4', number: '104', deckId: 'D1', nodeId: 'CD-C4' },
  ];
  const ship: Ship = { name: '测试船', decks: [{ id: 'D1', name: '主甲板', level: 1 }], graph, stations, boats };
  return { ship, cabins, graph };
}

function p(id: string, cabinId: string, extra: Partial<Passenger> = {}): Passenger {
  return { id, cabinId, ...extra };
}

function request(ship: Ship, cabins: Cabin[], passengers: Passenger[], manifestExtra: Partial<Manifest> = {}): AllocationRequest {
  return {
    ship,
    manifest: { cabins, passengers, childAgeThreshold: 12, ...manifestExtra },
    options: { evaluationBudget: 500_000, maxSearchPasses: 40 },
  };
}

describe('基础分配与独立校验', () => {
  test('7 人 4 舱的标准世界：ok、零违例、容量与分组全部满足', () => {
    const { ship, cabins } = buildWorld();
    const passengers = [
      p('P1', 'C1', { name: '甲' }), p('P2', 'C1'),
      p('P3', 'C2', { isChild: true, age: 8 }), p('P4', 'C2'),
      p('P5', 'C3'),
      p('P6', 'C4'), p('P7', 'C4'),
    ];
    const req = request(ship, cabins, passengers);
    const alloc = allocateShip(req);
    assert.equal(alloc.ok, true, alloc.violations.map((v) => v.message).join('\n'));
    assert.deepEqual(alloc.violations, []);
    assert.deepEqual(validatePlan(req, alloc), []);
    assert.equal(alloc.assignments.length, 7);
    const byBoat = new Map<string, number>();
    for (const a of alloc.assignments) byBoat.set(a.boatId, (byBoat.get(a.boatId) ?? 0) + 1);
    for (const b of ship.boats) assert.ok((byBoat.get(b.id) ?? 0) <= b.capacity);
    // 同舱同艇
    for (const cid of ['C1', 'C2', 'C4']) {
      const boats = new Set(alloc.assignments.filter((a) => a.cabinId === cid).map((a) => a.boatId));
      assert.equal(boats.size, 1, `舱 ${cid} 必须同艇`);
    }
    assert.equal(alloc.redundancy.ok, true);
  });

  test('5 人大家庭舱（超过普通艇容量）整体落到大容量艇且不拆分', () => {
    const { ship, cabins } = buildWorld();
    const bigCabin = cabins[0]!;
    const passengers = [1, 2, 3, 4, 5].map((i) => p(`F${i}`, bigCabin.id, i <= 2 ? {} : { isChild: true }));
    const req = request(ship, [bigCabin], passengers);
    const alloc = allocateShip(req);
    assert.equal(alloc.ok, true, alloc.violations.map((v) => v.message).join('\n'));
    const boatIds = new Set(alloc.assignments.map((a) => a.boatId));
    assert.equal(boatIds.size, 1);
    const boat = ship.boats.find((b) => b.id === alloc.assignments[0]!.boatId)!;
    assert.ok(boat.capacity >= 5);
    assert.deepEqual(validatePlan(req, alloc), []);
  });

  test('跨舱同行关系（关系边）把两个舱合并为一个组同艇', () => {
    const { ship, cabins } = buildWorld();
    const passengers = [p('A1', 'C1'), p('B1', 'C2')];
    const req = request(ship, cabins.slice(0, 2), passengers, {
      companionRelations: [{ passengerA: 'A1', passengerB: 'B1', type: 'family' }],
    });
    const alloc = allocateShip(req);
    assert.equal(alloc.ok, true, alloc.violations.map((v) => v.message).join('\n'));
    assert.equal(alloc.blockAssignments.length, 1);
    assert.deepEqual(alloc.blockAssignments[0]!.cabinIds.sort(), ['C1', 'C2']);
    assert.equal(new Set(alloc.assignments.map((a) => a.boatId)).size, 1);
  });

  test('companionGroupId 与 familyId 同样产生不可拆分组合', () => {
    const { ship, cabins } = buildWorld();
    const passengers = [
      p('G1', 'C1', { companionGroupId: 'CG-1' }),
      p('G2', 'C3', { companionGroupId: 'CG-1' }),
      p('F1', 'C2', { familyId: 'FAM-9' }),
      p('F2', 'C4', { familyId: 'FAM-9' }),
    ];
    const req = request(ship, cabins, passengers);
    const alloc = allocateShip(req);
    assert.equal(alloc.ok, true, alloc.violations.map((v) => v.message).join('\n'));
    const groups = new Map(alloc.blockAssignments.map((b) => [b.blockId, b]));
    // 4 人分成 2 个跨舱组 + 没有其他乘客 → 2 个 block
    assert.equal(groups.size, 2);
    for (const b of alloc.blockAssignments) assert.equal(b.passengerIds.length, 2);
  });
});

describe('无障碍硬约束', () => {
  test('轮椅乘客所在组只能分到近电梯且平地登艇的站/艇，路线无台阶', () => {
    const { ship, cabins } = buildWorld();
    const passengers = [p('W1', 'C1', { mobility: 'wheelchair' }), p('W2', 'C1')];
    const req = request(ship, cabins.slice(0, 1), passengers);
    const alloc = allocateShip(req);
    assert.equal(alloc.ok, true, alloc.violations.map((v) => v.message).join('\n'));
    const boatId = alloc.assignments[0]!.boatId;
    assert.ok(['B-PA', 'B-SA'].includes(boatId), `轮椅组分到 ${boatId}，必须是无障碍艇`);
    const route = alloc.routes.find((r) => r.cabinId === 'C1')!;
    assert.equal(route.stepFree, true);
    assert.equal(route.hasSteps, false);
    assert.deepEqual(validatePlan(req, alloc), []);
  });

  test('校验器能抓出把轮椅组改到普通艇的篡改方案', () => {
    const { ship, cabins } = buildWorld();
    const passengers = [p('W1', 'C1', { mobility: 'wheelchair' }), p('W2', 'C1')];
    const req = request(ship, cabins.slice(0, 1), passengers);
    const alloc = allocateShip(req);
    const tampered = {
      ...alloc,
      assignments: alloc.assignments.map((a) =>
        a.passengerId === 'W1' ? { ...a, boatId: 'B-P', stationId: 'MS-P' } : a,
      ),
    };
    const violations = validatePlan(req, tampered);
    assert.ok(violations.some((v) => v.code === 'ACCESSIBLE_STATION_REQUIRED'), `应报无障碍违例：${JSON.stringify(violations.map((v) => v.code))}`);
    assert.ok(violations.some((v) => v.code === 'GROUP_SPLIT'));
  });
});

describe('船员应急通道', () => {
  test('唯一通路穿过船员通道时求解失败并给出未安置诊断', () => {
    const graph: RouteGraph = {
      nodes: [
        { id: 'CD-C1', deckId: 'D1', kind: 'cabin-door' },
        { id: 'MS', deckId: 'D1', kind: 'muster' },
        { id: 'EMB', deckId: 'D1', kind: 'embarkation' },
        { id: 'CR', deckId: 'D1', kind: 'crew-passage', crewEmergency: true },
      ],
      edges: [
        { from: 'CD-C1', to: 'CR', length: 1 },
        { from: 'CR', to: 'MS', length: 1, crewEmergency: true },
        { from: 'MS', to: 'EMB', length: 2 },
      ],
    };
    const ship: Ship = {
      name: '通道测试船',
      decks: [{ id: 'D1', name: '甲板', level: 1 }],
      graph,
      stations: [{ id: 'MS', name: '站', deckId: 'D1', nodeId: 'MS', nearElevator: true }],
      boats: [{ id: 'B1', kind: 'lifeboat', side: 'port', deckId: 'D1', capacity: 10, stationId: 'MS', embarkNodeId: 'EMB', levelEmbarkation: true }],
    };
    const cabins: Cabin[] = [{ id: 'C1', deckId: 'D1', nodeId: 'CD-C1' }];
    const req = request(ship, cabins, [p('Q1', 'C1')]);
    const solved = solvePlan(req);
    assert.equal(solved.complete, false);
    assert.ok(solved.violations.some((v) => v.code === 'PASSENGER_UNASSIGNED'));
    const violations = validatePlan(req, solved);
    assert.ok(violations.length > 0);
  });

  test('存在安全绕行时，输出路线不包含船员节点且走的是安全最短路', () => {
    const graph: RouteGraph = {
      nodes: [
        { id: 'CD-C1', deckId: 'D1', kind: 'cabin-door' },
        { id: 'S0', deckId: 'D1', kind: 'corridor' },
        { id: 'S1', deckId: 'D1', kind: 'corridor' },
        { id: 'MS', deckId: 'D1', kind: 'muster' },
        { id: 'EMB', deckId: 'D1', kind: 'embarkation' },
        { id: 'CR', deckId: 'D1', kind: 'crew-stair', crewEmergency: true },
      ],
      edges: [
        { from: 'CD-C1', to: 'S0', length: 2 },
        { from: 'S0', to: 'S1', length: 10 },
        { from: 'S1', to: 'MS', length: 5 },
        { from: 'MS', to: 'EMB', length: 2 },
        { from: 'CD-C1', to: 'CR', length: 1, crewEmergency: true },
        { from: 'CR', to: 'MS', length: 1, crewEmergency: true },
      ],
    };
    const ship: Ship = {
      name: '绕行测试船',
      decks: [{ id: 'D1', name: '甲板', level: 1 }],
      graph,
      stations: [{ id: 'MS', name: '站', deckId: 'D1', nodeId: 'MS', nearElevator: false }],
      boats: [{ id: 'B1', kind: 'lifeboat', side: 'port', deckId: 'D1', capacity: 10, stationId: 'MS', embarkNodeId: 'EMB', levelEmbarkation: false }],
    };
    const cabins: Cabin[] = [{ id: 'C1', deckId: 'D1', nodeId: 'CD-C1' }];
    const req = request(ship, cabins, [p('Q1', 'C1'), p('Q2', 'C1')]);
    const alloc = allocateShip(req);
    // 该单舷船不满足冗余要求，alloc.ok 会是 false；这里只验证主方案路线
    const route = alloc.routes[0]!;
    assert.ok(!route.pathNodeIds.includes('CR'));
    assert.deepEqual(route.pathNodeIds, ['CD-C1', 'S0', 'S1', 'MS']);
    assert.equal(route.distance, 17);
    assert.deepEqual(validatePlan(req, alloc), []); // 主方案本身零违例
  });
});

describe('一舷失效冗余', () => {
  test('单舷船队 + 无筏：另一舷失效场景不可行，整体 ok=false 且给出 REDUNDANCY_CAPACITY', () => {
    const { ship, cabins } = buildWorld();
    // 只保留左舷普通艇（容量提到 10），制造“右舷失效后无任何幸存运力”的局面
    const onlyPort = { ...ship.boats.find((b) => b.id === 'B-P')!, capacity: 10 };
    ship.boats = [onlyPort];
    const passengers = [p('R1', 'C1'), p('R2', 'C1'), p('R3', 'C2'), p('R4', 'C2')];
    const req = request(ship, cabins.slice(0, 2), passengers);
    const alloc = allocateShip(req);
    assert.equal(alloc.ok, false);
    assert.equal(alloc.redundancy.portLifeboatCapacity, 10);
    assert.equal(alloc.redundancy.starboardLifeboatCapacity, 0);
    assert.equal(alloc.redundancy.raftCapacity, 0);
    assert.equal(alloc.redundancy.portLost.feasible, false);
    assert.equal(alloc.redundancy.starboardLost.feasible, true);
    assert.ok(alloc.violations.some((v) => v.code === 'REDUNDANCY_CAPACITY'));
  });
});

describe('中途港房卡稳定性', () => {
  test('新增轮椅迫使锚定普通艇的组改艇时，只变动必须变动的房卡数', () => {
    const { ship, cabins } = buildWorld();
    // C1：原有 2 人房卡印在 B-P（左舷普通艇，非无障碍）；中途新增 1 名轮椅乘客
    const passengers = [
      p('K1', 'C1', { previousBoatId: 'B-P', previousStationId: 'MS-P' }),
      p('K2', 'C1', { previousBoatId: 'B-P', previousStationId: 'MS-P' }),
      p('K3', 'C1', { mobility: 'wheelchair' }),
      // C2：2 人房卡印在 B-S（右舷普通艇），无新特殊成员，应保持不动
      p('K4', 'C2', { previousBoatId: 'B-S', previousStationId: 'MS-S' }),
      p('K5', 'C2', { previousBoatId: 'B-S', previousStationId: 'MS-S' }),
    ];
    const req = request(ship, cabins.slice(0, 2), passengers);
    const alloc = allocateShip(req);
    assert.equal(alloc.ok, true, alloc.violations.map((v) => v.message).join('\n'));
    const ch = alloc.changes!;
    assert.equal(ch.changedPassengers, 2, '只有 C1 原 2 人必须改艇；新轮椅乘客没有旧房卡');
    assert.equal(ch.unchangedPassengers, 2, 'C2 两人保持 B-S');
    const k4 = alloc.assignments.find((a) => a.passengerId === 'K4')!;
    assert.equal(k4.boatId, 'B-S');
    const c1Boat = new Set(alloc.assignments.filter((a) => a.cabinId === 'C1').map((a) => a.boatId));
    assert.equal(c1Boat.size, 1);
    assert.ok(['B-PA', 'B-SA'].includes([...c1Boat][0]!));
    assert.deepEqual(validatePlan(req, alloc), []);
  });
});

describe('输入校验与确定性', () => {
  test('引用未知舱房抛 AllocationInputError', () => {
    const { ship, cabins } = buildWorld();
    const req = request(ship, cabins, [p('X1', 'NO-SUCH-CABIN')]);
    assert.throws(() => allocateShip(req), AllocationInputError);
  });

  test('同一种子两次求解的分配完全一致（确定性）', () => {
    const s1 = createSampleScenario({ cabinsPerDeck: 6, seed: 42 });
    const s2 = createSampleScenario({ cabinsPerDeck: 6, seed: 42 });
    const a1 = allocateShip(s1.request);
    const a2 = allocateShip(s2.request);
    assert.deepEqual(a1.assignments, a2.assignments);
    assert.deepEqual(a1.blockAssignments.map((b) => ({ ...b })), a2.blockAssignments.map((b) => ({ ...b })));
  });
});

describe('样例船规模回归（720 舱 / 约 2000 人 + 中途港复排）', () => {
  test('首航与复排均零违例、冗余可行，且稳定性只动被迫改艇的组', () => {
    const scenario = createSampleScenario();
    assert.ok(scenario.meta.cabinCount >= 700);
    assert.ok(scenario.meta.passengerCount >= 1800);
    const a1 = allocateShip(scenario.request);
    assert.equal(a1.ok, true, a1.violations.slice(0, 5).map((v) => v.message).join('\n'));
    assert.deepEqual(validatePlan(scenario.request, a1), []);
    assert.equal(a1.redundancy.ok, true);
    assert.ok(a1.stats.elapsedMs < 15_000);

    const replan = createReplanRequest(scenario.request, a1);
    const a2 = allocateShip(replan.request);
    assert.equal(a2.ok, true, a2.violations.slice(0, 5).map((v) => v.message).join('\n'));
    assert.deepEqual(validatePlan(replan.request, a2), []);
    assert.equal(a2.redundancy.ok, true);
    assert.ok(a2.changes);
    // 3 间数据驱动选出的“原锚定非无障碍艇”舱新增行动不便成员 → 至多 3 个组被迫改艇
    assert.ok(a2.changes.changedBlocks <= 3, `changedBlocks=${a2.changes.changedBlocks}`);
    assert.ok(a2.changes.changedPassengers <= 20, `changed=${a2.changes.changedPassengers}`);
    // 每间被迫舱所在组在 V2 必须位于无障碍艇
    const boatById = new Map(scenario.request.ship.boats.map((b) => [b.id, b]));
    const stationById = new Map(scenario.request.ship.stations.map((s) => [s.id, s]));
    for (const cid of replan.meta.mobilityJoinCabins) {
      const a = a2.assignments.find((x) => x.cabinId === cid)!;
      const boat = boatById.get(a.boatId)!;
      const station = stationById.get(boat.stationId)!;
      assert.equal(station.nearElevator, true);
      assert.equal(boat.levelEmbarkation, true);
    }
  });
});
