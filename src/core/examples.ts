import { Arc, NetDefinition, NetNode, genId } from './engine';
import { EnqueueJobInput } from './jobs';

function def(name: string, nodes: NetNode[], arcs: Arc[]): NetDefinition {
  const now = Date.now();
  return { id: genId('p').replace(/^p_/, 'net_'), name, nodes, arcs, createdAt: now, updatedAt: now };
}

const P = (id: string, label: string, x: number, y: number, initialMarking: number, capacity: number): NetNode => ({
  id, kind: 'place', label, x, y, initialMarking, capacity,
});
const T = (id: string, label: string, x: number, y: number): NetNode => ({
  id, kind: 'transition', label, x, y,
});
const A = (source: string, target: string, weight = 1): Arc => ({ id: genId('a'), source, target, weight });

/** 两满库所交换：各自单发超容，合成一步原子成功 */
export function swapExample(): NetDefinition {
  return def(
    '满容交换（并发步语义）',
    [
      P('p1', 'P1 满 1/1', 180, 160, 1, 1),
      P('p2', 'P2 满 1/1', 480, 160, 1, 1),
      T('t1', 'T1 P1→P2', 330, 90),
      T('t2', 'T2 P2→P1', 330, 240),
    ],
    [
      A('p1', 't1'), A('t1', 'p2'),
      A('p2', 't2'), A('t2', 'p1'),
    ],
  );
}

/** 一库所 1 枚、两条各耗 1 的变迁：不能同发，次数 2 也失败 */
export function conflictExample(): NetDefinition {
  return def(
    '资源冲突（短缺解释）',
    [
      P('p', 'P 1/5', 330, 170, 1, 5),
      T('tA', 'TA 耗 1', 180, 300),
      T('tB', 'TB 耗 1', 480, 300),
    ],
    [A('p', 'tA'), A('p', 'tB')],
  );
}

/** 无输入生产者 / 无输出消费者 + 容量边界 */
export function producerConsumerExample(): NetDefinition {
  return def(
    '生产者 / 消费者',
    [
      P('buf', '缓冲 2/5', 360, 180, 2, 5),
      T('prod', '生产者（无输入）', 160, 180),
      T('cons', '消费者（无输出）', 580, 180),
    ],
    [A('prod', 'buf', 3), A('buf', 'cons', 2)],
  );
}

/** 净零自环：零标记时禁用，强调自环输入资格不省略 */
export function selfLoopExample(): NetDefinition {
  return def(
    '净零自环资格',
    [
      P('p', 'P 0/5', 360, 150, 0, 5),
      T('t', '自环变迁', 360, 300),
    ],
    [A('p', 't'), A('t', 'p')],
  );
}

export function defaultNet(): NetDefinition {
  return swapExample();
}

/**
 * 时长队列经典争用：共享库所 p_shared cap=1、初始 1 枚标记；
 * 唯一源变迁 t_work 是“耗 1 返 1”的自环（p -> t -> p，弧权 1）。
 * 两个作业 A/B 引用同一个变迁，均在 t=0 入队，A 作业号先、时长 5，B 时长 1。
 * 早保协议下的确定性轨迹（本实现测试逐刻断言）：
 *   t=0  A 开始：唯一标记 gid1 转 A 在制，预约 1 槽；B 无自由标记，等待；
 *   t=5  A 完成：消费 gid1，产出新代号 gid2，释放预约；B 同刻按入队序开始；
 *   t=6  B 完成：消费 gid2，产出 gid3。A 完成于 5、B 完成于 6。
 */
export function timedContentionExample(): NetDefinition {
  return def(
    '时长队列 · 长A(5)/短B(1) 争用 cap1 共享资源（早保）',
    [
      P('p_shared', '共享资源 S（cap1，初始1）', 360, 170, 1, 1),
      T('t_work', '耗时作业 T（耗1返1）', 360, 380),
    ],
    [A('p_shared', 't_work', 1), A('t_work', 'p_shared', 1)],
  );
}

export const TIMED_CONTENTION_SEED: EnqueueJobInput[] = [
  { transitionId: 't_work', duration: 5, enqueueAt: 0, tag: 'A 长5' },
  { transitionId: 't_work', duration: 1, enqueueAt: 0, tag: 'B 短1' },
];

/**
 * 输出槽容量争抢 + 排空者：
 * - src 源库所 cap10 初始 5 枚（输入充足）；
 * - out 输出库所 cap1 初始 0（输出槽稀缺）；
 * - prod 把 src 的 1 枚搬到 out（in=1,out=1）；
 * - drain 把 out 的 1 枚搬到 sink（in=1,out=1）。
 * 种子：PA(prod,5,#1)、PB(prod,1,#2) 均 t=0 入队；C(drain,1,#3) t=5 入队。
 * 早保轨迹：t0 PA 占 src 一枚并预约 out 唯一槽，PB 因 out 预约叠加超 cap 被拒；
 * t5 PA 提交填满 out，同刻 C 入队并在开始序中先于重试的 PB 取走 out 标记开始；
 * t6 C 排空 out 并产出到 sink；t7 PB 才得以开始并于 t7 完成。
 */
export function timedCapacityExample(): NetDefinition {
  return def(
    '时长队列 · 输出槽 cap1 争抢与排空（早保）',
    [
      P('src', '源库所 src（5/10）', 120, 180, 5, 10),
      P('out', '输出槽 out（cap1）', 420, 120, 0, 1),
      P('sink', ' sink 汇（0/10）', 720, 200, 0, 10),
      T('prod', 'prod 搬运（src→out）', 270, 150),
      T('drain', 'drain 排空（out→sink）', 570, 160),
    ],
    [
      A('src', 'prod', 1),
      A('prod', 'out', 1),
      A('out', 'drain', 1),
      A('drain', 'sink', 1),
    ],
  );
}

export const TIMED_CAPACITY_SEED: EnqueueJobInput[] = [
  { transitionId: 'prod', duration: 5, enqueueAt: 0, tag: 'PA 长5' },
  { transitionId: 'prod', duration: 1, enqueueAt: 0, tag: 'PB 短1' },
  { transitionId: 'drain', duration: 1, enqueueAt: 5, tag: 'C 排空' },
];

export const EXAMPLES: Array<{ key: string; title: string; build: () => NetDefinition; seed?: EnqueueJobInput[] }> = [
  { key: 'swap', title: '满容交换（并发步）', build: swapExample },
  { key: 'conflict', title: '资源冲突', build: conflictExample },
  { key: 'pc', title: '生产者/消费者', build: producerConsumerExample },
  { key: 'selfloop', title: '净零自环', build: selfLoopExample },
  { key: 'timed-contention', title: '时长队列 A5/B1 共享cap1', build: timedContentionExample, seed: TIMED_CONTENTION_SEED },
  { key: 'timed-capacity', title: '时长队列 输出槽争抢+排空', build: timedCapacityExample, seed: TIMED_CAPACITY_SEED },
];
