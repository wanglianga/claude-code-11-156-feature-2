/**
 * 加权标记网（Weighted Marking Net / Petri Net）领域模型与整数执行核心。
 *
 * 约束：
 * - 库所（Place）持有非负整数标记 m，正整数容量 cap。
 * - 弧权 Pre / Post 为非负整数，弧只能连接库所与变迁（双向皆可）。
 * - 节点与弧都有稳定身份（stable id），拖动只改布局坐标，不改变身份。
 *
 * 执行语义（全部用整数运算，不使用浮点）：
 * - 单变迁 t 可发射：对每个库所 p 同时满足
 *     m[p] >= Pre(t,p)                      （输入资格，自环也必须检查）
 *     m[p] - Pre(t,p) + Post(t,p) <= cap[p] （发射后不超容）
 * - 并发步（变迁 → 重复次数）按旧标记合计所有输入：
 *     总Pre[p] = Σ count_t * Pre(t,p)
 *     总Post[p] = Σ count_t * Post(t,p)
 *   全部库所同时满足 m >= 总Pre 且 m - 总Pre + 总Post <= cap 才原子应用；
 *   任何库所失败则整批保旧标记，并逐库所报告短缺/超容。
 * - 容量只约束步前/步后的标记，不要求“生产前先有空位”，
 *   因此两满库所 + 两条相反变迁组成的一步可以交换标记，而各自单发都超容。
 */

export type NodeKind = 'place' | 'transition';

export interface PlaceNode {
  id: string;
  kind: 'place';
  label: string;
  x: number;
  y: number;
  /** 初始（实验定义中的）非负整数标记 */
  initialMarking: number;
  /** 正整数容量 */
  capacity: number;
}

export interface TransitionNode {
  id: string;
  kind: 'transition';
  label: string;
  x: number;
  y: number;
}

export type NetNode = PlaceNode | TransitionNode;

export interface Arc {
  id: string;
  /** 弧源节点 id（库所→变迁 为输入弧 Pre；变迁→库所 为输出弧 Post） */
  source: string;
  /** 弧目标节点 id */
  target: string;
  /** 非负整数弧权 */
  weight: number;
}

export interface NetDefinition {
  id: string;
  name: string;
  nodes: NetNode[];
  arcs: Arc[];
  createdAt: number;
  updatedAt: number;
}

/** 已提交的一步：变迁 id → 重复次数（正整数） */
export type StepVector = Record<string, number>;

export interface SubmittedStep {
  /** 稳定序号，从 0 开始 */
  seq: number;
  /** 提交时间戳（ms） */
  at: number;
  /** 变迁重复次数向量 */
  vector: StepVector;
  /** 该步应用前的标记快照 */
  markingBefore: Record<string, number>;
  /** 该步应用后的标记快照 */
  markingAfter: Record<string, number>;
}

/** 运行期状态：当前标记 + 已提交（成功）的步 */
export interface RunState {
  /** 当前标记，placeId -> 非负整数 */
  marking: Record<string, number>;
  /** 已成功提交的原子步，按顺序排列 */
  steps: SubmittedStep[];
}

/** 单个库所上的违例说明（失败时逐库所列岀） */
export interface PlaceViolation {
  placeId: string;
  /** 需要的总输入弧权（短缺相关） */
  totalPre: number;
  /** 总输出弧权 */
  totalPost: number;
  /** 当前标记 */
  marking: number;
  /** 容量 */
  capacity: number;
  /** 短缺量：max(0, totalPre - marking) */
  shortfall: number;
  /** 超容量：max(0, (marking - totalPre + totalPost) - capacity) */
  overflow: number;
}

export interface StepCheckResult {
  ok: boolean;
  /** 总 Pre（按旧标记合计），placeId -> 权重和 */
  totalPre: Record<string, number>;
  /** 总 Post，placeId -> 权重和 */
  totalPost: Record<string, number>;
  /** 预测的下一步标记（无论成败都给出，便于预检展示） */
  projected: Record<string, number>;
  /** 失败时逐库所的资源短缺 / 超容说明；成功为空数组 */
  violations: PlaceViolation[];
  /** 该步实际涉及（总Pre 或 总Post 非零）的库所 id */
  touchedPlaces: string[];
  /** 该步包含的变迁 id（次数 > 0） */
  involvedTransitions: string[];
}

export interface ArcRef {
  arcId: string;
  /** 对端节点 id */
  otherId: string;
  weight: number;
}

export interface TransitionQualification {
  transitionId: string;
  enabled: boolean;
  /** 每条输入弧的资格：当前标记是否 >= 弧权（自环同样列出，不会因净变化 0 省略） */
  inputs: Array<{
    placeId: string;
    arcId: string;
    weight: number;
    marking: number;
    ok: boolean;
  }>;
  /** 每条输出弧发射后的容量检查 */
  outputs: Array<{
    placeId: string;
    arcId: string;
    weight: number;
    marking: number;
    capacity: number;
    /** 该库所同时计入其输入弧权后的预测标记 */
    projected: number;
    ok: boolean;
  }>;
  violations: PlaceViolation[];
}

/* ------------------------------------------------------------------ */
/* 整数校验工具                                                        */
/* ------------------------------------------------------------------ */

export function isNonNegInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
}

export function isPosInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
}

let idCounter = 0;

/** 生成稳定身份 id（编辑器内唯一）；不使用随机数，保证可复现 */
export function genId(prefix: 'p' | 't' | 'a'): string {
  idCounter += 1;
  return `${prefix}_${Date.now().toString(36)}_${idCounter}`;
}

/* ------------------------------------------------------------------ */
/* 只读索引视图：把弧拆成 Pre / Post 邻接表                             */
/* ------------------------------------------------------------------ */

export interface NetView {
  places: PlaceNode[];
  transitions: TransitionNode[];
  placeById: Map<string, PlaceNode>;
  transitionById: Map<string, TransitionNode>;
  /** transitionId -> 输入弧（库所 -> 变迁）列表 */
  preArcs: Map<string, Arc[]>;
  /** transitionId -> 输出弧（变迁 -> 库所）列表 */
  postArcs: Map<string, Arc[]>;
  /** placeId -> 依赖该库所作为输入的变迁（依赖索引执行器使用） */
  dependents: Map<string, string[]>;
}

export function buildView(def: NetDefinition): NetView {
  const places: PlaceNode[] = [];
  const transitions: TransitionNode[] = [];
  const placeById = new Map<string, PlaceNode>();
  const transitionById = new Map<string, TransitionNode>();
  for (const n of def.nodes) {
    if (n.kind === 'place') {
      places.push(n);
      placeById.set(n.id, n);
    } else {
      transitions.push(n);
      transitionById.set(n.id, n);
    }
  }
  const preArcs = new Map<string, Arc[]>(transitions.map((t) => [t.id, []]));
  const postArcs = new Map<string, Arc[]>(transitions.map((t) => [t.id, []]));
  const dependents = new Map<string, string[]>(places.map((p) => [p.id, []]));
  for (const arc of def.arcs) {
    const src = def.nodes.find((n) => n.id === arc.source);
    const dst = def.nodes.find((n) => n.id === arc.target);
    // 只允许库所 ↔ 变迁之间的连接
    if (!src || !dst || src.kind === dst.kind) continue;
    if (src.kind === 'place' && dst.kind === 'transition') {
      preArcs.get(dst.id)!.push(arc);
      dependents.get(src.id)!.push(dst.id);
    } else {
      postArcs.get(src.id)!.push(arc);
      // 输出弧也影响容量资格，依赖索引把它纳入，避免漏判超容
      dependents.get(dst.id)!.push(src.id);
    }
  }
  return { places, transitions, placeById, transitionById, preArcs, postArcs, dependents };
}

/* ------------------------------------------------------------------ */
/* 执行核心                                                            */
/* ------------------------------------------------------------------ */

export class NetEngine {
  readonly view: NetView;

  constructor(def: NetDefinition) {
    this.view = buildView(def);
  }

  initialRun(): RunState {
    const marking: Record<string, number> = {};
    for (const p of this.view.places) marking[p.id] = p.initialMarking;
    return { marking, steps: [] };
  }

  /** 把并发步向量汇总为每个库所的总 Pre / 总Post（按旧标记合计，不顺序发射） */
  aggregate(vector: StepVector): { totalPre: Record<string, number>; totalPost: Record<string, number>; involved: string[] } {
    const totalPre: Record<string, number> = {};
    const totalPost: Record<string, number> = {};
    const involved: string[] = [];
    for (const [tidRaw, countRaw] of Object.entries(vector)) {
      const count = countRaw;
      if (!isPosInt(count)) continue; // 次数必须为正整数，0/负数忽略
      const tid = tidRaw;
      if (!this.view.transitionById.has(tid)) continue;
      involved.push(tid);
      for (const arc of this.view.preArcs.get(tid) ?? []) {
        totalPre[arc.source] = (totalPre[arc.source] ?? 0) + arc.weight * count;
      }
      for (const arc of this.view.postArcs.get(tid) ?? []) {
        totalPost[arc.target] = (totalPost[arc.target] ?? 0) + arc.weight * count;
      }
    }
    return { totalPre, totalPost, involved };
  }

  /**
   * 预检一个并发步：不修改任何状态。
   * 对每个库所同时检查输入资格与最终容量，失败逐库所报告。
   */
  checkStep(marking: Record<string, number>, vector: StepVector): StepCheckResult {
    const { totalPre, totalPost, involved } = this.aggregate(vector);
    const projected: Record<string, number> = {};
    const violations: PlaceViolation[] = [];
    const touched = new Set<string>();

    for (const p of this.view.places) {
      const pre = totalPre[p.id] ?? 0;
      const post = totalPost[p.id] ?? 0;
      const m = marking[p.id] ?? 0;
      const next = m - pre + post;
      projected[p.id] = next;
      if (pre !== 0 || post !== 0) touched.add(p.id);
      const shortfall = Math.max(0, pre - m);
      const overflow = Math.max(0, next - p.capacity);
      if (shortfall > 0 || overflow > 0) {
        violations.push({
          placeId: p.id,
          totalPre: pre,
          totalPost: post,
          marking: m,
          capacity: p.capacity,
          shortfall,
          overflow,
        });
      }
    }
    return {
      ok: violations.length === 0,
      totalPre,
      totalPost,
      projected,
      violations,
      touchedPlaces: [...touched],
      involvedTransitions: involved,
    };
  }

  /** 单变迁发射资格（次数 1 的特例，保留语义一致性，含自环输入检查） */
  checkTransition(marking: Record<string, number>, transitionId: string): StepCheckResult {
    return this.checkStep(marking, { [transitionId]: 1 });
  }

  /** 点变迁查看每条输入/输出弧的资格解释 */
  qualify(marking: Record<string, number>, transitionId: string): TransitionQualification {
    const check = this.checkTransition(marking, transitionId);
    const inputs = (this.view.preArcs.get(transitionId) ?? []).map((arc) => {
      const m = marking[arc.source] ?? 0;
      return {
        placeId: arc.source,
        arcId: arc.id,
        weight: arc.weight,
        marking: m,
        ok: m >= arc.weight,
      };
    });
    const outputs = (this.view.postArcs.get(transitionId) ?? []).map((arc) => {
      const place = this.view.placeById.get(arc.target)!;
      const m = marking[arc.target] ?? 0;
      const preHere = check.totalPre[arc.target] ?? 0;
      const projected = m - preHere + arc.weight;
      return {
        placeId: arc.target,
        arcId: arc.id,
        weight: arc.weight,
        marking: m,
        capacity: place.capacity,
        projected,
        ok: projected <= place.capacity,
      };
    });
    return {
      transitionId,
      enabled: check.ok,
      inputs,
      outputs,
      violations: check.violations,
    };
  }

  /**
   * 原子应用一个并发步。
   * 成功：返回新 RunState（新标记 + 追加的步记录）；失败：返回 null，调用方保旧标记。
   */
  applyStep(run: RunState, vector: StepVector, at: number): { run: RunState; result: StepCheckResult } | null {
    const result = this.checkStep(run.marking, vector);
    if (!result.ok) return null;
    const markingBefore = { ...run.marking };
    const markingAfter = { ...run.marking };
    for (const p of this.view.places) {
      markingAfter[p.id] = result.projected[p.id];
    }
    const step: SubmittedStep = {
      seq: run.steps.length,
      at,
      vector: sortedVector(vector),
      markingBefore,
      markingAfter,
    };
    return {
      run: { marking: markingAfter, steps: [...run.steps, step] },
      result,
    };
  }

  /**
   * 撤一步：恢复该步应用前的整批标记快照，并移除该步记录。
   * 是整批快照恢复，不拆成顺序回滚。
   */
  undoLast(run: RunState): RunState {
    if (run.steps.length === 0) return run;
    const last = run.steps[run.steps.length - 1];
    return {
      marking: { ...last.markingBefore },
      steps: run.steps.slice(0, -1),
    };
  }

  /** 点标记追本次变化来源：相对上一步，每个库所的标记增减来自哪些变迁的多少弧权 */
  explainLastDelta(run: RunState): Record<string, { from: number; to: number; delta: number; consumed: Array<{ transitionId: string; weight: number }>; produced: Array<{ transitionId: string; weight: number }> }> | null {
    if (run.steps.length === 0) return null;
    const step = run.steps[run.steps.length - 1];
    const out: ReturnType<NetEngine['explainLastDelta']> = {};
    for (const p of this.view.places) {
      const from = step.markingBefore[p.id] ?? 0;
      const to = step.markingAfter[p.id] ?? 0;
      if (from === to) continue;
      const consumed: Array<{ transitionId: string; weight: number }> = [];
      const produced: Array<{ transitionId: string; weight: number }> = [];
      for (const [tid, count] of Object.entries(step.vector)) {
        for (const arc of this.view.preArcs.get(tid) ?? []) {
          if (arc.source === p.id) consumed.push({ transitionId: tid, weight: arc.weight * count });
        }
        for (const arc of this.view.postArcs.get(tid) ?? []) {
          if (arc.target === p.id) produced.push({ transitionId: tid, weight: arc.weight * count });
        }
      }
      out[p.id] = { from, to, delta: to - from, consumed, produced };
    }
    return out;
  }
}

function sortedVector(v: StepVector): StepVector {
  const out: StepVector = {};
  for (const k of Object.keys(v).sort()) out[k] = v[k];
  return out;
}
