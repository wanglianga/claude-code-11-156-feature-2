/**
 * 有时长作业队列（Timed Job Queue）——建立在基础整数标记网之上，不使用彩色网。
 *
 * 本模块是本迭代唯一选定的资源协议：**早保（Eager Reservation，开始即预留）**。
 * 任务允许在“早保”与“晚验”两种完整协议中选定一种；这里选定早保，且所有作业、
 * 取消、重试代次与持久化都只按本协议执行，界面不提供协议切换。
 *
 * 协议不变量（对每个库所 p 成立）：
 *   F(p) = 自由标记数（可被选择的标记）
 *   R(p) = 所有在制作业对 p 的预约槽位之和
 *   cap(p) = 容量
 *   始终满足 F(p) + R(p) <= cap(p)。
 *
 * 作业 J 开始时，对每个触及库所 p：
 *   in_J(p)  = 该作业源变迁在 p 上的输入弧权合计（消耗数）
 *   out_J(p) = 输出弧权合计（生产数）
 *   r_J(p)   = max(in_J(p), out_J(p))               —— 预约槽位数
 *   1) 按生成代号升序选取 in_J(p) 枚自由标记，整体从 free 转入该作业的 WIP（在制）；
 *   2) 写入预约 r_J(p)；
 *   3) 准入检查（全部库所同时通过才原子开始，任一失败则本作业不产生任何移动）：
 *        (F(p) - in_J(p)) + R_existing(p) + r_J(p) <= cap(p)
 *      即“输入转在制后的自由数 + 全部现存预约（含本作业新预约）不超过 cap”。
 *
 * 该检查同时保证：
 *   - 完成提交：提交时删除 WIP 中的原输入代号、产出 out_J 枚**全新代号**标记，
 *     并释放 r_J；新状态 F' + R' = F - in + out + R <= F + R <= cap（因 out <= r）。
 *   - 取消归还：把 WIP 中**原代号**标记逐枚放回 free 并释放 r_J；
 *     F' + R' = F - in + in + R - r + r ... 即 F + R 口径下
 *     (F-in)+in + (R-r) = F + R - r <= cap（因 in <= r）。
 *   - 不会把“输入多于输出”释放出的空间提前借给别的作业：r 按 max(in,out) 预约，
 *     纯消耗作业（in>0,out=0）也持有 in 个预约，其取消归还所需空间始终被自己的预约覆盖。
 *
 * 生成代号（generation code / gid）：
 *   - 每枚标记（含初始标记）在创建时获得全局单调递增的整数 gid；
 *   - 选择输入永远按 gid 升序取所需枚数（selectByGeneration）；
 *   - 输出永远分配新 gid：即使某库所消耗后又补回相同数量，新标记也不是原资源，
 *     旧 gid 不会复用。
 *
 * 整数模拟的同一刻顺序（processTick）：
 *   0. 接纳到达入队时刻的作业（pending -> waiting，按作业号）；
 *   1. 到时完成：working 且 finishAt == t 的作业，按作业号升序，
 *      经“代次守卫” handleCompletion(jobNo, attemptNo, t) 提交；
 *   2. 取消：时刻 == t 的取消请求，按作业号升序处理；
 *      已成功（done）的作业取消只记忽略，绝不回滚；
 *   3. 开始尝试：所有已入队等待作业按（入队时刻, 作业号）即入队序逐个尝试，
 *      资源/预约不足者留在 waiting 并记录原因，下一次资源变化（任何 tick）再试；
 *      一个作业失败不阻塞后续作业尝试其余可用资源（公平尝试可开始者）。
 *
 * 时间是纯整数事件钟：引擎自身不读墙钟、不设定时器；React 播放循环只按固定间隔
 * 调用 stepNext() 推进确定性事件，暂停即停止推进，不存在“跟墙钟偷跑”。
 *
 * 停滞判定：没有在制作业、没有未来入队事件，且仍有等待作业但全部无法通过准入时，
 * 状态为 stalled（停滞），并写入事件流；这不是 finished（完成）。
 * 全部作业终态且无未处理取消时为 finished。
 *
 * 可序列化：JobSimState 全部为结构化克隆可序列化的纯数据（无 Map/Set/函数），
 * 事件代号 eventSeq、标记代号 gidSeq、作业号 jobSeq 与剩余时刻（finishAt - now）
 * 都随快照保存，restore 后编号延续、旧回调代次不匹配会被守卫拒绝。
 */

import { Arc, NetDefinition, NetView, PlaceNode, buildView, isNonNegInt, isPosInt } from './engine';

/** 本实现唯一协议标识；界面与持久化都据此声明，不提供切换 */
export const PROTOCOL_ID = 'early-reserve' as const;
export type ProtocolId = typeof PROTOCOL_ID;

/* ------------------------------------------------------------------ */
/* 纯数据类型（全部可结构化克隆）                                        */
/* ------------------------------------------------------------------ */

/** 标记生成代号；标记在库所间以桶（free/wip）移动时 gid 不变 */
export type Gid = number;

export type JobStatus = 'pending' | 'waiting' | 'working' | 'done' | 'cancelled';

export type Phase = 'active' | 'stalled' | 'finished';

export type EventKind =
  | 'enqueue'
  | 'start'
  | 'complete'
  | 'cancel'
  | 'cancel-ignored'
  | 'stale-complete'
  | 'stall';

/** 单个库所上一次事件的代号级变动（用于事件流与“资源来源”展示） */
export interface PlaceEventDelta {
  /** 开始时从 free 转入 WIP 的输入代号 */
  movedToWip?: Gid[];
  /** 完成时被消费（销毁）的在制输入代号 */
  consumed?: Gid[];
  /** 完成时新生产的标记代号 */
  produced?: Gid[];
  /** 取消时按原代号还回 free 的标记 */
  returned?: Gid[];
  /** 本作业在该库所的预约槽数 */
  reserve?: number;
  /** 事件后撤销的预约槽数 */
  release?: number;
}

export interface JobEvent {
  /** 全局事件代号（单调递增，保存再开后延续，不复用） */
  code: number;
  /** 整数模拟时刻 */
  time: number;
  kind: EventKind;
  jobNo?: number;
  /** 面向界面的中文一句话描述 */
  title: string;
  /** 库所 id -> 代号级变动明细 */
  places?: Record<string, PlaceEventDelta>;
}

/** 标记身世：初始标记或某作业生产 */
export interface TokenOrigin {
  source: 'initial' | 'job';
  time: number;
  jobNo?: number;
  transitionId?: string;
  eventCode?: number;
}

/** 库所运行期账本 */
export interface PlaceRuntime {
  id: string;
  capacity: number;
  /** 自由标记代号，始终升序 */
  free: Gid[];
  /** 作业号（字符串键） -> 该作业在制持有的原输入代号（升序） */
  wip: Record<string, Gid[]>;
  /** 作业号（字符串键） -> 该作业在该库所的预约槽数 */
  reserves: Record<string, number>;
}

export interface CancelRequest {
  /** 处理时刻（整数） */
  time: number;
  jobNo: number;
}

export interface JobRecord {
  /** 唯一作业号，入队时单调分配，也是同刻排序主键 */
  jobNo: number;
  /** 源变迁 id；同一变迁可被多个作业引用 */
  transitionId: string;
  /** 正整数持续时长（整数刻） */
  duration: number;
  /** 确定入队时刻（整数） */
  enqueueAt: number;
  /** 可选展示标记（如经典场景的 A/B），不参与调度 */
  tag?: string;
  status: JobStatus;
  /** 开始代次：每次成功开始 +1；完成回调必须携带当前代次才有效 */
  attemptNo: number;
  startedAt: number | null;
  /** 当前代次的绝对完成时刻 = startedAt + duration */
  finishAt: number | null;
  completedAt: number | null;
  cancelledAt: number | null;
  /** placeId -> 当前代次在制持有的输入代号 */
  holdings: Record<string, Gid[]>;
  /** placeId -> 当前代次在该库所的预约槽数 */
  reservations: Record<string, number>;
  /** 最近一次开始失败的具体原因（选择器也会实时重算） */
  waitReason: string | null;
  /** 取消时还回的原代号（用于界面核对） */
  cancelReturned?: Record<string, Gid[]>;
  /** 取消时撤销的预约 */
  cancelReleased?: Record<string, number>;
}

/** 可持久化的完整调度状态 */
export interface JobSimState {
  protocol: ProtocolId;
  /** 当前整数模拟钟 */
  now: number;
  /** 已分配的作业号数量；下一个作业号 = jobSeq + 1 */
  jobSeq: number;
  /** 下一个可分配的标记代号 */
  gidSeq: number;
  /** 下一个事件代号 */
  eventSeq: number;
  /** placeId -> 账本 */
  places: Record<string, PlaceRuntime>;
  /** 按作业号升序 */
  jobs: JobRecord[];
  /** 尚未处理的取消请求（按时刻触发） */
  cancels: CancelRequest[];
  /** 已发生事件流（按代号追加） */
  log: JobEvent[];
  /** gid -> 身世 */
  origins: Record<string, TokenOrigin>;
  phase: Phase;
  stallReason?: string;
  totalCommitted: number;
  totalCancelled: number;
}

export interface EnqueueJobInput {
  transitionId: string;
  duration: number;
  enqueueAt: number;
  tag?: string;
}

export interface StepResult {
  /** 本次是否推进了一个事件时刻 */
  moved: boolean;
  /** 推进到的时刻（未推进时为当前 now） */
  time: number;
  phase: Phase;
}

export interface PlaceView {
  place: PlaceNode;
  runtime: PlaceRuntime;
  freeCount: number;
  wipCount: number;
  reservedTotal: number;
  /** F + R */
  invariantValue: number;
  invariantOk: boolean;
  wipByJob: Array<{ jobNo: number; gids: Gid[] }>;
  reservesByJob: Array<{ jobNo: number; slots: number }>;
}

/* ------------------------------------------------------------------ */
/* 纯函数：生成代号选择与准入计划                                        */
/* ------------------------------------------------------------------ */

/**
 * 按生成代号升序从自由标记中选取 need 枚。
 * 返回所选代号与剩余自由代号（均升序）。need 超过数量时 chosen 为全部。
 */
export function selectByGeneration(freeGids: readonly Gid[], need: number): { chosen: Gid[]; remaining: Gid[] } {
  const sorted = [...freeGids].sort((a, b) => a - b);
  const n = Math.max(0, Math.floor(need));
  return { chosen: sorted.slice(0, n), remaining: sorted.slice(n) };
}

function sumRecord(rec: Record<string, number>): number {
  let s = 0;
  for (const k of Object.keys(rec)) s += rec[k] ?? 0;
  return s;
}

function sortGids(gids: Gid[]): Gid[] {
  return gids.sort((a, b) => a - b);
}

/** 校验入队输入；返回错误信息或 null */
export function validateJobInput(input: Partial<EnqueueJobInput>, def: NetDefinition): string | null {
  if (!input || typeof input.transitionId !== 'string' || !def.nodes.some((n) => n.kind === 'transition' && n.id === input.transitionId)) {
    return '请选择有效的源变迁';
  }
  if (!isPosInt(input.duration)) return '持续时长必须是正整数';
  if (!isNonNegInt(input.enqueueAt)) return '入队时刻必须是非负整数';
  return null;
}

interface StartItem {
  placeId: string;
  needIn: number;
  needOut: number;
  reserve: number;
  chosen: Gid[];
}

export type StartPlan = { ok: true; items: StartItem[] } | { ok: false; reason: string; placeId?: string };

/**
 * 只读评估一个等待作业能否开始（不修改状态）。
 * 多库所计划整体评估：任一库所缺标记或预约超容即失败，且不产生任何移动。
 */
export function evaluateStart(view: NetView, state: JobSimState, job: JobRecord): StartPlan {
  const pre = aggregatePreWeights(view.preArcs.get(job.transitionId) ?? []);
  const post = aggregatePostWeights(view.postArcs.get(job.transitionId) ?? []);
  const placeIds = new Set<string>([...Object.keys(pre), ...Object.keys(post)]);
  const items: StartItem[] = [];
  for (const pid of placeIds) {
    const placeNode = view.placeById.get(pid);
    const runtime = state.places[pid];
    if (!placeNode || !runtime) return { ok: false, reason: `库所 ${pid} 不存在于当前定义`, placeId: pid };
    const needIn = pre[pid] ?? 0;
    const needOut = post[pid] ?? 0;
    if (needIn > 0 && runtime.free.length < needIn) {
      return {
        ok: false,
        placeId: pid,
        reason: `「${placeNode.label}」自由标记不足：按代号升序需取 ${needIn} 枚，仅剩 ${runtime.free.length} 枚`,
      };
    }
    const reserve = Math.max(needIn, needOut);
    const reservedExisting = sumRecord(runtime.reserves);
    const freeAfterMove = runtime.free.length - needIn;
    const projected = freeAfterMove + reservedExisting + reserve;
    if (projected > placeNode.capacity) {
      return {
        ok: false,
        placeId: pid,
        reason:
          `「${placeNode.label}」预约容量不足：输入转在制后自由 ${freeAfterMove} + 现存预约 ${reservedExisting}` +
          ` + 本作业预约 ${reserve} = ${projected} > cap ${placeNode.capacity}`,
      };
    }
    const { chosen } = selectByGeneration(runtime.free, needIn);
    items.push({ placeId: pid, needIn, needOut, reserve, chosen });
  }
  return { ok: true, items };
}

function aggregatePreWeights(arcs: Arc[]): Record<string, number> {
  // 输入弧：source 是库所
  const out: Record<string, number> = {};
  for (const a of arcs) {
    if (a.weight === 0) continue;
    out[a.source] = (out[a.source] ?? 0) + a.weight;
  }
  return out;
}

function aggregatePostWeights(arcs: Arc[]): Record<string, number> {
  // 输出弧：target 是库所
  const out: Record<string, number> = {};
  for (const a of arcs) {
    if (a.weight === 0) continue;
    out[a.target] = (out[a.target] ?? 0) + a.weight;
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* 调度器                                                              */
/* ------------------------------------------------------------------ */

export class JobScheduler {
  readonly def: NetDefinition;
  readonly view: NetView;
  state: JobSimState;

  constructor(def: NetDefinition, state?: JobSimState) {
    this.def = def;
    this.view = buildView(def);
    this.state = state ?? JobScheduler.createInitial(def);
  }

  /** 从定义构造初始状态：每枚初始标记分配全局新代号 */
  static createInitial(def: NetDefinition): JobSimState {
    const view = buildView(def);
    const places: Record<string, PlaceRuntime> = {};
    let gidSeq = 1;
    const origins: Record<string, TokenOrigin> = {};
    for (const p of view.places) {
      const gids: Gid[] = [];
      for (let i = 0; i < p.initialMarking; i++) {
        const g = gidSeq++;
        gids.push(g);
        origins[String(g)] = { source: 'initial', time: 0 };
      }
      places[p.id] = { id: p.id, capacity: p.capacity, free: sortGids(gids), wip: {}, reserves: {} };
    }
    return {
      protocol: PROTOCOL_ID,
      now: 0,
      jobSeq: 0,
      gidSeq,
      eventSeq: 1,
      places,
      jobs: [],
      cancels: [],
      log: [],
      origins,
      phase: 'active',
      totalCommitted: 0,
      totalCancelled: 0,
    };
  }

  /** 保存再开：恢复纯数据快照并与当前定义对齐（代号/编号计数器延续） */
  static restore(def: NetDefinition, data: JobSimState | undefined): JobScheduler {
    if (!data) return new JobScheduler(def);
    const view = buildView(def);
    const state = structuredClone(data);
    state.protocol = PROTOCOL_ID;
    state.log = Array.isArray(state.log) ? state.log : [];
    state.jobs = Array.isArray(state.jobs) ? state.jobs : [];
    state.cancels = Array.isArray(state.cancels) ? state.cancels : [];
    state.origins = state.origins ?? {};
    state.places = state.places ?? {};
    for (const p of view.places) {
      const rt = state.places[p.id] ?? { id: p.id, capacity: p.capacity, free: [], wip: {}, reserves: {} };
      rt.id = p.id;
      rt.capacity = p.capacity;
      rt.free = sortGids((rt.free ?? []).filter((g) => Number.isSafeInteger(g) && g > 0));
      rt.wip = rt.wip ?? {};
      rt.reserves = rt.reserves ?? {};
      state.places[p.id] = rt;
    }
    // 计数器兜底：即使旧快照缺字段也不重用代号/事件号
    let maxGid = state.gidSeq ? state.gidSeq - 1 : 0;
    for (const pid of Object.keys(state.places)) {
      const rt = state.places[pid];
      for (const g of rt.free) maxGid = Math.max(maxGid, g);
      for (const ks of Object.keys(rt.wip)) for (const g of rt.wip[ks] ?? []) maxGid = Math.max(maxGid, g);
    }
    for (const k of Object.keys(state.origins)) maxGid = Math.max(maxGid, Number(k));
    state.gidSeq = Math.max(state.gidSeq ?? 1, maxGid + 1);
    state.eventSeq = Math.max(state.eventSeq ?? 1, ...state.log.map((e) => e.code + 1), 1);
    state.jobSeq = Math.max(state.jobSeq ?? 0, ...state.jobs.map((j) => j.jobNo), 0);
    return new JobScheduler(def, state);
  }

  snapshot(): JobSimState {
    return structuredClone(this.state);
  }

  /* ---------------- 事件流 ---------------- */

  private nextCode(): number {
    return this.state.eventSeq++;
  }

  private appendLog(
    kind: EventKind,
    time: number,
    title: string,
    opts: { jobNo?: number; places?: Record<string, PlaceEventDelta> } = {},
  ): JobEvent {
    const ev: JobEvent = { code: this.nextCode(), time, kind, title, ...(opts.jobNo ? { jobNo: opts.jobNo } : {}), ...(opts.places ? { places: opts.places } : {}) };
    this.state.log.push(ev);
    return ev;
  }

  private labelOfTransition(tid: string): string {
    return this.view.transitionById.get(tid)?.label ?? tid;
  }

  private labelOfPlace(pid: string): string {
    return this.view.placeById.get(pid)?.label ?? pid;
  }

  private allocGids(n: number, meta: { jobNo: number; transitionId: string; time: number }): Gid[] {
    const gids: Gid[] = [];
    for (let i = 0; i < n; i++) {
      const g = this.state.gidSeq++;
      gids.push(g);
      this.state.origins[String(g)] = { source: 'job', time: meta.time, jobNo: meta.jobNo, transitionId: meta.transitionId };
    }
    return gids;
  }

  /* ---------------- 外部操作 ---------------- */

  /** 入队一个作业（输入应已通过 validateJobInput）；返回作业记录 */
  enqueue(input: EnqueueJobInput): JobRecord {
    const err = validateJobInput(input, this.def);
    if (err) throw new Error(err);
    const jobNo = this.state.jobSeq + 1;
    this.state.jobSeq = jobNo;
    const job: JobRecord = {
      jobNo,
      transitionId: input.transitionId,
      duration: input.duration,
      enqueueAt: input.enqueueAt,
      ...(input.tag ? { tag: input.tag } : {}),
      status: 'pending',
      attemptNo: 0,
      startedAt: null,
      finishAt: null,
      completedAt: null,
      cancelledAt: null,
      holdings: {},
      reservations: {},
      waitReason: null,
    };
    this.state.jobs.push(job);
    return job;
  }

  /**
   * 取消作业。
   * - 不传 at：立即在当前钟点处理（UI 按钮使用），并立刻跑同刻流水线；
   * - 传 at（整数时刻）：登记为该时刻的取消事件，由 stepNext 按同刻顺序处理（测试/调度使用）。
   */
  cancelJob(jobNo: number, at?: number): void {
    const job = this.state.jobs.find((j) => j.jobNo === jobNo);
    if (!job) throw new Error(`作业 #${jobNo} 不存在`);
    this.state.cancels.push({ time: at ?? this.state.now, jobNo });
    if (at === undefined) this.runPipeline(this.state.now);
  }

  /** 下一个待处理事件时刻（入队/完成/取消）；无事件返回 null */
  nextEventTime(): number | null {
    const times: number[] = [];
    for (const j of this.state.jobs) {
      if (j.status === 'pending') times.push(j.enqueueAt);
      else if (j.status === 'working' && j.finishAt !== null) times.push(j.finishAt);
    }
    for (const c of this.state.cancels) times.push(c.time);
    if (times.length === 0) return null;
    return Math.min(...times);
  }

  /** 推进到下一个事件时刻并处理整个同刻流水线 */
  stepNext(): StepResult {
    const t = this.nextEventTime();
    if (t === null) {
      this.evaluatePhase();
      return { moved: false, time: this.state.now, phase: this.state.phase };
    }
    this.runPipeline(t);
    this.evaluatePhase();
    return { moved: true, time: t, phase: this.state.phase };
  }

  /** 连续推进直到没有事件（终态或停滞）；测试与“推进到终局”按钮使用 */
  runToQuiescence(maxSteps = 100000): { steps: number; phase: Phase } {
    let steps = 0;
    for (;;) {
      const r = this.stepNext();
      steps += 1;
      if (!r.moved) break;
      if (this.state.phase === 'finished' || this.state.phase === 'stalled') break;
      if (steps >= maxSteps) break;
    }
    return { steps, phase: this.state.phase };
  }

  /* ---------------- 同刻流水线（顺序即题目规定） ---------------- */

  private runPipeline(t: number): void {
    this.state.now = t;

    // 0) 接纳到达入队时刻的作业
    const dueEnqueue = this.state.jobs
      .filter((j) => j.status === 'pending' && j.enqueueAt <= t)
      .sort((a, b) => a.jobNo - b.jobNo);
    for (const j of dueEnqueue) {
      j.status = 'waiting';
      this.appendLog('enqueue', t, `作业 #${j.jobNo}${j.tag ? `（${j.tag}）` : ''} 入队：源变迁「${this.labelOfTransition(j.transitionId)}」，时长 ${j.duration}，入队时刻 ${j.enqueueAt}`, {
        jobNo: j.jobNo,
      });
    }

    // 1) 到时完成：先按作业号升序
    const dueComplete = this.state.jobs
      .filter((j) => j.status === 'working' && j.finishAt === t)
      .sort((a, b) => a.jobNo - b.jobNo);
    for (const j of dueComplete) {
      this.handleCompletion(j.jobNo, j.attemptNo, t);
    }

    // 2) 同刻取消：按作业号升序
    const dueCancels = this.state.cancels.filter((c) => c.time <= t).sort((a, b) => a.jobNo - b.jobNo);
    for (const c of dueCancels) {
      this.applyCancel(c.jobNo, t);
    }
    this.state.cancels = this.state.cancels.filter((c) => c.time > t);

    // 3) 等待者按入队序（入队时刻升序、作业号升序）逐个尝试开始
    const waiters = this.state.jobs
      .filter((j) => j.status === 'waiting')
      .sort((a, b) => a.enqueueAt - b.enqueueAt || a.jobNo - b.jobNo);
    for (const j of waiters) {
      this.tryStart(j, t);
    }
  }

  /**
   * 完成回调入口（带代次守卫）。
   * 任何异步定时器/旧回调都必须经过这里；作业已取消、代次不匹配或时刻不符时拒绝提交，
   * 杜绝旧完成回调对重试/新代次作业代为提交。
   */
  handleCompletion(jobNo: number, attemptNo: number, t: number): boolean {
    const j = this.state.jobs.find((x) => x.jobNo === jobNo);
    if (!j || j.status !== 'working' || j.attemptNo !== attemptNo || j.finishAt !== t) {
      this.appendLog(
        'stale-complete',
        t,
        `过期完成回调被拒绝：作业 #${jobNo} 第 ${attemptNo} 代与当前状态不匹配（不会代为提交）`,
        { jobNo },
      );
      return false;
    }
    this.commitCompletion(j, t);
    return true;
  }

  /** 早保协议的原子提交：消费在制原代号，产出全新代号，释放预约 */
  private commitCompletion(j: JobRecord, t: number): void {
    const pre = aggregatePreWeights(this.view.preArcs.get(j.transitionId) ?? []);
    const post = aggregatePostWeights(this.view.postArcs.get(j.transitionId) ?? []);
    const placeIds = new Set<string>([...Object.keys(pre), ...Object.keys(post), ...Object.keys(j.holdings), ...Object.keys(j.reservations)]);
    const deltas: Record<string, PlaceEventDelta> = {};

    for (const pid of placeIds) {
      const rt = this.state.places[pid];
      if (!rt) continue;
      const delta: PlaceEventDelta = {};
      // 消费：删除该作业 WIP 中的原输入代号（标记身份在此销毁）
      const held = j.holdings[pid] ?? [];
      if (held.length > 0) {
        delete rt.wip[String(j.jobNo)];
        delta.consumed = [...held];
      }
      // 生产：永远分配新生成代号
      const needOut = post[pid] ?? 0;
      if (needOut > 0) {
        const produced = this.allocGids(needOut, { jobNo: j.jobNo, transitionId: j.transitionId, time: t });
        rt.free.push(...produced);
        sortGids(rt.free);
        delta.produced = produced;
      }
      // 释放本作业在该库所的预约
      if (j.reservations[pid] !== undefined) {
        const slots = j.reservations[pid];
        delete rt.reserves[String(j.jobNo)];
        delete j.reservations[pid];
        delta.release = slots;
      }
      if (Object.keys(delta).length > 0) deltas[pid] = delta;
    }

    j.holdings = {};
    j.status = 'done';
    j.completedAt = t;
    j.waitReason = null;
    this.state.totalCommitted += 1;

    const consumedText = Object.entries(deltas)
      .map(([pid, d]) => `${this.labelOfPlace(pid)} 消费[${(d.consumed ?? []).map((g) => `#${g}`).join(',') || '无'}]`)
      .join('；');
    const producedText = Object.entries(deltas)
      .map(([pid, d]) => `${this.labelOfPlace(pid)} 产出[${(d.produced ?? []).map((g) => `#${g}`).join(',') || '无'}]`)
      .join('；');
    const ev = this.appendLog(
      'complete',
      t,
      `作业 #${j.jobNo}${j.tag ? `（${j.tag}）` : ''} 完成提交：${consumedText}；${producedText}（输出均为新生成代号）`,
      { jobNo: j.jobNo, places: deltas },
    );
    // 回填产出标记的事件代号
    for (const pid of Object.keys(deltas)) {
      for (const g of deltas[pid].produced ?? []) {
        const o = this.state.origins[String(g)];
        if (o) o.eventCode = ev.code;
      }
    }
  }

  /** 取消：早保作业按原代号还回输入、撤销预约；等待中作业无资源可还；已终态只忽略 */
  private applyCancel(jobNo: number, t: number): void {
    const j = this.state.jobs.find((x) => x.jobNo === jobNo);
    if (!j) return;

    if (j.status === 'working') {
      const returned: Record<string, Gid[]> = {};
      const released: Record<string, number> = {};
      const deltas: Record<string, PlaceEventDelta> = {};
      for (const pid of Object.keys(j.holdings)) {
        const rt = this.state.places[pid];
        const gids = j.holdings[pid] ?? [];
        if (rt && gids.length > 0) {
          rt.free.push(...gids); // 原代号原样还回
          sortGids(rt.free);
          delete rt.wip[String(j.jobNo)];
          returned[pid] = [...gids];
        }
        deltas[pid] = { returned: [...gids] };
      }
      for (const pid of Object.keys(j.reservations)) {
        const rt = this.state.places[pid];
        const slots = j.reservations[pid] ?? 0;
        if (rt) delete rt.reserves[String(j.jobNo)];
        released[pid] = slots;
        deltas[pid] = { ...(deltas[pid] ?? {}), release: slots };
      }
      j.holdings = {};
      j.reservations = {};
      j.cancelReturned = returned;
      j.cancelReleased = released;
      j.status = 'cancelled';
      j.cancelledAt = t;
      j.waitReason = null;
      this.state.totalCancelled += 1;
      const retText = Object.entries(returned)
        .map(([pid, gs]) => `${this.labelOfPlace(pid)}[${gs.map((g) => `#${g}`).join(',')}]`)
        .join('，');
      const relText = Object.entries(released)
        .map(([pid, n]) => `${this.labelOfPlace(pid)}×${n}`)
        .join('，');
      this.appendLog(
        'cancel',
        t,
        `作业 #${j.jobNo}${j.tag ? `（${j.tag}）` : ''} 取消：原输入代号${retText ? ` ${retText} 已还回自由库所` : '（无在制输入）'}；撤销预约${relText ? ` ${relText}` : '（无）'}`,
        { jobNo: j.jobNo, places: deltas },
      );
      return;
    }

    if (j.status === 'waiting' || j.status === 'pending') {
      j.status = 'cancelled';
      j.cancelledAt = t;
      j.waitReason = null;
      this.state.totalCancelled += 1;
      this.appendLog('cancel', t, `作业 #${j.jobNo}${j.tag ? `（${j.tag}）` : ''} 取消（尚未开始，未占用输入或预约）`, { jobNo: j.jobNo });
      return;
    }

    // done / cancelled：已成功的不能当取消回滚
    const doneText = j.status === 'done' ? `已于 t=${j.completedAt} 成功完成` : '此前已取消';
    this.appendLog('cancel-ignored', t, `取消请求忽略：作业 #${j.jobNo} ${doneText}，终态不回滚`, { jobNo: j.jobNo });
  }

  /** 尝试开始单个作业：先整体只读评估，通过后原子应用移动与预约 */
  private tryStart(j: JobRecord, t: number): void {
    const plan = evaluateStart(this.view, this.state, j);
    if (!plan.ok) {
      j.waitReason = plan.reason;
      return;
    }
    const deltas: Record<string, PlaceEventDelta> = {};
    for (const item of plan.items) {
      const rt = this.state.places[item.placeId];
      if (!rt) continue;
      const delta: PlaceEventDelta = {};
      if (item.needIn > 0) {
        const chosenSet = new Set(item.chosen);
        rt.free = rt.free.filter((g) => !chosenSet.has(g));
        sortGids(rt.free);
        rt.wip[String(j.jobNo)] = [...item.chosen];
        j.holdings[item.placeId] = [...item.chosen];
        delta.movedToWip = [...item.chosen];
      }
      if (item.reserve > 0) {
        rt.reserves[String(j.jobNo)] = item.reserve;
        j.reservations[item.placeId] = item.reserve;
        delta.reserve = item.reserve;
      }
      if (Object.keys(delta).length > 0) deltas[item.placeId] = delta;
    }
    j.attemptNo += 1;
    j.status = 'working';
    j.startedAt = t;
    j.finishAt = t + j.duration;
    j.waitReason = null;

    const pickText = Object.entries(deltas)
      .map(([pid, d]) => `${this.labelOfPlace(pid)} 取[${(d.movedToWip ?? []).map((g) => `#${g}`).join(',') || '无输入'}]${d.reserve ? `，预约 ${d.reserve} 槽` : ''}`)
      .join('；');
    this.appendLog(
      'start',
      t,
      `作业 #${j.jobNo}${j.tag ? `（${j.tag}）` : ''} 开始（第 ${j.attemptNo} 代，时长 ${j.duration}，预计 t=${j.finishAt} 完成）：${pickText}`,
      { jobNo: j.jobNo, places: deltas },
    );
  }

  /* ---------------- 停滞 / 终态判定 ---------------- */

  evaluatePhase(): Phase {
    const s = this.state;
    const allTerminal = s.jobs.length > 0 && s.jobs.every((j) => j.status === 'done' || j.status === 'cancelled');
    const hasFutureEnqueue = s.jobs.some((j) => j.status === 'pending' && j.enqueueAt > s.now);
    const hasWorking = s.jobs.some((j) => j.status === 'working');
    const waiting = s.jobs.filter((j) => j.status === 'waiting');

    if (allTerminal && s.cancels.length === 0) {
      s.phase = 'finished';
      s.stallReason = undefined;
      return s.phase;
    }

    if (!hasWorking && !hasFutureEnqueue && waiting.length > 0) {
      const plans = waiting.map((j) => ({ j, plan: evaluateStart(this.view, s, j) }));
      const anyFeasible = plans.some(({ plan }) => plan.ok);
      if (!anyFeasible) {
        if (s.phase !== 'stalled') {
          s.stallReason = plans
            .map(({ j, plan }) => `#${j.jobNo}：${plan.ok ? '可开始' : plan.reason}`)
            .join('；');
          this.appendLog('stall', s.now, `调度停滞：${waiting.length} 个等待作业均无法通过资源/预约准入，且无在制作业或未来入队事件——显示停滞而非完成`);
        }
        s.phase = 'stalled';
        return s.phase;
      }
    }

    s.phase = 'active';
    s.stallReason = undefined;
    return s.phase;
  }

  /* ---------------- 界面选择器 ---------------- */

  getPlaceViews(): PlaceView[] {
    return this.view.places.map((p) => {
      const rt = this.state.places[p.id] ?? { id: p.id, capacity: p.capacity, free: [], wip: {}, reserves: {} };
      const wipByJob = Object.keys(rt.wip)
        .map((k) => ({ jobNo: Number(k), gids: [...rt.wip[k]] }))
        .sort((a, b) => a.jobNo - b.jobNo);
      const reservesByJob = Object.keys(rt.reserves)
        .map((k) => ({ jobNo: Number(k), slots: rt.reserves[k] }))
        .sort((a, b) => a.jobNo - b.jobNo);
      const reservedTotal = sumRecord(rt.reserves);
      const invariantValue = rt.free.length + reservedTotal;
      return {
        place: p,
        runtime: rt,
        freeCount: rt.free.length,
        wipCount: wipByJob.reduce((n, w) => n + w.gids.length, 0),
        reservedTotal,
        invariantValue,
        invariantOk: invariantValue <= p.capacity,
        wipByJob,
        reservesByJob,
      };
    });
  }

  /** 实时重算某等待作业的阻塞原因（不依赖作业上缓存的 waitReason） */
  blockReason(job: JobRecord): string | null {
    if (job.status !== 'waiting') return null;
    const plan = evaluateStart(this.view, this.state, job);
    return plan.ok ? null : plan.reason;
  }

  getTokenOrigin(gid: Gid): TokenOrigin | undefined {
    return this.state.origins[String(gid)];
  }

  /** 守恒/代号不变量校验（测试与界面可调用）：返回每个库所 F+R<=cap 及 gid 唯一性 */
  verifyInvariants(): { ok: boolean; places: Array<{ placeId: string; free: number; reserved: number; cap: number; ok: boolean }>; duplicateGids: Gid[] } {
    const places = this.getPlaceViews().map((v) => ({
      placeId: v.place.id,
      free: v.freeCount,
      reserved: v.reservedTotal,
      cap: v.place.capacity,
      ok: v.invariantOk,
    }));
    const seen = new Map<Gid, number>();
    for (const p of this.view.places) {
      const rt = this.state.places[p.id];
      if (!rt) continue;
      for (const g of rt.free) seen.set(g, (seen.get(g) ?? 0) + 1);
      for (const k of Object.keys(rt.wip)) for (const g of rt.wip[k] ?? []) seen.set(g, (seen.get(g) ?? 0) + 1);
    }
    const duplicateGids = [...seen.entries()].filter(([, n]) => n > 1).map(([g]) => g);
    return { ok: places.every((p) => p.ok) && duplicateGids.length === 0, places, duplicateGids };
  }
}

/* ------------------------------------------------------------------ */
/* 纯选择器（供 React 面板在不持有调度器实例时使用快照）                  */
/* ------------------------------------------------------------------ */

export function getPlaceViews(def: NetDefinition, state: JobSimState): PlaceView[] {
  return new JobScheduler(def, state).getPlaceViews();
}

export function getBlockReason(def: NetDefinition, state: JobSimState, job: JobRecord): string | null {
  return new JobScheduler(def, state).blockReason(job);
}

export function jobRemaining(job: JobRecord, now: number): number | null {
  if (job.status !== 'working' || job.finishAt === null) return null;
  return Math.max(0, job.finishAt - now);
}

export function jobProgress(job: JobRecord, now: number): number {
  if (job.status !== 'working' || job.startedAt === null || job.finishAt === null || job.duration <= 0) return 0;
  const worked = Math.min(job.duration, Math.max(0, now - job.startedAt));
  return Math.round((worked / job.duration) * 100);
}

export function originLabel(state: JobSimState, gid: Gid, transitionLabel?: (id: string) => string): string {
  const o = state.origins[String(gid)];
  if (!o) return '未知';
  if (o.source === 'initial') return '初始标记';
  const t = transitionLabel ? transitionLabel(o.transitionId ?? '') : o.transitionId;
  return `作业#${o.jobNo}·${t}@t=${o.time}`;
}
