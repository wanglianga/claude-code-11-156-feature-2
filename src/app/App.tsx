import { useEffect, useMemo, useState } from 'react';
import { Canvas } from './Canvas';
import { Inspector } from './Inspector';
import { StepPanel } from './StepPanel';
import { HistoryPanel } from './HistoryPanel';
import { BenchmarkPanel } from './BenchmarkPanel';
import { JobQueuePanel } from './JobQueuePanel';
import { PlaceResourcePanel } from './PlaceResourcePanel';
import { useLab } from './useLab';
import { EXAMPLES } from '../core/examples';
import { getPlaceViews } from '../core/jobs';

type RunView = 'jobs' | 'steps';

export default function App() {
  const lab = useLab();
  const [connectMode, setConnectMode] = useState(false);
  const [publishMsg, setPublishMsg] = useState<string[] | null>(null);
  const [tab, setTab] = useState<'run' | 'bench'>('run');
  const [runView, setRunView] = useState<RunView>('jobs');

  const enabledIds = useMemo(() => {
    const set = new Set<string>();
    for (const n of lab.committed.nodes) {
      if (n.kind === 'transition' && lab.engine.checkTransition(lab.run.marking, n.id).ok) set.add(n.id);
    }
    return set;
  }, [lab.committed, lab.engine, lab.run.marking]);

  const committedIds = useMemo(() => new Set(lab.committed.nodes.map((n) => n.id)), [lab.committed]);
  const touchedIds = useMemo(() => new Set(lab.lastTouched), [lab.lastTouched]);
  const selectedId = lab.selection?.id ?? null;

  const dirty = useMemo(() => JSON.stringify(lab.draft) !== JSON.stringify(lab.committed), [lab.draft, lab.committed]);

  /* 时长作业队列 -> 画布紧凑账与计数 */
  const jobPlaceViews = useMemo(() => getPlaceViews(lab.committed, lab.jobSnap), [lab.committed, lab.jobSnap]);
  const jobHud = useMemo(() => {
    const m: Record<string, { free: number; wip: number; res: number }> = {};
    const marking: Record<string, number> = {};
    for (const v of jobPlaceViews) {
      m[v.place.id] = { free: v.freeCount, wip: v.wipCount, res: v.reservedTotal };
      // 画布中心大数：库所内物理标记总数 = 自由 + 在制（预约是空槽，不是标记）
      marking[v.place.id] = v.freeCount + v.wipCount;
    }
    return { hud: m, marking };
  }, [jobPlaceViews]);
  const jobTransitionInfo = useMemo(() => {
    const m: Record<string, { working: number; waiting: number }> = {};
    for (const j of lab.jobSnap.jobs) {
      const cur = m[j.transitionId] ?? { working: 0, waiting: 0 };
      if (j.status === 'working') cur.working += 1;
      else if (j.status === 'waiting' || j.status === 'pending') cur.waiting += 1;
      m[j.transitionId] = cur;
    }
    return m;
  }, [lab.jobSnap.jobs]);

  // Delete / Backspace 删除被选节点（输入框聚焦时不触发）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return;
      if ((e.key === 'Delete' || e.key === 'Backspace') && lab.selection) {
        e.preventDefault();
        lab.deleteSelection();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [lab.selection, lab.deleteSelection]);

  return (
    <div className="app">
      <header className="topbar">
        <div>
          <h1>加权标记网实验室</h1>
          <span className="subtitle">整数执行核心 · 原子并发步 · 有时长作业队列（生成代号 + 早保协议）· IndexedDB 存储（虚构资源规则，无真实业务语义）</span>
        </div>
        <div className="topbar-right">
          <span className={`save-state save-${lab.saveState}`}>
            {lab.loaded ? ({ idle: '待保存', saving: '保存中…', saved: '已存入 IndexedDB', error: '保存失败' }[lab.saveState]) : '加载中…'}
          </span>
          <button className="btn danger small" onClick={() => { if (confirm('清空本地存储并载入默认示例？')) lab.clearStorage(); }}>
            清空本地数据
          </button>
        </div>
      </header>

      <div className="toolbar">
        <span className="tool-group">
          示例：
          {EXAMPLES.map((ex) => (
            <button key={ex.key} className="btn small" onClick={() => { lab.loadExample(ex.build(), ex.seed); setConnectMode(false); }}>{ex.title}</button>
          ))}
        </span>
        <span className="tool-group">
          <button className="btn small" onClick={() => lab.addNode('place', 200 + Math.round(Math.random() * 600), 160 + Math.round(Math.random() * 360))}>+ 库所</button>
          <button className="btn small" onClick={() => lab.addNode('transition', 200 + Math.round(Math.random() * 600), 160 + Math.round(Math.random() * 360))}>+ 变迁</button>
          <button className={`btn small ${connectMode ? 'primary' : ''}`} onClick={() => setConnectMode((v) => !v)}>
            {connectMode ? '退出连线' : '连线模式'}
          </button>
          <button className="btn small danger" disabled={!lab.selection} onClick={lab.deleteSelection}>删除所选（级联弧）</button>
        </span>
        <span className="tool-group">
          <button
            className="btn primary"
            onClick={() => {
              const r = lab.publishDraft();
              if (!r.ok) setPublishMsg(r.problems);
              else setPublishMsg(null);
            }}
          >
            发布为新实验{dirty ? '（草稿有改动）' : ''}
          </button>
        </span>
      </div>

      {publishMsg && (
        <div className="failure-box">
          <b>无法发布，请修正整数约束：</b>
          <ul className="small">{publishMsg.map((m, i) => <li key={i}>{m}</li>)}</ul>
        </div>
      )}

      <div className="tabs">
        <button className={`tab ${tab === 'run' ? 'active' : ''}`} onClick={() => setTab('run')}>运行台</button>
        <button className={`tab ${tab === 'bench' ? 'active' : ''}`} onClick={() => setTab('bench')}>执行器基准</button>
      </div>

      {tab === 'run' ? (
        <>
          <div className="view-switch" role="tablist" aria-label="运行视图">
            <button
              className={`view-tab ${runView === 'jobs' ? 'active' : ''}`}
              onClick={() => setRunView('jobs')}
            >
              时长作业队列（生成代号 · 早保协议）
            </button>
            <button
              className={`view-tab ${runView === 'steps' ? 'active' : ''}`}
              onClick={() => setRunView('steps')}
            >
              即时并发步（原子提交）
            </button>
            <span className="view-switch-hint small muted">
              两个视图共用同一张图与草稿编辑；作业队列使用独立整数事件钟，不跟墙钟走。
            </span>
          </div>
          <div className="main-grid">
            <div className="canvas-area">
              <Canvas
                def={lab.draft}
                marking={runView === 'jobs' ? jobHud.marking : lab.run.marking}
                committedIds={committedIds}
                enabledIds={enabledIds}
                selectedId={selectedId}
                touchedIds={touchedIds}
                connectMode={connectMode}
                onSelect={lab.setSelection}
                onMove={lab.moveNode}
                onConnect={lab.addArc}
                onAddNode={lab.addNode}
                jobMode={runView === 'jobs'}
                jobHud={jobHud.hud}
                jobTransitionInfo={jobTransitionInfo}
              />
            </div>
            <aside className="side">
              <div className="view-pane" hidden={runView !== 'jobs'}>
                <JobQueuePanel lab={lab} />
                <PlaceResourcePanel lab={lab} />
              </div>
              <div className="view-pane" hidden={runView !== 'steps'}>
                <Inspector lab={lab} />
                <StepPanel lab={lab} />
                <HistoryPanel lab={lab} />
              </div>
            </aside>
          </div>
        </>
      ) : (
        <div className="bench-area">
          <BenchmarkPanel />
        </div>
      )}
    </div>
  );
}
