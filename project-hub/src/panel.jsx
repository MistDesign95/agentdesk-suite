import React, { useEffect, useMemo, useState } from 'react';
import { Glyph, Icon } from './glyphs.jsx';
import { fileUrl, rpc } from './api.js';
import { arr, shortTime, videoOf, imageOf, peopleOf } from './cards.jsx';
import { TYPES, SCORE_FIELDS, SCORE_NOTE, ATTRIBUTIONS, ATTR_EXECUTOR } from '../lib/schema.mjs';
import { sections as parseSections } from '../lib/fm.mjs';
import { pendingReqs, chainBefore } from '../lib/chain.mjs';

const EDITABLE = {
  R: ['标题', '线', '状态', '执行人'],
  V: ['标题', '线', '状态', '执行人', '工作包', '基于', '解决', '软件', '技能', '模型'],
  D: ['标题', '线', '状态'],
  W: ['标题', '线', '状态', '接手', '范围', '画面级别'],
  H: ['标题'],
  C: ['标题', '线', '状态'],
  A: ['标题', '线', '状态', '路径'],
};
const LISTF = new Set(['解决', '软件', '范围', '路径', '技能']);

function Rate({ c, onSave }) {
  const f = c.fields;
  const attrs = arr(f.归因);
  const bad = f.状态 === '废弃' || attrs.length > 0;
  const [open, setOpen] = useState(bad);
  const [why, setWhy] = useState(f.归因说明 || '');
  useEffect(() => { setOpen(f.状态 === '废弃' || arr(f.归因).length > 0); setWhy(f.归因说明 || ''); }, [c.id, f.更新]);
  const score = k => {
    const v = +f[k] || 0;
    return (
      <div className="rrow" key={k}>
        <span className="rlab" title={SCORE_NOTE[k]}>{k}</span>
        {[1, 2, 3, 4, 5].map(n => <button key={n} type="button" className={`rdot${n <= v ? ' on' : ''}`} title={`${k} ${n} 分${n === v ? '（再点一次清掉）' : ''}`} aria-label={`${k} ${n} 分`} onClick={() => onSave(c.id, { [k]: n === v ? '' : String(n) }, {})} />)}
        <span className="rv">{v ? `${v} 分` : '没打'}</span>
      </div>
    );
  };
  const toggle = a => onSave(c.id, { 归因: attrs.includes(a) ? attrs.filter(x => x !== a) : [...attrs, a] }, {});
  return (
    <div className="rate">
      <details><summary>历史评分</summary>{SCORE_FIELDS.map(score)}</details>
      {open ? (
        <div className="rattr">
          <span className="rlab">归因</span>
          <div className="rchips">{ATTRIBUTIONS.map(a => <button key={a} type="button" className={`chip${attrs.includes(a) ? ' on' : ''}${ATTR_EXECUTOR.includes(a) ? ' exec' : ''}`} title={ATTR_EXECUTOR.includes(a) ? '算在执行方（专家、技能、模型）头上' : '不算在执行方头上'} onClick={() => toggle(a)}>{a}</button>)}</div>
          <input className="rwhy" value={why} placeholder="一句话（可不写），回车保存" onChange={e => setWhy(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && why !== (f.归因说明 || '')) onSave(c.id, { 归因说明: why }, {}); }} onBlur={() => { if (why !== (f.归因说明 || '')) onSave(c.id, { 归因说明: why }, {}); }} />
        </div>
      ) : <button type="button" className="linkish rmore" onClick={() => setOpen(true)}>这版有问题？标归因</button>}
    </div>
  );
}

const CLIENT_KINDS = ['已发甲方', '甲方过了', '甲方要求修改'];
function ClientEvents({ root, card, sample }) {
  const [events, setEvents] = useState([]);
  const [kind, setKind] = useState(CLIENT_KINDS[0]);
  const [quote, setQuote] = useState('');
  const [scope, setScope] = useState('');
  const [ref, setRef] = useState('');
  const [status, setStatus] = useState('');
  useEffect(() => {
    let current = true;
    rpc('clientEvents', { root, id: card.id }).then(rows => { if (current) setEvents(rows); }).catch(error => { if (current) setStatus(error.message); });
    return () => { current = false; };
  }, [root, card.id, card.fields.更新]);
  async function submit(e) {
    e.preventDefault(); setStatus('正在记录');
    try {
      const row = await rpc('clientEvent', { root, id: card.id, kind, 原话: quote, 范围: scope, 来源: ref });
      setEvents(rows => rows.some(x => x.id === row.id) ? rows : [...rows, row]);
      setQuote(''); setStatus('已记录');
    } catch (error) { setStatus(error.message); }
  }
  return <details className="rate"><summary>甲方事件{events.length ? `（${events.length}）` : ''}</summary>
    {events.map(e => <p key={e.id}>{e.kind} · {e.scope.join('、')} · {e.time}<br />{e.text}{e.ref && <> · {e.ref}</>}</p>)}
    {!sample && <form onSubmit={submit}>
      <label>事件 <select value={kind} onChange={e => setKind(e.target.value)}>{CLIENT_KINDS.map(x => <option key={x}>{x}</option>)}</select></label>
      <label>范围 <input required value={scope} onChange={e => setScope(e.target.value)} placeholder={kind === '甲方要求修改' ? 'R001、F003-2' : '整版、完成标准编号或需求编号'} /></label>
      <label>原话 <textarea required value={quote} onChange={e => setQuote(e.target.value)} /></label>
      <label>来源 <input value={ref} onChange={e => setRef(e.target.value)} /></label>
      <button type="submit" className="mini" disabled={status === '正在记录'}>登记</button>
    </form>}
    {status && <p role="status">{status}</p>}
  </details>;
}

export function Panel({ c, data, lines, onClose, onSave, onCopyHandoff, onCopyBrief, onCopyPointer, onCopyReview, onRestore, onReveal, onOpen, onUnpin, pinned, rev, onFocus, onOpenViewer, exps = [], onExp }) {
  const T = TYPES[c.type];
  const f = c.fields;
  const secNames = T ? T.sections : [];
  const secs = useMemo(() => Object.fromEntries(parseSections(c.body).map(s => [s.name, s.text])), [c.body]);
  const [draft, setDraft] = useState({});
  const [sdraft, setSdraft] = useState({});
  useEffect(() => { setDraft({}); setSdraft({}); }, [c.id, c.fields.更新]);
  const dirty = Object.keys(draft).length || Object.keys(sdraft).length;
  const val = k => (k in draft ? draft[k] : LISTF.has(k) ? arr(f[k]).join(', ') : f[k] ?? '');
  const set = (k, v) => setDraft(d => ({ ...d, [k]: v }));
  const save = () => { if (!dirty) return; onSave(c.id, draft, sdraft); };
  const quick = st => onSave(c.id, { 状态: st }, {});
  useEffect(() => {
    const h = e => { if ((e.ctrlKey || e.metaKey) && e.key === 's') { e.preventDefault(); save(); } };
    window.addEventListener('keydown', h); return () => window.removeEventListener('keydown', h);
  });
  const locked = new Set(arr(f.用户改过));
  const records = (secs['记录'] || '').split('\n').filter(Boolean).slice(-10).reverse();
  const vid = c.type === 'V' && videoOf(c);
  const img = c.type === 'V' && (f.预览 || imageOf(c));
  const statuses = T ? T.statuses : [];

  return (
    <aside className="panel" aria-label={`${c.id} 详情`}>
      <header>
        <div className="ptitle"><Glyph type={c.type} s={f.状态} size={14} /><span className="id">{c.id}</span><span className="kind">{T ? T.name : ''}</span></div>
        <button className="icon" onClick={onClose} aria-label="关闭"><Icon n="close" /></button>
      </header>
      <div className="pscroll">
        {c.type === 'V' && (vid || img) && (
          <button className="pmedia" onClick={() => onOpenViewer(c.id)} title="放大审阅、批注（也可以在画布上双击版本卡）">
            {img ? <img src={fileUrl(data.root, img) + `&v=${rev}`} alt="" /> : <video src={fileUrl(data.root, vid)} muted playsInline preload="metadata" />}
            <span className="pmhint"><Icon n="eye" size={13} />放大审阅 · 批注</span>
          </button>
        )}
        {f.建议 && <div className="notice">agent 建议把它设为「{f.建议}」。{['定稿', '废弃', '作废', '撤销'].includes(f.建议) ? '这个只有你能定：' : ''}<button className="mini" onClick={() => quick(f.建议)}>设为{f.建议}</button></div>}

        {c.type === 'V' && !data.sample && (
          <div className="quick">
            {['当前', '定稿', '过版', '废弃'].filter(s => s !== f.状态).map(s => <button key={s} className={`chip st-${s}`} onClick={() => quick(s)}><Glyph type="V" s={s} />设为{s}</button>)}
          </div>
        )}
        {c.type === 'V' && !data.sample && <Rate c={c} onSave={onSave} />}
        {c.type === 'V' && <ClientEvents key={c.id} root={data.root} card={c} sample={data.sample} />}
        {c.type === 'V' && ['待审', '当前'].includes(f.状态) && (() => {
          const rs = pendingReqs(data.cards, c); if (!rs.length) return null;
          const older = chainBefore(data.cards, c).filter(x => x.fields.状态 === '过版' && arr(x.fields.解决).some(r => rs.includes(String(r).toUpperCase()))).length;
          return <div className="pchain">这一版累计、还等你看的需求：{rs.map(id => <button key={id} type="button" className="mini ghost" onClick={() => onFocus && onFocus(id)}>{id}</button>)}
            <br />设为当前 / 定稿时，这些需求跟着标完成{older ? `（含同工程 ${older} 个旧版本处理的）` : ''}。</div>;
        })()}
        {c.type === 'R' && !data.sample && (
          <div className="quick">
            {['待做', '在做', '完成', '作废'].filter(s => s !== f.状态).map(s => <button key={s} className="chip" onClick={() => quick(s)}><Glyph type="R" s={s} />{s}</button>)}
          </div>
        )}
        {c.type === 'C' && f.状态 === '未确认' && !data.sample && (
          <div className="quick"><button className="chip" onClick={() => quick('已确认')}>知道了</button><button className="chip" onClick={() => quick('忽略')}>忽略</button></div>
        )}
        {c.type === 'W' && (
          <div className="quick">
            <button className="primary" onClick={() => onCopyHandoff(c.id)}><Icon n="copy" size={14} />复制接班口令</button>
            <button className="chip" onClick={() => onCopyBrief(c.id)}>复制完整交接包</button>
          </div>
        )}
        {c.type !== 'W' && (
          <div className="quick pcopy">
            <button className="chip" onClick={() => onCopyPointer(c.id)} title="一句话指向这张卡：粘给 agent，再接着说要它做什么"><Icon n="copy" size={13} />复制指令</button>
            <button className="chip" onClick={() => onCopyBrief(c.id)} title="把这张卡的完整内容复制出来，给读不到这台电脑文件的对话用">复制完整内容</button>
          </div>
        )}

        <div className="props">
          {(EDITABLE[c.type] || []).map(k => (
            <label key={k} className={`prop${k in draft ? ' changed' : ''}`}>
              <span className="k">{k}{locked.has(k) && <i title="你改过，agent 不会覆盖"> ·你改过</i>}</span>
              {k === '状态' && statuses.length ? (
                <select value={val(k)} onChange={e => set(k, e.target.value)} disabled={data.sample}>{statuses.map(s => <option key={s}>{s}</option>)}</select>
              ) : k === '线' ? (
                <select value={val(k)} onChange={e => set(k, e.target.value)} disabled={data.sample}>
                  <option value="">未归线</option>{c.type === 'D' && <option value="全局">全局</option>}
                  {lines.map(l => <option key={l.id} value={l.id}>{l.id} {l.fields.名称}</option>)}
                </select>
              ) : k === '画面级别' ? (
                <select value={val(k) || '文字'} onChange={e => set(k, e.target.value)} disabled={data.sample}>{['文字', '缩略图', '原图'].map(s => <option key={s}>{s}</option>)}</select>
              ) : (
                <input value={val(k)} list={['执行人', '接手'].includes(k) ? 'people' : undefined} onChange={e => set(k, e.target.value)} readOnly={data.sample}
                  placeholder={LISTF.has(k) ? '多个用逗号隔开' : ''} />
              )}
            </label>
          ))}
          <datalist id="people">{['用户', ...peopleOf(data.cards)].map(p => <option key={p} value={p} />)}</datalist>
        </div>

        {c.type === 'V' && (
          <FileList title="工程文件" items={arr(f.文件)} onReveal={onReveal} onOpen={onOpen} />
        )}
        {c.type === 'V' && arr(f.存档).length > 0 && (
          <div className="files">
            <div className="fh">存档<span>登记时存下的工程，在 _hub\历史</span></div>
            {arr(f.存档).map(x => <div key={x} className="file"><span className="fname" title={x}>{x.split('/').pop()}</span><button className="mini ghost" onClick={() => onReveal(x)}><Icon n="folder" size={12} /></button></div>)}
            {!data.sample && <button className="chip wide" onClick={() => onRestore(c.id)}><Icon n="undo" size={13} />恢复为工作版本</button>}
          </div>
        )}
        {c.type === 'V' && <FileList title="小样" items={arr(f.小样)} onReveal={onReveal} onOpen={onOpen} />}
        {c.type === 'V' && <Annotations c={c} data={data} onOpenViewer={onOpenViewer} />}
        {c.type === 'V' && <Checks c={c} data={data} onCopyReview={onCopyReview} onFocus={onFocus} />}
        {c.type === 'W' && <Acceptance c={c} data={data} onFocus={onFocus} />}
        {c.type === 'C' && <FileList title="涉及文件" items={arr(f.文件)} onReveal={onReveal} onOpen={onOpen} />}

        {secNames.filter(s => s !== '进度' || secs[s] || s in sdraft).map(s => (
          <label key={s} className={`sec${s in sdraft ? ' changed' : ''}`}>
            <span className="k">{s}</span>
            <textarea value={s in sdraft ? sdraft[s] : secs[s] || ''} rows={Math.min(8, Math.max(2, ((s in sdraft ? sdraft[s] : secs[s]) || '').split('\n').length + 1))}
              onChange={e => setSdraft(d => ({ ...d, [s]: e.target.value }))} readOnly={data.sample || c.type === 'C'}
              placeholder={PH[s] || ''} />
          </label>
        ))}

        {(exps.length > 0 || (!data.sample && onExp && c.type !== 'C')) && <div className="files pexp">
          <div className="fh">经验{exps.length ? `（${exps.length}）` : ''}<span>好用的做法、踩过的坑</span></div>
          {exps.map(e => <div key={e.id} className="pexpi"><span className={`rk k-${e.类}`}>{e.类}</span><span className="pexpt" title={`${e.id} · ${e.by} · ${e.时间}`}>{e.内容}</span></div>)}
          {!data.sample && onExp && <button className="chip wide" onClick={() => onExp(c.id)}><Icon n="bulb" size={13} />记一条经验（挂在 {c.id}）</button>}
        </div>}
        {pinned && !data.sample && <button className="chip wide" onClick={() => onUnpin(c.id)}><Icon n="pin" size={13} />恢复自动位置</button>}

        <div className="records">
          <div className="fh">记录<span>{shortTime(f.创建)} 建 · {shortTime(f.更新)} 改</span></div>
          {records.map((r, i) => <div key={i} className="rec">{r.replace(/^- /, '')}</div>)}
        </div>
      </div>
      {dirty > 0 && !data.sample && (
        <footer><span>有改动没保存</span><button className="ghostbtn" onClick={() => { setDraft({}); setSdraft({}); }}>撤销</button><button className="primary" onClick={save}>保存</button></footer>
      )}
    </aside>
  );
}

const PH = { 画面: '画面是什么样：构图、颜色、动效节奏、关键帧时间点。agent 读这段代替看图。', 改动: '这一版改了什么', 遗留: '还没解决的问题；后面还有活就写一行「下一步：…」', 进度: 'agent 轻交班时写的：做到哪、下一步、续接文档在哪', 说明: '要什么、为什么', 内容: '定下了什么', 要做: '这个包要做成什么', 不许碰: '这个会话不能动的东西', 完成标准: '一项一行，末尾写谁判（脚本 / 审核 / 自查 / 你）：\n输出 25fps 150 帧不缺帧｜脚本\n角色和地面没有穿插｜审核\n节奏对不对｜你', 做到: '做到哪了', 下一步: '下一步做什么', 坑: '踩过的坑' };

function Annotations({ c, data, onOpenViewer }) {
  const lines = (parseSections(c.body).find(s => s.name === '批注')?.text || '').split('\n').filter(l => /^- A\d+/.test(l));
  if (!lines.length) return null;
  return (
    <div className="files">
      <div className="fh">批注（{lines.length}）<span>点开看、复制或删除</span></div>
      <div className="pannos">
        {lines.map(l => {
          const id = l.match(/^- (A\d+)/)[1];
          const img = (l.match(/图 ([^｜\s]+)/) || [])[1];
          const txt = l.replace(/^- A\d+\s*/, '').replace(/｜.*$/, '');
          return <button key={id} className="panno" onClick={() => onOpenViewer(c.id, { startAnnotation: id })} title={txt}>
            {img && <img src={fileUrl(data.root, img)} alt="" loading="lazy" />}
            <span><b className="id">{id}</b> {txt}</span>
          </button>;
        })}
      </div>
    </div>
  );
}

function Checks({ c, data, onCopyReview, onFocus }) {
  const [xs, setXs] = useState(null);
  useEffect(() => { let live = true; rpc('checks', { root: data.root, id: c.id }).then(r => live && setXs(r)).catch(() => live && setXs([])); return () => { live = false; }; }, [c.id, c.fields.更新, data.root]);
  const [open, setOpen] = useState('');
  if (!xs) return null;
  if (!xs.length && data.sample) return null;
  return (
    <div className="files pchecks">
      <div className="fh">检查{xs.length ? `（${xs.length}）` : ''}<span>执行人自查 · 脚本 · 独立审核，只增不删</span></div>
      {!xs.length && <div className="pnone">还没有检查。{c.fields.工作包 ? `挂在 ${c.fields.工作包} 上，执行人会按完成标准查` : '没挂工作包'}；要找另一个会话审，复制审核口令给它。</div>}
      {xs.map(x => (
        <button key={x.id} type="button" className={`pck${open === x.id ? ' open' : ''}`} onClick={() => setOpen(open === x.id ? '' : x.id)} title="点开看查了什么、没查什么">
          <span className={`vd v-${x.结论}`}>{x.结论}</span>
          <span className={`way w-${x.方式}`}>{x.方式}</span>
          <span className="pckt">{(x.项 || []).length ? x.项.map(i => (i.n ? `第 ${i.n} 项` : i.要求)).join('、') : '整版'}<em>{x.by}{x.模型 ? ` · ${x.模型}` : ''} · {shortTime(x.时间)}</em></span>
          {open === x.id && <span className="pckd">
            {(x.项 || []).filter(i => i.n).map(i => <span key={i.n}>{i.n}. {i.要求}{i.判 ? `｜${i.判}` : ''}</span>)}
            {x.查了 && <span><b>查了</b>{x.查了}</span>}
            {x.没查 && <span><b>没查</b>{x.没查}</span>}
            {x.命令 && <span><b>命令</b><code>{x.命令}</code></span>}
            {x.说明 && <span><b>说明</b>{x.说明}</span>}
            {(x.证据 || []).map(e => /\.(png|jpe?g|webp|gif)$/i.test(e) ? <img key={e} src={fileUrl(data.root, e)} alt="" loading="lazy" /> : <span key={e}><b>证据</b>{e}</span>)}
          </span>}
        </button>
      ))}
      {!data.sample && onCopyReview && <button className="chip wide" onClick={() => onCopyReview(c.id)} title="给另一个会话（最好是另一家的模型）的一行话：它会读工具生成的审核单，只查不改"><Icon n="copy" size={13} />复制审核口令</button>}
    </div>
  );
}

const ACC_MARK = { 通过: '✓', 不通过: '✗', 无法判定: '?', 没查: '—', 还不算: '—', 等你看: '…', 你认了: '✓', 你没认: '✗', 还没有版本: '—' };

function Acceptance({ c, data, onFocus }) {
  const [a, setA] = useState(null);
  useEffect(() => { let live = true; rpc('acceptance', { root: data.root, id: c.id }).then(r => live && setA(r)).catch(() => live && setA(null)); return () => { live = false; }; }, [c.id, c.fields.更新, data.root, data.cards.length]);
  if (!a || (!a.rows.length && !a.调度)) return null;
  const d = a.调度;
  return (
    <div className="files pacc">
      {d && <div className={`pdisp who-${d.谁 || '无'}`}>
        <div className="pdh">调度<span>{d.谁 === '你' ? '等你' : d.谁 === '中台' ? '中台要做' : d.谁 === '执行人' ? '执行人在做' : ''}</span></div>
        <div className="pds">{d.阶段}</div>
        <div className="pdm">{[d.派给 && `派给 ${d.派给}${d.档案 ? `［专家档案第 ${d.档案.修订} 版${d.档案.状态 !== '在用' ? `，${d.档案.状态}` : ''}］` : ''}${d.派出 ? `（${String(d.派出).slice(5, 16)}）` : ''}`, d.接手 && `${d.接手} 在做`, d.返工 ? `返工 ${d.返工} 轮` : '', d.依赖 && d.依赖.length ? `依赖 ${d.依赖.map(x => x + (d.依赖没完.includes(x) ? '（没完）' : '✓')).join(' ')}` : ''].filter(Boolean).join('｜')}</div>
      </div>}
      {a.rows.length > 0 && <div className="fh">验收<span>{a.版本 ? <>最新一版 <button type="button" className="linkish" onClick={() => onFocus && onFocus(a.版本)}>{a.版本}</button></> : '还没有挂在这个包上的版本'}</span></div>}
      {a.rows.map(r => (
        <div key={r.n} className={`accr s-${r.状态}`} title={r.依据 || ''}>
          <span className="am">{ACC_MARK[r.状态] || ''}</span>
          <span className="at">{r.n}. {r.要求}</span>
          <span className={`way w-${r.判 || '无'}`}>{r.判 || '没写谁判'}</span>
          <span className="as">{r.状态}</span>
        </div>
      ))}
    </div>
  );
}

function FileList({ title, items, onReveal, onOpen }) {
  if (!items.length) return null;
  return (
    <div className="files">
      <div className="fh">{title}</div>
      {items.map(x => (
        <div key={x} className="file">
          <span className="fname" title={x}>{x.split('/').pop()}<em>{x.split('/').slice(0, -1).join('/')}</em></span>
          <button className="mini ghost" title="用默认软件打开" onClick={() => onOpen(x)}><Icon n="open" size={12} /></button>
          <button className="mini ghost" title="在文件夹中显示" onClick={() => onReveal(x)}><Icon n="folder" size={12} /></button>
        </div>
      ))}
    </div>
  );
}
