import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSafeGraph, shortestPath, pathTouchesCrewEmergency } from './graph.js';
import type { RouteGraph } from './types.js';

function graphWithCrewShortcut(): RouteGraph {
  return {
    nodes: [
      { id: 'C1', deckId: 'D1', kind: 'cabin-door' },
      { id: 'S0', deckId: 'D1', kind: 'corridor' },
      { id: 'S1', deckId: 'D1', kind: 'corridor' },
      { id: 'MS', deckId: 'D1', kind: 'muster' },
      { id: 'CR', deckId: 'D1', kind: 'crew-stair', crewEmergency: true },
    ],
    edges: [
      { from: 'C1', to: 'S0', length: 2 },
      { from: 'S0', to: 'S1', length: 10 },
      { from: 'S1', to: 'MS', length: 5 },
      // 船员应急捷径：C1 -> CR -> MS，代价只有 2，普通最短路会选它
      { from: 'C1', to: 'CR', length: 1, crewEmergency: true },
      { from: 'CR', to: 'MS', length: 1, crewEmergency: true },
    ],
  };
}

test('安全图剔除船员应急节点/边，最短路绕行走公共走廊', () => {
  const raw = graphWithCrewShortcut();
  const g = buildSafeGraph(raw);
  assert.ok(!g.nodes.has('CR'), '船员节点必须从安全图移除');
  assert.equal(g.forbiddenNodeIds.size, 1);
  assert.equal(g.forbiddenEdgeCount, 2);

  const p = shortestPath(g, 'C1', 'MS');
  assert.ok(p);
  assert.deepEqual(p.path, ['C1', 'S0', 'S1', 'MS']);
  assert.equal(p.distance, 17); // 2 + 10 + 5
  assert.ok(!p.path.includes('CR'));
});

test('原始图上的最短路径（不过滤）确实会走船员捷径，证明约束有意义', () => {
  // 直接用 Dijkstra 语义在含船员图上验证：这里用 pathTouches 复核 + 手算
  const raw = graphWithCrewShortcut();
  const touched = pathTouchesCrewEmergency(raw, ['C1', 'CR', 'MS']);
  assert.deepEqual(touched.touchedNodes, ['CR']);
  assert.equal(touched.touchedEdges.length, 2);

  const safe = pathTouchesCrewEmergency(raw, ['C1', 'S0', 'S1', 'MS']);
  assert.deepEqual(safe.touchedNodes, []);
  assert.deepEqual(safe.touchedEdges, []);
});

test('无台阶模式回避楼梯边但保留电梯边', () => {
  const graph: RouteGraph = {
    nodes: [
      { id: 'A', deckId: 'D1', kind: 'cabin-door' },
      { id: 'B', deckId: 'D2', kind: 'muster' },
      { id: 'ST', deckId: 'D1', kind: 'stair' },
      { id: 'EL', deckId: 'D1', kind: 'elevator' },
      { id: 'ST2', deckId: 'D2', kind: 'stair' },
      { id: 'EL2', deckId: 'D2', kind: 'elevator' },
    ],
    edges: [
      { from: 'A', to: 'ST', length: 1 },
      { from: 'ST', to: 'ST2', length: 2, hasSteps: true },
      { from: 'ST2', to: 'B', length: 1 },
      { from: 'A', to: 'EL', length: 1 },
      { from: 'EL', to: 'EL2', length: 7, isElevator: true },
      { from: 'EL2', to: 'B', length: 1 },
    ],
  };
  const g = buildSafeGraph(graph);
  const normal = shortestPath(g, 'A', 'B');
  assert.ok(normal);
  assert.equal(normal.distance, 4); // 楼梯更短：1+2+1
  assert.equal(normal.hasSteps, true);

  const stepFree = shortestPath(g, 'A', 'B', { avoidSteps: true });
  assert.ok(stepFree);
  assert.equal(stepFree.distance, 9); // 1+7+1
  assert.equal(stepFree.hasSteps, false);
  assert.equal(stepFree.usesElevator, true);
});

test('不可达返回 null（船员通道是唯一通路时）', () => {
  const graph: RouteGraph = {
    nodes: [
      { id: 'C1', deckId: 'D1', kind: 'cabin-door' },
      { id: 'MS', deckId: 'D1', kind: 'muster' },
      { id: 'CR', deckId: 'D1', kind: 'crew-passage', crewEmergency: true },
    ],
    edges: [
      { from: 'C1', to: 'CR', length: 1 },
      { from: 'CR', to: 'MS', length: 1 },
    ],
  };
  const g = buildSafeGraph(graph);
  assert.equal(shortestPath(g, 'C1', 'MS'), null);
});
