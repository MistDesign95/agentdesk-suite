import React, { useEffect, useRef, useState, useCallback, useImperativeHandle, forwardRef } from 'react';
import { select } from 'd3-selection';
import { zoom as d3zoom, zoomIdentity } from 'd3-zoom';
import { CardBody } from './cards.jsx';
import { laneColor, Icon, Glyph } from './glyphs.jsx';
import { SIZE } from '../lib/layout.mjs';

const COLS = [{ x: 24, t: '需求 · 决定' }, { x: 280, t: '工作包' }, { x: 556, t: '版本 →' }];

export const Board = forwardRef(function Board({ data, lay, byId, selected, picked, onSelect, onPick, onPins, onDropFiles, onCopyHandoff, onCaptureAct, onCaptureAll, onOpenViewer, onAddReq, onToggleLane, onCopyPointer, onEditLine, collapsed, rev, initialView, onView }, ref) {
  const vp = useRef(null);
  const zb = useRef(null);
  const [t, setT] = useState(initialView || { x: 32, y: 48, k: 1 });
  const [drag, setDrag] = useState(null);
  const [dropLane, setDropLane] = useState(null);
  const tRef = useRef(t); tRef.current = t;

  useEffect(() => {
    const el = vp.current;
    const z = d3zoom().scaleExtent([0.2, 2.5])
      .filter(e => (e.type === 'wheel' ? (e.ctrlKey || e.metaKey) : (!e.button && !(e.target.closest && e.target.closest('.node, button, .lanehead')))))
      .on('zoom', e => { const { x, y, k } = e.transform; setT({ x, y, k }); });
    zb.current = z;
    const s = select(el).call(z).on('dblclick.zoom', null);
    const iv = initialView || { x: 32, y: 48, k: 1 };
    s.call(z.transform, zoomIdentity.translate(iv.x, iv.y).scale(iv.k));
    const wheel = e => {
      if (e.ctrlKey || e.metaKey) return;
      e.preventDefault();
      const dx = e.shiftKey ? -e.deltaY : -e.deltaX; const dy = e.shiftKey ? 0 : -e.deltaY;
      z.translateBy(s, dx / tRef.current.k, dy / tRef.current.k);
    };
    el.addEventListener('wheel', wheel, { passive: false });
    return () => { el.removeEventListener('wheel', wheel); s.on('.zoom', null); };

  }, [data.root]);

  useEffect(() => { const h = setTimeout(() => onView && onView(t), 400); return () => clearTimeout(h); }, [t]);

  const animateTo = useCallback((x, y, k) => {
    select(vp.current).call(zb.current.transform, zoomIdentity.translate(x, y).scale(k));
  }, []);
  useImperativeHandle(ref, () => ({
    fit() {
      const r = vp.current.getBoundingClientRect();
      const w = Math.max(lay.width, 400), h = Math.max(lay.height, 200);
      const k = Math.max(0.2, Math.min(1.2, (r.width - 64) / w, (r.height - 80) / h));
      animateTo(32, 48, k);
    },
    zoom100() { animateTo(32, 48, 1); },
    focus(id) {
      const n = lay.nodes.find(x => x.id === id); if (!n) return;
      const r = vp.current.getBoundingClientRect(); const k = Math.max(tRef.current.k, 0.8);
      animateTo(r.width / 2 - (n.x + n.w / 2) * k, r.height / 2 - (n.y + n.h / 2) * k, k);
    },
  }), [lay, animateTo]);

  const clickWait = useRef(null);
  const startDrag = (e, n) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    const sx = e.clientX, sy = e.clientY; let moved = false;
    const move = ev => {
      const dx = (ev.clientX - sx) / tRef.current.k, dy = (ev.clientY - sy) / tRef.current.k;
      if (!moved && Math.hypot(dx, dy) < 4) return;
      moved = true; setDrag({ id: n.id, dx, dy });
    };
    const up = ev => {
      window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up);
      if (!moved) {
        setDrag(null);
        if (ev.shiftKey || ev.ctrlKey || ev.metaKey) onPick(n.id);
        else if (byId[n.id]?.type === 'V') {

          const t = clickWait.current;
          if (t && t.id === n.id) { clearTimeout(t.h); clickWait.current = null; return; }
          if (t) clearTimeout(t.h);
          clickWait.current = { id: n.id, h: setTimeout(() => { clickWait.current = null; onSelect(n.id); }, 300) };
        } else onSelect(n.id);
        return;
      }
      const dx = (ev.clientX - sx) / tRef.current.k, dy = (ev.clientY - sy) / tRef.current.k;
      setDrag(null);
      onPins({ [n.id]: { lane: n.lane, dx: Math.max(0, n.dx + dx), dy: Math.max(56, n.dy + dy) } });
    };
    window.addEventListener('pointermove', move); window.addEventListener('pointerup', up);
  };

  const pos = n => (drag && drag.id === n.id ? { x: n.x + drag.dx, y: n.y + drag.dy } : n);
  const nodeById = Object.fromEntries(lay.nodes.map(n => [n.id, n]));

  const laneAt = clientY => {
    const r = vp.current.getBoundingClientRect();
    const y = (clientY - r.top - t.y) / t.k;
    const l = lay.lanes.find(l => y >= l.y && y <= l.y + l.h);
    return l ? l.id : null;
  };

  return (
    <div className="board" ref={vp}
      onDragOver={e => { if ([...e.dataTransfer.types].includes('Files')) { e.preventDefault(); setDropLane(laneAt(e.clientY) || '_'); } }}
      onDragLeave={e => { if (e.currentTarget === e.target) setDropLane(null); }}
      onDrop={e => { e.preventDefault(); const lane = laneAt(e.clientY) || '_'; setDropLane(null); if (e.dataTransfer.files.length) onDropFiles([...e.dataTransfer.files], lane); }}
      onPointerDown={e => { if (!e.target.closest('.node') && !e.target.closest('.lanehead')) onSelect(null); }}>
      <div className="ruler" aria-hidden="true">
        {COLS.map(c => <span key={c.t} style={{ left: t.x + c.x * t.k }}>{c.t}</span>)}
      </div>
      <div className="world" style={{ transform: `translate(${t.x}px, ${t.y}px) scale(${t.k})` }}>
        {lay.lanes.map(l => (
          <div key={l.id} className={`lane${dropLane === l.id ? ' dropping' : ''}${l.collapsed ? ' collapsed' : ''}`} style={{ left: l.x, top: l.y, width: l.w, height: l.h, '--lc': laneColor(l.id) }}>
            <div className="lanehead">
              <button className="lanetoggle" onClick={() => onToggleLane(l.id)} aria-label={l.collapsed ? '展开' : '收起'} title={l.collapsed ? '展开' : '收起'}><Icon n={l.collapsed ? 'chevr' : 'chev'} size={14} /></button>
              <span className="lname" onDoubleClick={() => l.key && l.key !== '全局' && !data.sample && onEditLine(l.key)} title={l.key && l.key !== '全局' && !data.sample ? '双击改名' : undefined}>{l.name}</span>
              {l.status && l.status !== '进行中' && <span className="lstatus">{l.status}</span>}
              {l.collapsed && <span className="lcount">{l.hiddenCount} 张卡收起了</span>}
              {l.key !== '全局' && !data.sample && <button className="mini ghost" onClick={() => onAddReq(l.key)}><Icon n="plus" size={12} />需求</button>}
              {l.key && l.key !== '全局' && <button className="mini ghost lbtn" onClick={() => onCopyPointer(l.key)} title="复制指令：指向这条线的一句话，粘给 agent 再说要做什么" aria-label={`复制指向 ${l.key} 的指令`}><Icon n="copy" size={12} />指令</button>}
              {l.key && l.key !== '全局' && !data.sample && <button className="mini ghost lbtn" onClick={() => onEditLine(l.key)} title="改名、改目标和对应文件夹、删除这条线" aria-label={`编辑执行线 ${l.key}`}><Icon n="more" size={12} /></button>}
              {dropLane === l.id && <span className="drophint">松开登记成版本</span>}
            </div>
            {l.cap && <CapBar cap={l.cap} laneId={l.id} readonly={data.sample} onToggle={() => onToggleLane(`cap:${l.id}`)} onAll={onCaptureAll} />}
          </div>
        ))}
        <svg className="edges" width={lay.width + 400} height={lay.height + 400}>
          {lay.edges.map(e => {
            const a = nodeById[e.from], b = nodeById[e.to]; if (!a || !b) return null;
            const pa = pos(a), pb = pos(b);
            const x1 = pa.x + a.w, y1 = pa.y + Math.min(a.h / 2, 70), x2 = pb.x, y2 = pb.y + Math.min(b.h / 2, 70);
            const mx = (x1 + x2) / 2;
            const hot = selected === e.from || selected === e.to;
            return <g key={`${e.from}-${e.to}`} className={hot ? 'hot' : ''}>
              <path d={`M${x1} ${y1} C${mx} ${y1}, ${mx} ${y2}, ${x2 - 6} ${y2}`} />
              <path className="key" d={`M${x2 - 6} ${y2 - 4} L${x2 - 2} ${y2} L${x2 - 6} ${y2 + 4} L${x2 - 10} ${y2} Z`} />
            </g>;
          })}
        </svg>
        {lay.nodes.map(n => {
          const c = byId[n.id]; if (!c) return null;
          const p = pos(n);
          const rel = selected && related(byId[selected], c);
          return (
            <div key={n.id} className={`node t-${c.type}${selected === n.id ? ' sel' : ''}${rel ? ' rel' : ''}${drag && drag.id === n.id ? ' dragging' : ''}${n.pinned ? ' pinned' : ''}`}
              style={{ left: p.x, top: p.y, width: n.w, height: n.h }}
              onPointerDown={e => startDrag(e, n)} tabIndex={0}
              onKeyDown={e => { if (e.key === 'Enter') onSelect(n.id); if (e.key === ' ' && c.type === 'V') { e.preventDefault(); onOpenViewer(n.id); } }}
              onDoubleClick={e => { e.stopPropagation(); if (c.type === 'V') onOpenViewer(n.id); }}
              aria-label={`${c.id} ${c.fields.标题 || ''}`}>
              <CardBody c={c} node={n} root={data.root} picked={picked.has(n.id)} onCopy={onCopyHandoff} onAct={onCaptureAct} rev={rev} readonly={data.sample} />
              {c.type !== 'W' && <button className="ncopy" onPointerDown={e => e.stopPropagation()} onDoubleClick={e => e.stopPropagation()} onClick={e => { e.stopPropagation(); onCopyPointer(c.id); }} title="复制指令：指向这张卡的一句话，粘给 agent 再说要做什么" aria-label={`复制指向 ${c.id} 的指令`}><Icon n="copy" size={12} /></button>}
            </div>
          );
        })}
      </div>
    </div>
  );
});

function CapBar({ cap, readonly, onToggle, onAll }) {
  const n = cap.open.length; const k = cap.bulk.length;
  const skip = cap.warn ? `；${cap.warn} 条要注意的不在内，要单独点开看` : '';
  return (
    <div className={`capbar${cap.folded ? ' folded' : ''}`} style={{ top: cap.y }}>
      <button className="lanetoggle" onClick={onToggle} aria-expanded={!cap.folded} aria-label={cap.folded ? '展开工程改动' : '收起工程改动'} title={cap.folded ? '展开工程改动' : '收起工程改动'}><Icon n={cap.folded ? 'chevr' : 'chev'} size={14} /></button>
      <Glyph type="C" />
      <span className="capname">工程改动</span>
      <span className="capn">{n ? `${n} 条没处理` : `${cap.n} 条，都处理过了`}</span>
      {cap.warn > 0 && <span className="capwarn" title="文件不见了、新工程名字像备份这类，一键处理不会动它们，点卡片单独看">{cap.warn} 条要注意，单独看</span>}
      {k > 0 && !readonly && <span className="capacts">
        <button className="mini" onClick={() => onAll(cap.bulk, '已确认')} title={`这一栏 ${k} 条普通的改动提醒设为「知道了」${skip}。别的待办不受影响；之后在「视图设置 · 已完成」里还能看到`}>全部知道了{k < n ? ` ${k}` : ''}</button>
        <button className="mini ghost" onClick={() => onAll(cap.bulk, '忽略')} title={`这一栏 ${k} 条普通的改动提醒都忽略${skip}。别的待办不受影响；之后在「视图设置 · 废弃」里还能看到`}>全部忽略</button>
      </span>}
    </div>
  );
}

const A = v => (Array.isArray(v) ? v : v ? [v] : []);
function related(s, c) {
  if (!s || s.id === c.id) return false;
  const f = s.fields, g = c.fields;
  if (A(f.解决).includes(c.id) || A(g.解决).includes(s.id)) return true;
  if (A(f.范围).includes(c.id) || A(g.范围).includes(s.id)) return true;
  if (f.基于 === c.id || g.基于 === s.id) return true;
  return false;
}
