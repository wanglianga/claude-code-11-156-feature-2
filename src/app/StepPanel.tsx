import { LabApi } from './useLab';

/** 并发步构造与预检：真正扣资源前先解释冲突 */
export function StepPanel({ lab }: { lab: LabApi }) {
  const { committed, engine, run, stepVector, precheck, lastFailure, setTransitionCount, submitStep } = lab;
  const transitions = committed.nodes.filter((n) => n.kind === 'transition');

  return (
    <section className="panel">
      <h3>并发步（原子提交）</h3>
      <p className="muted small">
        为变迁设置重复次数。所有输入按<b>旧标记合计</b>，最终 m − ΣPre + ΣPost 在容量内才整体应用；
        不会先发一条给后一条借刚生产的标记。
      </p>
      {transitions.length === 0 && <p className="muted small">当前实验没有变迁。</p>}
      <div className="step-list">
        {transitions.map((t) => {
          const count = stepVector[t.id] ?? 0;
          const single = engine.checkTransition(run.marking, t.id);
          return (
            <div key={t.id} className="step-row">
              <span className="step-name" title={t.id}>{t.label}</span>
              <span className={`chip ${single.ok ? 'chip-ok' : 'chip-bad'}`}>{single.ok ? '单发可行' : '单发不可行'}</span>
              <input
                type="number"
                min={0}
                step={1}
                value={count}
                onChange={(e) => setTransitionCount(t.id, Number(e.target.value))}
              />
              <span className="small muted">次</span>
            </div>
          );
        })}
      </div>

      {precheck && (
        <div className={`precheck ${precheck.ok ? 'ok-box' : 'bad-box'}`}>
          <div><b>{precheck.ok ? '预检通过：可原子提交' : '预检冲突：提交将被拒绝并保旧标记'}</b></div>
          <div className="small">
            涉及变迁 {precheck.involvedTransitions.length} 条 · 触及库所 {precheck.touchedPlaces.length} 个
          </div>
          {precheck.violations.length > 0 && (
            <table className="violation-table">
              <thead><tr><th>库所</th><th>现有</th><th>ΣPre</th><th>ΣPost</th><th>容量</th><th>问题</th></tr></thead>
              <tbody>
                {precheck.violations.map((v) => (
                  <tr key={v.placeId}>
                    <td>{committed.nodes.find((n) => n.id === v.placeId)?.label}</td>
                    <td>{v.marking}</td>
                    <td>{v.totalPre}</td>
                    <td>{v.totalPost}</td>
                    <td>{v.capacity}</td>
                    <td>
                      {v.shortfall > 0 && <span className="bad-text">短缺 {v.shortfall} </span>}
                      {v.overflow > 0 && <span className="bad-text">超容 {v.overflow}</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}

      <div className="btn-row">
        <button className="btn primary" disabled={!precheck} onClick={submitStep}>原子提交并发步</button>
        <button className="btn" disabled={Object.keys(stepVector).length === 0} onClick={() => Object.keys(stepVector).forEach((k) => setTransitionCount(k, 0))}>
          清空次数
        </button>
      </div>

      {lastFailure && (
        <div className="failure-box">
          <b>最近一次提交被拒绝（标记未改变）：</b>
          <ul className="small">
            {lastFailure.result.violations.map((v) => (
              <li key={v.placeId}>
                {committed.nodes.find((n) => n.id === v.placeId)?.label}：
                {v.shortfall > 0 && `资源短缺 ${v.shortfall}（需 ${v.totalPre}，现有 ${v.marking}）`}
                {v.shortfall > 0 && v.overflow > 0 && '；'}
                {v.overflow > 0 && `超容 ${v.overflow}（最终 ${v.marking - v.totalPre + v.totalPost}，容量 ${v.capacity}）`}
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
