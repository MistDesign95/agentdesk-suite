import React, { useCallback, useEffect, useState } from 'react';
import { rpc, copyText } from './api.js';
import { Icon } from './glyphs.jsx';

const STEPS = [['盘点', '工具'], ['方案', 'agent 改'], ['确认', '你'], ['搬动', '工具'], ['检查引用', 'agent 重新链接'], ['完成', '你']];
const stepOf = st => ({ 待整理: 1, 待确认: 2, 已搬动: 4, 已完成: 6, 已撤销: 0 }[st] ?? 0);
const isAbs = s => /^[A-Za-z]:[\\/]/.test(s) || String(s).startsWith('/');

export function migrateInstr(data, m) {
  const td = data.toolDir || ''; const name = data.project.fields.名称;
  if (!m || ['待整理', '待确认'].includes(m.状态)) return `项目「${name}」有一份迁移方案${m ? ' ' + m.id : ''}（把正在做的工程搬进项目、或把项目里的交接包整理成正式结构）。先读 ${td}\\PROTOCOL-迁入.md，再读 ${data.root}\\_hub\\迁移\\${m ? m.id : 'M001'}-盘点.md，按实际情况改 ${m ? m.id : 'M001'}-方案.md：哪些是在用的工程、渲染序列、素材，该搬到哪（03_工程\\软件、渲染放进渲出它的工程旁的 render\\、02_素材…），哪些不动、归哪条线；需要的话把版本卡标题里的「（交接）」也改掉。改完 hub migrate check ${m ? m.id : 'M001'} -p "${data.folder}" --by 你。不要自己挪文件，弄完告诉我去看板确认。`;
  return `项目「${name}」的迁移 ${m.id} 已经搬完了。先读 ${td}\\PROTOCOL-迁入.md 第 5 步，运行 hub migrate refs ${m.id} -p "${data.folder}" 看还有哪些工程文件指向旧位置，在软件里重新链接（AE：素材换到新位置、渲染队列输出；C4D / Blender：贴图、渲染输出路径；Spine：图片文件夹、导出路径）。动工程前先 hub occupy、hub checkpoint；改完再跑 refs，直到没有指向旧位置的，然后告诉我。`;
}

export function Migrate({ data, onClose, say, onChanged }) {
  const root = data.root;
  const [st, setSt] = useState(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState('');
  const [fresh, setFresh] = useState(false);
  const [srcs, setSrcs] = useState(['']);
  const [note, setNote] = useState('');
  const [edits, setEdits] = useState({});
  const [confirm, setConfirm] = useState('');
  const [problem, setProblem] = useState('');

  const load = useCallback(() => rpc('migrations', { root }).then(r => { setSt(r); setErr(''); }).catch(e => setErr(e.message)), [root]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => { const h = e => { if (e.key === 'Escape' && !e.target.closest('input, textarea')) onClose(); }; window.addEventListener('keydown', h); return () => window.removeEventListener('keydown', h); }, [onClose]);
  const m = st && st.cur;
  const open = m && ['待整理', '待确认', '已搬动'].includes(m.状态);
  const showNew = st && (!m || fresh);
  const run = async (key, fn, ok) => { setBusy(key); setProblem(''); try { const r = await fn(); if (ok) say(typeof ok === 'function' ? ok(r) : ok); await load(); onChanged && onChanged(); return r; } catch (e) { setProblem(e.message); say(e.message.split('\n')[0], 'err'); } finally { setBusy(''); } };
  const twice = (key, fn) => { if (confirm !== key) { setConfirm(key); setTimeout(() => setConfirm(c => (c === key ? '' : c)), 3500); return; } setConfirm(''); fn(); };
  const pick = async i => { try { const r = await rpc('pickFolder', { title: '选旧的工作文件夹（正在做的工程原来放的地方）' }); if (r.path) setSrcs(s => s.map((x, k) => (k === i ? r.path : x))); } catch (e) { say(e.message, 'err'); } };
  const start = () => run('new', () => rpc('migrateNew', { root, sources: srcs.map(s => s.trim()).filter(Boolean), 说明: note }), r => `${r.id} 盘点完了：${r.条目} 项。点「复制给 agent 的指令」让它改方案`).then(r => { if (r) { setFresh(false); setSrcs(['']); setNote(''); } });
  const setEdit = (n, patch) => setEdits(x => ({ ...x, [n]: { ...(x[n] || {}), ...patch } }));
  const apply = () => run('apply', () => rpc('migrateApply', { root, id: m.id, edits: Object.entries(edits).map(([n, v]) => ({ n: +n, ...v })) }), r => `搬了 ${r.done.length} 项${r.失败 ? `，停在 ${r.失败.split(' ')[0]}` : ''}。下一步：检查引用`).then(r => { if (r) setEdits({}); });
  const copyInstr = async () => { await copyText(migrateInstr(data, m && open ? m : null)); say('已复制给 agent 的指令'); };

  const rows = m ? m.rows || [] : [];
  const pending = m && ['待整理', '待确认'].includes(m.状态);
  const on = r => r.动作 !== '不动' && !(edits[r.n] && edits[r.n].on === false);
  const outs = m ? m.来源.map((s, i) => ({ s, i })).filter(x => isAbs(x.s)) : [];
  const refs = m && m.引用;
  return (
    <div className="ibg" onClick={onClose}>
      <div className="intake mig" role="dialog" aria-label="迁入 / 整理工程" onClick={e => e.stopPropagation()}>
        <header className="ihead">
          <h2>迁入 / 整理工程</h2>
          {m && !showNew && <span className="ipath">{m.id} · {m.状态}</span>}
          <span className="vsp" />
          {m && !showNew && !open && !data.sample && <button className="btn" onClick={() => setFresh(true)}><Icon n="plus" size={14} />新建一次</button>}
          {m && !showNew && open && <button className="btn" onClick={copyInstr}><Icon n="copy" size={14} />复制给 agent 的指令</button>}
          <button className="icon" onClick={onClose} aria-label="关闭"><Icon n="close" /></button>
        </header>
        <div className="ibody">
          {err && <div className="ierr">{err}</div>}
          {!st && !err && <div className="mempty">正在读取…</div>}
          {showNew && <div className="mnew">
            <p className="inote">把<b>正在做的工程</b>整理进这个项目：旧的工作文件夹里的，或者之前当成交接包放进 <code>03_工程\交接\</code> 的。工具先<b>盘点</b>（只看不动）：哪些是在用的工程、哪些是旧版和备份、哪些渲染和素材项目里已经有一样的、谁引用了谁；再出一份<b>方案初稿</b>交给 agent 改，你在这里逐条看过、点确认，工具才搬。同一个盘里是改名，秒完成；搬完再查工程里还有没有指向旧位置的路径。旧目录只会在你点「封存」时改个名，什么都不删。</p>
            <div className="mlab">来源（旧的工作文件夹写完整路径；项目里的文件夹写相对路径，比如 03_工程/交接）</div>
            {srcs.map((s, i) => <div key={i} className="setrow"><input value={s} onChange={e => setSrcs(x => x.map((y, k) => (k === i ? e.target.value : y)))} placeholder={i ? '再加一个（可不填）' : '旧项目的完整路径，或 03_工程/交接'} aria-label={`来源 ${i + 1}`} />{st.win && <button className="btn" onClick={() => pick(i)}><Icon n="folder" size={14} />选择…</button>}{srcs.length > 1 && <button className="icon" onClick={() => setSrcs(x => x.filter((y, k) => k !== i))} aria-label="去掉"><Icon n="close" size={12} /></button>}</div>)}
            <div className="isrc"><button className="mini" onClick={() => setSrcs(x => [...x, ''])}><Icon n="plus" size={12} />再加一个来源</button></div>
            <div className="setrow"><input value={note} onChange={e => setNote(e.target.value)} placeholder="一句话说明（可不填），比如：二期，从旧目录转过来" aria-label="说明" /></div>
            <div className="ifoot"><span className="vsp" />{m && <button className="ghostbtn" onClick={() => setFresh(false)}>取消</button>}<button className="primary" disabled={!!busy || !srcs.some(s => s.trim())} onClick={start}>{busy === 'new' ? '正在盘点（文件多要等一会儿）…' : '开始盘点'}</button></div>
          </div>}

          {m && !showNew && <>
            <div className="msteps">{STEPS.map(([t, who], i) => { const cur = stepOf(m.状态); return <div key={t} className={`mstep${i < cur ? ' done' : ''}${i === cur ? ' now' : ''}`}><b>{t}</b><span>{who}</span></div>; })}</div>
            <p className="inote">{m.状态 === '待整理' ? '盘点完了，方案是工具按规则出的初稿。点右上「复制给 agent 的指令」让 agent 按实际情况改；你也可以直接在下面改「到」、取消勾选不想搬的，再点确认。'
              : m.状态 === '待确认' ? 'agent 改好了方案、检查通过。逐条看一遍：不想搬的取消勾选，位置不对直接改「到」，然后点「确认执行」。搬之前先在 AE、C4D 里关掉这些工程。'
              : m.状态 === '已搬动' ? '已经搬完。工程文件里写死的路径要在软件里重新链接：点「复制给 agent 的指令」交给 agent，它改完你再点「检查引用」，没有指向旧位置的就可以点「完成」。搬错了可以「撤销搬动」。'
              : m.状态 === '已完成' ? '这次迁移已经完成。' : '这次迁移撤销了。'}</p>
            {m.来源 && <div className="msrc">来源：{m.来源.map((s, i) => <code key={i}>{s}</code>)}{m.说明 ? <span className="rhint">｜{m.说明}</span> : null}</div>}
            <details className="mrep"><summary>盘点报告（{m.盘点?.条目 ?? 0} 项，备份 {m.盘点?.备份 ?? 0} 项不进方案）<button className="mini ghost" onClick={e => { e.preventDefault(); rpc('migrateOpen', { root, id: m.id, which: '盘点' }).catch(x => say(x.message, 'err')); }}><Icon n="open" size={12} />打开</button></summary><pre className="rpre">{m.盘点文本}</pre></details>

            <h3 className="ih3">方案（{rows.filter(on).length} 项要搬 / 复制）{pending && <button className="mini ghost" onClick={() => rpc('migrateOpen', { root, id: m.id, which: '方案' }).catch(x => say(x.message, 'err'))}><Icon n="open" size={12} />打开方案文件</button>}</h3>
            <div className="itable-wrap"><table className="itable mtable"><thead><tr><th></th><th>#</th><th>从</th><th>动作</th><th>到</th><th>线</th><th>标记 · 说明</th></tr></thead><tbody>
              {rows.map(r => { const e = edits[r.n] || {}; const can = pending && !data.sample && r.动作 !== '不动'; return (
                <tr key={r.n} className={on(r) ? '' : 'off'}>
                  <td>{can && <input type="checkbox" checked={e.on !== false} onChange={x => setEdit(r.n, { on: x.target.checked })} aria-label={`第 ${r.n} 项`} />}</td>
                  <td className="num">{r.n}</td>
                  <td className="mfrom" title={r.从}>{isAbs(r.从) ? <><span className="mout">外</span>{r.从.split(/[\\/]/).slice(-2).join('\\')}</> : r.从}</td>
                  <td className={`iact a-${r.动作}`}>{r.动作}</td>
                  <td className="idst">{can ? <input value={e.到 ?? r.到} onChange={x => setEdit(r.n, { 到: x.target.value })} aria-label={`第 ${r.n} 项搬到`} /> : r.到 || '—'}</td>
                  <td>{r.线}</td>
                  <td className="iflag">{r.标记 && <span className="itag">{r.标记}</span>}{r.说明 && <span className="idesc">{r.说明}</span>}</td>
                </tr>); })}
            </tbody></table></div>
            {problem && <pre className="ierr">{problem}</pre>}
            {pending && !data.sample && <div className="ifoot">
              <span>要搬 <b>{rows.filter(on).length}</b> 项。{m.状态 === '待整理' ? <span className="iwarn">agent 还没检查过这份方案，确认前看仔细。</span> : null}</span>
              <span className="vsp" /><button className="primary" disabled={!!busy} onClick={apply}>{busy === 'apply' ? '正在搬…' : '确认执行'}</button>
            </div>}

            {m.结果 && <>
              <h3 className="ih3">搬了什么（{m.结果.done.length}）</h3>
              <pre className="iresult">{m.结果.done.map(d => `#${d.n} ${d.从} → ${d.到}（${d.方式}${d.文件数 > 1 ? `，${d.文件数} 个文件` : ''}）`).join('\n')}{m.结果.失败 ? `\n停在：${m.结果.失败}` : ''}{(m.结果.线 || []).length ? `\n线的对应文件夹：${m.结果.线.map(x => `${x.线} + ${x.路径}`).join('；')}` : ''}</pre>
            </>}
            {m.撤销 && <pre className="iresult">上次撤销：搬回 {m.撤销.搬回.length} 项{m.撤销.没动.length ? `；没动：${m.撤销.没动.join('、')}` : ''}</pre>}

            {['已搬动', '已完成'].includes(m.状态) && <>
              <h3 className="ih3">检查引用 {refs && <span className="rhint">{refs.时间} 查了 {refs.查了} 个工程文件</span>}</h3>
              {!refs && <p className="inote">还没查。点「检查引用」：工具在项目里所有工程文件（aep、c4d、blend、spine…）里找写死的旧路径。</p>}
              {refs && refs.干净 && <div className="mclean">没有工程文件指向旧位置了。</div>}
              {refs && refs.结果.map(x => <div key={x.文件} className="mref"><code>{x.文件}</code>{x.跳过 ? <span className="rhint">没查：{x.跳过}</span> : x.指向.map(t => <div key={t.根} className="mrefi">{t.次数} 处指向 <code>{t.根}</code>，比如 <span className="mex">{t.例子[0]}</span></div>)}</div>)}
              {refs && !refs.干净 && <p className="fnote">AE 工程整个搬走时，素材多半能按相对位置自动找回，打开后另存一次路径就更新了；找不回的、渲染输出、C4D/Blender 贴图要在软件里重新链接。压缩存放的工程可能查不到，最后打开软件看一眼最稳。</p>}
              <div className="ifoot">
                <button className="btn" disabled={!!busy} onClick={() => run('refs', () => rpc('migrateRefs', { root, id: m.id }), r => (r.干净 ? '没有指向旧位置的了' : `还有 ${r.结果.filter(x => x.指向).length} 个工程文件指向旧位置`))}>{busy === 'refs' ? '正在查…' : '检查引用'}</button>
                {m.状态 === '已搬动' && <button className={`btn${confirm === 'undo' ? ' danger-on' : ''}`} disabled={!!busy} onClick={() => twice('undo', () => run('undo', () => rpc('migrateUndo', { root, id: m.id }), r => `搬回 ${r.搬回.length} 项`))}>{confirm === 'undo' ? '再点一次：全部搬回去' : '撤销搬动'}</button>}
                <span className="vsp" />
                {m.状态 === '已搬动' && <button className={`primary${confirm === 'done' ? ' warnbtn' : ''}`} disabled={!!busy} onClick={() => (refs && refs.干净 ? run('done', () => rpc('migrateDone', { root, id: m.id }), '迁移完成') : twice('done', () => run('done', () => rpc('migrateDone', { root, id: m.id }), '迁移完成')))}>{confirm === 'done' ? '还没查干净，再点一次确定完成' : '完成'}</button>}
              </div>
              {outs.length > 0 && <div className="mseal">
                <div className="mlab">封存旧目录（可选）：给旧文件夹改个名（加「_已迁入_日期」），里面放一页说明，以后谁都知道别再往里存。什么都不删，要用随时改回来。</div>
                {outs.map(({ s, i }) => { const done = (m.封存 || []).find(x => x.来源 === s); return <div key={i} className="isrc"><code>{s}</code>{done ? <span className="rhint">已改名为 {done.改名为}</span> : <button className={`mini${confirm === 'seal' + i ? ' danger-on' : ''}`} disabled={!!busy} onClick={() => twice('seal' + i, () => run('seal', () => rpc('migrateSeal', { root, id: m.id, i }), r => `已改名为 ${r.改名为}`))}>{confirm === 'seal' + i ? '再点一次确认改名' : '封存'}</button>}</div>; })}
              </div>}
            </>}
            {st.list.length > 1 && <div className="rhint">以前的：{st.list.filter(x => x.id !== m.id).map(x => `${x.id}（${x.状态}）`).join('、')}</div>}
          </>}
        </div>
      </div>
    </div>
  );
}
