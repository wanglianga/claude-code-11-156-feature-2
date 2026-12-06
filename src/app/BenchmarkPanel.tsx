import { Fragment, useState } from 'react';
import { BenchmarkReport, runBenchmark } from '../core/executors';

/**
 * 2000 双库所循环基准面板。
 * 计数来自执行器真实的弧检查 / 受影响变迁 / 索引大小，而非渲染动画。
 */
export function BenchmarkPanel() {
  const [ringCount, setRingCount] = useState(2000);
  const [report, setReport] = useState<BenchmarkReport | null>(null);
  const [ms, setMs] = useState<number | null>(null);

  const run = () => {
    const t0 = performance.now();
    const r = runBenchmark(ringCount);
    setMs(performance.now() - t0);
    setReport(r);
  };

  return (
    <section className="panel benchmark">
      <h3>执行器基准（全扫 vs 依赖索引）</h3>
      <p className="muted small">
        生成 {ringCount} 个互不相连的双库所循环（容量 1），给半数变迁加共享资源净零自环。
        分别测量“单动一环”和“改动共享资源”时两条执行路线的真实弧检查数、受影响变迁数与索引大小。
      </p>
      <div className="btn-row">
        <label className="field inline">
          环数量
          <input type="number" min={1} max={5000} step={1} value={ringCount} onChange={(e) => setRingCount(Math.max(1, Number(e.target.value) || 1))} />
        </label>
        <button className="btn primary" onClick={run}>运行基准</button>
      </div>
      {report && (
        <>
          <div className="small muted">
            规模：库所 {report.placeCount} · 变迁 {report.transitionCount} · 弧 {report.arcCount} ·
            依赖索引大小（键+条目）{report.indexSize}（全扫索引为 0）· 耗时 {ms?.toFixed(1)} ms
          </div>
          <table className="bench-table">
            <thead>
              <tr><th>场景</th><th>执行器</th><th>真实弧检查</th><th>受影响变迁</th></tr>
            </thead>
            <tbody>
              {report.scenarios.map((s) => (
                <Fragment key={s.scenario}>
                  <tr>
                    <td rowSpan={2}>{s.scenario}</td>
                    <td>全扫</td>
                    <td>{s.fullScan.arcChecks}</td>
                    <td>{s.fullScan.affectedTransitions}</td>
                  </tr>
                  <tr>
                    <td>依赖索引</td>
                    <td>{s.indexed.arcChecks}</td>
                    <td>{s.indexed.affectedTransitions}</td>
                  </tr>
                </Fragment>
              ))}
            </tbody>
          </table>
          <p className="small muted">
            解读：局部动作下索引式只重判脏库所扇出的少数变迁；共享资源是高扇出库所，它一变，
            挂自环的半数变迁都要重判——索引省局部、怕扇出，两路线对 Pre、最终容量与净零自环的判定完全相同。
          </p>
        </>
      )}
    </section>
  );
}
