import React, { useEffect, useMemo, useState } from 'react';
import { fileUrl, rpc } from './api.js';
import { imageOf } from './cards.jsx';
import { Icon } from './glyphs.jsx';

const titleOf = shot => /^sc/i.test(shot) ? shot.toUpperCase() : shot;

function useShotRequest(root, shot, cards, scope) {
  const key = JSON.stringify([root, shot, scope]);
  const [result, setResult] = useState(null);
  useEffect(() => {
    if (!root) return;
    let active = true;
    rpc('shots', { root, shot, unassigned: scope === 'unassigned', showUnassigned: scope === 'overview' }).then(value => {
      if (active) setResult({ key, value });
    }).catch(error => {
      if (active) setResult({ key, error: error.message });
    });
    return () => { active = false; };
  }, [root, shot, cards, key, scope]);
  return result?.key === key ? result : null;
}

function ShotVersion({ root, row, card, shot, onOpen }) {
  const preview = card && (card.fields.预览 || imageOf(card));
  const url = preview && `${fileUrl(root, preview)}&v=${encodeURIComponent(card.fields.更新 || '')}`;
  const [failed, setFailed] = useState('');
  return <button type="button" className="shot-version" onClick={() => onOpen(row.id)} title={`${row.id} ${row.标题}`}>
    <span className="shot-version-image">{url && url !== failed ? <img src={url} alt="" loading="lazy" onError={() => setFailed(url)} /> : <span><Icon n="file" size={21} />暂无缩略图</span>}</span>
    <span className="shot-version-copy"><strong>{row.id} {row.标题}</strong><small>{row.状态}{shot && row.镜头.includes(shot) ? ' · 涉及本镜头' : ''}</small></span>
  </button>;
}

function ShotLane({ line, root, cards, shot, onOpenVersion, onOpenCard }) {
  const todo = line.需求.filter(req => ['待做', '在做'].includes(req.状态)).length;
  const review = line.需求.filter(req => req.状态 === '待审').length;
  const linked = line.关联版本.find(version => ['当前', '定稿', '待审'].includes(version.状态)) || line.关联版本[0];
  const shown = linked ? [linked] : line.现行版本;
  const current = new Set([...shown, ...line.交接参考].map(version => version.id));
  const history = line.关联版本.filter(version => !current.has(version.id));
  const otherCurrent = line.现行版本.filter(version => !current.has(version.id));
  const renderVersion = version => <ShotVersion key={version.id} root={root} row={version} card={cards.get(version.id)} shot={shot} onOpen={onOpenVersion} />;
  return <section className="shot-lane" aria-label={line.名称}>
    <header className="shot-lane-head"><h3>{line.名称}{line.id && <small>{line.id}</small>}</h3>
      <span className="shot-lane-count">{todo} 条未处理{review > 0 && ` · ${review} 条待审`}</span></header>
    {shown.length > 0 && <div className="shot-current"><h4>{linked ? (shot ? '本镜头最近关联版本' : '最近登记版本') : '执行线现行版本'}</h4><div className="shot-version-grid">{shown.map(renderVersion)}</div></div>}
    {line.交接参考.length > 0 && <div className="shot-current"><h4>同工程交接参考</h4><div className="shot-version-grid">{line.交接参考.map(renderVersion)}</div></div>}
    {line.需求.length > 0 && <details className="shot-fold" open={line.需求.length <= 4}>
      <summary>需求与反馈 <span>{line.需求.length}</span></summary>
      <ul className="shot-reqs">{line.需求.map(req => <li key={req.id}>
        <div>{onOpenCard ? <button type="button" className="shot-link" onClick={() => onOpenCard(req.id)}>{req.id} {req.标题}</button> : <strong>{req.id} {req.标题}</strong>}
          {(req.对象 || req.上级) && <small>{[req.对象, req.上级 && `上级 ${req.上级}`].filter(Boolean).join(' · ')}</small>}</div>
        <span>{req.状态}</span>
      </li>)}</ul>
    </details>}
    {history.length > 0 && <details className="shot-fold"><summary>{shot ? '关联本镜头的其他版本' : '其他版本'} <span>{history.length}</span></summary>
      <div className="shot-version-grid">{history.map(renderVersion)}</div></details>}
    {otherCurrent.length > 0 && <details className="shot-fold"><summary>这条线的其他现行版本 <span>{otherCurrent.length}</span></summary>
      <div className="shot-version-grid">{otherCurrent.map(renderVersion)}</div></details>}
  </section>;
}

export function ShotBoard({ data, onOpenVersion, onOpenCard }) {
  const [chosen, choose] = useState(null);
  const overview = useShotRequest(data.root, '', data.cards, 'overview');
  const shots = overview?.value ?? [];
  const selected = shots.find(row => row.镜头 === chosen) || shots[0];
  const detail = useShotRequest(selected ? data.root : '', selected?.镜头 || '', data.cards, selected?.未标镜头 ? 'unassigned' : 'shot');
  const cards = useMemo(() => new Map(data.cards.map(card => [card.id, card])), [data.cards]);
  if (overview?.error) return <p className="shot-empty" role="alert">{overview.error}</p>;
  if (!overview) return <p className="shot-empty" role="status">正在读取镜头…</p>;
  if (!selected) return <p className="shot-empty">这个项目还没有登记镜头。</p>;

  const view = detail?.value;
  const heading = selected.未标镜头 ? '未标镜头' : titleOf(selected.镜头);
  const listPending = items => <ul>{items.map(item => <li key={item.id}>{onOpenCard ? <button className="shot-link" type="button" onClick={() => onOpenCard(item.id)}>{item.id}</button> : <strong>{item.id}</strong>} {item.说明}</li>)}</ul>;
  return <div className="shot-board">
    <nav className="shot-nav" aria-label="镜头列表">{shots.map(row => <button type="button" key={row.镜头} aria-current={row === selected ? 'true' : undefined} onClick={() => choose(row.镜头)}>
      <strong>{row.未标镜头 ? '未标镜头' : titleOf(row.镜头)}</strong><small>{row.执行线.length} 条执行线{row.未闭环 > 0 && ` · ${row.未闭环} 项未闭环`}</small>
    </button>)}</nav>
    <article className="shot-body">
      {detail?.error ? <p role="alert">{detail.error}</p> : !view ? <p role="status">正在读取 {heading}…</p> : <>
        <header className="shot-heading"><h2>{heading}</h2>
          {view.主需求.map(req => <span key={req.id}>{req.id}{heading !== req.标题 ? ` · ${req.标题}` : ''}</span>)}</header>
        <section className="shot-pending" aria-label="等你判"><h3>等你判 <span>{view.等用户判.length}</span></h3>
          {view.等用户判.length > 0 ? listPending(view.等用户判.slice(0, 4)) : <p>当前没有待确认项</p>}
          {view.等用户判.length > 4 && <details><summary>还有 {view.等用户判.length - 4} 项</summary>{listPending(view.等用户判.slice(4))}</details>}</section>
        {view.执行线.map(line => <ShotLane key={`${view.镜头}:${line.id}`} line={line} root={data.root} cards={cards} shot={view.镜头} onOpenVersion={onOpenVersion} onOpenCard={onOpenCard} />)}
      </>}
    </article>
  </div>;
}
