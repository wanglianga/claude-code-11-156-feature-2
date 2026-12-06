import { LabApi } from './useLab';
import { getPlaceViews, originLabel } from '../core/jobs';

/**
 * 库所资源账面板：每个库所显示
 * - 自由标记（带生成代号 chips）
 * - 在制标记（按作业分组，代号为开始时选中的原资源）
 * - 预约槽位（按作业分组，早保 max(入,出)）
 * - 守恒校验 F + ΣR ≤ cap
 * - 每枚自由标记的资源来源（初始标记 / 某作业在某刻产出的新代号）
 */
export function PlaceResourcePanel({ lab }: { lab: LabApi }) {
  const { committed, jobSnap } = lab;
  const views = getPlaceViews(committed, jobSnap);
  const labelOf = (id: string) => committed.nodes.find((n) => n.id === id)?.label ?? id;

  return (
    <section className="panel resource-panel">
      <h3>库所资源账 · 自由 / 在制 / 预约</h3>
      <p className="muted small">
        每枚标记带全局生成代号 <code>#g</code>；选输入按代号升序取，产出永远发新代号。
        早保守恒式：<code>自由 F + 全部预约 R ≤ cap</code>。
      </p>

      {views.length === 0 && <p className="muted small">当前实验没有库所。</p>}

      <div className="place-accounts">
        {views.map((v) => (
          <div key={v.place.id} className={`place-account ${v.invariantOk ? '' : 'account-bad'}`}>
            <div className="place-account-head">
              <b>{v.place.label}</b>
              <span className={`small ${v.invariantOk ? 'ok-text' : 'bad-text'}`}>
                cap {v.place.capacity} · F{v.freeCount}+R{v.reservedTotal}={v.invariantValue}
                {v.invariantOk ? ' ✓' : ' ✗ 违反守恒'}
              </span>
            </div>

            <div className="res-row">
              <span className="res-tag tag-free">自由 {v.freeCount}</span>
              <span className="gid-chips">
                {v.runtime.free.length === 0 && <span className="muted small">—</span>}
                {v.runtime.free.map((g) => (
                  <span key={g} className="gid gid-free" title={originLabel(jobSnap, g, labelOf)}>
                    #{g}
                  </span>
                ))}
              </span>
            </div>

            <div className="res-row">
              <span className="res-tag tag-wip">在制 {v.wipCount}</span>
              <span className="gid-chips">
                {v.wipByJob.length === 0 && <span className="muted small">—</span>}
                {v.wipByJob.map((w) => (
                  <span key={w.jobNo} className="wip-group" title={`作业 #${w.jobNo} 开始时转入在制的原输入代号`}>
                    J#{w.jobNo}
                    {w.gids.map((g) => (
                      <span key={g} className="gid gid-wip" title={originLabel(jobSnap, g, labelOf)}>
                        #{g}
                      </span>
                    ))}
                  </span>
                ))}
              </span>
            </div>

            <div className="res-row">
              <span className="res-tag tag-res">预约 {v.reservedTotal} 槽</span>
              <span className="gid-chips">
                {v.reservesByJob.length === 0 && <span className="muted small">—</span>}
                {v.reservesByJob.map((r) => (
                  <span key={r.jobNo} className="res-group" title={`作业 #${r.jobNo} 按 max(输入数,输出数) 预约的槽位`}>
                    J#{r.jobNo}×{r.slots}
                  </span>
                ))}
              </span>
            </div>

            <div className="origin-line small muted">
              资源来源：
              {v.runtime.free.length === 0
                ? '当前无自由标记（在制/预约见上）'
                : v.runtime.free.map((g) => `#${g}←${originLabel(jobSnap, g, labelOf)}`).join('；')}
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}
