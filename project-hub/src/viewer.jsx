import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { rpc, fileUrl, copyText } from './api.js';
import { Icon } from './glyphs.jsx';

export const COLORS = [
  ['#FF0000', '红'], ['#FF8000', '橙'], ['#FFFF00', '黄'], ['#00FF00', '绿'], ['#00FFFF', '青'],
  ['#0040FF', '蓝'], ['#FF00FF', '品红'], ['#FFFFFF', '白'], ['#000000', '黑'],
];
const WIDTHS = [['细', 1], ['中', 1.75], ['粗', 3]];
const TOOLS = [['hand', '移动', 'H'], ['rect', '框', 'R'], ['ellipse', '圈', 'O'], ['arrow', '箭头', 'A'], ['pen', '画笔', 'P']];
const store = { get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : v; } catch { return d; } }, set(k, v) { try { localStorage.setItem(k, String(v)); } catch {} } };
export function haloOf(c) {
  const m = /^#?([0-9a-f]{6})$/i.exec(c || ''); if (!m) return '#000000';
  const n = parseInt(m[1], 16); const ch = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
  const L = 0.2126 * ch(n >> 16) + 0.7152 * ch((n >> 8) & 255) + 0.0722 * ch(n & 255);
  return L > 0.3 ? '#000000' : '#FFFFFF';
}
const FPS_LIST = [23.976, 24, 25, 29.97, 30, 50, 59.94, 60];
const isVideo = f => /\.(mp4|m4v|mov|webm|mkv)$/i.test(f || '');

export function guessFps(spec) {
  const m = String(spec || '').match(/(\d+(?:\.\d+)?)\s*(?:fps|帧)/i);
  const v = m ? +m[1] : 25;
  return v > 0 && v < 240 ? v : 25;
}

const STD_FPS = [12, 15, 23.976, 24, 25, 29.97, 30, 48, 50, 59.94, 60, 120];
export function snapFps(f) {
  let best = null; for (const s of STD_FPS) if (Math.abs(f - s) / s < 0.01 && (!best || Math.abs(f - s) < Math.abs(f - best))) best = s;
  return best ?? Math.round(f * 1000) / 1000;
}
export function timecode(frame, fps) {
  const f = Math.max(0, Math.round(frame || 0));
  const base = Math.round(fps) || 25;
  const ff = f % base; const s = Math.floor(f / base);
  const p = n => String(n).padStart(2, '0');
  return `${p(Math.floor(s / 3600))}:${p(Math.floor(s / 60) % 60)}:${p(s % 60)}:${p(ff)}`;
}

export function Viewer({ data, card, media, startMedia, startAnnotation, onClose, say, onChanged }) {
  const stageRef = useRef(null);
  const vidRef = useRef(null);
  const [cur, setCur] = useState(startMedia || media[0]);
  const [natRaw, setNat] = useState(null);
  const [view, setView] = useState({ k: 1, x: 0, y: 0 });
  const viewRef = useRef(view); viewRef.current = view;
  const [tool, setTool] = useState('hand');
  const [color, setColorRaw] = useState(() => { const c = store.get('hub.ann.color', COLORS[0][0]); return COLORS.some(x => x[0] === c) ? c : COLORS[0][0]; });
  const [lwi, setLwiRaw] = useState(() => { const i = +store.get('hub.ann.width', 1); return i >= 0 && i < WIDTHS.length ? i : 1; });
  const setColor = c => { setColorRaw(c); store.set('hub.ann.color', c); };
  const setLwi = i => { const v = Math.max(0, Math.min(WIDTHS.length - 1, i)); setLwiRaw(v); store.set('hub.ann.width', v); };
  const [shapes, setShapes] = useState([]);
  const [draft, setDraft] = useState(null);
  const [text, setText] = useState('');
  const [makeReq, setMakeReq] = useState(true);
  const [items, setItems] = useState([]);
  const [showing, setShowing] = useState(null);
  const [hover, setHover] = useState(null);
  const [playing, setPlaying] = useState(false);
  const [frame, setFrame] = useState(0);
  const [dur, setDur] = useState(0);

  const [vinfo, setVinfo] = useState(null);
  const [manualFps, setManualFps] = useState(null);
  const [measuredFps, setMeasuredFps] = useState(null);
  const savedFps = (() => { try { return +localStorage.getItem(`hub.fpsm.${data.root}`) || 0; } catch { return 0; } })();
  const fps = manualFps || (vinfo && vinfo.fps) || measuredFps || savedFps || guessFps(data.project.fields.规格);
  const fpsFrom = manualFps ? '手选' : vinfo && vinfo.fps ? '视频' : measuredFps ? '播放时测出' : savedFps ? '上次选的' : '项目规格';
  const [fEdit, setFEdit] = useState(null);
  const [muted, setMuted] = useState(true);
  const [busy, setBusy] = useState(false);
  const [confirmDel, setConfirmDel] = useState(null);
  const fpsRef = useRef(fps); fpsRef.current = fps;
  const video = !showing && isVideo(cur);
  const src = showing ? fileUrl(data.root, showing.图) : fileUrl(data.root, cur);
  const nat = natRaw && natRaw.src === src ? natRaw : null;
  const total = vinfo && vinfo.frames && fps === vinfo.fps ? vinfo.frames : Math.max(1, Math.round(dur * fps));
  const base = nat ? Math.max(2, nat.w / 480) : 3;
  const lw = Math.round(base * WIDTHS[lwi][1] * 10) / 10;

  const loadItems = useCallback(() => rpc('annotations', { root: data.root, id: card.id }).then(setItems).catch(() => {}), [data.root, card.id]);
  useEffect(() => { loadItems(); }, [loadItems]);
  useEffect(() => { if (startAnnotation && items.length) { const a = items.find(x => x.id === startAnnotation); if (a) setShowing(a); } }, [startAnnotation, items.length]);
  useEffect(() => {
    setVinfo(null); setManualFps(null); setMeasuredFps(null);
    if (!isVideo(cur)) return;
    let live = true;
    rpc('videoInfo', { root: data.root, rel: cur }).then(r => { if (live) setVinfo(r || null); }).catch(() => {});
    return () => { live = false; };
  }, [cur, data.root]);
  const pickFps = v => { setManualFps(vinfo && v === vinfo.fps ? null : v); if (!vinfo) { try { localStorage.setItem(`hub.fpsm.${data.root}`, String(v)); } catch {} } };

  const fit = useCallback((n = nat) => {
    const el = stageRef.current; if (!el || !n) return;
    const r = el.getBoundingClientRect();
    const k = Math.min((r.width - 40) / n.w, (r.height - 40) / n.h, 4);
    setView({ k, x: (r.width - n.w * k) / 2, y: (r.height - n.h * k) / 2 });
  }, [nat]);
  const actual = useCallback((cx, cy) => {
    const el = stageRef.current; if (!el || !nat) return;
    const r = el.getBoundingClientRect(); const v = viewRef.current;
    const px = cx ?? r.width / 2, py = cy ?? r.height / 2;
    const nx = (px - v.x) / v.k, ny = (py - v.y) / v.k;
    setView({ k: 1, x: px - nx, y: py - ny });
  }, [nat]);
  const onLoaded = (w, h) => { const n = { w, h, src }; setNat(n); requestAnimationFrame(() => fit(n)); };
  useEffect(() => { setShapes([]); setFrame(0); setPlaying(false); }, [cur, showing && showing.id]);

  const offRef = useRef(0);
  const frameOf = mt => Math.max(0, Math.min(total - 1, Math.round((mt - offRef.current) * fpsRef.current)));
  useEffect(() => {
    const v = vidRef.current; if (!v || !video) return;
    let h; let last = null; const gaps = [];
    const tick = (_, md) => {
      setFrame(md ? frameOf(md.mediaTime) : Math.min(total - 1, Math.floor(v.currentTime * fpsRef.current + 1e-3)));

      if (md && !vinfo && !measuredFps) {
        if (last && md.presentedFrames === last.presentedFrames + 1) { const d = md.mediaTime - last.mediaTime; if (d > 0.002 && d < 0.2) gaps.push(d); }
        last = md;
        if (gaps.length >= 24) {

          const m = Math.min(...gaps); const near = gaps.filter(g => g < m * 1.5);
          const f = snapFps(near.length / near.reduce((a, b) => a + b, 0));
          if (f >= 10 && f <= 120) setMeasuredFps(f);
        }
      }
      if (!v.paused) h = v.requestVideoFrameCallback ? v.requestVideoFrameCallback(tick) : requestAnimationFrame(() => tick());
    };
    const onPlay = () => { setPlaying(true); h = v.requestVideoFrameCallback ? v.requestVideoFrameCallback(tick) : requestAnimationFrame(() => tick()); };
    const onPause = () => { setPlaying(false); setFrame(Math.min(total - 1, Math.floor(v.currentTime * fpsRef.current + 1e-3))); };
    v.addEventListener('play', onPlay); v.addEventListener('pause', onPause);
    return () => { v.removeEventListener('play', onPlay); v.removeEventListener('pause', onPause); if (h && v.cancelVideoFrameCallback) try { v.cancelVideoFrameCallback(h); } catch {} };
  }, [video, cur, total, vinfo, measuredFps]);

  const calibrate = v => {
    offRef.current = 0;
    if (!v || !v.requestVideoFrameCallback) return;
    v.requestVideoFrameCallback((_, md) => { if (md && Math.abs(md.mediaTime) < 0.5 && v.currentTime < 0.5 / fpsRef.current) offRef.current = md.mediaTime; });
    try { v.currentTime = 0; } catch {}
  };

  const frameRef = useRef(0); useEffect(() => { frameRef.current = frame; }, [frame]);
  const targetRef = useRef(null);
  const seekFrame = f => new Promise(resolve => {
    const v = vidRef.current; if (!v || !Number.isFinite(v.duration) || !(fps > 0)) return resolve();
    const t = Math.max(0, Math.min(total - 1, Math.round(+f || 0)));
    targetRef.current = t;
    v.pause();

    let shown = null, seeked = false, ended = false, timer = 0, h = 0;
    const finish = () => {
      if (ended) return; ended = true; clearTimeout(timer);
      if (targetRef.current === t) { targetRef.current = null; setFrame(shown ?? t); }
      else if (h && v.cancelVideoFrameCallback) try { v.cancelVideoFrameCallback(h); } catch {}
      resolve();
    };
    const watch = () => { h = v.requestVideoFrameCallback((_, md) => {
      shown = frameOf(md.mediaTime);
      if (ended) { if (targetRef.current == null && frameRef.current === t && shown !== t) setFrame(shown); return; }
      if (seeked) finish(); else watch();
    }); };
    if (v.requestVideoFrameCallback) watch();
    const done = () => { v.removeEventListener('seeked', done); seeked = true; if (!v.requestVideoFrameCallback || shown === t) finish(); else timer = setTimeout(finish, 250); };
    v.addEventListener('seeked', done);
    v.currentTime = Math.min((t + 0.5) / fps, Math.max(0, v.duration - 0.001));
  });
  const step = n => seekFrame((targetRef.current ?? frameRef.current) + n);

  const holdRef = useRef(null);
  const stopHold = () => { const h = holdRef.current; if (h) { clearTimeout(h.t); clearInterval(h.i); holdRef.current = null; } };
  useEffect(() => stopHold, []);
  const hold = n => ({
    onPointerDown: e => { if (e.button !== 0) return; e.preventDefault(); stopHold(); step(n); const h = { t: 0, i: 0 }; h.t = setTimeout(() => { h.i = setInterval(() => step(n), 70); }, 380); holdRef.current = h; },
    onPointerUp: stopHold, onPointerLeave: stopHold, onPointerCancel: stopHold,
    onClick: e => { if (e.detail === 0) step(n); },
  });

  const jumpTo = s => {
    const t = String(s || '').trim(); if (!t) return;
    if (t.includes(':')) {
      const parts = t.split(':').map(x => +x || 0); while (parts.length < 4) parts.unshift(0);
      const [hh, mm, ss, ff] = parts.slice(-4); const base = Math.round(fps) || 25;
      seekFrame(((hh * 60 + mm) * 60 + ss) * base + ff);
    } else seekFrame(+t);
  };
  const togglePlay = () => { const v = vidRef.current; if (!v) return; v.paused ? v.play() : v.pause(); };

  const toNative = (e) => {
    const r = stageRef.current.getBoundingClientRect(); const v = viewRef.current;
    return { x: (e.clientX - r.left - v.x) / v.k, y: (e.clientY - r.top - v.y) / v.k };
  };
  const onWheel = e => {
    e.preventDefault();
    const r = stageRef.current.getBoundingClientRect();
    const cx = e.clientX - r.left, cy = e.clientY - r.top; const v = viewRef.current;
    const k = Math.min(16, Math.max(0.05, v.k * Math.exp(-e.deltaY * 0.0015)));
    setView({ k, x: cx - (cx - v.x) * (k / v.k), y: cy - (cy - v.y) * (k / v.k) });
  };
  useEffect(() => { const el = stageRef.current; el.addEventListener('wheel', onWheel, { passive: false }); return () => el.removeEventListener('wheel', onWheel); }, []);
  const spaceDown = useRef(false);
  const onDown = e => {
    if (e.button === 1 || tool === 'hand' || spaceDown.current || showing) {
      const sx = e.clientX, sy = e.clientY, v0 = viewRef.current;
      const mv = ev => setView({ ...v0, x: v0.x + ev.clientX - sx, y: v0.y + ev.clientY - sy });
      const up = () => { window.removeEventListener('pointermove', mv); window.removeEventListener('pointerup', up); };
      window.addEventListener('pointermove', mv); window.addEventListener('pointerup', up);
      return;
    }
    if (e.button !== 0 || !nat) return;
    if (video && vidRef.current && !vidRef.current.paused) vidRef.current.pause();
    const a = toNative(e);
    const look = { 颜色: color, 粗细: lw };
    const finish = (mv, up) => { window.removeEventListener('pointermove', mv); window.removeEventListener('pointerup', up); setDraft(null); };
    if (tool === 'pen') {
      const pts = [[a.x, a.y]]; const minD = 1.5 / viewRef.current.k;
      const mv = ev => {
        const b = toNative(ev); const l = pts[pts.length - 1];
        if (Math.hypot(b.x - l[0], b.y - l[1]) >= minD) { pts.push([b.x, b.y]); setDraft({ 类型: '画笔', 点: pts, n: pts.length, ...look }); }
      };
      const up = () => {
        finish(mv, up);
        const xs = pts.map(q => q[0]), ys = pts.map(q => q[1]);
        if (Math.max(...xs) - Math.min(...xs) + Math.max(...ys) - Math.min(...ys) < 4) return;
        const 点 = simplify(pts, Math.max(0.5, lw * 0.12)).map(q => [Math.round(q[0] * 10) / 10, Math.round(q[1] * 10) / 10]);
        setShapes(x => [...x, { 类型: '画笔', 点, ...look }]);
      };
      window.addEventListener('pointermove', mv); window.addEventListener('pointerup', up);
      return;
    }

    const mk = (b, sq) => {
      if (tool === 'arrow') return { 类型: '箭头', x1: a.x, y1: a.y, x2: b.x, y2: b.y, ...look };
      let dx = b.x - a.x, dy = b.y - a.y;
      if (sq) { const d = Math.max(Math.abs(dx), Math.abs(dy)); dx = Math.sign(dx || 1) * d; dy = Math.sign(dy || 1) * d; }
      return { 类型: tool === 'ellipse' ? '圈' : '框', x: Math.min(a.x, a.x + dx), y: Math.min(a.y, a.y + dy), w: Math.abs(dx), h: Math.abs(dy), ...look };
    };
    const mv = ev => setDraft(mk(toNative(ev), ev.shiftKey));
    const up = ev => {
      finish(mv, up);
      const s = mk(toNative(ev), ev.shiftKey);
      const big = s.类型 === '箭头' ? Math.hypot(s.x2 - s.x1, s.y2 - s.y1) > 6 : s.w > 3 && s.h > 3;
      if (big) setShapes(x => [...x, s]);
    };
    window.addEventListener('pointermove', mv); window.addEventListener('pointerup', up);
  };
  const onMove = e => { if (!nat) return; const p = toNative(e); setHover(p.x >= 0 && p.y >= 0 && p.x <= nat.w && p.y <= nat.h ? p : null); };

  useEffect(() => {
    const h = e => {
      if (e.target.closest && e.target.closest('textarea, input, select')) { if (e.key === 'Escape') e.target.blur(); return; }
      if (e.key === 'Escape') { if (draft) setDraft(null); else if (showing) setShowing(null); else onClose(); }
      else if (e.key === ' ') { e.preventDefault(); if (video) togglePlay(); else spaceDown.current = true; }
      else if ((e.key === 'ArrowRight' || e.key === '.') && video) { e.preventDefault(); step(e.shiftKey ? 10 : 1); }
      else if ((e.key === 'ArrowLeft' || e.key === ',') && video) { e.preventDefault(); step(e.shiftKey ? -10 : -1); }
      else if (e.key === 'Home' && video) { e.preventDefault(); seekFrame(0); }
      else if (e.key === 'End' && video) { e.preventDefault(); seekFrame(total - 1); }
      else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); setShapes(x => x.slice(0, -1)); }
      else if (e.ctrlKey || e.metaKey || e.altKey) return;
      else if ('hv'.includes(e.key.toLowerCase())) setTool('hand');
      else if ('rm'.includes(e.key.toLowerCase())) setTool('rect');
      else if ('oe'.includes(e.key.toLowerCase())) setTool('ellipse');
      else if (e.key.toLowerCase() === 'a') setTool('arrow');
      else if ('pb'.includes(e.key.toLowerCase())) setTool('pen');
      else if (e.key === '[') setLwi(lwi - 1);
      else if (e.key === ']') setLwi(lwi + 1);
      else if (e.key === 'f') fit();
      else if (e.key === '1') actual();
    };
    const up = e => { if (e.key === ' ') spaceDown.current = false; };
    window.addEventListener('keydown', h); window.addEventListener('keyup', up);
    return () => { window.removeEventListener('keydown', h); window.removeEventListener('keyup', up); };
  });

  const save = async (andCopy) => {
    if (!nat) return;
    if (!shapes.length && !text.trim()) { say('先画个标记，或写一句话', 'err'); return; }
    setBusy(true);
    try {
      const v = vidRef.current;
      if (video && v && !v.paused) v.pause();
      const el = video ? v : stageRef.current.querySelector('img.vmedia');
      const label = `${card.id} ${card.fields.标题 || ''}${video ? ` · 第 ${frame} 帧 ${timecode(frame, fps)} @${fps}fps` : ''} · ${nat.w}×${nat.h}`;
      const dataUrl = compose(el, nat, shapes, label, text.trim());
      const meta = { 媒体: cur, 帧: video ? frame : '', 时间码: video ? timecode(frame, fps) : '', fps: video ? fps : '', 尺寸: [nat.w, nat.h], 图形: shapes, 文字: text.trim() };
      const a = await rpc('annotate', { root: data.root, id: card.id, dataUrl, meta, makeReq });
      setShapes([]); setText('');
      await loadItems();
      if (andCopy) await copyImage(a);
      say(`已存为批注 ${a.id}${a.需求 ? `，并建成需求 ${a.需求}` : ''}${andCopy ? '；截图已复制' : ''}`);
      onChanged && onChanged();
    } catch (e) { say(e.message, 'err'); } finally { setBusy(false); }
  };
  const copyImage = async a => {
    try {
      const img = await loadImg(fileUrl(data.root, a.图));
      const cv = document.createElement('canvas'); cv.width = img.naturalWidth; cv.height = img.naturalHeight;
      cv.getContext('2d').drawImage(img, 0, 0);
      const blob = await new Promise(r => cv.toBlob(r, 'image/png'));
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      say(`批注 ${a.id} 的截图已复制，可以直接粘进对话`);
    } catch (e) { say(`复制图片没成功（${e.message}），可以用「复制文字」，里面有截图路径`, 'err'); }
  };
  const copyWords = async a => { await copyText(a.说明); say(`批注 ${a.id} 的文字已复制（含帧号、坐标、截图路径）`); };
  const del = async a => {
    if (confirmDel !== a.id) { setConfirmDel(a.id); setTimeout(() => setConfirmDel(c => (c === a.id ? null : c)), 3000); return; }
    try { const r = await rpc('unannotate', { root: data.root, id: card.id, aid: a.id }); setConfirmDel(null); if (showing && showing.id === a.id) setShowing(null); await loadItems(); say(`已删除批注 ${a.id}${r.作废需求 ? `，需求 ${r.作废需求} 已作废` : ''}`); onChanged && onChanged(); }
    catch (e) { say(e.message, 'err'); }
  };
  const showAnnotation = async a => {
    setShowing(a);
  };
  const backToFrame = async () => {
    const a = showing; setShowing(null);
    if (a && a.媒体 && a.媒体 !== cur) setCur(a.媒体);
    if (a && a.帧 !== '' && a.帧 != null) setTimeout(() => seekFrame(+a.帧), 400);
  };

  const cname = (COLORS.find(x => x[0] === color) || COLORS[0])[1];
  return (
    <div className="viewer" role="dialog" aria-label={`审阅 ${card.id}`}>
      <header className="vbar">
        <span className="id">{card.id}</span><span className="vtitle">{card.fields.标题}</span>
        {media.length > 1 && !showing && <select value={cur} onChange={e => setCur(e.target.value)} aria-label="选择文件">{media.map(m => <option key={m} value={m}>{m.split('/').pop()}</option>)}</select>}
        {showing && <span className="vshowing">正在看批注 {showing.id}<button className="mini" onClick={backToFrame}>回到画面</button></span>}
        <span className="vsp" />
        <span className="vzoom"><button onClick={() => fit()} title="适合窗口（F）"><Icon n="fit" size={14} /></button><button onClick={() => actual()} title="原始大小（1）">{Math.round(view.k * 100)}%</button></span>
        <button className="icon" onClick={onClose} aria-label="关闭（Esc）" title="关闭（Esc）"><Icon n="close" /></button>
      </header>
      {!showing && <div className="vtoolbar" role="toolbar" aria-label="标注工具">
        <span className="vtools">
          {TOOLS.map(([t, name, key]) => <button key={t} className={tool === t ? 'on' : ''} onClick={() => setTool(t)} title={`${name}（${key}）${t === 'rect' || t === 'ellipse' ? '，按住 Shift 画正的' : ''}`}><ToolIcon t={t} />{name}</button>)}
        </span>
        <span className="vtools vcolors" aria-label="颜色">
          {COLORS.map(([c, n]) => <button key={c} className={`sw${color === c ? ' on' : ''}`} style={{ '--c': c, '--h': haloOf(c) }} onClick={() => setColor(c)} title={n} aria-label={`颜色：${n}`} aria-pressed={color === c} />)}
        </span>
        <span className="vtools" aria-label="粗细">
          {WIDTHS.map(([n, m], i) => <button key={n} className={`lw${lwi === i ? ' on' : ''}`} onClick={() => setLwi(i)} title={`${n}（[ ] 切换）`}><i style={{ height: Math.round(2 + m * 2.2), background: color, outlineColor: haloOf(color) }} />{n}</button>)}
        </span>
        <span className="vtools">
          <button onClick={() => setShapes(x => x.slice(0, -1))} disabled={!shapes.length} title="撤销上一笔（Ctrl+Z）"><Icon n="undo" size={14} />撤销</button>
          <button onClick={() => setShapes([])} disabled={!shapes.length} title="清掉这次画的所有标记">清空</button>
        </span>
        <span className="vcur" aria-live="polite">{tool !== 'hand' && `${cname} · ${WIDTHS[lwi][0]}`}{shapes.length ? ` · 这次画了 ${shapes.length} 笔` : ''}</span>
      </div>}
      <div className="vbody">
        <div className={`vstage tool-${showing ? 'hand' : tool}`} ref={stageRef} onPointerDown={onDown} onPointerMove={onMove} onPointerLeave={() => setHover(null)}
          onDoubleClick={e => { if (tool !== 'hand' && !showing) return; const r = stageRef.current.getBoundingClientRect(); Math.abs(view.k - 1) < 0.01 ? fit() : actual(e.clientX - r.left, e.clientY - r.top); }}>
          <div className={`vcontent${view.k >= 2 ? ' pixel' : ''}`} style={{ width: nat ? nat.w : 'auto', height: nat ? nat.h : 'auto', transform: `translate(${view.x}px, ${view.y}px) scale(${view.k})`, visibility: nat ? 'visible' : 'hidden' }}>
            {video
              ? <video key={src} ref={vidRef} className="vmedia" src={src} muted={muted} playsInline preload="auto" onLoadedMetadata={e => { setDur(e.target.duration || 0); onLoaded(e.target.videoWidth, e.target.videoHeight); calibrate(e.target); }} />
              : <img key={src} className="vmedia" src={src} alt="" draggable={false} onLoad={e => onLoaded(e.target.naturalWidth, e.target.naturalHeight)} />}
            {nat && !showing && <svg className="vshapes" viewBox={`0 0 ${nat.w} ${nat.h}`} width={nat.w} height={nat.h}>
              {[...shapes, ...(draft ? [draft] : [])].map((s, i) => <Shape key={i} s={s} />)}
            </svg>}
          </div>
          {!nat && <div className="vloading">正在读取…（视频格式浏览器不支持时会一直停在这里）</div>}
        </div>
        <aside className="vside">
          {!showing && <div className="vnote">
            <div className="fh">这一处要改什么</div>
            <textarea rows={4} value={text} onChange={e => setText(e.target.value)} placeholder="比如：这里的边缘光太硬，柔一点；箭头指的是字的入场" />
            <label className="tog"><input type="checkbox" checked={makeReq} onChange={e => setMakeReq(e.target.checked)} />同时建成需求（agent 会按需求去改）</label>
            <div className="vbtns">
              <button className="primary" disabled={busy || data.sample} onClick={() => save(false)}>保存批注</button>
              <button className="chip" disabled={busy || data.sample} onClick={() => save(true)}><Icon n="copy" size={13} />保存并复制截图</button>
            </div>
            {data.sample && <p className="fnote">示例项目只能看，不能批注。</p>}
            <p className="fnote">标记按原始像素记下坐标{video ? '，连同帧号和时间码' : ''}；写的话印在截图下方加出来的一条里，不压画面。截图存在 _hub\批注\。</p>
          </div>}
          <div className="fh">批注（{items.length}）</div>
          <div className="alist">
            {items.length === 0 && <div className="mempty">还没有批注</div>}
            {[...items].reverse().map(a => (
              <div key={a.id} className={`aitem${showing && showing.id === a.id ? ' on' : ''}`}>
                <button className="athumb" onClick={() => showAnnotation(a)} title="查看"><img src={fileUrl(data.root, a.图)} alt="" loading="lazy" /></button>
                <div className="ainfo">
                  <div className="row"><span className="id">{a.id}</span>{a.帧 !== '' && a.帧 != null && <span className="tc">第 {a.帧} 帧 · {a.时间码}</span>}{a.需求 && <span className="req">{a.需求}</span>}</div>
                  <div className="atext">{a.文字 || '（没写文字）'}</div>
                  <div className="aacts">
                    <button className="mini ghost" onClick={() => copyImage(a)}>复制截图</button>
                    <button className="mini ghost" onClick={() => copyWords(a)}>复制文字</button>
                    {!data.sample && <button className={`mini ghost${confirmDel === a.id ? ' danger-on' : ''}`} onClick={() => del(a)}>{confirmDel === a.id ? '再点一次删除' : '删除'}</button>}
                  </div>
                </div>
              </div>
            ))}
          </div>
        </aside>
      </div>
      <footer className="vfoot">
        {video ? <>
          <span className="vstep" role="group" aria-label="逐帧">
            <button className="icon" onClick={() => seekFrame(0)} title="第一帧（Home）" aria-label="第一帧"><EdgeIcon dir={-1} /></button>
            <button className="icon" {...hold(-10)} title="往回 10 帧（Shift+←，按住连续退）">−10</button>
            <button className="icon fstep" {...hold(-1)} title="上一帧（← 或 ,；按住连续退）"><StepIcon dir={-1} />上一帧</button>
            <button className="icon play" onClick={togglePlay} title="播放/暂停（空格）" aria-label={playing ? '暂停' : '播放'}>{playing ? <PauseIcon /> : <PlayIcon />}</button>
            <button className="icon fstep" {...hold(1)} title="下一帧（→ 或 .；按住连续进）">下一帧<StepIcon dir={1} /></button>
            <button className="icon" {...hold(10)} title="往前 10 帧（Shift+→，按住连续进）">+10</button>
            <button className="icon" onClick={() => seekFrame(total - 1)} title="最后一帧（End）" aria-label="最后一帧"><EdgeIcon dir={1} /></button>
          </span>
          <input className="scrub" type="range" min={0} max={total - 1} step={1} value={Math.min(frame, total - 1)} onChange={e => seekFrame(+e.target.value)} aria-label="时间轴" />
          <span className="tcbox"><b>{timecode(frame, fps)}</b>
            <span>第 <input className="fnum" value={fEdit ?? String(frame)} inputMode="numeric" aria-label="跳到第几帧（也可以输时间码）" title="输帧号（或时间码 00:00:04:12）回车跳过去"
              onMouseDown={e => { if (document.activeElement !== e.currentTarget) { e.preventDefault(); e.currentTarget.focus(); } }}
              onFocus={e => { setFEdit(String(frame)); e.currentTarget.select(); }}
              onChange={e => setFEdit(e.target.value.replace(/[^\d:]/g, ''))}
              onKeyDown={e => { if (e.key === 'Enter') { jumpTo(fEdit); e.currentTarget.blur(); } else if (e.key === 'Escape') { setFEdit(null); e.currentTarget.blur(); } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') { e.preventDefault(); const n = (+fEdit || 0) + (e.key === 'ArrowUp' ? 1 : -1); setFEdit(String(Math.max(0, Math.min(total - 1, n)))); seekFrame(n); } }}
              onBlur={() => setFEdit(null)} /> / {total - 1} 帧</span></span>
          <select className={manualFps && vinfo && manualFps !== vinfo.fps ? 'fpswarn' : ''} value={fps} onChange={e => pickFps(+e.target.value)}
            title={vinfo ? `从视频文件里读到：${vinfo.fps} fps，共 ${vinfo.frames} 帧${vinfo.可变帧率 ? '。这是可变帧率的视频，逐帧可能不准' : ''}${manualFps && manualFps !== vinfo.fps ? `。你现在手选了 ${manualFps}，和视频不一致，帧号会对不上` : ''}` : `视频文件里读不到帧率（不是 MP4 / MOV），现在用的是${fpsFrom}的 ${fps} fps；播放一下会自动测出来，不对就在这里选`} aria-label="帧率">
            {[...new Set([fps, ...(vinfo ? [vinfo.fps] : []), ...FPS_LIST])].sort((a, b) => a - b).map(f => <option key={f} value={f}>{f} fps{f === fps && fpsFrom !== '手选' ? `（${fpsFrom}）` : vinfo && f === vinfo.fps ? '（视频）' : ''}</option>)}
          </select>
          <button className="icon" onClick={() => { setMuted(m => !m); if (vidRef.current) vidRef.current.muted = !muted; }} title={muted ? '打开声音' : '静音'}>{muted ? '静音' : '有声'}</button>
        </> : <span className="tcbox"><span>{showing ? `批注截图 ${showing.id}` : '图片'}</span></span>}
        <span className="vsp" />
        <span className="coord">{nat ? `${nat.w}×${nat.h}` : ''}{hover ? `　鼠标 x ${Math.round(hover.x)}，y ${Math.round(hover.y)}` : ''}</span>
      </footer>
    </div>
  );
}

export function shapeGeom(s, k = 1) {
  const w = (+s.粗细 || 4) * k; const P = v => Math.round(v * k * 10) / 10;
  if (s.类型 === '框') return { w, d: `M${P(s.x)} ${P(s.y)}H${P(s.x + s.w)}V${P(s.y + s.h)}H${P(s.x)}Z` };
  if (s.类型 === '圈') {
    const rx = P(s.w / 2), ry = P(s.h / 2), cx = P(s.x + s.w / 2), cy = P(s.y + s.h / 2);
    return { w, d: `M${cx - rx} ${cy}A${rx} ${ry} 0 1 0 ${cx + rx} ${cy}A${rx} ${ry} 0 1 0 ${cx - rx} ${cy}Z` };
  }
  if (s.类型 === '画笔') return { w, d: (s.点 || []).map((q, i) => `${i ? 'L' : 'M'}${P(q[0])} ${P(q[1])}`).join('') || 'M0 0' };
  if (s.类型 === '箭头') {
    const x1 = P(s.x1), y1 = P(s.y1), x2 = P(s.x2), y2 = P(s.y2); const a = Math.atan2(y2 - y1, x2 - x1);
    const L = Math.min(Math.max(w * 4.5, 14 * k), Math.hypot(x2 - x1, y2 - y1) * 0.6);
    return { w, d: `M${x1} ${y1}L${x2 - Math.cos(a) * L * 0.6} ${y2 - Math.sin(a) * L * 0.6}`, head: [[x2, y2], [x2 - L * Math.cos(a - 0.45), y2 - L * Math.sin(a - 0.45)], [x2 - L * Math.cos(a + 0.45), y2 - L * Math.sin(a + 0.45)]] };
  }
  return { w, d: 'M0 0' };
}
const haloW = w => w + Math.max(2, w * 0.6);

function Shape({ s }) {
  const o = shapeGeom(s); const c = s.颜色 || COLORS[0][0]; const h = haloOf(c); const pts = o.head && o.head.map(q => q.join(',')).join(' ');
  return (
    <g fill="none" strokeLinecap="round" strokeLinejoin="round">
      <path d={o.d} stroke={h} strokeWidth={haloW(o.w)} />
      {pts && <polygon points={pts} fill={h} stroke={h} strokeWidth={haloW(o.w) - o.w} />}
      <path d={o.d} stroke={c} strokeWidth={o.w} />
      {pts && <polygon points={pts} fill={c} />}
    </g>
  );
}

function drawShapes(g, shapes, k) {
  g.lineCap = 'round'; g.lineJoin = 'round';
  for (const s of shapes) {
    const o = shapeGeom(s, k); const c = s.颜色 || COLORS[0][0]; const h = haloOf(c); const hw = haloW(o.w);
    const path = new Path2D(o.d);
    const head = () => { const p = new Path2D(); o.head.forEach((q, i) => (i ? p.lineTo(q[0], q[1]) : p.moveTo(q[0], q[1]))); p.closePath(); return p; };
    g.strokeStyle = h; g.lineWidth = hw; g.stroke(path);
    if (o.head) { const p = head(); g.fillStyle = h; g.fill(p); g.lineWidth = hw - o.w; g.stroke(p); }
    g.strokeStyle = c; g.lineWidth = o.w; g.stroke(path);
    if (o.head) { g.fillStyle = c; g.fill(head()); }
  }
}

const FONT = '"Microsoft YaHei UI","Microsoft YaHei","Noto Sans CJK SC",sans-serif';
function compose(el, nat, shapes, label, note) {
  const k = Math.min(1, 2560 / nat.w);
  const cw = Math.round(nat.w * k), ch = Math.round(nat.h * k);
  const fs = Math.max(18, Math.min(40, Math.round(cw / 64))); const lh = Math.round(fs * 1.5); const pad = Math.round(fs * 0.8);
  const cv = document.createElement('canvas'); let g = cv.getContext('2d');
  g.font = `600 ${fs}px ${FONT}`; const head = wrapLines(g, label, cw - pad * 2);
  g.font = `400 ${fs}px ${FONT}`; let body = note ? wrapLines(g, note, cw - pad * 2) : [];
  if (body.length > 16) body = [...body.slice(0, 15), '……（全文见批注记录）'];
  const ph = pad * 2 + lh * (head.length + body.length) + (body.length ? Math.round(fs * 0.4) : 0);
  cv.width = cw; cv.height = ch + ph; g = cv.getContext('2d');
  g.drawImage(el, 0, 0, cw, ch);
  drawShapes(g, shapes, k);
  g.fillStyle = '#101010'; g.fillRect(0, ch, cw, ph);
  g.fillStyle = '#FFD400'; g.fillRect(0, ch, cw, Math.max(2, Math.round(fs / 8)));
  g.textBaseline = 'top'; let y = ch + pad;
  g.font = `600 ${fs}px ${FONT}`; g.fillStyle = '#FFD400'; for (const l of head) { g.fillText(l, pad, y + (lh - fs) / 2); y += lh; }
  if (body.length) y += Math.round(fs * 0.4);
  g.font = `400 ${fs}px ${FONT}`; g.fillStyle = '#FFFFFF'; for (const l of body) { g.fillText(l, pad, y + (lh - fs) / 2); y += lh; }
  return cv.toDataURL('image/jpeg', 0.9);
}
function wrapLines(g, t, maxW) {
  const out = [];
  for (const para of String(t).split(/\r?\n/)) {
    let cur = '';
    for (const ch of para) { if (cur && g.measureText(cur + ch).width > maxW) { out.push(cur); cur = ch.trim() ? ch : ''; } else cur += ch; }
    out.push(cur);
  }
  while (out.length > 1 && !out[out.length - 1]) out.pop();
  return out;
}

function simplify(pts, eps) {
  if (pts.length < 3) return pts;
  const keep = new Uint8Array(pts.length); keep[0] = keep[pts.length - 1] = 1;
  const st = [[0, pts.length - 1]];
  while (st.length) {
    const [a, b] = st.pop(); const [ax, ay] = pts[a], [bx, by] = pts[b]; const dx = bx - ax, dy = by - ay; const L = Math.hypot(dx, dy);
    let md = 0, mi = -1;
    for (let i = a + 1; i < b; i++) { const [x, y] = pts[i]; const d = L < 1e-6 ? Math.hypot(x - ax, y - ay) : Math.abs(dy * x - dx * y + bx * ay - by * ax) / L; if (d > md) { md = d; mi = i; } }
    if (md > eps) { keep[mi] = 1; st.push([a, mi], [mi, b]); }
  }
  return pts.filter((_, i) => keep[i]);
}
function loadImg(src) { return new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error('读不了截图')); i.src = src; }); }

const S = { width: 15, height: 15, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true };
function HandIcon() { return <svg {...S}><path d="M5.5 8V3.8a1 1 0 0 1 2 0V7m0-3.7V2.8a1 1 0 0 1 2 0V7m0-3.2a1 1 0 0 1 2 0V8m0-2.2a1 1 0 0 1 2 0v3.4c0 2.9-2 4.8-4.6 4.8-1.9 0-3-.9-4-2.4L2.7 9.3a1 1 0 0 1 1.6-1.2l1.2 1.4" /></svg>; }
function ToolIcon({ t }) {
  if (t === 'hand') return <HandIcon />;
  if (t === 'rect') return <svg {...S}><rect x="2.5" y="3.5" width="11" height="9" rx=".5" /></svg>;
  if (t === 'ellipse') return <svg {...S}><ellipse cx="8" cy="8" rx="5.8" ry="4.6" /></svg>;
  if (t === 'arrow') return <svg {...S}><path d="M3 13 13 3M7 3h6v6" /></svg>;
  return <svg {...S}><path d="M2.5 12.5c1.6-3.4 3.2-.2 4.6-2.6 1.3-2.2 2.4-6.1 4.4-6.8 1.4-.5 2.4.5 2 1.8" /></svg>;
}
function PlayIcon() { return <svg {...S} fill="currentColor" stroke="none"><path d="M4.5 2.8v10.4L13 8Z" /></svg>; }
function PauseIcon() { return <svg {...S} fill="currentColor" stroke="none"><rect x="4" y="3" width="3" height="10" /><rect x="9" y="3" width="3" height="10" /></svg>; }
function EdgeIcon({ dir }) { return <svg {...S} style={{ transform: dir < 0 ? 'scaleX(-1)' : undefined }}><path d="M3 3.5v9L9 8Z" fill="currentColor" stroke="none" /><path d="M11 3.5v9M13.5 3.5v9" /></svg>; }
function StepIcon({ dir }) { return <svg {...S} style={{ transform: dir < 0 ? 'scaleX(-1)' : undefined }}><path d="M4 3.5v9L10 8Z" fill="currentColor" stroke="none" /><path d="M12 3.5v9" /></svg>; }
