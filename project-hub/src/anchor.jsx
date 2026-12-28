import React,{useRef,useState} from 'react';
import {rpc,fileUrl} from './api.js';
import {getSection} from '../lib/fm.mjs';

const bytes=1024*1024;
function draftOf(card) {
  const value=card&&getSection(card.body,'目标');
  return value&&value!=='（这条线要做成什么）'?value:'';
}
function Pictures({root,items=[]}) {
  if(!items.length)return null;
  return <div className="goalpics">{items.map((img,i)=><figure key={i}>
    <a href={fileUrl(root,img.路径)} target="_blank" rel="noreferrer" aria-label={'查看原图 '+(img.图注||img.名称)}><img src={fileUrl(root,img.路径)} alt={img.图注||img.名称} loading="lazy"/></a>
    <figcaption>{img.图注||img.名称}</figcaption></figure>)}</div>;
}
function Content({root,g,empty}) {
  return <>{g?.结果&&<p className="goaltext">{g.结果}</p>}<Pictures root={root} items={g?.配图}/>{!g&&empty&&<p className="goalmute">{empty}</p>}</>;
}
function readImage(file) {
  return new Promise((resolve,reject)=>{const reader=new FileReader();
    reader.onload=()=>resolve({名称:file.name,图注:'',data:reader.result});
    reader.onerror=()=>reject(Error('读取图片失败，请重新选择'));
    reader.readAsDataURL(file);
  });
}
function Editor({root,base,initial,lineCard,pending,busy,act,close}) {
  const [line,setLine]=useState(initial),[decision,setDecision]=useState('沿用目标'),[why,setWhy]=useState('');
  const values=id=>id?(base?.执行线目标?.[id]||{结果:draftOf(lineCard)}):base;
  const [text,setText]=useState(values(initial)?.结果||''),[pictures,setPics]=useState(values(initial)?.配图||[]);
  const [error,setError]=useState(''),[reading,readBusy]=useState(false),lock=useRef(false);
  const editing=!pending||decision==='改变目标';
  const rev=base?.修订||0;
  function switchScope(id){setLine(id);setText(values(id)?.结果||'');setPics(values(id)?.配图||[]);setError('');}
  async function add(files) {
    if(lock.current||!files.length)return;
    lock.current=true;readBusy(true);setError('');
    try {
      if(pictures.length+files.length>12)throw Error('每个目标最多 12 张图');
      if(files.some(f=>!['image/png','image/jpeg','image/webp','image/gif'].includes(f.type)||f.size>12*bytes))throw Error('请选择 12 MB 以内的 PNG、JPEG、WebP 或 GIF');
      if(files.reduce((n,f)=>n+f.size,0)+pictures.reduce((n,p)=>n+(p.data?.length||0)*0.75,0)>42*bytes)throw Error('一次新增图片最多 42 MB，可分次保存');
      const more=await Promise.all(files.map(readImage));setPics(prev=>[...prev,...more]);
    }catch(e){setError(e.message);}finally{lock.current=false;readBusy(false);}
  }
  async function save(e) {
    e.preventDefault();if(reading)return;
    if(editing&&!text.trim()&&!pictures.length){setError('请填写结果或添加参考图');return;}
    const args={root,rev,why,line,...(editing?{text,pictures}:{}),...(pending?{id:pending.卡,fingerprint:pending.指纹,decision}:{})};
    if(await act(()=>rpc(pending?'goalDecide':'goalSet',args),'目标决定已保存'))close();
  }
  return <form className="goalform" onSubmit={save} onPaste={e=>{const files=Array.from(e.clipboardData.files);if(editing&&files.length){e.preventDefault();add(files);}}}>
    <strong>{pending?pending.卡+' · 目标是否发生了变化？':line?line+' '+lineCard?.fields.名称+' · 执行线目标':'项目总目标'}</strong>
    {pending&&<label>处理方式<select disabled={reading} value={decision} onChange={e=>setDecision(e.target.value)}>{['沿用目标','改变目标','搁置要求'].map(k=><option key={k}>{k}</option>)}</select></label>}
    {pending&&editing&&lineCard&&<label>修改范围<select disabled={reading} value={line} onChange={e=>switchScope(e.target.value)}><option value="">项目总目标</option><option value={lineCard.id}>{lineCard.id} {lineCard.fields.名称}</option></select></label>}
    {editing&&<><label>要做到的结果<textarea maxLength={2000} value={text} onChange={e=>setText(e.target.value)} placeholder={line?'这条执行线交付什么，怎样看出它达到了总目标的要求？':'项目完成时，你要看到、拿到或能验证什么？'}/></label>
      <label>参考图<input disabled={reading||busy} type="file" multiple accept="image/png,image/jpeg,image/webp,image/gif" onChange={e=>{const files=Array.from(e.target.files);e.target.value='';add(files);}}/></label>
      <small>可多选，也可粘贴图片。每个目标最多 12 张，每张不超过 12 MB。</small>
      {pictures.map((p,i)=><div className="goalpic-edit" key={i}><img src={p.data||fileUrl(root,p.路径)} alt={p.名称}/><label>图 {i+1} · {p.名称}<input value={p.图注} maxLength={600} placeholder="写下要对照的细节" onChange={e=>setPics(old=>old.map((item,j)=>j===i?{...item,图注:e.target.value}:item))}/></label><button type="button" className="mini" disabled={reading} onClick={()=>setPics(old=>old.filter((_,j)=>j!==i))}>移除</button></div>)}</>}
    {rev>0&&<label>决定的原因<input required maxLength={2000} value={why} onChange={e=>setWhy(e.target.value)}/></label>}
    {error&&<p role="alert">{error}</p>}
    <div><button className="primary" disabled={busy||reading}>{reading?'读取图片中…':'确认保存'}</button> <button type="button" className="mini" disabled={busy} onClick={close}>取消</button></div>
  </form>;
}
export function Anchor({data,act,busy,version='',embedded=false}) {
  const [edit,setEdit]=useState(null),[chosen,setChosen]=useState('');
  const model=data.锚点;if(!model)return null;
  const goal=model.目标.at(-1),rev=goal?.修订||0,readonly=data.sample,root=data.root;
  const lines=data.cards.filter(c=>c.type==='L').sort((a,b)=>a.id.localeCompare(b.id));
  const rows=model.审核.filter(r=>!version||r.版本===version).sort((a,b)=>b.版本.localeCompare(a.版本)||b.修订-a.修订);
  const versions=data.cards.filter(c=>c.type==='V').reverse(),selected=version||chosen||versions[0]?.id;
  const start=(line='',pending=null)=>setEdit({line,pending,base:goal,root});
  const active=edit?.root===root?edit:null;
  function editor(){return <Editor key={root+(active.pending?.卡||active.line||'总目标')} root={root} base={active.base} initial={active.line} lineCard={lines.find(l=>l.id===(active.pending?.执行线||active.line))} pending={active.pending} act={act} busy={busy} close={()=>setEdit(null)}/>;}
  const pending=model.关系.filter(r=>r.状态==='待用户确认');
  const content=<>
    <div className="goalbar">{!embedded&&<h2>项目总目标</h2>}{rev>0&&<small>r{rev} · 用户确认</small>}
      {!readonly&&!active&&<button className="mini" onClick={()=>start()}>{rev?'修改总目标':'设定总目标'}</button>}</div>
    <Content root={root} g={goal} empty="待确认项目最终要交付的结果。"/>
    {active&&!active.line&&!active.pending&&editor()}
    <h3 className="goalsubhead">执行线目标 <small>{lines.filter(l=>goal?.执行线目标?.[l.id]).length} / {lines.length} 已确认</small></h3>
    {!lines.length&&<p className="goalmute">创建执行线后，可在这里拆分总目标。</p>}
    <div className="goallines">{lines.map(l=>{const g=goal?.执行线目标?.[l.id],draft=draftOf(l);return <article key={l.id}><div className="goalbar"><strong>{l.id}　{l.fields.名称}</strong>
      {!readonly&&!!rev&&!active&&<button className="mini" onClick={()=>start(l.id)}>{g?'修改线目标':'设定线目标'}</button>}</div>
      <Content root={root} g={g} empty={draft?'待确认草稿 · '+draft:rev?'待拆分这条执行线要做到的结果。':'先确认项目总目标。'}/>
      {active?.line===l.id&&!active.pending&&editor()}</article>;})}</div>
    {pending.map(r=><div className="goalask" key={r.卡}><b>目标是否发生了变化？</b><p>{r.卡}　{r.请求||r.要求}</p><p>中台比对依据　{r.依据}</p>
      {!readonly&&!active&&<button className="mini" onClick={()=>start(lines.some(l=>l.id===r.执行线)?r.执行线:'',r)}>回应这项要求</button>}{active?.pending?.卡===r.卡&&editor()}</div>)}
    <details><summary>防偏移审核{rows.length?' · '+rows[0].版本+' '+(rows[0].结论||rows[0].状态):''}</summary>
      {rows.map(r=>{const past=model.目标[r.修订-1],sub=past?.执行线目标?.[r.执行线];return <div className="goalrow" key={r.版本+'-'+r.修订}><b>{r.版本} · r{r.修订}{r.首版补审?'（首次设定后补审）':''} · {r.结论||r.状态}</b>
        <details><summary>该次对照的图文目标</summary><strong>项目总目标</strong><Content root={root} g={past}/>{r.执行线&&<><strong>{r.执行线} {sub?.名称} · 执行线目标</strong><Content root={root} g={sub} empty="该修订尚未确认本线目标。"/></>}</details>
        {r.依据&&<p>总目标依据　{r.依据}</p>}{r.差距&&<p>距最终结果　{r.差距}</p>}
        {r.执行线结论&&<p><strong>{r.执行线} · {r.执行线结论}</strong><br/>{r.执行线依据}<br/>距本线结果　{r.执行线差距}</p>}
        {r.参考核对?.map(i=><p key={i.路径}><a href={fileUrl(root,i.路径)} target="_blank" rel="noreferrer">参考图 · {i.已看?'已查看':'未查看'}</a>　{i.观察}</p>)}
        {!!r.证据?.length&&<small>提交凭据　{r.证据.join('、')}</small>}{r.审核会话&&<small>独立审核会话　{r.审核会话}</small>}
        {r.错误&&<p role="alert">{r.错误}</p>}{r.状态==='待重试'&&!readonly&&<button className="mini" disabled={busy} onClick={()=>act(()=>rpc('goalReview',{root,id:r.版本,rev:r.修订}),'该次审核已重新排队')}>重试本次审核</button>}</div>;})}
      {!rows.length&&<p>{rev?'暂无该范围的审核回执。':'设定总目标后，每次版本提交都会独立审核。'}</p>}
      {!!model.未设目标提交.length&&<p>提交时尚无目标　{model.未设目标提交.join('、')}</p>}
      {!!rev&&!readonly&&versions.length>0&&<div>{!version&&<select aria-label="补审版本" value={selected} onChange={e=>setChosen(e.target.value)}>{versions.map(v=><option key={v.id} value={v.id}>{v.id} {v.fields.标题}</option>)}</select>} <button className="mini" disabled={busy||rows.some(r=>r.版本===selected&&r.修订===rev)} onClick={()=>act(()=>rpc('goalReview',{root,id:selected,rev}),'已按当前目标排队')}>按当前目标补审</button></div>}
    </details>
    {rev>1&&<details><summary>目标变更记录</summary>{model.目标.slice().reverse().map(g=>{const id=g.变更范围||'总目标';return <details key={g.修订}><summary>r{g.修订} · {id} · {g.时间} · {g.原因}</summary><strong>项目总目标</strong><Content root={root} g={g}/>{Object.entries(g.执行线目标||{}).map(([line,t])=><div key={line}><strong>{line}　{t.名称}</strong><Content root={root} g={t}/></div>)}</details>;})}</details>}
  </>;
  if(embedded)return <section className="goalbox embedded" aria-label="项目结果锚点">{content}</section>;
  const latest=rows[0];
  return <details className="goalbox goalfold">
    <summary><strong>项目目标与防偏移</strong>
      <small>{rev?'目标 r'+rev:'目标未设定'}</small>
      {latest&&<small>{latest.版本} {latest.结论||latest.状态}</small>}
      {!!pending.length&&<small className="goal-pending">{pending.length} 项目标变化待确认</small>}
    </summary>
    <div className="goalbody">{content}</div>
  </details>;
}
