import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { rpc, copyText } from './api.js';
import { Icon } from './glyphs.jsx';
import { shortTime } from './cards.jsx';
import { EXP_KINDS, EXP_KIND_NOTE } from '../lib/schema.mjs';

const DEST_NAME = { skill: '独立 skill', 并入: '并进总 skill', 案例: '存成案例' };
const DEST_NOTE = {
  skill: '每个 agent 每次开工都会看到它的说明。适合哪个项目都用得上、或者别的项目也碰上过的做法；窄的多了 agent 会挑错',
  并入: '同一类活里的一种做法，写成「总 skill」里的一页参考：总 skill 只占一个位置，碰上这类活才翻到这一页',
  案例: '只在这个项目碰上过的窄做法，留在项目里、不进 skill 列表。以后 agent 碰上类似情况用 hub find 搜得到；再碰上一次就该升级',
};
const SCOPE_NOTE = { 通用: '哪个项目都用得上', 领域: '某一类活会反复用', 专项: '很窄，碰上类似情况才用得上' };

const KIND_NOTE = { 骨架: '这类项目拆几条线、几个阶段、每段交什么', 流程: '环节顺序、进出检查点，做法指向窄 skill', 路由: '碰上什么情况走哪条路、去哪个 skill；也包括给窄 skill 补触发词', 规律: '几个项目放在一起才看得出的' };
const destLabel = c => (c.改进 ? `补进 ${c.改进}` : `${DEST_NAME[c.去向] || DEST_NAME.skill}${c.去向 === '并入' && c.伞 ? `「${c.伞}」` : ''}`);

const msTime = ms => { const d = new Date(ms); const z = n => String(n).padStart(2, '0'); return `${z(d.getMonth() + 1)}-${z(d.getDate())} ${z(d.getHours())}:${z(d.getMinutes())}`; };

const ST_NOTE = { 待勾选: '等你选', 要: '你选好了，等 agent 写', 不要: '你选了不要', 在写: 'agent 在写', 已写: '写好了', 撤回: 'agent 撤回了' };

export function retroInstr(data) {
  const toolDir = data.toolDir || '';
  return `项目「${data.project.fields.名称}」收尾，提炼 skill。先读 ${toolDir}\\PROTOCOL-收尾.md，然后：hub retro -p "${data.folder}" 生成复盘素材 → 照着写一页复盘到 _hub\\收尾\\复盘.md → 把以后还能照着做的做法用 hub skill propose 列成候选（写清依据编号、范围和建议去向：通用的做成独立 skill，和已有的重复写 --改进；同一类活里的窄做法 --并入 总 skill；只在这个项目碰上过的 --去向 案例）→ 告诉我去看板「经验 · 收尾」选去向。我选了的你再 hub skill write 写，写完 hub skill done。`;
}

export function Retro({ data, onClose, say, onChanged, onFocusCard, startCard = '' }) {
  const root = data.root;
  const [info, setInfo] = useState(null);
  const [err, setErr] = useState('');
  const [text, setText] = useState('');
  const [kind, setKind] = useState('好用');
  const [card, setCard] = useState(startCard);
  const [filter, setFilter] = useState('');
  const [busy, setBusy] = useState(false);
  const [del, setDel] = useState(null);
  const [loc, setLoc] = useState(null);
  const [fq, setFq] = useState(''); const [found, setFound] = useState(null);
  const search = async () => { if (!fq.trim()) return setFound(null); try { setFound(await rpc('find', { q: fq })); } catch (e) { say(e.message, 'err'); } };

  const load = useCallback(() => rpc('retro', { root }).then(r => { setInfo(r); setErr(''); }).catch(e => setErr(e.message)), [root]);
  useEffect(() => { load(); const h = setInterval(() => { if (!document.hidden) load(); }, 10000); return () => clearInterval(h); }, [load]);
  useEffect(() => { const h = e => { if (e.key === 'Escape' && !e.target.closest('input, textarea, select')) onClose(); }; window.addEventListener('keydown', h); return () => window.removeEventListener('keydown', h); }, [onClose]);

  const cards = useMemo(() => data.cards.filter(c => ['V', 'R', 'D', 'W', 'H', 'L'].includes(c.type)).sort((a, b) => String(b.fields.更新 || '').localeCompare(String(a.fields.更新 || ''))).slice(0, 60), [data.cards]);
  const title = id => { const c = data.cards.find(x => x.id === id); return c ? (c.fields.标题 || c.fields.名称 || '') : ''; };

  const add = async () => {
    if (!text.trim()) return say('先写一句', 'err');
    setBusy(true);
    try { const r = await rpc('expAdd', { root, 内容: text, 类: kind, 卡: card }); const w = (r.warnings || [])[0]; say(w ? `${r.entry.id} 已记下。注意：${w}` : `${r.entry.id} 已记下`, w ? 'err' : 'ok'); setText(''); await load(); onChanged && onChanged(); }
    catch (e) { say(e.message, 'err'); } finally { setBusy(false); }
  };
  const remove = async e => {
    if (del !== e.id) { setDel(e.id); setTimeout(() => setDel(d => (d === e.id ? null : d)), 3000); return; }
    try { await rpc('expDelete', { root, id: e.id }); say(`${e.id} 已删`); setDel(null); await load(); onChanged && onChanged(); } catch (er) { say(er.message, 'err'); }
  };
  const saveLoc = async () => {
    try { const r = await rpc('skillsSet', { path: loc.path, rules: loc.rules }); say(r.技能位置 ? `skill 放在：${r.技能位置}` : '已清空 skill 位置'); setLoc(null); await load(); } catch (e) { say(e.message, 'err'); }
  };
  const pickDir = async () => { try { const r = await rpc('pickFolder', { title: '选一个放 skill 的文件夹（多个 agent 共用就选约定的共享位置）' }); if (r.path) setLoc(l => ({ ...l, path: r.path })); } catch (e) { say(e.message, 'err'); } };
  const copyRetro = async () => { await copyText(retroInstr(data)); say('已复制收尾指令，粘给任意 agent（做到一半想总结也能用）'); };
  const want = (info?.候选 || []).filter(c => c.状态 === '要');
  const copyWrite = async () => {
    await copyText(`项目「${data.project.fields.名称}」的候选我选好去向了：${want.map(c => `${c.id}（${destLabel(c)}）`).join('、')}。按 ${data.toolDir}\\PROTOCOL-收尾.md 写：hub skill write ${want[0]?.id || 'K001'} -p "${data.folder}" --by 你（每个候选各一次），写完 hub skill done。`);
    say('已复制写 skill 的指令，粘给 agent');
  };

  const exps = info?.经验 || [];
  const shown = filter ? exps.filter(e => e.类 === filter) : exps;
  const cands = (info?.候选 || []).filter(c => c.状态 !== '撤回');
  const gone = (info?.候选 || []).filter(c => c.状态 === '撤回');
  return (
    <div className="ibg" onClick={onClose}>
      <div className="intake retro" role="dialog" aria-label="经验与收尾" onClick={e => e.stopPropagation()}>
        <header className="ihead">
          <h2>经验 · 收尾</h2>
          <span className="ipath">{data.folder}\_hub\经验.md</span>
          <span className="vsp" />
          <button className="btn" onClick={copyRetro} title="让 agent 汇总复盘素材、写复盘、列出能写成 skill 的候选"><Icon n="copy" size={14} />复制收尾指令</button>
          <button className="icon" onClick={onClose} aria-label="关闭"><Icon n="close" /></button>
        </header>
        {err && <div className="ierr rerr">{err}</div>}
        {!info && !err && <div className="mempty">正在读取…</div>}
        {info && <div className="rbody">
          <section className="rcol">
            <h3 className="rh">经验<b>{exps.length}</b></h3>
            <p className="inote">做的过程中随手记一句：什么做法好用、哪里踩了坑、哪几步以后还会照着做。agent 干活时也会记。新会话开工时会看到最近的坑；收尾时从这里提炼 skill。</p>
            {!data.sample && <div className="radd">
              <div className="isrc">{EXP_KINDS.map(k => <button key={k} className={`ichip k-${k}${kind === k ? ' on' : ''}`} onClick={() => setKind(k)} title={EXP_KIND_NOTE[k]}>{k}</button>)}<span className="rhint">{EXP_KIND_NOTE[kind]}</span></div>
              <textarea className="rtext" rows={2} value={text} onChange={e => setText(e.target.value)} placeholder={kind === '坑' ? '比如：AE 收集文件不带字体，打包后要重新打开检查' : kind === '流程' ? '比如：Spine 循环导出：先固定画布 → 导 60fps PNG → 检查首尾帧' : '比如：渲染前关掉运动模糊预览，快一倍'}
                onKeyDown={e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); add(); } }} aria-label="经验内容" />
              <div className="isrc">
                <label className="rcardsel"><span>挂到卡</span><select value={card} onChange={e => setCard(e.target.value)}><option value="">不挂</option>{cards.map(c => <option key={c.id} value={c.id}>{c.id} {(c.fields.标题 || c.fields.名称 || '').slice(0, 24)}</option>)}</select></label>
                <span className="vsp" /><span className="rhint">Ctrl+Enter</span>
                <button className="primary" disabled={busy || !text.trim()} onClick={add}>记下</button>
              </div>
            </div>}
            <div className="isrc rfilter">
              {['', ...EXP_KINDS].map(k => <button key={k || 'all'} className={`ichip${filter === k ? ' on' : ''}`} onClick={() => setFilter(k)}>{k || '全部'}{k ? <b>{exps.filter(e => e.类 === k).length}</b> : null}</button>)}
            </div>
            <div className="rlist">
              {!shown.length && <div className="iempty">{exps.length ? '这一类还没有' : '还没记过。想到就记一句，不用整理。'}</div>}
              {[...shown].reverse().map(e => (
                <div key={e.id} className="rexp">
                  <span className={`rk k-${e.类}`}>{e.类}</span>
                  <div className="rmain">
                    <div className="rtxt">{e.内容}</div>
                    <div className="rmeta"><span className="id">{e.id}</span> · {e.by} · {shortTime(e.时间)}{e.软件.length ? ` · ${e.软件.join(',')}` : ''}
                      {e.卡.map(id => <button key={id} className="rref" onClick={() => onFocusCard(id)} title={title(id)}>{id}</button>)}</div>
                  </div>
                  {!data.sample && <button className={`mini ghost${del === e.id ? ' danger-on' : ''}`} onClick={() => remove(e)} title="删掉这条（记错了的）">{del === e.id ? '再点一次删除' : '×'}</button>}
                </div>
              ))}
            </div>
            {info.交班坑.length > 0 && <details className="rpits">
              <summary>交班卡里写的坑（{info.交班坑.length}）· 收尾时会一起汇总</summary>
              {[...info.交班坑].reverse().map((h, i) => <div key={i} className="rpit"><button className="rref" onClick={() => onFocusCard(h.id)}>{h.id}</button>{h.内容}<span className="rmeta"> · {h.by} · {shortTime(h.时间)}</span></div>)}
            </details>}
          </section>

          <section className="rcol">
            <h3 className="rh">skill 放在</h3>
            {loc ? <div className="rloc">
              <div className="setrow"><input value={loc.path} onChange={e => setLoc(l => ({ ...l, path: e.target.value }))} placeholder="放 skill 的文件夹（完整路径）" aria-label="skill 位置" />{data.toolDir && /^[A-Za-z]:/.test(data.toolDir) && <button className="btn" onClick={pickDir}><Icon n="folder" size={14} />选择…</button>}</div>
              <div className="setrow"><input value={loc.rules} onChange={e => setLoc(l => ({ ...l, rules: e.target.value }))} placeholder="可不填：写 skill 前要读的规矩文件（完整路径，比如团队约定的 .md）" aria-label="规矩文件" /></div>
              <p className="fnote">多个 agent 共用 skill 的话，填大家约定的共享位置；只给一个 agent 用，就填它放 skill 的文件夹。规矩文件：写 skill 时 agent 会先读它（登记、命名、改别人的 skill 怎么办）。这个设置只存在这台电脑上。</p>
              <div className="mbtns"><button className="ghostbtn" onClick={() => setLoc(null)}>取消</button><button className="primary" onClick={saveLoc}>保存</button></div>
            </div> : info.技能位置 ? <div className="rlocrow">
              <button className="linkish" onClick={() => rpc('skillsOpen').catch(e => say(e.message, 'err'))} title="打开文件夹"><Icon n="folder" size={13} />{info.技能位置}</button>
              <span className="rhint">已有 {info.已有skill} 个</span>
              <button className="linkish change" onClick={() => setLoc({ path: info.技能位置, rules: info.技能规矩 || '' })}>更改</button>
            </div> : <div className="iwarn rwarn">还没定 skill 放在哪。agent 写 skill 前要知道放哪：多个 agent 共用就填约定的共享位置。<button className="mini" onClick={() => setLoc({ path: '', rules: '' })}>设置</button></div>}
            {!loc && info.技能规矩 && <div className="rhint">写之前读：{info.技能规矩}</div>}

            <h3 className="rh">skill 候选<b>{cands.length}</b></h3>
            {!cands.length && <p className="inote">还没有候选。项目做完（或做到一半想总结）时，点上面「复制收尾指令」粘给 agent：它会汇总经验、交班的坑、决定和返工情况，写一页复盘，把以后还能照着做的做法列成候选放到这里，你来选去向。</p>}
            {cands.length > 0 && <p className="inote">每个候选选一个去向。<b>独立 skill</b> 每个 agent 开工都会看到，留给常用的；很窄的做法<b>并进总 skill</b>当一页参考，或者<b>存成案例</b>（不进 skill 列表，以后搜得到）。虚线框是 agent 的建议。</p>}
            {want.length > 0 && <div className="rwant">{want.length} 个选好了，等 agent 写<button className="mini" onClick={copyWrite}><Icon n="copy" size={12} />复制写的指令</button></div>}
            <CandList cands={cands} umbs={info.总skill || []} readOnly={data.sample} onOpen={c => rpc('skillOpen', { root, id: c.id }).catch(e => say(e.message, 'err'))}
              onPick={async (c, v, u) => { try { await rpc('skillPick', { root, id: c.id, pick: v, 伞: u }); await load(); onChanged && onChanged(); return true; } catch (e) { say(e.message, 'err'); return false; } }} />
            {gone.length > 0 && <div className="rhint">撤回的：{gone.map(c => `${c.id} ${c.标题}`).join('、')}</div>}
            {(info.案例 || []).length > 0 && <div className="rhint">这个项目存的案例：{info.案例.map(k => `${k.id} ${k.标题}`).join('；')}</div>}

            <h3 className="rh">搜以前的项目</h3>
            <div className="rfind"><input value={fq} onChange={e => setFq(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') search(); }} placeholder="几个词，比如：AE 相机 胶片偏移" aria-label="搜以前的项目" /><button className="mini" onClick={search}>搜</button></div>
            {found && <div className="rfound">
              {!found.length && <div className="rhint">没搜到。换几个词试试（软件名、现象、报错里的字）。</div>}
              {found.slice(0, 12).map((h, i) => <div key={i} className="rhit">
                <span className={`rk rk-${h.类.split('·')[0]}`}>{h.类}</span>
                <div className="rmain"><div className="rtxt">{h.项目 ? <b>{h.项目} </b> : null}{h.编号}{h.标题 && h.类 !== '复盘' ? `「${h.标题}」` : ''}</div><div className="rmeta">{h.摘录}</div></div>
                {/\.md$/i.test(h.位置 || '') && <button className="mini ghost" onClick={() => rpc('fileOpen', { file: h.位置 }).catch(e => say(e.message, 'err'))} title={h.位置}><Icon n="open" size={12} /></button>}
              </div>)}
              <div className="rhint">agent 也能搜：hub find 关键词。经验、交班的坑、存的案例、复盘都在里面，归档的项目也算。</div>
            </div>}

            <h3 className="rh">复盘</h3>
            {info.复盘 ? <div className="rretro">
              <div className="isrc"><span className="rhint">{msTime(info.复盘.时间)} 更新</span><span className="vsp" /><button className="mini ghost" onClick={() => rpc('retroOpen', { root, which: '复盘' }).catch(e => say(e.message, 'err'))}><Icon n="open" size={12} />打开</button></div>
              <pre className="rpre">{info.复盘.text}</pre>
            </div> : <p className="inote">还没写。收尾指令会让 agent 写一页：做成了什么、哪里顺、哪里来回改了几次和为什么、下次怎么做。{info.素材 ? <button className="mini ghost" onClick={() => rpc('retroOpen', { root, which: '素材' }).catch(e => say(e.message, 'err'))}>看工具汇总的素材</button> : null}</p>}
          </section>
        </div>}
      </div>
    </div>
  );
}

export function CandList({ cands, umbs = [], readOnly = false, onPick, onOpen, cross = false }) {
  const [umb, setUmb] = useState(null);
  const pick = async (c, v, u = '') => { const same = v === '不要' ? c.状态 === '不要' : (c.状态 === '要' && c.去向 === v && (!u || u === c.伞)); const ok = await onPick(c, same ? '待勾选' : v, u); if (ok !== false) setUmb(null); };
  return <>
            <datalist id="rumbs">{umbs.map(k => <option key={k.name} value={k.name}>{k.页} 页参考</option>)}</datalist>
            {cands.map(c => (
              <div key={c.id} className={`ibatch rcand s-${c.状态}`}>
                <div className="ibrow">
                  <span className="id">{c.id}</span><span className="ititle">{c.标题}</span><code className="rname">{c.名称}</code>
                  {!['要', '不要', '待勾选'].includes(c.状态) && <span className={`istat s-${c.状态}`} title={ST_NOTE[c.状态]}>{c.状态}{['在写', '已写'].includes(c.状态) ? ` · ${destLabel(c)}` : ''}</span>}
                  <span className="vsp" />
                  {c.路径 && <button className="mini ghost" onClick={() => onOpen(c)}><Icon n="folder" size={12} />打开</button>}
                </div>
                <div className="rtags">
                  {c.类型 && <span className="rkind" title={KIND_NOTE[c.类型] || ''}>{c.类型}</span>}
                  {c.范围 && <span className={`rscope sc-${c.范围}`} title={SCOPE_NOTE[c.范围]}>{c.范围}</span>}
                  {c.复用 && c.复用.跨项目 && <span className="rreuse has" title="依据来自几个项目">来自 {c.复用.项目数} 个项目</span>}
                  {c.复用 && !c.复用.跨项目 && <span className={`rreuse${c.复用.项目数 ? ' has' : ''}`} title={c.复用.例子.map(x => `${x.项目} ${x.id}［${x.类}］${x.内容}`).join('\n') || '在别的项目的经验、交班、案例、候选里没找到相近的'}>{c.复用.项目数 ? `别的项目出现过 ${c.复用.项目数} 个` : '别的项目没出现过'}</span>}
                  {c.状态 === '待勾选' && <span className="rhint">agent 建议：{destLabel(c)}</span>}
                </div>
                <div className="rdesc">{c.说明}</div>
                {c.查重 && <div className="rdup" title={(c.相近 || []).map(x => `${x.名称}  ${x.相似}（${x.来自}）`).join('\n') || ''}><b>查重</b>{c.查重}{c.相近 && c.相近.length ? <span className="rnear">　工具算的最像：{c.相近.slice(0, 3).map(x => x.名称).join('、')}</span> : null}</div>}
                {['待勾选', '要', '不要'].includes(c.状态) && !readOnly && <div className="rpick4" role="group" aria-label={`${c.id} 的去向`}>
                  {(c.改进 ? ['skill'] : c.类型 ? ['skill', '并入'] : ['skill', '并入', '案例']).map(v => {
                    const on = c.状态 === '要' && c.去向 === v; const sug = c.状态 === '待勾选' && c.去向 === v;
                    return <button key={v} className={`ichip${on ? ' on yes' : ''}${sug ? ' sug' : ''}`} title={DEST_NOTE[v]}
                      onClick={() => (v === '并入' && !on ? setUmb({ id: c.id, v: c.伞 || '' }) : pick(c, v))}>{v === 'skill' && c.改进 ? `补进 ${c.改进}` : DEST_NAME[v]}{v === '并入' && c.伞 ? `「${c.伞}」` : ''}</button>;
                  })}
                  <button className={`ichip${c.状态 === '不要' ? ' on no' : ''}`} onClick={() => pick(c, '不要')}>不要</button>
                </div>}
                {umb && umb.id === c.id && <div className="rumb">
                  <span>并进哪个总 skill</span>
                  <input autoFocus list="rumbs" value={umb.v} onChange={e => setUmb({ ...umb, v: e.target.value.trim() })} placeholder="英文名，比如 example-workflow" aria-label="总 skill 名"
                    onKeyDown={e => { if (e.key === 'Enter' && umb.v) pick(c, '并入', umb.v); if (e.key === 'Escape') setUmb(null); }} />
                  <button className="mini" disabled={!umb.v} onClick={() => pick(c, '并入', umb.v)}>确定</button><button className="mini ghost" onClick={() => setUmb(null)}>取消</button>
                  <div className="rhint">{umbs.length ? `已有的总 skill：${umbs.map(k => k.name).join('、')}。` : ''}没有合适的就起一个这一类活的名字（小写字母、数字、连字符），写的时候会新建。</div>
                </div>}
                {c.改进 && <div className="rhint">在已有的 skill「{c.改进}」上改进（写之前会备份原件）</div>}
                {c.已有同名 && <div className="iwarn">skill 位置里已经有同名的「{c.名称}」：让 agent 换个名字，或改成在它上面改进</div>}
                <details className="rsrc"><summary>依据 {[].concat(c.来源 || []).join('、')} · {c.提出} 提 · {shortTime(c.时间)}</summary>
                  {(c.依据 || []).map((l, i) => <div key={i} className="rsl">{l.replace(/^- /, '')}</div>)}
                </details>
              </div>
            ))}
  </>;
}
