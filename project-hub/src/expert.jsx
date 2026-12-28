import { ReviewScene } from './selfcheck.jsx';

import React, { useCallback, useEffect, useState } from 'react';
import { rpc, copyText } from './api.js';
import { Icon } from './glyphs.jsx';
import { shortTime } from './cards.jsx';

const STATUSES = ['试用', '在用', '停用'];
const STATUS_NOTE = { 试用: '新建的先试用，看几单再定', 在用: '认可，常用', 停用: '不再派活（档案和数据留着）' };

export function newExpertInstr(toolDir) {
  return `按 ${toolDir}\\PROTOCOL-专家.md 帮我匹配专家：（这里写项目和要做的活）。先 hub expert 查已有档案，有合适的优先复用。没有合适的且有明确专业方法、验收和使用价值，可建试用专家：若你是该项目登记中台，hub expert new 带 -p、--来源 R/W编号、--原因、--查重，并写完整边界、规矩、验收；否则先给我看草稿，我同意再建。不要扩大软件权限或直接改共享档案。派活用档案名并写 --依据，确认执行会话读到对应修订。`;
}
export function tuneInstr(name, toolDir) {
  return `调教专家「${name}」：先读 ${toolDir}\\PROTOCOL-专家.md 的「调教」一节，再 hub expert show "${name}"。只看干活情况和最近的问题（不读聊天记录、不读工程），提出档案怎么改：改哪一两处、依据是哪些包和版本。先给我看，我同意了你再 hub expert edit "${name}" … --原因 "依据：…" --用户同意 "我的原话" --by 你。`;
}

function Sum({ s }) {
  if (!s.包) return <span className="rhint">还没派过活</span>;
  const bits = [`${s.包} 个包（完成 ${s.完成}）`, s.返工 ? `返工 ${s.返工} 轮` : '没返工', (s.审核通过 || s.审核不通过) ? `审核项 过 ${s.审核通过} · 没过 ${s.审核不通过}` : '',
    s.打分 ? `质量 ${s.质量 ?? '—'} · 贴合 ${s.贴合 ?? '—'}（${s.打分} 版）` : '', s.算它的 ? `归因算它的 ${s.算它的}` : '', s.不算它的 ? `不算它的 ${s.不算它的}` : '', s.插手 ? `你插手 ${s.插手}` : '', s.申诉 ? `申诉 ${s.申诉}` : '', s.经验 ? `记经验 ${s.经验}（坑 ${s.坑}）` : ''].filter(Boolean);
  return <span className="exsum">{bits.map((b, i) => <span key={i}>{b}</span>)}</span>;
}

export function Experts({ toolDir, onClose, say }) {
  const [scene,setScene]=useState(false);
  const [list, setList] = useState(null);
  const [cur, setCur] = useState('');
  const [info, setInfo] = useState(null);
  const [err, setErr] = useState('');
  const [arm, setArm] = useState('');
  const [old, setOld] = useState(null);

  const loadList = useCallback(() => rpc('experts').then(r => { setList(r); setCur(c => (c && r.专家.some(x => x.名字 === c) ? c : (r.专家[0] && r.专家[0].名字) || '')); setErr(''); }).catch(e => setErr(e.message)), []);
  const load = useCallback(() => { if (!cur) { setInfo(null); return Promise.resolve(); } return rpc('expertInfo', { name: cur }).then(r => { setInfo(r); setErr(''); }).catch(e => setErr(e.message)); }, [cur]);
  useEffect(() => { loadList(); }, [loadList]);
  useEffect(() => { setOld(null); load(); const h = setInterval(() => { if (!document.hidden) load(); }, 15000); return () => clearInterval(h); }, [load]);
  useEffect(() => { const h = e => { if (e.key === 'Escape' && !e.target.closest('input, textarea, select')) onClose(); }; window.addEventListener('keydown', h); return () => window.removeEventListener('keydown', h); }, [onClose]);

  const setStatus = async st => {
    if (st === '停用' && arm !== st) { setArm(st); setTimeout(() => setArm(a => (a === st ? '' : a)), 3000); return; }
    setArm('');
    try { const r = await rpc('expertStatus', { name: cur, 状态: st }); say(r.same ? `本来就是${st}` : `「${cur}」现在${st}：${STATUS_NOTE[st]}`); await load(); await loadList(); } catch (e) { say(e.message, 'err'); }
  };
  const showOld = async v => {
    if (old && old.版 === v) return setOld(null);
    try { const r = await rpc('expertOld', { name: cur, 版: v }); setOld({ 版: v, text: r.text }); } catch (e) { say(e.message, 'err'); }
  };
  const copyNew = async () => { await copyText(newExpertInstr(toolDir)); say('已复制建专家的指令：粘给中台或任意 agent，把括号里换成要它做的活'); };
  const copyTune = async () => { await copyText(tuneInstr(cur, toolDir)); say('已复制调教指令：粘给中台或专门的调教会话'); };
  const open = () => rpc('expertOpen', { name: cur }).catch(e => say(e.message, 'err'));
  const xs = (list && list.专家) || [];

  return (
    <div className="ibg" onClick={onClose}>
      <div className="intake retro cross experts" role="dialog" aria-label="专家" onClick={e => e.stopPropagation()}>
        <header className="ihead">
          <h2>专家</h2><button className="btn" onClick={()=>setScene(!scene)}>{scene?'返回专家档案':'专家自检'}</button>
          <div className="xtabs" role="tablist" aria-label="专家">
            {xs.map(x => <button key={x.名字} role="tab" aria-selected={cur === x.名字} className={`${cur === x.名字 ? 'on' : ''}${x.状态 === '停用' ? ' exoff' : ''}`} onClick={() => {setCur(x.名字);setScene(false);}} title={`${x.状态} · 第 ${x.修订} 版 · ${x.执行端}`}>{x.名字}{x.问题数 ? <b>{x.问题数}</b> : null}</button>)}
          </div>
          <span className="vsp" />
          <button className="btn" onClick={copyNew} title="先匹配已有专家；登记中台可建立必要的试用档案，否则先给你看草稿"><Icon n="plus" size={14} />复制建专家指令</button>
          {info && <button className="btn" onClick={copyTune} title="让 agent 看这个专家的干活情况和最近的问题，提出档案怎么改（先给你看）"><Icon n="copy" size={14} />复制调教指令</button>}
          <button className="icon" onClick={onClose} aria-label="关闭"><Icon n="close" /></button>
        </header>
        {err && <div className="ierr rerr">{err}</div>}
        {scene?<ReviewScene scope="专家自检"/>:list && !xs.length ? <div className="xmk">
          <p className="inote">专家是一份档案：用哪个 agent 开会话、适合什么活、不做什么、用哪些技能、能动哪些软件、规矩、验收清单。包派给有档案的专家时，执行会话的接班阅读包里会带上档案，它照着当这个专家。它不给自己打分：派给它的包、版本上的检查、你的打分和归因，台账自己汇总，按档案版本分开算，是调教它的依据。干活时踩的坑、好用的做法、流程，它照常记成经验、挂上那个包，这里也一并看得到。</p>
          <p className="inote">还没有专家。点右上「复制建专家指令」粘给中台：它会先给你看草稿，你同意了才建。建档、改档都要你同意；试用 / 在用 / 停用只有你能在这里改。</p>
          {list.root && <p className="rhint">档案放在 {list.root}</p>}
        </div> : !info ? <div className="mempty">{list ? '' : '正在读取…'}</div> : <div className="rbody">
          <section className="rcol">
            <h3 className="rh">{info.名字}<b>第 {info.修订} 版</b><span className="vsp" /><button className="mini ghost" onClick={open} title={info.file}><Icon n="folder" size={12} />档案</button></h3>
            <div className="exstat" role="group" aria-label="状态">
              {STATUSES.map(st => <button key={st} className={`chip${info.状态 === st ? ' on' : ''}${arm === st ? ' danger-on' : ''}`} onClick={() => setStatus(st)} title={STATUS_NOTE[st]}>{arm === st ? '再点一次停用' : st}</button>)}
              <span className="rhint">{STATUS_NOTE[info.状态]}</span>
            </div>
            <dl className="exmeta">
              <dt>执行端</dt><dd>{info.执行端}{info.模型 ? `（${info.模型}）` : ''}</dd>
              <dt>适合</dt><dd>{info.适合}</dd>
              {info.不做 && <><dt>不做</dt><dd>{info.不做}</dd></>}
              <dt>技能</dt><dd>{info.技能查.length ? info.技能查.map(s => <span key={s.名} className={`extag${s.有 ? '' : ' miss'}`} title={s.有 ? s.path : '技能位置里没找到（可能是执行端自带的）'}>{s.名}</span>) : <span className="rhint">没写</span>}</dd>
              <dt>软件</dt><dd>{info.软件.length ? info.软件.map(s => <span key={s} className="extag">{s}</span>) : <span className="rhint">没写</span>}</dd>
            </dl>
            <h3 className="rh">规矩<b>{info.规矩.length}</b></h3>
            {info.规矩.length ? <ol className="exlist">{info.规矩.map((x, i) => <li key={i}>{x}</li>)}</ol> : <p className="rhint">没写</p>}
            <h3 className="rh">验收清单<b>{info.验收清单.length}</b></h3>
            {info.验收清单.length ? <ol className="exlist">{info.验收清单.map((x, i) => <li key={i}>{x}</li>)}</ol> : <p className="rhint">没写</p>}
            <h3 className="rh">修订<b>{info.修订表.length}</b></h3>
            <div className="exrevs">{[...info.修订表].reverse().map(r => <div key={r.版} className="exrev">
              <b>第 {r.版} 版</b><span className="rhint">{shortTime(r.时间)} · {r.by}</span>
              {r.版 !== info.修订 && info.历史.includes(r.版) && <button className="mini ghost" onClick={() => showOld(r.版)}>{old && old.版 === r.版 ? '收起' : '看原文'}</button>}
              <div className="exrevt">{r.文}</div>
              {old && old.版 === r.版 && <pre className="rpre">{old.text}</pre>}
            </div>)}</div>
          </section>

          <section className="rcol">
            <h3 className="rh">干活情况<b>{info.包.length}</b></h3>
            <p className="inote">从各项目台账汇总，不是它给自己打的分。按派活时用的档案版本分开算，改了档案看下一版有没有变好。「归因算它的」只算执行没做好、理解偏了。</p>
            {info.包.length > 0 && <div className="exvers">{info.按版.map(s => <div key={s.版} className="exver"><b>第 {s.版} 版</b><Sum s={s} /></div>)}</div>}
            {info.包.length > 0 && <div className="xlist">{info.包.slice(0, 30).map(r => <div key={r.root + r.包} className="xrow" title={r.root}>
              <span className="id">{r.包}</span><span className="xname">{r.标题}</span><span className="rhint">{r.项目} · {r.状态} · 第 {r.版} 版档案 · {r.版数} 版{r.返工 ? ` · 返工 ${r.返工}` : ''}{r.共 ? ` · 完成标准 ${r.过}/${r.共}` : ''}</span>
            </div>)}</div>}
            <h3 className="rh">最近的问题<b>{info.问题.length}</b></h3>
            {!info.问题.length && <p className="rhint">没有。审核没过的项、你标的执行方归因或低分、你插手、执行人申诉、执行会话提的档案意见会列在这里。</p>}
            <div className="exprobs">{info.问题.slice(0, 40).map((q, i) => <div key={i} className={`exprob k-${q.类}`}>
              <span className="exk">{q.类}</span><span className="rhint">{shortTime(q.时间)} · 第 {q.版} 版 · {q.在}</span>
              <div className="exq">{q.文}</div>
            </div>)}</div>
            <h3 className="rh">它记的经验<b>{info.经验.length}</b></h3>
            {!info.经验.length && <p className="rhint">没有。执行会话在派给它的包上记的坑、好用的做法、流程（hub exp 挂上那个包或版本）会列在这里；反复出现的，调教时可以写进规矩。</p>}
            <div className="exprobs">{info.经验.slice(0, 40).map(e => <div key={e.在 + e.id} className={`exprob exexp k-${e.类}`}>
              <span className="exk">{e.类}</span><span className="rhint">{e.id} · {shortTime(e.时间)} · 第 {e.版} 版 · {e.在}{e.软件.length ? ` · ${e.软件.join(',')}` : ''}</span>
              <div className="exq">{e.内容}</div>
            </div>)}</div>
          </section>
        </div>}
      </div>
    </div>
  );
}
