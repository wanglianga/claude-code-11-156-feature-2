import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  NetDefinition,
  NetEngine,
  NetNode,
  PlaceNode,
  RunState,
  StepCheckResult,
  StepVector,
  TransitionNode,
  genId,
  isNonNegInt,
  isPosInt,
} from '../core/engine';
import {
  EnqueueJobInput,
  JobScheduler,
  JobSimState,
  StepResult,
  validateJobInput,
} from '../core/jobs';
import { ExperimentRecord, experimentStore } from '../core/storage';
import { defaultNet } from '../core/examples';

export type Selection =
  | { kind: 'node'; id: string }
  | { kind: 'arc'; id: string }
  | null;

export interface LastFailure {
  at: number;
  vector: StepVector;
  result: StepCheckResult;
}

const STORAGE_ID = 'current-experiment';

function clone<T>(v: T): T {
  return structuredClone(v);
}

/** 从已提交定义派生引擎与初始运行态 */
function freshRun(def: NetDefinition): RunState {
  return new NetEngine(def).initialRun();
}

export function useLab() {
  const [committed, setCommitted] = useState<NetDefinition>(() => defaultNet());
  const [draft, setDraft] = useState<NetDefinition>(() => clone(defaultNet()));
  const [run, setRun] = useState<RunState>(() => freshRun(defaultNet()));
  const [selection, setSelection] = useState<Selection>(null);
  /** 并发步编辑区：transitionId -> 重复次数 */
  const [stepVector, setStepVector] = useState<StepVector>({});
  const [lastFailure, setLastFailure] = useState<LastFailure | null>(null);
  const [lastTouched, setLastTouched] = useState<string[]>([]);
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const [loaded, setLoaded] = useState(false);
  const saveTimer = useRef<number | null>(null);

  const engine = useMemo(() => new NetEngine(committed), [committed]);

  /* ---------------- 有时长作业队列（早保协议，独立整数事件钟） ---------------- */
  const jobRef = useRef<JobScheduler | null>(null);
  if (jobRef.current === null) {
    jobRef.current = new JobScheduler(committed);
  }
  const [jobSnap, setJobSnap] = useState<JobSimState>(() => jobRef.current!.snapshot());
  const syncJobs = useCallback(() => {
    setJobSnap(jobRef.current!.snapshot());
  }, []);

  /* ---------------- 启动时从 IndexedDB 恢复 ---------------- */
  useEffect(() => {
    let cancelled = false;
    experimentStore
      .load(STORAGE_ID)
      .then((rec) => {
        if (cancelled || !rec) return;
        setCommitted(rec.def);
        setDraft(rec.draftDef ?? clone(rec.def));
        setRun(rec.run);
        // 恢复作业队列快照：事件代号/作业号/标记代号计数器与剩余时刻一并延续
        const restored = JobScheduler.restore(rec.def, rec.job);
        jobRef.current = restored;
        setJobSnap(restored.snapshot());
      })
      .catch((e) => console.error('加载实验失败', e))
      .finally(() => !cancelled && setLoaded(true));
    return () => {
      cancelled = true;
    };
  }, []);

  /* ---------------- 自动保存（防抖 400ms） ---------------- */
  useEffect(() => {
    if (!loaded) return;
    setSaveState('saving');
    if (saveTimer.current) window.clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(() => {
      const now = Date.now();
      const record: ExperimentRecord = {
        id: STORAGE_ID,
        def: committed,
        draftDef: draft,
        run,
        job: jobSnap,
        createdAt: now,
        updatedAt: now,
      };
      experimentStore
        .save(record)
        .then(() => setSaveState('saved'))
        .catch((e) => {
          console.error('保存失败', e);
          setSaveState('error');
        });
    }, 400);
    return () => {
      if (saveTimer.current) window.clearTimeout(saveTimer.current);
    };
  }, [committed, draft, run, loaded, jobSnap]);

  /* ---------------- 图编辑（只改草稿，稳定身份不变） ---------------- */

  const mutateDraft = useCallback((fn: (d: NetDefinition) => void) => {
    setDraft((prev) => {
      const next = clone(prev);
      fn(next);
      next.updatedAt = Date.now();
      return next;
    });
  }, []);

  const addNode = useCallback(
    (kind: 'place' | 'transition', x: number, y: number) => {
      const id = genId(kind === 'place' ? 'p' : 't');
      mutateDraft((d) => {
        const node: NetNode =
          kind === 'place'
            ? ({ id, kind, label: `库所 ${d.nodes.filter((n) => n.kind === 'place').length + 1}`, x, y, initialMarking: 0, capacity: 1 } as PlaceNode)
            : ({ id, kind, label: `变迁 ${d.nodes.filter((n) => n.kind === 'transition').length + 1}`, x, y } as TransitionNode);
        d.nodes.push(node);
      });
      setSelection({ kind: 'node', id });
    },
    [mutateDraft],
  );

  const moveNode = useCallback(
    (id: string, x: number, y: number) => {
      mutateDraft((d) => {
        const n = d.nodes.find((v) => v.id === id);
        if (n) {
          n.x = Math.round(x);
          n.y = Math.round(y);
        }
      });
    },
    [mutateDraft],
  );

  const updateNodeField = useCallback(
    (id: string, patch: Partial<Pick<PlaceNode, 'label' | 'initialMarking' | 'capacity'>>) => {
      mutateDraft((d) => {
        const n = d.nodes.find((v) => v.id === id);
        if (!n) return;
        if (patch.label !== undefined) n.label = patch.label;
        if (n.kind === 'place') {
          if (patch.initialMarking !== undefined && isNonNegInt(patch.initialMarking)) n.initialMarking = patch.initialMarking;
          if (patch.capacity !== undefined && isPosInt(patch.capacity)) n.capacity = patch.capacity;
        }
      });
    },
    [mutateDraft],
  );

  /** 加弧：只允许库所 ↔ 变迁，重复弧则累加弧权 */
  const addArc = useCallback(
    (source: string, target: string): { ok: boolean; reason?: string } => {
      if (source === target) return { ok: false, reason: '不能连接节点自身' };
      const src = draft.nodes.find((n) => n.id === source);
      const dst = draft.nodes.find((n) => n.id === target);
      if (!src || !dst) return { ok: false, reason: '节点不存在' };
      if (src.kind === dst.kind) return { ok: false, reason: '弧只能连接库所与变迁' };
      const existing = draft.arcs.find((a) => a.source === source && a.target === target);
      if (existing) {
        mutateDraft((d) => {
          const a = d.arcs.find((v) => v.id === existing.id)!;
          a.weight += 1;
        });
        return { ok: true };
      }
      mutateDraft((d) => {
        d.arcs.push({ id: genId('a'), source, target, weight: 1 });
      });
      return { ok: true };
    },
    [draft, mutateDraft],
  );

  const updateArcWeight = useCallback(
    (id: string, weight: number) => {
      if (!isNonNegInt(weight)) return;
      mutateDraft((d) => {
        const a = d.arcs.find((v) => v.id === id);
        if (a) a.weight = weight;
      });
    },
    [mutateDraft],
  );

  /** 删除被选节点（级联删除其全部关联弧）或弧 */
  const deleteSelection = useCallback(() => {
    if (!selection) return;
    mutateDraft((d) => {
      if (selection.kind === 'node') {
        d.nodes = d.nodes.filter((n) => n.id !== selection.id);
        d.arcs = d.arcs.filter((a) => a.source !== selection.id && a.target !== selection.id);
      } else {
        d.arcs = d.arcs.filter((a) => a.id !== selection.id);
      }
    });
    setSelection(null);
  }, [selection, mutateDraft]);

  /** 载入内置示例；seed 为该示例预置的作业队列（如 A5/B1 经典场景），入队后不自动推进 */
  const loadExample = useCallback((def: NetDefinition, seed?: EnqueueJobInput[]) => {
    const fresh = clone(def);
    setCommitted(fresh);
    setDraft(clone(fresh));
    setRun(freshRun(fresh));
    setSelection(null);
    setStepVector({});
    setLastFailure(null);
    setLastTouched([]);
    const js = new JobScheduler(fresh);
    if (seed) for (const spec of seed) js.enqueue(spec);
    jobRef.current = js;
    setJobSnap(js.snapshot());
  }, []);

  /** 把草稿发布为下一次新实验定义（编辑图只在此刻影响运行） */
  const publishDraft = useCallback(() => {
    // 防御：容量必须为正、初始标记不超过容量，否则拒绝并说明
    const problems: string[] = [];
    for (const n of draft.nodes) {
      if (n.kind === 'place') {
        if (!isPosInt(n.capacity)) problems.push(`${n.label}：容量必须为正整数`);
        if (!isNonNegInt(n.initialMarking)) problems.push(`${n.label}：初始标记必须为非负整数`);
        if (isPosInt(n.capacity) && n.initialMarking > n.capacity) problems.push(`${n.label}：初始标记 ${n.initialMarking} 超过容量 ${n.capacity}`);
      }
    }
    for (const a of draft.arcs) {
      if (!isNonNegInt(a.weight)) problems.push(`弧 ${a.id}：弧权必须为非负整数`);
    }
    if (problems.length > 0) return { ok: false as const, problems };
    const fresh = clone(draft);
    setCommitted(fresh);
    setRun(freshRun(fresh));
    setStepVector({});
    setLastFailure(null);
    setLastTouched([]);
    // 发布新定义同时重置时长作业队列（旧队列绑定旧图身份）
    const js = new JobScheduler(fresh);
    jobRef.current = js;
    setJobSnap(js.snapshot());
    return { ok: true as const };
  }, [draft]);

  /* ---------------- 运行操作（作用于已提交定义） ---------------- */

  const singleFire = useCallback(
    (transitionId: string) => {
      const out = engine.applyStep(run, { [transitionId]: 1 }, Date.now());
      if (!out) {
        setLastFailure({ at: Date.now(), vector: { [transitionId]: 1 }, result: engine.checkStep(run.marking, { [transitionId]: 1 }) });
        return false;
      }
      setRun(out.run);
      setLastFailure(null);
      setLastTouched(out.result.touchedPlaces);
      return true;
    },
    [engine, run],
  );

  const setTransitionCount = useCallback((transitionId: string, count: number) => {
    setStepVector((prev) => {
      const next = { ...prev };
      if (!isPosInt(count)) delete next[transitionId];
      else next[transitionId] = count;
      return next;
    });
  }, []);

  /** 预检当前并发步（不扣资源，先解释冲突） */
  const precheck = useMemo<StepCheckResult | null>(() => {
    if (Object.keys(stepVector).length === 0) return null;
    return engine.checkStep(run.marking, stepVector);
  }, [engine, run.marking, stepVector]);

  /** 原子提交并发步；失败保旧标记并逐库所报告 */
  const submitStep = useCallback(() => {
    if (Object.keys(stepVector).length === 0) return false;
    const result = engine.checkStep(run.marking, stepVector);
    if (!result.ok) {
      setLastFailure({ at: Date.now(), vector: { ...stepVector }, result });
      return false;
    }
    const out = engine.applyStep(run, stepVector, Date.now());
    if (!out) {
      setLastFailure({ at: Date.now(), vector: { ...stepVector }, result });
      return false;
    }
    setRun(out.run);
    setLastFailure(null);
    setLastTouched(out.result.touchedPlaces);
    setStepVector({});
    return true;
  }, [engine, run, stepVector]);

  const undoLast = useCallback(() => {
    setRun((prev) => engine.undoLast(prev));
    setLastFailure(null);
  }, [engine]);

  const resetRun = useCallback(() => {
    setRun(engine.initialRun());
    setLastFailure(null);
    setLastTouched([]);
    setStepVector({});
  }, [engine]);

  const clearStorage = useCallback(async () => {
    await experimentStore.remove(STORAGE_ID);
    const fresh = defaultNet();
    setCommitted(fresh);
    setDraft(clone(fresh));
    setRun(freshRun(fresh));
    setSelection(null);
    setStepVector({});
    setLastFailure(null);
    const js = new JobScheduler(fresh);
    jobRef.current = js;
    setJobSnap(js.snapshot());
  }, []);

  /* ---------------- 时长作业队列操作（全部走整数事件核心） ---------------- */

  /** 入队；合法后推进一次事件刻，使入队时刻为当前钟点的作业立即参与开始尝试 */
  const enqueueJob = useCallback(
    (input: EnqueueJobInput): { ok: boolean; reason?: string } => {
      const js = jobRef.current!;
      const reason = validateJobInput(input, js.def);
      if (reason) return { ok: false, reason };
      js.enqueue(input);
      js.stepNext();
      syncJobs();
      return { ok: true };
    },
    [syncJobs],
  );

  /** 推进到下一个事件时刻（单步） */
  const jobStepNext = useCallback((): StepResult => {
    const r = jobRef.current!.stepNext();
    syncJobs();
    return r;
  }, [syncJobs]);

  /** 连续推进到终态/停滞（“推进到终局”） */
  const jobRunAll = useCallback(() => {
    jobRef.current!.runToQuiescence();
    syncJobs();
  }, [syncJobs]);

  /** 取消作业（立即在当前钟点按早保协议处理：还原代号输入、撤预约） */
  const cancelJob = useCallback(
    (jobNo: number) => {
      jobRef.current!.cancelJob(jobNo);
      syncJobs();
    },
    [syncJobs],
  );

  /** 清空作业队列并回到 t=0（不改变图定义与即时步运行态） */
  const resetJobs = useCallback(() => {
    const js = new JobScheduler(committed);
    jobRef.current = js;
    setJobSnap(js.snapshot());
  }, [committed]);

  return {
    // 数据
    committed,
    draft,
    run,
    engine,
    selection,
    stepVector,
    precheck,
    lastFailure,
    lastTouched,
    saveState,
    loaded,
    // 时长作业队列
    jobSnap,
    enqueueJob,
    jobStepNext,
    jobRunAll,
    cancelJob,
    resetJobs,
    // 选择
    setSelection,
    // 编辑
    addNode,
    moveNode,
    updateNodeField,
    addArc,
    updateArcWeight,
    deleteSelection,
    loadExample,
    publishDraft,
    // 运行
    singleFire,
    setTransitionCount,
    submitStep,
    undoLast,
    resetRun,
    clearStorage,
  };
}

export type LabApi = ReturnType<typeof useLab>;
