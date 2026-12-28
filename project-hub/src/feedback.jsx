import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { rpc, copyText, fileUrl, store } from './api.js';
import { Icon } from './glyphs.jsx';
import { FB_CHANNELS, FB_REL, PRODUCTION_DONE } from '../lib/schema.mjs';

const NAME = '项目反馈待办';
const IMG = /\.(png|jpe?g|gif|webp|bmp)$/i;
const fmtSize = b => (b >= 1 << 30 ? `${(b / (1 << 30)).toFixed(1)} GB` : b >= 1 << 20 ? `${(b / (1 << 20)).toFixed(1)} MB` : b >= 1024 ? `${Math.round(b / 1024)} KB` : `${b} B`);
const mmdd = t => String(t || '').slice(5, 16);
const ST_CLASS = { 空: 'g', 待整理: 'a', 已整理: 'q', 全部完成: 'ok' };
const stamp = () => { const d = new Date(); const p = n => String(n).padStart(2, '0'); return `${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`; };

export function Feedback({ data, onClose, say, onChanged, start = {} }) {
  const root = data.root; const ro = !!data.sample;
  const [ov, setOv] = useState(null);
  const [sel, setSel] = useState(start.round || '');
  const [view, setView] = useState(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState('');
  const [hot, setHot] = useState(start.todo || '');
  const [hoverSrc, setHoverSrc] = useState([]);
  const [lightbox, setLightbox] = useState(null);
  const [showDone, setShowDone] = useState(store.get('hub.fb.showDone', true));

  const loadOv = useCallback(async () => { try { const o = await rpc('fbOverview', { root }); setOv(o); setErr(''); return o; } catch (e) { setErr(e.message); } }, [root]);
  const loadView = useCallback(async id => { if (!id) { setView(null); return; } try { setView(await rpc('fbRound', { root, id })); } catch (e) { setErr(e.message); } }, [root]);
  const reload = useCallback(async (id = sel) => { const o = await loadOv(); const r = id || (o && o.当前) || ''; if (r !== sel) setSel(r); await loadView(r); onChanged && onChanged(); }, [sel, loadOv, loadView, onChanged]);
  useEffect(() => { (async () => { const o = await loadOv(); const r = start.round || (o && o.当前) || ''; setSel(r); await loadView(r); })(); }, []);
  useEffect(() => { const h = setInterval(() => { if (!document.hidden && !busy && !document.activeElement?.closest?.('.fb textarea, .fb input')) { loadOv(); loadView(sel); } }, 10000); return () => clearInterval(h); }, [sel, busy, loadOv, loadView]);
  useEffect(() => { const h = e => { if (e.key === 'Escape' && !e.target.closest('input, textarea, select')) { if (lightbox) setLightbox(null); else onClose(); } }; window.addEventListener('keydown', h); return () => window.removeEventListener('keydown', h); }, [onClose, lightbox]);
  useEffect(() => { if (!hot || !view) return; const el = document.getElementById(`fbt-${hot}`); if (el) el.scrollIntoView({ block: 'center' }); }, [hot, view]);

  const pick = id => { setSel(id); setHot(''); loadView(id); };
  const run = async (key, fn, ok) => {
    setBusy(key);
    try { const r = await fn(); if (ok) say(typeof ok === 'function' ? ok(r) : ok); await reload(); return r; }
    catch (e) { say(e.message, 'err'); } finally { setBusy(''); }
  };
  const copy = async (kind, id, what) => { try { const r = await rpc('fbCopy', { root, kind, id }); await copyText(r.text); say(`已复制${what}，粘给 agent`); } catch (e) { say(e.message, 'err'); } };

  const newRound = () => run('new', () => rpc('fbNew', { root }), r => (r.existed ? `${r.id} 还是空的，直接往里记就行` : `开了新一轮 ${r.id}，以后记的原话都进这一轮`)).then(r => { if (r) { setSel(r.id); loadView(r.id); } });

  const rounds = ov ? [...ov.rounds].reverse() : [];
  return (
    <div className="ibg" onClick={onClose}>
      <div className="intake fb" role="dialog" aria-label={NAME} onClick={e => e.stopPropagation()}>
        <header className="ihead">
          <h2>{NAME}</h2>
          <span className="ipath">甲方的反馈：原话按轮记下 → 整理成待办 → 你勾完成</span>
          <span className="vsp" />
          {!ro && <button className="btn" onClick={newRound} disabled={!!busy} title="甲方新的一波反馈来了：先开新一轮再记（不会自动分轮）"><Icon n="plus" size={14} />开新一轮</button>}
          {!ro && <button className="btn" onClick={() => copy('add', '', '「记项目反馈」指令')} title="让 agent 代记：复制这段话，后面接着贴甲方的反馈"><Icon n="copy" size={14} />让 agent 代记</button>}
          <button className="icon" onClick={onClose} aria-label="关闭"><Icon n="close" /></button>
        </header>
        {!ro && <Composer root={root} ov={ov} sel={sel} say={say} onDone={id => { setSel(id); reload(id); }} />}
        {err && <div className="ierr fberr">{err}</div>}
        <div className="fbmain">
          <nav className="fbrounds" aria-label="轮次">
            {!rounds.length && <p className="fbempty">还没有反馈。在上面贴第一条，会自动开第 1 轮。</p>}
            {rounds.map(r => (
              <button key={r.id} className={`fbround${sel === r.id ? ' on' : ''}`} onClick={() => pick(r.id)} aria-current={sel === r.id ? 'true' : undefined}>
                <span className="fbr1"><b>{r.id}</b><span className="fbrt">{r.标题}</span>{ov.当前 === r.id && <span className="fbcur">当前</span>}</span>
                <span className="fbr2">{mmdd(r.开始).slice(0, 5)}{r.最后 && r.最后.slice(5, 10) !== String(r.开始).slice(5, 10) ? ` – ${r.最后.slice(5, 10)}` : ''} · 原话 {r.原话}</span>
                <span className="fbr3"><span className={`fbst ${ST_CLASS[r.状态]}`}>{r.状态}{r.状态 === '待整理' && r.新原话 ? ` ${r.新原话}` : ''}</span>{(r.待办.待做 + r.待办.改好了 + r.待办.完成 + r.待办.不做) > 0 && <span className="fbcount">{r.待办.完成}/{r.待办.待做 + r.待办.改好了 + r.待办.完成} 完成{r.待办.改好了 ? <i className="fbwait">{r.待办.改好了} 等你看</i> : null}</span>}</span>
              </button>
            ))}
          </nav>
          {view ? <Round key={view.id} v={view} root={root} ro={ro} ov={ov} busy={busy} run={run} copy={copy} hot={hot} setHot={setHot} hoverSrc={hoverSrc} setHoverSrc={setHoverSrc} onOpen={setLightbox} onJump={tid => { const r = tid.split('-')[0]; setSel(r); setHot(tid); loadView(r); }} showDone={showDone} setShowDone={v => { setShowDone(v); store.set('hub.fb.showDone', v); }} say={say} lines={(data.cards || []).filter(c => c.type === 'L')} />
            : <div className="fbnone">{rounds.length ? '选一轮看' : ''}</div>}
        </div>
        {lightbox && <div className="fblight" onClick={() => setLightbox(null)}>
          {lightbox.kind === '视频' ? <video src={fileUrl(root, lightbox.rel)} controls autoPlay onClick={e => e.stopPropagation()} /> : <img src={fileUrl(root, lightbox.rel)} alt="" />}
          <button className="icon fblclose" onClick={() => setLightbox(null)} aria-label="关闭"><Icon n="close" /></button>
        </div>}
      </div>
    </div>
  );
}

function Composer({ root, ov, sel, say, onDone }) {
  const [text, setText] = useState('');
  const [files, setFiles] = useState([]);
  const [ch, setCh] = useState(store.get('hub.fb.ch', ''));
  const [who, setWho] = useState(store.get('hub.fb.who', ''));
  const [to, setTo] = useState('');
  const [drag, setDrag] = useState(false);
  const [prog, setProg] = useState('');
  const ta = useRef(null);
  const cur = ov ? ov.当前 : '';
  const target = to || cur;
  useEffect(() => { setTo(''); }, [cur]);
  useEffect(() => () => files.forEach(f => f.url && URL.revokeObjectURL(f.url)), []);

  const addFiles = list => {
    const fs = [...list].filter(f => f && f.size >= 0).map(f => {
      const name = f.name && f.name !== 'image.png' ? f.name : `截图-${stamp()}.${(f.type.split('/')[1] || 'png').replace('jpeg', 'jpg')}`;
      return { file: f, name, url: /^image\//.test(f.type) ? URL.createObjectURL(f) : '' };
    });
    if (fs.length) setFiles(x => [...x, ...fs]);
  };
  const onPaste = e => {
    const items = [...(e.clipboardData?.files || [])];
    if (items.length) { addFiles(items); if (!e.clipboardData.getData('text/plain')) e.preventDefault(); }
  };
  const save = async () => {
    if (!text.trim() && !files.length) { ta.current?.focus(); return say('先贴点东西：文字、截图或文件', 'err'); }
    setProg('记下…');
    try {
      const r = await rpc('fbAdd', { root, 轮: target || '', 文字: text, 渠道: ch, 谁: who, 待传: files.length });
      store.set('hub.fb.ch', ch); store.set('hub.fb.who', who);
      let bad = 0;
      for (let i = 0; i < files.length; i++) {
        const f = files[i]; setProg(`上传 ${i + 1}/${files.length}：${f.name}`);
        try {
          const res = await fetch(`/api/fbfile?root=${encodeURIComponent(root)}&id=${r.id}&n=${r.n}&name=${encodeURIComponent(f.name)}`, { method: 'POST', body: f.file });
          const j = await res.json(); if (!j.ok) throw new Error(j.error);
        } catch (e) { bad++; say(`${f.name}：${e.message}`, 'err'); }
      }
      files.forEach(f => f.url && URL.revokeObjectURL(f.url));
      setText(''); setFiles([]);
      say(`记进 ${r.id} 原话 ${r.n}${files.length ? `，附件 ${files.length - bad} 个` : ''}${r.链接.length ? `，链接 ${r.链接.length} 个` : ''}`);
      onDone(r.id);
    } catch (e) { say(e.message, 'err'); } finally { setProg(''); }
  };

  return (
    <div className={`fbcomp${drag ? ' drag' : ''}`}
      onDragOver={e => { if ([...e.dataTransfer.types].includes('Files')) { e.preventDefault(); setDrag(true); } }}
      onDragLeave={e => { if (e.currentTarget === e.target) setDrag(false); }}
      onDrop={e => { e.preventDefault(); setDrag(false); addFiles(e.dataTransfer.files); }}>
      <textarea ref={ta} value={text} onChange={e => setText(e.target.value)} onPaste={onPaste} rows={3}
        onKeyDown={e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); save(); } }}
        placeholder="把甲方的反馈贴进来：聊天文字、Ctrl+V 截图、拖入视频 / 文档、云文档链接都行。原样记，整理交给 agent。Ctrl+Enter 记下" aria-label="甲方反馈原话" />
      {files.length > 0 && <div className="fbfiles">
        {files.map((f, i) => <span key={i} className="fbfile">
          {f.url ? <img src={f.url} alt="" /> : <Icon n={/^video\//.test(f.file.type) ? 'play' : 'file'} size={13} />}
          <span className="fn">{f.name}</span><span className="fs">{fmtSize(f.file.size)}</span>
          <button className="icon" onClick={() => { f.url && URL.revokeObjectURL(f.url); setFiles(x => x.filter((_, j) => j !== i)); }} aria-label={`去掉 ${f.name}`}><Icon n="close" size={12} /></button>
        </span>)}
      </div>}
      <div className="fbcrow">
        <label className="fbin">渠道<input list="fb-ch" value={ch} onChange={e => setCh(e.target.value)} placeholder="微信" size={6} /></label>
        <datalist id="fb-ch">{FB_CHANNELS.map(c => <option key={c} value={c} />)}</datalist>
        <label className="fbin">谁说的<input value={who} onChange={e => setWho(e.target.value)} placeholder="甲方对接人" size={8} /></label>
        <label className="fbin">记进
          {ov && ov.rounds.length ? <select value={target} onChange={e => setTo(e.target.value)}>
            {[...ov.rounds].reverse().map(r => <option key={r.id} value={r.id}>{r.id}{r.id === cur ? '（当前）' : ''} {r.标题}</option>)}
          </select> : <span className="fbnew">第 1 轮（自动开）</span>}
        </label>
        {sel && sel !== target && ov && ov.rounds.length > 0 && <button className="linkish" onClick={() => setTo(sel)}>改记进 {sel}</button>}
        <span className="vsp" />
        {prog && <span className="fbprog">{prog}</span>}
        <label className="btn fbpick" title="选截图、视频、文档（也可以直接拖进来、Ctrl+V 贴截图）"><Icon n="file" size={14} />加文件<input type="file" multiple hidden onChange={e => { addFiles(e.target.files); e.target.value = ''; }} /></label>
        <button className="btn primary" onClick={save} disabled={!!prog}>记下</button>
      </div>
    </div>
  );
}

function Round({ v, root, ro, ov, busy, run, copy, hot, setHot, hoverSrc, setHoverSrc, onOpen, onJump, showDone, setShowDone, say, lines }) {
  const [title, setTitle] = useState(v.标题);
  const [note, setNote] = useState(v.说明 || '');
  const [adding, setAdding] = useState(false);
  const todos = v.待办;
  const live = todos.filter(t => t.状态 !== '不做');
  const doneN = live.filter(t => ['完成', PRODUCTION_DONE].includes(t.状态)).length;
  const shown = showDone ? todos : todos.filter(t => !['完成', '不做'].includes(t.状态));
  const fresh = v.原话.filter(e => !e.撤回 && e.新).length;
  const others = ov ? ov.rounds.filter(r => r.id !== v.id) : [];
  const saveMeta = patch => run('meta', () => rpc('fbRoundEdit', { root, id: v.id, ...patch }));

  return (
    <section className="fbround-view">
      <div className="fbhead">
        {ro ? <h3>{v.id} {v.标题}</h3> : <h3>{v.id} <input className="fbtitle" value={title} onChange={e => setTitle(e.target.value)} onBlur={() => title.trim() !== v.标题 && saveMeta({ 标题: title })} aria-label="这一轮的名字" /></h3>}
        <span className={`fbst ${ST_CLASS[v.状态]}`}>{v.状态}</span>
        <span className="fbdates">{mmdd(v.开始)} 起</span>
        <span className="vsp" />
        {!ro && fresh > 0 && <button className="btn" onClick={() => copy('plan', v.id, `「整理 ${v.id}」指令`)} title={`${fresh} 条原话还没整理：复制指令粘给 agent，它会看原话和截图、对照以前几轮，整理成待办`}><Icon n="copy" size={14} />复制「整理成待办」</button>}
        {!ro && fresh > 0 && todos.length > 0 && <button className="btn" onClick={() => run('planned', () => rpc('fbPlanned', { root, id: v.id }), `${v.id} 标为已整理`)} title="待办你自己加好了：把这一轮标为已整理">标为已整理</button>}
        {todos.some(t => t.状态 === '待做') && <button className="btn" onClick={() => copy('round', v.id, `${v.id} 待做的全部待办`)} title="这一轮所有待做的待办一起交给 agent"><Icon n="copy" size={14} />复制本轮待做</button>}
      </div>
      {!ro ? <input className="fbnote" value={note} onChange={e => setNote(e.target.value)} onBlur={() => note !== (v.说明 || '') && saveMeta({ 说明: note })} placeholder="这一轮的说明（选填）：比如看的是哪一版、开会纪要在哪" aria-label="这一轮的说明" />
        : v.说明 ? <p className="fbnote">{v.说明}</p> : null}
      <div className="fbcols">
        <div className="fbents" aria-label="原话">
          <div className="fbcolh">原话 <b>{v.原话.filter(e => !e.撤回).length}</b>{fresh > 0 && <span className="fbfresh">{fresh} 条还没整理</span>}</div>
          {!v.原话.length && <p className="fbempty">这一轮还没有原话。在上面贴。</p>}
          {v.原话.map(e => <Entry key={e.n} e={e} v={v} root={root} ro={ro} others={others} run={run} hot={hoverSrc.includes(e.n)} onOpen={onOpen} />)}
        </div>
        <div className="fbtodos" aria-label="待办">
          <div className="fbcolh">待办 <b>{doneN}/{live.length}</b> 完成
            <span className="vsp" />
            <label className="fbsd"><input type="checkbox" checked={showDone} onChange={e => setShowDone(e.target.checked)} />显示完成和不做的</label>
            {!ro && <button className="mini" onClick={() => setAdding(a => !a)}><Icon n="plus" size={12} />加一条</button>}
          </div>
          {adding && <AddTodo v={v} root={root} run={run} onDone={() => setAdding(false)} />}
          {!todos.length && <p className="fbempty">{v.原话.length ? '还没整理成待办。点上面「复制『整理成待办』」粘给 agent，或者自己加。' : ''}</p>}
          {shown.map(t => <Todo key={t.id} t={t} v={v} root={root} ro={ro} run={run} copy={copy} hot={hot === t.id} setHot={setHot} setHoverSrc={setHoverSrc} onJump={onJump} say={say} lines={lines} busy={busy} />)}
          {!showDone && todos.length > shown.length && <p className="fbhidden">完成和不做的 {todos.length - shown.length} 条藏起来了</p>}
        </div>
      </div>
    </section>
  );
}

function Entry({ e, v, root, ro, others, run, hot, onOpen }) {
  const [more, setMore] = useState(false);
  const [moving, setMoving] = useState(false);
  if (e.撤回) return <div className="fbent gone">原话 {e.n} 已撤回{!ro && <button className="linkish" onClick={() => run('w', () => rpc('fbWithdraw', { root, id: v.id, n: e.n, back: true }), `原话 ${e.n} 恢复了`)}>恢复</button>}</div>;
  const long = (e.文字 || '').split('\n').length > 8 || (e.文字 || '').length > 500;
  const imgs = e.附件.filter(a => a.kind === '图'); const rest = e.附件.filter(a => a.kind !== '图');
  return (
    <div className={`fbent${hot ? ' hot' : ''}`} id={`fbe-${v.id}-${e.n}`}>
      <div className="fbeh">
        <b>原话 {e.n}</b><span>{mmdd(e.时间)}</span>{e.渠道 && <span>{e.渠道}</span>}{e.谁 && <span>{e.谁}</span>}
        {e.by && e.by !== '用户' && <span className="fbby">{e.by} 代记</span>}
        {e.新 && <span className="fbfresh">没整理</span>}
        {e.挪来 && <span className="fbby" title={`从 ${e.挪来} 挪来`}>挪来的</span>}
        <span className="vsp" />
        {!ro && <span className="fbeacts">
          {others.length > 0 && (moving
            ? <select autoFocus defaultValue="" onBlur={() => setMoving(false)} onChange={ev => { const to = ev.target.value; setMoving(false); if (to) run('mv', () => rpc('fbMove', { root, id: v.id, n: e.n, to }), r => `原话 ${e.n} 挪到 ${r.to}（原话 ${r.n}）`); }} aria-label="挪到哪一轮">
              <option value="" disabled>挪到…</option>{others.slice().reverse().map(r => <option key={r.id} value={r.id}>{r.id} {r.标题}</option>)}
            </select>
            : <button className="mini ghost" onClick={() => setMoving(true)} title="记错了轮（忘了先开新一轮）：挪到别的轮，附件跟着走">挪到…</button>)}
          <button className="mini ghost" onClick={() => run('w', () => rpc('fbWithdraw', { root, id: v.id, n: e.n }), `原话 ${e.n} 撤回了（文件还在，能恢复）`)} title="记错了：撤回这一条（文件不删，能恢复）">撤回</button>
        </span>}
      </div>
      {e.去向?.map(x=><p key={x.包+'-'+x.经由}>影响　{[x.经由,x.包,x.影响].filter(Boolean).join(' → ')}</p>)}
      {e.文字 && <div className={`fbtext${long && !more ? ' clip' : ''}`}>{e.文字}</div>}
      {long && <button className="linkish" onClick={() => setMore(m => !m)}>{more ? '收起' : '展开全文'}</button>}
      {imgs.length > 0 && <div className="fbimgs">{imgs.map(a => <button key={a.rel} className="fbthumb" onClick={() => onOpen({ rel: a.rel, kind: '图' })} title={a.name}>{a.有 ? <img src={fileUrl(root, a.rel)} alt={a.name} loading="lazy" /> : <span>找不到</span>}</button>)}</div>}
      {rest.length > 0 && <div className="fbatts">{rest.map(a => <button key={a.rel} className="fbatt" onClick={() => (a.kind === '视频' ? onOpen({ rel: a.rel, kind: '视频' }) : rpc('open', { root, rel: a.rel }).catch(() => {}))} title={a.kind === '视频' ? '在这里播放' : '用电脑上的软件打开'}>
        <Icon n={a.kind === '视频' ? 'play' : 'file'} size={13} /><span className="fn">{a.name}</span><span className="fs">{a.有 ? fmtSize(a.size) : '找不到'}</span></button>)}</div>}
      {(e.链接 || []).length > 0 && <div className="fblinks">{e.链接.map(l => <a key={l} href={l} target="_blank" rel="noreferrer"><Icon n="link" size={12} />{l.length > 64 ? l.slice(0, 63) + '…' : l}</a>)}</div>}
    </div>
  );
}

function AddTodo({ v, root, run, onDone }) {
  const [t, setT] = useState(''); const [src, setSrc] = useState(''); const [rk, setRk] = useState(''); const [ro, setRo] = useState('');
  const ok = () => { if (!t.trim()) return; run('add', () => rpc('fbTodoAdd', { root, id: v.id, 文字: t, 出处: src, 关系: rk && ro ? `${rk}:${ro.trim()}` : '' }), r => `加了 ${r.ids.join('、')}`).then(r => { if (r) onDone(); }); };
  return (
    <div className="fbadd">
      <textarea autoFocus rows={2} value={t} onChange={e => setT(e.target.value)} placeholder="要改什么（一句话）" onKeyDown={e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) ok(); }} />
      <div className="fbcrow">
        <label className="fbin">出处<input value={src} onChange={e => setSrc(e.target.value)} placeholder="原话 1,3" size={6} /></label>
        <label className="fbin">关系<select value={rk} onChange={e => setRk(e.target.value)}><option value="">新提的</option>{FB_REL.map(x => <option key={x}>{x}</option>)}</select></label>
        {rk && <input value={ro} onChange={e => setRo(e.target.value)} placeholder="F002-3" size={7} aria-label="和哪一条" />}
        <span className="vsp" />
        <button className="mini ghost" onClick={onDone}>取消</button><button className="mini" onClick={ok}>加上</button>
      </div>
    </div>
  );
}

function Todo({ t, v, root, ro, run, copy, hot, setHot, setHoverSrc, onJump, say, lines, busy }) {
  const [edit, setEdit] = useState(false);
  const [txt, setTxt] = useState(t.文字);
  const [sug, setSug] = useState(t.建议 || '');
  const [menu, setMenu] = useState('');
  const [why, setWhy] = useState('');
  useEffect(() => { setSug(t.建议 || ''); }, [t.建议]);
  useEffect(() => { setTxt(t.文字); }, [t.文字]);
  const done = ['完成', PRODUCTION_DONE].includes(t.状态); const drop = t.状态 === '不做';
  const [tick, setTick] = useState(null);
  useEffect(() => { setTick(null); }, [t.状态]);
  const setState = (st, 说明 = '') => run(t.id, () => rpc('fbTodoState', { root, tid: t.id, 状态: st, 说明 }), st === '完成' ? `${t.id} 完成` : st === '不做' ? `${t.id} 不做了` : `${t.id} 回到待做`);
  const saveSug = () => { if (sug.trim() === (t.建议 || '')) return; run(`s${t.id}`, () => rpc('fbTodoEdit', { root, tid: t.id, patch: { 建议: sug } }), '修改建议已存'); };
  const saveTxt = () => { setEdit(false); if (!txt.trim() || txt.trim() === t.文字) { setTxt(t.文字); return; } run(`t${t.id}`, () => rpc('fbTodoEdit', { root, tid: t.id, patch: { 文字: txt } }), '已改'); };
  return (
    <div className={`fbtodo st-${t.状态}${hot ? ' hot' : ''}`} id={`fbt-${t.id}`} onMouseEnter={() => setHoverSrc(t.出处 || [])} onMouseLeave={() => setHoverSrc([])}>
      <div className="fbtrow">
        <input type="checkbox" className="fbcheck" checked={tick ?? done} disabled={ro || drop || busy === t.id} onChange={e => { const v = e.target.checked; setTick(v); setState(v ? '完成' : '待做').then(r => { if (!r) setTick(null); }); }} aria-label={`${t.id} 完成`} title={done ? '取消勾选：回到待做' : '勾上 = 完成（只有你能勾）'} />
        <div className="fbtmain">
          <div className="fbtline">
            <span className="fbtid">{t.id}</span>
            {edit ? <textarea className="fbtedit" autoFocus rows={2} value={txt} onChange={e => setTxt(e.target.value)} onBlur={saveTxt} onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); saveTxt(); } if (e.key === 'Escape') { setTxt(t.文字); setEdit(false); } }} />
              : <span className="fbttext" onDoubleClick={() => !ro && setEdit(true)} title={ro ? undefined : '双击改文字'}>{t.文字}</span>}
          </div>
          <div className="fbtags">
            {t.状态 === '改好了' && <span className="fbtag amber" title="agent 说改好了，等你看；看过没问题就勾上">改好了{(t.版本 || []).length ? ` · ${t.版本.join('、')}` : ''}</span>}
            {t.状态 === PRODUCTION_DONE && <span className="fbtag">{PRODUCTION_DONE}</span>}
            {done && (t.版本 || []).length > 0 && <span className="fbtag">{t.版本.join('、')}</span>}
            {drop && <span className="fbtag red">不做{t.说明 ? `：${t.说明}` : ''}</span>}
            {(t.出处 || []).map(n => <button key={n} className="fbtag src" onClick={() => document.getElementById(`fbe-${v.id}-${n}`)?.scrollIntoView({ block: 'center' })}>原话 {n}</button>)}
            {t.关系 && <button className="fbtag rel" onClick={() => onJump(t.关系.对象)} title="跳到那一条">{t.关系.类} {t.关系.对象}</button>}
            {(t.被 || []).map(x => <button key={x.id} className={`fbtag ${x.类 === '推翻' ? 'red' : 'rel'}`} onClick={() => onJump(x.id)} title="后来的反馈">被 {x.id} {x.类}</button>)}
            {t.需求 && <span className="fbtag">已转成需求 {t.需求}</span>}
            {t.by && t.by !== '用户' && <span className="fbby">{t.by} 整理</span>}
          </div>
          {t.说明 && !drop && <div className="fbtnote">agent：{t.说明}</div>}
          {!ro && !drop && !done ? <textarea className="fbsug" rows={sug ? 2 : 1} value={sug} onChange={e => setSug(e.target.value)} onBlur={saveSug} placeholder="给 agent 的修改建议：怎么改（比如放大到 120%，别动时长）" aria-label={`${t.id} 给 agent 的修改建议`} />
            : t.建议 ? <div className="fbsug ro">给 agent：{t.建议}</div> : null}
          {menu === 'drop' && <div className="fbcrow"><input autoFocus value={why} onChange={e => setWhy(e.target.value)} placeholder="为什么不做（选填）" onKeyDown={e => { if (e.key === 'Enter') { setMenu(''); setState('不做', why); } }} /><button className="mini" onClick={() => { setMenu(''); setState('不做', why); }}>不做了</button><button className="mini ghost" onClick={() => setMenu('')}>取消</button></div>}
          {menu === 'req' && <div className="fbcrow"><select autoFocus defaultValue="" onChange={e => { const l = e.target.value; setMenu(''); run(`r${t.id}`, () => rpc('fbTodoReq', { root, tid: t.id, 线: l === '_' ? '' : l }), r => `${t.id} 转成需求 ${r.id}，在画布上能看到`); }} aria-label="放到哪条线"><option value="" disabled>放到哪条线…</option><option value="_">先不归线</option>{lines.map(l => <option key={l.id} value={l.id}>{l.id} {l.fields.名称}</option>)}</select><button className="mini ghost" onClick={() => setMenu('')}>取消</button></div>}
        </div>
        <div className="fbtacts">
          <button className="mini" onClick={() => copy('todo', t.id, `${t.id} 的交接`)} title="这条待办 + 甲方原话 + 截图路径 + 你的修改建议，粘给 agent 就能开工"><Icon n="copy" size={12} />复制交接</button>
          {!ro && <>
            {drop ? <button className="mini ghost" onClick={() => setState('待做')}>恢复</button> : !done && <button className="mini ghost" onClick={() => setMenu(menu === 'drop' ? '' : 'drop')} title="这条不改了（只有你能定）">不做</button>}
            {!t.需求 && !drop && <button className="mini ghost" onClick={() => setMenu(menu === 'req' ? '' : 'req')} title="改动大、要走「需求 → 版本」的正式流程：转成一张需求卡放到线上">转需求</button>}
          </>}
        </div>
      </div>
    </div>
  );
}
