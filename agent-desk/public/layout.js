const KEY = 'desk.layout.v1';
const DEF = { lw: 240, rw: 300, leftCollapsed: false, rightCollapsed: true, tlSide: 340, tlStage: 196, stageCollapsed: false };
export const layout = (() => { try { return { ...DEF, ...JSON.parse(localStorage.getItem(KEY) || '{}') }; } catch { return { ...DEF }; } })();
export const saveLayout = () => localStorage.setItem(KEY, JSON.stringify(layout));
const wide = () => innerWidth >= 1100;
const root = document.documentElement;
const $ = s => document.querySelector(s);

export function applyLayout() {
  const lw = clamp(layout.lw, 180, 360), rw = clamp(layout.rw, 240, 480);

  const room = innerWidth - 2 - (layout.leftCollapsed ? 0 : lw) - (layout.rightCollapsed ? 0 : rw);
  const rwFit = room < 420 && !layout.rightCollapsed ? Math.max(240, rw - (420 - room)) : rw;
  root.style.setProperty('--lw', (layout.leftCollapsed ? 0 : lw) + 'px');
  root.style.setProperty('--rw', (layout.rightCollapsed ? 0 : rwFit) + 'px');
  document.body.classList.toggle('left-collapsed', layout.leftCollapsed);
  document.body.classList.toggle('right-collapsed', layout.rightCollapsed);
  $('#btnLeft')?.setAttribute('aria-pressed', String(!layout.leftCollapsed));
  $('#btnRight')?.setAttribute('aria-pressed', String(!layout.rightCollapsed));
}
const clamp = (v, a, b) => Math.min(b, Math.max(a, Number(v) || a));

export function setSide(side, open) {
  const k = side === 'left' ? 'leftCollapsed' : 'rightCollapsed';
  layout[k] = open === undefined ? !layout[k] : !open;
  saveLayout(); applyLayout();
}

export function splitter(el, { get, set, min, max, def, axis = 'x', invert = false, snap, onSnap }) {
  el.classList.add('splitter', axis === 'x' ? 'sx' : 'sy');
  el.title = '拖动调整比例，双击还原';
  el.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    e.preventDefault(); el.setPointerCapture(e.pointerId); el.classList.add('dragging');
    const start = axis === 'x' ? e.clientX : e.clientY, base = get();
    const move = ev => {
      const d = (axis === 'x' ? ev.clientX : ev.clientY) - start;
      const raw = base + (invert ? -d : d);
      if (snap && raw < snap) { onSnap?.(); return; }
      set(clamp(raw, min, max));
    };
    const up = () => { el.classList.remove('dragging'); el.removeEventListener('pointermove', move); el.removeEventListener('pointerup', up); saveLayout(); };
    el.addEventListener('pointermove', move); el.addEventListener('pointerup', up);
  });
  el.addEventListener('dblclick', () => { set(def); saveLayout(); });
}

const stack = [];
export function fullscreen(node, { title = '', wideRead = false, onClose } = {}) {
  const layer = document.createElement('div');
  layer.className = 'fs-layer' + (wideRead ? ' read' : '');
  layer.innerHTML = `<div class="fs-box" role="dialog" aria-modal="true"><div class="fs-head"><b></b><button class="icon-btn fs-close" title="退出（Esc）">⤡</button></div><div class="fs-body"></div></div>`;
  layer.querySelector('b').textContent = title;
  const holder = document.createComment('fs');
  const moved = !wideRead && node.parentNode;
  if (moved) node.parentNode.insertBefore(holder, node);
  layer.querySelector('.fs-body').append(node);
  const close = () => {
    const i = stack.indexOf(close); if (i < 0) return;
    stack.splice(i, 1);
    if (moved) holder.replaceWith(node);
    layer.remove(); onClose?.();
  };
  layer.querySelector('.fs-close').onclick = close;
  layer.addEventListener('click', e => { if (e.target === layer && wideRead) close(); });
  stack.push(close);
  document.body.append(layer);
  return close;
}
document.addEventListener('keydown', e => {
  if (e.key !== 'Escape' || !stack.length) return;
  if (document.querySelector('dialog[open]')) return;
  e.stopImmediatePropagation(); stack.at(-1)();
}, true);

export function clampLong(body, textEl, { brief = false, keepOpen = false, title = '' } = {}) {
  const text = textEl.textContent || '';
  const lines = text.split('\n').length;
  const long = brief ? (lines > 4 || text.length > 240) : (lines > 18 || text.length > 900);
  if (!long) return;
  const bar = document.createElement('div');
  bar.className = 'clamp-bar';
  const more = document.createElement('button');
  const read = document.createElement('button');
  read.textContent = '⤢ 放大阅读';
  read.onclick = () => { const copy = textEl.cloneNode(true); copy.classList.remove('clamped', 'brief'); fullscreen(copy, { title, wideRead: true }); };
  const set = open => { textEl.classList.toggle('clamped', !open); textEl.classList.toggle('brief', brief && !open); more.textContent = open ? '收起' : (brief ? '展开完整交接' : '展开全文'); };
  more.onclick = () => set(textEl.classList.contains('clamped'));
  set(keepOpen);
  bar.append(more, read);
  textEl.after(bar);
}

export function clampNotice(el) {
  el.classList.remove('notice-open');
  const multi = (el.textContent || '').trim().split('\n').length > 2 || (el.textContent || '').length > 120;
  el.classList.toggle('notice-fold', multi);
  el.title = multi ? '点一下展开 / 收起公告' : '';
}

function init() {
  const lay = $('.layout');
  if (!lay || lay.dataset.splitReady) return;
  lay.dataset.splitReady = '1';
  const s1 = document.createElement('div'), s2 = document.createElement('div');
  $('#left').after(s1); $('#right').before(s2);
  s1.id = 'splitLeft'; s2.id = 'splitRight';
  splitter(s1, { get: () => layout.lw, set: v => { layout.lw = v; layout.leftCollapsed = false; applyLayout(); }, min: 180, max: 360, def: 240, snap: 120,
    onSnap: () => { layout.leftCollapsed = true; applyLayout(); } });
  splitter(s2, { get: () => layout.rw, set: v => { layout.rw = v; layout.rightCollapsed = false; applyLayout(); }, min: 240, max: 480, def: 300, invert: true });

  $('#btnLeft').onclick = () => innerWidth > 760 ? setSide('left') : $('#left').classList.toggle('open');
  $('#btnRight').onclick = () => wide() ? setSide('right') : $('#right').classList.toggle('open');

  document.addEventListener('click', e => {
    if (wide() && layout.rightCollapsed && e.target.closest('.tab, #ovLine, [data-open-right]')) setSide('right', true);
  });
  addEventListener('resize', applyLayout);
  applyLayout();
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
