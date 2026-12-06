/**
 * 分配组（block）构建：把“必须同艇”的乘客合并为不可拆分的原子单位。
 *
 * 合并规则（并查集，全部取连通分量）：
 *  A. 同一 cabinId 的所有乘客互相合并（同舱必须同艇）；
 *  B. 相同 companionGroupId 的乘客合并（显式同行关系，可跨舱）；
 *  C. 相同 familyId 的乘客合并（家庭字段，跨舱也合并——带孩子的家庭不散）；
 *  D. Manifest.companionRelations 的每条边合并两端（同行关系边）。
 *
 * 儿童保护：儿童随其所在连通分量整体分配；若儿童通过关系与成人相连则同组。
 */
import type {
  AllocationRequest,
  BlockAssignment,
  Manifest,
  MobilityNeed,
  Passenger,
  Violation,
} from './types.js';

export interface Block {
  id: string;
  /** 稳定排序键：组内最小乘客 ID */
  key: string;
  passengerIds: string[];
  passengers: Passenger[];
  cabinIds: string[];
  size: number;
  children: number;
  mobility: MobilityNeed;
  /** 锚点艇：组内有旧房卡艇号的乘客中出现次数最多者（平票取艇 ID 字典序） */
  anchorBoatId?: string;
  /** 锚点统计：boatId -> 持有旧艇号的人数 */
  anchorVotes: Map<string, number>;
}

const MOBILITY_RANK: Record<MobilityNeed, number> = {
  none: 0,
  'reduced-mobility': 1,
  wheelchair: 2,
};

class UnionFind {
  private parent = new Map<string, string>();
  private rank = new Map<string, number>();

  add(x: string): void {
    if (!this.parent.has(x)) {
      this.parent.set(x, x);
      this.rank.set(x, 0);
    }
  }

  find(x: string): string {
    let root = x;
    while (this.parent.get(root) !== root) root = this.parent.get(root)!;
    // 路径压缩
    let cur = x;
    while (this.parent.get(cur) !== cur) {
      const next = this.parent.get(cur)!;
      this.parent.set(cur, root);
      cur = next;
    }
    return root;
  }

  union(a: string, b: string): void {
    this.add(a);
    this.add(b);
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra === rb) return;
    const rka = this.rank.get(ra) ?? 0;
    const rkb = this.rank.get(rb) ?? 0;
    if (rka < rkb) this.parent.set(ra, rb);
    else if (rka > rkb) this.parent.set(rb, ra);
    else {
      this.parent.set(rb, ra);
      this.rank.set(ra, rka + 1);
    }
  }
}

function isChild(p: Passenger, threshold: number): boolean {
  if (p.isChild !== undefined) return p.isChild;
  if (typeof p.age === 'number') return p.age < threshold;
  return false;
}

/**
 * 规范化请求：
 *  - 把 previousAllocation 中的艇号回填到乘客（若乘客未自带 previousBoatId）；
 *  - 补默认 mobility；
 *  - 返回浅拷贝后的 manifest（不修改调用方对象）。
 */
export function normalizeManifest(manifest: Manifest): Manifest {
  const prevBoat = new Map<string, string>();
  const prevStation = new Map<string, string>();
  if (manifest.previousAllocation) {
    for (const a of manifest.previousAllocation.assignments) {
      prevBoat.set(a.passengerId, a.boatId);
      prevStation.set(a.passengerId, a.stationId);
    }
  }
  const passengers = manifest.passengers.map((p) => ({
    ...p,
    mobility: p.mobility ?? 'none' as MobilityNeed,
    previousBoatId: p.previousBoatId ?? prevBoat.get(p.id),
    previousStationId: p.previousStationId ?? prevStation.get(p.id),
  }));
  return { ...manifest, passengers };
}

/** 结构校验：返回错误字符串列表（空数组表示通过） */
export function validateRequest(req: AllocationRequest): string[] {
  const issues: string[] = [];
  const { ship, manifest } = req;

  if (!ship || !Array.isArray(ship.boats) || ship.boats.length === 0) {
    issues.push('ship.boats 为空：至少需要一艘艇/筏');
  }
  if (!ship || !Array.isArray(ship.stations) || ship.stations.length === 0) {
    issues.push('ship.stations 为空：至少需要一个集合站');
  }
  if (!ship || !ship.graph || !Array.isArray(ship.graph.nodes)) {
    issues.push('ship.graph.nodes 缺失');
  }
  if (!manifest || !Array.isArray(manifest.cabins)) issues.push('manifest.cabins 缺失');
  if (!manifest || !Array.isArray(manifest.passengers)) issues.push('manifest.passengers 缺失');
  if (issues.length > 0) return issues;

  const nodeIds = new Set(ship.graph.nodes.map((n) => n.id));
  const deckIds = new Set(ship.decks.map((d) => d.id));
  const stationIds = new Set(ship.stations.map((s) => s.id));
  const boatIds = new Set<string>();
  const passengerIds = new Set<string>();
  const cabinIds = new Set<string>();

  for (const d of ship.decks) {
    if (!d.id) issues.push('存在没有 id 的甲板');
  }
  for (const n of ship.graph.nodes) {
    if (!n.id) issues.push('路线图存在没有 id 的节点');
    if (n.deckId && !deckIds.has(n.deckId)) issues.push(`节点 ${n.id} 引用了未知甲板 ${n.deckId}`);
  }
  for (const e of ship.graph.edges) {
    if (!nodeIds.has(e.from)) issues.push(`边引用未知起点节点 ${e.from}`);
    if (!nodeIds.has(e.to)) issues.push(`边引用未知终点节点 ${e.to}`);
  }
  for (const s of ship.stations) {
    if (stationIds.has(s.id) && ship.stations.some((x) => x.id === s.id && x !== s)) {
      issues.push(`集合站 id 重复：${s.id}`);
    }
    if (!nodeIds.has(s.nodeId)) issues.push(`集合站 ${s.id} 的 nodeId ${s.nodeId} 不在路线图中`);
    if (s.deckId && !deckIds.has(s.deckId)) issues.push(`集合站 ${s.id} 引用未知甲板 ${s.deckId}`);
  }
  for (const b of ship.boats) {
    if (boatIds.has(b.id)) issues.push(`艇 id 重复：${b.id}`);
    boatIds.add(b.id);
    if (b.capacity <= 0) issues.push(`艇 ${b.id} 容量必须为正数，实际 ${b.capacity}`);
    if (!stationIds.has(b.stationId)) issues.push(`艇 ${b.id} 引用未知集合站 ${b.stationId}`);
    if (!nodeIds.has(b.embarkNodeId)) issues.push(`艇 ${b.id} 的 embarkNodeId ${b.embarkNodeId} 不在路线图中`);
    if (b.deckId && !deckIds.has(b.deckId)) issues.push(`艇 ${b.id} 引用未知甲板 ${b.deckId}`);
    if (b.side !== 'port' && b.side !== 'starboard') issues.push(`艇 ${b.id} 的 side 非法：${String(b.side)}`);
  }
  for (const c of manifest.cabins) {
    if (cabinIds.has(c.id)) issues.push(`舱房 id 重复：${c.id}`);
    cabinIds.add(c.id);
    if (!nodeIds.has(c.nodeId)) issues.push(`舱房 ${c.id} 的 nodeId ${c.nodeId} 不在路线图中`);
    if (c.deckId && !deckIds.has(c.deckId)) issues.push(`舱房 ${c.id} 引用未知甲板 ${c.deckId}`);
  }
  for (const p of manifest.passengers) {
    if (passengerIds.has(p.id)) issues.push(`乘客 id 重复：${p.id}`);
    passengerIds.add(p.id);
    if (!cabinIds.has(p.cabinId)) issues.push(`乘客 ${p.id} 引用未知舱房 ${p.cabinId}`);
    if (p.previousBoatId && !boatIds.has(p.previousBoatId)) {
      issues.push(`乘客 ${p.id} 的 previousBoatId ${p.previousBoatId} 不在艇名单中`);
    }
    if (p.mobility && !['none', 'reduced-mobility', 'wheelchair'].includes(p.mobility)) {
      issues.push(`乘客 ${p.id} 的 mobility 非法：${p.mobility}`);
    }
  }
  for (const r of manifest.companionRelations ?? []) {
    if (!passengerIds.has(r.passengerA)) issues.push(`同行关系引用未知乘客 ${r.passengerA}`);
    if (!passengerIds.has(r.passengerB)) issues.push(`同行关系引用未知乘客 ${r.passengerB}`);
  }
  return issues;
}

/** 构建不可拆分分配组（确定性顺序） */
export function buildBlocks(manifest: Manifest): Block[] {
  const threshold = manifest.childAgeThreshold ?? 12;
  const uf = new UnionFind();
  for (const p of manifest.passengers) uf.add(p.id);

  // A. 同舱合并
  const byCabin = new Map<string, Passenger[]>();
  for (const p of manifest.passengers) {
    const arr = byCabin.get(p.cabinId) ?? [];
    arr.push(p);
    byCabin.set(p.cabinId, arr);
  }
  for (const arr of byCabin.values()) {
    for (let i = 1; i < arr.length; i += 1) uf.union(arr[0]!.id, arr[i]!.id);
  }

  // B. companionGroupId
  const byGroup = new Map<string, Passenger[]>();
  for (const p of manifest.passengers) {
    if (!p.companionGroupId) continue;
    const arr = byGroup.get(p.companionGroupId) ?? [];
    arr.push(p);
    byGroup.set(p.companionGroupId, arr);
  }
  for (const arr of byGroup.values()) {
    for (let i = 1; i < arr.length; i += 1) uf.union(arr[0]!.id, arr[i]!.id);
  }

  // C. familyId
  const byFamily = new Map<string, Passenger[]>();
  for (const p of manifest.passengers) {
    if (!p.familyId) continue;
    const arr = byFamily.get(p.familyId) ?? [];
    arr.push(p);
    byFamily.set(p.familyId, arr);
  }
  for (const arr of byFamily.values()) {
    for (let i = 1; i < arr.length; i += 1) uf.union(arr[0]!.id, arr[i]!.id);
  }

  // D. 显式关系边
  for (const r of manifest.companionRelations ?? []) {
    uf.union(r.passengerA, r.passengerB);
  }

  // 汇总连通分量
  const roots = new Map<string, Passenger[]>();
  for (const p of manifest.passengers) {
    const root = uf.find(p.id);
    const arr = roots.get(root) ?? [];
    arr.push(p);
    roots.set(root, arr);
  }

  const blocks: Block[] = [];
  for (const members of roots.values()) {
    const sorted = [...members].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const passengerIds = sorted.map((p) => p.id);
    const cabinSet = new Set(sorted.map((p) => p.cabinId));
    const mobility = sorted.reduce<MobilityNeed>(
      (acc, p) => (MOBILITY_RANK[p.mobility ?? 'none'] > MOBILITY_RANK[acc] ? (p.mobility ?? 'none') : acc),
      'none',
    );
    const anchorVotes = new Map<string, number>();
    for (const p of sorted) {
      if (p.previousBoatId) anchorVotes.set(p.previousBoatId, (anchorVotes.get(p.previousBoatId) ?? 0) + 1);
    }
    let anchorBoatId: string | undefined;
    if (anchorVotes.size > 0) {
      // 平票时取艇 ID 字典序最小，保证确定性
      anchorBoatId = [...anchorVotes.entries()].sort((a, b) => {
        if (b[1] !== a[1]) return b[1] - a[1];
        return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
      })[0]![0];
    }
    blocks.push({
      id: `BLK-${passengerIds[0]}`,
      key: passengerIds[0]!,
      passengerIds,
      passengers: sorted,
      cabinIds: [...cabinSet].sort(),
      size: sorted.length,
      children: sorted.filter((p) => isChild(p, threshold)).length,
      mobility,
      anchorBoatId,
      anchorVotes,
    });
  }

  // 确定性排序：最小乘客 ID 升序
  blocks.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  // 重新编号为稳定的 B0001...（顺序只依赖输入排序，与求解无关）
  blocks.forEach((b, i) => {
    b.id = `B${String(i + 1).padStart(4, '0')}`;
  });
  return blocks;
}

/** 由求解放置结果构造 BlockAssignment 基础字段（代价/变动由 solver 填充） */
export function buildBlockAssignment(
  block: Block,
  boatId: string,
  stationId: string,
  walkDistance: number,
  cabinWalks: BlockAssignment['cabinWalks'],
): BlockAssignment {
  let changed = 0;
  for (const p of block.passengers) {
    if (p.previousBoatId && p.previousBoatId !== boatId) changed += 1;
  }
  return {
    blockId: block.id,
    boatId,
    stationId,
    passengerIds: block.passengerIds,
    cabinIds: block.cabinIds,
    size: block.size,
    children: block.children,
    mobility: block.mobility,
    anchorBoatId: block.anchorBoatId,
    changedPassengers: changed,
    walkDistance,
    cabinWalks,
  };
}

/** 收集分组层面的硬约束违例（供 validator / solver 共用） */
export function groupViolations(
  blocks: Block[],
  assignmentByPassenger: Map<string, string>,
): Violation[] {
  const violations: Violation[] = [];
  for (const b of blocks) {
    const boats = new Set(b.passengerIds.map((id) => assignmentByPassenger.get(id) ?? '__NONE__'));
    if (boats.size > 1) {
      violations.push({
        code: 'GROUP_SPLIT',
        message: `分配组 ${b.id}（${b.passengerIds.length} 人）被拆分到 ${[...boats].join(', ')}，同舱/同行必须同艇`,
        blockId: b.id,
        passengerIds: b.passengerIds,
      });
    }
  }
  return violations;
}
