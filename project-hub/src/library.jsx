import React, { useCallback, useEffect, useState } from 'react';
import { rpc, copyText } from './api.js';
import { Icon } from './glyphs.jsx';

const fmtB = n => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${Math.round(n / 1e6)} MB` : `${Math.max(1, Math.round((n || 0) / 1e3))} KB`);

export function libIndexInstr(ix, toolDir) {
  const ps = (ix?.待做 || []).slice(0, 12);
  return `通用素材库里有 ${(ix?.待做 || []).length} 个包还没做说明和预览${ps.length ? `：${ps.map(p => p.rel).join('；')}` : ''}。先读 ${toolDir}\\PROTOCOL-到货.md 的「通用素材库」一节，然后每个包：hub lib prep "<包>" --by 你 → 照它说的做预览拼图、写包里的 AGENT-README.md（一句话和关键词最要紧）→ hub lib done "<包>" --by 你。只往包里加 AGENT-README.md 和 _agent_previews\\，原素材不改名、不挪、不缩。做完告诉我。`;
}

export function LibraryView({ data, say }) {
  const [o, setO] = useState(null);
  const load = useCallback(() => rpc('library').then(setO).catch(e => say(e.message, 'err')), [say]);
  useEffect(() => { load(); }, [load, data.root]);
  const open = rel => rpc('openRel', { root: data.root, rel }).catch(e => say(e.message, 'err'));
  const ix = o && o.索引;
  const rebuild = async () => { try { const r = await rpc('libIndex'); setO(x => ({ ...x, 索引: r })); say(`总索引已更新：${r.包数} 个包，${r.待做.length} 个还没做说明和预览`); } catch (e) { say(e.message, 'err'); } };
  const copyIdx = async () => { await copyText(libIndexInstr(ix, data.toolDir || '')); say('已复制做说明和预览的指令，粘给 agent'); };
  return (
    <div className="lib">
      <p className="libnote">多个项目共用的第三方素材（素材网站、素材包、买的模板、插件安装包）放在这里，一份只存一次。往库里加东西：扔进库的 <b>临时存储</b>，agent 按「分类手册」出方案，你在这里确认。已经被项目用着的包不挪、不改名。</p>
      {ix && <div className="libidx">
        <div className="libidxh"><b>总索引</b><span>{ix.包数} 个包 · 做好说明和预览的 {ix.已做}{ix.散件 ? ` · 散件 ${ix.散件}` : ''}</span><span className="vsp" />
          <button className="mini ghost" onClick={() => rpc('open', { root: data.root, rel: '素材索引.md' }).catch(e => say(e.message, 'err'))}><Icon n="open" size={12} />打开素材索引</button>
          <button className="mini ghost" onClick={rebuild} title="重新数一遍库里的包、读每个包的说明和预览">重建</button></div>
        <p className="rhint">agent 找素材：<code>hub lib find 关键词</code>，先读包里的说明、看拼图，不用逐个打开原图。你说「去看通用库」时它就照这个找。</p>
        {ix.待做.length > 0 && <div className="libtodo">
          <div className="libidxh"><span className="dot amber" /><b>{ix.待做.length} 个包还没做说明和预览</b><span className="vsp" /><button className="mini" onClick={copyIdx}><Icon n="copy" size={12} />复制做索引指令</button></div>
          {ix.待做.slice(0, 12).map(p => <button key={p.rel} className="libtodoi" onClick={() => open(p.rel)} title={`打开 ${p.rel}`}><span className="libname">{p.名称}</span><span className="rhint">{p.rel.split('/').slice(0, -1).join(' / ')} · {p.文件数} 个文件 {fmtB(p.大小)} · 缺{p.缺.join('、')}{p.新到 ? ' · 新到' : ''}</span></button>)}
          {ix.待做.length > 12 && <div className="rhint">……还有 {ix.待做.length - 12} 个，在素材索引里</div>}
        </div>}
      </div>}
      {!o && <div className="mempty">正在读取…</div>}
      {o && <div className="libgrid">
        {o.分类.map(c => (
          <div key={c.名称} className="libcat">
            <button className="libhead" onClick={() => open(c.名称)} title={`打开 ${c.名称}`}><span className="libname">{c.名称}</span><span className="libdesc">{c.说明}</span><Icon n="open" size={13} /></button>
            <div className="libsubs">
              {c.小类.map(s => <button key={s.名称} className={`libsub${s.项 ? ' has' : ''}`} onClick={() => open(`${c.名称}/${s.名称}`)} title={`打开 ${c.名称}\\${s.名称}`}>{s.名称}{s.项 ? <b>{s.项}</b> : null}</button>)}
              {!c.小类.length && <span className="libempty">{c.包数 ? `${c.包数} 项` : ''}{c.提示 ? `（${c.提示}）` : ''}</span>}
              {c.散放 > 0 && <span className="libwarn">散放 {c.散放} 个文件（应放进小类）</span>}
            </div>
          </div>
        ))}
      </div>}
    </div>
  );
}
