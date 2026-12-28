import { ReviewScene } from './selfcheck.jsx';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { rpc, copyText } from './api.js';
import { Icon } from './glyphs.jsx';
import { shortTime } from './cards.jsx';

const MARK = { 守了: '✓', 没守: '✗', 看不出: '?' };
const fmtEvery = e => [e.版本 ? `${e.版本} 个版本` : '', e.包 ? `${e.包} 个包` : '', e.卡片 ? `${e.卡片} 张卡片` : ''].filter(Boolean).join(' 或 ') || '（都是 0，不会到点）';

function AutoBar({ ov, root, say, reload }) {
  const st = ov.设置; const [ed, setEd] = useState(null); const [sending, setSending] = useState(false);
  const busy = sending || ov.正在查.some(x => x.项目根 === root);
  const save = async patch => { try { await rpc('auditSettings', patch); say('改好了'); setEd(null); await reload(); } catch (e) { say(e.message, 'err'); } };
  const runNow = async () => { if (busy) return; setSending(true); try { await rpc('auditRunNow', { root }); say('自检请求已提交，运行结果会自动更新'); await reload(); } catch (e) { say(e.message, 'err'); } finally { setSending(false); } };
  const last = ov.运行[0];
  return <div className="auset">
    <label className="tog" title={st.审核端 ? '开了以后：台账有新记录、到点了，工具在后台叫审核端，结果自动记进来' : '先在「改」里填审核端入口'}><input type="checkbox" checked={st.自动} disabled={!st.审核端} onChange={e => save({ 自动: e.target.checked })} />自动唤醒</label>
    <span className="rhint">每 {fmtEvery(ov.每)} 查一次{st.自动 ? '（到点了自动叫审核端）' : '（到点了提醒中台或干活的 agent）'}</span>
    <span className="vsp" />
    {ov.正在查.length > 0 && <span className="aurun">正在查：{ov.正在查.map(x => `${x.项目}（${String(x.开始).slice(11, 16)} 开始）`).join('、')}</span>}
    {last && !ov.正在查.length && <span className={`rhint${last.结果 === '失败' ? ' aufail' : ''}`} title={last.原因 || ''}>上次自检：{shortTime(last.时间)} {last.项目} {last.结果 === '导入' ? `记下 ${last.自检}（${last.结论}）` : last.结果 === '失败' ? `没做成：${String(last.原因 || '').slice(0, 40)}` : last.结果}</span>}
    {root && st.审核端 && <button className="mini" disabled={busy} onClick={runNow} title="不等到点，现在就叫审核端查一次这个项目">现在查一次</button>}
    <button className="mini ghost" onClick={() => setEd(ed ? null : { 版本: ov.每.版本, 包: ov.每.包, 卡片: ov.每.卡片, 审核端: st.审核端, 审核人: st.审核人, 模型: st.模型, 痛点数:st.痛点数,Codex入口:st.Codex入口 })}>{ed ? '收起' : '改'}</button>
    {ed && <div className="auedit">
      <label>每 <input type="number" min="0" max="999" value={ed.版本} onChange={e => setEd({ ...ed, 版本: e.target.value })} /> 个版本</label>
      <label>或 <input type="number" min="0" max="999" value={ed.包} onChange={e => setEd({ ...ed, 包: e.target.value })} /> 个包收尾</label>
      <label>或 <input type="number" min="0" max="999" value={ed.卡片} onChange={e => setEd({ ...ed, 卡片: e.target.value })} /> 张新卡片</label>
      <span className="rhint">查一次（0 = 不按这个算）</span>
      {['痛点数'].map(k=><label key={k}>{k}<input type="number" min="0" max="999" value={ed[k]} onChange={e=>setEd({...ed,[k]:e.target.value})}/></label>)}
      <label className="auwide">Codex 入口 <input value={ed.Codex入口} onChange={e=>setEd({...ed,Codex入口:e.target.value})} placeholder="使用 PATH 中的 codex"/></label>
      <label className="auwide">审核端入口 <input value={ed.审核端} onChange={e => setEd({ ...ed, 审核端: e.target.value })} placeholder="比如 DSH 的 dsh-review.cmd 的完整路径" /></label>
      <label>审核人 <input value={ed.审核人} onChange={e => setEd({ ...ed, 审核人: e.target.value })} /></label>
      <label>模型 <input value={ed.模型} onChange={e => setEd({ ...ed, 模型: e.target.value })} /></label>
      <button className="primary" onClick={() => save(ed)}>保存</button>
    </div>}
  </div>;
}
const PAIN = ['认', '不认'];

export function auditInstr(root, name) {
  return `对项目「${name}」运行 hub audit run -p "${root}"。固定周期审核父会话按轮派独立子代理，回执在台账自检查看。`;
}

export function Audits({ root, name, onClose, say, onChange, initialScene='记录', onReadAdvice }) {
  const [scene,setScene]=useState(initialScene);
  useEffect(()=>{if(scene==='台账自检') onReadAdvice?.();},[scene,onReadAdvice]);
  const [ov, setOv] = useState(null);
  const [cur, setCur] = useState('');
  const [info, setInfo] = useState(null);
  const [raw, setRaw] = useState(false);
  const [err, setErr] = useState('');
  const [due, setDue] = useState(null);

  const alive = useRef(false); const loading = useRef(false);
  const load = useCallback(async () => {
    if (loading.current) return;
    loading.current = true;
    try { const r = await rpc('audits'); if (alive.current) { setOv(r); setCur(c => c || (r.自检[0] && r.自检[0].id) || ''); setErr(''); } }
    catch (e) { if (alive.current) setErr(e.message); }
    finally { loading.current = false; }
  }, []);
  useEffect(() => { alive.current = true; load(); const timer = setInterval(load, 2000); return () => { alive.current = false; clearInterval(timer); }; }, [load]);
  useEffect(() => { if (!cur) { setInfo(null); return; } rpc('auditInfo', { id: cur }).then(setInfo).catch(e => setErr(e.message)); }, [cur]);
  useEffect(() => { if (root) rpc('auditDue', { root }).then(setDue).catch(() => setDue(null)); }, [root]);
  useEffect(() => { const h = e => { if (e.key === 'Escape' && !e.target.closest('input, textarea, select')) onClose(); }; window.addEventListener('keydown', h); return () => window.removeEventListener('keydown', h); }, [onClose]);

  const mark = async (n, st) => {
    const pid = `${info.id}-${n}`;
    try { await rpc('auditMark', { pid, 状态: st }); const r = await rpc('auditInfo', { id: info.id }); setInfo(r); await load(); onChange && onChange(); say(`${pid}：${st}`); } catch (e) { say(e.message, 'err'); }
  };
  const copy = async () => { await copyText(auditInstr(root, name)); say('已复制台账自检指令：粘给中台或正在干活的 agent'); };
  const proj = ov && info ? ov.项目.find(x => x.root === info.项目根) : ov && ov.项目.find(x => x.root === root);
  const rules = (ov && ov.规矩) || [];

  return (
    <div className="ibg" onClick={onClose}>
      <div className="intake retro cross audits" role="dialog" aria-label="台账自检" onClick={e => e.stopPropagation()}>
        <header className="ihead">
          <h2>台账自检</h2><nav className="seg">{['记录','台账自检','调配专家'].map(k=><button key={k} className={scene===k?'on':''} onClick={()=>setScene(k)}>{k==='台账自检'?'建议':k}</button>)}</nav>
          <span className="rhint">查规矩守没守、有没有用，不看活{ov ? ` · ${ov.待看} 待看 · ${ov.待验证 || 0} 待验证` : ''}</span>
          <span className="vsp" />
          {root && <button className="btn" onClick={copy} title={due ? due.文 : ''}><Icon n="copy" size={14} />复制自检指令{due && due.due ? <b className="audue">到点了</b> : null}</button>}
          <button className="mini ghost" onClick={() => rpc('auditOpen').catch(e => say(e.message, 'err'))}><Icon n="folder" size={12} />记录</button>
          <button className="icon" onClick={onClose} aria-label="关闭"><Icon n="close" /></button>
        </header>
        {err && <div className="ierr rerr">{err}</div>}
        {ov && <AutoBar ov={ov} root={root} say={say} reload={load} />}
        {scene!=='记录'?<ReviewScene key={scene} scope={scene}/> : ov && !ov.自检.length ? <div className="xmk">
          <p className="inote">台账自检查的是台账和规矩本身：每条规矩执行度高不高（该做的时候做了没）、有没有效果（做了有没有起到作用），不看活干得好不好（那是每版速审）。审核端（DSH）只收集证据、指出可能的痛点，不提改法、不动东西。</p>
          <p className="inote">分两层：一层看这段时间的现状，一层回顾以前记过的痛点还在不在。不定时跑：台账有新记录时数一下，一个项目每 {fmtEvery(ov.每)} 到点一次。开了上面的「自动唤醒」，到点了工具自己在后台叫审核端；没开就提醒中台或干活的 agent。想现在查，点「现在查一次」或右上「复制自检指令」粘给 agent。</p>
          <p className="inote">还没做过台账自检。</p>
        </div> : !ov ? <div className="mempty">正在读取…</div> : <div className="rbody">
          <section className="rcol">
            {proj && <>
              <h3 className="rh">{proj.项目}：每条规矩历次执行度<b>{proj.次.length}</b></h3>
              <div className="autrend" style={{ gridTemplateColumns: `minmax(120px, 1fr) repeat(${Math.min(proj.次.length, 8)}, 34px)` }}>
                <span />{proj.次.slice(-8).map(x => <button key={x.id} className={`aucol${x.id === cur ? ' on' : ''}`} onClick={() => setCur(x.id)} title={shortTime(x.时间)}>{x.id.replace(/^A0*/, 'A')}</button>)}
                {rules.map(r => <React.Fragment key={r.n}><span className="aurule">{r.n}. {r.名}</span>{proj.次.slice(-8).map(x => <span key={x.id} className={`aucell d-${x.执行度[r.n] || '看不出'}`}>{MARK[x.执行度[r.n]] || '·'}</span>)}</React.Fragment>)}
              </div>
            </>}
            <h3 className="rh">自检记录<b>{ov.自检.length}</b></h3>
            <div className="xlist">{ov.自检.slice(0, 40).map(a => <button key={a.id} className={`xrow aurow${a.id === cur ? ' on' : ''}`} onClick={() => setCur(a.id)}>
              <span className="id">{a.id}</span><span className="xname">{a.项目}</span><span className="rhint">{shortTime(a.时间)} · {a.结论}{a.规矩.filter(r => r.痛点 && (r.痛点状态 || '待看') === '待看').length ? ` · 待看 ${a.规矩.filter(r => r.痛点 && (r.痛点状态 || '待看') === '待看').length}` : ''}</span>
            </button>)}</div>
            {ov.审核人.length > 0 && <><h3 className="rh">审核端的痛点你认了几成</h3>
              <div className="exvers">{ov.审核人.map(x => <div key={x.审核人} className="exver aurev"><b>{x.审核人}</b><span className="exsum"><span>认 {x.认}</span><span>不认 {x.不认}</span><span>待看 {x.待看}</span></span></div>)}</div></>}
          </section>

          <section className="rcol">
            {!info ? <div className="mempty">选一次自检</div> : <>
              <h3 className="rh">{info.id} · {info.项目}<b>{info.结论}</b><span className="vsp" /><button className="mini ghost" onClick={() => setRaw(v => !v)}>{raw ? '收起原文' : '看原文'}</button></h3>
              <p className="rhint">看的时间 {shortTime(info.窗口.从)} → {shortTime(info.窗口.到)} · 审核 {info.审核人}{info.模型 ? `（${info.模型}）` : ''} · {info.代录人} 代录{info.会话 ? ` · 会话 ${info.会话}` : ''}</p>
              {info.总结 && <p className="inote">{info.总结}</p>}
              {raw && <pre className="rpre">{info.原文文字 || '（原文读不到）'}</pre>}
              <div className="aurules">{info.规矩.map(r => <div key={r.n} className={`aurow2 d-${r.执行度}`}>
                <span className="aumark">{MARK[r.执行度] || '?'}</span>
                <div className="aubody">
                  <div><b>{r.n}. {r.名}</b><span className="rhint">　{r.执行度} · 效果 {r.效果}</span></div>
                  {r.证据 && <div className="exq">证据：{r.证据}</div>}
                  {r.说明 && <div className="rhint">{r.说明}</div>}
                  {r.痛点 && <div className="aupain"><span>痛点：{r.痛点}</span>
                    <span className="auact">{PAIN.map(st => <button key={st} className={`chip${r.痛点状态 === st ? ' on' : ''}`} onClick={() => mark(r.n, r.痛点状态 === st ? '待看' : st)} title={st === '认' ? '确实是个问题：维护工具时拿去改规矩或工具' : '不是问题（审核端看错了）'}>{st}</button>)}{(r.痛点状态 || '待看') === '待看' && <em>待看</em>}</span></div>}
                  {r.处理 && <div className="autriage"><b>{r.处理.状态}</b><span>{r.处理.处理人} · {r.处理.时间}{r.处理.问题 ? ` · ${r.处理.问题}` : ''}</span><p>{r.处理.说明}</p>{r.处理.验证 && <p>下次验证：{r.处理.验证}</p>}</div>}
                </div>
              </div>)}</div>
              {info.回顾.length > 0 && <><h3 className="rh">回顾旧痛点<b>{info.回顾.length}</b></h3>
                <div className="exprobs">{info.回顾.map(o => <div key={o.痛点} className={`exprob auold o-${o.结论}`}><span className="exk">{o.痛点} {o.结论}</span>{o.证据 && <div className="exq">{o.证据}</div>}{o.说明 && <div className="rhint">{o.说明}</div>}</div>)}</div></>}
            </>}
          </section>
        </div>}
      </div>
    </div>
  );
}
