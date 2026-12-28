import React, { useCallback, useEffect, useState } from 'react';
import { rpc, copyText } from './api.js';
import { Icon } from './glyphs.jsx';
import { INTAKE_SOURCES, INTAKE_SOURCE_LABEL, ZONE } from '../lib/schema.mjs';

const DO = ['放入', '整包', '新项目', '丢弃'];
const kindOf = m => (/新版本/.test(m) ? 'new' : /重复|一模一样|垃圾|已解压/.test(m) ? 'dup' : /拿不准|没有对应规则|解不了|乱码/.test(m) ? 'warn' : '');

function AssetHistory({ data, say }) {
  const root = data.root;
  const [rows, setRows] = useState([]);
  const [file, setFile] = useState('');
  const [busy, setBusy] = useState(false);
  const load = () => rpc('assetHistory', { root }).then(setRows);
  async function change(method, args) {
    setBusy(true);
    try { const result = await rpc(method, { root, ...args }); await load(); say(result?.文本 || (args.locked ? '已锁定这一版' : args.locked === false ? '已解锁' : '原位已经是该版本')); }
    catch (e) { say(e.message, 'err'); }
    finally { setBusy(false); }
  }
  return <details onToggle={e => { if (e.currentTarget.open) load().catch(error => say(error.message, 'err')); }}>
    <summary>素材历史与锁定</summary>
    {!data.sample && <form onSubmit={e => { e.preventDefault(); change('assetLock', { file, locked: true }); }}>
      <label>素材相对路径 <input required value={file} onChange={e => setFile(e.target.value)} /></label>
      <button type="submit" className="mini" disabled={busy}>锁定这一版</button>
    </form>}
    {rows.map(row => <div key={row.路径} className="ibatch">
      <div>{row.路径} · {row.锁定 ? '已锁定' : '跟随更新'}{row.当前 ? ` · 第 ${row.当前} 版` : ''}
        {!data.sample && <button className="mini" disabled={busy} onClick={() => change('assetLock', { file: row.路径, locked: !row.锁定 })}>{row.锁定 ? '解除锁定' : '锁定这一版'}</button>}
      </div>
      {[...row.版本].reverse().map(v => <div key={v.版本}>第 {v.版本} 版 · {v.时间}{v.来源?.到货 ? ` · ${v.来源.到货}` : ''}
        {!data.sample && v.历史 && <button className="mini" disabled={busy} onClick={() => change('assetRestore', { file: row.路径, version: v.版本 })}>恢复到原位</button>}
      </div>)}
    </div>)}
    {!rows.length && <p>暂无素材更新记录。</p>}
  </details>;
}

export function Intake({ data, onClose, say, onChanged }) {
  const root = data.root;
  const [st, setSt] = useState(null);
  const [err, setErr] = useState('');
  const [edits, setEdits] = useState({});
  const [busy, setBusy] = useState('');
  const [confirmUndo, setConfirmUndo] = useState(null);
  const [problems, setProblems] = useState({});

  const load = useCallback(() => rpc('intake', { root }).then(r => { setSt(r); setErr(''); }).catch(e => setErr(e.message)), [root]);
  useEffect(() => { load(); const h = setInterval(() => { if (!document.hidden) load(); }, 8000); return () => clearInterval(h); }, [load]);
  useEffect(() => { const h = e => { if (e.key === 'Escape' && !e.target.closest('input, textarea')) onClose(); }; window.addEventListener('keydown', h); return () => window.removeEventListener('keydown', h); }, [onClose]);

  const toolDir = data.toolDir || '';
  const instr = st?.自动到货?.启用 ? `项目「${data.project.fields.名称}」已开启自动到货。读 ${toolDir}\\PROTOCOL-到货.md，运行 hub intake auto J00x -p "${data.folder}" 查看这批状态。已有人工方案继续按看板流程确认。` : `项目「${data.project.fields.名称}」的临时存储区有到货要整理。读 ${toolDir}\\PROTOCOL-到货.md，运行 hub intake -p "${data.folder}" 看清单，按规则出方案并检查后交给我确认。`;
  const copyInstr = async () => { await copyText(instr); say('已复制整理指令，粘给任意 agent'); };
  const info = async (id, patch) => { try { const r = await rpc('intakeInfo', { root, id, ...patch }); (r.warnings || []).forEach(w => say(w, 'err')); await load(); onChanged && onChanged(); } catch (e) { say(e.message, 'err'); } };
  const setEdit = (id, n, patch) => setEdits(x => ({ ...x, [id]: { ...(x[id] || {}), [n]: { ...((x[id] || {})[n] || {}), ...patch } } }));
  const apply = async b => {
    setBusy(b.id); setProblems(x => ({ ...x, [b.id]: null }));
    const e = edits[b.id] || {};
    const list = Object.entries(e).map(([n, v]) => ({ n: +n, ...v }));
    try {
      const r = await rpc('intakeApply', { root, id: b.id, edits: list });
      say(`${b.id} 已整理：${r.结果.split('\n')[0]}`);
      setEdits(x => ({ ...x, [b.id]: {} })); await load(); onChanged && onChanged();
    } catch (er) { setProblems(x => ({ ...x, [b.id]: er.message })); say('没执行：方案有问题，看红字', 'err'); } finally { setBusy(''); }
  };
  const undo = async b => {
    if (confirmUndo !== b.id) { setConfirmUndo(b.id); setTimeout(() => setConfirmUndo(c => (c === b.id ? null : c)), 3000); return; }
    setBusy(b.id);
    try { const r = await rpc('intakeUndo', { root, id: b.id }); say(`${b.id} 已撤销：${r.moved.length} 项放回 ${ZONE}\\撤回-${b.id}${r.skipped.length ? `，${r.skipped.length} 项被改过没动` : ''}`); setConfirmUndo(null); await load(); onChanged && onChanged(); }
    catch (e) { say(e.message, 'err'); } finally { setBusy(''); }
  };

  const open = st ? st.批.filter(b => ['待整理', '待确认'].includes(b.fields?.状态)) : [];
  const done = st ? st.批.filter(b => !open.includes(b)) : [];
  return (
    <div className="ibg" onClick={onClose}>
      <div className="intake" role="dialog" aria-label="临时存储区" onClick={e => e.stopPropagation()}>
        <header className="ihead">
          <h2>临时存储区</h2>
          <span className="ipath">{data.folder}\{ZONE}\</span>
          <span className="vsp" />
          {!data.sample && <button className="btn" onClick={() => rpc('intakeOpen', { root }).catch(e => say(e.message, 'err'))}><Icon n="folder" size={14} />打开文件夹</button>}
          <button className="btn" onClick={copyInstr}><Icon n="copy" size={14} />复制整理指令</button>
          <button className="icon" onClick={onClose} aria-label="关闭"><Icon n="close" /></button>
        </header>
        <div className="ibody">
          {!data.sample && !data.library && st && <label className="inote"><input type="checkbox" checked={!!st.自动到货?.启用} onChange={async e => { try { await rpc('intakeAutoSettings', { on: e.target.checked }); await load(); } catch (err) { say(err.message, 'err'); } }} />自动整理项目素材（所有项目）</label>}
          {!data.library && <AssetHistory data={data} say={say} />}
          {st?.自动到货?.启用 && st.自动到货.模式 === '项目素材' && !data.library ? <p className="inote">项目素材拷完后按存放规则入库。能确认是新版时更新原文件，旧版可以恢复。锁定的素材收到新版后放在旁边。</p> : data.library ? <p className="inote">按分类手册出方案，在这里确认后入库。库里已有完全相同的素材包时沿用原件。</p> : <p className="inote">人工到货由 agent 出方案，确认后入库。新版放在原版旁边。</p>}
          {err && <div className="ierr">{err}</div>}
          {!st && !err && <div className="mempty">正在读取…</div>}
          {st && st.未编批.length > 0 && <div className="iwait">刚放进来 / 还在拷贝：{st.未编批.join('、')}（不再变化后会自动编成一批，稍等）</div>}
          {st && !open.length && !st.未编批.length && <div className="iempty">空的，没有要整理的。</div>}
          {open.map(b => <Batch key={b.id} b={b} sample={data.sample} lib={data.library} edits={edits[b.id] || {}} setEdit={(n, p) => setEdit(b.id, n, p)} info={patch => info(b.id, patch)} apply={() => apply(b)} busy={busy === b.id} problem={problems[b.id]} copyInstr={copyInstr} />)}
          {done.length > 0 && <h3 className="ih3">整理过的</h3>}
          {done.map(b => (
            <div key={b.id} className="ibatch done">
              <div className="ibrow"><span className="id">{b.id}</span><span className="ititle">{b.fields?.标题}</span><span className={`istat s-${b.fields?.状态}`}>{b.fields?.状态}</span><span className="imeta">{b.fields?.到货} · {b.fields?.来源 || '没选来源'}{b.fields?.提供方 ? ` · ${b.fields.提供方}` : ''}</span>
                <span className="vsp" />
                {b.fields?.状态 === '已整理' && !data.sample && <button className={`mini ghost${confirmUndo === b.id ? ' danger-on' : ''}`} disabled={busy === b.id} onClick={() => undo(b)}>{confirmUndo === b.id ? '再点一次撤销' : '撤销'}</button>}
              </div>
              {b.结果 && <pre className="iresult">{(b.fields?.状态 === '已撤销' && b.撤销) ? `已撤销：${b.撤销.moved.length} 项放回 ${ZONE}\\撤回-${b.id}` : resultText(b)}</pre>}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
function resultText(b) {
  const d = b.结果 || {}; const n = k => (d.done || []).filter(x => x.动作 === k).length;
  const bin = d.回收 || {};
  return [`放入 ${n('放入')} 个、整包 ${n('整包')} 个${n('新项目') ? `、新项目 ${n('新项目')} 个` : ''}${bin.回收站 ? `；${bin.回收站} 个进了回收站` : ''}${bin.挪到 ? `；${bin.挪走} 个挪到 ${bin.挪到}` : ''}`,
    ...(d.done || []).slice(0, 8).map(x => `  ${x.文件} → ${x.到}${x.版本 ? `（登记成 ${x.版本}）` : ''}`), (d.done || []).length > 8 ? `  …共 ${(d.done || []).length} 项` : ''].filter(Boolean).join('\n');
}

function Batch({ b, sample, lib, edits, setEdit, info, apply, busy, problem, copyInstr }) {
  if (b.error) return <div className="ibatch"><div className="ierr">{b.id}：{b.error}</div></div>;
  const [answer, setAnswer] = useState('');
  const f = b.fields; const pending = f.状态 === '待确认';
  const [who, setWho] = useState(f.提供方 || ''); const [note, setNote] = useState(b.说明 && !/^（/.test(b.说明) ? b.说明 : '');
  useEffect(() => { setWho(f.提供方 || ''); }, [f.提供方]);
  const auto = b.自动整理;
  const sendAnswer = async () => { try { await rpc('intakeAnswer', { root: b.root || auto.项目根, id: b.id, answer }); setAnswer(''); await info({}); } catch (e) { window.alert(e.message); } };
  const rows = b.rows || [];
  const on = r => { const e = edits[r.n]; return DO.includes(r.动作) && (!e || e.on !== false); };
  const cnt = k => rows.filter(r => r.动作 === k && on(r)).length;
  const keep = rows.filter(r => !on(r)).length;
  return (
    <div className="ibatch">
      {auto?.状态 && <div className="inote">自动整理：{auto.状态}。{auto.问题 || auto.错误 || ''}
        {auto.状态 === '等用户回答' && <div><input aria-label="这批素材是什么" value={answer} onChange={e => setAnswer(e.target.value)} placeholder="说明这是什么、谁给的、用在哪" /><button className="btn" disabled={!answer.trim()} onClick={sendAnswer}>回答并入库</button></div>}
      </div>}
      <div className="ibrow">
        <span className="id">{b.id}</span><span className="ititle">{f.标题}</span><span className={`istat s-${f.状态}`}>{f.状态}</span>
        <span className="imeta">{f.到货} · {f.文件数} 个文件 · {f.大小}</span>
      </div>
      <div className="isrc">
        {!lib && <span className="ilab">来源</span>}
        {!lib && INTAKE_SOURCES.map(s => <button key={s} className={`ichip${f.来源 === s ? ' on' : ''}`} disabled={sample} onClick={() => info({ 来源: f.来源 === s ? '' : s })}>{INTAKE_SOURCE_LABEL[s] || s}</button>)}
        <input className="iin" value={who} disabled={sample} onChange={e => setWho(e.target.value)} onBlur={() => who !== (f.提供方 || '') && info({ 提供方: who })} placeholder={lib ? '哪来的：网站 / 卖家 / 作者（可不填）' : '谁给的（可不填）'} aria-label="提供方" />
        <input className="iin wide" value={note} disabled={sample} onChange={e => setNote(e.target.value)} onBlur={() => note && note !== b.说明 && info({ 说明: note })} placeholder={lib ? '授权：能不能商用、要不要署名（可不填）' : f.来源 === '第三方' ? '哪个网站 / 素材包、授权（能不能商用）——可不填' : '一句话：这批是什么、要注意什么（可不填）'} aria-label="说明" />
      </div>
      {f.状态 === '待整理' && (
        <div className="iwaitplan">
          {rows.length ? <>agent 出了初稿（{rows.length} 行），还没检查完。</> : <>等 agent 出方案。</>}
          <button className="mini" onClick={copyInstr}><Icon n="copy" size={12} />复制整理指令</button>
          <span className="ifile">方案文件：{b.方案文件}</span>
        </div>
      )}
      {rows.length > 0 && (
        <div className="itable-wrap">
          <table className="itable">
            <thead><tr><th aria-label="执行" /><th>#</th><th>文件</th><th>动作</th><th>放到</th><th>标记 / 说明</th></tr></thead>
            <tbody>
              {rows.map(r => {
                const e = edits[r.n] || {}; const can = pending && !sample && DO.includes(r.动作); const isOn = on(r);
                const editable = can && isOn && ['放入', '整包'].includes(r.动作);
                return (
                  <tr key={r.n} className={`${isOn ? '' : 'off'} k-${kindOf(`${r.标记} ${r.说明}`)}`}>
                    <td>{DO.includes(r.动作) ? <input type="checkbox" checked={isOn} disabled={!can} onChange={ev => setEdit(r.n, { on: ev.target.checked })} aria-label={`执行第 ${r.n} 行`} /> : null}</td>
                    <td className="num">{r.n}</td>
                    <td className="ifile2" title={r.文件}>{r.文件}</td>
                    <td className={`iact a-${isOn ? r.动作 : '留下'}`}>{isOn ? (r.动作 === '丢弃' ? '进回收站' : r.动作) : '留下'}</td>
                    <td className="idst">{editable
                      ? <input value={e.放到 ?? r.放到} onChange={ev => setEdit(r.n, { 放到: ev.target.value })} title={r.实际 || r.放到} aria-label={`第 ${r.n} 行放到`} />
                      : <span title={r.实际 || r.放到}>{isOn ? (r.实际 || r.放到) : ''}</span>}
                      {editable && r.实际 && r.实际 !== (e.放到 ?? r.放到) && <div className="ireal">→ {r.实际}</div>}</td>
                    <td className="iflag">{r.标记 && <span className="itag">{r.标记}</span>}{r.说明 && <span className="idesc">{r.说明}</span>}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {problem && <pre className="ierr">{problem}</pre>}
      {pending && !sample && (
        <div className="ifoot">
          <span>将放入 <b>{cnt('放入')}</b> 个文件、整包 <b>{cnt('整包')}</b> 个{cnt('新项目') ? <>、新项目 <b>{cnt('新项目')}</b> 个</> : null}、进回收站 <b>{cnt('丢弃')}</b> 个、留在临时存储区 <b>{keep}</b> 个</span>
          {!f.来源 && rows.some(r => /\{来源\}/.test(r.放到)) && <span className="iwarn">还没选来源，路径里「来源」那一级会是空的</span>}
          <span className="vsp" />
          <button className="primary" disabled={busy} onClick={apply}>{busy ? '正在执行…' : '确认执行'}</button>
        </div>
      )}
    </div>
  );
}
