import { esc } from './md.js';

const D = { gid: null, gidId: null, name: '', items: [], showDone: false, editing: null, addingUnder: null };
const $ = s => document.querySelector(s);
const GEO = 'desk.todoWin.v1';
const foldKey = gid => 'todoFold:' + gid;
const api = async (p, opt = {}) => {
  const r = await fetch(p, { credentials: 'same-origin', ...opt, headers: opt.body ? { 'Content-Type': 'application/json' } : {} });
  const j = await r.json().catch(() => ({ ok: false, error: 'HTTP ' + r.status }));
  if (!j.ok) throw new Error(j.error || 'HTTP ' + r.status);
  return j;
};
let toast = t => console.warn(t);

export function attachTodos(g, hooks = {}) {
  if (hooks.toast) toast = hooks.toast;
  ensureDom();
  if (!g) { D.gid = null; closeWin(); badge(0, 0); return; }
  D.name = g.name || g.id;
  if (D.gid === g.gid) { if (isOpen()) render(); return; }
  D.gid = g.gid; D.gidId = g.id; D.items = []; D.showDone = false; D.editing = null; D.addingUnder = null;
  load();
}
export function refreshTodos(gid) { if (gid === D.gid) load(); }

async function load() {
  const gid = D.gid;
  try { const j = await api(`/api/groups/${D.gidId}/todos`); if (gid === D.gid) { D.items = j.todos; summary(); if (isOpen()) render(); } }
  catch (e) { toast(e.message); }
}

const win = () => $('#todoWin');
const isOpen = () => win() && !win().hidden;
function ensureDom() {
  if (win()) return;
  const w = document.createElement('div');
  w.id = 'todoWin'; w.className = 'todo-win'; w.hidden = true;
  w.setAttribute('role', 'dialog'); w.setAttribute('aria-label', '群待办');
  w.innerHTML = `<div class="todo-win-head"><b>待办</b><span class="todo-win-group"></span><span class="todo-win-sum"></span><span class="spacer"></span>
    <button type="button" class="icon-btn" data-max title="放满 / 还原">⤢</button><button type="button" class="icon-btn" data-close title="关闭（Esc）">✕</button></div>
    <div class="todo-win-body"></div>`;
  document.body.append(w);
  const head = w.querySelector('.todo-win-head');
  w.querySelector('[data-close]').onclick = closeWin;
  w.querySelector('[data-max]').onclick = () => { w.classList.toggle('max'); saveGeo(); };
  head.ondblclick = e => { if (!e.target.closest('button')) { w.classList.toggle('max'); saveGeo(); } };
  w.addEventListener('keydown', e => { if (e.key === 'Escape' && !e.defaultPrevented) { e.preventDefault(); closeWin(); } });

  head.addEventListener('pointerdown', e => {
    if (e.button !== 0 || e.target.closest('button') || w.classList.contains('max')) return;
    const r = w.getBoundingClientRect(), dx = e.clientX - r.left, dy = e.clientY - r.top;
    head.setPointerCapture(e.pointerId);
    const move = ev => place(ev.clientX - dx, ev.clientY - dy);
    const up = () => { head.removeEventListener('pointermove', move); head.removeEventListener('pointerup', up); saveGeo(); };
    head.addEventListener('pointermove', move); head.addEventListener('pointerup', up);
  });

  let t; new ResizeObserver(() => { if (!w.hidden) { clearTimeout(t); t = setTimeout(saveGeo, 300); } }).observe(w);
  $('#btnTodo').onclick = () => isOpen() ? closeWin() : openWin();
}
function place(x, y) {
  const w = win();
  w.style.left = Math.max(0, Math.min(innerWidth - 80, x)) + 'px';
  w.style.top = Math.max(0, Math.min(innerHeight - 40, y)) + 'px';
}
function saveGeo() {
  const w = win(); if (w.hidden) return;
  const r = w.getBoundingClientRect();
  localStorage.setItem(GEO, JSON.stringify({ x: r.left, y: r.top, w: w.classList.contains('max') ? w._w : r.width, h: w.classList.contains('max') ? w._h : r.height, max: w.classList.contains('max') }));
  if (!w.classList.contains('max')) { w._w = r.width; w._h = r.height; }
}
function openWin() {
  const w = win(); if (!D.gid) return;
  let g = null; try { g = JSON.parse(localStorage.getItem(GEO)); } catch {  }

  const c = $('#center')?.getBoundingClientRect() || { left: 0, width: innerWidth, top: 48 };
  const width = Math.min(g?.w || 640, innerWidth - 16), height = Math.min(g?.h || innerHeight * 0.7, innerHeight - 16);
  w.style.width = width + 'px'; w.style.height = height + 'px'; w._w = width; w._h = height;
  w.hidden = false;
  w.classList.toggle('max', !!g?.max);
  if (g) place(Math.min(g.x, innerWidth - width), Math.min(g.y, innerHeight - height));
  else place(c.left + (c.width - width) / 2, c.top + 56);
  $('#btnTodo').setAttribute('aria-pressed', 'true');
  render();
  w.querySelector('.todo-new input[type=text]')?.focus();
}
function closeWin() {
  const w = win(); if (!w || w.hidden) return;
  saveGeo(); w.hidden = true; D.editing = null; D.addingUnder = null;
  $('#btnTodo')?.setAttribute('aria-pressed', 'false');
}

function dueState(due) {
  if (!due) return '';
  const end = new Date(due.length > 10 ? due.replace(' ', 'T') : due + 'T23:59');
  const ms = end - Date.now();
  if (ms < 0) return 'over';
  const today = new Date().toDateString() === end.toDateString();
  return today ? 'today' : ms < 2 * 86400e3 ? 'soon' : '';
}
const dueLabel = due => {
  if (!due) return '';
  const [d, t] = due.split(' ');
  const [, mo, da] = d.split('-').map(Number);
  return `${mo}/${da}${t ? ' ' + t : ''}`;
};
const joinDue = f => f.date.value ? f.date.value + (f.time.value ? ' ' + f.time.value : '') : '';

function tree() {
  const top = D.items.filter(x => !x.parent);
  const kids = new Map();
  for (const x of D.items) if (x.parent) (kids.get(x.parent) || kids.set(x.parent, []).get(x.parent)).push(x);
  return { top, kids };
}
function summary() {
  const { top, kids } = tree();
  const open = top.filter(x => !x.done);
  const live = open.flatMap(x => [x, ...(kids.get(x.id) || []).filter(k => !k.done)]);
  const over = live.filter(x => dueState(x.due) === 'over').length;
  badge(open.length, over);
  return { top, kids, open, over };
}
function badge(n, over) {
  const b = $('#todoCount'); if (!b) return;
  b.hidden = !n; b.textContent = n; b.classList.toggle('over', !!over);
  const btn = $('#btnTodo');
  if (btn) btn.title = n ? `群待办：${n} 条没做${over ? '，' + over + ' 条过期' : ''}` : '群待办';
}

function folded() { try { return new Set(JSON.parse(localStorage.getItem(foldKey(D.gid)) || '[]')); } catch { return new Set(); } }
function setFold(id, on) { const s = folded(); on ? s.add(id) : s.delete(id); localStorage.setItem(foldKey(D.gid), JSON.stringify([...s])); }

function render() {
  const w = win(); if (!w || w.hidden) return;
  const { top, kids, open, over } = summary();
  w.querySelector('.todo-win-group').textContent = D.name;
  w.querySelector('.todo-win-sum').innerHTML = (open.length ? `${open.length} 条没做` : '没有待办') + (over ? ` <span class="todo-over">${over} 条过期</span>` : '');
  const body = w.querySelector('.todo-win-body');
  const keep = body.scrollTop;
  body.innerHTML = '';

  const add = document.createElement('form'); add.className = 'todo-new';
  add.innerHTML = `<input type="text" name="text" placeholder="加一条待办，回车保存" maxlength="300"><input type="date" name="date" title="截止日期（可选）"><input type="time" name="time" title="截止时间（可选，先选日期）"><button class="btn primary">加</button>`;
  add.onsubmit = async e => {
    e.preventDefault();
    const text = add.text.value.trim(); if (!text) return;
    try { await api(`/api/groups/${D.gidId}/todos`, { method: 'POST', body: JSON.stringify({ text, due: joinDue(add) }) }); add.reset(); await load(); w.querySelector('.todo-new input[type=text]')?.focus(); }
    catch (err) { toast(err.message); }
  };
  body.append(add);

  const fold = folded();
  const list = document.createElement('div'); list.className = 'todo-list';
  for (const it of open) block(list, it, kids.get(it.id) || [], fold);
  if (!open.length) list.insertAdjacentHTML('beforeend', '<div class="muted todo-empty">没有没做的。上面加一条；一件事步骤多，可以点「＋ 子项」拆开。agent 也能帮你记（desk todo-add）。</div>');
  body.append(list);

  const done = top.filter(x => x.done);
  if (done.length) {
    const t = document.createElement('button'); t.type = 'button'; t.className = 'todo-done-toggle';
    t.textContent = `${D.showDone ? '▾' : '▸'} 已完成 ${done.length}`;
    t.onclick = () => { D.showDone = !D.showDone; render(); };
    body.append(t);
    if (D.showDone) { const dl = document.createElement('div'); dl.className = 'todo-list done'; for (const it of done) block(dl, it, kids.get(it.id) || [], fold); body.append(dl); }
  }
  body.scrollTop = keep;
}

function block(list, it, children, fold) {
  const box = document.createElement('div'); box.className = 'todo-block';
  const shut = fold.has(it.id) && children.length;
  box.append(row(it, { children, shut }));
  if (children.length && !shut) {
    const sub = document.createElement('div'); sub.className = 'todo-sub';
    for (const k of children) sub.append(row(k, {}));
    box.append(sub);
  }
  if (D.addingUnder === it.id) {
    const f = document.createElement('form'); f.className = 'todo-new todo-sub-new';
    f.innerHTML = `<input type="text" name="text" placeholder="子项，回车保存；Esc 取消" maxlength="300"><input type="date" name="date" title="截止日期（可选）"><input type="time" name="time" title="截止时间（可选）"><button class="btn primary">加</button><button type="button" class="btn" data-x>取消</button>`;
    f.onsubmit = async e => {
      e.preventDefault();
      const text = f.text.value.trim(); if (!text) return;
      try { await api(`/api/groups/${D.gidId}/todos`, { method: 'POST', body: JSON.stringify({ text, due: joinDue(f), parent: it.id }) }); setFold(it.id, false); await load(); win().querySelector('.todo-sub-new input[type=text]')?.focus(); }
      catch (err) { toast(err.message); }
    };
    const cancel = () => { D.addingUnder = null; render(); };
    f.querySelector('[data-x]').onclick = cancel;
    f.addEventListener('keydown', e => { if (e.key === 'Escape') { e.preventDefault(); cancel(); } });
    box.append(f);
    setTimeout(() => f.text.focus());
  }
  list.append(box);
}

function row(it, { children = null, shut = false }) {
  const r = document.createElement('div');
  r.className = 'todo-row' + (it.parent ? ' is-sub' : '') + (it.done ? ' is-done' : '') + (it.due ? ' due-' + (dueState(it.due) || 'later') : '');
  if (!it.parent) {
    const c = document.createElement('button'); c.type = 'button'; c.className = 'todo-caret';
    if (children?.length) { c.textContent = shut ? '▸' : '▾'; c.title = shut ? '展开子项' : '收起子项'; c.onclick = () => { setFold(it.id, !shut); render(); }; }
    else { c.disabled = true; c.textContent = ''; }
    r.append(c);
  }
  const cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = it.done;
  cb.title = it.done ? '标回没做' : (children?.some(k => !k.done) ? '打勾（子项也一起勾上）' : '打勾');
  cb.onchange = () => patch(it.id, { done: cb.checked });
  r.append(cb);
  if (D.editing === it.id) {
    const f = document.createElement('form'); f.className = 'todo-edit';
    const [d, t] = (it.due || '').split(' ');
    f.innerHTML = `<input type="text" name="text" maxlength="300"><input type="date" name="date"><input type="time" name="time"><button class="btn primary">保存</button><button type="button" class="btn" data-x>取消</button>`;
    f.text.value = it.text; f.date.value = d || ''; f.time.value = t || '';
    f.onsubmit = e => { e.preventDefault(); D.editing = null; patch(it.id, { text: f.text.value, due: joinDue(f) }); };
    f.querySelector('[data-x]').onclick = () => { D.editing = null; render(); };
    f.addEventListener('keydown', e => { if (e.key === 'Escape') { e.preventDefault(); D.editing = null; render(); } });
    r.append(f);
    setTimeout(() => f.text.focus());
    return r;
  }
  const text = document.createElement('span'); text.className = 'todo-text'; text.textContent = it.text; text.title = '双击修改';
  text.ondblclick = () => { D.editing = it.id; render(); };
  r.append(text);
  if (children?.length) {
    const n = children.filter(k => k.done).length;
    r.insertAdjacentHTML('beforeend', `<span class="todo-prog${n === children.length ? ' full' : ''}" title="子项完成 ${n} / ${children.length}">${n}/${children.length}</span>`);
  }
  if (it.by && it.by !== 'user') r.insertAdjacentHTML('beforeend', `<span class="todo-by" title="${esc(it.by)} 帮你记的">${esc(it.by)} 记</span>`);
  if (it.due) r.insertAdjacentHTML('beforeend', `<span class="todo-due" title="截止 ${esc(it.due)}">${dueLabel(it.due)}</span>`);
  const tools = document.createElement('span'); tools.className = 'todo-tools';
  if (!it.parent) {
    const sub = document.createElement('button'); sub.type = 'button'; sub.className = 'todo-icon todo-addsub'; sub.title = '给这条加子项'; sub.textContent = '＋ 子项';
    sub.onclick = () => { D.addingUnder = it.id; render(); };
    tools.append(sub);
  }
  const edit = document.createElement('button'); edit.type = 'button'; edit.className = 'todo-icon'; edit.title = '修改'; edit.textContent = '✎';
  edit.onclick = () => { D.editing = it.id; render(); };
  const del = document.createElement('button'); del.type = 'button'; del.className = 'todo-icon'; del.title = '删除'; del.textContent = '✕';
  del.onclick = async () => {
    const n = children?.length || 0;
    if (!confirm(`删除这条待办？${n ? `\n它的 ${n} 个子项也一起删。` : ''}\n${it.text}`)) return;
    try { await api(`/api/todos/${it.id}`, { method: 'DELETE' }); await load(); } catch (e) { toast(e.message); }
  };
  tools.append(edit, del);
  r.append(tools);
  return r;
}
async function patch(id, body) {
  try { await api(`/api/todos/${id}`, { method: 'PATCH', body: JSON.stringify(body) }); await load(); }
  catch (e) { toast(e.message); render(); }
}
