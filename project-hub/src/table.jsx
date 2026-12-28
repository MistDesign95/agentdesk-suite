import React, { useEffect, useImperativeHandle, useMemo, useRef, useState, forwardRef } from 'react';
import { Glyph, Icon, laneColor } from './glyphs.jsx';
import { fileUrl, store } from './api.js';
import { shortTime, imageOf, mediaOf, peopleOf } from './cards.jsx';
import { TYPES } from '../lib/schema.mjs';
import { TABLE_TYPES, DEFAULT_TYPES, COLUMNS, FIXED_COLS, DEFAULT_COLS, GROUPS, EDITABLE, whoField, tableRows, groupRows, toCSV, cellText } from '../lib/table.mjs';

const A = v => (Array.isArray(v) ? v : v ? [v] : []);
const COL_NOTE = { 预览: '版本的缩略图', 谁: '执行人（工作包是接手的人）', 关联: '基于哪一版、解决哪些需求、工作包范围', 文件: '版本对应的工程文件' };

export const TableView = forwardRef(function TableView({ data, byId, lines, selected, picked, showDead, showDone, showVoid, rev, onSelect, onPick, onSave, onCopyPointer, onOpenViewer, onEditLine, onAddReq, onDropFiles, say }, ref) {
  const ro = !!data.sample;
  const [types, setTypesRaw] = useState(() => store.get('hub.t.types', DEFAULT_TYPES));
  const [cols, setColsRaw] = useState(() => store.get('hub.t.cols', DEFAULT_COLS));
  const [by, setByRaw] = useState(() => store.get('hub.t.group', '线'));
  const [sort, setSortRaw] = useState(() => store.get('hub.t.sort', null));
  const [q, setQ] = useState('');
  const [fold, setFoldRaw] = useState(() => store.get(`hub.t.fold.${data.root}`, {}));
  const [menu, setMenu] = useState('');
  const [edit, setEdit] = useState(null);
  const [dropKey, setDropKey] = useState(null);
  const box = useRef(null);
  const clickWait = useRef(null);
  const cancelClick = () => { if (clickWait.current) { clearTimeout(clickWait.current); clickWait.current = null; } };
  const setTypes = v => { setTypesRaw(v); store.set('hub.t.types', v); };
  const setCols = v => { setColsRaw(v); store.set('hub.t.cols', v); };
  const setBy = v => { setByRaw(v); store.set('hub.t.group', v); };
  const setSort = v => { setSortRaw(v); store.set('hub.t.sort', v); };
  const setFold = v => { setFoldRaw(v); store.set(`hub.t.fold.${data.root}`, v); };

  const people = useMemo(() => ['用户', ...peopleOf(data.cards)], [data.cards]);
  const lineName = id => byId[id]?.fields.名称 || id;
  const rows = useMemo(() => tableRows(data.cards, { types, q, showDead, showDone, showVoid, sort }), [data.cards, types, q, showDead, showDone, showVoid, sort]);
  const groups = useMemo(() => groupRows(rows, by, data.cards, { keepEmpty: !q.trim() && DEFAULT_TYPES.every(t => types.includes(t)) }), [rows, by, data.cards, q, types]);
  const count = useMemo(() => Object.fromEntries(TABLE_TYPES.map(t => [t, tableRows(data.cards, { types: [t], showDead, showDone, showVoid }).length])), [data.cards, showDead, showDone, showVoid]);
  const shown = COLUMNS.filter(k => FIXED_COLS.includes(k) || cols.includes(k));

  useImperativeHandle(ref, () => ({
    focus(id) {
      const c = byId[id]; if (!c) return;
      const g = groups.find(x => x.rows.some(r => r.id === id));
      if (g && fold[g.key ?? '_all']) setFold({ ...fold, [g.key ?? '_all']: false });
      setTimeout(() => { const el = box.current?.querySelector(`tr[data-id="${id}"]`); if (el) el.scrollIntoView({ block: 'center' }); }, 60);
    },
    fit() {}, zoom100() {},
  }), [groups, fold, byId]);

  useEffect(() => { const h = () => setMenu(''); window.addEventListener('click', h); return () => window.removeEventListener('click', h); }, []);

  const clickSort = k => {
    if (k === '预览') return;
    if (!sort || sort.k !== k) setSort({ k, dir: 'asc' });
    else if (sort.dir === 'asc') setSort({ k, dir: 'desc' });
    else setSort(null);
  };
  const save = (c, k, v) => {
    const field = k === '谁' ? whoField(c) : k;
    const old = k === '线' ? (c.fields.线 || '') : String(c.fields[field] || '');
    if (String(v) === old) return;
    onSave(c.id, { [field]: v }, {});
  };
  const exportCSV = () => {
    const csv = '﻿' + toCSV(rows, shown, data.cards);
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    a.download = `${data.project.fields.名称 || '项目'}-台账表格-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    say(`已导出 ${rows.length} 行（在浏览器的下载里）`);
  };
  const stop = e => e.stopPropagation();

  const cell = (c, k) => {
    const f = c.fields; const can = !ro && (EDITABLE[c.type] || []).includes(k);
    switch (k) {
      case '编号': return <span className="tid"><Glyph type={c.type} s={f.状态} /><span className="id">{c.id}</span></span>;
      case '预览': {
        if (c.type !== 'V') return null;
        const img = f.预览 || imageOf(c);
        return img ? <img className="tthumb" src={fileUrl(data.root, img) + `&v=${rev}`} alt="" loading="lazy" draggable={false} /> : <span className="tdim">{mediaOf(c).length ? '视频' : '—'}</span>;
      }
      case '标题': {
        if (edit && edit.id === c.id && edit.k === '标题') {
          return <input className="tin" autoFocus value={edit.v} onClick={stop} onDoubleClick={stop} onChange={e => setEdit({ ...edit, v: e.target.value })}
            onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); if (edit.v.trim()) save(c, '标题', edit.v.trim()); setEdit(null); } if (e.key === 'Escape') setEdit(null); }}
            onBlur={() => { if (edit.v.trim()) save(c, '标题', edit.v.trim()); setEdit(null); }} aria-label="标题" />;
        }
        return <span className={`ttitle${can ? ' can' : ''}`} title={can ? '双击改标题' : undefined} onDoubleClick={e => { if (!can) return; e.stopPropagation(); cancelClick(); setEdit({ id: c.id, k: '标题', v: f.标题 || '' }); }}>{f.标题 || <span className="tdim">（没标题）</span>}</span>;
      }
      case '类型': return <span className="tdim2">{TYPES[c.type]?.name}</span>;
      case '线': {
        if (!can) return <span className="tline" style={{ '--lc': laneColor(f.线 || '_') }}>{cellText(c, '线', lineName)}</span>;
        const v = c.type === 'D' && !f.线 ? '全局' : f.线 || '';
        return <select className="tsel tline" style={{ '--lc': laneColor(v || '_') }} value={v} onClick={stop} onChange={e => save(c, '线', e.target.value)} aria-label={`${c.id} 的执行线`}>
          {c.type === 'D' ? <option value="全局">全局</option> : <option value="">未归线</option>}
          {lines.map(l => <option key={l.id} value={l.id}>{l.id} {l.fields.名称}</option>)}
          {v && v !== '全局' && !lines.some(l => l.id === v) && <option value={v}>{v}（已不在）</option>}
        </select>;
      }
      case '状态': {
        const sts = TYPES[c.type]?.statuses || [];
        if (!can || !sts.length) return f.状态 ? <span className={`tst st-${f.状态}`}>{f.状态}</span> : null;
        return <select className={`tsel tst st-${f.状态}`} value={f.状态 || ''} onClick={stop} onChange={e => save(c, '状态', e.target.value)} aria-label={`${c.id} 的状态`}>
          {sts.map(s => <option key={s}>{s}</option>)}
        </select>;
      }
      case '谁': {
        const cur = f[whoField(c)] || '';
        if (!can) return cur ? <span>{cur === '用户' ? '你' : cur}</span> : null;
        if (edit && edit.id === c.id && edit.k === '谁') {
          return <input className="tin" autoFocus list="tpeople" value={edit.v} onClick={stop} onChange={e => setEdit({ ...edit, v: e.target.value })}
            onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); save(c, '谁', edit.v.trim()); setEdit(null); } if (e.key === 'Escape') setEdit(null); }}
            onBlur={() => { save(c, '谁', edit.v.trim()); setEdit(null); }} aria-label="谁来做" />;
        }
        return <button className="twho" onClick={e => { e.stopPropagation(); setEdit({ id: c.id, k: '谁', v: cur }); }} title="点一下改">{cur ? (cur === '用户' ? '你' : cur) : <span className="tdim">还没定</span>}</button>;
      }
      case '关联': {
        const refs = [];
        if (f.基于) refs.push(['基于', f.基于]);
        for (const x of A(f.解决)) refs.push(['解决', x]);
        for (const x of A(f.范围)) refs.push(['范围', x]);
        if (f.工作包) refs.push(['工作包', f.工作包]);
        return <span className="trefs">{refs.map(([how, id], i) => <button key={i} className="tref" onClick={e => { e.stopPropagation(); if (byId[id]) onSelect(id); }} title={`${how} ${id} ${byId[id]?.fields.标题 || ''}`}>{how === '基于' ? '← ' : ''}{id}</button>)}</span>;
      }
      case '文件': { const fs = A(f.文件); return fs.length ? <span className="tfile" title={fs.join('\n')}>{fs[0].split('/').pop()}{fs.length > 1 ? <em> +{fs.length - 1}</em> : null}</span> : null; }
      case '软件': return <span className="tdim2">{A(f.软件).join(' ')}</span>;
      case '创建': return <span className="tnum">{shortTime(f.创建)}</span>;
      case '更新': return <span className="tnum">{shortTime(f.更新)}</span>;
      default: return null;
    }
  };

  const onDrag = key => e => { if (ro || by !== '线' || ![...e.dataTransfer.types].includes('Files')) return; e.preventDefault(); setDropKey(key); };
  const onDrop = key => e => { if (ro || by !== '线') return; e.preventDefault(); setDropKey(null); if (e.dataTransfer.files.length) onDropFiles([...e.dataTransfer.files], key && key !== '全局' ? key : '_'); };

  return (
    <div className="tview" ref={box}>
      <div className="tbar" onClick={stop}>
        <label className="tsearch"><Icon n="search" size={13} /><input value={q} onChange={e => setQ(e.target.value)} placeholder="搜编号、标题、文件、谁…" aria-label="搜索" />{q && <button className="mini ghost" onClick={() => setQ('')} aria-label="清空">×</button>}</label>
        <span className="ttypes" role="group" aria-label="卡片类型">
          {TABLE_TYPES.map(t => <button key={t} className={`ttype${types.includes(t) ? ' on' : ''}`} aria-pressed={types.includes(t)}
            onClick={() => setTypes(types.includes(t) ? types.filter(x => x !== t) : [...types, t])}
            title={t === 'H' ? '交班卡（画布上不显示）' : undefined}><Glyph type={t} />{TYPES[t]?.name}<b>{count[t] || 0}</b></button>)}
        </span>
        <label className="tgroupsel">分组<select value={by} onChange={e => setBy(e.target.value)} aria-label="分组">{GROUPS.map(g => <option key={g} value={g}>{g === '不分组' ? '不分组' : `按${g}`}</option>)}</select></label>
        <span className="popwrap">
          <button className="chip2" onClick={() => setMenu(menu === 'cols' ? '' : 'cols')} aria-expanded={menu === 'cols'}>字段<Icon n="chev" size={12} /></button>
          {menu === 'cols' && <div className="pop tcolpop">
            {COLUMNS.filter(k => !FIXED_COLS.includes(k)).map(k => <label key={k} className="tog tcolrow"><input type="checkbox" checked={cols.includes(k)} onChange={e => setCols(e.target.checked ? [...cols, k] : cols.filter(x => x !== k))} />{k}{COL_NOTE[k] && <em>{COL_NOTE[k]}</em>}</label>)}
            <button className="mini ghost" onClick={() => setCols(DEFAULT_COLS)}>恢复默认</button>
          </div>}
        </span>
        <button className="chip2" onClick={exportCSV} title="把现在表格里的行（按当前筛选和排序）导出成 CSV，Excel 能直接打开"><Icon n="download" size={13} />导出 CSV</button>
        <span className="tcount">{rows.length} 行{sort ? <> · 按{sort.k}{sort.dir === 'desc' ? '倒序' : '排序'}<button className="mini ghost" onClick={() => setSort(null)}>取消排序</button></> : null}</span>
      </div>
      <div className="tscroll">
        <table className="tgrid">
          <thead><tr>
            {shown.map(k => <th key={k} className={`c-${k}${sort && sort.k === k ? ' sorted' : ''}`} onClick={() => clickSort(k)} title={k === '预览' ? undefined : '点一下排序，再点倒序，第三下取消'}>{k}{sort && sort.k === k ? (sort.dir === 'desc' ? ' ↓' : ' ↑') : ''}</th>)}
            <th className="c-act" aria-label="操作" />
          </tr></thead>
          {groups.map(g => {
            const gk = g.key ?? '_all'; const closed = !!fold[gk];
            return <tbody key={gk} className={dropKey === g.key ? 'dropping' : ''} onDragOver={onDrag(g.key)} onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget)) setDropKey(null); }} onDrop={onDrop(g.key)}>
              {g.key !== null && <tr className="tgrouprow" style={{ '--lc': by === '线' ? laneColor(g.key || '_') : 'var(--line-2)' }}>
                <td colSpan={shown.length + 1}>
                  <span className="tgh">
                    <button className="lanetoggle" onClick={() => setFold({ ...fold, [gk]: !closed })} aria-label={closed ? '展开' : '收起'}><Icon n={closed ? 'chevr' : 'chev'} size={14} /></button>
                    <span className="tgname">{g.name}</span>
                    {g.line && g.line.fields.状态 !== '进行中' && <span className="lstatus">{g.line.fields.状态}</span>}
                    <span className="tgcount">{g.rows.length}</span>
                    {g.line && !ro && <button className="mini ghost" onClick={() => onAddReq(g.key)}><Icon n="plus" size={12} />需求</button>}
                    {g.line && <button className="mini ghost" onClick={() => onCopyPointer(g.key)} title="复制指令：指向这条线的一句话，粘给 agent 再说要做什么"><Icon n="copy" size={12} />指令</button>}
                    {g.line && !ro && <button className="mini ghost" onClick={() => onEditLine(g.key)} title="改名、改目标和对应文件夹、删除这条线" aria-label={`编辑执行线 ${g.key}`}><Icon n="more" size={12} /></button>}
                    {dropKey === g.key && <span className="drophint">松开登记成版本</span>}
                  </span>
                </td>
              </tr>}
              {!closed && g.rows.map(c => (
                <tr key={c.id} data-id={c.id} className={`tbrow t-${c.type}${selected === c.id ? ' on' : ''}${picked.has(c.id) ? ' picked' : ''}`}
                  onClick={e => {
                    if ((e.shiftKey || e.ctrlKey || e.metaKey) && c.type === 'R') return onPick(c.id);
                    cancelClick();
                    if (selected) return onSelect(c.id);
                    clickWait.current = setTimeout(() => { clickWait.current = null; onSelect(c.id); }, 260);
                  }}
                  onDoubleClick={() => { cancelClick(); if (c.type === 'V') onOpenViewer(c.id); else onSelect(c.id); }}>
                  {shown.map(k => <td key={k} className={`c-${k}`}>{cell(c, k)}</td>)}
                  <td className="c-act">
                    {c.type === 'V' && mediaOf(c).length > 0 && <button className="tact" onClick={e => { e.stopPropagation(); onOpenViewer(c.id); }} title="放大审阅、批注" aria-label={`审阅 ${c.id}`}><Icon n="eye" size={13} /></button>}
                    <button className="tact" onClick={e => { e.stopPropagation(); onCopyPointer(c.id); }} title="复制指令：指向这张卡的一句话" aria-label={`复制指向 ${c.id} 的指令`}><Icon n="copy" size={13} /></button>
                  </td>
                </tr>
              ))}
              {!closed && !g.rows.length && <tr className="tempty"><td colSpan={shown.length + 1}>这条线上还没有卡{!ro ? '：把渲染、截图、工程文件拖到这里，登记成这条线的版本' : ''}</td></tr>}
            </tbody>;
          })}
          {!rows.length && !groups.some(g => g.line) && <tbody><tr className="tempty"><td colSpan={shown.length + 1}>{q ? '没有对得上的卡' : '没有要列的卡（看看上面的类型是不是都关了，或者在视图设置里打开「历史版本」「显示已完成」「显示废弃」）'}</td></tr></tbody>}
        </table>
        <datalist id="tpeople">{people.map(p => <option key={p} value={p} />)}</datalist>
      </div>
    </div>
  );
});
