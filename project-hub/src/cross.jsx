import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { rpc, copyText } from './api.js';
import { Icon } from './glyphs.jsx';
import { shortTime } from './cards.jsx';
import { CandList } from './retro.jsx';
import { PROJECT_STATUSES } from '../lib/schema.mjs';

const msTime = ms => { const d = new Date(ms); const z = n => String(n).padStart(2, '0'); return `${z(d.getMonth() + 1)}-${z(d.getDate())} ${z(d.getHours())}:${z(d.getMinutes())}`; };

export function crossInstr(info, toolDir) {
  const n = info.name;
  return `跨项目总结「${info.名称}」（${info.项目.filter(x => !x.移出).map(x => `${x.别名} ${x.名称}`).join('、')}）：先读 ${toolDir}\\PROTOCOL-收尾.md 的「跨项目总结」一节，然后 hub cross build "${n}" --by 你 生成素材 → 照着素材写${info.总结 ? '（在原来的上面更新）' : ''}总结.md → 先拿已有的全部 skill 和各项目提炼过的查重 → 只把这类项目的骨架、流程、路由（碰上什么情况走哪条路、去哪个 skill）和单个项目看不出的规律，用 hub skill propose … --类型 … --查重 … --主题 "${n}" 列成候选（依据写 P1:E002 这样的编号；单个坑、已经收进 skill 的不提）→ 告诉我去看板「跨项目总结」选去向。我选了的你再 hub skill write K001 --主题 "${n}" --by 你 写，写完 hub skill done。`;
}

export function Cross({ projects, toolDir, onClose, say, start = '' }) {
  const [themes, setThemes] = useState(null);
  const [cur, setCur] = useState(start);
  const [info, setInfo] = useState(null);
  const [err, setErr] = useState('');
  const [mk, setMk] = useState(null);
  const [addSel, setAddSel] = useState('');
  const [rmv, setRmv] = useState(null);

  const loadList = useCallback(() => rpc('crossList').then(ts => { setThemes(ts); setCur(c => c || (ts[0] && ts[0].name) || ''); if (!ts.length) setMk(m => m || { 名称: '', 说明: '', 项目: new Set() }); }).catch(e => setErr(e.message)), []);
  const load = useCallback(() => { if (!cur) { setInfo(null); return Promise.resolve(); } return rpc('crossInfo', { name: cur }).then(r => { setInfo(r); setErr(''); }).catch(e => setErr(e.message)); }, [cur]);
  useEffect(() => { loadList(); }, [loadList]);
  useEffect(() => { load(); const h = setInterval(() => { if (!document.hidden) load(); }, 10000); return () => clearInterval(h); }, [load]);
  useEffect(() => { const h = e => { if (e.key === 'Escape' && !e.target.closest('input, textarea, select')) onClose(); }; window.addEventListener('keydown', h); return () => window.removeEventListener('keydown', h); }, [onClose]);

  const real = useMemo(() => (projects || []).filter(p => !p.sample && !p.library), [projects]);
  const inTheme = new Set((info?.项目 || []).filter(x => !x.移出).map(x => x.文件夹));
  const create = async () => {
    if (!mk.名称.trim()) return say('先给主题起个名字', 'err');
    if (mk.项目.size < 2) return say('至少选两个项目', 'err');
    try { const r = await rpc('crossNew', { 名称: mk.名称.trim(), 说明: mk.说明.trim(), 项目: [...mk.项目] }); say(`建好了「${mk.名称.trim()}」`); setMk(null); await loadList(); setCur(r.name); } catch (e) { say(e.message, 'err'); }
  };
  const edit = async (args, okText) => { try { await rpc('crossEdit', { name: cur, ...args }); say(okText); await load(); await loadList(); } catch (e) { say(e.message, 'err'); } };
  const copyBuild = async () => { await copyText(crossInstr(info, toolDir)); say('已复制总结指令，粘给任意 agent（隔一段时间再总结一轮也用它）'); };
  const want = (info?.候选 || []).filter(c => c.状态 === '要');
  const copyWrite = async () => { await copyText(`跨项目总结「${info.名称}」的候选我选好去向了：${want.map(c => c.id).join('、')}。按 ${toolDir}\\PROTOCOL-收尾.md 写：hub skill write ${want[0]?.id || 'K001'} --主题 "${info.name}" --by 你（每个候选各一次），写完 hub skill done。`); say('已复制写 skill 的指令，粘给 agent'); };
  const open = which => rpc('crossOpen', { name: cur, which }).catch(e => say(e.message, 'err'));

  const cands = (info?.候选 || []).filter(c => c.状态 !== '撤回');
  const byStatus = st => real.filter(p => p.status === st);

  return (
    <div className="ibg" onClick={onClose}>
      <div className="intake retro cross" role="dialog" aria-label="跨项目总结" onClick={e => e.stopPropagation()}>
        <header className="ihead">
          <h2>跨项目总结</h2>
          <div className="xtabs" role="tablist" aria-label="主题">
            {(themes || []).map(t => <button key={t.name} role="tab" aria-selected={cur === t.name && !mk} className={cur === t.name && !mk ? 'on' : ''} onClick={() => { setMk(null); setCur(t.name); }} title={`${t.项目数} 个项目${t.轮次 ? `，总结过 ${t.轮次} 轮` : ''}`}>{t.名称}{t.待选 ? <b>{t.待选}</b> : null}</button>)}
            <button className={`xnew${mk ? ' on' : ''}`} onClick={() => setMk({ 名称: '', 说明: '', 项目: new Set() })}><Icon n="plus" size={12} />新主题</button>
          </div>
          <span className="vsp" />
          {info && !mk && <button className="btn" onClick={copyBuild} title="让 agent 汇总这几个项目的复盘、决定、经验、提炼过的 skill，写一页总结，先查重，再列出这一类活的骨架、流程、路由候选"><Icon n="copy" size={14} />复制总结指令</button>}
          <button className="icon" onClick={onClose} aria-label="关闭"><Icon n="close" /></button>
        </header>
        {err && <div className="ierr rerr">{err}</div>}
        {mk ? <div className="xmk">
          <p className="inote">把几个流程相近的项目放在一起（比如三四个三维项目），让 agent 一起看它们的复盘、经验和坑，提炼出这一类项目通用的 skill。以后做完新的同类项目，加进来再总结一轮。</p>
          <label className="f"><span>主题</span><input autoFocus value={mk.名称} onChange={e => setMk({ ...mk, 名称: e.target.value })} placeholder="比如：三维项目流程" /></label>
          <label className="f"><span>说明</span><input value={mk.说明} onChange={e => setMk({ ...mk, 说明: e.target.value })} placeholder="可选：这一类项目是什么样的，比如 C4D + Octane 出镜头、AE 合成交付" /></label>
          <div className="xpick">
            {PROJECT_STATUSES.map(st => byStatus(st).length > 0 && <div key={st} className="xpg"><div className="xpgh">{st}</div>
              {byStatus(st).map(p => <label key={p.folder} className="tog fline"><input type="checkbox" checked={mk.项目.has(p.folder)} onChange={() => { const n = new Set(mk.项目); n.has(p.folder) ? n.delete(p.folder) : n.add(p.folder); setMk({ ...mk, 项目: n }); }} />{p.name}<em className="fdim">{shortTime(p.updated)}</em></label>)}
            </div>)}
          </div>
          <div className="mbtns">{(themes || []).length > 0 && <button className="ghostbtn" onClick={() => setMk(null)}>取消</button>}<button className="primary" onClick={create} disabled={!mk.名称.trim() || mk.项目.size < 2}>建主题（{mk.项目.size} 个项目）</button></div>
        </div> : !info ? <div className="mempty">{themes && !themes.length ? '' : '正在读取…'}</div> : <div className="rbody">
          <section className="rcol">
            <h3 className="rh">{info.名称}<b>{info.项目.filter(x => !x.移出).length}</b><span className="vsp" /><button className="mini ghost" onClick={() => open('文件夹')} title={info.文件夹}><Icon n="folder" size={12} />文件夹</button></h3>
            {info.说明 && <p className="inote">{info.说明}</p>}
            <div className="xlist">
              {info.项目.filter(x => !x.移出).map(x => <div key={x.别名} className="xrow">
                <span className="id">{x.别名}</span><span className="xname">{x.名称}</span>
                <span className="rhint">{x.在 ? `${x.状态 || '进行中'}${x.复盘 ? ' · 有复盘' : ' · 还没写复盘'}` : '找不到了（改名或删了？）'}</span>
                <span className="vsp" />
                <button className={`mini ghost${rmv === x.别名 ? ' danger-on' : ''}`} onClick={() => { if (rmv !== x.别名) { setRmv(x.别名); setTimeout(() => setRmv(r => (r === x.别名 ? null : r)), 3000); return; } setRmv(null); edit({ 减: [x.别名] }, `${x.名称} 移出了（以前的依据还查得到）`); }} title="移出这个主题（项目本身不动）">{rmv === x.别名 ? '再点一次移出' : '移出'}</button>
              </div>)}
            </div>
            <div className="xadd">
              <select value={addSel} onChange={e => setAddSel(e.target.value)} aria-label="加一个项目"><option value="">加一个项目…</option>
                {PROJECT_STATUSES.map(st => <optgroup key={st} label={st}>{byStatus(st).filter(p => !inTheme.has(p.folder)).map(p => <option key={p.folder} value={p.folder}>{p.name}</option>)}</optgroup>)}
              </select>
              <button className="mini" disabled={!addSel} onClick={() => { const f = addSel; setAddSel(''); edit({ 加: [f] }, '加进来了：下一轮总结会把它算进去'); }}>加进来</button>
            </div>
            {info.项目.some(x => x.在 && !x.移出 && !x.复盘) && <p className="rhint">没写复盘的项目也能总结（靠经验和坑），先在那个项目跑一遍收尾会更好。</p>}

            <h3 className="rh">轮次<b>{info.轮次.length}</b></h3>
            {!info.轮次.length && <p className="inote">还没总结过。点右上「复制总结指令」粘给 agent：它会把这几个项目的复盘、决定、经验、提炼过的 skill 压成一页素材，写一页总结，先和已有的 skill 查重，再列出这一类活的骨架、流程、路由候选。</p>}
            {info.轮次.length > 0 && <div className="xrounds">{[...info.轮次].reverse().map(r => <div key={r.n} className="xround"><b>第 {r.n} 轮</b><span>{shortTime(r.时间)}</span><span className="rhint">{(r.项目 || []).join('、')} · {r.by}</span></div>)}
              <p className="rhint">隔一段时间（做完新的同类项目、或者这几个项目又有了新经验）再点「复制总结指令」，就是新的一轮：上一轮之后新增的会标出来，总结在原来的上面更新。</p></div>}

            <h3 className="rh">总结</h3>
            {info.总结 ? <div className="rretro">
              <div className="isrc"><span className="rhint">{msTime(info.总结.时间)} 更新</span><span className="vsp" /><button className="mini ghost" onClick={() => open('总结')}><Icon n="open" size={12} />打开</button></div>
              <pre className="rpre">{info.总结.text}</pre>
            </div> : <p className="inote">还没写。{info.素材 ? <button className="mini ghost" onClick={() => open('素材')}>看工具汇总的素材</button> : null}</p>}
          </section>

          <section className="rcol">
            <h3 className="rh">skill 候选<b>{cands.length}</b></h3>
            {!info.技能位置 && <div className="iwarn rwarn">这台电脑还没定 skill 放在哪：在任意项目的「经验 · 收尾」里设。</div>}
            {!cands.length && <p className="inote">还没有候选。总结一轮之后，agent 会把这一类项目的决策 skill 列在这里：骨架（怎么拆线和阶段）、流程（环节顺序和交接检查）、路由（碰上什么情况走哪条路、去哪个 skill，也包括给窄 skill 补触发词）、几个项目放一起才看得出的规律。每个都标了查重：最像的已有 skill 是谁、差在哪。你来选去向。</p>}
            {cands.length > 0 && <p className="inote">每个候选选一个去向，和项目收尾一样。依据里的 P1、P2 是左边的项目。</p>}
            {want.length > 0 && <div className="rwant">{want.length} 个选好了，等 agent 写<button className="mini" onClick={copyWrite}><Icon n="copy" size={12} />复制写的指令</button></div>}
            <CandList cands={cands} umbs={info.总skill || []} cross onOpen={c => rpc('crossOpen', { name: cur, which: 'skill', id: c.id }).catch(e => say(e.message, 'err'))}
              onPick={async (c, v, u) => { try { await rpc('crossPick', { name: cur, id: c.id, pick: v, 伞: u }); await load(); await loadList(); return true; } catch (e) { say(e.message, 'err'); return false; } }} />
          </section>
        </div>}
      </div>
    </div>
  );
}
