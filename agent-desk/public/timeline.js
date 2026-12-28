import { esc } from './md.js';
import { layout, saveLayout, applyLayout, splitter, fullscreen } from './layout.js';
import { attachFlowGraph, setFlowGraphVisible, refreshFlowGraph } from './flow-graph.js';

const T = { g: null, data: null, sel: null, filter: null, cut: 0, at: 0, pick: null, hooks: {}, err: '',
  mode: 'board', board: null, berr: '', bsel: null, q: '', st: null, showDone: false };
const BST = ['在做', '待审', '待做', '完成'];
const BST_CLS = { 在做: 'working', 待审: 'review', 待做: 'todo', 完成: 'done' };
const $ = s => document.querySelector(s);
const h = (tag, attrs = {}, html = '') => { const e = document.createElement(tag); for (const [k, v] of Object.entries(attrs)) { if (k.startsWith('on')) e[k] = v; else if (v !== false && v != null) e.setAttribute(k, v === true ? '' : v); } if (html) e.innerHTML = html; return e; };
const modeKey = () => 'tlMode:' + T.g?.id;

export function attachTimeline(g, hooks) {
  T.hooks = hooks;
  if (g?.hubBound && T.g?.id === g.id) { T.g = g; attachFlowGraph(g, hooks, { switchEl, onBackChat: () => showMode('chat') }); return; }
  T.sel = null; T.pick = null; T.filter = null; T.at = 0;
  T.board = null; T.berr = ''; T.bsel = null; T.q = ''; T.st = null; T.data = null; T.mode = 'board';
  const bound = !!g?.hubBound;
  T.g = bound ? g : null;
  ensureDom();
  attachFlowGraph(g, hooks, { switchEl, onBackChat: () => showMode('chat') });
  $('#tlMini').hidden = !bound; $('#tlSwitch').hidden = !bound;
  if (!bound) { $('#tlView').hidden = true; setFlowGraphVisible(false); if (g) $('#chat').hidden = false; return; }

  const saved = localStorage.getItem(modeKey());
  showMode(saved === 'chat' || saved === 'flow' ? saved : 'timeline');
  load();
}
let refreshT; export function refreshTimeline() { if (!T.g) return; clearTimeout(refreshT); refreshT = setTimeout(load, 800); refreshFlowGraph(); }

async function load() {
  const gid = T.g.id;
  try {
    const r = await fetch(`/api/groups/${gid}/board`, { credentials: 'same-origin' }).then(r => r.json());
    if (T.g?.id !== gid) return;
    if (!r.ok) throw new Error(r.error);
    T.board = r.board; T.berr = '';
  } catch (e) { T.board = null; T.berr = e.message; }
  renderMini();
  if (!$('#tlView').hidden) renderView();
}

function ensureDom() {
  if ($('#tlMini')) return;
  const mini = h('div', { id: 'tlMini', class: 'tl-mini', hidden: true });
  $('#chains').before(mini);

  const sw = h('div', { id: 'tlSwitch', class: 'tl-switch', role: 'tablist', 'aria-label': '聊天或时间线台账', hidden: true });
  $('#chat .gtitle').after(sw);
  const view = h('section', { id: 'tlView', class: 'tl-root', hidden: true });
  $('#chat').after(view);
}
function showMode(mode) {
  const active = T.g && (mode === 'timeline' || mode === 'flow') ? mode : 'chat';
  if (T.g) $('#chat').hidden = active !== 'chat';
  $('#tlView').hidden = active !== 'timeline';
  setFlowGraphVisible(active === 'flow');
  if (T.g) localStorage.setItem(modeKey(), active);
  if (active === 'timeline' || active === 'flow') {

    if (innerWidth >= 1100 && !layout.rightCollapsed) { layout.rightCollapsed = true; saveLayout(); applyLayout(); }
    if (innerWidth < 1100) layout.stageCollapsed = true;
    if (active === 'timeline') renderView();
  }
}

function switchEl(active) {
  const s = T.board?.stats;
  const bits = s ? [s.working && `<b>● ${s.working} 在做</b>`, s.review && `${s.review} 待审`].filter(Boolean).join(' · ') : '';
  const sw = h('div', { class: 'tl-seg', role: 'tablist' });
  sw.append(h('button', { type: 'button', role: 'tab', 'aria-selected': String(active === 'chat'), class: active === 'chat' ? 'on' : '', onclick: () => showMode('chat') }, '聊天'));
  sw.append(h('button', { type: 'button', role: 'tab', 'aria-selected': String(active === 'timeline'), class: active === 'timeline' ? 'on' : '', title: '按镜头看所有需求和版本：最新交付、实挂、认可',
    onclick: () => showMode('timeline') }, `时间线台账${bits ? ' <small>' + bits + '</small>' : ''}${T.berr ? ' <small class="muted">读不到</small>' : ''}`));
  sw.append(h('button', { type: 'button', role: 'tab', 'aria-selected': String(active === 'flow'), class: active === 'flow' ? 'on' : '', title: '查看台账工程上下游串联节点图',
    onclick: () => showMode('flow') }, '工程节点图'));
  return sw;
}
function renderMini() {
  const box = $('#tlMini'); if (box) { box.innerHTML = ''; box.hidden = true; }
  const sw = $('#tlSwitch'); if (!sw || !T.g) return;
  sw.replaceChildren(switchEl('chat'));
}

function renderView() { return renderBoard(); }

const lower = s => String(s || '').toLowerCase();
function hit(it) {
  const q = lower(T.q).trim(); if (!q) return true;
  const hay = [it.title, it.lineName, it.line, ...it.shots, ...it.shots.map(s => s.replace(/^s/i, 'sc')), ...it.reqs.flatMap(r => [r.id, r.title, r.object]), ...it.versions.flatMap(v => [v.id, v.title])].map(lower).join(' ');
  return q.split(/\s+/).every(w => hay.includes(w));
}
const shown = it => (T.q ? true : T.st ? it.status === T.st : (T.showDone || it.status !== '完成'));
const allItems = b => [...b.top, ...b.bottom, ...b.transitions, ...b.spanRows.flat().flatMap(bl => bl.items), ...b.shots.flatMap(s => s.cats.flatMap(c => c.items))];
const itemBy = id => T.board && allItems(T.board).find(i => i.id === id);
const shotName = (b, i) => b.shots[i]?.label || '';

function card(it) {
  const on = hit(it);
  const n = h('div', { class: `bd-card cat-${it.cat} bst-${BST_CLS[it.status] || 'todo'}` + (T.bsel === it.id ? ' sel' : '') + (T.q && on ? ' hit' : '') + (T.q && !on ? ' dim' : ''), tabindex: 0,
    title: `${it.title}\n${it.reqs.map(r => `${r.id} ${r.title}（${r.status}）`).join('\n')}` });
  const ver = it.latest ? `${esc(it.latest.id)}${it.versions.length > 1 ? ` · 改了 ${it.versions.length} 版` : ''}` : '还没有版本';
  n.innerHTML = `<div class="bd-card-t">${esc(it.title)}</div><div class="bd-card-m"><i class="bd-dot"></i>${esc(it.status)} · ${ver}${it.reqs.length > 1 ? ` · ${it.reqs.length} 条需求` : ''}</div>`;
  n.onclick = () => { T.bsel = it.id; if (layout.tlSideCollapsed) { layout.tlSideCollapsed = false; saveLayout(); } renderView(); };
  n.onkeydown = e => { if (e.key === 'Enter') n.click(); };
  return n;
}

function stacks(items, { label = true } = {}) {
  const wrap = h('div', { class: 'bd-stacks' });
  const cats = [...new Set(items.map(i => i.cat))].sort((a, b) => catIdx(a) - catIdx(b));
  for (const k of cats) {
    const its = items.filter(i => i.cat === k && shown(i));
    if (!its.length) continue;
    const st = h('div', { class: 'bd-stack cat-' + k });
    if (label) st.append(h('div', { class: 'bd-cat' }, esc(catName(k))));
    for (const it of its) st.append(card(it));
    wrap.append(st);
  }
  return wrap;
}
const catIdx = k => (T.board?.cats || []).findIndex(c => c.key === k);
const catName = k => (T.board?.cats || []).find(c => c.key === k)?.label || k;
const hiddenDone = items => (T.q || T.st || T.showDone) ? 0 : items.filter(i => i.status === '完成').length;

function renderBoard() {
  const v = $('#tlView'); if (!v || v.hidden) return;
  const focusQ = document.activeElement?.classList.contains('bd-q');
  v.innerHTML = '';
  const b = T.board;
  const top = h('div', { class: 'tl-top' });
  top.append(switchEl('timeline'));
  top.append(h('b', {}, esc(T.g.name)));
  if (b) {
    const q = h('input', { type: 'search', class: 'bd-q', placeholder: '找：镜头 sc01、角色、R001、V001…', value: T.q });
    q.oninput = () => { T.q = q.value; renderBoard(); };
    top.append(q);
    const chips = h('div', { class: 'tl-chips' });
    const s = b.stats;
    chips.append(h('button', { class: 'tl-chip' + (!T.st ? ' on' : ''), title: '没做完的都显示', onclick: () => { T.st = null; renderBoard(); } }, `没做完 ${s.open}`));
    for (const k of BST) { const c = { 在做: s.working, 待审: s.review, 待做: s.todo, 完成: s.done }[k]; if (c) chips.append(h('button', { class: `tl-chip bst-${BST_CLS[k]}` + (T.st === k ? ' on' : ''), onclick: () => { T.st = T.st === k ? null : k; renderBoard(); } }, `<i></i>${k} ${c}`)); }
    top.append(chips);
    if (!T.st && !T.q) top.append(h('label', { class: 'check small bd-done' }, `<input type="checkbox"${T.showDone ? ' checked' : ''}> 也显示做完的`));
    top.querySelector('.bd-done input')?.addEventListener('change', e => { T.showDone = e.target.checked; renderBoard(); });
    if (T.q) { const n = allItems(b).filter(hit).length; top.append(h('span', { class: 'muted small' }, n ? `找到 ${n} 张` : '没找到')); }
  }
  top.append(h('span', { class: 'spacer' }));
  top.append(h('button', { class: 'icon-btn', title: '全屏（Esc 退出）', onclick: () => fullscreen(v, { title: '需求时间线 · ' + T.g.name, onClose: renderView }) }, '⤢'));
  v.append(top);
  if (!b) { v.append(h('div', { class: 'tl-empty' }, T.berr ? '需求时间线读不到：' + esc(T.berr) : '正在读台账…')); return; }
  if (!b.shots.length && !b.top.length && !b.bottom.length) { v.append(h('div', { class: 'tl-empty' }, '台账里还没有需求。agent 登记需求时写上「镜头」（如 s01），这里就会按镜头排出来。')); return; }

  const body = h('div', { class: 'tl-body bd-body' });
  body.style.setProperty('--tl-side', (layout.tlSideCollapsed ? 0 : layout.tlSide) + 'px');
  const wrap = h('div', { class: 'bd-stage' });
  const band = (cls, title, items, note) => {
    const all = items.length; if (!all) return null;
    const key = 'bdFold:' + cls, folded = localStorage.getItem(key) === '1' && !T.q;
    const box = h('section', { class: 'bd-band ' + cls + (folded ? ' folded' : '') });
    const more = hiddenDone(items), open = items.filter(shown).length;
    const head = h('button', { type: 'button', class: 'bd-band-h', title: folded ? '展开' : '收起' }, `<span class="bd-caret">${folded ? '▸' : '▾'}</span><b>${title}</b><span class="muted small">${open} 张 · ${note}${more ? ` · 另有 ${more} 张做完的` : ''}</span>`);
    head.onclick = () => { localStorage.setItem(key, folded ? '0' : '1'); renderBoard(); };
    box.append(head);
    if (!folded) box.append(stacks(items));
    return box;
  };
  const tb = band('bd-up', '整条片子', b.top, '不分镜头、管全片的需求'); if (tb) wrap.append(tb);

  const grid = h('div', { class: 'bd-grid' });

  const need = b.shots.map(s => { const n = s.cats.filter(c => c.items.some(shown)).length; return n ? 150 + 158 * (n - 1) : 112; });
  for (const bl of b.spanRows.flat()) {
    const n = bl.items.filter(shown).length; if (!n) continue;
    const per = Math.ceil(Math.ceil(Math.sqrt(n)) * 178 / (bl.to - bl.from + 1));
    for (let i = bl.from; i <= bl.to; i++) need[i] = Math.max(need[i], per);
  }
  const cols = need.map(px => `minmax(${px}px, ${Math.max(1, Math.round(px / 150))}fr)`);
  grid.style.gridTemplateColumns = cols.join(' ');

  wrap.style.width = Math.max(900, need.reduce((a, x) => a + x, 0) * 1.15 + 6 * (need.length - 1) + 24) + 'px';

  let row = 1;
  const tr = new Map(); for (const it of b.transitions.filter(shown)) { if (!tr.has(it.at)) tr.set(it.at, []); tr.get(it.at).push(it); }
  if (tr.size) {
    for (const [at, its] of tr) {
      const box = h('div', { class: 'bd-trans', style: `grid-row:${row};grid-column:${at + 1}`, title: `${shotName(b, at)} → ${shotName(b, at + 1)} 的转场` });
      box.append(h('div', { class: 'bd-trans-h' }, `${esc(shotName(b, at))} ⇢ ${esc(shotName(b, at + 1))} 转场`));
      for (const it of its) box.append(card(it));
      grid.append(box);
    }
    row++;
  }
  const headRow = row++;
  const firstBody = row;
  for (const r of b.spanRows) {
    let any = false;
    for (const bl of r) {
      const its = bl.items.filter(shown); if (!its.length) continue; any = true;
      const blk = h('div', { class: 'bd-span', style: `grid-row:${row};grid-column:${bl.from + 1} / ${bl.to + 2}` });
      blk.append(h('div', { class: 'bd-span-h' }, `${esc(shotName(b, bl.from))} – ${esc(shotName(b, bl.to))}<span class="muted"> · 跨 ${bl.to - bl.from + 1} 镜</span>`));
      const flow = h('div', { class: 'bd-flow' }); for (const it of its) flow.append(card(it));
      blk.append(flow); grid.append(blk);
    }
    if (any) row++;
  }
  const cellRow = row;
  b.shots.forEach((s, i) => {
    grid.append(h('div', { class: 'bd-colbg', style: `grid-row:${firstBody} / ${cellRow + 1};grid-column:${i + 1}` }));
    const head = h('div', { class: 'bd-shot-h' + (s.status ? ' bst-' + (BST_CLS[s.status] || 'todo') : ''), style: `grid-row:${headRow};grid-column:${i + 1}`, title: s.req ? `${s.req} ${s.title}：点开看镜头主需求` : '' },
      `<b>${esc(s.label)}</b> <span>${esc(s.title)}</span>`);
    if (s.req) head.onclick = () => T.hooks.openHubCard?.(T.g, s.req);
    grid.append(head);
    const cell = h('div', { class: 'bd-cell', style: `grid-row:${cellRow};grid-column:${i + 1}` });
    const its = s.cats.flatMap(c => c.items);
    if (its.some(shown)) cell.append(stacks(its)); else cell.append(h('div', { class: 'bd-none muted small' }, its.length ? `${its.length} 张做完的` : ''));
    grid.append(cell);
  });
  wrap.append(grid);
  const bb = band('bd-down', '配音配乐', b.bottom, '整条片子的声音'); if (bb) wrap.append(bb);

  const sx = h('div', {});
  const canvas = h('div', { class: 'bd-canvas', tabindex: '0' });
  canvas.append(wrap);
  body.append(canvas, sx, boardSide(b));
  splitter(sx, { get: () => layout.tlSide, set: v => { layout.tlSide = v; layout.tlSideCollapsed = false; body.style.setProperty('--tl-side', v + 'px'); }, min: 280, max: 560, def: 340, invert: true });
  v.append(body);
  attachCanvas(canvas, wrap, grid);
  if (focusQ) { const q = v.querySelector('.bd-q'); q.focus(); q.setSelectionRange(q.value.length, q.value.length); }
}

const ZMIN = 0.12, ZMAX = 2.5;
const viewKey = () => 'bdView:' + T.g?.id;
function attachCanvas(canvas, stage, grid) {
  let vw = null; try { vw = JSON.parse(localStorage.getItem(viewKey()) || 'null'); } catch {}
  const heads = h('div', { class: 'bd-heads' });
  const zoomBox = h('div', { class: 'bd-zoom' });
  canvas.append(heads, zoomBox);
  const apply = () => {
    stage.style.transform = `translate(${vw.x}px, ${vw.y}px) scale(${vw.s})`;
    pctBtn.textContent = Math.round(vw.s * 100) + '%';
    canvas.classList.toggle('far', vw.s < 0.55);

    const hs = grid.querySelectorAll('.bd-shot-h');
    const first = hs[0];
    const off = first ? first.offsetTop + grid.offsetTop : 0;
    const show = first && vw.y + off * vw.s < 0;
    heads.hidden = !show;
    if (show) heads.querySelectorAll('.bd-fh').forEach((e, i) => { const src = hs[i]; e.style.left = (vw.x + (grid.offsetLeft + src.offsetLeft) * vw.s) + 'px'; e.style.width = Math.max(28, src.offsetWidth * vw.s) + 'px'; });
  };
  let saveT; const save = () => { clearTimeout(saveT); saveT = setTimeout(() => localStorage.setItem(viewKey(), JSON.stringify(vw)), 300); };
  const zoomAt = (s, cx, cy) => {
    s = Math.min(ZMAX, Math.max(ZMIN, s));
    vw.x = cx - (cx - vw.x) * s / vw.s; vw.y = cy - (cy - vw.y) * s / vw.s; vw.s = s; apply(); save();
  };
  const center = () => [canvas.clientWidth / 2, canvas.clientHeight / 2];
  const fit = (widthOnly) => {
    const W = stage.offsetWidth, H = stage.offsetHeight, cw = canvas.clientWidth, ch = canvas.clientHeight;
    const s = Math.min(1, Math.max(ZMIN, widthOnly ? (cw - 24) / W : Math.min((cw - 24) / W, (ch - 60) / H)));
    vw = { x: Math.max(12, (cw - W * s) / 2), y: 12, s }; apply(); save();
  };
  const focusEl = el => {
    const r = el.getBoundingClientRect(), c = canvas.getBoundingClientRect();
    if (vw.s < 0.7) { const s = 0.9; vw.x = c.width / 2 - (r.left - c.left + r.width / 2 - vw.x) * s / vw.s; vw.y = c.height / 2 - (r.top - c.top + r.height / 2 - vw.y) * s / vw.s; vw.s = s; }
    else { vw.x += c.width / 2 - (r.left - c.left + r.width / 2); vw.y += c.height / 2 - (r.top - c.top + r.height / 2); }
    apply(); save();
  };

  const pctBtn = h('button', { class: 'bd-zbtn', title: '回到 100%' });
  zoomBox.append(
    h('button', { class: 'bd-zbtn', title: '缩小（-）', onclick: () => zoomAt(vw.s / 1.25, ...center()) }, '−'), pctBtn,
    h('button', { class: 'bd-zbtn', title: '放大（+）', onclick: () => zoomAt(vw.s * 1.25, ...center()) }, '+'),
    h('button', { class: 'bd-zbtn', title: '看全部（0）', onclick: () => fit(false) }, '看全部'),
    h('button', { class: 'bd-zbtn', title: '按宽铺满（1）', onclick: () => fit(true) }, '铺满宽'));
  pctBtn.onclick = () => zoomAt(1, ...center());
  heads.append(...[...grid.querySelectorAll('.bd-shot-h')].map(src => { const e = h('div', { class: 'bd-fh ' + [...src.classList].filter(c => c.startsWith('bst-')).join(' '), title: src.title }, src.innerHTML); e.onclick = () => src.click(); return e; }));

  if (!vw || !(vw.s > 0)) fit(true); else apply();

  canvas.addEventListener('wheel', e => {
    e.preventDefault();
    const c = canvas.getBoundingClientRect(), px = e.clientX - c.left, py = e.clientY - c.top;
    const line = e.deltaMode === 1 ? 16 : 1, dx = e.deltaX * line, dy = e.deltaY * line;
    const mouseWheel = e.deltaMode === 1 || (dx === 0 && Math.abs(dy) >= 50 && Number.isInteger(dy));
    if (e.shiftKey && !e.ctrlKey) { vw.x -= dy || dx; apply(); save(); }
    else if (e.ctrlKey || mouseWheel) zoomAt(vw.s * Math.exp(-dy * (e.ctrlKey ? 0.01 : 0.0015)), px, py);
    else { vw.x -= dx; vw.y -= dy; apply(); save(); }
  }, { passive: false });

  const pts = new Map(); let drag = null, pinch = null, moved = false;
  canvas.addEventListener('pointerdown', e => {
    if (e.button === 2 || e.target.closest('.bd-zoom, input, .bd-band-h')) return;
    pts.set(e.pointerId, [e.clientX, e.clientY]); moved = false;
    if (pts.size === 1) drag = { x: e.clientX, y: e.clientY, vx: vw.x, vy: vw.y, id: e.pointerId };
    if (pts.size === 2) { const [a, b2] = [...pts.values()]; pinch = { d: Math.hypot(a[0] - b2[0], a[1] - b2[1]), s: vw.s }; drag = null; }
  });
  canvas.addEventListener('pointermove', e => {
    if (!pts.has(e.pointerId)) return;
    pts.set(e.pointerId, [e.clientX, e.clientY]);
    if (pinch && pts.size === 2) {
      const [a, b2] = [...pts.values()], c = canvas.getBoundingClientRect();
      zoomAt(pinch.s * Math.hypot(a[0] - b2[0], a[1] - b2[1]) / (pinch.d || 1), (a[0] + b2[0]) / 2 - c.left, (a[1] + b2[1]) / 2 - c.top); moved = true; return;
    }
    if (!drag) return;
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    if (!moved && Math.hypot(dx, dy) < 4) return;
    if (!moved) { moved = true; canvas.setPointerCapture(e.pointerId); canvas.classList.add('panning'); }
    vw.x = drag.vx + dx; vw.y = drag.vy + dy; apply();
  });
  const up = e => { pts.delete(e.pointerId); if (pts.size < 2) pinch = null; if (!pts.size) { drag = null; canvas.classList.remove('panning'); if (moved) save(); } };
  canvas.addEventListener('pointerup', up); canvas.addEventListener('pointercancel', up);
  canvas.addEventListener('click', e => { if (moved) { e.stopPropagation(); e.preventDefault(); moved = false; } }, true);
  canvas.addEventListener('keydown', e => {
    if (e.target.closest('input')) return;
    const k = e.key;
    if (k === '+' || k === '=') zoomAt(vw.s * 1.25, ...center());
    else if (k === '-' || k === '_') zoomAt(vw.s / 1.25, ...center());
    else if (k === '0') fit(false);
    else if (k === '1') fit(true);
    else if (k.startsWith('Arrow')) { const st = 80; if (k === 'ArrowLeft') vw.x += st; if (k === 'ArrowRight') vw.x -= st; if (k === 'ArrowUp') vw.y += st; if (k === 'ArrowDown') vw.y -= st; apply(); save(); }
    else return;
    e.preventDefault();
  });
  new ResizeObserver(() => apply()).observe(canvas);

  if (T.q && T.q !== T.qFocused) { const hit = stage.querySelector('.bd-card.hit'); if (hit) { T.qFocused = T.q; focusEl(hit); } }
  if (!T.q) T.qFocused = '';
}

async function copyPointer(id, btn) {
  try {
    const r = await fetch(`/api/groups/${T.g.id}/pointer/${id}`, { credentials: 'same-origin' }).then(r => r.json().catch(() => ({ ok: false, error: '台账服务要重启后才有复制指令' })));
    if (!r.ok) throw new Error(r.error === 'not found' ? '台账服务要重启后才有复制指令' : r.error);
    await navigator.clipboard.writeText(r.text);
    T.hooks.toast?.(`已复制 ${id} 的指令，粘给任意对话，后面接着写要做什么`);
    if (btn) { const old = btn.textContent; btn.textContent = '已复制'; setTimeout(() => { btn.textContent = old; }, 1200); }
  } catch (e) { T.hooks.toast?.('复制失败：' + e.message); }
}
const copyBtn = id => { const b = h('button', { type: 'button', class: 'tl-copy', title: `复制 ${id} 的指令（同台账看板「复制指令」）` }, '复制指令'); b.onclick = e => { e.stopPropagation(); copyPointer(id, b); }; return b; };
function boardSide(b) {
  const side = h('aside', { class: 'tl-side' + (layout.tlSideCollapsed ? ' folded' : '') });
  const it = itemBy(T.bsel);
  const head = h('div', { class: 'tl-side-head' });
  head.append(h('b', {}, it ? esc(it.title) : '点一张卡'));
  head.append(h('button', { class: 'icon-btn', title: '收起（点任意卡会再打开）', onclick: () => { layout.tlSideCollapsed = !layout.tlSideCollapsed; saveLayout(); renderView(); } }, layout.tlSideCollapsed ? '◂' : '▸'));
  side.append(head);
  if (layout.tlSideCollapsed) return side;
  if (!it) { side.append(h('div', { class: 'muted small' }, '每张卡是一件事：同一需求改了多少版都收在里面。点开看这件事的需求原话和全部版本。<br><br>找东西：上面搜索框输镜头号（sc01）、角色名、R / V 编号都行。')); return side; }
  const where = !it.shots.length ? (it.cat === 'audio' ? '整条片子（声音）' : '整条片子') : it.shots.length === 1 ? shotName(b, b.shots.findIndex(s => s.shot === it.shots[0])) : it.shots.map(s => b.shots.find(x => x.shot === s)?.label || s).join('、');
  side.append(h('div', { class: 'muted small' }, `${esc(catName(it.cat))} · ${esc(where)}${it.lineName ? ' · ' + esc(it.line) + ' ' + esc(it.lineName) : ''}`));
  const reqs = h('div', { class: 'bd-reqs' }, `<div class="bd-sec">需求 ${it.reqs.length}</div>`);
  for (const r of it.reqs) {
    const row = h('div', { class: 'bd-req bst-' + (BST_CLS[r.status] || 'todo'), title: '打开需求卡' }, `<b>${esc(r.id)}</b> <span class="bd-st">${esc(r.status)}</span> ${esc(r.title)}${r.source ? `<div class="muted small">来源：${esc(r.source)}</div>` : ''}`);
    row.onclick = () => T.hooks.openHubCard?.(T.g, r.id);
    row.append(copyBtn(r.id));
    reqs.append(row);
  }
  side.append(reqs);
  const list = h('div', { class: 'tl-hist' }, `<div class="bd-sec">版本 ${it.versions.length}${it.versions.length ? '（新的在上）' : ''}</div>`);
  for (const ver of it.versions) {
    const row = h('div', { class: 'tl-ver' + (it.latest?.id === ver.id ? ' cur' : ''), title: '打开版本卡 / 审阅' });
    const th = h('div', { class: 'tl-ver-th' });
    if (ver.preview && T.hooks.hubUrl) { const img = h('img', { src: T.hooks.hubUrl(T.g, ver.id + '/preview'), alt: '', loading: 'lazy' }); img.onerror = () => img.remove(); th.append(img); }

    const tags = [it.latest?.id === ver.id ? '<span class="tl-tag live" title="这件事最新登记的一版">最新交付</span>' : '',
      ver.live ? '<span class="tl-tag hung" title="主时间线上现在挂的是这一版">实挂</span>' : '',
      ver.approved ? `<span class="tl-tag ok" title="${ver.status === '定稿' ? '你定稿了' : '你审阅认可过'}">认可</span>` : '',
      ver.part ? `<span class="tl-tag">${esc(ver.part)}</span>` : ''].join(' ');
    row.append(th, h('div', {}, `<b>${esc(ver.id)}</b> <span class="tl-tag">${esc(ver.status)}</span> ${tags}<div class="small">${esc(ver.title)}</div><div class="muted small">${esc(ver.time || '')}${ver.worker ? ' · ' + esc(ver.worker) : ''}</div>`));
    row.onclick = () => T.hooks.openHubCard?.(T.g, ver.id);
    row.lastChild.append(copyBtn(ver.id));
    list.append(row);
  }
  side.append(list);
  const act = h('div', { class: 'tl-acts' });
  const ref = it.latest?.id || it.reqs[0].id;
  act.append(h('button', { class: 'btn primary', title: '把编号放进输入框，回到聊天', onclick: () => { T.hooks.insertText?.(`${it.title}（${it.reqs.map(r => r.id).join('、')}${it.latest ? ' / ' + it.latest.id : ''}） `); showMode('chat'); } }, `引用到群`));
  { const cb = h('button', { class: 'btn', title: '复制这件事最新一版（没有版本就是需求）的指令，和台账看板上的「复制指令」一样' }, `复制指令 ${esc(ref)}`); cb.onclick = () => copyPointer(ref, cb); act.append(cb); }
  if (it.latest) act.append(h('button', { class: 'btn primary', title: '逐帧看小样、画框写批注', onclick: () => (T.hooks.openReview || T.hooks.openHubCard)?.(T.g, it.latest.id) }, `审阅 / 批注 ${esc(it.latest.id)}`));

  const num = s => String(s).match(/(\d+)\s*$/)?.[1];
  const owners = (T.g.members || []).filter(m => m.role && it.shots.some(s => num(s) && num(s) === num(m.role) && /^s/i.test(m.role)));
  for (const m of owners) act.append(h('button', { class: 'btn', title: `${m.seat} 是 ${m.role} 的镜头会话：带上这件事的编号回群点名`, onclick: () => {
    T.hooks.insertText?.(`@${m.agent} ${it.shots.join('、')} ${it.title}（${it.reqs.map(r => r.id).join('、')}${it.latest ? ' / ' + it.latest.id : ''}） `); showMode('chat');
  } }, `交给 ${esc(m.role)} · ${esc(m.label)}`));
  side.append(act);
  return side;
}
