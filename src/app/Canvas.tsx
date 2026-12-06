import { useRef, useState } from 'react';
import { Arc, NetDefinition, NetNode, PlaceNode, TransitionNode } from '../core/engine';

interface CanvasProps {
  def: NetDefinition;
  marking: Record<string, number>;
  /** 已提交定义中存在的节点 id（草稿里新增但未发布的节点不在其中） */
  committedIds: Set<string>;
  enabledIds: Set<string>;
  selectedId: string | null;
  touchedIds: Set<string>;
  connectMode: boolean;
  onSelect: (sel: { kind: 'node' | 'arc'; id: string } | null) => void;
  onMove: (id: string, x: number, y: number) => void;
  onConnect: (source: string, target: string) => { ok: boolean; reason?: string };
  onAddNode: (kind: 'place' | 'transition', x: number, y: number) => void;
  /** 时长作业队列视图：库所自由/在制/预约紧凑账 */
  jobMode?: boolean;
  jobHud?: Record<string, { free: number; wip: number; res: number }>;
  /** 时长作业队列视图：变迁 -> 工作中/等待作业数 */
  jobTransitionInfo?: Record<string, { working: number; waiting: number }>;
}

const PLACE_R = 28;
const T_W = 40;
const T_H = 26;

function nodeCenter(n: NetNode) {
  return { x: n.x, y: n.y };
}

/** 把线段终点缩到节点边框上 */
function borderPoint(n: NetNode, toward: { x: number; y: number }) {
  const c = nodeCenter(n);
  const dx = toward.x - c.x;
  const dy = toward.y - c.y;
  const len = Math.hypot(dx, dy) || 1;
  if (n.kind === 'place') {
    return { x: c.x + (dx / len) * PLACE_R, y: c.y + (dy / len) * PLACE_R };
  }
  // 矩形：按方向分量缩到半宽/半高
  const k = Math.min(T_W / 2 / (Math.abs(dx) || 1e-9), T_H / 2 / (Math.abs(dy) || 1e-9));
  return { x: c.x + dx * k, y: c.y + dy * k };
}

export function Canvas(props: CanvasProps) {
  const { def, marking, committedIds, enabledIds, selectedId, touchedIds, connectMode, jobMode, jobHud, jobTransitionInfo } = props;
  const svgRef = useRef<SVGSVGElement>(null);
  const [pendingSource, setPendingSource] = useState<string | null>(null);
  const [drag, setDrag] = useState<{ id: string; startX: number; startY: number; moved: boolean } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const toSvgPoint = (e: { clientX: number; clientY: number }) => {
    const svg = svgRef.current!;
    const rect = svg.getBoundingClientRect();
    const vb = svg.viewBox.baseVal;
    const scaleX = vb.width / rect.width;
    const scaleY = vb.height / rect.height;
    return {
      x: (e.clientX - rect.left) * scaleX + vb.x,
      y: (e.clientY - rect.top) * scaleY + vb.y,
    };
  };

  const flashNotice = (msg: string) => {
    setNotice(msg);
    window.setTimeout(() => setNotice(null), 2200);
  };

  const handleNodePointerDown = (e: React.PointerEvent, n: NetNode) => {
    if (connectMode) return; // 连线模式不用拖拽
    e.stopPropagation();
    (e.target as Element).setPointerCapture(e.pointerId);
    const p = toSvgPoint(e);
    setDrag({ id: n.id, startX: p.x, startY: p.y, moved: false });
  };

  const handlePointerMove = (e: React.PointerEvent) => {
    if (!drag) return;
    const p = toSvgPoint(e);
    const n = def.nodes.find((v) => v.id === drag.id)!;
    if (!drag.moved && Math.hypot(p.x - drag.startX, p.y - drag.startY) < 4) return;
    setDrag({ ...drag, moved: true });
    props.onMove(drag.id, n.x + (p.x - drag.startX), n.y + (p.y - drag.startY));
    setDrag({ id: drag.id, startX: p.x, startY: p.y, moved: true });
  };

  const handleNodeClick = (n: NetNode) => {
    if (drag?.moved) return; // 拖动结束不当作点击
    if (connectMode) {
      if (!pendingSource) {
        setPendingSource(n.id);
        return;
      }
      if (pendingSource === n.id) {
        setPendingSource(null);
        return;
      }
      const r = props.onConnect(pendingSource, n.id);
      if (!r.ok) flashNotice(r.reason ?? '连线失败');
      setPendingSource(null);
      return;
    }
    props.onSelect({ kind: 'node', id: n.id });
  };

  const handleCanvasDoubleClick = (e: React.MouseEvent) => {
    if (connectMode) return;
    if (e.target !== e.currentTarget) return; // 双击节点/弧不新建
    const p = toSvgPoint(e);
    // Shift+双击放变迁，普通双击放库所
    props.onAddNode(e.shiftKey ? 'transition' : 'place', p.x, p.y);
  };

  const reverseExists = (a: Arc) => def.arcs.some((o) => o.source === a.target && o.target === a.source);

  const arcPath = (a: Arc) => {
    const src = def.nodes.find((n) => n.id === a.source)!;
    const dst = def.nodes.find((n) => n.id === a.target)!;
    const s = borderPoint(src, nodeCenter(dst));
    const en = borderPoint(dst, nodeCenter(src));
    const curved = reverseExists(a);
    if (!curved) return { d: `M ${s.x} ${s.y} L ${en.x} ${en.y}`, mx: (s.x + en.x) / 2, my: (s.y + en.y) / 2 };
    // 双向弧：向垂直方向偏移，source->target 固定偏一侧
    const dx = en.x - s.x;
    const dy = en.y - s.y;
    const len = Math.hypot(dx, dy) || 1;
    const nx = -dy / len;
    const ny = dx / len;
    const off = 26;
    const cx = (s.x + en.x) / 2 + nx * off;
    const cy = (s.y + en.y) / 2 + ny * off;
    return { d: `M ${s.x} ${s.y} Q ${cx} ${cy} ${en.x} ${en.y}`, mx: cx, my: cy };
  };

  return (
    <div className="canvas-wrap">
      <svg
        ref={svgRef}
        viewBox="0 0 1200 720"
        className={`net-canvas ${connectMode ? 'connect-mode' : ''}`}
        onPointerMove={handlePointerMove}
        onPointerUp={() => setDrag(null)}
        onDoubleClick={handleCanvasDoubleClick}
        onClick={(e) => {
          if (e.target === e.currentTarget && !connectMode) props.onSelect(null);
        }}
      >
        <defs>
          <marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M 0 0 L 10 5 L 0 10 z" fill="#5b6472" />
          </marker>
          <marker id="arrow-selected" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M 0 0 L 10 5 L 0 10 z" fill="#1d6ff2" />
          </marker>
        </defs>

        {/* 弧 */}
        {def.arcs.map((a) => {
          const { d, mx, my } = arcPath(a);
          const isSel = selectedId === a.id;
          return (
            <g key={a.id} className="arc-group" onClick={(e) => { e.stopPropagation(); props.onSelect({ kind: 'arc', id: a.id }); }}>
              <path d={d} className={`arc ${isSel ? 'selected' : ''}`} markerEnd={`url(#${isSel ? 'arrow-selected' : 'arrow'})`} />
              <g transform={`translate(${mx}, ${my})`} className="arc-label">
                <rect x="-11" y="-11" width="22" height="22" rx="11" />
                <text textAnchor="middle" dominantBaseline="central">{a.weight}</text>
              </g>
            </g>
          );
        })}

        {/* 节点 */}
        {def.nodes.map((n) => {
          const isSel = selectedId === n.id;
          const isPending = pendingSource === n.id;
          const touched = n.kind === 'place' && touchedIds.has(n.id);
          const unpublished = !committedIds.has(n.id);
          if (n.kind === 'place') {
            const hud = jobMode ? jobHud?.[n.id] : undefined;
            return (
              <g
                key={n.id}
                className={`node place ${isSel ? 'selected' : ''} ${isPending ? 'pending' : ''} ${touched ? 'touched' : ''}`}
                transform={`translate(${n.x}, ${n.y})`}
                onPointerDown={(e) => handleNodePointerDown(e, n)}
                onClick={() => handleNodeClick(n)}
              >
                <circle r={PLACE_R} />
                <text className="node-label" y={-PLACE_R - 8} textAnchor="middle">{n.label}</text>
                <text className="marking-text" textAnchor="middle" dominantBaseline="central">
                  {marking[n.id] ?? 0}/{n.capacity}
                </text>
                {hud && (
                  <text className="job-hud-text" y={16} textAnchor="middle">
                    {`F${hud.free} W${hud.wip} R${hud.res}`}
                    <title>{`自由 ${hud.free} · 在制 ${hud.wip} · 预约 ${hud.res}`}</title>
                  </text>
                )}
                {unpublished && <text className="badge" y={PLACE_R + 16} textAnchor="middle">未发布</text>}
              </g>
            );
          }
          const t = n as TransitionNode;
          const enabled = enabledIds.has(t.id);
          const jt = jobMode ? jobTransitionInfo?.[t.id] : undefined;
          const jobWorking = jobMode && (jt?.working ?? 0) > 0;
          const transState = unpublished
            ? '未发布'
            : jobMode
              ? jt && jt.working > 0
                ? `作业中 ×${jt.working}`
                : jt && jt.waiting > 0
                  ? `排队 ×${jt.waiting}`
                  : '无作业'
              : enabled ? '可发射' : '不可发射';
          return (
            <g
              key={n.id}
              className={`node transition ${isSel ? 'selected' : ''} ${isPending ? 'pending' : ''} ${jobWorking ? 'job-working' : enabled ? 'enabled' : 'disabled'}`}
              transform={`translate(${n.x}, ${n.y})`}
              onPointerDown={(e) => handleNodePointerDown(e, n)}
              onClick={() => handleNodeClick(n)}
            >
              <rect x={-T_W / 2} y={-T_H / 2} width={T_W} height={T_H} rx="4" />
              <text className="node-label" y={-T_H / 2 - 8} textAnchor="middle">{n.label}</text>
              <text className={`trans-state ${jobWorking ? 'trans-job-work' : ''}`} y={T_H / 2 + 16} textAnchor="middle">
                {transState}
              </text>
            </g>
          );
        })}
      </svg>
      <div className="canvas-hints">
        {connectMode
          ? pendingSource
            ? '连线模式：再点一个异质节点（库所↔变迁）完成连线，点同一节点取消'
            : '连线模式：点选起始节点'
          : '双击空白添加库所 · Shift+双击添加变迁 · 拖动节点只改布局'}
        {notice && <span className="canvas-notice">{notice}</span>}
      </div>
    </div>
  );
}

export function placeOf(def: NetDefinition, id: string): PlaceNode | undefined {
  return def.nodes.find((n): n is PlaceNode => n.id === id && n.kind === 'place');
}
