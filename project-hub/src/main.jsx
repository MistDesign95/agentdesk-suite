import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { rpc, copyText, store } from './api.js';
import { Panel } from './panel.jsx';
import { Viewer } from './viewer.jsx';
import { LibraryView } from './library.jsx';
import { Retro, retroInstr } from './retro.jsx';
import { Cross } from './cross.jsx';
import { Experts } from './expert.jsx';
import { Audits } from './audit.jsx';
import { Migrate } from './migrate.jsx';
import { ShotBoard } from './shot-board.jsx';
import { Routing } from './routing.jsx';
import { Glyph, Icon } from './glyphs.jsx';
import { shortTime, peopleOf } from './cards.jsx';
import { PROJECT_STATUSES, PROJECT_STATUS_NOTE, normProjectStatus, LINE_STATUSES } from '../lib/schema.mjs';
import { Help } from './help.jsx';
import { Feedback } from './feedback.jsx';

function App() {
  const [plist, setPlist] = useState(null);
  const [root, setRoot] = useState(store.get('hub.root', null));
  const activeRoot = useRef(root);
  activeRoot.current = root;
  const [data, setData] = useState(null);
  const [err, setErr] = useState('');
  const [sel, setSel] = useState(null);
  const [toast, setToast] = useState(null);
  const [modal, setModal] = useState(null);
  const [menu, setMenu] = useState(null);
  const [pconf, setPconf] = useState('');
  const [rev, setRev] = useState(0);

  const [theme, setTheme] = useState(() => store.get('hub.theme', 'dark') === 'light' ? 'light' : 'dark');
  useEffect(() => { document.documentElement.dataset.theme = theme; store.set('hub.theme', theme); }, [theme]);
  const [helpOn, setHelpOn] = useState(false);
  useEffect(() => { const k = e => { if (e.key === 'F1') { e.preventDefault(); setHelpOn(true); } }; window.addEventListener('keydown', k); return () => window.removeEventListener('keydown', k); }, []);
  const [busy, setBusy] = useState(false);
  const [viewer, setViewer] = useState(null);
  const [ptab, setPtabRaw] = useState(store.get('hub.ptab', '进行中'));
  const setPtab = t => { setPtabRaw(t); store.set('hub.ptab', t); };
  const [pq, setPq] = useState('');
  const [toolsOpen, setToolsOpen] = useState(() => store.get('hub.studioToolsOpen', false));
  const toggleTools = () => setToolsOpen(v => { store.set('hub.studioToolsOpen', !v); return !v; });
  const [fbOn, setFbOn] = useState(null);
  const [migOn, setMigOn] = useState(false);
  const [crossOn, setCrossOn] = useState(false);
  const [expOn, setExpOn] = useState(false);
  const [routingOn, setRoutingOn] = useState(false);
  const [notice,setNotice]=useState(''),[seen,setSeen]=useState(()=>store.get('hub.seenAuditAdvice',''));
  const seeAdvice=useCallback(()=>{if(notice){store.set('hub.seenAuditAdvice',notice);setSeen(notice);}},[notice]);
  useEffect(()=>{let active=true;
    const refresh=()=>rpc('selfcheckNotice').then(r=>{if(active)setNotice(r.最新);}).catch(()=>{});
    refresh();const timer=setInterval(()=>{if(!document.hidden)refresh();},30000);
    return ()=>{active=false;clearInterval(timer);};
  },[]);
  const [audOn, setAudOn] = useState(false);
  const [retroOn, setRetroOn] = useState(null);

  useEffect(() => { store.set('hub.mode', '按镜头'); }, []);

  const say = useCallback((text, kind = 'ok') => { setToast({ text, kind, t: Date.now() }); }, []);

  useEffect(() => {
    const keep = e => (e.target.closest && e.target.closest('input, textarea, select, [contenteditable="true"]')) || String(window.getSelection() || '').trim();
    const menu = e => { if (!keep(e)) e.preventDefault(); };
    const down = e => { if (e.button === 2 && !keep(e)) e.preventDefault(); };
    document.addEventListener('contextmenu', menu, true); document.addEventListener('mousedown', down, true); document.addEventListener('pointerdown', down, true);
    return () => { document.removeEventListener('contextmenu', menu, true); document.removeEventListener('mousedown', down, true); document.removeEventListener('pointerdown', down, true); };
  }, []);
  useEffect(() => { if (!toast) return; const h = setTimeout(() => setToast(null), toast.kind === 'err' ? 6000 : 2600); return () => clearTimeout(h); }, [toast]);

  const loadList = useCallback(async () => { try { const l = await rpc('projects'); setPlist(l); return l; } catch (e) { setErr(e.message); } }, []);

  const sigRef = useRef({ root: '', sig: '' });
  const load = useCallback(async (r = root, { scan = false } = {}) => {
    if (!r) return;
    const get = async force => {
      const since = !force && sigRef.current.root === r ? sigRef.current.sig : '';
      const d = await rpc('project', { root: r, since });
      if (!d.same && activeRoot.current === r) { sigRef.current = { root: r, sig: d.sig || '' }; setData(d); }
    };
    try {
      await get(false); setErr('');
      if (scan) {
        const s = await rpc('scan', { root: r });
        if (s && !s.skipped) await get(false);
      }
    } catch (e) { setErr(e.message); }
  }, [root]);

  useEffect(() => {
    loadList().then(l => {
      if (!l) return;
      const ok = l.projects.find(p => p.root === root);
      if (ok) { if (!ok.sample) setPtab(ok.status); return; }
      if (l.library && l.library.root === root) return;
      const first = l.projects.find(p => !p.sample && p.status === '进行中') || l.projects.find(p => !p.sample) || l.projects[0];
      setRoot(first?.root || null); if (first && !first.sample) setPtab(first.status);
    });
  }, []);
  useEffect(() => { if (root) { store.set('hub.root', root); setSel(null); setFbOn(null); setRetroOn(null); setMigOn(false); load(root, { scan: true }); } }, [root]);
  useEffect(() => {
    const a = setInterval(() => { if (!document.hidden) load(root); }, 20000);
    const b = setInterval(() => { if (!document.hidden) load(root, { scan: true }); }, 180000);
    const f = () => load(root, { scan: true });
    window.addEventListener('focus', f);
    return () => { clearInterval(a); clearInterval(b); window.removeEventListener('focus', f); };
  }, [root, load]);

  useEffect(() => {
    if (!data) return;
    import('./thumbs.js').then(m => m.fillPreviews(data, () => { setRev(x => x + 1); load(root); }));
  }, [data && data.cards.length, data && data.root]);

  const byId = useMemo(() => Object.fromEntries((data?.cards || []).map(c => [c.id, c])), [data]);
  const lines = useMemo(() => (data?.cards || []).filter(c => c.type === 'L'), [data]);

  const act = async (fn, okText) => {
    setBusy(true);
    try { const r = await fn(); if (okText) say(typeof okText === 'function' ? okText(r) : okText); await load(root); return r; }
    catch (e) { say(e.message, 'err'); } finally { setBusy(false); }
  };

  const copyHandoff = async id => { const r = await rpc('handoff', { root, id }); await copyText(r.text); say('接班口令已复制，粘给新会话就行'); };
  const copyBrief = async id => { const r = await rpc('brief', { root, id, full: true }); await copyText(r.text); say(byId[id]?.type === 'W' ? '完整交接包已复制（给读不到本机文件的对话用）' : `${id} 的完整内容已复制（给读不到本机文件的对话用）`); };
  const copyReview = async id => { try { const r = await rpc('review', { root, id }); await copyText(r.text); say(`${id} 的审核口令已复制：粘给另一个会话（最好是另一家的模型），它会照工具生成的审核单查`); } catch (e) { say(e.message, 'err'); } };
  const copyPointer = async id => { try { const r = await rpc('pointer', { root, id }); await copyText(r.text); say(`已复制指向 ${id} 的指令：粘给 agent，再接着说要它做什么`); } catch (e) { say(e.message, 'err'); } };
  const saveCard = (id, fields, sections) => act(async () => { const r = await rpc('update', { root, id, fields, sections }); (r.warnings || []).forEach(w => say(w, 'err')); return r; }, r => r && r.info ? `已保存。${r.info}` : '已保存');
  const mediaFor = c => {
    const A = v => (Array.isArray(v) ? v : v ? [v] : []);
    const m = [...A(c.fields.小样), ...A(c.fields.文件)].filter(f => /\.(mp4|m4v|mov|webm|png|jpe?g|webp|gif|bmp)$/i.test(f));
    return m.length ? m : (c.fields.预览 ? [c.fields.预览] : []);
  };
  const openViewer = (id, opts = {}) => {
    const c = byId[id]; if (!c || c.type !== 'V') return;
    const media = mediaFor(c);
    if (!media.length) return say('这个版本没有图片或视频可看', 'err');
    setSel(id); setViewer({ id, media, ...opts });
  };
  const toolDir = data?.toolDir || '';
  const libInstr = data ? {
    整理通用素材库: `通用素材库的临时存储区有东西要整理。先读 ${data.root}\\分类手册.md 和 ${toolDir}\\PROTOCOL-到货.md，然后：hub intake -p 通用素材库 看清单 → 每批 hub intake plan J00x -p 通用素材库 出初稿 → 按分类手册挑对小类、把包名改成「来源_包名」 → hub intake check J00x -p 通用素材库 --by 你。自检通过就入库；有冲突或拿不准的归类，在交活回复说明。入库后给每个包做说明和预览：hub lib todo 看是哪几个 → hub lib prep "<包>" → 做预览拼图、写包里的 AGENT-README.md → hub lib done "<包>"（原素材不改名、不挪）。`,
    每月体检: `给通用素材库做一次体检（只报告，不动文件）：按 ${data.root}\\分类手册.md 第 5 节，列出「其他」里能归到具体小类的包、没有授权说明的包、散落在分类目录里的文件、空文件夹、名字或内容相同的包、临时存储区里压了很久的东西。被项目用着的包（.库\\使用.json）标出来，不能挪。`,
  } : {};
  const instr = data ? {
    继续做: `继续做项目「${data.project.fields.名称}」。先读 ${toolDir}\\PROTOCOL.md，再按里面「开工」一节读 ${data.root}\\_hub\\项目.md。`,
    交班: `准备交班：按 ${toolDir}\\PROTOCOL.md 第 3 节「交班」做——一般是轻交班（刚出版本就在版本卡写下一步，没有就 hub next 写进工作包或需求的进度）；有进程还在跑、改了没登记的东西、要换人或换软件接手、有坑要留下时，才写交班卡 hub handoff。然后把接班口令发给我。`,
    整理备份: `项目「${data.project.fields.名称}」里有同名多版本的工程备份：运行 hub tidy -p "${data.folder}" 列给我看，我确认后再执行。`,
    打包终版: `项目「${data.project.fields.名称}」要打包终版。先读 ${toolDir}\\PROTOCOL-收尾.md「打包终版」，然后：hub final plan -p "${data.folder}" --by 你 出打包方案初稿 → 按每个工程的格式、文件、引用情况整理、改方案（第一目标是包在别的电脑打开不缺东西、能渲染）→ 把方案给我看，我确认了再打包 → 打包后 hub final check 检查、在软件里从包里打开每个工程看一遍 → 写好说明.md，用 hub project-status 已归档 提建议。`,
    记项目反馈: () => rpc('fbCopy', { root: data.root, kind: 'add' }).then(r => r.text),
    ...((data.反馈 && data.反馈.rounds.length) ? { 项目反馈总结: `项目「${data.project.fields.名称}」要做项目反馈总结（需求偏移等）：先读 ${toolDir}\\PROTOCOL-收尾.md「项目反馈总结」，hub fb summary -p "${data.folder}" 出统计，照它写 ${data.root}\\_hub\\收尾\\项目反馈总结.md：最初要什么 → 最后成了什么、哪几轮转了方向、反复提的是哪些，结论后面带待办编号，只写有依据的。写完给我看。` } : {}),
    项目收尾: retroInstr(data),
    修工具: `台账工具要修：先读 ${toolDir}\\README.md，处理 ${toolDir}\\.local\\问题\\ 里「待修」的问题卡。`,
  } : {};

  const pgroups = Object.fromEntries(PROJECT_STATUSES.map(st => [st, []]));
  for (const p of plist?.projects || []) if (!p.sample) (pgroups[p.status] || pgroups.进行中).push(p);
  const pcount = PROJECT_STATUSES.reduce((n, st) => n + pgroups[st].length, 0);
  const pshown = pq.trim()
    ? (plist?.projects || []).filter(p => !p.sample && `${p.name} ${p.folder}`.toLowerCase().includes(pq.trim().toLowerCase()))
    : pgroups[ptab] || [];

  const RISKY = ['已完成', '已归档'];
  const setPStatus = (st, pst, sug, { why = '', sure = false } = {}) => {
    if (RISKY.includes(st) && st !== pst && !sure) { setPconf(st); setMenu('pstat'); return Promise.resolve(null); }
    return act(() => rpc('projectStatus', { root, status: st, why }), () => (st === pst && sug ? '没采纳建议' : `项目已移到「${st}」分类${RISKY.includes(st) ? '。移错了点上面的「回到…」改回去' : ''}`))
      .then(r => { setMenu(null); setPconf(''); if (r) { loadList(); if (st !== pst) setPtab(st); } return r; });
  };
  const moveBack = p => act(() => rpc('projectStatus', { root: p.root, status: '进行中', why: '左栏移回' }), `「${p.name}」移回了「进行中」`).then(r => { if (r) { loadList(); setPtab('进行中'); setRoot(p.root); } });

  if (!plist) return <div className="splash">{err ? `连不上本地服务：${err}` : '正在打开…'}</div>;
  if (plist.needSetup) return <div className="splash"><Setup first onDone={async () => { const l = await loadList(); const f = l?.projects.find(p => !p.sample) || l?.projects[0]; setRoot(f?.root || null); }} say={say} /></div>;

  const cur = data && data.root === root ? data : null;
  const isLib = !!(cur && plist.library && cur.root === plist.library.root);
  const selCard = cur && sel ? byId[sel] : null;
  const occ = cur?.occupancy || {};
  const spineJobs = Object.values(occ).filter(row => row.mode === 'cli');
  const bridgeJobs = Object.entries(occ).filter(([, row]) => row.mode === 'bridge').map(([k, row]) => ({ ...row, sw: k.split('/')[0] }));
  const useEditor = sw => {
    let file;
    if (sw === 'Spine') {
      file = window.prompt('当前 .spine 工程路径（可填项目相对路径；尚未打开工程可留空）', occ.Spine?.target || '');
      if (file === null) return;
    }
    act(() => rpc('occupy', { sw, root, file }), sw + ' 已标记为你在用');
  };

  return (
    <div className={`app${selCard ? ' with-panel' : ''}`} onClick={() => menu && setMenu(null)}>
      <aside className="side">
        <div className="brand"><Logo /><span>视觉工作室</span></div>
        <div className="sidehead"><span>协作项目</span><button className="mini" onClick={() => setModal({ k: 'project' })}><Icon n="plus" size={12} />新建</button></div>
        <div className="ptabs" role="tablist" aria-label="项目分类">
          {PROJECT_STATUSES.map(st => <button key={st} role="tab" aria-selected={ptab === st && !pq} className={ptab === st && !pq ? 'on' : ''} onClick={() => { setPtab(st); setPq(''); }} title={PROJECT_STATUS_NOTE[st]}>{st}<b>{pgroups[st].length}</b></button>)}
        </div>
        {pcount > 6 && <div className="pfind"><input value={pq} onChange={e => setPq(e.target.value)} placeholder="找项目（全部分类里找）" aria-label="找项目" />{pq && <button className="mini ghost" onClick={() => setPq('')} aria-label="清空">×</button>}</div>}
        <nav className="plist">
          {pshown.map(p => (
            <div key={p.root} className="pwrap">
              <button className={`pitem${p.root === root ? ' on' : ''}`} onClick={() => setRoot(p.root)}>
                <span className="pname">{p.name}</span>
                <span className="pmeta">{pq ? `${p.status} · ` : ''}{shortTime(p.updated)}{p.建议 && <em className="psug"> · 有建议：{p.建议}</em>}</span>
              </button>
              {p.status !== '进行中' && <button className="mini pback" onClick={e => { e.stopPropagation(); moveBack(p); }} title={`把「${p.name}」移回「进行中」（只是分类，文件不动）`}>移回进行中</button>}
            </div>
          ))}
          {!pshown.length && <div className="empty-s">{pq ? '没找到' : pcount ? `没有「${ptab}」的项目` : '还没有协作项目'}</div>}
          {!pq && ptab === '进行中' && plist.projects.filter(p => p.sample).map(p => (
            <button key={p.root} className={`pitem sample${p.root === root ? ' on' : ''}`} onClick={() => setRoot(p.root)}>
              <span className="pname">{p.name}</span>
              <span className="pmeta">示例 · 只读</span>
            </button>
          ))}
        </nav>
        <section className="studio-tools" aria-label="工作室工具">
          <button className="studio-tools-toggle" onClick={toggleTools} aria-expanded={toolsOpen} aria-controls="studio-tools-links" title={toolsOpen ? '收起工作室工具' : '展开素材库、总结、专家和自检'}>
            <span className={`tools-chevron${toolsOpen ? ' open' : ''}`}><Icon n="chev" size={12} /></span>
            <span>工作室工具</span>
            {!toolsOpen && plist.library?.root === root && <span className="tools-current">素材库</span>}
            {!toolsOpen && !!notice && seen!==notice && <span className="pbadge">新建议</span>}{!toolsOpen && !!plist.自检待看 && <span className="pbadge">{plist.自检待看} 待看</span>}
          </button>
          <div id="studio-tools-links" hidden={!toolsOpen}>
        {plist.library && <button className={`pitem libitem${plist.library.root === root ? ' on' : ''}`} onClick={() => setRoot(plist.library.root)} title={`多个项目共用的第三方素材 · ${plist.library.root}`}>
          <span className="pname"><Icon n="folder" size={13} />通用素材库</span>
        </button>}
        {plist.projects.filter(p => !p.sample).length >= 2 && <button className="pitem libitem crossitem" onClick={() => setCrossOn(true)} title="几个同类项目一起提炼通用的 skill">
          <span className="pname"><Icon n="bulb" size={13} />跨项目总结</span>
        </button>}
        {plist.root && <button className="pitem libitem crossitem" onClick={() => setExpOn(true)} title="专家档案：派给它的活带上它的规矩、技能；干活情况各项目汇总">
          <span className="pname"><Icon n="bot" size={13} />专家</span>
        </button>}
        {plist.root && <button className="pitem libitem crossitem" onClick={() => setAudOn(true)} title="台账自检：规矩守没守、有没有用（不看活）">
          <span className="pname"><Icon n="flag" size={13} />台账自检{plist.更新建议>0 && <b className="pbadge">{plist.更新建议} 份建议</b>}{plist.自检待看 ? <b className="pbadge">{plist.自检待看}</b> : null}</span>
        </button>}
          </div>
        </section>
        {plist.others.length > 0 && (
          <details className="others">
            <summary>没接入的文件夹（{plist.others.length}）</summary>
            {plist.others.map(o => <div key={o.root} className="oitem"><span>{o.name}</span><button className="mini" onClick={() => act(() => rpc('adopt', { folder: o.name }), r => r.tidy ? `已接入，发现 ${r.tidy} 组旧备份可以整理` : '已接入').then(r => { loadList(); if (r) { setPq(''); setPtab('进行中'); setRoot(r.root); } })}>接入</button></div>)}
          </details>
        )}
        {(plist.deleted || []).length > 0 && (
          <details className="others">
            <summary>已删除的台账（{plist.deleted.length}）</summary>
            <div className="mnote dnote">项目文件都还在原处；这里是删掉的台账，可以恢复。确定不要了：<button className="linkish inline" onClick={() => act(() => rpc('deletedOpen'))}>打开存放位置</button>，自己删掉才释放空间。</div>
            {plist.deleted.map(d => <div key={d.id} className="oitem" title={`${d.原位置}｜${d.删除} 删除｜${fmtBytes(d.大小)}`}><span>{d.名称}<em className="dmeta">{shortTime(d.删除)} · {fmtBytes(d.大小)}</em></span>
              {d.可恢复 ? <button className="mini" onClick={() => act(() => rpc('deletedRestore', { id: d.id }), r => `已恢复「${r.名称}」`).then(r => { loadList(); if (r) { setPq(''); setRoot(r.root); } })}>恢复</button> : <span className="dwhy" title={d.为什么不能}>不能恢复</span>}</div>)}
          </details>
        )}
        <div className="sidefoot">
          <div className="rootrow"><button className="linkish" onClick={() => act(() => rpc('openCollab'))} title={`打开 ${plist.root}`}><Icon n="folder" size={13} />{plist.root}</button><button className="linkish change" onClick={() => setModal({ k: 'setup' })} title="换一个放协作项目的文件夹">更改</button></div>
          <button className="linkish" onClick={() => setModal({ k: 'tool' })}><Icon n="more" size={13} />工具版本与回退</button>
          <div className="themerow"><Icon n={theme === 'light' ? 'sun' : 'moon'} size={13} /><span>外观</span>
            <span className="seg" role="radiogroup" aria-label="外观">{[['dark', '黑'], ['light', '白']].map(([t, k]) => <button key={t} role="radio" aria-checked={theme === t} className={theme === t ? 'on' : ''} onClick={() => setTheme(t)}>{k}</button>)}</span>
          </div>
        </div>
      </aside>

      <main className="main">
        {cur ? (<>
          <header className="top">
            <div className="ptitle2">
              <h1>{cur.project.fields.名称}</h1>
              <span className="spec">{isLib ? cur.root : cur.project.fields.规格 || '没写规格'}</span>
              {!cur.sample && !isLib && (() => {
                const pst = normProjectStatus(cur.project.fields.状态); const sug = normProjectStatus(cur.project.fields.建议, '');
                return (
                  <Pop className={`pstat st${PROJECT_STATUSES.indexOf(pst)}`} label={<>{pst}{sug && <span className="dot amber" title={`有建议：${sug}`} />}<Icon n="chev" size={12} /></>} open={menu === 'pstat'} onToggle={() => { setPconf(''); setMenu(menu === 'pstat' ? null : 'pstat'); }}>
                    {pconf ? <div className="pconf" role="alertdialog" aria-label={`确认移到${pconf}`}>
                      <div className="pconft">把「{cur.project.fields.名称}」移到「{pconf}」？</div>
                      <ul><li>只是换个分类，项目里的文件一个都不动</li><li>之后左边要点「{pconf}」才看得到它；agent 没有你明确要求就只看不改</li><li>移错了随时能改回来</li></ul>
                      <div className="vbtns"><button className="mini" onClick={() => setPStatus(pconf, pst, sug, { sure: true })}>确认移到「{pconf}」</button><button className="mini ghost" onClick={() => setPconf('')}>取消</button></div>
                    </div> : <>
                    {sug && <div className="mnote psugbox">agent 建议把这个项目改成「{sug}」<span className="vbtns"><button className="mini" onClick={() => setPStatus(sug, pst, sug)}>采纳</button><button className="mini ghost" onClick={() => setPStatus(pst, pst, sug)}>不采纳</button></span></div>}
                    {PROJECT_STATUSES.map(st => <button key={st} className="mitem" disabled={st === pst} onClick={() => setPStatus(st, pst, sug)}><span className="mt">{st}{st === pst ? '（现在）' : ''}</span><span className="why">{PROJECT_STATUS_NOTE[st]}</span></button>)}
                    <div className="mnote">只是分类，不移动任何文件。已完成、已归档的项目 agent 不会主动去改；移到这两类前会再问你一次。</div>
                    {(cur.状态记录 || []).length > 0 && <div className="plog"><div className="plogh">改过的记录（点「回到」改回去）</div>
                      {cur.状态记录.slice(0, 5).map((x, i) => <div key={i} className="plogi"><span className="plogt">{x.时间.slice(5)}</span><span className="plogs">{x.从} → {x.到}</span>{x.从 !== pst && <button className="mini ghost" onClick={() => setPStatus(x.从, pst, sug, { why: `回到 ${x.时间} 之前的状态` })}>回到「{x.从}」</button>}</div>)}
                    </div>}
                    </>}
                  </Pop>
                );
              })()}
              {!cur.sample && !isLib && cur.中台 && (() => {
                const h = cur.中台;
                return (
                  <Pop className={`phq${h.中台 ? ' has' : ''}`} title="中台与旧工作包记录" label={<>{h.中台 ? `中台 · ${h.中台}` : '中台'}<Icon n="chev" size={12} /></>} open={menu === 'phq'} onToggle={() => setMenu(menu === 'phq' ? null : 'phq')}>
                    <div className="hqbox">
                      <div className="hqh">{h.中台 ? <>中台：<b>{h.中台}</b></> : <>未登记旧工作包中台</>}</div>
                      <div className="mnote">镜头制由你分派和验收，中台只记账。旧工作包可在下方查调度记录。</div>
                      <button className="mitem" onClick={() => { setMenu(null); setRoutingOn(true); }}><span className="mt">调度记录</span></button>
                    </div>
                  </Pop>
                );
              })()}
              {!isLib && <Pop className="pmore" title="项目管理" label={<Icon n="more" size={15} />} open={menu === 'pmore'} onToggle={() => setMenu(menu === 'pmore' ? null : 'pmore')}>
                {cur.sample ? <>
                  <div className="mnote">示例项目只能看。</div>
                  <button className="mitem" onClick={() => { setMenu(null); act(() => rpc('sampleShow', { show: false }), '已隐藏示例项目（左下「更改」里可以再打开）').then(async () => { const l = await loadList(); const f = l?.projects.find(p => !p.sample); setRoot(f?.root || null); }); }}><span className="mt">隐藏示例项目</span></button>
                </> : <>
                  <button className="mitem" onClick={() => { setMenu(null); setModal({ k: 'rename' }); }}><span className="mt">重命名…</span></button>
                  <button className="mitem" onClick={() => { setMenu(null); act(() => rpc('openFolder', { root })); }}><span className="mt">打开项目文件夹</span></button>
                  <button className="mitem" onClick={() => { setMenu(null); setMigOn(true); }}><span className="mt">迁入 / 整理工程…</span><span className="why">从旧目录搬进来、整理交接包</span></button>
                  <button className="mitem danger-item" onClick={() => { setMenu(null); setModal({ k: 'delete' }); }}><span className="mt">从台账删除…</span><span className="why">项目文件不动</span></button>
                </>}
              </Pop>}
            </div>
            <div className="chips">
              {!isLib && (() => { const o = cur.反馈 || {}; const n = o.没完成 || 0; const ask = (o.待你看 || []).length; const plan = (o.待整理 || []).length;
                return <button className={`chip2 fbchip${n || plan ? ' has' : ''}${ask ? ' ask' : ''}`} onClick={() => setFbOn({ round: '' })} title={`项目反馈待办：甲方的反馈按轮记下原话，整理成待办，你勾完成${n ? `。还没完成 ${n} 条` : ''}${ask ? `，${ask} 条改好了等你看` : ''}${plan ? `；${plan} 轮有原话还没整理` : ''}`}><Icon n="chat" size={13} /><span className="cl">反馈待办</span>{n ? <b>{n}</b> : null}{ask ? <span className="dot amber" /> : null}</button>; })()}
            </div>
            <div className="tools">
              {!isLib && <Pop className="btn" title="新建需求、决定或执行线" label={<><Icon n="plus" size={15} /><span className="bl">新建</span></>} open={menu === 'new'} onToggle={() => setMenu(menu === 'new' ? null : 'new')} disabled={cur.sample}>
                <button className="mitem" onClick={() => { setModal({ k: 'R' }); setMenu(null); }}><Glyph type="R" />需求</button>
                <button className="mitem" onClick={() => { setModal({ k: 'D' }); setMenu(null); }}><Glyph type="D" />决定</button>
                <button className="mitem" onClick={() => { setModal({ k: 'line' }); setMenu(null); }}><span className="lc" />执行线</button>
              </Pop>}
              <Pop className="btn morebtn" title="更多项目操作" label={<><Icon n="more" size={15} />更多{cur.收尾?.待勾选 > 0 || (cur.迁移 && cur.迁移.状态 !== '完成') ? <span className="dot amber" /> : null}</>} open={menu === 'more'} onToggle={() => setMenu(menu === 'more' ? null : 'more')}>
                <div className="menu-label">项目工具</div>
                {!isLib && <button className="mitem" onClick={() => { setMenu(null); setRetroOn({ card: '' }); }}><Icon n="bulb" size={14} /><span className="mt">经验与收尾</span><span className="why">{cur.收尾?.待勾选 ? `${cur.收尾.待勾选} 待看` : `${(cur.经验 || []).length} 条经验`}</span></button>}
                {cur.迁移 && <button className="mitem" onClick={() => { setMenu(null); setMigOn(true); }}><Icon n="folder" size={14} /><span className="mt">迁入 / 整理工程</span><span className="why">{cur.迁移.状态 === '已搬动' ? (cur.迁移.干净 ? '可以完成' : '待重新链接') : cur.迁移.状态}</span></button>}
                <button className="mitem" onClick={() => { setMenu(null); act(() => rpc('scan', { root, force: true }), r => r.卡?.length ? `发现 ${r.卡.length} 处没登记的改动` : '已刷新'); }} disabled={busy}><Icon n="refresh" size={14} /><span className="mt">扫描并刷新</span></button>
                {isLib && <><button className="mitem" onClick={() => { setMenu(null); act(() => rpc('openRel', { root, rel: '' })); }}><Icon n="folder" size={14} />打开素材库文件夹</button><button className="mitem" onClick={() => { setMenu(null); act(() => rpc('open', { root, rel: '分类手册.md' })); }}><Icon n="open" size={14} />分类手册</button></>}
                <details className="menu-details"><summary><Icon n="copy" size={14} />复制指令</summary><div>
                  {Object.entries(isLib ? libInstr : instr).map(([k, v]) => (k !== '整理备份' || cur.tidy > 0) && <button key={k} className="mitem" onClick={async () => { try { await copyText(typeof v === 'function' ? await v() : v); say(`已复制「${k}」指令，粘给任意 agent`); } catch (e) { say(e.message, 'err'); } setMenu(null); }}><span className="mt">{k}{k === '整理备份' ? `（${cur.tidy} 组）` : ''}</span></button>)}
                </div></details>
                <div className="menu-divider" />
                <button className="mitem" onClick={() => { setMenu(null); setModal({ k: 'issue' }); }}><Icon n="flag" size={14} /><span className="mt">报告问题</span></button>
                <button className="mitem" onClick={() => { setMenu(null); setHelpOn(true); }}><Icon n="help" size={14} /><span className="mt">使用说明</span><span className="why">F1</span></button>
              </Pop>
            </div>
          </header>
          {!isLib && !cur.sample && (() => {
            const ps = normProjectStatus(cur.project.fields.状态); if (ps === '进行中') return null;
            const last = (cur.状态记录 || [])[0]; const recent = last && last.到 === ps; const back = recent ? last.从 : '进行中';
            return <div className="pbanner" role="status">
              <span>这个项目在「{ps}」分类（{PROJECT_STATUS_NOTE[ps]}）：agent 没有你明确要求只看不改。{recent ? `${shortTime(last.时间)} 从「${last.从}」移过来。` : ''}</span>
              <button className="mini" onClick={e => { e.stopPropagation(); setPStatus(back, ps, '', { why: '手动改回' }); }}>回到「{back}」</button>
              {back !== '进行中' && <button className="mini ghost" onClick={e => { e.stopPropagation(); setPStatus('进行中', ps, '', { why: '手动改回' }); }}>回到「进行中」</button>}
            </div>;
          })()}
          {isLib ? <LibraryView data={cur} say={say} /> : <><div className="subbar">
            <span className="shot-mode"><Icon n="play" size={13} />按镜头</span>
            <span className="hint" />
            <Pop className={`chip2 software-summary${Object.keys(occ).length ? ' has' : ''}`} title="查看谁在使用软件，或标记自己在用" label={<>软件占用{Object.keys(occ).length > 0 && <b>{Object.keys(occ).length}</b>}</>} open={menu === 'software'} onToggle={() => setMenu(menu === 'software' ? null : 'software')}>
              <div className="menu-label">软件占用</div>
              {['AE', 'C4D', 'PS', 'Blender', 'Spine'].map(sw => { const o = occ[sw]; return <div key={sw} className="software-row">
                <div><strong>{sw === 'Spine' ? 'Spine 编辑器' : sw}</strong><span className={o ? 'occupied' : ''}>{o ? `${o.by === '用户' ? '你在用' : o.by}${o.stale ? ' · 可能已结束' : ''}` : '空闲'}</span>{o && <small>{shortTime(o.since)}{o.project ? ` · ${o.project}` : ''}</small>}{sw === 'Spine' && o && <small>{o.target || '未登记当前工程'}</small>}</div>
                <div className="software-actions">{(!o || o.by !== '用户' || sw === 'Spine') && <button className="mini ghost" onClick={() => useEditor(sw)}>{o?.by === '用户' ? '登记工程' : o ? '收回' : '我在用'}</button>}{o && <button className="mini ghost" onClick={() => act(() => rpc('occupy', { sw, action: 'release' }), `${sw} 已释放`)}>释放</button>}</div>
              </div>; })}
              {spineJobs.length > 0 && <div className="menu-label">Spine 后台命令行</div>}
              {spineJobs.map(job => <div key={job.id} className="software-row">
                <div><strong>{job.by}</strong><small>{shortTime(job.since)} · {job.targetKind === 'dir' ? '输出目录' : '工程文件'}</small><small>{job.target}</small></div>
                <button className="mini ghost" onClick={() => act(() => rpc('releaseSpineTarget', { id: job.id }), '已释放该写入目标')}>释放</button>
              </div>)}
              {bridgeJobs.length > 0 && <div className="menu-label">经桥投递（先后由桥排队，互不拦）</div>}
              {bridgeJobs.map(job => <div key={job.id} className="software-row">
                <div><strong>{job.sw} · {job.by}</strong><small>{shortTime(job.since)}{job.project ? ` · ${job.project}` : ''}{job.stale ? ' · 可能已结束' : ''}</small></div>
                <button className="mini ghost" onClick={() => act(() => rpc('occupy', { sw: job.sw, action: 'release', id: job.id }), '已释放这条经桥登记')}>释放</button>
              </div>)}
            </Pop>
          </div>
          <ShotBoard key={`shot-${cur.root}`} data={cur} onOpenVersion={openViewer} onOpenCard={setSel} />
          </>}
        </>) : (
          <div className="empty">
            {err ? <><h2>打不开这个项目</h2><p>{err}</p></> : plist.projects.length ? <p>正在读取…</p> : <>
              <h2>还没有协作项目</h2>
              <p>和 agent 协作的项目都放在 {plist.root}。新建一个，或者把那里已有的文件夹接入（不会移动任何文件）。</p>
              <button className="primary" onClick={() => setModal({ k: 'project' })}><Icon n="plus" size={14} />新建项目</button>
            </>}
          </div>
        )}
      </main>

      {selCard && <Panel c={selCard} data={cur} lines={lines} rev={rev}
        onClose={() => setSel(null)} onSave={saveCard} onCopyHandoff={copyHandoff} onCopyBrief={copyBrief} onCopyPointer={copyPointer} onCopyReview={copyReview}
        onRestore={id => setModal({ k: 'restore', id })}
        onReveal={r => act(() => rpc('reveal', { root, rel: r }))} onOpen={r => act(() => rpc('open', { root, rel: r }))}
        onOpenViewer={openViewer} exps={(cur.经验 || []).filter(e => e.卡.includes(selCard.id))} onExp={id => setRetroOn({ card: id })}
        onFocus={id => { if (!byId[id]) return; setSel(id); }} />}

      {migOn && cur && <Migrate data={cur} onClose={() => setMigOn(false)} say={say} onChanged={() => load(root)} />}
      {routingOn && cur && <Routing key={root} data={cur} onClose={() => setRoutingOn(false)} onFocusCard={id => { setRoutingOn(false); setSel(id); }} />}
      {retroOn && cur && <Retro data={cur} startCard={retroOn.card || ''} onClose={() => setRetroOn(null)} say={say} onChanged={() => load(root)}
        onFocusCard={id => { if (!byId[id]) return say(`没有 ${id}`, 'err'); setRetroOn(null); setSel(id); }} />}
      {crossOn && <Cross projects={plist.projects} toolDir={data?.toolDir || ''} onClose={() => setCrossOn(false)} say={say} />}
      {expOn && <Experts toolDir={data?.toolDir || ''} onClose={() => setExpOn(false)} say={say} />}
      {audOn && <Audits initialScene={audOn==='建议'?'台账自检':'记录'} onReadAdvice={seeAdvice} root={data && !data.sample && !isLib ? data.root : ''} name={data?.project?.fields?.名称 || ''} onClose={() => setAudOn(false)} say={say} onChange={loadList} />}
      {fbOn && cur && <Feedback data={cur} start={fbOn} onClose={() => setFbOn(null)} say={say} onChanged={() => load(root)} />}
      {viewer && cur && byId[viewer.id] && <Viewer key={viewer.id} data={cur} card={byId[viewer.id]} media={viewer.media} startMedia={viewer.startMedia} startAnnotation={viewer.startAnnotation}
        onClose={() => setViewer(null)} say={say} onChanged={() => load(root)} />}

      {modal && <Modal key={`${modal.k}-${modal.id || ''}`} m={modal} cur={cur} lines={lines} byId={byId} close={() => setModal(null)} open={setModal} act={act} say={say} root={root}
        afterProject={async r => { await loadList(); if (r?.root) { setProjectList(false); setPq(''); setPtab('进行中'); setRoot(r.root); } }}
        afterRename={async r => { await loadList(); if (r?.root) { setData(null); setRoot(r.root); } }}
        afterDelete={async () => { const l = await loadList(); const f = l?.projects.find(p => !p.sample && p.status === ptab) || l?.projects.find(p => !p.sample) || l?.projects[0]; setData(null); setRoot(f?.root || null); }}
        onRootChanged={async () => { const l = await loadList(); const f = l?.projects.find(p => !p.sample && p.status === '进行中') || l?.projects.find(p => !p.sample) || l?.projects[0]; setData(null); setRoot(f?.root || null); }} clearPicked={() => setPicked(new Set())} />}
      {helpOn && <Help onClose={() => setHelpOn(false)} theme={theme} setTheme={setTheme} toolDir={data?.toolDir || ''} />}
      {toast && <div className={`toast ${toast.kind}`} role="status">{toast.text}</div>}
    </div>
  );
}

function Pop({ label, children, open, onToggle, className = 'chip2', disabled, title }) {
  return (
    <div className="popwrap" onClick={e => e.stopPropagation()} onKeyDown={e => { if (e.key === 'Escape' && open) { e.stopPropagation(); onToggle(); e.currentTarget.querySelector('button')?.focus(); } }}>
      <button className={className} onClick={onToggle} disabled={disabled} aria-expanded={open} aria-label={className === 'pmore' ? title : undefined} title={title}>{label}</button>
      {open && <div className="pop">{children}</div>}
    </div>
  );
}

function Modal({ m, cur, lines, byId, close, open, act, say, root, afterProject, afterRename, afterDelete, onRootChanged, clearPicked }) {
  const [v, setV] = useState(() => {
    const base = { 线: m.line && m.line !== '_' ? m.line : '', 执行人: '', 画面级别: '文字', 名称: m.k === 'rename' ? cur?.project.fields.名称 || '' : '', 改文件夹: true };
    const l = m.k === 'lineEdit' && byId[m.id];
    if (l) { Object.assign(base, { 名称: l.fields.名称 || '', 路径: [].concat(l.fields.路径 || []).join(', '), 状态: l.fields.状态 || '进行中' }); }
    return base;
  });
  const [msg, setMsg] = useState('');
  const [dinfo, setDinfo] = useState(null);
  const [off, setOff] = useState(() => new Set());
  useEffect(() => {
    if (m.k === 'fold') rpc('foldPlan', { root }).then(setDinfo).catch(e => setMsg(e.message));
    if (m.k === 'delete') rpc('deleteInfo', { root }).then(setDinfo).catch(e => setMsg(e.message));
    if (m.k === 'lineDelete') rpc('lineDeleteInfo', { root, id: m.id }).then(setDinfo).catch(e => setMsg(e.message));
  }, []);
  const set = k => e => setV(x => ({ ...x, [k]: e.target.value }));
  const need = (k, label) => { if (!String(v[k] || '').trim()) { setMsg(`先填${label}`); return false; } return true; };
  useEffect(() => { const h = e => e.key === 'Escape' && close(); window.addEventListener('keydown', h); return () => window.removeEventListener('keydown', h); }, []);
  const lineSel = (allowGlobal) => (
    <label className="f"><span>执行线</span><select value={v.线} onChange={set('线')}>
      <option value="">{allowGlobal ? '全局（整个项目）' : '未归线'}</option>{lines.map(l => <option key={l.id} value={l.id}>{l.id} {l.fields.名称}</option>)}
    </select></label>
  );
  let title = '', body = null, ok = null, okText = '确定', okClass = 'primary', okOff = false;
  if (m.k === 'R') {
    title = '新建需求'; okText = '建需求';
    body = <>{<label className="f"><span>要什么</span><input autoFocus value={v.标题 || ''} onChange={set('标题')} placeholder="比如：片头节奏再快一点" /></label>}{lineSel(false)}
      <label className="f"><span>谁来做</span><select value={v.执行人} onChange={set('执行人')}><option value="">还没定</option><option value="用户">我自己</option>{peopleOf(cur?.cards).map(p => <option key={p}>{p}</option>)}</select></label>
      <label className="f"><span>说明</span><textarea rows={3} value={v.说明 || ''} onChange={set('说明')} placeholder="可选：为什么、参考哪一版" /></label></>;
    ok = () => need('标题', '要什么') && act(() => rpc('create', { root, letter: 'R', fields: { 标题: v.标题, 线: v.线, 执行人: v.执行人 }, sections: { 说明: v.说明 || '' } }), r => `${r.id} 已建`).then(close);
  } else if (m.k === 'D') {
    title = '记一个决定'; okText = '记下';
    body = <><label className="f"><span>定了什么</span><input autoFocus value={v.标题 || ''} onChange={set('标题')} placeholder="比如：主色用 #2E5BFF，不再改" /></label>{lineSel(true)}
      <label className="f"><span>补充</span><textarea rows={3} value={v.内容 || ''} onChange={set('内容')} /></label><p className="fnote">决定会出现在每个会话的阅读包里，agent 不会再反复推翻。</p></>;
    ok = () => need('标题', '定了什么') && act(() => rpc('create', { root, letter: 'D', fields: { 标题: v.标题, 线: v.线 || '全局' }, sections: { 内容: v.内容 || '' } }), r => `${r.id} 已记下`).then(close);
  } else if (m.k === 'line') {
    title = '新建执行线'; okText = '建线';
    body = <><label className="f"><span>名称</span><input autoFocus value={v.名称 || ''} onChange={set('名称')} placeholder="动画 / 材质 / 特效 / 镜头03" /></label>
      <label className="f"><span>对应文件夹</span><input value={v.路径 || ''} onChange={set('路径')} placeholder="可选：03_工程/ae, *.c4d" /></label>
      <p className="fnote">写了对应文件夹，自动发现的改动会归到这条线上。</p></>;
    ok = () => need('名称', '名称') && act(() => rpc('line', { root, 名称: v.名称, 路径: v.路径 || '' }), r => `${r.id} 已建`).then(close);
  } else if (m.k === 'pack') {
    const reqs = m.reqs || [];
    const ls = [...new Set(reqs.map(r => byId[r]?.fields.线).filter(Boolean))];
    title = '拆成工作包'; okText = '建工作包';
    body = <><div className="fnote">范围：{reqs.map(r => `${r} ${byId[r]?.fields.标题 || ''}`).join('；')}</div>
      <label className="f"><span>包名</span><input autoFocus value={v.标题 || ''} onChange={set('标题')} placeholder="比如：片头 5 秒节奏" /></label>
      <label className="f"><span>要做成什么</span><textarea rows={3} value={v.要做 || ''} onChange={set('要做')} /></label>
      <label className="f"><span>做到什么算完</span><textarea rows={4} value={v.完成标准 || ''} onChange={set('完成标准')} placeholder={'一项一行，末尾写谁判（脚本 / 审核 / 自查 / 你）：\n输出 25fps 150 帧不缺帧｜脚本\n角色和地面没有穿插｜审核\n节奏对不对｜你'} /></label>
      <label className="f"><span>画面要看到哪一级</span><select value={v.画面级别} onChange={set('画面级别')}><option>文字</option><option>缩略图</option><option>原图</option></select></label>
      {ls.length > 1 && <p className="fnote warn">这些需求不在同一条线上，包会挂在 {ls[0]}。</p>}
      {msg && msg.startsWith('接班') && <div className="handoffbox"><code>{msg}</code></div>}</>;
    ok = () => need('标题', '包名') && act(() => rpc('pack', { root, line: ls[0] || '', reqs, 标题: v.标题, 要做: v.要做 || '', 完成标准: v.完成标准 || '', 画面级别: v.画面级别 }), r => `${r.id} 已建，接班口令已复制`).then(async r => { if (r) { await copyText(r.line); clearPicked(); close(); } });
  } else if (m.k === 'project') {
    title = '新建协作项目'; okText = '建项目';
    body = <><label className="f"><span>项目名</span><input autoFocus value={v.name || ''} onChange={set('name')} placeholder="会在协作文件夹里建同名文件夹" /></label>
      <label className="f"><span>规格</span><input value={v.规格 || ''} onChange={set('规格')} placeholder="1920×1080 / 25fps / 30s" /></label>
      <label className="f"><span>一句话</span><input value={v.一句话 || ''} onChange={set('一句话')} placeholder="这个项目要做成什么" /></label></>;
    if (m.simple) {
      title = '建立工程'; okText = '建立';
      body = <><label className="f"><span>工程名称</span><input autoFocus value={v.name || ''} onChange={set('name')} required /></label>
        <p className="fnote">存放位置　{m.location}{m.location.includes('\\') ? '\\' : '/'}{v.name?.trim() || '工程名称'}</p></>;
    }
    ok = () => need('name', '项目名') && act(() => rpc('init', { name: v.name.trim(), 规格: v.规格 || '', 一句话: v.一句话 || '' }), '项目已建').then(r => { if (r) { afterProject(r); close(); } });
  } else if (m.k === 'issue') {
    title = '报告工具问题'; okText = '登记';
    body = <><label className="f"><span>哪里不对</span><textarea autoFocus rows={5} value={v.text || ''} onChange={set('text')} placeholder="一句话就行：在哪个界面、做了什么、看到了什么" /></label><p className="fnote">会登记成问题卡。之后用「复制指令 → 修工具」交给任意 agent 修。</p></>;
    ok = () => need('text', '问题') && act(() => rpc('issue', { text: v.text, root }), r => `已登记 ${r.id}`).then(close);
  } else if (m.k === 'restore') {
    const c = byId[m.id];
    title = `把 ${m.id} 恢复为工作版本`; okText = '恢复';
    body = <><p>会把 {[].concat(c?.fields.存档 || []).map(x => x.split('/').pop()).join('、')} 复制回原来的位置和名字。</p><p className="fnote">现在的工作文件会先备份进 _hub\历史，不会丢。如果工程正在软件里打开着，先在软件里关掉它。</p></>;
    ok = () => act(() => rpc('restore', { root, id: m.id }), r => `已恢复 ${r.restored.join('、')}`).then(close);
  } else if (m.k === 'fold') {
    const fp = dinfo; const tg = id => setOff(o => { const n = new Set(o); n.has(id) ? n.delete(id) : n.add(id); return n; });
    const vs = fp ? fp.groups.flatMap(g => g.版本.map(x => x.id)).filter(id => !off.has(id)) : [];
    const rs = fp ? fp.reqs.map(x => x.id).filter(id => !off.has(id)) : [];
    const lname = id => (id ? `${id} ${lines.find(l => l.id === id)?.fields.名称 || ''}` : '未归线');
    title = '收起历史版本'; okText = `收起 ${vs.length} 个版本${rs.length ? `，${rs.length} 条需求标完成` : ''}`; okOff = !fp || (!vs.length && !rs.length);
    body = !fp ? <p className="fnote">正在看…</p> : <div className="foldbox">
      <p className="fnote">同一条线上同一个工程出的多个版本，只留最新的一版等你看；旧的归为「过版」，卡和工程存档都留着，要回溯时在「显示 · 过版」里翻。定稿和废弃的不动。</p>
      {fp.groups.length === 0 && <p className="fnote">没有要收的旧版本。</p>}
      {fp.groups.map(g => <div key={g.线 + g.工程.join()} className="fgrp">
        <div className="fgh"><b>{lname(g.线)}</b><span>{g.工程.join('、')}</span><span className="fkeep">留 {g.留.map(id => `${id}（${byId[id]?.fields.状态 || ''}）`).join('、')}</span></div>
        {g.版本.map(x => <label key={x.id} className="tog fline"><input type="checkbox" checked={!off.has(x.id)} onChange={() => tg(x.id)} /><Glyph type="V" s={x.状态} /><span className="id">{x.id}</span><span className="ft">{x.标题}</span><em className="fdim">{x.状态}</em></label>)}
      </div>)}
      {fp.kept.length > 0 && <p className="fnote">留着没收：{fp.kept.map(k => `${k.id}（${k.why}）`).join('；')}</p>}
      {fp.reqs.length > 0 && <div className="fgrp">
        <div className="fgh"><b>一起标完成的需求</b><span>处理它的版本（或同工程更新的版本）你已经点过当前 / 定稿</span></div>
        {fp.reqs.map(r => <label key={r.id} className="tog fline"><input type="checkbox" checked={!off.has(r.id)} onChange={() => tg(r.id)} /><Glyph type="R" s="待审" /><span className="id">{r.id}</span><span className="ft">{r.标题}</span><em className="fdim">随 {r.随}</em></label>)}
      </div>}
      <p className="fnote">以后登记新版本会自动这样收；你把一版设为当前 / 定稿时，这条工程上处理过、还待审的需求跟着标完成；设为废弃，被它替下的上一版会回来。</p>
    </div>;
    ok = () => act(() => rpc('foldApply', { root, versions: vs, reqs: rs }), r => `已收起 ${r.versions.length} 个历史版本${r.reqs.length ? `，${r.reqs.length} 条需求标完成` : ''}`).then(r => { if (r) close(); });
  } else if (m.k === 'rename') {
    const folder = cur?.folder || '';
    const newFolder = String(v.名称 || '').replace(/[\\/:*?"<>|]/g, '_').trim();
    title = '重命名项目'; okText = '改名';
    body = <><label className="f"><span>新名字</span><input autoFocus value={v.名称} onChange={set('名称')} /></label>
      <label className="tog fline"><input type="checkbox" checked={v.改文件夹} onChange={e => setV(x => ({ ...x, 改文件夹: e.target.checked }))} />项目文件夹也改成这个名字{v.改文件夹 && newFolder && newFolder !== folder ? <em className="fdim">（{folder} → {newFolder}）</em> : null}</label>
      <p className="fnote">{v.改文件夹 ? '改文件夹名前先在软件里关掉这个项目的工程。里面的东西不会动，工程里用相对路径引用的素材照常能找到（AE 会按相对位置自动找回）；别的工程如果用完整路径引用了这个文件夹里的东西，要重新链接一下。' : '只改看板上显示的名字，文件夹不动。'}</p></>;
    ok = () => need('名称', '新名字') && act(() => rpc('projectRename', { root, 名称: v.名称.trim(), 改文件夹: !!v.改文件夹 }), r => (r.warnings || []).length ? `已改名。${r.warnings[0]}` : '已改名').then(r => { if (r) { close(); afterRename(r); } });
  } else if (m.k === 'delete') {
    const name = cur?.project.fields.名称 || '';
    title = `从台账删除「${name}」`; okText = '删除'; okClass = 'danger'; okOff = !v.确认 || !dinfo;
    body = <>
      <div className="dwarn"><b>删除只在台账中删除内容，原始文件依然保持不变。</b></div>
      <div className="dlist">
        <div><span className="dk">会删掉</span>这个项目的台账：需求、版本记录、决定、交班、批注、经验，还有工具自动存的工程历史和快照（<code>_hub\历史</code>）。{dinfo ? <>一共 {fmtBytes(dinfo.总共)}，其中工程历史 {fmtBytes(dinfo.历史)}。</> : '正在计算大小…'}</div>
        <div><span className="dk">不会动</span><code>{cur?.folder}\</code> 里你的工程、素材、渲染（除了 <code>_hub</code> 以外的一切）。删完这个文件夹会出现在左下「没接入的文件夹」里，想再用点「接入」。</div>
        <div><span className="dk">能恢复</span>台账会先挪到 <code>{dinfo ? dinfo.去处 : '…\\.hub\\已删除'}</code>，左下「已删除的台账」里能恢复。确定不要了，再去那里删掉才会释放空间。</div>
      </div>
      <label className="tog fline"><input type="checkbox" checked={!!v.确认} onChange={e => setV(x => ({ ...x, 确认: e.target.checked }))} />我知道了，从台账删除这个项目</label></>;
    ok = () => act(() => rpc('projectDelete', { root }), r => `已从台账删除「${r.项目}」，项目文件都没动`).then(r => { if (r) { close(); afterDelete(r); } });
  } else if (m.k === 'lineEdit') {
    title = `执行线 ${m.id}`; okText = '保存';
    body = <><label className="f"><span>名称</span><input autoFocus value={v.名称 || ''} onChange={set('名称')} placeholder="动画 / 材质 / 特效 / 镜头03" /></label>
      <label className="f"><span>对应文件夹</span><input value={v.路径 || ''} onChange={set('路径')} placeholder="可选：03_工程/ae, *.c4d" /></label>
      <label className="f"><span>状态</span><select value={v.状态 || '进行中'} onChange={set('状态')}>{LINE_STATUSES.map(s => <option key={s}>{s}</option>)}</select></label>
      <p className="fnote">改名只改看板和台账里显示的名字，编号 {m.id} 不变；线上的卡片、项目里的文件都不动。</p>
      <button type="button" className="linkish dangerlink" onClick={() => open({ k: 'lineDelete', id: m.id })}>删除这条线…</button></>;
    ok = () => need('名称', '名称') && act(() => rpc('lineEdit', { root, id: m.id, 名称: v.名称.trim(), 路径: v.路径 || '', 状态: v.状态 }), r => ((r.warnings || []).length ? r.warnings[0] : '已保存')).then(r => { if (r) close(); });
  } else if (m.k === 'lineDelete') {
    const l = byId[m.id];
    title = `删除执行线「${m.id} ${l?.fields.名称 || ''}」`; okText = '删除这条线'; okClass = 'danger'; okOff = !dinfo;
    body = <>
      <div className="dwarn"><b>删除只在台账中删除这条线，项目里的工程、素材、渲染文件都保持不变。</b></div>
      <div className="dlist">
        <div><span className="dk">线上的卡</span>{dinfo ? (dinfo.卡数 ? <>{Object.entries(dinfo.按类).map(([k, n]) => `${k} ${n}`).join('、')}，共 {dinfo.卡数} 张，一张都不删，挪到
          <select className="inl" value={v.挪到 || ''} onChange={set('挪到')} aria-label="挪到哪条线"><option value="">未归线</option>{dinfo.其他线.map(x => <option key={x.id} value={x.id}>{x.id} {x.名称}</option>)}</select></> : '这条线上没有卡。') : '正在统计…'}</div>
        {dinfo && dinfo.上游引用.length > 0 && <div><span className="dk">上游关系</span>{dinfo.上游引用.join('、')} 把它当上游，删掉后去掉这层关系。</div>}
        <div><span className="dk">能恢复</span>线卡挪到 <code>_hub\线\已删除\</code>，编号 {m.id} 不会再给别的线用。要找回，跟 agent 说「恢复执行线 {m.id}」（当初挪走、之后没动过的卡会挪回来）。</div>
      </div></>;
    ok = () => act(() => rpc('lineDelete', { root, id: m.id, 挪到: v.挪到 || '' }), r => `已删除执行线 ${r.id}：${r.卡.length} 张卡挪到${r.挪到 || '「未归线」'}，文件都没动`).then(r => { if (r) close(); });
  } else if (m.k === 'tool') {
    return <ToolModal close={close} act={act} say={say} />;
  } else if (m.k === 'setup') {
    return <div className="modalbg" onPointerDown={e => e.target === e.currentTarget && close()}><div className="modal wide" role="dialog" aria-label="项目文件夹"><Setup onDone={async () => { close(); await onRootChanged(); }} onCancel={close} say={say} /></div></div>;
  }
  return (
    <div className="modalbg" onPointerDown={e => e.target === e.currentTarget && close()}>
      <div className={`modal${m.k === 'fold' ? ' wide' : ''}`} role="dialog" aria-label={title}>
        <h2>{title}</h2>
        <form onSubmit={e => { e.preventDefault(); setMsg(''); ok && ok(); }}>
          {body}
          {msg && !msg.startsWith('接班') && <p className="ferr">{msg}</p>}
          <div className="mbtns"><button type="button" className="ghostbtn" onClick={close}>取消</button><button className={okClass} type="submit" disabled={okOff}>{okText}</button></div>
        </form>
      </div>
    </div>
  );
}

function Setup({ first, onDone, onCancel, say }) {
  const [info, setInfo] = useState(null); const [v, setV] = useState(''); const [lib, setLib] = useState(''); const [sk, setSk] = useState(''); const [rules, setRules] = useState(''); const [demo, setDemo] = useState(true); const [msg, setMsg] = useState(''); const [busy, setBusy] = useState(false);
  useEffect(() => { rpc('setupInfo').then(i => { setInfo(i); setV(i.root || (i.候选.find(c => c.exists) || i.候选[0] || {}).path || ''); setLib(i.库自定 ? i.库 : ''); setSk(i.技能位置 || ''); setRules(i.技能规矩 || ''); setDemo(i.显示示例 !== false); }).catch(e => setMsg(e.message)); }, []);
  const pick = async (set = setV, title) => { try { const r = await rpc('pickFolder', { title }); if (r.path) set(r.path); } catch (e) { setMsg(e.message); } };
  const ok = async () => { setBusy(true); setMsg(''); try { const r = await rpc('setup', first ? { root: v, 技能位置: sk } : { root: v, 库: lib, 技能位置: sk, 技能规矩: rules, 显示示例: demo }); say && say(`项目文件夹：${r.root}`); await onDone(r); } catch (e) { setMsg(e.message); } finally { setBusy(false); } };
  return (
    <div className={first ? 'setup' : ''}>
      {first && <div className="brand big"><Logo /><span>视觉工作室</span></div>}
      <h2>{first ? '第一次使用：选一个放协作项目的文件夹' : '放协作项目的文件夹'}</h2>
      <p className="fnote">和 agent 一起做的项目都放在这个文件夹里，一个项目一个子文件夹。可以选已有的，也可以填一个新路径（会自动建）。这个设置只存在这台电脑上。</p>
      {info && <div className="cands">{info.候选.map(c => <button key={c.path} className={`cand${v === c.path ? ' on' : ''}`} onClick={() => setV(c.path)}><span>{c.path}</span><em>{c.exists ? '已有' : '会新建'}</em></button>)}</div>}
      <div className="setrow"><input value={v} onChange={e => setV(e.target.value)} placeholder="完整路径" aria-label="文件夹路径" />{info?.win && <button className="btn" onClick={() => pick(setV)}><Icon n="folder" size={14} />选择文件夹…</button>}</div>
      {!first && <p className="fnote">换文件夹不会移动任何项目：原来的项目还在原处。要带过去，把项目文件夹整个挪进新文件夹就行。</p>}
      {!first && <><h3>通用素材库</h3><p className="fnote">第三方素材（素材网站、素材包、买的模板）放在这里，多个项目共用、不重复占空间；打包终版时再复制进工程包。不填 = 项目文件夹里的 _通用素材。已经有自己的外部素材文件夹可以填它。</p>
        <div className="setrow"><input value={lib} onChange={e => setLib(e.target.value)} placeholder={`不填就用 ${(v || '项目文件夹').replace(/[\\/]+$/, '')}\\_通用素材`} aria-label="通用素材库路径" /></div></>}
      <h3>skill 放在哪{first ? '（可以以后再填）' : ''}</h3><p className="fnote">项目收尾时，agent 会把能复用的做法写成 skill 放在这里。多个 agent 共用的话，填大家约定的共享位置；只给一个 agent 用，就填它放 skill 的文件夹。不填的话，到时候 agent 会先问你。</p>
      <div className="setrow"><input value={sk} onChange={e => setSk(e.target.value)} placeholder="可不填：放 skill 的文件夹（完整路径）" aria-label="skill 位置" />{info?.win && <button className="btn" onClick={() => pick(setSk, '选一个放 skill 的文件夹')}><Icon n="folder" size={14} />选择…</button>}</div>
      {!first && <div className="setrow"><input value={rules} onChange={e => setRules(e.target.value)} placeholder="可不填：写 skill 前要读的规矩文件（完整路径，比如团队约定的 .md）" aria-label="规矩文件" /></div>}
      {msg && <p className="ferr">{msg}</p>}
      <div className="mbtns">{onCancel && <button className="ghostbtn" onClick={onCancel}>取消</button>}<button className="primary" disabled={!v.trim() || busy} onClick={ok}>{first ? '开始用' : '确定'}</button></div>
    </div>
  );
}

function ToolModal({ close, act, say }) {
  const [vs, setVs] = useState(null); const [is, setIs] = useState(null); 
  useEffect(() => { rpc('versions').then(setVs).catch(() => setVs([])); rpc('issues').then(setIs).catch(() => setIs([])); }, []);
  return (
    <div className="modalbg" onPointerDown={e => e.target === e.currentTarget && close()}>
      <div className="modal wide" role="dialog" aria-label="工具版本与回退">
        <h2>工具版本与回退</h2>
        <h3>问题卡</h3>
        <div className="tlist">{is == null ? '读取中…' : is.length ? is.slice(-12).reverse().map(i => <div key={i.id} className="trow"><span className="id">{i.id}</span><span className={`st st-${i.状态}`}>{i.状态}</span><span className="mt">{i.标题}</span><span className="why">{i.认领 || i.报告人}</span></div>) : '没有问题卡'}</div>
        <h3>能用的版本存档</h3>
        <div className="tlist">{vs == null ? '读取中…' : vs.length ? vs.slice(-8).reverse().map(v => <div key={v.id} className="trow"><span className="id">{v.id}</span><span className="mt">{v.说明}</span><span className="why">{v.by}</span></div>) : '还没有存档'}</div>
        <p className="fnote">工具被改坏了（看板打不开某个功能、命令报错）时，回到最近一份存档。回退前的状态也会存一份，可以再回来。回退后关掉这个窗口重新打开。</p>
        <div className="mbtns"><button className="ghostbtn" onClick={close}>关闭</button><button className="danger" disabled={!vs || !vs.length} onClick={() => act(() => rpc('rollback'), r => `已回到 ${r.to}，请关掉窗口重新打开`).then(close)}>回到上一个能用的版本</button></div>
      </div>
    </div>
  );
}

function fmtBytes(n) { n = +n || 0; if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`; if (n < 1024 ** 3) return `${(n / 1024 / 1024).toFixed(1)} MB`; return `${(n / 1024 ** 3).toFixed(2)} GB`; }

function Logo({ size = 22 }) {
  return <svg className="logo" width={size} height={size} viewBox="-7 -7 14 14" aria-hidden="true">
    <rect x="-7" y="-7" width="14" height="14" rx="2.6" fill="#000" />
    <path fill="#fff" d="M0-5 5 0 4 1 3 0 2 1 0-1-2 1-3 0-4 1-5 0ZM-2 1-1 2-2 3-3 2ZM0 1 1 2 0 3-1 2ZM2 1 3 2 2 3 1 2ZM0 3 1 4 0 5-1 4Z" />
  </svg>;
}

createRoot(document.getElementById('root')).render(<App />);
