import { useMemo } from 'react';
import { LabApi } from './useLab';

/** 右侧检查器：点变迁看每条输入/输出资格，点标记追本次变化来源，点弧改弧权 */
export function Inspector({ lab }: { lab: LabApi }) {
  const { selection, draft, committed, engine, run, lastTouched } = lab;

  const delta = useMemo(() => engine.explainLastDelta(run), [engine, run]);

  if (!selection) {
    return (
      <section className="panel">
        <h3>检查器</h3>
        <p className="muted">未选择对象。在画布上点库所 / 变迁 / 弧查看可解释信息：</p>
        <ul className="hint-list">
          <li>点<b>变迁</b>：逐条列出输入资格（含净零自环）与输出容量检查</li>
          <li>点<b>库所标记</b>：追溯最近一步的消耗 / 生产来源</li>
          <li>点<b>弧</b>：编辑非负整数弧权</li>
        </ul>
      </section>
    );
  }

  if (selection.kind === 'arc') {
    const arc = draft.arcs.find((a) => a.id === selection.id);
    if (!arc) return <section className="panel"><h3>检查器</h3><p className="muted">弧已被删除。</p></section>;
    const src = draft.nodes.find((n) => n.id === arc.source);
    const dst = draft.nodes.find((n) => n.id === arc.target);
    return (
      <section className="panel">
        <h3>弧检查器</h3>
        <p className="muted">{src?.label} → {dst?.label}（{src?.kind === 'place' ? '输入弧 Pre' : '输出弧 Post'}）</p>
        <label className="field">
          弧权（非负整数）
          <input
            type="number"
            min={0}
            step={1}
            value={arc.weight}
            onChange={(e) => lab.updateArcWeight(arc.id, Number(e.target.value))}
          />
        </label>
        <p className="muted small">弧权 0 表示连接保留但不移动标记；改动属于草稿，发布后才作用于下一次实验。</p>
      </section>
    );
  }

  const draftNode = draft.nodes.find((n) => n.id === selection.id);
  if (!draftNode) return <section className="panel"><h3>检查器</h3><p className="muted">节点已被删除。</p></section>;
  const isCommitted = committed.nodes.some((n) => n.id === draftNode.id);

  if (draftNode.kind === 'place') {
    const currentMarking = run.marking[draftNode.id];
    const d = delta?.[draftNode.id];
    return (
      <section className="panel">
        <h3>库所检查器</h3>
        <label className="field">
          名称
          <input value={draftNode.label} onChange={(e) => lab.updateNodeField(draftNode.id, { label: e.target.value })} />
        </label>
        <div className="field-row">
          <label className="field">
            初始标记 m₀
            <input
              type="number" min={0} step={1} value={draftNode.initialMarking}
              onChange={(e) => lab.updateNodeField(draftNode.id, { initialMarking: Number(e.target.value) })}
            />
          </label>
          <label className="field">
            容量 cap
            <input
              type="number" min={1} step={1} value={draftNode.capacity}
              onChange={(e) => lab.updateNodeField(draftNode.id, { capacity: Number(e.target.value) })}
            />
          </label>
        </div>
        <div className={`stat-box ${lastTouched.includes(draftNode.id) ? 'touched-box' : ''}`}>
          <div>当前标记：<b>{currentMarking ?? '—'}</b>{currentMarking !== undefined && ` / ${draftNode.capacity}`}</div>
          {lastTouched.includes(draftNode.id) && <div className="small">本库所在最近一步被改变</div>}
        </div>
        {!isCommitted && <p className="warn small">这是草稿新增库所，发布为新实验后才参与执行。</p>}

        <h4>本次变化来源（最近一步）</h4>
        {!d ? (
          <p className="muted small">
            {run.steps.length === 0
              ? '还没有成功提交的步。零标记、无输入生产、无输出消费等情形都会在提交后在此解释。'
              : '最近一步未改变该库所（可能仅为净零自环）。'}
          </p>
        ) : (
          <div className="trace">
            <div>{d.from} → <b>{d.to}</b>（净 {d.delta > 0 ? `+${d.delta}` : d.delta}）</div>
            <div className="small">消耗来源：{d.consumed.length === 0 ? '无' : d.consumed.map((c) => `${labelOf(committed, c.transitionId)} ×${c.weight}`).join('，')}</div>
            <div className="small">生产来源：{d.produced.length === 0 ? '无（无输出消费）' : d.produced.map((c) => `${labelOf(committed, c.transitionId)} ×${c.weight}`).join('，')}</div>
          </div>
        )}
      </section>
    );
  }

  // 变迁
  if (!isCommitted) {
    return (
      <section className="panel">
        <h3>变迁检查器</h3>
        <p className="muted">草稿新增变迁「{draftNode.label}」，发布为新实验后可查看资格并发射。</p>
      </section>
    );
  }
  const q = engine.qualify(run.marking, draftNode.id);
  return (
    <section className="panel">
      <h3>变迁检查器 · {draftNode.label}</h3>
      <div className={`stat-box ${q.enabled ? 'ok-box' : 'bad-box'}`}>
        {q.enabled ? '✓ 当前可发射' : '✗ 当前不可发射'}
      </div>
      <h4>输入资格（m ≥ Pre，自环同样检查）</h4>
      {q.inputs.length === 0 && <p className="muted small">无输入弧：无输入生产变迁，不消耗任何标记。</p>}
      {q.inputs.map((i) => (
        <div key={i.arcId} className={`check-row ${i.ok ? 'ok' : 'bad'}`}>
          <span>{labelOf(committed, i.placeId)}</span>
          <span>需要 {i.weight} · 现有 {i.marking}</span>
          <span>{i.ok ? '✓' : `短缺 ${i.weight - i.marking}`}</span>
        </div>
      ))}
      <h4>输出容量（m − Pre + Post ≤ cap）</h4>
      {q.outputs.length === 0 && <p className="muted small">无输出弧：无输出消费变迁，不生产任何标记。</p>}
      {q.outputs.map((o) => (
        <div key={o.arcId} className={`check-row ${o.ok ? 'ok' : 'bad'}`}>
          <span>{labelOf(committed, o.placeId)}</span>
          <span>生产 {o.weight} · 预测 {o.projected}/{o.capacity}</span>
          <span>{o.ok ? '✓' : `超容 ${o.projected - o.capacity}`}</span>
        </div>
      ))}
      <button className="btn primary" disabled={!q.enabled} onClick={() => lab.singleFire(draftNode.id)}>
        单发此变迁
      </button>
    </section>
  );
}

function labelOf(def: { nodes: { id: string; label: string }[] }, id: string): string {
  return def.nodes.find((n) => n.id === id)?.label ?? id;
}
