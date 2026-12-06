# 邮轮救生艇 / 集合站分配服务（TypeScript）

> 每航次为几千名乘客分配**集合站 + 救生艇号**的服务端求解器。
> 输入舱房名单、同行关系、各艇所在甲板与容量、船舶步行路线图；输出每位乘客的站/艇、
> 每条舱房→集合站路线、艇负载、独立校验报告、一舷失效应急预案，以及中途港上下客后的
> 房卡稳定性重排方案。

零运行时依赖（仅需 Node ≥ 20），TypeScript 严格模式，自带确定性样例船（**720 间舱 / 1978 名乘客**）
与 22 个 `node:test` 测试。

```bash
npm install
npm test          # 类型检查 + 编译 + 22 个测试（含 720 舱全规模回归）
npm run demo      # 生成样例船，求解首航 V1 与中途港复排 V2，产物写入 out/demo/
npm run serve     # 启动 HTTP 服务（默认 8787，PORT 可改）
```

## 1. 任务约束 → 实现与验证映射

| # | 业务约束（任务书） | 实现位置 | 如何保证 / 验证 |
|---|---|---|---|
| 1 | 同舱房必须同艇 | `src/groups.ts` 并查集：同 `cabinId` 全部合并为一个不可拆分 **Block** | 求解器只以 Block 为单位装箱；`validate.ts` 重建分组逐条核对 `GROUP_SPLIT`；测试「7 人 4 舱」 |
| 2 | 带孩子的家庭必须同艇；同行关系（可跨舱）同艇 | 并查集同时合并：同舱、`companionGroupId`、`familyId`、`companionRelations` 边（传递闭包）；儿童随组 | 测试「跨舱同行关系」「group/family 合并」；样例含 524 名儿童、50 组跨舱关系（三种输入方式各 1/3） |
| 3 | 行动不便乘客只能分到**靠电梯且能平地登艇**的站 | `eligibility.ts`：Block 含 `reduced-mobility/wheelchair` 时，要求 `station.nearElevator && boat.levelEmbarkation`；默认还要求舱→站存在**全程无台阶**路线（回避 `hasSteps` 边，保留电梯边，可关） | 测试「轮椅组只进无障碍艇」「校验器抓篡改」；样例 96 名行动不便乘客 → 93 个组全部落在 4 个无障碍站的 8 艘艇上 |
| 4 | 去集合站的路线**不能穿过船员应急通道** | `graph.ts`：船员节点/边（`crewEmergency` 标记 + `forbiddenNodeIds/EdgeIds`）在**安全图构建时直接剔除**，Dijkstra 只在安全图上跑；`validate.ts` 用原始图二次复核路径端点、逐边连通性与是否触碰船员元素 | 图单元测试（船员捷径存在时普通最短路会走它、安全路绕行）；测试「唯一通路穿船员通道→无解诊断」「有绕行时路径不含 CR」；样例图剔除 10 个船员应急节点 |
| 5 | 任一舷放不下艇（一舷失效）时，**另一舷的艇 + 救生筏也要装得下全船** | `allocator.ts`：先算运力不等式（左艇+筏、右艇+筏 ≥ 全船），再分别构造「左舷失效」「右舷失效」受限船队（幸存舷生命艇 + 全部救生筏，筏范围可配 `contingencyRaftScope:'surviving-side'` 更保守），用**同一求解器真跑一遍全船装载**并独立校验，产出 `redundancy.portLost/starboardLost` 两套 `ContingencyPlan` | 测试「单舷无筏 → REDUNDANCY_CAPACITY、整体 ok=false」；样例：每舷救生艇 1310 + 筏 1320 = 2630 ≥ 1971，两套应急均 0 违例 |
| 6 | 中途港上下客后，房卡已印艇号**尽量不动** | 乘客 `previousBoatId`（或 `manifest.previousAllocation` 自动回填）成为稳定性锚点；锚点组按紧度顺序优先占位；优化目标中每变动 1 张房卡权重 `stabilityWeight=1e6`（远大于步行/均衡项总量级，效果等同词典序第一目标） | 测试构造「新增轮椅迫使改艇」：恰好只变动 2 张必须改的房卡；样例 V2（1971 人，1833 张旧房卡）：**1820 张保持原艇，仅 13 张变动，涉及 3 个被迫改艇的组、4 间舱**（含 1 个跨舱同行组） |
| — | 「样例船编几百个舱房」、规模数千人 | `src/sample.ts` 确定性生成 720 舱 / 约 2000 人 / 984 节点路线图；求解主方案约 0.1–0.3 s，`allocateShip` 含主方案 + 2 套应急 + 独立校验约 1 s | 全规模回归测试 2.0 s |

## 2. 快速体验

```bash
# 1) 跑测试（含全规模样例回归）
npm test

# 2) 完整演示：首航分配 + 中途港复排，控制台打印中文摘要，
#    out/demo/v1-initial 与 out/demo/v2-replan 下生成：
#      allocation.json            完整结果（含两套应急方案）
#      request.json               本次输入
#      passenger-assignments.csv 每位乘客：舱/组/站/艇/旧房卡/是否变动
#      boat-loads.csv             每艇装载与负载率
#      routes.csv                 每条舱→站路线的节点序列与电梯/台阶标志
#      summary.txt                人读摘要
npm run demo

# 3) 对自己的 JSON 请求求解
node dist/cli.js sample --out examples/sample-request.json --cabins 10
npm run solve -- --input examples/sample-request.json --out out/example

# 4) HTTP 服务
npm run serve            # http://localhost:8787
curl -s http://localhost:8787/healthz
curl -s "http://localhost:8787/api/v1/sample?cabinsPerDeck=120" -o sample.json
curl -s -X POST http://localhost:8787/api/v1/allocate \
  -H 'content-type: application/json' --data @sample.json \
  | jq '{ok, violations, changes, redundancy: .redundancy.ok}'
```

也可以直接用 TypeScript API（见 `src/index.ts`）：

```ts
import { allocateShip, createSampleScenario } from './index.js';

const { request } = createSampleScenario();        // 720 舱样例
const allocation = allocateShip(request);
if (!allocation.ok) console.error(allocation.violations);
console.log(allocation.assignments, allocation.redundancy);
```

## 3. 输入 / 输出模型（摘要）

完整类型见 `src/types.ts`。请求体 `AllocationRequest`：

```ts
{
  ship: {
    name?: string;
    decks: [{ id, name, level }];
    graph: {
      nodes: [{ id, deckId, kind, x?, y?, crewEmergency? }];
      edges: [{ from, to, length?, directed?, crewEmergency?, hasSteps?, isElevator? }];
      forbiddenNodeIds?: string[];   // 额外硬禁节点
      forbiddenEdgeIds?: string[];   // 额外硬禁边（用边 id 或 __e<i>:from->to）
    };
    stations: [{ id, name, deckId, nodeId, nearElevator, elevatorNodeIds? }];
    boats: [{ id, kind: 'lifeboat'|'liferaft', side: 'port'|'starboard',
             deckId, capacity, stationId, embarkNodeId, levelEmbarkation }];
    contingencyRaftScope?: 'all' | 'surviving-side';
  },
  manifest: {
    voyageId?,
    cabins: [{ id, number?, deckId, nodeId, category? }],
    passengers: [{ id, name?, cabinId, age?, isChild?,
                   mobility?: 'none'|'reduced-mobility'|'wheelchair',
                   companionGroupId?, familyId?,
                   previousBoatId?, previousStationId? }],
    companionRelations?: [{ passengerA, passengerB, type? }],
    previousAllocation?: Allocation,   // 也可直接喂上一版结果自动回填锚点
    childAgeThreshold?: number,        // 默认 12
  },
  options?: {
    requireStepFreeForMobility?: boolean; // 默认 true
    allowedKinds?: ('lifeboat'|'liferaft')[]; // 主方案默认 ['lifeboat']
    stabilityWeight?: number;             // 默认 1_000_000
    balanceWeight?: number;               // 默认 2
    maxSearchPasses?: number;             // 默认 80
    evaluationBudget?: number;            // 默认 1_500_000
    exactNodeBudget?: number;             // 默认 200_000
    computeRoutes?: boolean;              // 默认 true
    optimizeStability?: boolean;          // 默认 true（应急内部关闭）
  }
}
```

输出 `Allocation` 关键字段：

- `ok`：主方案独立校验零违例 **且** 两套应急装载可行；
- `assignments[]`：每位乘客的 `{passengerId, cabinId, blockId, stationId, boatId, side}`；
- `blockAssignments[]`：每个不可拆分组的艇/站、人数、儿童数、最高无障碍等级、锚点艇、
  `changedPassengers`、瓶颈步行距离与各舱明细；
- `routes[]`：舱→站推荐路线（节点序列、距离、是否经电梯/台阶、是否无台阶）；
- `boatLoads[]`：每艇容量/装载/负载率/组与乘客清单；
- `changes?`：复排场景的房卡变动统计与旧艇→新艇流向；
- `redundancy`：运力算术 + `portLost` / `starboardLost` 两套完整应急 `ContingencyPlan`
  （各自含 assignments、routes、boatLoads、violations、stats）；
- `violations[]`：`GROUP_SPLIT / CAPACITY_EXCEEDED / ACCESSIBLE_STATION_REQUIRED /
  CREW_PASSAGE_ON_ROUTE / NO_SAFE_ROUTE / STEP_FREE_REQUIRED / REDUNDANCY_*` 等码；
- `stats`：规模、耗时、算法轨迹（锚点播种数、修复移动、爬山移动、评估数、精确兜底节点数）。

## 4. 算法设计

### 4.1 分组：把“必须同艇”转成原子装箱单位

并查集对四类同艇关系取传递闭包（同舱 / `companionGroupId` / `familyId` / 关系边），
每个连通分量是一个 Block。Block 的权重是人数，携带：儿童数、最高行动不便等级、
各舱房节点集合、旧房卡艇投票（平票取 ID 字典序，保证确定性）。

### 4.2 路线：安全图 + 站源距离索引

- `buildSafeGraph` 从原图删除所有船员应急节点/边及引用被禁端点的边；
- 二叉堆 Dijkstra（懒删除）；每个集合站只跑两次全图最短路（普通 / 回避台阶），
  所有舱房 O(1) 查距离、按 prev 链重建路径——避免“舱×艇”重复最短路；
- 组的步行代价取组内各舱到该站代价的**最大值**（整组以走得最远的舱为准集结）。

### 4.3 适任性矩阵

每个 Block × 每艘艇预计算 `eligible`：静态容量装得下整组、所有舱存在安全路线、
无障碍组满足「站近电梯 + 艇平地登艇」、（默认）无障碍组所有舱有全程无台阶路线。
不适任时保留逐条 `reasons` 用于诊断。

### 4.4 三阶段求解（确定性）

1. **构造**：带锚点的组按紧度排序（适任艇少 → 含行动不便 → 体量大），
   锚点艇优先占位；其余块贪心选择加权增量代价最小的艇
   `Δscore = 变动房卡数×W_CHANGE + 步行代价 + 负载不均衡增量×W_BAL`，
   同分时最佳适配（剩余容量最小）。
2. **修复与精确兜底**：未安置块先尝试迁移同艇上一个可迁出的块腾位；
   仍失败则运行带前向检查、候选艇最佳适配排序的 DFS 精确装箱，
   节点预算封顶（默认 20 万），预算耗尽返回 `budget` 而非挂死。
   样例与全部测试均未触发兜底。
3. **局部搜索**：在合法解上做加权代价爬山——单块迁移邻域收敛后，
   再稀疏执行「两块换艇」邻域（O(B²) 全扫描取最优改善交换，评估预算封顶），
   交换后重新迁移收敛。全程无随机数、无时间依赖，同输入同输出（有测试守护）。

### 4.5 冗余：把第 5 条约束变成两次真实求解

`allocateShip` 对每个失效舷构造受限船队并调用同一个 `solvePlan`
（关闭稳定性目标、剥离旧锚点、放开全部艇种），再用独立校验器复核。
因此 `redundancy.portLost/starboardLost` 不是简单的容量数字，而是
**满足分组/无障碍/路线全部硬约束的完整应急装载方案**；容量不等式同时显式给出。

### 4.6 复排稳定性

新航次名单中延续乘客携带 `previousBoatId`（或直接给 `previousAllocation` 自动回填）。
锚点组优先回到旧艇；目标函数中 `stabilityWeight=1e6` 使任何步行/均衡收益都不可能
抵消 1 张房卡变动，等价于「先最小化变动人数，再优化步行与均衡」的词典序策略。
中途港新增的行动不便成员若使原锚定艇不再合规，对应组必然改艇——求解器会把变动
压缩到这些被迫组（样例 V2 实测达到该下界）。

### 4.7 独立校验

`validatePlan` 不信任求解器：从原始请求重建分组与安全图，逐条核对
乘客唯一性与引用、站-艇归属、按人重算容量、分组同艇、无障碍条件、
路线端点/逐边连通/是否触碰船员通道/独立重算安全可达/无台阶要求。
`allocateShip` 的 `ok` 以该校验结果为准；测试还会故意篡改方案验证校验器能抓出问题。

## 5. 样例船实测（种子 20261207，Apple Silicon / Node 26）

| 指标 | V1 首航 | V2 中途港复排 |
|---|---|---|
| 舱房 / 乘客 / 分组 | 720 / 1978 / 670 | 720 舱 / 1971 人 / 675 组 |
| 儿童 / 行动不便 | 524 / 96 | — |
| 救生艇 | 12 艘，总运力 2620（左 1310 / 右 1310） | 同 |
| 救生筏 | 12 只，总运力 1320 | 同 |
| 主方案负载率 | 0.66–0.85（均值 0.75） | — |
| 舱→站路线平均/最大代价 | 76.4 m / 305 m（无障碍无台阶最大 256 m） | — |
| 求解耗时（solvePlan） | ~134 ms | ~66 ms |
| `allocateShip` 总耗时（主+2 应急+校验） | ~1.0 s | ~1.1 s |
| 硬约束违例 / 冗余 | 0 / 两套应急均可行 | 0 / 两套应急均可行 |
| 房卡稳定性 | 无锚点 | 1833 张旧卡：**1820 不变，13 变动（3 组 / 4 舱）** |

V2 场景构造（`createReplanRequest`，种子 20261208）：48 间舱整舱下客由 130 名新乘客入住、
10 间舱各 1 人部分下客（共下船 145 人）；并**依据 V1 结果挑选 3 间锚定在非无障碍艇的在住舱**
新增 3 名行动不便同行者（1 轮椅 + 2 行动不便）、5 间舱新增儿童——使稳定性取舍被真实触发，
而不是人为指定答案。

## 6. 设计取舍（可按运营政策调整）

1. **主方案只分配救生艇，救生筏留作冗余储备**：符合救生艇/筏的职能划分，
   且样例艇运力（2620）> 全船（1978）。若希望主方案也可使用筏，传
   `options.allowedKinds: ['lifeboat','liferaft']`；若船本身没有救生艇，入口会自动放开。
2. **稳定性用超大权重标量实现**而非多目标词典序求解器：数值上保证变动人数绝对优先，
   同时让「步行距离 vs 负载均衡」可以用 `balanceWeight` 连续调权
   （调大 → 各艇更均衡；调小 → 乘客步行更短）。
3. **无障碍默认要求全程无台阶路线**：任务书明文只要求「靠电梯 + 平地登艇的站」，
   我们把电梯替代楼梯也升级为硬约束（更贴近真实无障碍疏散）；
   若要严格回到字面规则，设 `requireStepFreeForMobility: false`。
4. **冗余按题意采用「幸存舷艇 + 全部救生筏」**（筏视为两舷通用储备）；
   若运营上认为失效舷存放的筏也不可用，设 `ship.contingencyRaftScope: 'surviving-side'`，
   应急求解会自动只保留幸存舷资产。
5. **启发式 + 精确兜底 + 独立校验**：局部搜索不保证数学最优，但构造/修复/DFS 兜底保证
   尽量找到可行解，且最终方案必须通过独立校验；搜索预算与 DFS 节点预算均可配，
   规模再大时可把 Dijkstra 与邻域评估换成更激进的索引/并行（接口已隔离）。
6. **路线代价是边权米当量**：样例中走廊段按 20 m、电梯每层 7、楼梯每层 14 等赋值；
   接入真实船舶数据时把 `length` 换成实测距离/疏散时间即可，求解逻辑不变。

## 7. 目录结构

```
src/
  types.ts          全部领域类型与 AllocationInputError
  graph.ts          安全图构建、堆 Dijkstra、路径重建、船员通道复核
  groups.ts         并查集分组、输入规范化与结构校验
  eligibility.ts    Block×艇 适任性/代价矩阵、选项默认值
  solver.ts         三阶段求解器（锚点构造/修复/DFS 兜底/加权爬山+换艇）
  allocator.ts      服务入口：主方案 + 双舷失效冗余应急
  validate.ts       独立硬约束校验器
  sample.ts         确定性样例船（720 舱）与中途港复排场景生成器
  report.ts         中文摘要与 CSV/JSON 落盘
  server.ts         零依赖 HTTP 服务（/healthz、/api/v1/sample、/api/v1/allocate）
  cli.ts            demo / solve / sample 命令
  index.ts          公共 API 桶导出
  graph.test.ts     图与禁行约束测试
  allocator.test.ts 分组/无障碍/船员通道/冗余/稳定性/确定性/全规模回归
  server.test.ts    HTTP 端到端测试
examples/sample-request.json  60 舱可直接 solve 的请求样例
out/                demo 产物（gitignore）
dist/               编译产物（gitignore，npm test/demo/serve 自动构建）
```

## 8. 接入真实数据

服务只认 `AllocationRequest` JSON：把舱房名单映射为 `manifest.cabins/passengers`，
把船舶甲板/走廊/电梯/楼梯/集合站/艇筏与船员应急通道映射为 `ship.graph` 与设施表即可。
`POST /api/v1/allocate` 是无状态的，可直接挂在舱房/房卡系统之后；
中途港复排时把上一版 `Allocation` 作为 `manifest.previousAllocation` 传入，
或把每乘客的 `previousBoatId` 带入新名单。所有结论都带 `violations` 与校验明细，
调用方应在 `ok=false` 时把诊断（如某组无适任艇、冗余运力不足）返回给安全官人工处置。

## License

MIT
