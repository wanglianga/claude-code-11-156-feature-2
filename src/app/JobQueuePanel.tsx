import { useEffect, useState } from 'react';
import { LabApi } from './useLab';
import { JobRecord, JobStatus, getBlockReason, jobProgress, jobRemaining, validateJobInput } from '../core/jobs';
import { TIMED_CONTENTION_SEED, timedContentionExample } from '../core/examples';

const STATUS_META: Record<JobStatus, { label: string; cls: string }> = {
  pending: { label: '待入队', cls: 'chip-pending' },
  waiting: { label: '等待中', cls: 'chip-wait' },
  working: { label: '工作中', cls: 'chip-work' },
  done: { label: '已完成', cls: 'chip-done' },
  cancelled: { label: '已取消', cls: 'chip-cancel' },
};

const PLAY_INTERVAL_MS = 650;

function labelOf(committed: LabApi['committed'], id: string): string {
  return committed.nodes.find((n) => n.id === id)?.label ?? id;
}

/**
 * 时长作业队列面板：
 * - 入队（唯一作业号 / 正整数时长 / 确定入队时刻，同一变迁可被多作业引用）；
 * - 运输控制：下一事件单步、推进到终局、自动播放/暂停（播放只是按固定间隔调用确定性
 *   stepNext，引擎本身不读墙钟；暂停即停）；
 * - 作业状态：待入队 / 等待 / 工作中 / 已完成 / 已取消，以及早保协议下的代次（重做）标记；
 * - 事件代号流，编号跨保存延续。
 */
export function JobQueuePanel({ lab }: { lab: LabApi }) {
  const { committed, jobSnap, enqueueJob, jobStepNext, jobRunAll, cancelJob, resetJobs, loadExample } = lab;
  const transitions = committed.nodes.filter((n) => n.kind === 'transition');

  const [tid, setTid] = useState('');
  const [duration, setDuration] = useState('5');
  const [enqAt, setEnqAt] = useState(String(jobSnap.now));
  const [tag, setTag] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [playing, setPlaying] = useState(false);

  const effectiveTid = transitions.some((t) => t.id === tid) ? tid : (transitions[0]?.id ?? '');
  const inputCheck = validateJobInput(
    { transitionId: effectiveTid, duration: Number(duration), enqueueAt: Number(enqAt) },
    committed,
  );

  /* 自动播放：仅以定时器驱动确定性事件步进；暂停/卸载清理定时器，绝不靠墙钟推进引擎 */
  useEffect(() => {
    if (!playing) return;
    const id = window.setInterval(() => {
      jobStepNext();
    }, PLAY_INTERVAL_MS);
    return () => window.clearInterval(id);
  }, [playing, jobStepNext]);

  /* 到达终态/停滞时自动停止播放 */
  useEffect(() => {
    if (playing && jobSnap.phase !== 'active') setPlaying(false);
  }, [playing, jobSnap.phase]);

  const submitEnqueue = () => {
    if (inputCheck) {
      setFormError(inputCheck);
      return;
    }
    const r = enqueueJob({
      transitionId: effectiveTid,
      duration: Number(duration),
      enqueueAt: Number(enqAt),
      ...(tag.trim() ? { tag: tag.trim() } : {}),
    });
    if (!r.ok) {
      setFormError(r.reason ?? '入队失败');
      return;
    }
    setFormError(null);
    setTag('');
  };

  const loadCanonical = () => {
    setPlaying(false);
    loadExample(timedContentionExample(), TIMED_CONTENTION_SEED);
    // 载入后处理 t=0 刻：A 开始占资源、B 进入等待，便于直接观察后续单步
    jobStepNext();
  };

  const phaseMeta = {
    active: { text: '运行中 · 事件驱动', cls: 'phase-active' },
    stalled: { text: '停滞（非完成）', cls: 'phase-stalled' },
    finished: { text: '全部终态', cls: 'phase-finished' },
  }[jobSnap.phase];

  const transportDisabled = jobSnap.phase === 'finished' || jobSnap.phase === 'stalled';

  return (
    <section className="panel job-panel">
      <h3>
        时长作业队列
        <span className="protocol-badge">协议：早保 Eager-Reservation（唯一，不可切换）</span>
      </h3>

      <div className="protocol-box">
        <b>早保协议（所有作业与取消统一执行）</b>
        <p className="small">
          作业开始即按生成代号升序选取输入并把原标记转入<b>在制</b>，同时对每个库所预约
          <code> max(输入数, 输出数) </code>个槽，检查 <code>自由数 + 全部预约 ≤ cap</code> 后才开始；
          完成时原子消费原代号、输出一律发新代号并撤预约；取消时按<b>原代号</b>还回输入、撤预约。
          长作业先占资源保证提交，后来的短作业按入队序等待。
        </p>
      </div>

      <div className="job-transport">
        <span className="clock-box">
          整数时钟 <b>t={jobSnap.now}</b>
        </span>
        <span className={`phase-chip ${phaseMeta.cls}`}>{phaseMeta.text}</span>
        <button className="btn small primary" onClick={jobStepNext} disabled={transportDisabled} title="推进到下一个事件时刻（同刻顺序：完成→取消→开始）">
          ⏭ 下一事件
        </button>
        <button className="btn small" onClick={jobRunAll} title="连续推进直到全部终态或停滞">
          ⏩ 推进到终局
        </button>
        <button
          className={`btn small ${playing ? 'danger' : 'primary'}`}
          onClick={() => setPlaying((p) => !p)}
          disabled={jobSnap.jobs.length === 0}
        >
          {playing ? '⏸ 暂停' : '▶ 自动播放'}
        </button>
        <button className="btn small" onClick={() => { setPlaying(false); resetJobs(); }}>
          ↺ 重置队列
        </button>
      </div>

      {jobSnap.phase === 'stalled' && (
        <div className="stall-box">
          <b>⚠ 调度停滞：</b>
          <span className="small">{jobSnap.stallReason ?? '存在无法开始的等待作业，且无在制作业或未来入队事件。'}</span>
          <div className="small">这不是完成。可取消等待作业、入队能生产资源的作业，或从工具栏载入/发布新实验。</div>
        </div>
      )}
      {jobSnap.phase === 'finished' && jobSnap.jobs.length > 0 && (
        <div className="ok-box small">✓ 全部 {jobSnap.jobs.length} 个作业已终态（完成 {jobSnap.totalCommitted} · 取消 {jobSnap.totalCancelled}）。</div>
      )}

      {/* 入队表单 */}
      <div className="enqueue-form">
        <label className="field">
          源变迁（同一变迁可被多个作业引用）
          <select value={effectiveTid} onChange={(e) => setTid(e.target.value)}>
            {transitions.length === 0 && <option value="">（当前实验没有变迁）</option>}
            {transitions.map((t) => (
              <option key={t.id} value={t.id}>{t.label} · {t.id}</option>
            ))}
          </select>
        </label>
        <div className="field-row">
          <label className="field">
            持续时长（正整数刻）
            <input type="number" min={1} step={1} value={duration} onChange={(e) => setDuration(e.target.value)} />
          </label>
          <label className="field">
            入队时刻 t（非负整数）
            <input type="number" min={0} step={1} value={enqAt} onChange={(e) => setEnqAt(e.target.value)} />
          </label>
        </div>
        <label className="field">
          作业标记（可选，如 A / B）
          <input type="text" maxLength={12} value={tag} placeholder="例如 A（长5）" onChange={(e) => setTag(e.target.value)} />
        </label>
        <div className="btn-row">
          <button className="btn primary" onClick={submitEnqueue} disabled={!!inputCheck || !effectiveTid}>
            ＋ 入队作业（自动分配唯一作业号 #{jobSnap.jobSeq + 1}）
          </button>
          <button className="btn small" onClick={() => setEnqAt(String(jobSnap.now))}>入队时刻=当前 t</button>
          <button className="btn small" onClick={loadCanonical}>载入 A(5)/B(1) 经典场景</button>
        </div>
        {formError && <div className="failure-box small">{formError}</div>}
      </div>

      {/* 作业列表 */}
      <div className="job-list">
        {jobSnap.jobs.length === 0 && (
          <p className="muted small">
            还没有作业。选择一个变迁、填写正整数时长与入队时刻后入队；或点“载入 A(5)/B(1) 经典场景”查看
            cap1 共享资源下长作业先占、短作业排队的完整轨迹（早保结果：A@5 完成、B@6 完成）。
          </p>
        )}
        {jobSnap.jobs.map((j) => (
          <JobCard key={j.jobNo} job={j} now={jobSnap.now} onCancel={() => cancelJob(j.jobNo)} blockReason={getBlockReason(committed, jobSnap, j)} label={labelOf(committed, j.transitionId)} />
        ))}
      </div>

      {/* 事件代号流 */}
      {jobSnap.log.length > 0 && (
        <>
          <h4>事件代号流（保存再开后编号延续）</h4>
          <ol className="job-log">
            {[...jobSnap.log].slice(-16).reverse().map((e) => (
              <li key={e.code} className={`log-item log-${e.kind}`}>
                <span className="log-code">#{e.code}</span>
                <span className="log-time">t={e.time}</span>
                <span className="log-title">{e.title}</span>
              </li>
            ))}
          </ol>
        </>
      )}
    </section>
  );
}

function JobCard({
  job,
  now,
  blockReason,
  label,
  onCancel,
}: {
  job: JobRecord;
  now: number;
  blockReason: string | null;
  label: string;
  onCancel: () => void;
}) {
  const meta = STATUS_META[job.status];
  const remaining = jobRemaining(job, now);
  const progress = jobProgress(job, now);
  const terminal = job.status === 'done' || job.status === 'cancelled';

  return (
    <div className={`job-card job-card-${job.status}`}>
      <div className="job-card-head">
        <span className="job-no">#{job.jobNo}{job.tag ? ` · ${job.tag}` : ''}</span>
        <span className={`chip ${meta.cls}`}>{meta.label}</span>
        {job.attemptNo > 1 && <span className="chip chip-redo">重做 · 第 {job.attemptNo} 代</span>}
        {!terminal && (
          <button className="btn tiny danger" onClick={onCancel}>取消</button>
        )}
      </div>
      <div className="job-card-trans">{label}</div>
      <div className="job-card-meta small muted">
        入队 t={job.enqueueAt} · 时长 {job.duration} 刻
        {job.startedAt !== null && ` · 开始 t=${job.startedAt}`}
        {job.finishAt !== null && job.status === 'working' && ` · 预计完成 t=${job.finishAt}`}
      </div>

      {job.status === 'working' && (
        <>
          <div className="job-progress"><div className="job-progress-bar" style={{ width: `${progress}%` }} /></div>
          <div className="small">
            正在工作：已进行 {Math.min(job.duration, Math.max(0, now - (job.startedAt ?? now)))} / {job.duration} 刻
            {remaining !== null && ` · 剩余 ${remaining} 刻`}
          </div>
        </>
      )}
      {job.status === 'waiting' && (
        <div className="job-reason small">⏳ {blockReason ?? '等待资源变化后重试'}</div>
      )}
      {job.status === 'pending' && <div className="small muted">将于 t={job.enqueueAt} 到达入队时刻后参与开始尝试。</div>}
      {job.status === 'done' && <div className="ok-text small">✓ 原子提交于 t={job.completedAt}：输入按原代号消费，输出已分配新生成代号。</div>}
      {job.status === 'cancelled' && (
        <div className="small muted">
          取消于 t={job.cancelledAt}。
          {Object.keys(job.cancelReturned ?? {}).length > 0 &&
            ` 早保归还原输入代号：${Object.entries(job.cancelReturned!)
              .map(([p, gs]) => `${p}[${gs.map((g) => `#${g}`).join(',')}]`)
              .join('；')}；预约已撤销。`}
          {job.status === 'cancelled' && !job.cancelReturned && ' 作业尚未开始，未占用资源。'}
        </div>
      )}
    </div>
  );
}
