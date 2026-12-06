/**
 * 邮轮救生艇 / 集合站分配服务 —— 领域模型与输入输出类型。
 *
 * 业务约束（对应任务书）：
 *  1. 同一舱房的乘客必须同艇；显式同行关系（含跨舱房家庭）经并查集合并为不可拆分的“分配组”。
 *  2. 带孩子的家庭必须同艇 —— 儿童与同舱成人/同行关系天然落在同一分配组。
 *  3. 行动不便乘客只能分到“靠电梯 + 可平地登艇”的艇/站；默认还要求全程无台阶路线（可配置）。
 *  4. 乘客前往集合站的路线不得穿过船员应急通道（图中禁用节点/边，最短路按安全图计算）。
 *  5. 任一舷生命艇失效时，另一舷的艇 + 全部救生筏必须能装下全船 —— 求解器会真正跑两遍应急预案装载。
 *  6. 中途港上下客后，房卡已印艇号作为稳定性锚点，在可行解中最小化变动人数（词典序第一优化目标）。
 */

/** 船舷 */
export type Side = 'port' | 'starboard';

/** 行动能力需求等级，severity 递增 */
export type MobilityNeed = 'none' | 'reduced-mobility' | 'wheelchair';

/** 乘客（舱房名单中的人） */
export interface Passenger {
  /** 乘客唯一 ID（与房卡/名单一致，中途港复排时用它延续旧艇号） */
  id: string;
  /** 姓名（仅用于报告/CSV，可选） */
  name?: string;
  /** 所在舱房 ID，必须存在于 Manifest.cabins */
  cabinId: string;
  /** 年龄（可选；用于判定儿童） */
  age?: number;
  /** 显式儿童标记；未提供时按 childAgeThreshold 由 age 判定 */
  isChild?: boolean;
  /** 行动不便等级，默认 'none' */
  mobility?: MobilityNeed;
  /**
   * 同行关系组 ID：共享同一 ID 的乘客必须同艇（可跨舱房，例如分住相邻舱的一家人）。
   * 也可以用 Manifest.companionRelations 边来表达，两者会一起进入并查集。
   */
  companionGroupId?: string;
  /** 家庭 ID：同一家族成员即使没有显式关系边也合并（可选的便利字段） */
  familyId?: string;
  /** 中途港前房卡上已印的艇号（稳定性锚点） */
  previousBoatId?: string;
  /** 房卡上已印的集合站（仅记录/核对用） */
  previousStationId?: string;
}

/** 舱房 */
export interface Cabin {
  id: string;
  /** 房号字符串，如 "801" */
  number?: string;
  /** 所在甲板 ID */
  deckId: string;
  /** 舱门在路线图上的节点 ID */
  nodeId: string;
  /** 舱型（仅展示） */
  category?: 'inside' | 'oceanview' | 'balcony' | 'suite' | 'family' | string;
}

export type GraphNodeKind =
  | 'cabin-door'
  | 'corridor'
  | 'junction'
  | 'elevator'
  | 'stair'
  | 'lobby'
  | 'muster'
  | 'embarkation'
  | 'crew-passage'
  | 'crew-stair';

/** 路线图节点：舱门、走廊、电梯、楼梯、集合站、登艇点、船员通道等 */
export interface RouteNode {
  id: string;
  deckId: string;
  kind: GraphNodeKind;
  name?: string;
  /** 标记为船员应急通道节点 —— 乘客路线硬禁入 */
  crewEmergency?: boolean;
  /** 平面坐标（米），仅用于样例生成与展示，不参与求解 */
  x?: number;
  y?: number;
}

/** 路线图边（走廊段 / 垂直交通 / 连接段） */
export interface RouteEdge {
  id?: string;
  from: string;
  to: string;
  /** 通行代价（近似米数/耗时权重），缺省为 1 */
  length?: number;
  /** true 表示有向边；默认无向（走廊双向通行） */
  directed?: boolean;
  /** 船员应急通道边 —— 乘客路线硬禁行 */
  crewEmergency?: boolean;
  /** 含台阶（楼梯边为 true）；行动不便者的无台阶路线会规避 */
  hasSteps?: boolean;
  /** 电梯边（垂直、无台阶） */
  isElevator?: boolean;
}

/** 乘客步行路线图 */
export interface RouteGraph {
  nodes: RouteNode[];
  edges: RouteEdge[];
  /** 额外显式禁用的节点 ID（与节点 crewEmergency 标记取并集） */
  forbiddenNodeIds?: string[];
  /** 额外显式禁用的边 ID（与边 crewEmergency 标记取并集；边也可用 id 引用） */
  forbiddenEdgeIds?: string[];
}

/** 甲板 */
export interface Deck {
  id: string;
  name: string;
  /** 垂直层级序号，相邻甲板差 1，用于生成垂直交通 */
  level: number;
}

/** 集合站 */
export interface MusterStation {
  id: string;
  name: string;
  deckId: string;
  /** 集合站在路线图上的节点 ID（路线终点） */
  nodeId: string;
  /** 是否紧邻电梯（行动不便乘客硬性条件之一） */
  nearElevator: boolean;
  /** 邻近电梯节点 ID 列表（用于展示/校验） */
  elevatorNodeIds?: string[];
  note?: string;
}

export type BoatKind = 'lifeboat' | 'liferaft';

/** 救生艇 / 救生筏 */
export interface Boat {
  /** 艇号，如 "LB-01"；输出的“艇号”即此 ID */
  id: string;
  label?: string;
  kind: BoatKind;
  /** 所在舷 */
  side: Side;
  /** 所在甲板 ID（任务书要求输入各艇所在甲板） */
  deckId: string;
  /** 额定乘员数 */
  capacity: number;
  /** 对应集合站 ID（乘客先到集合站，再由该站登艇） */
  stationId: string;
  /** 登艇点在路线图上的节点 ID */
  embarkNodeId: string;
  /** 能否平地登艇（无台阶/平接坡道）—— 行动不便乘客硬性条件之二 */
  levelEmbarkation: boolean;
}

/** 显式同行关系边 */
export interface CompanionRelation {
  passengerA: string;
  passengerB: string;
  type?: 'family' | 'companion' | 'group';
}

/** 船舶描述：甲板、路线图、集合站、艇筏 */
export interface Ship {
  name?: string;
  decks: Deck[];
  graph: RouteGraph;
  stations: MusterStation[];
  boats: Boat[];
  /**
   * 一舷失效应急预案中，救生筏是否视为两舷通用储备。
   * 默认 'all'：按题意“另一舷的艇加救生筏”，全部救生筏计入幸存侧运力；
   * 'surviving-side'：只计幸存舷一侧存放的筏（更保守）。
   */
  contingencyRaftScope?: 'all' | 'surviving-side';
}

/** 航次舱房名单 */
export interface Manifest {
  voyageId?: string;
  cabins: Cabin[];
  passengers: Passenger[];
  companionRelations?: CompanionRelation[];
  /**
   * 上一航次/中途港前的分配结果。提供后会自动把其中的 boatId 回填为
   * 乘客的 previousBoatId（若乘客未自带），用于房卡稳定性优化。
   */
  previousAllocation?: Allocation;
  /** 儿童年龄阈值（岁），age < 阈值视为儿童，默认 12 */
  childAgeThreshold?: number;
}

/** 分配选项（取舍开关） */
export interface AllocateOptions {
  /**
   * 行动不便乘客是否额外要求“全程无台阶”路线（默认 true）。
   * 任务书明文硬约束是“靠电梯且能平地登艇的站”；此开关把通行无障碍
   * （电梯替代楼梯）也作为硬约束，更贴近真实无障碍疏散，可关闭以回到字面规则。
   */
  requireStepFreeForMobility?: boolean;
  /** 局部搜索最大轮数（默认 80） */
  maxSearchPasses?: number;
  /** 邻域评估预算（默认 3_000_000） */
  evaluationBudget?: number;
  /** 精确回溯打包的节点预算（默认 200_000） */
  exactNodeBudget?: number;
  /** 是否生成每条舱房的路线明细（默认 true） */
  computeRoutes?: boolean;
  /** 是否启用稳定性目标（应急预案内部关闭） */
  optimizeStability?: boolean;
  /**
   * 本次求解允许使用的艇种；默认（allocateShip 主方案）为 ['lifeboat']，
   * 即乘客分配到救生艇、救生筏仅作一舷失效储备；应急预案传 undefined 表示全部可用。
   */
  allowedKinds?: BoatKind[];
  /** 每变动 1 张房卡的代价权重（默认 1_000_000，确保稳定性近似词典序第一目标） */
  stabilityWeight?: number;
  /** 负载不均衡项权重（默认 2；与步行米数同量纲权衡，调大则更追求各艇均衡） */
  balanceWeight?: number;
}

/** 一次分配请求 */
export interface AllocationRequest {
  ship: Ship;
  manifest: Manifest;
  options?: AllocateOptions;
}

/** 单个乘客的分配结果 */
export interface Assignment {
  passengerId: string;
  cabinId: string;
  blockId: string;
  stationId: string;
  boatId: string;
  side: Side;
}

/** 不可拆分分配组（同舱 + 同行关系并查集连通分量）的分配结果 */
export interface BlockAssignment {
  blockId: string;
  boatId: string;
  stationId: string;
  /** 组内全部乘客 ID（有序） */
  passengerIds: string[];
  /** 组内舱房 ID（跨舱同行时可能多个） */
  cabinIds: string[];
  /** 组总人数 */
  size: number;
  /** 儿童数 */
  children: number;
  /** 组内最高行动不便等级 */
  mobility: MobilityNeed;
  /** 稳定性锚点艇（多数成员旧房卡艇号），无则 undefined */
  anchorBoatId?: string;
  /** 被分到本艇后，房卡艇号需要重印的乘客数 */
  changedPassengers: number;
  /** 组内各舱到集合站的最大安全步行代价（米当量，瓶颈舱） */
  walkDistance: number;
  /** 组内各舱步行代价明细 */
  cabinWalks: { cabinId: string; distance: number; stepFree: boolean }[];
}

/** 一条舱房 → 集合站的推荐路线 */
export interface CabinRoute {
  cabinId: string;
  stationId: string;
  boatId: string;
  /** 路线代价（边权和） */
  distance: number;
  /** 途经节点 ID（含起终点） */
  pathNodeIds: string[];
  /** 是否经过电梯边 */
  usesElevator: boolean;
  /** 是否经过台阶边 */
  hasSteps: boolean;
  /** 是否为无台阶路线 */
  stepFree: boolean;
}

/** 艇负载汇总 */
export interface BoatLoad {
  boatId: string;
  kind: BoatKind;
  side: Side;
  stationId: string;
  capacity: number;
  loaded: number;
  loadRatio: number;
  blockIds: string[];
  passengerIds: string[];
}

/** 中途港变动统计 */
export interface ChangeSummary {
  totalPassengers: number;
  /** 房卡艇号发生变化的乘客数 */
  changedPassengers: number;
  /** 发生变动的分配组数 */
  changedBlocks: number;
  /** 涉及需重印房卡的舱房数 */
  cabinsWithChanges: number;
  /** 旧艇 → 新艇的人次分布（按数量降序） */
  moves: { fromBoatId?: string; toBoatId: string; count: number }[];
  /** 保持原艇的乘客数 */
  unchangedPassengers: number;
}

/** 违例/诊断条目 */
export interface Violation {
  code:
    | 'PASSENGER_UNASSIGNED'
    | 'UNKNOWN_BOAT'
    | 'UNKNOWN_STATION'
    | 'STATION_BOAT_MISMATCH'
    | 'CAPACITY_EXCEEDED'
    | 'GROUP_SPLIT'
    | 'ACCESSIBLE_STATION_REQUIRED'
    | 'CREW_PASSAGE_ON_ROUTE'
    | 'NO_SAFE_ROUTE'
    | 'STEP_FREE_REQUIRED'
    | 'REDUNDANCY_CAPACITY'
    | 'REDUNDANCY_PLAN_FAILED'
    | 'INPUT_ERROR';
  message: string;
  passengerIds?: string[];
  blockId?: string;
  boatId?: string;
  stationId?: string;
  cabinId?: string;
}

/** 求解统计 */
export interface SolveStats {
  elapsedMs: number;
  passengers: number;
  cabins: number;
  blocks: number;
  /** 本次求解实际参与的艇/筏数（受 allowedKinds 与应急舷过滤影响） */
  boats: number;
  /** 输入船舶的艇/筏总数 */
  boatsTotal?: number;
  stations: number;
  graphNodes: number;
  graphEdges: number;
  algorithm: string;
  hillClimbMoves: number;
  exactFallbackUsed: boolean;
  exactNodes?: number;
  unplacedBlocks?: number;
}

/** 一套可独立校验的分配方案（主方案与应急预案共用） */
export interface PlanResult {
  assignments: Assignment[];
  blockAssignments: BlockAssignment[];
  routes: CabinRoute[];
  boatLoads: BoatLoad[];
  violations: Violation[];
}

/** 一舷失效的应急预案装载方案 */
export interface ContingencyPlan extends PlanResult {
  scenario: 'port-lost' | 'starboard-lost';
  lostSide: Side;
  survivingSide: Side;
  /** 该场景允许使用的艇/筏 ID */
  assetBoatIds: string[];
  /** 可用运力合计 */
  capacity: number;
  required: number;
  capacityCheckPassed: boolean;
  feasible: boolean;
  stats: SolveStats;
}

/** 一舷失效冗余报告 */
export interface RedundancyReport {
  /** 全船乘客数 */
  required: number;
  /** 左舷生命艇总容量（不含筏） */
  portLifeboatCapacity: number;
  /** 右舷生命艇总容量 */
  starboardLifeboatCapacity: number;
  /** 救生筏总容量 */
  raftCapacity: number;
  portLost: ContingencyPlan;
  starboardLost: ContingencyPlan;
  /** 两条不等式 + 两套应急装载全部成立 */
  ok: boolean;
}

/** 完整分配结果 */
export interface Allocation extends PlanResult {
  version: 1;
  voyageId?: string;
  /** 生成时间 ISO 字符串 */
  createdAt: string;
  /** 仅复排场景（存在旧艇号锚点）时给出 */
  changes?: ChangeSummary;
  redundancy: RedundancyReport;
  /** 全部硬约束与冗余要求均满足 */
  ok: boolean;
  stats: SolveStats;
}

/** 输入结构错误（不可求解） */
export class AllocationInputError extends Error {
  readonly issues: string[];
  constructor(issues: string[]) {
    super(`分配输入不合法：\n - ${issues.join('\n - ')}`);
    this.name = 'AllocationInputError';
    this.issues = issues;
  }
}
