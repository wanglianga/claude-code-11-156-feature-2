/**
 * 两种执行器组织方式，语义完全一致（同样的 Pre 合计、最终容量检查、净零自环处理），
 * 差别只在“为了找岀可发射变迁而检查多少弧”：
 *
 * - FullScanExecutor（全扫）：每步遍历全部变迁及其全部弧。
 *   少维护反向关系，但会重复检查与本次资源变化无关的弧。
 *
 * - IndexedExecutor（依赖索引）：维护 库所 -> 依赖变迁 索引。
 *   一步之后只重判受影响库所扇出的变迁，少做局部重判，
 *   但要多存索引，且高扇出库所（如共享资源）发生变化时会触发大面积重判。
 *
 * 两个执行器都只做整数运算，并记录真实的弧检查次数、受影响变迁数与索引大小，
 * 不把屏幕动画当作执行。
 */

import { Arc, NetDefinition, NetEngine, NetView, StepVector, buildView } from './engine';

export interface ExecutorCounters {
  /** 真实发生的弧检查次数（每次把一条弧的权与标记/容量比较计 1） */
  arcChecks: number;
  /** 被重判资格的变迁数（去重） */
  affectedTransitions: number;
}

export interface EnabledResult extends ExecutorCounters {
  enabled: string[];
}

export interface Executor {
  readonly name: string;
  readonly view: NetView;
  /** 当前维护的启用集合（变迁 id） */
  enabledSet(): Set<string>;
  /** 重新评估并返回当前可发射变迁（全扫=全部重判；索引式=按脏库所重判） */
  refresh(marking: Record<string, number>, dirtyPlaces?: string[]): EnabledResult;
  /** 应用一步后更新内部状态（索引式据此确定脏库所） */
  notifyApplied(marking: Record<string, number>, touchedPlaces: string[]): EnabledResult;
  /** 索引大小（条目数，含库所键）；全扫执行器为 0 */
  indexSize(): number;
}

/* ---------------- 全扫执行器 ---------------- */

export class FullScanExecutor implements Executor {
  readonly name = 'full-scan';
  readonly view: NetView;
  private enabled = new Set<string>();

  constructor(def: NetDefinition) {
    this.view = buildView(def);
  }

  enabledSet(): Set<string> {
    return new Set(this.enabled);
  }

  indexSize(): number {
    return 0;
  }

  refresh(marking: Record<string, number>): EnabledResult {
    let arcChecks = 0;
    const enabled = new Set<string>();
    for (const t of this.view.transitions) {
      // 与核心同构的逐条弧检查：每条 Pre / Post 弧都真实比较一次
      let ok = true;
      for (const arc of this.view.preArcs.get(t.id) ?? []) {
        arcChecks += 1;
        if ((marking[arc.source] ?? 0) < arc.weight) ok = false;
      }
      const projected: Record<string, number> = {};
      for (const arc of this.view.preArcs.get(t.id) ?? []) {
        projected[arc.source] = (projected[arc.source] ?? marking[arc.source] ?? 0) - arc.weight;
      }
      for (const arc of this.view.postArcs.get(t.id) ?? []) {
        arcChecks += 1;
        const place = this.view.placeById.get(arc.target)!;
        const next = (projected[arc.target] ?? marking[arc.target] ?? 0) + arc.weight;
        projected[arc.target] = next;
        if (next > place.capacity) ok = false;
      }
      if (ok) enabled.add(t.id);
    }
    this.enabled = enabled;
    return {
      enabled: [...enabled],
      arcChecks,
      affectedTransitions: this.view.transitions.length,
    };
  }

  notifyApplied(marking: Record<string, number>, _touchedPlaces?: string[]): EnabledResult {
    return this.refresh(marking);
  }
}

/* ---------------- 依赖索引执行器 ---------------- */

export class IndexedExecutor implements Executor {
  readonly name = 'dependency-index';
  readonly view: NetView;
  private enabled = new Set<string>();
  /** placeId -> 依赖它（读它的 Pre 或写它的 Post）的变迁 id */
  private readonly placeToTransitions = new Map<string, Set<string>>();

  constructor(def: NetDefinition) {
    this.view = buildView(def);
    for (const p of this.view.places) this.placeToTransitions.set(p.id, new Set());
    for (const t of this.view.transitions) {
      for (const arc of this.view.preArcs.get(t.id) ?? []) {
        this.placeToTransitions.get(arc.source)!.add(t.id);
      }
      for (const arc of this.view.postArcs.get(t.id) ?? []) {
        this.placeToTransitions.get(arc.target)!.add(t.id);
      }
    }
  }

  enabledSet(): Set<string> {
    return new Set(this.enabled);
  }

  /** 索引大小：库所键数 + 所有依赖条目数 */
  indexSize(): number {
    let entries = this.placeToTransitions.size;
    for (const set of this.placeToTransitions.values()) entries += set.size;
    return entries;
  }

  private evalOne(marking: Record<string, number>, tid: string): { ok: boolean; arcChecks: number } {
    let arcChecks = 0;
    let ok = true;
    const projected: Record<string, number> = {};
    for (const arc of this.view.preArcs.get(tid) ?? []) {
      arcChecks += 1;
      if ((marking[arc.source] ?? 0) < arc.weight) ok = false;
      projected[arc.source] = (projected[arc.source] ?? marking[arc.source] ?? 0) - arc.weight;
    }
    for (const arc of this.view.postArcs.get(tid) ?? []) {
      arcChecks += 1;
      const place = this.view.placeById.get(arc.target)!;
      const next = (projected[arc.target] ?? marking[arc.target] ?? 0) + arc.weight;
      projected[arc.target] = next;
      if (next > place.capacity) ok = false;
    }
    return { ok, arcChecks };
  }

  refresh(marking: Record<string, number>, dirtyPlaces?: string[]): EnabledResult {
    // 首次（未给脏库所）按全量建立；之后只重判脏库所扇出的变迁
    const candidates = new Set<string>();
    if (!dirtyPlaces || dirtyPlaces.length === 0) {
      for (const t of this.view.transitions) candidates.add(t.id);
    } else {
      for (const pid of dirtyPlaces) {
        for (const tid of this.placeToTransitions.get(pid) ?? []) candidates.add(tid);
      }
    }
    let arcChecks = 0;
    for (const tid of candidates) {
      const r = this.evalOne(marking, tid);
      arcChecks += r.arcChecks;
      if (r.ok) this.enabled.add(tid);
      else this.enabled.delete(tid);
    }
    return {
      enabled: [...this.enabled],
      arcChecks,
      affectedTransitions: candidates.size,
    };
  }

  notifyApplied(marking: Record<string, number>, touchedPlaces: string[]): EnabledResult {
    return this.refresh(marking, touchedPlaces);
  }
}

/* ---------------- 基准：2000 个互不相连的双库所循环 ---------------- */

export interface BenchCase {
  def: NetDefinition;
  /** 单动一环时发射的变迁 id */
  localTransitionId: string;
  /** 改动共享资源的变迁 id（带共享资源自环的那一半中取一个） */
  sharedTransitionId: string;
  /** 共享资源库所 id（若构造了的话） */
  sharedPlaceId: string | null;
}

/**
 * 构造 N 个互不相连的双库所循环：
 * 每个循环含库所 pA/pB（容量 1，初始 pA=1、pB=0）与两条相反变迁 tAB / tBA，
 * 弧权均为 1。tAB: pA->t->pB，tBA: pB->t->pA。
 * 给其中一半变迁（每环的 tAB，共 floor(N/2) 条）额外加共享资源库所 s 上的自环
 * （s -> t -> s，弧权 1，净变化 0，但输入资格必须真实检查）。
 */
export function buildBenchmark(ringCount: number, withSharedResource: boolean): BenchCase {
  const nodes: NetDefinition['nodes'] = [];
  const arcs: Arc[] = [];
  let localTransitionId = '';
  let sharedTransitionId = '';
  const sharedPlaceId = withSharedResource ? 'p_shared' : null;
  if (withSharedResource) {
    nodes.push({
      id: 'p_shared',
      kind: 'place',
      label: '共享资源 S',
      x: 0,
      y: 0,
      initialMarking: Math.floor(ringCount / 2),
      capacity: ringCount,
    });
  }

  for (let i = 0; i < ringCount; i++) {
    const pA = `p_${i}_A`;
    const pB = `p_${i}_B`;
    const tAB = `t_${i}_AB`;
    const tBA = `t_${i}_BA`;
    // 布局不参与执行，给个不重叠的坐标即可
    const col = (i % 50) * 140;
    const row = Math.floor(i / 50) * 120;
    nodes.push(
      { id: pA, kind: 'place', label: `P${i}A`, x: col, y: row, initialMarking: 1, capacity: 1 },
      { id: pB, kind: 'place', label: `P${i}B`, x: col + 80, y: row, initialMarking: 0, capacity: 1 },
      { id: tAB, kind: 'transition', label: `T${i}AB`, x: col + 40, y: row - 40 },
      { id: tBA, kind: 'transition', label: `T${i}BA`, x: col + 40, y: row + 40 },
    );
    // tAB: 消耗 pA 生产 pB
    arcs.push(
      { id: `a_${i}_1`, source: pA, target: tAB, weight: 1 },
      { id: `a_${i}_2`, source: tAB, target: pB, weight: 1 },
      { id: `a_${i}_3`, source: pB, target: tBA, weight: 1 },
      { id: `a_${i}_4`, source: tBA, target: pA, weight: 1 },
    );
    // 选不带共享自环的环 1（i=1 为奇数）做“单动一环”，保证局部场景只触及 2 个库所
    if (i === 1) localTransitionId = tBA;
    // 一半变迁（tAB）加共享资源自环：s -> tAB -> s，净零但必须查输入
    if (withSharedResource && i % 2 === 0) {
      arcs.push(
        { id: `a_${i}_s_in`, source: 'p_shared', target: tAB, weight: 1 },
        { id: `a_${i}_s_out`, source: tAB, target: 'p_shared', weight: 1 },
      );
      if (i === 0) sharedTransitionId = tAB;
    }
  }
  if (!sharedTransitionId) sharedTransitionId = localTransitionId;

  const def: NetDefinition = {
    id: 'bench-2000',
    name: `基准：${ringCount} 个双库所循环${withSharedResource ? ' + 共享资源自环' : ''}`,
    nodes,
    arcs,
    createdAt: 0,
    updatedAt: 0,
  };
  return { def, localTransitionId, sharedTransitionId, sharedPlaceId };
}

export interface BenchmarkReport {
  ringCount: number;
  withSharedResource: boolean;
  placeCount: number;
  transitionCount: number;
  arcCount: number;
  indexSize: number;
  scenarios: Array<{
    scenario: string;
    fullScan: ExecutorCounters;
    indexed: ExecutorCounters;
  }>;
}

/**
 * 跑基准并记录真实计数：
 * 1) 单动一环：只改变两个环内库所；
 * 2) 改动共享资源：高扇出库所变化，索引式会被扇出放大。
 */
export function runBenchmark(ringCount = 2000): BenchmarkReport {
  const bench = buildBenchmark(ringCount, true);
  const { def } = bench;
  const engine = new NetEngine(def);
  const full = new FullScanExecutor(def);
  const indexed = new IndexedExecutor(def);
  let run = engine.initialRun();

  // 初始启用集合（全量建立，两者口径一致后再比较增量场景）
  full.refresh(run.marking);
  indexed.refresh(run.marking);

  // 场景 1：单动环 1（i=1 为奇数，变迁不带共享自环），发射 t_1_AB，只触及该环两个库所
  const v1: StepVector = { t_1_AB: 1 };
  const applied1 = engine.applyStep(run, v1, 1)!;
  run = applied1.run;
  const fs1 = full.notifyApplied(run.marking, applied1.result.touchedPlaces);
  const ix1 = indexed.notifyApplied(run.marking, applied1.result.touchedPlaces);

  // 场景 2：耗尽共享资源（标记置 0）。所有挂了自环的 tAB（约 ringCount/2 条）
  // 都会因自环输入资格失败而被重判——高扇出库所一变，索引式被扇出放大。
  if (bench.sharedPlaceId) {
    run.marking[bench.sharedPlaceId] = 0;
  }
  const fs2 = full.notifyApplied(run.marking, bench.sharedPlaceId ? [bench.sharedPlaceId] : []);
  const ix2 = indexed.notifyApplied(run.marking, bench.sharedPlaceId ? [bench.sharedPlaceId] : []);

  return {
    ringCount,
    withSharedResource: true,
    placeCount: def.nodes.filter((n) => n.kind === 'place').length,
    transitionCount: def.nodes.filter((n) => n.kind === 'transition').length,
    arcCount: def.arcs.length,
    indexSize: indexed.indexSize(),
    scenarios: [
      {
        scenario: '单动一环（仅 2 个环内库所变化）',
        fullScan: { arcChecks: fs1.arcChecks, affectedTransitions: fs1.affectedTransitions },
        indexed: { arcChecks: ix1.arcChecks, affectedTransitions: ix1.affectedTransitions },
      },
      {
        scenario: '改动共享资源（高扇出库所变化）',
        fullScan: { arcChecks: fs2.arcChecks, affectedTransitions: fs2.affectedTransitions },
        indexed: { arcChecks: ix2.arcChecks, affectedTransitions: ix2.affectedTransitions },
      },
    ],
  };
}
