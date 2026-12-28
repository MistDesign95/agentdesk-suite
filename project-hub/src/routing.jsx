import React, { useCallback, useEffect, useState } from 'react';
import { rpc } from './api.js';
import { Icon } from './glyphs.jsx';

export function Routing({ data, onClose, onFocusCard }) {
  const [view, setView] = useState(null), [err, setErr] = useState(''), [q, setQ] = useState(''), [tab, setTab] = useState('记录');
  const [open, setOpen] = useState(''), [busy, setBusy] = useState(false), [form, setForm] = useState(null);
  const [value, setValue] = useState(''), [scope, setScope] = useState(''), [proof, setProof] = useState([]), [cause, setCause] = useState('未定');
  const load = useCallback(async () => { try { setView(await rpc('routing', { root: data.root })); setErr(''); } catch (e) { setErr(e.message); } }, [data.root]);
  useEffect(() => { load(); const t = setInterval(load, 10000); return () => clearInterval(t); }, [load]);
  useEffect(() => { const h = e => { if (e.key === 'Escape') { if (form) setForm(null); else onClose(); } }; window.addEventListener('keydown', h); return () => window.removeEventListener('keydown', h); }, [form, onClose]);
  const begin = (kind, row, state) => { setForm({ kind, row, state }); setValue(''); setScope(''); setCause('未定'); setProof([]); };
  const save = async () => {
    if (!form || busy) return; setBusy(true); setErr('');
    try {
      const base = { root: data.root, id: form.row.id };
      if (form.kind === 'note') await rpc('routingNote', { ...base, content: value });
      else if (form.kind === 'lesson') await rpc('routingLesson', { ...base, 情境: scope, 建议: value, 证据: proof, 归因: cause });
      else await rpc('routingLessonState', { ...base, state: form.state, reason: value });
      setForm(null); await load();
    } catch (e) { setErr(e.message); } finally { setBusy(false); }
  };
  const rows = (view?.rows || []).filter(r => `${r.id} ${r.工作包} ${r.标题} ${r.派给} ${r.依据}`.includes(q));
  const lessons = (view?.lessons || []).filter(e => `${e.id} ${e.情境} ${e.建议} ${e.工作包}`.includes(q));
  return <div className="ibg" onClick={onClose}><div className="route-dialog" role="dialog" aria-modal="true" aria-label="调度记一笔" onClick={e => e.stopPropagation()}>
    <header className="ihead"><h2>调度记一笔</h2><span className="route-muted">{data.project.fields.名称}</span><span className="vsp"/><button className="icon" aria-label="关闭调度记录" onClick={onClose}><Icon n="close"/></button></header>
    <div className="route-toolbar"><div className="isrc">{['记录', '经验'].map(t => <button className={`ichip${tab === t ? ' on' : ''}`} key={t} onClick={() => { setTab(t); setOpen(''); }}>{t} <b>{t === '记录' ? view?.rows.length || 0 : view?.lessons.length || 0}</b></button>)}</div><input aria-label="搜索调度记录" placeholder="搜索工作包、角色或情境" value={q} onChange={e => setQ(e.target.value)}/></div>
    <p className="route-intro">{tab === '记录' ? '派活自动留账，后续反馈接回这一笔。需要时补一句理由，或留一条调度经验。' : '经验属于中台的拆分、选人和交接能力。先留待验证候选，验证后再决定是否复用。'}</p>
    {err && <div className="ierr">{err}</div>}{view?.errors?.map((e, i) => <div className="ierr" key={i}>{e}</div>)}
    <div className="route-list">
      {!view ? <p className="mempty">正在读取…</p> : tab === '记录' ? <>
        {!rows.length && <p className="mempty">尚无匹配记录。下一次派活会自动开始记。</p>}
        {rows.map(r => <section className="route-row" key={r.id}>
          <button className="route-summary" aria-expanded={open === r.id} onClick={() => setOpen(open === r.id ? '' : r.id)}><span className="route-caret">{open === r.id ? '▾' : '▸'}</span><span className="id">{r.工作包}</span><span className="route-title">{r.标题}<small>{r.by} → {r.派给} · {r.时间}</small></span>{r.待复盘 && <span className="route-tag">有反馈待复盘</span>}<span className="route-muted">{r.历史 ? '历史关联' : `${r.事件.length} 条事实`}</span></button>
          {open === r.id && <div className="route-detail">
            <p><b>选择依据</b>　{r.依据 || '当时未记录'}</p>
            <div className="route-facts"><span>{r.id}</span><span>专家修订 {r.档案修订 || '—'}</span><span>待接手 {r.等待分钟 == null ? '尚无记录' : `约 ${r.等待分钟} 分钟`}</span></div>
            {r.快照 ? <details><summary>当时的任务与资源安排</summary><p>{r.快照.要做 || '未单列要做'}</p><p>依赖：{r.快照.依赖.join('、') || '无'} · 需求：{r.快照.需求.join('、') || '未关联'}</p><p>资源安排：{r.快照.资源安排 || '未单列'}</p><p>计划模型：{r.快照.计划模型 || '未指定'} · 思考档位：{r.快照.计划思考 || '未指定'}（安排记录，实际运行以执行端为准）</p><pre>{r.快照.完成标准}</pre></details> : <p className="route-muted">历史记录未保留任务快照，工作包版本仅作关联查看，不算作本次调度成果。</p>}
            <div className="isrc"><button className="mini ghost" onClick={() => onFocusCard(r.工作包)}>打开工作包</button>{r.工作包版本.map(v => <button key={v} className="mini ghost" onClick={() => onFocusCard(v)}>{v}{r.版本.includes(v) ? '' : ' · 包关联'}</button>)}</div>
            <ol className="route-events">{r.事件.filter(e => e.类型 !== '派活').map(e => <li key={e.id}><span className="route-event-type">{e.类型}</span><div><p>{e.原文}</p>{e.要求已变 && <strong className="route-warning">要求已变，旧结论不能用于当前验收</strong>}<small>{e.时间} · {e.by || '见原文'} · {e.来源}</small></div></li>)}</ol>
            {!data.sample && <div className="isrc"><button className="mini" onClick={() => begin('note', r)}>补一句</button><button className="mini ghost" onClick={() => begin('lesson', r)}>记调度经验</button></div>}
          </div>}
        </section>)}
      </> : <>
        {!lessons.length && <p className="mempty">还没有调度经验。展开一笔记录后，可以引用事实记下建议。</p>}
        {[...lessons].reverse().map(e => <section className="route-lesson" key={e.id}><div className="isrc"><span className="id">{e.id}</span><b>{e.情境}</b><span className="vsp"/><span className="route-tag">{e.状态}</span></div><p>{e.建议}</p><small>{e.by} · {e.时间} · {e.工作包} · 候选归因：{e.归因}</small><details><summary>依据与验证记录</summary>{e.证据.map(p => <p key={p.id}>{p.类型}：{p.原文}<small className="route-source">{p.来源}</small></p>)}{e.历史.map((h, i) => <p key={i}>{h.时间} {h.by} · {h.状态}：{h.说明}</p>)}</details>{!data.sample && <div className="isrc">{['可复用', '搁置', '待验证'].filter(s => s !== e.状态).map(s => <button className="mini ghost" key={s} onClick={() => begin('state', e, s)}>{s === '可复用' ? '验证后可复用' : s}</button>)}</div>}</section>)}
      </>}
    </div>
    {form && <div className="route-form" role="dialog" aria-label={form.kind === 'lesson' ? '记调度经验' : '补充调度记录'}><b>{form.kind === 'note' ? '补一句调度理由' : form.kind === 'lesson' ? '留一条待验证经验' : `将经验标为${form.state}`}</b>
      {form.kind === 'lesson' && <><input aria-label="适用情境" placeholder="适用情境，例如：Logo 建模、专业方法对比（用逗号分开）" value={scope} maxLength={120} onChange={e => setScope(e.target.value)}/><label>候选归因 <select value={cause} onChange={e => setCause(e.target.value)}>{['未定', '调度', '执行', '审核', '需求变更'].map(x => <option key={x}>{x}</option>)}</select></label><div className="route-proof">{form.row.事件.map(e => <label key={e.id}><input type="checkbox" checked={proof.includes(e.id)} onChange={ev => setProof(p => ev.target.checked ? [...p, e.id] : p.filter(x => x !== e.id))}/><span>{e.类型} · {e.类型 === '派活' ? `${form.row.by} → ${form.row.派给}：${form.row.依据}` : e.原文.slice(0, 160)}</span></label>)}</div></>}
      <textarea aria-label="调度补充内容" rows={3} value={value} maxLength={form.kind === 'note' ? 1000 : 600} onChange={e => setValue(e.target.value)} placeholder={form.kind === 'lesson' ? '下次遇到类似任务，怎样拆分、选人或交接？' : form.kind === 'state' ? '写下本次验证依据或搁置原因' : '为什么调整选择、顺序或交接？'}/><div className="isrc"><span className="vsp"/><button className="mini ghost" disabled={busy} onClick={() => setForm(null)}>取消</button><button className="primary" disabled={busy || !value.trim() || (form.kind === 'lesson' && (!scope.trim() || !proof.length))} onClick={save}>{busy ? '保存中…' : '记下'}</button></div>
    </div>}
  </div></div>;
}
