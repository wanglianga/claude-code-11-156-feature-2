import { LabApi } from './useLab';

/** 已提交步历史；撤销按整批快照恢复，不拆顺序回滚 */
export function HistoryPanel({ lab }: { lab: LabApi }) {
  const { committed, run, undoLast, resetRun } = lab;
  const label = (id: string) => committed.nodes.find((n) => n.id === id)?.label ?? id;

  return (
    <section className="panel">
      <h3>运行历史（{run.steps.length} 步）</h3>
      <div className="btn-row">
        <button className="btn" disabled={run.steps.length === 0} onClick={undoLast}>撤一步（整批恢复）</button>
        <button className="btn" disabled={run.steps.length === 0} onClick={resetRun}>重置到初始标记</button>
      </div>
      {run.steps.length === 0 ? (
        <p className="muted small">尚无提交。成功的单发与并发步都会作为一个原子步记录在这里。</p>
      ) : (
        <ol className="history-list">
          {[...run.steps].reverse().map((s) => (
            <li key={s.seq} className="history-item">
              <div><b>#{s.seq}</b> {Object.entries(s.vector).map(([tid, c]) => `${label(tid)}×${c}`).join('，')}</div>
              <div className="small muted">
                {committed.nodes
                  .filter((n) => n.kind === 'place')
                  .map((p) => `${p.label}: ${s.markingBefore[p.id] ?? 0}→${s.markingAfter[p.id] ?? 0}`)
                  .join(' · ')}
              </div>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
