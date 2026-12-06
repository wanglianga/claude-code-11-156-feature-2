import { describe, it, expect, beforeEach } from 'vitest';
import 'fake-indexeddb/auto';
import {
  Arc,
  NetDefinition,
  NetEngine,
  NetNode,
  RunState,
  genId,
  isNonNegInt,
  isPosInt,
} from '../engine';
import { FullScanExecutor, IndexedExecutor, buildBenchmark, runBenchmark } from '../executors';
import { ExperimentRecord, _resetDatabaseConnection, experimentStore } from '../storage';

/** 测试辅助：直接构造网定义 */
function makeDef(nodes: NetNode[], arcs: Arc[], name = 'test'): NetDefinition {
  return { id: genId('p').replace(/^p_/, 'd_'), name, nodes, arcs, createdAt: 0, updatedAt: 0 };
}

function place(id: string, initialMarking: number, capacity: number, x = 0, y = 0): NetNode {
  return { id, kind: 'place', label: id, x, y, initialMarking, capacity };
}
function transition(id: string, x = 0, y = 0): NetNode {
  return { id, kind: 'transition', label: id, x, y };
}
function arc(id: string, source: string, target: string, weight: number): Arc {
  return { id, source, target, weight };
}

describe('整数校验工具', () => {
  it('区分非负整数 / 正整数，拒绝浮点与负数', () => {
    expect(isNonNegInt(0)).toBe(true);
    expect(isNonNegInt(3)).toBe(true);
    expect(isNonNegInt(-1)).toBe(false);
    expect(isNonNegInt(1.5)).toBe(false);
    expect(isPosInt(1)).toBe(true);
    expect(isPosInt(0)).toBe(false);
  });
});

describe('单变迁发射与自环', () => {
  it('自环净变化为 0 也不能省掉输入资格：m=0 时禁用，m=1 时可用且标记不变', () => {
    const def = makeDef(
      [place('p', 0, 5), transition('t')],
      [arc('a1', 'p', 't', 1), arc('a2', 't', 'p', 1)],
    );
    const engine = new NetEngine(def);
    let run = engine.initialRun();
    const q0 = engine.qualify(run.marking, 't');
    expect(q0.enabled).toBe(false);
    expect(q0.inputs[0].ok).toBe(false); // 自环输入弧被真实检查
    expect(engine.checkTransition(run.marking, 't').ok).toBe(false);

    // 给一枚标记后自环可发射，发射后净变化 0
    run.marking.p = 1;
    const q1 = engine.qualify(run.marking, 't');
    expect(q1.enabled).toBe(true);
    const applied = engine.applyStep(run, { t: 1 }, 1)!;
    expect(applied.run.marking.p).toBe(1);
  });

  it('容量边界：发射后恰好等于容量允许，超过 1 枚拒绝', () => {
    const def = makeDef(
      [place('p', 0, 2), transition('t')],
      [arc('a1', 't', 'p', 2)],
    );
    const engine = new NetEngine(def);
    const run = engine.initialRun();
    expect(engine.checkTransition(run.marking, 't').ok).toBe(true);
    const applied = engine.applyStep(run, { t: 1 }, 1)!;
    expect(applied.run.marking.p).toBe(2);

    const defOver = makeDef(
      [place('p', 0, 1), transition('t')],
      [arc('a1', 't', 'p', 2)],
    );
    const engineOver = new NetEngine(defOver);
    const check = engineOver.checkTransition(engineOver.initialRun().marking, 't');
    expect(check.ok).toBe(false);
    expect(check.violations[0].overflow).toBe(1);
  });

  it('无输入生产变迁与无输出消费变迁', () => {
    const def = makeDef(
      [place('p', 2, 5), transition('producer'), transition('consumer')],
      [
        arc('out', 'producer', 'p', 3),
        arc('in', 'p', 'consumer', 2),
      ],
    );
    const engine = new NetEngine(def);
    let run = engine.initialRun();
    // 生产者无输入：只受容量约束，2+3=5 恰好满容
    expect(engine.checkTransition(run.marking, 'producer').ok).toBe(true);
    run = engine.applyStep(run, { producer: 1 }, 1)!.run;
    expect(run.marking.p).toBe(5);
    // 再生产必超容：5 + 3 - 5 = 3
    expect(engine.checkTransition(run.marking, 'producer').violations[0].overflow).toBe(3);
    // 消费者无输出：消耗 2 枚到 3
    run = engine.applyStep(run, { consumer: 1 }, 2)!.run;
    expect(run.marking.p).toBe(3);
  });

  it('零标记变迁无输入无输出可发射但不改变任何库所', () => {
    const def = makeDef([transition('t')], []);
    const engine = new NetEngine(def);
    const run = engine.initialRun();
    const applied = engine.applyStep(run, { t: 1 }, 1)!;
    expect(applied.result.touchedPlaces).toEqual([]);
    expect(applied.run.steps).toHaveLength(1);
  });
});

describe('并发步原子语义', () => {
  it('一库所 1 枚标记、两条各耗 1 的变迁不能同发，旧标记保留', () => {
    const def = makeDef(
      [place('p', 1, 5), transition('tA'), transition('tB')],
      [arc('a1', 'p', 'tA', 1), arc('a2', 'p', 'tB', 1)],
    );
    const engine = new NetEngine(def);
    const run = engine.initialRun();
    const check = engine.checkStep(run.marking, { tA: 1, tB: 1 });
    expect(check.ok).toBe(false);
    expect(check.violations).toHaveLength(1);
    expect(check.violations[0].shortfall).toBe(1); // 合计需要 2，只有 1
    // 原子失败：applyStep 返回 null，原标记不动
    expect(engine.applyStep(run, { tA: 1, tB: 1 }, 1)).toBeNull();
    expect(run.marking.p).toBe(1);
    expect(run.steps).toHaveLength(0);
  });

  it('给其中一条次数 2 同样失败（合计 2 > 1），不能先发一条再借', () => {
    const def = makeDef(
      [place('p', 1, 5), transition('tA')],
      [arc('a1', 'p', 'tA', 1)],
    );
    const engine = new NetEngine(def);
    const run = engine.initialRun();
    expect(engine.checkStep(run.marking, { tA: 2 }).ok).toBe(false);
    expect(engine.applyStep(run, { tA: 2 }, 1)).toBeNull();
    expect(run.marking.p).toBe(1);
  });

  it('两满库所 + 两相反变迁组成一步可交换标记，各自单发都超容', () => {
    const def = makeDef(
      [place('p1', 1, 1), place('p2', 1, 1), transition('t1'), transition('t2')],
      [
        arc('a1', 'p1', 't1', 1), // t1 消耗 p1
        arc('a2', 't1', 'p2', 1), // 生产到 p2（满容）
        arc('a3', 'p2', 't2', 1), // t2 消耗 p2
        arc('a4', 't2', 'p1', 1), // 生产到 p1（满容）
      ],
    );
    const engine = new NetEngine(def);
    const run = engine.initialRun();
    // 单发都因超容失败
    const single1 = engine.checkTransition(run.marking, 't1');
    expect(single1.ok).toBe(false);
    expect(single1.violations[0].placeId).toBe('p2');
    expect(single1.violations[0].overflow).toBe(1);
    expect(engine.checkTransition(run.marking, 't2').ok).toBe(false);
    // 合成一步：每库所总Pre=总Post=1，最终标记仍为 1，原子成功
    const step = engine.checkStep(run.marking, { t1: 1, t2: 1 });
    expect(step.ok).toBe(true);
    expect(step.projected.p1).toBe(1);
    expect(step.projected.p2).toBe(1);
    const applied = engine.applyStep(run, { t1: 1, t2: 1 }, 1)!;
    expect(applied.run.marking.p1).toBe(1);
    expect(applied.run.marking.p2).toBe(1);
    expect(applied.run.steps).toHaveLength(1);
  });

  it('失败逐库所列岀短缺与超容，且多个库所问题一并报告', () => {
    const def = makeDef(
      [place('pShort', 0, 5), place('pFull', 5, 5), transition('t')],
      [
        arc('in', 'pShort', 't', 2),
        arc('out', 't', 'pFull', 1),
      ],
    );
    const engine = new NetEngine(def);
    const check = engine.checkStep(engine.initialRun().marking, { t: 1 });
    expect(check.ok).toBe(false);
    const byPlace = new Map(check.violations.map((v) => [v.placeId, v]));
    expect(byPlace.get('pShort')!.shortfall).toBe(2);
    expect(byPlace.get('pFull')!.overflow).toBe(1);
  });

  it('重复次数按旧标记合计弧权（权 2 × 次数 3 = 6）', () => {
    const def = makeDef(
      [place('p', 6, 10), transition('t')],
      [arc('in', 'p', 't', 2), arc('out', 't', 'p', 1)],
    );
    const engine = new NetEngine(def);
    const run = engine.initialRun();
    const applied = engine.applyStep(run, { t: 3 }, 1)!;
    // 6 - 6 + 3 = 3
    expect(applied.run.marking.p).toBe(3);
    expect(applied.result.totalPre.p).toBe(6);
    expect(applied.result.totalPost.p).toBe(3);
  });
});

describe('撤一步与标记溯源', () => {
  it('撤销恢复整批标记快照，不拆顺序回滚', () => {
    const def = makeDef(
      [place('p', 10, 100), transition('t')],
      [arc('in', 'p', 't', 1), arc('out', 't', 'p', 2)],
    );
    const engine = new NetEngine(def);
    let run = engine.initialRun();
    run = engine.applyStep(run, { t: 2 }, 1)!.run; // 10-2+4=12
    run = engine.applyStep(run, { t: 3 }, 2)!.run; // 12-3+6=15
    expect(run.marking.p).toBe(15);
    run = engine.undoLast(run);
    expect(run.marking.p).toBe(12); // 整批回到上一步快照
    expect(run.steps).toHaveLength(1);
    run = engine.undoLast(run);
    expect(run.marking.p).toBe(10);
    expect(run.steps).toHaveLength(0);
    // 无步可撤时原样返回
    const before = run;
    expect(engine.undoLast(run)).toBe(before);
  });

  it('点标记追溯本次变化来源（哪些变迁消耗/生产了多少）', () => {
    const def = makeDef(
      [place('p', 5, 100), transition('tA'), transition('tB')],
      [
        arc('inA', 'p', 'tA', 1),
        arc('outA', 'tA', 'p', 3),
        arc('inB', 'p', 'tB', 2),
      ],
    );
    const engine = new NetEngine(def);
    let run = engine.initialRun();
    run = engine.applyStep(run, { tA: 1, tB: 1 }, 1)!.run; // 5-3+3=5
    engine.explainLastDelta(run); // 净变化 0 → 不出现在 delta 中
    // 改为只发 tA 验证来源
    run = engine.applyStep(run, { tA: 1 }, 2)!.run; // 5-1+3=7
    const d2 = engine.explainLastDelta(run)!;
    expect(d2.p.from).toBe(5);
    expect(d2.p.to).toBe(7);
    expect(d2.p.consumed).toEqual([{ transitionId: 'tA', weight: 1 }]);
    expect(d2.p.produced).toEqual([{ transitionId: 'tA', weight: 3 }]);
  });
});

describe('双执行器：语义一致与真实计数', () => {
  function demoNet(): NetDefinition {
    // 5 个库所、4 条变迁的小网：两个互不相连的双库所循环 + 高扇出共享库所，
    // shared 上的净零自环挂在 t1/t2/t3 三条变迁上（扇出 3）。
    return makeDef(
      [
        place('p1', 1, 2, 0, 0),
        place('p2', 0, 2, 100, 0),
        place('p3', 0, 2, 200, 0),
        place('p4', 1, 2, 300, 0),
        place('shared', 2, 10, 50, 100),
        transition('t1', 50, 0),
        transition('t2', 50, 60),
        transition('t3', 150, 30),
        transition('t4', 250, 30),
      ],
      [
        // 循环 1：t1 / t2 在 p1、p2 间交换
        arc('a1', 'p1', 't1', 1),
        arc('a2', 't1', 'p2', 1),
        arc('a3', 'p2', 't2', 1),
        arc('a4', 't2', 'p1', 1),
        // 循环 2：t3 / t4 在 p3、p4 间交换
        arc('a9', 'p3', 't3', 1),
        arc('a10', 't3', 'p4', 1),
        arc('a11', 'p4', 't4', 1),
        arc('a12', 't4', 'p3', 1),
        // 共享资源净零自环，扇出到 t1/t2/t3
        arc('a5', 'shared', 't1', 1),
        arc('a6', 't1', 'shared', 1),
        arc('a7', 'shared', 't2', 1),
        arc('a8', 't2', 'shared', 1),
        arc('a13', 'shared', 't3', 1),
        arc('a14', 't3', 'shared', 1),
      ],
    );
  }

  it('两执行器启用集合与核心判定完全一致', () => {
    const def = demoNet();
    const engine = new NetEngine(def);
    const marking = engine.initialRun().marking;
    const full = new FullScanExecutor(def).refresh(marking);
    const indexed = new IndexedExecutor(def).refresh(marking);
    const expected = def.nodes
      .filter((n) => n.kind === 'transition')
      .filter((t) => engine.checkTransition(marking, t.id).ok)
      .map((t) => t.id)
      .sort();
    expect([...full.enabled].sort()).toEqual(expected);
    expect([...indexed.enabled].sort()).toEqual(expected);
  });

  it('索引式局部重判：单环动作只查少数弧，全扫始终查全部弧', () => {
    const def = demoNet();
    const engine = new NetEngine(def);
    const indexed = new IndexedExecutor(def);
    const full = new FullScanExecutor(def);
    let run = engine.initialRun();
    indexed.refresh(run.marking);
    full.refresh(run.marking);
    // 发射环 2 的 t4（不触碰共享库所）：脏库所仅 p3/p4
    run = engine.applyStep(run, { t4: 1 }, 1)!.run;
    const ix = indexed.notifyApplied(run.marking, ['p3', 'p4']);
    const fs = full.notifyApplied(run.marking, ['p3', 'p4']);
    expect(ix.arcChecks).toBeLessThan(fs.arcChecks);
    expect(ix.affectedTransitions).toBeLessThan(fs.affectedTransitions);
    // 两执行器启用集合仍一致
    expect([...indexed.enabledSet()].sort()).toEqual([...full.enabledSet()].sort());
  });

  it('高扇出库所变化时索引式受影响变迁被放大', () => {
    const def = demoNet();
    const engine = new NetEngine(def);
    const indexed = new IndexedExecutor(def);
    const run = engine.initialRun();
    indexed.refresh(run.marking);
    // shared 是 t1/t2/t3 三条变迁的依赖
    run.marking.shared = 0;
    const r = indexed.notifyApplied(run.marking, ['shared']);
    expect(r.affectedTransitions).toBe(3);
    expect([...indexed.enabledSet()].sort()).toEqual(
      def.nodes
        .filter((n) => n.kind === 'transition')
        .filter((t) => engine.checkTransition(run.marking, t.id).ok)
        .map((t) => t.id)
        .sort(),
    );
  });

  it('索引大小随依赖条目增长，全扫索引为 0', () => {
    const def = demoNet();
    expect(new FullScanExecutor(def).indexSize()).toBe(0);
    // 5 个库所键 + 依赖条目（p1:2 p2:2 p3:2 p4:2 shared:3 = 11）= 16
    expect(new IndexedExecutor(def).indexSize()).toBe(16);
  });
});

describe('2000 环基准', () => {
  it('构造规模与自环数量正确', () => {
    const bench = buildBenchmark(2000, true);
    expect(bench.def.nodes.filter((n) => n.kind === 'place')).toHaveLength(4001);
    expect(bench.def.nodes.filter((n) => n.kind === 'transition')).toHaveLength(4000);
    // 每环 4 条弧 + 1000 条变迁各 2 条共享自环弧
    expect(bench.def.arcs).toHaveLength(8000 + 2000);
    expect(bench.sharedPlaceId).toBe('p_shared');
  });

  it('基准计数：局部动作索引式远省，共享资源扇出放大，两路线语义一致', () => {
    const report = runBenchmark(2000);
    expect(report.arcCount).toBe(10000);
    const [local, shared] = report.scenarios;
    // 场景 1：全扫每轮查全部 10000 条弧；索引式只重判环 1 的两条变迁（各 2 弧 = 4）
    expect(local.fullScan.arcChecks).toBe(10000);
    expect(local.fullScan.affectedTransitions).toBe(4000);
    expect(local.indexed.arcChecks).toBe(4);
    expect(local.indexed.affectedTransitions).toBe(2);
    // 场景 2：共享资源耗尽，1000 条带自环变迁被重判，每条 4 弧
    expect(shared.indexed.affectedTransitions).toBe(1000);
    expect(shared.indexed.arcChecks).toBe(4000);
    expect(shared.fullScan.affectedTransitions).toBe(4000);
    // 索引大小 = 4001 个库所键 + 环内 8000 条目 + 共享库所 1000 条目
    expect(report.indexSize).toBe(13001);
  }, 30000);

  it('无共享资源版本也可构造且自环为 0', () => {
    const bench = buildBenchmark(10, false);
    expect(bench.def.arcs).toHaveLength(40);
    expect(bench.sharedPlaceId).toBeNull();
  });
});

describe('IndexedDB 实验存储', () => {
  beforeEach(() => {
    _resetDatabaseConnection();
  });

  it('保存/读取/列表/删除实验，运行快照（当前标记+已提交步）完整落盘', async () => {
    const def = makeDef(
      [place('p', 1, 5), transition('t')],
      [arc('a1', 'p', 't', 1), arc('a2', 't', 'p', 1)],
    );
    const engine = new NetEngine(def);
    let run: RunState = engine.initialRun();
    run.marking.p = 1;
    run = engine.applyStep(run, { t: 1 }, 123)!.run;
    const record: ExperimentRecord = {
      id: def.id,
      def,
      run,
      createdAt: 1,
      updatedAt: 2,
    };
    await experimentStore.save(record);
    const loaded = await experimentStore.load(def.id);
    expect(loaded?.run.marking.p).toBe(1);
    expect(loaded?.run.steps).toHaveLength(1);
    expect(loaded?.run.steps[0].markingBefore.p).toBe(1);
    expect(loaded?.def.arcs).toHaveLength(2);
    expect(await experimentStore.list()).toHaveLength(1);
    await experimentStore.remove(def.id);
    expect(await experimentStore.load(def.id)).toBeUndefined();
  });
});
