/**
 * 步行路线图：把 RouteGraph 构建为邻接表，剔除船员应急通道（节点/边标记 + 显式禁用列表），
 * 并提供二叉堆 Dijkstra 最短路、路径重建与“路径是否触碰船员通道”的独立复核。
 *
 * 关键语义：
 *  - 船员应急通道是“硬禁入”：安全图中根本不存在这些节点/边，因此任何最短路都不可能穿过；
 *  - 行动不便乘客可要求无台阶路线（回避 hasSteps 边，电梯边 isElevator 保留）。
 */
import type { RouteEdge, RouteGraph, RouteNode } from './types.js';

export interface GraphEdge {
  id: string;
  from: string;
  to: string;
  weight: number;
  hasSteps: boolean;
  isElevator: boolean;
  crewEmergency: boolean;
}

export interface SafeGraph {
  nodes: Map<string, RouteNode>;
  adjacency: Map<string, GraphEdge[]>;
  /** 被剔除的船员应急节点 ID（诊断用） */
  forbiddenNodeIds: Set<string>;
  /** 被剔除的边数（诊断用） */
  forbiddenEdgeCount: number;
  edgeCount: number;
}

export interface PathResult {
  distance: number;
  /** 按 from → to 方向排列的节点 ID */
  path: string[];
  usesElevator: boolean;
  hasSteps: boolean;
}

export interface DijkstraResult {
  dist: Map<string, number>;
  prev: Map<string, { node: string; edge: GraphEdge }>;
}

/** 归一化边 ID：优先用显式 id，否则用端点对生成 */
export function edgeKey(e: RouteEdge, index: number): string {
  return e.id ?? `__e${index}:${e.from}->${e.to}`;
}

/** 判断节点是否属于船员应急通道 */
export function isCrewEmergencyNode(n: RouteNode, extraForbidden: ReadonlySet<string>): boolean {
  return n.crewEmergency === true || extraForbidden.has(n.id);
}

/** 构建安全图：船员应急节点/边与引用了被禁端点的边全部剔除 */
export function buildSafeGraph(graph: RouteGraph): SafeGraph {
  const extraNodes = new Set(graph.forbiddenNodeIds ?? []);
  const extraEdges = new Set(graph.forbiddenEdgeIds ?? []);

  const nodes = new Map<string, RouteNode>();
  const forbiddenNodeIds = new Set<string>();
  for (const n of graph.nodes) {
    if (isCrewEmergencyNode(n, extraNodes)) {
      forbiddenNodeIds.add(n.id);
      continue;
    }
    nodes.set(n.id, n);
  }

  const adjacency = new Map<string, GraphEdge[]>();
  for (const id of nodes.keys()) adjacency.set(id, []);

  let forbiddenEdgeCount = 0;
  let edgeCount = 0;
  graph.edges.forEach((raw, i) => {
    const key = edgeKey(raw, i);
    const crew = raw.crewEmergency === true || extraEdges.has(key);
    const endpointsAllowed = nodes.has(raw.from) && nodes.has(raw.to);
    if (crew || !endpointsAllowed) {
      forbiddenEdgeCount += 1;
      return;
    }
    const weight = typeof raw.length === 'number' && raw.length > 0 ? raw.length : 1;
    const ge: GraphEdge = {
      id: key,
      from: raw.from,
      to: raw.to,
      weight,
      hasSteps: raw.hasSteps === true,
      isElevator: raw.isElevator === true,
      crewEmergency: false,
    };
    edgeCount += 1;
    adjacency.get(raw.from)!.push(ge);
    if (raw.directed !== true) {
      adjacency.get(raw.to)!.push({ ...ge, from: raw.to, to: raw.from });
    }
  });

  return { nodes, adjacency, forbiddenNodeIds, forbiddenEdgeCount, edgeCount };
}

/** 简易二叉最小堆（懒删除） */
class MinHeap {
  private items: { id: string; d: number }[] = [];

  get size(): number {
    return this.items.length;
  }

  push(id: string, d: number): void {
    const items = this.items;
    items.push({ id, d });
    let i = items.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (items[p]!.d <= items[i]!.d) break;
      [items[p], items[i]] = [items[i]!, items[p]!];
      i = p;
    }
  }

  pop(): { id: string; d: number } | undefined {
    const items = this.items;
    if (items.length === 0) return undefined;
    const top = items[0]!;
    const last = items.pop()!;
    if (items.length > 0) {
      items[0] = last;
      let i = 0;
      const n = items.length;
      for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let small = i;
        if (l < n && items[l]!.d < items[small]!.d) small = l;
        if (r < n && items[r]!.d < items[small]!.d) small = r;
        if (small === i) break;
        [items[small], items[i]] = [items[i]!, items[small]!];
        i = small;
      }
    }
    return top;
  }
}

/**
 * 堆 Dijkstra。
 * @param stopAt 可选：目标节点首次出堆后停止（单目标最短路用）
 */
export function dijkstra(
  g: SafeGraph,
  source: string,
  opts: { avoidSteps?: boolean; stopAt?: string } = {},
): DijkstraResult {
  const dist = new Map<string, number>([[source, 0]]);
  const prev = new Map<string, { node: string; edge: GraphEdge }>();
  const heap = new MinHeap();
  heap.push(source, 0);

  while (heap.size > 0) {
    const popped = heap.pop()!;
    const curDist = dist.get(popped.id);
    if (curDist === undefined || popped.d !== curDist) continue; // 过期条目
    if (opts.stopAt && popped.id === opts.stopAt) break;
    for (const e of g.adjacency.get(popped.id) ?? []) {
      if (opts.avoidSteps && e.hasSteps) continue;
      const nd = curDist + e.weight;
      const old = dist.get(e.to);
      if (old === undefined || nd < old) {
        dist.set(e.to, nd);
        prev.set(e.to, { node: popped.id, edge: e });
        heap.push(e.to, nd);
      }
    }
  }
  return { dist, prev };
}

/** 从 Dijkstra 结果重建 source → target 的路径（不可达返回 null） */
export function pathFromDijkstra(
  res: DijkstraResult,
  source: string,
  target: string,
): PathResult | null {
  const distance = res.dist.get(target);
  if (distance === undefined || !Number.isFinite(distance)) return null;
  if (source === target) return { distance: 0, path: [source], usesElevator: false, hasSteps: false };

  const nodesRev: string[] = [target];
  const edgesUsed: GraphEdge[] = [];
  let cur = target;
  let guard = 0;
  while (cur !== source) {
    const p = res.prev.get(cur);
    if (!p) return null;
    edgesUsed.push(p.edge);
    nodesRev.push(p.node);
    cur = p.node;
    guard += 1;
    if (guard > 100_000) return null; // 防御性环路保护
  }
  return {
    distance,
    path: nodesRev.reverse(),
    usesElevator: edgesUsed.some((e) => e.isElevator),
    hasSteps: edgesUsed.some((e) => e.hasSteps),
  };
}

/** 单对最短路（便捷封装，校验器使用） */
export function shortestPath(
  g: SafeGraph,
  from: string,
  to: string,
  opts: { avoidSteps?: boolean } = {},
): PathResult | null {
  if (!g.nodes.has(from) || !g.nodes.has(to)) return null;
  const res = dijkstra(g, from, { avoidSteps: opts.avoidSteps, stopAt: to });
  return pathFromDijkstra(res, from, to);
}

/**
 * 校验一条给定路径是否触碰船员应急通道（独立于求解器的第二道防线，
 * 供 validateAllocation 使用原始图复核）。
 */
export function pathTouchesCrewEmergency(
  graph: RouteGraph,
  pathNodeIds: readonly string[],
): { touchedNodes: string[]; touchedEdges: string[] } {
  const extraNodes = new Set(graph.forbiddenNodeIds ?? []);
  const extraEdges = new Set(graph.forbiddenEdgeIds ?? []);
  const crewNodes = new Set(
    graph.nodes.filter((n) => n.crewEmergency === true || extraNodes.has(n.id)).map((n) => n.id),
  );
  const crewEdgeList = graph.edges.map((e, i) => ({ e, key: edgeKey(e, i) }));

  const touchedNodes = pathNodeIds.filter((id) => crewNodes.has(id));
  const touchedEdges: string[] = [];
  for (let i = 0; i + 1 < pathNodeIds.length; i += 1) {
    const a = pathNodeIds[i]!;
    const b = pathNodeIds[i + 1]!;
    for (const { e, key } of crewEdgeList) {
      if (e.crewEmergency === true || extraEdges.has(key)) {
        const direct = (e.from === a && e.to === b) || (e.directed !== true && e.from === b && e.to === a);
        if (direct) {
          touchedEdges.push(key);
          break;
        }
      }
    }
  }
  return { touchedNodes, touchedEdges };
}
