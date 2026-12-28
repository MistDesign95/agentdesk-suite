import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { rpc, store } from './api.js';
import { Icon } from './glyphs.jsx';
import { buildLiveGraph, layoutLiveGraph, liveRole } from '../lib/live-graph.mjs';

import { liveIdentity } from '../lib/live-identity.mjs';

const enc = encodeURIComponent;
const imgUrl = (root, sid, e) => `/live/img?root=${enc(root)}&sid=${enc(sid)}&n=${e.n}&v=${e.有快照 ? 's' : 'o'}`;
const hms = t => new Date(t).toTimeString().slice(0, 8);
const hm = t => new Date(t).toTimeString().slice(0, 5);
const ago = (t, n) => { const s = Math.max(0, Math.round((n - t) / 1000)); return s < 60 ? `${s} 秒前` : s < 3600 ? `${Math.round(s / 60)} 分钟前` : `${(s / 3600).toFixed(1)} 小时前`; };
const tok = n => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}K` : String(n || 0));
const base = p => String(p || '').split(/[\\/]/).pop();
const roleOf = liveRole;
const KIND_TIP = { 命令: '跑的命令', 读: '读的文件、网页、搜的东西', 改: '改的文件', 调用: '调的接口或派的子会话' };
const taskLabel = c => (c.关联任务 || []).map(t => `${t.类型} ${t.关联}`).join(' / ') || c.工作包 || (roleOf(c) === '中台' ? '项目调度' : c.子 ? '子任务' : '待关联');

function Member({ c, selected, onSelect, now, compact = false }) {
  return <button type="button" className={`team-member role-${roleOf(c)}${selected ? ' selected' : ''}${compact ? ' compact' : ''}`} onClick={() => onSelect(c.id)} aria-expanded={selected} aria-label={`${liveIdentity(c)}，${c.agent} ${c.短号}，${taskLabel(c)}，${selected ? '收起' : '展开'}聊天`}>
    <span className="tm-top"><span className={`lrole r-${roleOf(c)}`}>{roleOf(c)}</span><strong title={`${liveIdentity(c)}（${c.身份来源 || (c.任务名 ? '会话任务名' : '尚无具体身份记录')}）${c.任务名 ? ` · ${c.任务名}` : ''}`}>{liveIdentity(c)}</strong></span>
    <span className="tm-task" title={`${taskLabel(c)} · ${c.agent} · ${c.短号}`}>{taskLabel(c)}<small>{c.agent} · {c.短号}</small></span>
    <span className="tm-foot"><span className={`team-status s-${c.状态}`}><i />{c.状态}</span><span>{ago(c.最后, now)}</span><Icon n={selected ? 'chev' : 'chevr'} size={12} /></span>
  </button>;
}

export function LiveView({ data, byId = {}, onFocus }) {
  const root = data.root;
  const [v, setV] = useState(null), [err, setErr] = useState(''), [sel, setSel] = useState(null);
  const [mode, setMode] = useState(() => store.get('hub.live.mode', '树状图') === '工作流图' ? '工作流图' : '树状图');
  const [folded, setFolded] = useState(new Set()), [scale, setScale] = useState(1);
  const alive = useRef(false), loading = useRef(false), viewport = useRef(null), lastButton = useRef(null);
  const load = useCallback(async () => { if (loading.current) return; loading.current = true; try { const r = await rpc('live', { root }); if (alive.current) { setV(r); setErr(''); } } catch (e) { if (alive.current) setErr(e.message); } finally { loading.current = false; } }, [root]);
  useEffect(() => { alive.current = true; setV(null); setSel(null); setFolded(new Set()); load(); const t = setInterval(() => { if (!document.hidden) load(); }, 4000); return () => { alive.current = false; clearInterval(t); }; }, [load]);
  const ss = v?.会话 || [], done = v?.已完成 || [];
  const all = [...ss, ...done], cur = all.find(c => c.id === sel);
  useEffect(() => { if (v && sel && !cur) setSel(null); }, [v, sel, cur]);
  const graph = useMemo(() => buildLiveGraph(ss, byId, data.project?.fields.名称 || '当前项目'), [ss, byId, data.project?.fields.名称]);
  const layout = useMemo(() => layoutLiveGraph(graph, folded), [graph, folded]);
  const fit = useCallback(() => { const b = viewport.current; if (b) setScale(Math.max(.45, Math.min(1, (b.clientWidth - 24) / layout.width))); }, [layout.width, layout.height]);
  useLayoutEffect(() => { if (mode === '工作流图') fit(); }, [mode, layout.width, layout.height, fit]);
  const toggle = id => setFolded(old => { const n = new Set(old); n.has(id) ? n.delete(id) : n.add(id); return n; });
  const select = id => { lastButton.current = document.activeElement; setSel(old => old === id ? null : id); };
  const close = () => { setSel(null); lastButton.current?.focus(); };
  const member = c => <Member c={c} selected={sel === c.id} onSelect={select} now={v.时间} />;
  const group = n => <div className={`team-group kind-${n.kind}`}><Icon n={n.kind === 'project' ? 'folder' : 'canvas'} size={15} /><strong>{n.label}</strong>{n.card && <button className="icon" onClick={() => onFocus?.(n.card)} title={`打开 ${n.card}`} aria-label={`打开 ${n.card}`}><Icon n="open" size={12} /></button>}</div>;
  const branch = id => { const n = graph.map.get(id); if (!n) return null; const hidden = folded.has(id); return <li key={id}>
    <div className="team-tree-row">{n.children.length > 0 ? <button className="team-fold icon" onClick={() => toggle(id)} aria-expanded={!hidden} aria-label={`${hidden ? '展开' : '收起'}${n.label}的分支`}><Icon n={hidden ? 'chevr' : 'chev'} size={13} /></button> : <span className="team-fold-space" />}{n.c ? member(n.c) : group(n)}{hidden && <span className="team-fold-count">{n.children.length} 个分支</span>}</div>
    {!hidden && n.children.length > 0 && <ul>{n.children.map(branch)}</ul>}
  </li>; };
  if (!v) return <div className="team-live"><p className="lnote">{err || '正在读取团队状态…'}</p></div>;
  return <div className={`team-live${cur ? ' chat-open' : ''}`} onKeyDown={e => { if (e.key === 'Escape' && cur && !e.target.closest('.lbig')) { e.stopPropagation(); close(); } }}>
    <section className="team-overview" aria-label="智能体团队">
      <header className="team-toolbar"><div><strong>智能体团队</strong><span className="team-count">{ss.filter(c => c.状态 === '在干活').length} 在运行{ss.some(c => c.状态 === '待中台接续') ? ` · ${ss.filter(c => c.状态 === '待中台接续').length} 待中台接续` : ''}</span></div>
        <div className="team-view-switch seg" role="tablist" aria-label="团队视图">{['树状图', '工作流图'].map(m => <button key={m} role="tab" aria-selected={mode === m} className={mode === m ? 'on' : ''} onClick={() => { setMode(m); store.set('hub.live.mode', m); }}>{m}</button>)}</div>
        {mode === '工作流图' && <div className="team-zoom"><button className="icon" aria-label="缩小团队图" onClick={() => setScale(s => Math.max(.45, s - .1))}>−</button><button className="mini ghost" onClick={fit} title="适应宽度，纵向可滚动">{Math.round(scale * 100)}%</button><button className="icon" aria-label="放大团队图" onClick={() => setScale(s => Math.min(1.5, s + .1))}>＋</button></div>}
      </header>
      {err && <div role="status" className="team-error">状态更新失败：{err}</div>}
      <div className="team-caption"><span>点击成员展开聊天，再次点击收起</span>{mode === '工作流图' && <span className="team-legend"><i />父子会话 <i className="dashed" />任务归属 <i className="dependency" />工作包依赖</span>}</div>
      <div className={`team-map mode-${mode}`} ref={viewport} aria-label={mode}>
        {!ss.length ? <div className="team-empty"><Icon n="bot" size={28} /><b>{done.length ? '一次性任务已交回' : '暂时没有进行中的会话'}</b><p>已完成的任务在下方保留，展开可查看关联和聊天。</p></div> : mode === '树状图' ? <ul className="team-tree">{branch('project')}</ul> : <div className="team-flow-size" style={{ width: layout.width * scale, height: layout.height * scale }}><div className="team-flow" style={{ width: layout.width, height: layout.height, transform: `scale(${scale})` }}>
          <svg className="team-edges" width={layout.width} height={layout.height} aria-hidden="true"><defs><marker id="team-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="5" markerHeight="5" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="currentColor" /></marker></defs>{layout.edges.map(e => { const a = layout.positions.get(e.from), b = layout.positions.get(e.to); const x = a.x + a.w, y = a.y + a.h / 2, ex = b.x, ey = b.y + b.h / 2; const mid = (x + ex) / 2; return <path key={`${e.kind}:${e.from}:${e.to}`} className={`edge-${e.kind}`} markerEnd={e.kind === 'group' ? undefined : 'url(#team-arrow)'} d={`M${x},${y} C${mid},${y} ${mid},${ey} ${ex},${ey}`} />; })}</svg>
          {[...layout.positions].map(([id, pos]) => { const n = graph.map.get(id); return <div key={id} className={`team-flow-node kind-${n.kind}`} style={{ left: pos.x, top: pos.y, width: pos.w, height: pos.h }}>{n.c ? member(n.c) : group(n)}{n.children.length > 0 && <button className="team-flow-fold" aria-expanded={!folded.has(id)} onClick={() => toggle(id)} aria-label={`${folded.has(id) ? '展开' : '收起'}${n.label}的分支`}>{folded.has(id) ? `＋${n.children.length}` : '−'}</button>}</div>; })}
        </div></div>}
      </div>
      <footer className="team-bottom">
        <details className="team-completed"><summary><span>已完成的一次性任务</span><b>{done.length}</b><small>已交回，不需逐个回复</small></summary><div className="team-completed-list">{done.length ? done.map(c => <div key={c.id} className="team-completed-row">{member(c)}<div className="team-task-result">{(c.关联任务 || []).map(t => <div key={`${t.类型}:${t.关联}`}><b>{t.工作包 ? `${t.工作包} · ` : ''}{t.类型} {t.关联}</b><span>{t.结论.join(' / ')}</span><small>{t.说明}</small></div>)}</div></div>) : <p className="lnote">有完成回执的一次性任务会出现在这里。</p>}</div></details>
        <details className="team-meta"><summary>来源与近期记录</summary><div className="team-meta-content"><div className="lsrc">{v.来源.map(s => <span key={s.agent} className={`lsrcx${s.有 && s.会读 ? ' ok' : ''}`} title={s.位置}>{s.agent}{!s.有 ? '：无本机记录' : !s.会读 ? '：暂时无法读取' : ''}</span>)}</div><p className="lnote">只读本机会话；需要你决定的事项由中台汇总到“等你处理”。图中分组表示任务归属，不代表派活指令。</p>{v.早些时候.length > 0 && <p className="lnote">早些时候：{v.早些时候.map(c => `${c.agent}·${c.短号}`).join('、')}</p>}{v.文件 && <div className="team-recent-files"><b>项目里最近改动的文件 · {v.文件.列表.length}</b>{v.文件.列表.map(f => <div key={f.rel} className="lfrow"><span className="lft">{hm(f.t)}</span><span className="lfn">{f.rel}</span></div>)}</div>}</div></details>
      </footer>
    </section>
    {cur && <aside className="team-chat" aria-label="会话详情"><div className="team-chat-title"><span>会话详情 · {liveIdentity(cur)}</span><button className="mini ghost" onClick={close} aria-label="收起聊天"><Icon n="close" size={13} />收起</button></div><Stream key={cur.id} root={root} c={cur} byId={byId} onFocus={onFocus} /></aside>}
  </div>;
}

function Stream({ root, c, byId, onFocus }) {
  const [ev, setEv] = useState([]); const [meta, setMeta] = useState(null); const [err, setErr] = useState('');
  const alive = useRef(false), loading = useRef(false), continuation = useRef(null);
  const last = useRef(0); const box = useRef(null); const follow = useRef(true); const waiting = useRef([]);
  const [fresh, setFresh] = useState(0); const [lb, setLb] = useState(-1); const [open, setOpen] = useState({});
  const load = useCallback(async () => {
    if (!alive.current || loading.current) return; loading.current = true;
    try {
      const r = await rpc('liveStream', { root, sid: c.id, after: last.current, also: waiting.current });
      if (!alive.current) return;
      setMeta(r); setErr('');
      if (r.更新 && r.更新.length) { const up = new Map(r.更新.map(x => [x.n, x])); setEv(old => old.map(x => up.get(x.n) || x)); }
      if (r.事件.length) {
        last.current = r.事件[r.事件.length - 1].n;
        setEv(old => [...old, ...r.事件].slice(-3000));
        if (!follow.current) setFresh(f => f + r.事件.length);
      }
      if (r.更多) continuation.current = setTimeout(load, 50);
    } catch (e) { if (alive.current) setErr(e.message); } finally { loading.current = false; }
  }, [root, c.id]);
  useEffect(() => { alive.current = true; load(); const a = setInterval(() => { if (!document.hidden) load(); }, 2000); return () => { alive.current = false; clearInterval(a); clearTimeout(continuation.current); }; }, [load]);
  useLayoutEffect(() => { const b = box.current; if (b && follow.current) b.scrollTop = b.scrollHeight; }, [ev]);
  const onScroll = () => { const b = box.current; if (!b) return; const near = b.scrollHeight - b.scrollTop - b.clientHeight < 80; follow.current = near; if (near) setFresh(0); };

  const stick = () => { const b = box.current; if (b && follow.current) b.scrollTop = b.scrollHeight; };
  const toBottom = () => { const b = box.current; if (b) b.scrollTop = b.scrollHeight; follow.current = true; setFresh(0); };
  const imgs = ev.filter(e => e.图 && !e.等图 && !(e.没了 && !e.有快照));
  waiting.current = ev.filter(e => e.等图).map(e => e.n);
  const role = roleOf(c);
  const rows = []; let prevT = 0;
  for (const e of ev) {
    if (prevT && e.t - prevT > 5 * 60e3) rows.push(<div key={`gap${e.n}`} className="cgap">{hm(e.t)} · 隔了 {Math.round((e.t - prevT) / 60e3)} 分钟</div>);
    prevT = e.t;
    const tt = <time>{hms(e.t)}</time>;
    if (e.类 === '你') rows.push(<div key={e.n} className={`cm you${e.谁 ? ' other' : ''}`}><div className="bub">{e.谁 && <small className="who">{e.谁}</small>}{e.全 || e.文}</div>{tt}</div>);
    else if (e.类 === '说') rows.push(<div key={e.n} className="cm ai"><div className="bub">{e.全 || e.文}</div>{tt}</div>);
    else if (e.类 === '想') rows.push(<div key={e.n} className={`cm think${e.全 ? ' more' : ''}`} onClick={() => e.全 && setOpen(o => ({ ...o, [e.n]: !o[e.n] }))}><span className="ck">想</span><span className="cx">{open[e.n] && e.全 ? e.全 : e.文}</span>{tt}</div>);
    else if (e.类 === '计划') rows.push(<div key={e.n} className="cm plan"><div className="ph"><span className="ck">计划</span>{e.文}{tt}</div>{e.计划 && <ol>{e.计划.map((x, i) => <li key={i} className={`p-${x.状态}`}>{x.步}</li>)}</ol>}</div>);
    else if (e.类 === '看图') {
      const k = imgs.indexOf(e);
      rows.push(<figure key={e.n} className="cm img">
        {e.等图 ? <div className="imgx" title={e.图}>在出图，写完了这里就显示</div> : e.没了 && !e.有快照 ? <div className="imgx" title={e.图}>图已经不在了（被删或者挪走了）</div> : <button type="button" onClick={() => setLb(k)} title="点开放大，← → 翻看这个会话的每一张，可以和上一张对比"><img src={imgUrl(root, c.id, e)} alt="" loading="lazy" onLoad={stick} /></button>}
        <figcaption><span className="ck">{e.how === '产出' ? '它存下的图' : e.how === '你发的' ? '你发的图' : '它看的图'}</span>{base(e.图)}{e.变过 && <b className="warn" title="看板读到这一步时，文件已经被后来的内容盖掉了">可能不是当时的样子</b>}{tt}</figcaption>
      </figure>);
    } else if (e.类 === '停') rows.push(<div key={e.n} className="cm stop"><span>{e.文}</span>{tt}</div>);
    else rows.push(<div key={e.n} className={`cm act a-${e.类}${e.坏 ? ' bad' : ''}${e.全 ? ' more' : ''}`} onClick={() => e.全 && setOpen(o => ({ ...o, [e.n]: !o[e.n] }))} title={KIND_TIP[e.类] || ''}><span className="ck">{e.类}{e.坏 ? '✗' : ''}</span><span className="cx">{open[e.n] && e.全 ? e.全 : e.文}</span>{tt}</div>);
  }
  const parts = Object.entries(c.用量.分 || {});
  return (
    <section className="lstream" aria-label={`${c.agent} ${c.短号} 的动态追踪`}>
      <header className="lsh">
        <span className={`lrole r-${role}`}>{role}</span>
        <b>{liveIdentity(c)}<em>·{c.agent} {c.短号}</em></b>
        <span className={`lst s-${(meta && meta.状态) || c.状态}`}>{(meta && meta.状态) || c.状态}</span>
        {c.工作包 && <button type="button" className="linkish" onClick={() => onFocus && onFocus(c.工作包)}>工作包 {c.工作包}{byId[c.工作包] ? ` ${byId[c.工作包].fields.标题 || ''}` : ''}</button>}
        <span className="ltag" title={c.任务名 || ''}>{c.身份来源 || (c.任务名 ? '按会话任务名显示' : '具体身份未记录')}</span>
        <span className="lmeta">{c.模型 || '模型不明'} · token 本项目 {tok(c.用量.本项目)}{parts.length ? `（${parts.map(([k, x]) => `${k} ${tok(x)}`).join('、')}）` : ''}</span>
      </header>
      <div className="lchat" ref={box} onScroll={onScroll}>
        {meta && meta.前面省略 > 0 && <div className="cgap">更早的 {meta.前面省略} 条没显示</div>}
        {!ev.length && <p className="lnote">{err || '还没有读到内容。'}</p>}
        {rows}
      </div>
      {fresh > 0 && <button type="button" className="lfresh" onClick={toBottom}>有 {fresh} 条新动静 ↓</button>}
      {lb >= 0 && imgs[lb] && <Compare root={root} sid={c.id} imgs={imgs} i={lb} onIndex={setLb} onClose={() => setLb(-1)} />}
    </section>
  );
}

function Compare({ root, sid, imgs, i, onIndex, onClose }) {
  const [mode, setMode] = useState('单张'); const [cut, setCut] = useState(50);
  const e = imgs[i]; const p = i > 0 ? imgs[i - 1] : null;
  useEffect(() => {
    const h = ev => { if (ev.key === 'Escape') onClose(); else if (ev.key === 'ArrowLeft' && i > 0) onIndex(i - 1); else if (ev.key === 'ArrowRight' && i < imgs.length - 1) onIndex(i + 1); };
    window.addEventListener('keydown', h); return () => window.removeEventListener('keydown', h);
  }, [i, imgs.length]);
  const cap = x => <span className="cc">{hms(x.t)} · {base(x.图)}{x.变过 ? ' · 可能不是当时的样子' : ''}</span>;
  const m = p ? mode : '单张';
  const drag = ev => { const r = ev.currentTarget.getBoundingClientRect(); setCut(Math.round(Math.max(0, Math.min(100, (ev.clientX - r.left) / r.width * 100)))); };
  return (
    <div className="lbig" role="dialog" aria-label="看图" onClick={onClose}>
      <div className="lbbar" onClick={ev => ev.stopPropagation()}>
        <button type="button" className="mini" disabled={i <= 0} onClick={() => onIndex(i - 1)}>‹ 上一张</button>
        <span>第 {i + 1} / {imgs.length} 张</span>
        <button type="button" className="mini" disabled={i >= imgs.length - 1} onClick={() => onIndex(i + 1)}>下一张 ›</button>
        <span className="seg">{['单张', '并排', '叠图'].map(k => <button key={k} type="button" className={m === k ? 'on' : ''} disabled={!p && k !== '单张'} onClick={() => setMode(k)} title={k === '单张' ? '只看这一张' : k === '并排' ? '和上一张左右并排' : '和上一张叠在一起，拖滑杆看差别'}>{k}</button>)}</span>
        {m === '叠图' && <input type="range" min="0" max="100" value={cut} onChange={ev => setCut(+ev.target.value)} aria-label="叠图分界" />}
        <button type="button" className="icon" onClick={onClose} aria-label="关闭"><Icon n="close" /></button>
      </div>
      <div className={`lbstage m-${m}`} onClick={ev => ev.stopPropagation()}>
        {m === '单张' && <figure><img src={imgUrl(root, sid, e)} alt="" />{cap(e)}</figure>}
        {m === '并排' && <><figure><img src={imgUrl(root, sid, p)} alt="" /><span className="cc">上一张 · {hms(p.t)} · {base(p.图)}</span></figure><figure><img src={imgUrl(root, sid, e)} alt="" /><span className="cc">这一张 · {hms(e.t)} · {base(e.图)}</span></figure></>}
        {m === '叠图' && <figure className="wipe"><div className="wbox" title="在图上按住左右拖，也能移动分界" onPointerDown={ev => { ev.currentTarget.setPointerCapture(ev.pointerId); drag(ev); }} onPointerMove={ev => ev.buttons && drag(ev)}><img src={imgUrl(root, sid, p)} alt="" draggable={false} /><img className="wtop" draggable={false} src={imgUrl(root, sid, e)} alt="" style={{ clipPath: `inset(0 0 0 ${cut}%)` }} /><i style={{ left: `${cut}%` }} /></div><span className="cc">左边：上一张 {hms(p.t)} · 右边：这一张 {hms(e.t)}</span></figure>}
      </div>
    </div>
  );
}
