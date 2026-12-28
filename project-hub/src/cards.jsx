import React, { useRef, useState } from 'react';
import { Glyph, Icon } from './glyphs.jsx';
import { fileUrl } from './api.js';

const VIDEO = /\.(mp4|m4v|mov|webm)$/i;
const IMAGE = /\.(png|jpe?g|webp|gif|bmp)$/i;
export const arr = v => (Array.isArray(v) ? v : v ? [v] : []);
export function shortTime(s) { const m = String(s || '').match(/\d{4}-(\d{2})-(\d{2})(?: (\d{2}:\d{2}))?/); return m ? `${+m[1]}-${+m[2]}${m[3] ? ' ' + m[3] : ''}` : ''; }
export function mediaOf(c) { return [...arr(c.fields.小样), ...arr(c.fields.文件)].filter(f => VIDEO.test(f) || IMAGE.test(f)); }
export function videoOf(c) { return mediaOf(c).find(f => VIDEO.test(f)); }
export function imageOf(c) { return mediaOf(c).find(f => IMAGE.test(f)); }
const who = s => (s === '用户' ? '你' : s || '');

export function peopleOf(cards) {
  const s = new Set(['Claude', 'Codex']);
  for (const c of cards || []) for (const k of ['执行人', '接手']) { const v = c.fields && c.fields[k]; if (v && v !== '用户') s.add(String(v)); }
  return [...s];
}

function Who({ s }) {
  if (!s) return null;
  return <span className={`who ${s === '用户' ? 'me' : 'agent'}`}><Icon n={s === '用户' ? 'user' : 'bot'} size={11} />{who(s)}</span>;
}

function VersionCard({ c, root, dead, rev }) {
  const f = c.fields;
  const [hover, setHover] = useState(false);
  const vid = videoOf(c);
  const img = f.预览 || imageOf(c);
  const sw = arr(f.软件).join(' ');
  if (dead) {
    return (
      <div className="vdead">
        <div className="row"><Glyph type="V" s={f.状态} /><span className="id">{c.id}</span><span className="t1">{f.标题}</span></div>
        <div className="meta">{f.状态} · {shortTime(f.创建)}{f.基于 ? ` · ← ${f.基于}` : ''}</div>
      </div>
    );
  }
  return (
    <div className="vcard" onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}>
      <div className="thumb">
        {hover && vid ? <video src={fileUrl(root, vid)} muted autoPlay loop playsInline poster={img ? fileUrl(root, img) + `&v=${rev}` : undefined} />
          : img ? <img src={fileUrl(root, img) + `&v=${rev}`} alt="" draggable={false} loading="lazy" />
            : <div className="noimg"><span>{sw || '没有预览'}</span></div>}
        <div className="tag tl"><Glyph type="V" s={f.状态} /><span className="id">{c.id}</span></div>
        <div className={`tag tr st-${f.状态}`}>{f.建议 ? `建议${f.建议}` : f.状态}</div>
        {vid && !hover && <div className="tag bl">视频 · 悬停播放</div>}
        {sw && <div className="tag br">{sw}</div>}
      </div>
      <div className="vtext">
        <div className="t2">{f.标题}</div>
        <div className="meta"><Who s={f.执行人} /><span>{shortTime(f.创建)}</span>{f.基于 && <span>← {f.基于}</span>}{arr(f.解决).length > 0 && <span>解决 {arr(f.解决).join(' ')}</span>}</div>
      </div>
    </div>
  );
}

function ReqCard({ c, picked }) {
  const f = c.fields;
  return (
    <div className={`rcard${picked ? ' picked' : ''}`}>
      <div className="row"><Glyph type="R" s={f.状态} /><span className="id">{c.id}</span><span className="st">{f.状态}</span><Who s={f.执行人} /></div>
      <div className="t2">{f.标题}</div>
    </div>
  );
}

function PackCard({ c, onCopy }) {
  const f = c.fields;
  return (
    <div className="wcard">
      <div className="row"><Glyph type="W" s={f.状态} /><span className="id">{c.id}</span><span className="st">{f.状态}</span><Who s={f.接手} /></div>
      <div className="t2">{f.标题}</div>
      <div className="foot">
        <span className="scope">{arr(f.范围).join(' ') || '没有指定需求'}</span>
        <button className="mini" onPointerDown={e => e.stopPropagation()} onClick={e => { e.stopPropagation(); onCopy(c.id); }} title="复制一行接班口令，粘给新会话"><Icon n="copy" size={12} />接班口令</button>
      </div>
    </div>
  );
}

function DecisionCard({ c }) {
  return (
    <div className="dcard">
      <div className="row"><Glyph type="D" /><span className="id">{c.id}</span><span className="st">决定</span></div>
      <div className="t1">{c.fields.标题}</div>
    </div>
  );
}

function CaptureCard({ c, onAct, readonly }) {
  const f = c.fields;
  return (
    <div className={`ccard${f.提醒 === '是' ? ' warn' : ''}`}>
      <div className="row"><Glyph type="C" /><span className="id">{c.id}</span><span className="t1">{f.标题}</span></div>
      <div className="foot">
        <span className="meta">{f.来源 === '对账' ? '对账 ' : ''}{shortTime(f.创建)}</span>
        {f.状态 === '未确认' && !readonly && <span className="acts">
          <button className="mini" onPointerDown={e => e.stopPropagation()} onClick={e => { e.stopPropagation(); onAct(c.id, '已确认'); }}>知道了</button>
          <button className="mini ghost" onPointerDown={e => e.stopPropagation()} onClick={e => { e.stopPropagation(); onAct(c.id, '忽略'); }}>忽略</button>
        </span>}
      </div>
    </div>
  );
}

export function CardBody({ c, node, root, picked, onCopy, onAct, rev, readonly }) {
  if (c.type === 'V') return <VersionCard c={c} root={root} dead={node.kind === 'Vdead'} rev={rev} />;
  if (c.type === 'R') return <ReqCard c={c} picked={picked} />;
  if (c.type === 'W') return <PackCard c={c} onCopy={onCopy} />;
  if (c.type === 'D') return <DecisionCard c={c} />;
  if (c.type === 'C') return <CaptureCard c={c} onAct={onAct} readonly={readonly} />;
  return <div className="dcard"><div className="row"><span className="id">{c.id}</span></div><div className="t1">{c.fields.标题}</div></div>;
}
