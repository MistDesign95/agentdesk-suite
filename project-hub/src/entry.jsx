import {Anchor} from './anchor.jsx';
import React, { useEffect, useMemo, useState } from 'react';
import { closeoutRows, entrySlots, groupSlots, nextPending } from '../lib/entry.mjs';
import { pendingReqs } from '../lib/chain.mjs';
import { getSection } from '../lib/fm.mjs';
import { normProjectStatus, PROJECT_STATUSES } from '../lib/schema.mjs';
import { fileUrl, rpc } from './api.js';
import { Icon } from './glyphs.jsx';
import { imageOf, videoOf } from './cards.jsx';
import { ShotBoard } from './shot-board.jsx';

function ProjectList({ projects, onProject, say }) {
  const [counts, setCounts] = useState({});
  useEffect(() => {
    let active = true;
    const read = async () => {
      try { const next = await rpc('entryCounts'); if (active) setCounts(next); }
      catch (e) { if (active) say(e.message, 'err'); }
    };
    read();
    const timer = setInterval(() => { if (!document.hidden) read(); }, 20000);
    return () => { active = false; clearInterval(timer); };
  }, [projects, say]);
  return <><h1>工程</h1>{!projects.length && <p className="en-empty">尚未建立工程</p>}
    {PROJECT_STATUSES.map(st => {
      const items = projects.filter(p => p.status === st);
      if (!items.length) return null;
      return <section key={st} className="en-section"><h2>{st}</h2>
        {items.map(p => <button className="en-list-row" key={p.root} onClick={() => onProject(p)}>
          <span>{p.name}{p.sample && <small>示例</small>}</span>
          <span className="en-trail">{counts[p.root] > 0 && <em>{counts[p.root]} 项待你审阅</em>}<Icon n="chevr" /></span>
        </button>)}</section>;
    })}</>;
}

function Preview({ root, card, large = false }) {
  const img = card.fields.预览 || imageOf(card);
  const video = videoOf(card);
  const [failed, setFailed] = useState('');
  const src = img && fileUrl(root, img) + '&v=' + encodeURIComponent(card.fields.更新 || '');
  return <div className={'en-preview' + (large ? ' large' : '')}>
    {large && video ? <video controls preload="metadata" src={fileUrl(root, video)} poster={src || undefined} />
      : src && src !== failed ? <img alt={card.fields.标题 || card.id} src={src} loading="lazy" onError={() => setFailed(src)} />
      : <span><Icon n={video ? 'play' : 'file'} size={24} />{video ? '视频成果' : card.fields.软件?.[0] || '暂无预览'}</span>}
  </div>;
}

function HqRound({ r }) {
  if (!r) return null;
  if (r.交班) return <em className="en-round due" title="中台已经写好交班卡">中台已交班 · 开新会话说「接班」</em>;
  if (r.轮 == null) return null;
  const cls = r.轮 >= r.轮数 ? 'due' : r.轮 >= r.开始写 ? 'soon' : '';
  return <em className={'en-round ' + cls} title={`和中台说到第 ${r.开始写} 轮它开始写交班，第 ${r.轮数} 轮交班`}>中台 {r.轮}/{r.轮数} 轮</em>;
}

function GoalFold({ data, act, busy }) {
  const key = 'hub.entry.goal.' + data.root;
  const [open, setOpen] = useState(() => { try { return localStorage.getItem(key) !== '0'; } catch { return true; } });
  const model = data.锚点; if (!model) return null;
  const toggle = () => { const v = !open; setOpen(v); try { localStorage.setItem(key, v ? '1' : '0'); } catch {} };
  const goal = model.目标.at(-1); const lines = data.cards.filter(c => c.type === 'L');
  const done = lines.filter(l => goal?.执行线目标?.[l.id]).length;
  const asks = model.关系.filter(r => r.状态 === '待用户确认').length;
  const first = String(goal?.结果 || '').split(/[。\n]/)[0];
  return <div className="en-goal"><button className="en-goal-bar" aria-expanded={open} onClick={toggle}>
      <span><b>项目总目标</b><small>{goal ? `r${goal.修订} · ${done}/${lines.length} 条线已确认` : '未设定'}</small>{!open && first && <em>{first}</em>}</span>
      <span className="en-trail">{asks > 0 && <i className="en-ask">{asks} 项目标变化待你确认</i>}{open ? '收起' : '展开'}</span></button>
    {open && <Anchor key={data.root} data={data} act={act} busy={busy} embedded />}</div>;
}

function History({ list, onView }) {
  if (!list?.length) return null;
  const media = c => c.fields.预览 || imageOf(c) || videoOf(c);
  return <details className="en-history"><summary>历史版本（{list.length}）</summary>
    <ul>{list.map(h => <li key={h.id}><span><b>{h.id}</b> {h.fields.标题 || ''}</span><small>{h.fields.状态}{h.fields.创建 ? ' · ' + h.fields.创建 : ''}</small>
      {media(h) && <button className="ghostbtn" onClick={() => onView(h.id)}>打开</button>}</li>)}</ul></details>;
}

function Review({ data, slot, siblings = [], onPick, onView, onDecision, busy }) {
  const [compare, setCompare] = useState(false);
  const [side, setSide] = useState(false);
  const card = slot.current;
  const lineCard = data.cards.find(c => c.type === 'L' && c.id === slot.line);
  const spec = lineCard ? getSection(lineCard.body, '审阅规格') : '';
  const draft = card.fields.阶段 === '方向稿';
  const goalRow = (data.锚点?.审核 || []).filter(r => r.版本 === card.id).sort((a, b) => b.修订 - a.修订)[0];
  const pending = pendingReqs(data.cards, card);
  const actionable = ['待你审阅', '需修改'].includes(slot.state);
  const media = c => c.fields.预览 || imageOf(c) || videoOf(c);
  function version(c, caption) {
    return <div className="en-version" key={c.id}><h3>{caption} <span>{c.id}</span></h3>
      <Preview root={data.root} card={c} large />
      {getSection(c.body, '画面') && <p>{getSection(c.body, '画面')}</p>}
      {media(c) && <button className="ghostbtn" onClick={() => onView(c.id)}>打开审阅器</button>}</div>;
  }
  return <section className="en-sheet"><div className="en-title"><h2>{slot.title}{draft && <i className="en-badge">方向稿</i>}</h2><span>{slot.state}</span></div>
    {draft && <p className="en-note">这是方向稿：只看方向对不对。认可后执行人按这个方向出整版。</p>}
    {spec ? <div className="en-spec"><b>审阅规格 · {lineCard.fields.名称}</b><p>{spec}</p><small>这条线每一版都照这份规格交给你看。想看别的，跟中台说一句，它会照你的话改。</small></div>
      : lineCard && <p className="en-note">这条线还没有审阅规格，下一版出片时会写一份。</p>}
    {slot.alt && <div className="en-alt-note"><b>多选一 · {slot.alt}</b><p>这一组 {siblings.length + 1} 版并排等你选。认可哪一版就选定它，同组其余几版收进历史（要找回在「历史版本」里翻）。</p>
      <div className="en-actions">{siblings.map(s => <button key={s.identity} className="ghostbtn" onClick={() => onPick(s)}>看 {s.current.id}{s.title ? ' ' + s.title : ''}</button>)}
        <button className="ghostbtn" aria-pressed={side} onClick={() => setSide(!side)}>{side ? '收起并排' : '整组并排'}</button></div></div>}
    <div className={'en-versions' + ((compare && slot.previous) || (side && siblings.length) ? ' compare' : '')}>
      {version(card, slot.alt ? '这一版' : '本次成果')}{compare && slot.previous && version(slot.previous, '上次认可')}{side && siblings.map(s => version(s.current, '同组 · ' + (s.current.fields.标题 || s.current.id)))}</div>
    {getSection(card.body, '改动') && <p className="en-note">本版改动　{getSection(card.body, '改动')}</p>}
    {goalRow && <details className="en-goalcheck"><summary>防偏移审核　{goalRow.结论 || goalRow.状态}{goalRow.差距 ? '　· 距最终结果：' + goalRow.差距 : ''}</summary>
      {goalRow.依据 && <p>{goalRow.依据}</p>}{goalRow.执行线结论 && <p>{goalRow.执行线} · {goalRow.执行线结论}　{goalRow.执行线差距}</p>}</details>}
    {pending.length > 0 && actionable && <p className="en-note">认可 {card.id} 时，随版验收 {pending.join('、')}。</p>}
    {card.fields.文件?.length > 1 && <p className="en-note">审阅结论适用于 {card.id} 登记的整份成果。</p>}
    <div className="en-actions">
      {slot.previous && <button className="ghostbtn" aria-pressed={compare} onClick={() => setCompare(!compare)}>{compare ? '收起对比' : '对比上次认可版'}</button>}
      {!data.sample && actionable && <><button className="ghostbtn" disabled={busy || slot.state === '需修改'} onClick={() => onDecision('需修改')}>需修改</button>
        <button className="primary" disabled={busy} onClick={() => onDecision('认可')}>{slot.alt ? '选这一版' : '认可这版'}</button></>}
    </div>
    <History list={slot.history} onView={onView} /></section>;
}

function Rights({ data, busy, act }) {
  const hq = data.中台;
  const granted = hq?.放权 || [];
  return <section className="en-sheet"><h2>收放权</h2>
    {(hq?.步骤 || []).map(({ k, 说明 }) => <div key={k} className="en-right">
      <span><b>{k === '收尾' ? '工作包收尾' : k}</b><small>{说明}</small></span>
      <button className="ghostbtn" disabled={busy || data.sample} aria-label={k + (granted.includes(k) ? '，收回权限' : '，允许自主')}
        aria-pressed={granted.includes(k)} onClick={() => act(() => rpc('hqRelease', { root: data.root, step: k, on: !granted.includes(k) }), '权限已更新')}>
        {granted.includes(k) ? '允许自主' : '先问我'}</button></div>)}
    {!hq && <p>权限信息暂不可用</p>}
    {granted.length > 0 && !data.sample && <div className="en-actions"><button className="ghostbtn" disabled={busy} onClick={() => act(() => rpc('entryRevoke', { root: data.root }), '已全部收回')}>全部收回</button></div>}
  </section>;
}

function Closeout({ data, slots, lineName, onReview, onRetro, onConfirm, busy }) {
  const status = normProjectStatus(data.project.fields.状态);
  const closed = status !== '进行中';
  const saved = getSection(data.project.body, '收束清单');
  return <section className="en-sheet"><h2>收束 · {data.project.fields.名称}</h2>
    {closed && saved ? <pre className="en-record">{saved.replace(/^### /gm, '')}</pre> : <>
      <p className="en-note">{closed ? '当前登记的成果' : '已认可或定稿的版本列为采用，其余列为遗留。确认后项目转为「已完成」。'}</p>
      {slots.map(s => <button className="en-list-row" key={s.identity} onClick={() => onReview(s)}>
        <span>{s.title}<small>{lineName(s.line)} · {s.current.id} · {s.state}</small></span>
        <span>{s.accepted ? '采用 ' + s.accepted.id : '未采用'}{s.current.id !== s.accepted?.id && <small>遗留 {s.current.id}</small>}</span>
      </button>)}
      {!slots.length && <p className="en-empty">暂无交回成果</p>}</>}
    <div className="en-actions"><button className="ghostbtn" onClick={onRetro}>回顾与经验</button>
      {!data.sample && <button className="primary" disabled={busy} onClick={() => onConfirm(closed)}>{closed ? '重新开启项目' : '确认收束并标为已完成'}</button>}
    </div></section>;
}

export function ProjectEntry({ data, advice, onAdvice, listOpen, projects, error, busy, act, say, onList, onProject, onCreate, onDetails, onView, onRetro, onStatusChange }) {
  const [page, setPage] = useState('canvas');
  const [selected, setSelected] = useState(null);
  const [from, setFrom] = useState('canvas');
  const slots = useMemo(() => entrySlots(data?.cards || []), [data]);
  const lineNames = useMemo(() => new Map((data?.cards || []).filter(c => c.type === 'L').map(l => [l.id, l.fields.名称])), [data]);
  const lineName = id => lineNames.get(id) || id || '未归线';
  const groups = useMemo(() => groupSlots(slots), [slots]);
  const waiting = slots.filter(s => s.state === '待你审阅').length;
  const slot = slots.find(s => s.identity === selected?.identity && s.current.id === selected.id);
  const review = s => { setSelected({ identity: s.identity, id: s.current.id }); setFrom(page); setPage('review'); };

  const decide = async decision => {

    const pool = decision === '认可' && slot.alt ? slots.filter(s => s.identity === slot.identity || !(s.alt === slot.alt && s.line === slot.line)) : slots;
    const next = nextPending(pool, slot.identity);
    const result = await act(() => rpc('entryReview', { root: data.root, id: slot.current.id, identity: slot.identity, state: slot.state, decision }),
      r => [decision === '认可' ? (slot.alt ? `已选定 ${slot.current.id}（备选「${slot.alt}」）` : '已认可 ' + slot.current.id) : '已标记需修改，修改要求可在中台会话交代', r.info, ...r.warnings, next ? '下一项 ' + next.current.id : '都审完了'].filter(Boolean).join('。'));
    if (!result) return;
    if (next) setSelected({ identity: next.identity, id: next.current.id }); else setPage(from);
  };
  const confirm = async reopen => {
    const result = await act(() => reopen ? rpc('projectStatus', { root: data.root, status: '进行中', why: '重新开启项目' })
      : rpc('entryClose', { root: data.root, rows: closeoutRows(slots) }), reopen ? '项目已重新开启' : '收束清单已保存，项目已完成');
    if (result) { await onStatusChange(); setPage(reopen ? 'canvas' : 'closeout'); }
  };
  const status = data && normProjectStatus(data.project.fields.状态);
  const granted = data?.中台?.放权 || [];
  return <main className="en-main"><nav className="en-bar" aria-label="工程导航">
    <button className="en-home" onClick={() => { setPage('canvas'); onList(); }}><Icon n="folder" />工程</button>
    <span className="en-actions">{advice && <button className="ghostbtn" onClick={onAdvice}>新的台账建议</button>}{listOpen && <button className="ghostbtn" onClick={onDetails}>详情</button>}
      <button className="ghostbtn" onClick={onCreate}><Icon n="plus" size={14} />建立工程</button></span></nav>
    <div className="en-body">{listOpen ? <ProjectList projects={projects} onProject={p => { setPage('canvas'); onProject(p); }} say={say} />
      : !data ? <p role="status">{error || '正在读取工程…'}</p> : <>
        <header className="en-head"><div><h1>{data.project.fields.名称}</h1><small>{data.sample ? '只读示例 · ' : ''}{status}</small>{waiting > 0 && <em className="en-waiting">{waiting} 项待你审阅</em>}<HqRound r={data.中台?.轮} /></div>
          <div className="en-actions"><button className="ghostbtn" title="收放权" aria-label="收放权" aria-expanded={page === 'rights'} onClick={() => setPage(page === 'rights' ? 'canvas' : 'rights')}>
            {data.中台 ? granted.length ? `权限 · ${granted.length} 步自主` : '权限 · 全部先问我' : '权限'}</button>
            <button className="ghostbtn" onClick={() => setPage(page === 'closeout' ? 'canvas' : 'closeout')}>{status === '进行中' ? '收束' : '查看收束'}</button>
            {!data.library && <button className="ghostbtn" aria-expanded={page === 'shots'} onClick={() => setPage(page === 'shots' ? 'canvas' : 'shots')}>按镜头</button>}
            <button className="ghostbtn" onClick={onDetails}>详情<Icon n="chevr" size={13} /></button></div></header>
        {page !== 'canvas' && <button className="en-return" onClick={() => setPage(page === 'review' ? from : 'canvas')}>← {page === 'review' && from === 'closeout' ? '返回收束' : '返回成果'}</button>}
        {page === 'canvas' && !data.library && <GoalFold data={data} act={act} busy={busy} />}
        {page === 'rights' && <Rights data={data} act={act} busy={busy} />}
        {page === 'shots' && <ShotBoard data={data} onOpenVersion={onView} />}
        {page === 'closeout' && <Closeout data={data} slots={slots} lineName={lineName} onReview={review} onRetro={onRetro} onConfirm={confirm} busy={busy} />}
        {page === 'review' && (slot ? <Review key={slot.identity + slot.current.id} data={data} slot={slot} busy={busy} onView={onView} onDecision={decide}
          siblings={slot.alt ? slots.filter(s => s.alt === slot.alt && s.line === slot.line && s.identity !== slot.identity) : []} onPick={s => setSelected({ identity: s.identity, id: s.current.id })} />
          : <p role="status">已有新版交回，返回成果即可查看。</p>)}
        {page === 'canvas' && (!slots.length ? <div className="en-empty"><Icon n="folder" size={26} /><p>暂无交回成果</p></div> :
          [...groups].map(([line, items]) => {

            const plain = items.filter(s => !s.alt); const alts = [...new Set(items.filter(s => s.alt).map(s => s.alt))];
            const card = s => <button className="en-card" key={s.identity} onClick={() => review(s)} title={s.key.startsWith('version:') || s.alt ? s.title : s.key}>
              <Preview root={data.root} card={s.current} /><span className="en-card-info"><b>{s.title}{s.current.fields.阶段 === '方向稿' && <i className="en-badge">方向稿</i>}</b><span>{s.current.id} <i>·</i> <em data-state={s.state}>{s.state}</em>{s.history?.length > 0 && <small className="en-hist-count">　历史 {s.history.length}</small>}</span></span>
            </button>;
            return <section key={line} className="en-section"><h2>{lineName(line)}</h2>
              {alts.map(g => { const xs = items.filter(s => s.alt === g).sort((a, b) => a.altIds.indexOf(a.current.id) - b.altIds.indexOf(b.current.id)); return <div key={g} className="en-alt"><h3>多选一 · {g}<small>{xs.length} 版，选一版</small></h3><div className="en-grid">{xs.map(card)}</div></div>; })}
              {plain.length > 0 && <div className="en-grid">{plain.map(card)}</div>}</section>;
          }))}
      </>}</div></main>;
}
