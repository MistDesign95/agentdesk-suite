import React,{useEffect,useState} from 'react';
import {rpc} from './api.js';

function TuningSettings({scope}) {
  const [draft,setDraft]=useState(null),[open,setOpen]=useState(false),[busy,setBusy]=useState(false),[msg,setMsg]=useState('');
  const toggle=async()=>{
    if(open){setOpen(false);return;}
    setBusy(true);setMsg('');
    try {setDraft(await rpc('selfcheckPolicy',{scope}));setOpen(true);}
    catch(e){setMsg(e.message);}finally{setBusy(false);}
  };
  const save=async e=>{
    e.preventDefault();setBusy(true);
    try {setDraft(await rpc('selfcheckSavePolicy',{scope,settings:draft}));setMsg('已保存');setOpen(false);}
    catch(e){setMsg(e.message);}finally{setBusy(false);}
  };
  return <div className="auset"><button type="button" aria-expanded={open} disabled={busy} onClick={toggle}>{open?'收起设置':'自调教设置'}</button>
    {open&&draft&&<form className="auedit" onSubmit={save}>
      <label>累计{scope==='专家自检'?'同一专家的新经验':'新调配结果'}条数 <input type="number" required min="1" max="999" step="1" value={draft.条目数} onChange={e=>setDraft({...draft,条目数:e.target.value})}/></label>
      {Object.entries({自动唤起:'达到条目数后自动唤起 DSH 自审',唤起二审:'初审建议调教时自动唤起 Codex 二审',自动应用:'二审通过后直接开始自调教'}).map(([k,label])=><label key={k}><input type="checkbox" checked={draft[k]} onChange={e=>setDraft({...draft,[k]:e.target.checked})}/> {label}</label>)}
      <button type="submit" className="primary" disabled={busy}>保存设置</button></form>}
    {msg&&<span role="status">{msg}</span>}</div>;
}

export function ReviewScene({scope}) {
  const [view,setView]=useState(null),[err,setErr]=useState('');
  useEffect(()=>{
    let active=true,busy=false;
    const refresh=async()=>{if(busy)return;busy=true;try{const v=await rpc('selfcheckBatches',{scope});if(active){setView(v);setErr('');}}
      catch(e){if(active)setErr(e.message);}finally{busy=false;}};
    setView(null);refresh();const timer=setInterval(refresh,4000);
    return ()=>{active=false;clearInterval(timer);};
  },[scope]);
  const retry=id=>rpc('selfcheckRetry',{scope,id}).catch(e=>setErr(e.message));
  return <div className="checkscene">
    {scope!=='台账自检'&&<TuningSettings scope={scope} key={scope}/>}
    {err&&<p role="alert">{err}</p>}
    {view?.档案&&<details><summary>调配专家 · r{view.档案.修订}</summary>{Object.entries(view.档案.能力).map(([k,v])=><p key={k}><b>{k}</b>　{v.join('；')}</p>)}</details>}
    <h3>{scope==='台账自检'?'Codex 更新建议':'审理与调教记录'}</h3>
    {view && !view.批次.length && <p className="rhint">尚无达到阈值的批次。</p>}
    {view?.批次.map((b,i)=><details key={b.id} open={i===0||undefined}><summary>{b.对象} · {b.条数} 条 · {b.状态}</summary>
      <p>{b.id} · {new Date(b.创建).toLocaleString()}</p>
      {b.建议&&<p>{b.建议}</p>}{b.初审&&<p>DSH {b.初审.结论}　{b.初审.理由}</p>}{b.二审&&<p>Codex {b.二审.结论}　{b.二审.理由}</p>}
      {b.落实?.length>0&&<details><summary>建议落实记录（{b.落实.length} 项）</summary><ol>{b.落实.map(r=><li key={r.项}><b>{r.状态}</b>　{r.说明}</li>)}</ol></details>}
      {b.初审?.修改&&Object.entries(b.初审.修改).map(([k,v])=><p key={k}><b>{k}</b>　{v.join('；')}</p>)}
      {b.错误&&<p role="alert">{b.错误} {b.状态==='待重试'&&<button className="mini" onClick={()=>retry(b.id)}>重试本批</button>}</p>}
      {['待送二审','待应用'].includes(b.状态)&&<button className="mini" onClick={()=>rpc('selfcheckAdvance',{scope,id:b.id,action:b.状态==='待送二审'?'送二审':'应用'}).catch(e=>setErr(e.message))}>{b.状态==='待送二审'?'送 Codex 二审':'应用已通过方案'}</button>}
      {b.调配结果?.length>0 && <details><summary>查看这批调配结果</summary>{b.调配结果.map(r=><div key={r.项目+r.调度}><b>{r.项目} · {r.工作包} → {r.派给}</b>{r.结果.map(e=><p key={e.id}>{e.类型} · {e.原文}</p>)}</div>)}</details>}
      <small>来源　{b.来源.join('、')}</small>
    </details>)}
  </div>;
}
