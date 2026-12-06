import { describe, it, expect } from 'vitest';
import 'fake-indexeddb/auto';
import { Arc, NetDefinition, NetNode, genId } from '../engine';
import {
  JobScheduler,
  selectByGeneration,
  validateJobInput,
  jobRemaining,
} from '../jobs';
import {
  TIMED_CAPACITY_SEED,
  TIMED_CONTENTION_SEED,
  timedCapacityExample,
  timedContentionExample,
} from '../examples';
import { ExperimentRecord, _resetDatabaseConnection, experimentStore } from '../storage';

/* ---------------- 测试辅助 ---------------- */

function makeDef(nodes: NetNode[], arcs: Arc[], name = 'job-test'): NetDefinition {
  return { id: genId('p').replace(/^p_/, 'dj_'), name, nodes, arcs, createdAt: 0, updatedAt: 0 };
}

function place(id: string, initialMarking: number, capacity: number): NetNode {
  return { id, kind: 'place', label: id, x: 0, y: 0, initialMarking, capacity };
}
function transition(id: string): NetNode {
  return { id, kind: 'transition', label: id, x: 0, y: 0 };
}
function arc(id: string, source: string, target: string, weight = 1): Arc {
  return { id, source, target, weight };
}

/** 题目经典场景：cap1 共享库所 + 耗1返1自环变迁 */
function canonicalDef(): NetDefinition {
  return timedContentionExample();
}

/** 把调度器一步步推进到没有事件 */
function runAll(s: JobScheduler) {
  return s.runToQuiescence();
}

describe('生成代号（generation code）', () => {
  it('selectByGeneration 始终按代号升序取所需枚数', () => {
    const r = selectByGeneration([5, 1, 3, 2], 2);
    expect(r.chosen).toEqual([1, 2]);
    expect(r.remaining).toEqual([3, 5]);
    expect(selectByGeneration([1, 2], 5).chosen).toEqual([1, 2]);
    expect(selectByGeneration([], 1).chosen).toEqual([]);
  });

  it('初始标记即获得全局代号；输出永远发新代号，数量恢复也不是原资源', () => {
    const def = canonicalDef(); // p_shared cap1 初始 1
    const s = new JobScheduler(def);
    const p0 = s.state.places['p_shared'];
    expect(p0.free).toEqual([1]); // 初始标记代号从 1 开始
    expect(s.state.origins['1'].source).toBe('initial');

    // 一个 duration=1 的自环作业跑完：消费 #1，产出新代号 #2
    s.enqueue({ transitionId: 't_work', duration: 1, enqueueAt: 0, tag: 'J1' });
    runAll(s);
    expect(s.state.jobs[0].status).toBe('done');
    expect(s.state.places['p_shared'].free).toEqual([2]);
    expect(s.state.origins['2']).toMatchObject({ source: 'job', jobNo: 1, transitionId: 't_work' });
    expect(s.state.origins['1']).toBeDefined(); // 旧代号身世保留，但标记已销毁

    // 同数量再补一次：第二个作业消费 #2、产出 #3
    s.enqueue({ transitionId: 't_work', duration: 1, enqueueAt: 1, tag: 'J2' });
    runAll(s);
    expect(s.state.places['p_shared'].free).toEqual([3]);
    expect(s.state.origins['3'].jobNo).toBe(2);
    // 库所始终只有 1 枚标记（数量相同），但当前代号已从 #1 换成 #3
    expect(s.state.places['p_shared'].free[0]).not.toBe(1);
    expect(s.verifyInvariants().ok).toBe(true);
  });

  it('入队输入校验：变迁必须存在、时长正整数、入队时刻非负整数', () => {
    const def = canonicalDef();
    expect(validateJobInput({ transitionId: 'nope', duration: 1, enqueueAt: 0 }, def)).toContain('变迁');
    expect(validateJobInput({ transitionId: 't_work', duration: 0, enqueueAt: 0 }, def)).toContain('正整数');
    expect(validateJobInput({ transitionId: 't_work', duration: 1.5, enqueueAt: 0 }, def)).toContain('正整数');
    expect(validateJobInput({ transitionId: 't_work', duration: 1, enqueueAt: -1 }, def)).toContain('非负');
    expect(validateJobInput({ transitionId: 't_work', duration: 1, enqueueAt: 0 }, def)).toBeNull();
    const s = new JobScheduler(def);
    expect(() => s.enqueue({ transitionId: 'bad', duration: 1, enqueueAt: 0 })).toThrow();
  });
});

describe('经典争用：早保协议 A(5) 先占、B(1) 等待，A@5 B@6', () => {
  it('逐刻轨迹与题目给定的早保结果完全一致', () => {
    const s = new JobScheduler(canonicalDef());
    for (const seed of TIMED_CONTENTION_SEED) s.enqueue(seed);
    expect(s.state.jobSeq).toBe(2);

    // t=0 事件刻：接纳两个入队，A（作业号 1 先）开始，B 因无自由标记等待
    let r = s.stepNext();
    expect(r).toEqual({ moved: true, time: 0, phase: 'active' });
    const [A, B] = s.state.jobs;
    expect(A.jobNo).toBe(1);
    expect(B.jobNo).toBe(2);
    expect(A.status).toBe('working');
    expect(A.attemptNo).toBe(1);
    expect(A.startedAt).toBe(0);
    expect(A.finishAt).toBe(5);
    expect(B.status).toBe('waiting');
    expect(B.waitReason).toContain('自由标记不足');

    const p = s.state.places['p_shared'];
    expect(p.free).toEqual([]); // 唯一自由标记已转在制
    expect(p.wip['1']).toEqual([1]); // A 持有的是原代号 #1
    expect(p.reserves['1']).toBe(1); // max(入1,出1)=1
    expect(p.reserves['2']).toBeUndefined();
    expect(s.verifyInvariants()).toMatchObject({ ok: true, duplicateGids: [] });

    // t=5：先按作业号处理到时完成（A），随后开始尝试（B 同刻开始）
    r = s.stepNext();
    expect(r.time).toBe(5);
    expect(A.status).toBe('done');
    expect(A.completedAt).toBe(5); // 早保 A 在 5 完成
    expect(B.status).toBe('working');
    expect(B.startedAt).toBe(5);
    expect(B.finishAt).toBe(6);
    expect(p.reserves['1']).toBeUndefined(); // A 预约已撤
    expect(p.reserves['2']).toBe(1);
    // A 在 t5 产出全新代号 #2（完成事件明细可查）；同刻开始段 B 立即按升序选走 #2 转在制
    expect(p.free).toEqual([]);
    expect(p.wip['2']).toEqual([2]); // B 按升序选到新代号 #2（数量恢复为 1 但不是原资源 #1）
    expect(s.verifyInvariants().ok).toBe(true);

    // t=6：B 完成
    r = s.stepNext();
    expect(r.time).toBe(6);
    expect(B.status).toBe('done');
    expect(B.completedAt).toBe(6); // 早保 B 在 6 完成
    expect(p.free).toEqual([3]);
    expect(p.wip).toEqual({});
    expect(p.reserves).toEqual({});
    expect(s.verifyInvariants().ok).toBe(true);

    // 无事件：终态
    r = s.stepNext();
    expect(r.moved).toBe(false);
    expect(r.phase).toBe('finished');

    // 事件代号流连续：enqueue A/B -> start A -> complete A -> start B -> complete B
    expect(s.state.log.map((e) => e.code)).toEqual([1, 2, 3, 4, 5, 6]);
    const t5 = s.state.log.filter((e) => e.time === 5).map((e) => [e.kind, e.jobNo]);
    expect(t5).toEqual([
      ['complete', 1],
      ['start', 2],
    ]);
    const completeA = s.state.log.find((e) => e.kind === 'complete' && e.jobNo === 1)!;
    expect(completeA.places?.['p_shared'].consumed).toEqual([1]);
    expect(completeA.places?.['p_shared'].produced).toEqual([2]);
  });

  it('两次独立运行快照完全一致（整数确定性，无随机/墙钟）', () => {
    const run = () => {
      const s = new JobScheduler(canonicalDef());
      for (const seed of TIMED_CONTENTION_SEED) s.enqueue(seed);
      runAll(s);
      return s.snapshot();
    };
    expect(JSON.stringify(run())).toBe(JSON.stringify(run()));
  });
});

describe('同刻排序：完成(作业号) -> 取消 -> 入队序开始', () => {
  it('同一刻 t=5：J1 完成、J2 取消、J3 随后用新代号开始，事件顺序正确', () => {
    const def = canonicalDef();
    const s = new JobScheduler(def);
    s.enqueue({ transitionId: 't_work', duration: 5, enqueueAt: 0, tag: 'J1' }); // #1
    s.enqueue({ transitionId: 't_work', duration: 10, enqueueAt: 0, tag: 'J2' }); // #2 等待
    s.enqueue({ transitionId: 't_work', duration: 1, enqueueAt: 0, tag: 'J3' }); // #3 等待
    s.stepNext(); // t=0：J1 开始持有 #1
    s.cancelJob(2, 5); // J2 的取消登记在 t=5
    const r = s.stepNext(); // t=5
    expect(r.time).toBe(5);

    const at5 = s.state.log.filter((e) => e.time === 5).map((e) => [e.kind, e.jobNo]);
    expect(at5).toEqual([
      ['complete', 1], // 先按作业号处理到时完成
      ['cancel', 2], // 再处理取消（J2 尚未开始，无资源可还）
      ['start', 3], // 最后等待者按入队序尝试：J3 拿到 J1 产出的 #2
    ]);
    const [J1, J2, J3] = s.state.jobs;
    expect(J1.status).toBe('done');
    expect(J2.status).toBe('cancelled');
    expect(J2.cancelledAt).toBe(5);
    expect(J3.status).toBe('working');
    expect(J3.holdings['p_shared']).toEqual([2]);
  });

  it('同一作业同刻“完成 vs 取消”：完成按作业号优先，取消被忽略且不回滚成功结果', () => {
    const s = new JobScheduler(canonicalDef());
    for (const seed of TIMED_CONTENTION_SEED) s.enqueue(seed); // A#1 dur5, B#2 dur1
    s.stepNext(); // t=0：A 工作
    s.cancelJob(1, 5); // A 的取消与 A 的完成同在 t=5
    const r = s.stepNext();
    expect(r.time).toBe(5);

    const A = s.state.jobs[0];
    expect(A.status).toBe('done');
    expect(A.completedAt).toBe(5); // 完成先处理，作业成功
    const ignore = s.state.log.find((e) => e.kind === 'cancel-ignored' && e.jobNo === 1);
    expect(ignore).toBeDefined();
    // 成功提交的产出仍在（完成事件产出新代号 #2），没有被取消回滚；同刻 B 已取走 #2
    const completeA = s.state.log.find((e) => e.kind === 'complete' && e.jobNo === 1)!;
    expect(completeA.places?.['p_shared'].produced).toEqual([2]);
    expect(s.state.places['p_shared'].wip['2']).toEqual([2]);
    expect(s.verifyInvariants().ok).toBe(true);

    // B 仍按原轨迹在 t=6 完成
    s.stepNext();
    expect(s.state.jobs[1].status).toBe('done');
    expect(s.state.jobs[1].completedAt).toBe(6);
  });
});

describe('取消语义（早保）', () => {
  it('取消工作中的作业：原代号标记按原 gid 还回自由库所、撤销预约，等待者随即用原代号开始', () => {
    const s = new JobScheduler(canonicalDef());
    for (const seed of TIMED_CONTENTION_SEED) s.enqueue(seed);
    s.stepNext(); // t=0：A 持有 #1，B 等待

    s.cancelJob(1); // 立即在 t=0 取消 A（同步跑同刻流水线）
    const [A, B] = s.state.jobs;
    expect(A.status).toBe('cancelled');
    expect(A.cancelledAt).toBe(0);
    expect(A.cancelReturned?.['p_shared']).toEqual([1]); // 还回的是原资源代号
    expect(A.cancelReleased?.['p_shared']).toBe(1);

    const p = s.state.places['p_shared'];
    expect(p.wip['1']).toBeUndefined();
    expect(p.reserves['1']).toBeUndefined();
    // B 在取消后的开始段立即抢到同一枚原代号 #1（不是新代号）
    expect(B.status).toBe('working');
    expect(B.startedAt).toBe(0);
    expect(B.finishAt).toBe(1);
    expect(B.holdings['p_shared']).toEqual([1]);
    expect(p.wip['2']).toEqual([1]);
    expect(p.free).toEqual([]);
    expect(s.verifyInvariants().ok).toBe(true);

    s.stepNext(); // t=1 B 完成
    expect(B.status).toBe('done');
    expect(B.completedAt).toBe(1);
    expect(p.free).toEqual([2]); // B 产出新代号
  });

  it('取消等待中的作业不涉及资源；对已完成作业的取消只记忽略', () => {
    const s = new JobScheduler(canonicalDef());
    s.enqueue(TIMED_CONTENTION_SEED[0]); // A dur5
    s.enqueue(TIMED_CONTENTION_SEED[1]); // B dur1
    s.stepNext(); // t0 A 工作，B 等待
    s.cancelJob(2); // 取消等待者 B
    expect(s.state.jobs[1].status).toBe('cancelled');
    expect(s.state.jobs[1].cancelReturned).toBeUndefined();
    expect(s.state.places['p_shared'].reserves['2']).toBeUndefined();

    s.runToQuiescence(); // A 在 t5 完成
    expect(s.state.jobs[0].status).toBe('done');
    s.cancelJob(1); // 对已成功作业取消：忽略，不回滚
    expect(s.state.jobs[0].status).toBe('done');
    expect(s.state.log.some((e) => e.kind === 'cancel-ignored' && e.jobNo === 1)).toBe(true);
    expect(s.state.places['p_shared'].free).toEqual([2]);
  });

  it('旧完成回调携带旧代次被守卫拒绝，不会对取消后的状态代为提交', () => {
    const s = new JobScheduler(canonicalDef());
    for (const seed of TIMED_CONTENTION_SEED) s.enqueue(seed);
    s.stepNext(); // A#1 第 1 代工作至 5
    s.cancelJob(1); // A 取消，B 用 #1 开始（第 1 代，作业号 2）

    const p = s.state.places['p_shared'];
    const freeBefore = [...p.free];
    // 模拟 A 的旧定时器在 t=5 才回调，携带旧作业号+旧代次
    const accepted = s.handleCompletion(1, 1, 5);
    expect(accepted).toBe(false);
    expect(s.state.jobs[0].status).toBe('cancelled');
    expect(p.free).toEqual(freeBefore); // 没有任何生产/消费
    expect(p.wip['2']).toEqual([1]); // B 的在制不受影响
    expect(s.state.log.some((e) => e.kind === 'stale-complete')).toBe(true);

    // 代次不匹配（作业仍在工作但回调携带错误 attemptNo）同样拒绝
    const s2 = new JobScheduler(canonicalDef());
    s2.enqueue(TIMED_CONTENTION_SEED[0]);
    s2.stepNext();
    expect(s2.handleCompletion(1, 99, 5)).toBe(false);
    expect(s2.state.jobs[0].status).toBe('working');
    expect(s2.runToQuiescence().phase).toBe('finished');
  });
});

describe('预约容量不变量与“不借空间”规则', () => {
  it('输入多于输出的纯消耗作业按 max(入,出)=入 预约，阻止生产者借走取消归还空间', () => {
    // P cap2 初始 2 枚；tCons 耗 2 无输出；tProd 无输入产 1 到 P
    const def = makeDef(
      [place('p', 2, 2), transition('tCons'), transition('tProd')],
      [arc('aIn', 'p', 'tCons', 2), arc('aOut', 'tProd', 'p', 1)],
    );
    const s = new JobScheduler(def);
    s.enqueue({ transitionId: 'tCons', duration: 10, enqueueAt: 0, tag: 'J1 耗2' }); // #1
    s.enqueue({ transitionId: 'tProd', duration: 1, enqueueAt: 0, tag: 'J2 产1' }); // #2
    s.stepNext(); // t0

    const p = s.state.places['p'];
    // J1 取走 #1#2 转在制，并预约 2 槽（=输入数，覆盖取消归还）
    expect(p.free).toEqual([]);
    expect(p.wip['1']).toEqual([1, 2]);
    expect(p.reserves['1']).toBe(2);
    // J2 若只按输出预约 1 本可开始；按完整不变量：自由0 + 现存预约2 + 新预约1 = 3 > cap2 → 拒绝
    expect(s.state.jobs[1].status).toBe('waiting');
    expect(s.state.jobs[1].waitReason).toContain('预约容量不足');
    expect(p.reserves['2']).toBeUndefined();
    expect(s.verifyInvariants().ok).toBe(true);

    // t=10 J1 完成：消费 #1#2（无产出），释放 2 预约；J2 才得以开始
    s.stepNext();
    expect(s.state.jobs[0].status).toBe('done');
    expect(p.wip['1']).toBeUndefined();
    expect(p.reserves['1']).toBeUndefined();
    expect(p.free).toEqual([]);
    expect(s.state.jobs[1].status).toBe('working');
    expect(s.state.jobs[1].finishAt).toBe(11);

    s.stepNext(); // t11 J2 产出新代号
    expect(s.state.jobs[1].status).toBe('done');
    expect(p.free).toEqual([3]);
    expect(s.verifyInvariants().ok).toBe(true);
  });

  it('多库所开始是原子的：后一个库所准入失败时，前一个库所不发生任何移动', () => {
    // pa cap2 初始2（输入充足）；pb cap1 初始0；T 从 pa 耗1、向 pb 产 2（超 pb 容量）
    const def = makeDef(
      [place('pa', 2, 2), place('pb', 0, 1), transition('t')],
      [arc('in', 'pa', 't', 1), arc('out', 't', 'pb', 2)],
    );
    const s = new JobScheduler(def);
    s.enqueue({ transitionId: 't', duration: 3, enqueueAt: 0 });
    s.stepNext();
    const pa = s.state.places['pa'];
    const pb = s.state.places['pb'];
    expect(s.state.jobs[0].status).toBe('waiting');
    expect(s.state.jobs[0].waitReason).toContain('pb');
    expect(pa.free).toEqual([1, 2]); // 没有取走任何标记
    expect(pa.wip).toEqual({});
    expect(pa.reserves).toEqual({});
    expect(pb.free).toEqual([]);
    expect(pb.reserves).toEqual({});
  });
});

describe('输出容量争抢 + 排空（内置示例轨迹）', () => {
  it('timedCapacity 示例：PA@5 填满 out，C@6 排空，PB@7 才拿到输出槽', () => {
    const s = new JobScheduler(timedCapacityExample());
    for (const seed of TIMED_CAPACITY_SEED) s.enqueue(seed);

    // t=0：PA(#1) 开始；PB(#2) 在 out 上因预约叠加被拒（原子失败，src 不移动给 PB）
    s.stepNext();
    const src = s.state.places['src'];
    const out = s.state.places['out'];
    expect(s.state.jobs[0].status).toBe('working'); // PA
    expect(src.wip['1']).toEqual([1]); // PA 取 src 最小代号 #1
    expect(out.reserves['1']).toBe(1); // PA 预约 out 唯一槽
    expect(s.state.jobs[1].status).toBe('waiting'); // PB
    expect(s.state.jobs[1].waitReason).toContain('out');
    expect(src.free).toEqual([2, 3, 4, 5]); // PB 失败未移动 src
    expect(s.verifyInvariants().ok).toBe(true);

    // t=5：PA 完成（out 得到新代号 #6）；C(#3) 到入队时刻被接纳；
    // 开始序 PB 先重试仍被满 out 拒绝，C 随后取走 #6 开始
    s.stepNext();
    const [PA, PB, C] = s.state.jobs;
    expect(PA.completedAt).toBe(5);
    // PA 产出新代号 #6；PB 重试仍被满 out 拒绝，C 在同刻开始段取走 #6 转在制
    const completePA = s.state.log.find((e) => e.kind === 'complete' && e.jobNo === 1)!;
    expect(completePA.places?.['out'].produced).toEqual([6]);
    expect(out.free).toEqual([]);
    expect(out.wip['3']).toEqual([6]);
    expect(C.status).toBe('working');
    expect(C.startedAt).toBe(5);
    expect(C.holdings['out']).toEqual([6]);
    expect(PB.status).toBe('waiting');
    expect(PB.waitReason).toContain('预约容量不足');
    expect(s.verifyInvariants().ok).toBe(true);

    // t=6：C 排空 out（消费 #6），向 sink 产出 #7；PB 开始取 src #2
    s.stepNext();
    expect(C.completedAt).toBe(6);
    expect(out.free).toEqual([]);
    expect(s.state.places['sink'].free).toEqual([7]);
    expect(PB.status).toBe('working');
    expect(PB.startedAt).toBe(6);
    expect(PB.holdings['src']).toEqual([2]);

    // t=7：PB 完成，向 out 产出 #8
    s.stepNext();
    expect(PB.completedAt).toBe(7);
    expect(out.free).toEqual([8]);
    expect(src.free).toEqual([3, 4, 5]);
    expect(s.state.phase).toBe('finished');
    expect(s.verifyInvariants().ok).toBe(true);
  });
});

describe('停滞检测与恢复', () => {
  it('所有等待者都无资源、无在制、无未来入队时判定 stalled 而非 finished', () => {
    // P cap1 初始 0；cons 只消耗不生产
    const def = makeDef([place('p', 0, 1), transition('cons')], [arc('in', 'p', 'cons', 1)]);
    const s = new JobScheduler(def);
    s.enqueue({ transitionId: 'cons', duration: 1, enqueueAt: 0, tag: '饿肚子' });
    const r1 = s.stepNext();
    expect(r1.phase).toBe('stalled');
    expect(s.state.jobs[0].status).toBe('waiting');
    expect(s.state.log.some((e) => e.kind === 'stall')).toBe(true);
    // 再推进也没有事件可处理
    const r2 = s.stepNext();
    expect(r2.moved).toBe(false);
    expect(r2.phase).toBe('stalled');
    expect(s.state.phase).not.toBe('finished');
  });

  it('停滞中入队一个生产者可解除：公平重试使原等待消费者随后完成', () => {
    const def = makeDef(
      [place('p', 0, 1), transition('cons'), transition('prod')],
      [arc('in', 'p', 'cons', 1), arc('out', 'prod', 'p', 1)],
    );
    const s = new JobScheduler(def);
    s.enqueue({ transitionId: 'cons', duration: 1, enqueueAt: 0 }); // #1 消费者先入队
    s.stepNext(); // 停滞
    expect(s.state.phase).toBe('stalled');

    s.enqueue({ transitionId: 'prod', duration: 1, enqueueAt: 0 }); // #2 生产者
    s.stepNext(); // t0 流水线：消费者仍失败，生产者开始
    expect(s.state.jobs[1].status).toBe('working');
    expect(s.state.phase).toBe('active');

    s.stepNext(); // t1 生产出 #1（该库所首个代号）；同刻消费者立即取走 #1 转在制
    expect(s.state.jobs[1].status).toBe('done');
    expect(s.state.places['p'].free).toEqual([]);
    expect(s.state.places['p'].wip['1']).toEqual([1]);
    expect(s.state.jobs[0].status).toBe('working'); // 消费者同刻获得资源
    s.stepNext(); // t2 消费完成
    expect(s.state.jobs[0].status).toBe('done');
    expect(s.state.phase).toBe('finished');
    expect(s.verifyInvariants().ok).toBe(true);
  });

  it('有限作业在无外部编辑时 runToQuiescence 公平尝试所有可开始者后停在终局', () => {
    const s = new JobScheduler(timedContentionExample());
    for (const seed of TIMED_CONTENTION_SEED) s.enqueue(seed);
    const out = runAll(s);
    expect(out.phase).toBe('finished');
    expect(out.steps).toBe(3); // t0 / t5 / t6 三个事件刻
  });
});

describe('保存再开：事件代号、作业编号与剩余时长延续', () => {
  it('t0 后快照恢复：A 剩余 5 刻，继续执行得到 A@5/B@6，代号编号不冲突', () => {
    const def = canonicalDef();
    const s = new JobScheduler(def);
    for (const seed of TIMED_CONTENTION_SEED) s.enqueue(seed);
    s.stepNext(); // t0：A 工作 finishAt=5，B 等待

    const snap = s.snapshot();
    expect(snap.now).toBe(0);
    expect(snap.jobSeq).toBe(2);
    expect(snap.gidSeq).toBe(2); // 仅初始标记 #1 已分配
    expect(snap.eventSeq).toBe(4); // 已用事件代号 1/2/3
    expect(jobRemaining(snap.jobs[0], snap.now)).toBe(5);

    const r = JobScheduler.restore(def, snap);
    expect(r.state.now).toBe(0);
    expect(r.state.jobSeq).toBe(2);
    expect(r.state.gidSeq).toBe(2);
    expect(r.state.eventSeq).toBe(4);
    expect(r.state.log.map((e) => e.code)).toEqual([1, 2, 3]);
    expect(jobRemaining(r.state.jobs[0], r.state.now)).toBe(5);

    const out = r.runToQuiescence();
    expect(out.phase).toBe('finished');
    expect(r.state.jobs[0].completedAt).toBe(5);
    expect(r.state.jobs[1].completedAt).toBe(6);
    expect(r.state.places['p_shared'].free).toEqual([3]);
    // 恢复后新事件代号从 4 开始，全局不重号
    expect(r.state.log.map((e) => e.code)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(r.state.eventSeq).toBe(7);
  });

  it('t5 后快照恢复：B 正在工作且剩余 1 刻，恢复后 t6 正常提交', () => {
    const def = canonicalDef();
    const s = new JobScheduler(def);
    for (const seed of TIMED_CONTENTION_SEED) s.enqueue(seed);
    s.stepNext(); // t0
    s.stepNext(); // t5：A 完成，B 开始 finishAt=6
    expect(s.state.now).toBe(5);
    expect(s.state.jobs[1].status).toBe('working');
    const snap = s.snapshot();
    expect(jobRemaining(snap.jobs[1], snap.now)).toBe(1);

    const r = JobScheduler.restore(def, snap);
    expect(r.state.now).toBe(5);
    expect(jobRemaining(r.state.jobs[1], r.state.now)).toBe(1);
    r.stepNext(); // t6
    expect(r.state.jobs[1].status).toBe('done');
    expect(r.state.jobs[1].completedAt).toBe(6);
    expect(r.state.places['p_shared'].free).toEqual([3]);
  });

  it('作业快照可经 IndexedDB 实验记录落盘并恢复（含 job 字段）', async () => {
    _resetDatabaseConnection();
    const def = canonicalDef();
    const s = new JobScheduler(def);
    for (const seed of TIMED_CONTENTION_SEED) s.enqueue(seed);
    s.stepNext();
    const record: ExperimentRecord = {
      id: def.id,
      def,
      run: { marking: { p_shared: 0 }, steps: [] },
      job: s.snapshot(),
      createdAt: 1,
      updatedAt: 2,
    };
    await experimentStore.save(record);
    const loaded = await experimentStore.load(def.id);
    expect(loaded?.job).toBeDefined();
    const r = JobScheduler.restore(loaded!.def, loaded!.job);
    expect(r.state.jobs).toHaveLength(2);
    expect(r.state.jobs[0].finishAt).toBe(5);
    r.runToQuiescence();
    expect(r.state.jobs[0].completedAt).toBe(5);
    expect(r.state.jobs[1].completedAt).toBe(6);
    await experimentStore.remove(def.id);
    _resetDatabaseConnection();
  });
});

describe('界面选择器辅助', () => {
  it('getPlaceViews 给出自由/在制/预约与守恒值', () => {
    const s = new JobScheduler(timedCapacityExample());
    for (const seed of TIMED_CAPACITY_SEED) s.enqueue(seed);
    s.stepNext();
    const views = s.getPlaceViews();
    const out = views.find((v) => v.place.id === 'out')!;
    expect(out.freeCount).toBe(0);
    expect(out.reservedTotal).toBe(1);
    expect(out.invariantValue).toBe(1);
    expect(out.invariantOk).toBe(true);
    expect(out.reservesByJob).toEqual([{ jobNo: 1, slots: 1 }]);
    const src = views.find((v) => v.place.id === 'src')!;
    expect(src.freeCount).toBe(4);
    expect(src.wipCount).toBe(1);
    expect(src.wipByJob).toEqual([{ jobNo: 1, gids: [1] }]);
  });
});
