import { md, esc, csvTable } from './md.js';
import { openScreenshot, openClippedShot } from './screenshot.js';
import { clampLong, clampNotice } from './layout.js';
import { attachTimeline, refreshTimeline } from './timeline.js';
import { attachTodos, refreshTodos } from './todos.js';
import { openReview } from './review.js';

const $ = s => document.querySelector(s);
const el = (tag, attrs = {}, html) => { const e = document.createElement(tag); for (const [k, v] of Object.entries(attrs)) { if (k === 'class') e.className = v; else if (k.startsWith('on')) e.addEventListener(k.slice(2), v); else if (v != null) e.setAttribute(k, v); } if (html != null) e.innerHTML = html; return e; };
const ls = { get(k, d) { try { const v = localStorage.getItem('desk:' + k); return v == null ? d : JSON.parse(v); } catch { return d; } }, set(k, v) { try { localStorage.setItem('desk:' + k, JSON.stringify(v)); } catch {  } } };

const S = { agents: {}, groups: [], cur: null, msgs: [], hasMore: false, files: [], tools: [], inbox: [], attention: new Set(), config: {}, lastRead: ls.get('lastRead', {}), seenInbox: new Set() };
const STATE_LABEL = { waiting: '守候中', working: '在做', stuck: '可能在等你', idle: '空闲', offline: '离线', unjoined: '未入群' };
const TASK_LABEL = { queued: '排队', delivered: '已送达', working: '在做', done: '完成', failed: '失败', cancelled: '已取消' };
const TASK_KIND = { ask: '（提问）', answer: '（答复）' };

async function api(p, opt = {}) {
  const r = await fetch(p, { credentials: 'same-origin', ...opt, headers: { ...(opt.body && !(opt.body instanceof Blob) && !(opt.body instanceof File) ? { 'Content-Type': 'application/json' } : {}), ...(opt.headers || {}) } });
  const j = await r.json().catch(() => ({ ok: false, error: 'HTTP ' + r.status }));
  if (!j.ok) throw new Error(j.error || ('HTTP ' + r.status));
  return j;
}
const post = (p, b) => api(p, { method: 'POST', body: JSON.stringify(b || {}) });
let toastT; function toast(t) { const x = $('#toast'); x.textContent = t; x.hidden = false; clearTimeout(toastT); toastT = setTimeout(() => x.hidden = true, 2600); }
async function copy(t, msg = '已复制') { try { await navigator.clipboard.writeText(t); toast(msg); } catch { prompt('复制下面的内容：', t); } }
const fmtTime = ts => { const d = new Date(ts), n = new Date(); const hm = d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }); return d.toDateString() === n.toDateString() ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`; };
const fmtSize = n => { if (n == null) return ''; const u = ['B', 'KB', 'MB', 'GB']; let i = 0; while (n >= 1024 && i < 3) { n /= 1024; i++; } return (i ? n.toFixed(1) : n) + ' ' + u[i]; };
const fileIcon = m => m.startsWith('image/') ? '🖼' : m.startsWith('video/') ? '🎬' : m.startsWith('audio/') ? '🎵' : m === 'application/pdf' ? '📕' : /word|excel|sheet|presentation|powerpoint|msword/.test(m) ? '📄' : m.startsWith('text/') || m === 'application/json' ? '📝' : '📦';
const curGroup = () => S.groups.find(g => g.gid === S.cur);
const agentColor = a => String(a).startsWith('test:') ? '#9a7b2f' : S.agents[a]?.color || (a === 'user' ? 'var(--accent)' : '#7a7a7a');

const agentLabel = a => a === 'user' ? '你' : String(a).startsWith('test:') ? `测试口（${S.agents[a.slice(5)]?.label || a.slice(5)} 代发）` : (S.agents[a]?.label || a);

function openModal(title, body, { wide = false } = {}) { $('#modalTitle').textContent = title; const b = $('#modalBody'); b.innerHTML = ''; typeof body === 'string' ? b.innerHTML = body : b.append(body); $('.modal-box').classList.toggle('wide', wide); $('#modal').hidden = false; }
function closeModal() { $('#modal').hidden = true; $('#modalBody').innerHTML = ''; }
$('#modalClose').onclick = closeModal; $('#modal').addEventListener('mousedown', e => { if (e.target.id === 'modal') closeModal(); });
function popover(anchor, content) {
  const p = $('#popover'); p.innerHTML = ''; typeof content === 'string' ? p.innerHTML = content : p.append(content); p.hidden = false;
  const r = anchor.getBoundingClientRect(); const w = p.offsetWidth, h = p.offsetHeight;
  p.style.left = Math.max(12, Math.min(r.left, innerWidth - w - 12)) + 'px';
  p.style.top = (r.bottom + 6 + h > innerHeight ? Math.max(12, r.top - h - 6) : r.bottom + 6) + 'px';
}
document.addEventListener('mousedown', e => { const p = $('#popover'); if (!p.hidden && !p.contains(e.target)) p.hidden = true; });
document.addEventListener('keydown', e => { if (e.key === 'Escape' && !$('#hubPhoto').open) { $('#popover').hidden = true; if (!$('#modal').hidden) closeModal(); } });

const hubPhoto = $('#hubPhoto');
const hubPhotoImage = $('#hubPhotoImage');
const hubPhotoScale = $('#hubPhotoScale');
const hubPhotoStage = $('#hubPhotoStage');
const hubPhotoStatus = $('#hubPhotoStatus');
function openHubPhoto(src, label) {
  if (hubPhoto.open) return;
  delete hubPhoto.dataset.original;
  hubPhotoScale.textContent = '原始大小';
  hubPhotoScale.disabled = true;
  hubPhotoImage.hidden = true;
  hubPhotoImage.alt = label;
  $('#hubPhotoTitle').textContent = label;
  hubPhotoStatus.hidden = false;
  hubPhotoStatus.textContent = '正在加载图片…';
  hubPhoto.showModal();
  hubPhotoStage.scrollTo(0, 0);
  hubPhotoImage.src = src;
}
function hubPhotoButton(src, label, style, loading = null) {
  const button = el('button', { class: 'hub-photo-open', type: 'button', title: '放大查看', 'aria-label': `放大查看 ${label}`, onclick: () => openHubPhoto(src, label) });
  button.append(el('img', { class: style, src, alt: label, loading }));
  return button;
}
function toggleHubPhotoSize() {
  if (hubPhotoScale.disabled) return;
  const original = hubPhoto.toggleAttribute('data-original');
  hubPhotoScale.textContent = original ? '适合窗口' : '原始大小';
  if (!original) hubPhotoStage.scrollTo(0, 0);
}
$('#hubPhotoClose').onclick = () => hubPhoto.close();
hubPhotoScale.onclick = toggleHubPhotoSize;
hubPhotoImage.ondblclick = toggleHubPhotoSize;
hubPhotoImage.onload = () => {
  if (!hubPhoto.open) return;
  hubPhotoStatus.hidden = true;
  hubPhotoImage.hidden = false;
  hubPhotoScale.disabled = false;
};
hubPhotoImage.onerror = () => {
  if (hubPhoto.open) hubPhotoStatus.textContent = '图片加载失败，请关闭后重试。';
};
hubPhoto.addEventListener('close', () => { if (!hubPhoto.open) hubPhotoImage.removeAttribute('src'); });

async function loadState() {
  const j = await api('/api/state'); S.agents = j.agents; S.groups = j.groups; S.config = j.config;
  renderGroups(); if (S.cur) renderHead();
}
async function loadMessages(before = null) {

  S.msgsQuiet = wantsQuiet();
  const j = await api(`/api/groups/S${S.cur}/messages?limit=80${before ? '&before=' + before : ''}${S.msgsQuiet ? '' : '&quiet=0'}`);
  S.hasMore = j.messages.length === 80;
  S.msgs = before ? [...j.messages, ...S.msgs] : j.messages;
  renderMessages(!before);
}
async function loadFiles() { const all = $('#allFiles').checked; const j = await api('/api/files' + (all || !S.cur ? '' : `?group=S${S.cur}`)); S.files = j.files; renderFiles(); }
async function loadTools() { const j = await api('/api/tools'); S.tools = j.tools; renderTools(); }
let inboxLoad = 0;
async function loadInbox(notify = false) {
  const request = ++inboxLoad;
  const j = await api('/api/inbox');
  if (request !== inboxLoad) return;
  S.inbox = j.items;
  const previous = S.attention;
  S.attention = new Set(S.inbox.map(it => it.msg).filter(Boolean));
  for (const id of new Set([...previous, ...S.attention])) {
    if (previous.has(id) === S.attention.has(id)) continue;
    const row = document.getElementById('m' + id.slice(1));
    if (row) markAttention(row, S.attention.has(id));
  }
  const c = $('#inboxCount'); c.textContent = S.inbox.length; c.hidden = !S.inbox.length;
  renderGroups();
  if (notify) for (const it of S.inbox) if (!S.seenInbox.has(it.id)) notifyOS('待你处理', it.text);
  S.inbox.forEach(it => S.seenInbox.add(it.id));
  if (!$('#inboxDrawer').hidden) renderInbox();
}

const ARCHIVE_CAT = '已归档';
S.showHidden = false;
function undoToast(text, label, fn) {
  const x = $('#toast'); x.replaceChildren(text + ' ', el('button', { class: 'btn small', type: 'button', onclick: () => { x.hidden = true; fn(); } }, label));
  x.hidden = false; clearTimeout(toastT); toastT = setTimeout(() => x.hidden = true, 8000);
}

const confirmArchive = g => !g.openTasks || confirm(`${g.id}「${g.name}」还有 ${g.openTasks} 张单没结（排队 / 在做）。归档只是不在列表里显示，单不会取消。继续归档？`);
async function setArchived(g, on) {
  if (on && !confirmArchive(g)) return;
  try {
    await api(`/api/groups/${g.id}`, { method: 'PATCH', body: JSON.stringify({ archived: on }) });
    await loadState();
    undoToast(`${g.id} ${on ? '已归档' : '已取消归档'}`, '撤销', () => setArchived({ ...g, openTasks: 0 }, !on));
  } catch (e) { toast(e.message); }
}
function setHidden(g, on) {
  const h = ls.get('hiddenGroups', {}); if (on) h[g.gid] = 1; else delete h[g.gid]; ls.set('hiddenGroups', h);
  renderGroups();
  if (on) undoToast(`${g.id} 已隐藏（只在这台电脑上，搜群名能找回）`, '撤销', () => setHidden(g, false));
}
function renderGroups() {
  const nav = $('#groupList'); nav.innerHTML = '';
  const f = $('#groupFilter').value.trim().toLowerCase();
  const hidden = ls.get('hiddenGroups', {}), collapsed = ls.get('collapsedCats', { [ARCHIVE_CAT]: 1 });
  const match = g => !f || (g.name + g.id + g.category + (g.project || '')).toLowerCase().includes(f);

  const isHidden = g => hidden[g.gid] && !f && !S.showHidden && g.gid !== S.cur;
  const list = S.groups.filter(g => match(g) && !isHidden(g));
  const hiddenCount = S.groups.filter(g => hidden[g.gid] && match(g)).length;
  const pending = new Map(); for (const it of S.inbox) if (it.gid) pending.set(it.gid, (pending.get(it.gid) || 0) + 1);
  const cats = new Map();
  for (const g of list) { const c = g.archived ? ARCHIVE_CAT : g.pinned ? '置顶' : (g.category || '未分组'); if (!cats.has(c)) cats.set(c, []); cats.get(c).push(g); }
  const rank = c => c === '置顶' ? 0 : c === ARCHIVE_CAT ? 3 : c === '未分组' ? 2 : 1;
  const order = [...cats.keys()].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b, 'zh'));
  for (const c of order) {
    const gs = cats.get(c), shut = !!collapsed[c] && !f;
    const isUnread = g => !g.archived && g.lastMsg > (S.lastRead[g.gid] || 0) && g.gid !== S.cur;
    const unreadN = gs.filter(isUnread).length, pendN = gs.reduce((n, g) => n + (pending.get(g.gid) || 0), 0);
    const head = el('div', { class: 'gcat' + (shut ? ' shut' : ''), role: 'button', tabindex: '0', title: shut ? '展开' : '收起' },
      `<span class="gc-arrow">${shut ? '▸' : '▾'}</span><span class="gc-name">${esc(c)}</span><span class="gc-n">${gs.length}</span>` +
      (shut && unreadN ? `<span class="gc-badge unread" title="${unreadN} 个群有未读">${unreadN}</span>` : '') +
      (shut && pendN ? `<span class="gc-badge pend" title="${pendN} 件待你处理">待 ${pendN}</span>` : ''));
    head.onclick = () => { const k = ls.get('collapsedCats', { [ARCHIVE_CAT]: 1 }); if (k[c]) delete k[c]; else k[c] = 1; ls.set('collapsedCats', k); renderGroups(); };
    head.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); head.onclick(); } };
    nav.append(head);
    for (const g of gs) {
      if (shut && g.gid !== S.cur) continue;
      const pend = pending.get(g.gid) || 0;

      const lp = g.lastPreview, who = !lp ? '' : lp.kind === 'system' ? '' : lp.kind === 'hub' ? '台账：' : (lp.sender === 'user' ? '你' : agentLabel(lp.sender)) + '：';
      const when = g.lastTs ? (new Date(g.lastTs).toDateString() === new Date().toDateString() ? fmtTime(g.lastTs) : `${new Date(g.lastTs).getMonth() + 1}/${new Date(g.lastTs).getDate()}`) : '';
      const it = el('div', { class: 'gitem' + (g.gid === S.cur ? ' active' : '') + (g.archived ? ' archived' : '') + (hidden[g.gid] ? ' hidden-g' : '') + (isUnread(g) ? ' unread' : ''), title: [g.id, g.project, g.openTasks ? `${g.openTasks} 张单没结` : ''].filter(Boolean).join(' · ') },
        `<div class="gi-main"><div class="gi-row"><span class="gi-name">${esc(g.name)}</span><span class="gi-time">${esc(when)}</span></div>`
        + `<div class="gi-row"><span class="gi-prev">${lp ? esc(who + lp.text) : `<span class="gi-id">${g.id}</span>`}</span>${pend ? `<span class="gi-pend" title="${pend} 件待你处理">待 ${pend}</span>` : ''}${isUnread(g) ? '<span class="dot" title="有未读"></span>' : ''}</div></div>`);
      const tools = el('span', { class: 'gi-tools' });
      tools.append(el('button', { type: 'button', title: hidden[g.gid] ? '取消隐藏' : '隐藏（只影响这台电脑的显示，搜索能找回）', onclick: e => { e.stopPropagation(); setHidden(g, !hidden[g.gid]); } }, hidden[g.gid] ? '显示' : '隐藏'));
      tools.append(el('button', { type: 'button', title: g.archived ? '取消归档' : '归档（可撤销；记录保留，不动项目）', onclick: e => { e.stopPropagation(); setArchived(g, !g.archived); } }, g.archived ? '取消归档' : '归档'));
      it.append(tools);
      it.onclick = () => selectGroup(g.gid);
      nav.append(it);
    }
  }
  if (hiddenCount && !f) {
    const t = el('div', { class: 'gcat ghidden-toggle', role: 'button', tabindex: '0' }, S.showHidden ? `收起已隐藏的 ${hiddenCount} 个群` : `已隐藏 ${hiddenCount} 个群 · 显示`);
    t.onclick = () => { S.showHidden = !S.showHidden; renderGroups(); };
    nav.append(t);
  }
  if (!list.length) nav.append(el('div', { class: 'muted small', style: 'padding:8px' }, S.groups.length ? '没有匹配的群' : '还没有群'));
}
$('#groupFilter').oninput = renderGroups;

async function selectGroup(gid) {
  S.cur = gid; ls.set('cur', gid); $('#left').classList.remove('open');
  $('#emptyState').hidden = true; $('#chat').hidden = false;
  renderScreenshotDrafts();
  renderHead(); pollQueues(); await loadMessages(); loadFiles(); loadOverview().catch(() => {});
  markRead(); renderGroups(); $('#input').focus();
}
function markRead() { const g = curGroup(); if (!g) return; S.lastRead[g.gid] = Math.max(g.lastMsg, S.msgs.at(-1)?.n || 0); ls.set('lastRead', S.lastRead); }

function renderHead() {
  const g = curGroup(); if (!g) return;
  syncHubTab(g);
  attachTimeline(g, { hubUrl, toast, openHubCard, openReview: (gg, vid) => reviewVersion(gg, vid), insertText: insertRef });
  attachTodos(g, { toast });
  $('#gName').textContent = g.name; $('#gId').textContent = g.id;
  $('#gMeta').textContent = [g.category, g.project ? '项目：' + g.project : '', g.archived ? '已归档' : ''].filter(Boolean).join(' · ');
  const box = $('#members'); box.innerHTML = '';
  const chip = m => {
    const c = el('span', { class: 'chip', title: `${m.seat} · ${m.stateLabel}${m.team ? ' · 软件分组：' + m.team : ''}${m.role ? ' · 职位：' + m.role : ''}${m.duty ? '\n职责：' + m.duty : ''}${m.titleStale ? ' · 会话标题已过期' : ''}` }, `<span class="sdot s-${m.state}"></span>${m.role ? `<span class="role">${esc(m.role)}</span>` : ''}${esc(m.label)}<span class="st">${STATE_LABEL[m.state] || ''}${m.queued ? ' · 排队 ' + m.queued : ''}${m.titleStale ? ' · <span class="stale">标题过期</span>' : ''}</span>`);

    c.onclick = () => { const r = c.getBoundingClientRect(); memberPopover(c.closest('#popover') ? { getBoundingClientRect: () => r } : c, m); };
    return c;
  };

  const teams = [...new Set(g.members.map(m => m.team).filter(Boolean))];

  const compact = g.members.length > 6;
  box.classList.toggle('by-team', teams.length > 0 && !compact);
  box.classList.toggle('compact', compact);
  const isBusy = m => m.state === 'waiting' || m.state === 'working';
  const fullList = only => {
    const wrap = el('div', { class: 'mem-pop' });
    for (const t of only ?? (teams.length ? [...teams, ''] : [''])) {
      const list = g.members.filter(m => only || teams.length ? (m.team || '') === t : true); if (!list.length) continue;
      if (teams.length) wrap.append(el('div', { class: 'mem-pop-h' }, `${esc(t || '未分组')} <span class="n">${list.filter(isBusy).length}/${list.length}</span>`));
      const row = el('div', { class: 'mem-pop-row' });
      for (const m of list) row.append(chip(m));
      wrap.append(row);
    }
    return wrap;
  };
  if (compact) {
    for (const t of teams.length ? [...teams, ''] : ['']) {
      const list = g.members.filter(m => teams.length ? (m.team || '') === t : true); if (!list.length) continue;
      const busy = list.filter(isBusy).length, stuck = list.filter(m => m.state === 'stuck').length;
      const name = teams.length ? (t || '未分组') : '成员';
      const pill = el('span', { class: 'team-pill' + (t || !teams.length ? '' : ' none') + (stuck ? ' has-stuck' : ''), role: 'button', tabindex: '0',
        title: `${name}：${list.length} 人，${busy} 人守候或在做${stuck ? `，${stuck} 人可能在等你` : ''}\n` + list.map(m => `${m.label} · ${STATE_LABEL[m.state] || m.state}`).join('\n') + '\n点开看这组的人' },
        `<b>${esc(name)}</b><span class="n">${busy}/${list.length}</span><span class="dots">${list.map(m => `<span class="sdot s-${m.state}"></span>`).join('')}</span>${stuck ? `<span class="stuck">${stuck} 等你</span>` : ''}`);
      pill.onclick = () => popover(pill, fullList(teams.length ? [t] : null));
      pill.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pill.click(); } };
      if (t) pill.append(el('span', { class: 'q-badge', 'data-team': t }));
      box.append(pill);
    }
    const all = el('button', { class: 'btn ghost small mem-all', title: '按分组列出全部成员' }, `全部 ${g.members.length} ▾`);
    all.onclick = () => popover(all, fullList());
    box.append(all);
  } else if (!teams.length) for (const m of g.members) box.append(chip(m));
  else for (const t of [...teams, '']) {
    const list = g.members.filter(m => (m.team || '') === t); if (!list.length) continue;
    const busy = list.filter(m => m.state === 'waiting' || m.state === 'working').length;
    const row = el('div', { class: 'team-row' });
    row.append(el('span', { class: 'team-tag' + (t ? '' : ' none'), title: t ? `软件分组 ${t}：${list.length} 人，${busy} 人守候或在做` : '还没分组的成员：点成员 →「职位」设软件分组' }, `${esc(t || '未分组')} <span class="n">${busy}/${list.length}</span>`));
    if (t) row.append(el('span', { class: 'q-badge', 'data-team': t }));
    for (const m of list) row.append(chip(m));
    box.append(row);
  }
  renderQueues();
  if (!g.members.length) box.append(el('span', { class: 'muted small' }, '还没有成员，点「拉人」'));
  const n = $('#notice');
  n.innerHTML = g.notice?.trim() ? `<strong>群公告</strong> ${md(g.notice)}` : '群公告：还没有。点这里写目标、分工、已定的事（每个 agent 领活时都会先读）';
  n.classList.toggle('empty-notice', !g.notice?.trim());
  n.hidden = !g.notice?.trim();
  clampNotice(n);
  renderChains(g);
}

S.queues = [];
const secs = ms => ms == null ? '—' : ms < 1000 ? `${ms}ms` : ms < 60000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms / 60000)} 分`;
function callerLabel(c) {
  if (!c) return '未署名';
  const g = curGroup(), a = String(c).split('/').pop().toLowerCase();
  const m = g?.members.find(x => x.agent === a || x.seat.toLowerCase() === String(c).toLowerCase());
  return m ? m.label : c;
}
function renderQueues() {
  for (const b of document.querySelectorAll('.q-badge')) {
    const q = S.queues.find(x => x.team.toLowerCase() === b.dataset.team.toLowerCase());
    b.hidden = !q; if (!q) continue;
    let text, cls, tip = [`${q.label}（只读桥的状态，排队由桥负责）`];
    if (!q.ok) { text = `${q.label}：读不到`; cls = 'q-off'; tip.push(q.error || ''); }
    else if (!q.online) { text = `${q.label}：离线`; cls = 'q-off'; tip.push(q.offlineReason || ''); }
    else {
      const parts = [q.current ? `操作中 ${callerLabel(q.current.caller)} ${q.current.since ? secs(Date.now() - q.current.since) : ''}` : '空闲'];
      if (q.pending.length) parts.push(`排队 ${q.pending.length}`);
      text = `${q.label}：${parts.join(' · ')}`; cls = q.current ? 'q-busy' : 'q-idle';
      if (q.pending.length) tip.push('排队：' + q.pending.map((p, i) => `${i + 1}. ${callerLabel(p.caller)}${p.ts ? '（等了 ' + secs(Date.now() - p.ts) + '）' : ''}`).join('；'));
      if (q.stats?.n) tip.push(`最近 ${q.stats.n} 次：平均排队 ${secs(q.stats.waitAvg)}，平均操作 ${secs(q.stats.runAvg)}`);
    }
    if (b.closest('.team-pill')) text = text.replace(`${q.label}：`, '桥 ');
    b.className = 'q-badge ' + cls; b.textContent = text; b.title = tip.filter(Boolean).join('\n');
  }
}
async function pollQueues() {
  const g = curGroup();
  if (!g || document.hidden || !g.members.some(m => m.team)) return;
  try { S.queues = (await api('/api/queues')).queues || []; renderQueues(); } catch {  }
}
setInterval(pollQueues, 3000);
// 席位职位：职位、职责、模型与思考强度（Codex / Antigravity 自动建窗/接班时原生生效）、desk 管得住的权限
const ROLE_PRESETS = ['中台', '执行', '审核', '维护', '管家', '助手'];
const teamPresets = () => S.config?.teamPresets || ['AE', 'C4D', 'Spine', 'PS', 'Blender', 'UE', '通用'];
const rolePresets = () => [...ROLE_PRESETS, ...(S.config?.experts || [])];
const EFFORT_LABELS = {
  low: '低 (low)', medium: '中 (medium)', high: '高 (high)', xhigh: '极高 (xhigh)',
  max: '最大 (max)', ultra: '超高 (ultra)', persistent: '持久 (persistent)',
  'tiered-high': '分级高', 'tiered-xhigh': '分级极高',
};
const seatsEnabled = kind => kind === 'codex' ? S.config?.codexSeats : kind === 'antigravity' && S.config?.antigravitySeats;
const agentKind = (a) => {
  if (!a) return 'other';
  const client = a.client || (a.wake === 'E' ? 'Codex' : '');
  if (/codex/i.test(client)) return 'codex';
  if (/antigravity/i.test(client)) return 'antigravity';
  return 'other';
};
async function ensureModelCatalog() {
  if (S.models) return S.models;
  try { S.models = await api('/api/models'); } catch { S.models = { codex: { models: [] }, antigravity: { models: [] }, foreman: S.config?.foreman || '' }; }
  return S.models;
}
function fillEffortOptions(effortSel, list, selectedModel, currentEffort = '') {
  const item = (list || []).find(x => x.id === selectedModel);
  const defItem = (list || []).find(x => x.isDefault) || (list || [])[0];
  const efforts = selectedModel
    ? (item ? (item.supportedReasoningEfforts || []) : null)
    : (defItem?.supportedReasoningEfforts || ['low', 'medium', 'high', 'xhigh']);
  effortSel.innerHTML = '';
  effortSel.classList.remove('fixed-effort');
  if (selectedModel && item && efforts && !efforts.length) {
    effortSel.append(new Option('固定档位', ''));
    effortSel.value = '';
    effortSel.classList.add('fixed-effort');
    effortSel.disabled = true;
    return;
  }
  const opts = efforts && efforts.length ? efforts : ['low', 'medium', 'high', 'xhigh'];
  const defEff = selectedModel ? (item?.defaultReasoningEffort || opts[0]) : (defItem?.defaultReasoningEffort || '默认');
  effortSel.append(new Option(`默认（${defEff}）`, ''));
  for (const e of opts) effortSel.append(new Option(EFFORT_LABELS[e] || e, e));
  if (currentEffort && !opts.includes(currentEffort)) {
    effortSel.append(new Option(`${EFFORT_LABELS[currentEffort] || currentEffort}（当前）`, currentEffort));
  }
  effortSel.value = currentEffort || '';
  if (effortSel.dataset.rowUnchecked !== '1') effortSel.disabled = false;
}
function populateModelSelect(modelSel, effortSel, kind, currentModel = '', currentEffort = '') {
  const list = kind === 'codex' ? (S.models?.codex?.models || []) : kind === 'antigravity' ? (S.models?.antigravity?.models || []) : [];
  const defItem = list.find(x => x.isDefault) || list[0];
  modelSel.innerHTML = '';
  modelSel.append(new Option(defItem ? `默认（${defItem.displayName || defItem.id}）` : '模型：跟随默认', ''));
  let found = false;
  for (const m of list) {
    if (m.id === currentModel) found = true;
    modelSel.append(new Option(`${m.displayName || m.id}${m.isDefault ? '（默认）' : ''}`, m.id));
  }
  if (currentModel && !found) modelSel.append(new Option(`${currentModel}（当前）`, currentModel));
  modelSel.value = currentModel || '';
  fillEffortOptions(effortSel, list, modelSel.value, currentEffort);
  modelSel.onchange = () => {
    const item = list.find(x => x.id === modelSel.value);
    fillEffortOptions(effortSel, list, modelSel.value, item?.defaultReasoningEffort || '');
  };
}
function formatProvisionNote(label, r = {}) {
  if (r.delegated) return `${label}：${r.deduplicated ? '已有在途代建单' : '已派管家'} ${r.foremanSeat}（${r.task || ''}，模型 ${r.resolvedModel}）`;
  if (r.existing) return `${label}：已有绑定会话 ${String(r.session || '').slice(0, 8)}，保留未替换`;
  if (r.superseded) return `${label}：建窗/接班期间已被后续操作取代，请以当前绑定为准`;
  if (r.unknown) return `${label}：已切绑到 ${String(r.newSession || '').slice(0, 8)}，但入队结果未知（未归档旧窗），请核查原单/新窗`;
  if (r.rotated && !r.uriLaunched) return `${label}：已切换到 ${String(r.newSession || '').slice(0, 8)} 并入队（未自动拉起桌面 URI，请点「打开它的窗口」）`;
  return `${label}：已切换到 ${String(r.newSession || '').slice(0, 8)}${r.model ? `（${r.model}${r.reasoningEffort ? '/' + r.reasoningEffort : ''}）` : ''}${r.oldRenamed ? '（旧窗已标 [已接班]）' : ''}`;
}
async function editRole(g, m) {
  await ensureModelCatalog();
  const f = el('form', { class: 'form' });
  const p = m.perms || {};
  const kind = m.clientKind || agentKind(m);
  const usePicker = seatsEnabled(kind);
  f.innerHTML = `<div class="muted small">${esc(m.seat)} · ${esc(m.label)}。一个会话一个席位；职位与模型按群设置。</div>
  <label><span>职位（可选预设，也可以自己填；别人可以用 @职位 点名）</span><input type="text" name="role" list="rolePresets" maxlength="16" placeholder="如 s01（默认镜号）、审核、管家"></label>
  <datalist id="rolePresets">${rolePresets().map(r => `<option value="${esc(r)}"${ROLE_PRESETS.includes(r) ? '' : ' label="台账专家"'}>`).join('')}</datalist>
  <label><span>软件分组（这个席位主要操作哪个软件；群里人多时成员按分组排）</span><input type="text" name="team" list="teamPresets" maxlength="16" placeholder="如 AE、C4D、Spine"></label>
  <datalist id="teamPresets">${teamPresets().map(r => `<option value="${esc(r)}">`).join('')}</datalist>
  <label><span>职责（管什么、不管什么，agent 领活时会看到）</span><textarea name="duty" rows="3" maxlength="300"></textarea></label>
  <label><span>模型与思考强度（${usePicker ? '自动建窗 / 自动接班时原生生效' : 'desk 记录并提醒 agent，实际在客户端设置'}）</span>
    ${usePicker
      ? `<div class="model-pair"><select aria-label="模型" name="model"></select><select aria-label="思考强度" name="reasoningEffort"></select></div>`
      : `<div class="model-pair"><input type="text" name="model" maxlength="80" placeholder="如 claude-opus / deepseek"><input type="text" name="reasoningEffort" maxlength="32" placeholder="思考强度（可选）"></div>`}
  </label>
  <div class="muted small">desk 能管住的权限：</div>
  <label class="check"><input type="checkbox" name="ask"> 能直接提问别人（关掉后点名转提议卡）</label>
  <label class="check"><input type="checkbox" name="all"> 接收你的 @all</label>
  <label class="check"><input type="checkbox" name="hub"> 增量消息里读台账卡片</label>
  <label class="check"><input type="checkbox" name="readonly"> 只读（只能回复派给自己的单，不能点名）</label>
  <div class="row"><button type="button" class="btn" data-x>取消</button><button class="btn primary">保存</button></div>`;
  f.role.value = m.role || ''; f.team.value = m.team || ''; f.duty.value = m.duty || '';
  if (usePicker) populateModelSelect(f.model, f.reasoningEffort, kind, m.model || '', m.reasoningEffort || '');
  else { f.model.value = m.model || ''; f.reasoningEffort.value = m.reasoningEffort || ''; }
  f.ask.checked = p.ask !== false; f.all.checked = p.all !== false; f.hub.checked = p.hub !== false; f.readonly.checked = !!p.readonly;
  f.querySelector('[data-x]').onclick = closeModal;
  f.onsubmit = async e => {
    e.preventDefault();
    try {
      await api(`/api/groups/${g.id}/members/${m.agent}`, { method: 'PATCH', body: JSON.stringify({
        role: f.role.value, team: f.team.value, duty: f.duty.value, model: f.model.value, reasoningEffort: f.reasoningEffort.value,
        perms: { ask: f.ask.checked, all: f.all.checked, hub: f.hub.checked, readonly: f.readonly.checked } }) });
      closeModal(); toast('已保存'); loadState();
    } catch (err) { toast(err.message); }
  };
  openModal(`${m.label} 的职位`, f);
}

const CHAIN_LABEL = { open: '进行中', capped: '已到上限', closed: '已收口', halted: '已停止' };
function renderChains(g) {
  const box = $('#chains'); if (!box) return; box.innerHTML = '';

  const list = (g.chains || []).filter(c => c.status === 'open' || c.status === 'capped'), discs = g.discussions || [], recs = g.recurrings || [];
  box.hidden = false;
  if (!g.notice?.trim()) box.append(el('button', { class: 'linkbtn', title: '写群公告：目标、分工、已定的事（每个 agent 领活时都会先读）', onclick: () => editNotice() }, '＋公告'));

  for (const r of recs) {
    const days = r.next != null ? Math.ceil((r.next - Date.now()) / 86400000) : null;

    const left = [days != null ? `还有 ${days} 天` : '', r.everyUpdates ? `台账 ${r.updates}/${r.everyUpdates}` : ''].filter(Boolean).join(' · ');
    const rule = [r.everyDays ? `每 ${r.everyDays} 天` : '', r.everyUpdates ? `台账更新满 ${r.everyUpdates} 次` : ''].filter(Boolean).join('或');
    const chip = el('span', { class: 'chain recur' + (r.due ? ' due' : ''), title: `${r.name}：${rule}一次${r.auto ? '，到点自动派' : '，到点提醒你'}，${r.runner} 跑${r.reviewer ? `、${r.reviewer} 审` : ''}${r.lastRun ? `\n上次：${fmtTime(r.lastRun)}` : '\n还没跑过'}\n${r.text}` },
      `${r.auto ? '⟳' : '⏱'} ${esc(r.name)} · ${r.due ? (r.auto ? '到点，等上一次做完' : '到期了') : left}`);
    chip.append(el('button', { class: 'linkbtn', onclick: async () => {
      const why = prompt(`派「${r.name}」给 ${r.runner}${r.reviewer ? `（${r.reviewer} 审）` : ''}。可以写一句原因（比如「项目结束」），留空也行：`, r.due ? '每月' : '');
      if (why === null) return;
      try { await post(`/api/recurrings/${r.id}/run`, { why }); toast('已派出'); } catch (e) { toast(e.message); }
    } }, '现在跑'));
    chip.append(el('button', { class: 'linkbtn', onclick: () => editRecurring(g, r) }, '改'));
    box.append(chip);
  }

  const D_LABEL = { collecting: '征集中', summarizing: '汇总中', done: '已汇总' };
  for (const d of discs) {
    const chip = el('span', { class: 'chain disc d-' + d.status, title: `原派活 ${d.msg} · 收口人 ${agentLabel(d.closer)}\n已交：${d.submitted.map(agentLabel).join('、') || '无'}${d.missing.length ? '\n未交：' + d.missing.map(agentLabel).join('、') : ''}${d.summaryMsg ? '\n汇总：' + d.summaryMsg : ''}` },
      `💬 ${d.id} · 收口 ${esc(agentLabel(d.closer))} · 已交 ${d.submitted.length}/${d.seats.length} · ${d.stale ? '汇总待更新' : D_LABEL[d.status] || d.status}`);
    if (d.status === 'collecting') chip.append(el('button', { class: 'linkbtn', onclick: async () => {
      if (!confirm(`结束 ${d.id} 的征集？${d.missing.length ? `还没交：${d.missing.join('、')}。` : ''}会马上给 ${d.closer} 派汇总单。`)) return;
      try { await post(`/api/discussions/${d.id}/end`); } catch (e) { toast(e.message); }
    } }, '结束征集'));
    box.append(chip);
  }
  box.append(el('span', { class: 'muted small' }, g.autoCap ? `互相协作：开 · 每张派活最多 ${g.autoCap} 轮` : '互相协作：关'));

  const hasHits = recs.some(r => r.name === '命中统计' || r.name === '流程与技能复盘');
  if (!hasHits) box.append(el('button', { class: 'linkbtn quiet', title: '每月一次（项目结束再点一次）：台账规矩执行度 + 技能命中，一份报告只报变化。点开表单已预填好，确认后保存', onclick: () => editRecurring(g, null, 'hits') }, '流程与技能复盘未设'));

  if (g.hubBound && g.members.some(m => m.role === '中台') && !recs.some(r => r.name === '中台回顾')) box.append(el('button', { class: 'linkbtn quiet', title: '中台定期把群里的对话补录进台账、检查台账：台账更新满一定次数自动派一次，也能随时点「现在跑」。点开表单已预填好', onclick: () => editRecurring(g, null, 'review') }, '中台回顾未设'));
  box.append(el('button', { class: 'linkbtn', title: '定期派活：每几天或台账更新满几次派一次，A 跑 B 审', onclick: () => editRecurring(g, null) }, '＋定期派活'));
  for (const c of list) {
    const chip = el('span', { class: 'chain c-' + c.status, title: `根任务 ${c.rootTask} · 发起 ${agentLabel(c.opener)}` }, `⛓ ${c.id} · ${c.rootTask} · ${c.rounds}/${c.cap} 轮 · ${CHAIN_LABEL[c.status] || c.status}`);
    if (c.status === 'capped') chip.append(el('button', { class: 'linkbtn', onclick: async () => { try { await post(`/api/chains/${c.id}/extend`, { by: 1 }); } catch (e) { toast(e.message); } } }, '续 1 轮'));
    if (c.status === 'open' || c.status === 'capped') chip.append(el('button', { class: 'linkbtn danger', onclick: async () => { if (!confirm(`停止 ${c.id}？链上还没处理的问答会作废。`)) return; try { await post(`/api/chains/${c.id}/stop`); } catch (e) { toast(e.message); } } }, '停'));
    box.append(chip);
  }
}

const REVIEW_TEXT = '对照上次回顾后新增的对话、需求与版本，按原始消息号列出漏记事项和状态冲突，区分已确认与待确认事项。';

const RETRO_TEXT = g => (g.hubBound ? "核对本周期的任务和台账，列出尚未入账的决定与待确认项。" : "") + "按引用、实际采用、验证结果和重复问题整理变化。缺证据时注明，提交审核后再决定是否归档。";
function editRecurring(g, r, preset = null) {
  const f = el('form', { class: 'form' });
  f.innerHTML = `<div class="muted small">到点（每几天，或台账更新满几次，先到哪个算哪个）：没勾「自动派」就只提醒你（「待你处理」+ 群头倒计时），点「现在跑」才派；勾了就由 desk 直接派，上一次的还没做完就先等着。随时都能点「现在跑」。</div>
  <label><span>名称</span><input type="text" name="rname" maxlength="30" placeholder="如 命中统计"></label>
  <label><span>派给执行人的内容</span><textarea name="text" rows="5" maxlength="2000" placeholder="例如，整理本月流程变化"></textarea></label>
  <label><span>执行人（A 跑：成员名或职位）</span><input type="text" name="runner" maxlength="30"></label>
  <label><span>审核人（B 审：成员名或职位，不能和执行人相同；可留空）</span><input type="text" name="reviewer" maxlength="30"></label>
  <label><span>每几天一次（留空 = 不按天）</span><input type="number" name="everyDays" min="0" max="365"></label>
  <label><span>台账更新满几次一次（交新版本、状态变化、甲方反馈各算一次；留空 = 不按次数）${g.hubBound ? '' : '　<em>本群没绑台账，按次数不会动</em>'}</span><input type="number" name="everyUpdates" min="0" max="1000"></label>
  <label class="check"><input type="checkbox" name="auto"> 到点自动派（不用我点「现在跑」）</label>
  <div class="row">${r ? '<button type="button" class="btn danger" data-del>删除</button>' : ''}<button type="button" class="btn" data-x>取消</button><button class="btn primary">保存</button></div>`;

  if (!r && !preset && !(g.recurrings || []).some(x => x.name === '命中统计' || x.name === '流程与技能复盘')) preset = 'hits';

  f.rname.value = r?.name || (preset === 'review' ? '中台回顾' : preset === 'hits' ? '流程与技能复盘' : '');
  f.text.value = r?.text || (preset === 'hits' ? RETRO_TEXT(g) : preset === 'review' ? REVIEW_TEXT : '');
  f.runner.value = r?.runner || (preset === 'review' ? '中台' : '');
  f.reviewer.value = r?.reviewer || '';
  f.everyDays.value = r ? (r.everyDays || '') : preset === 'review' ? '' : 30;
  f.everyUpdates.value = r ? (r.everyUpdates || '') : preset === 'review' ? 20 : '';
  f.auto.checked = !!r?.auto;
  f.querySelector('[data-x]').onclick = closeModal;
  const del = f.querySelector('[data-del]');
  if (del) del.onclick = async () => { if (!confirm(`删除「${r.name}」？`)) return; await api(`/api/recurrings/${r.id}`, { method: 'DELETE' }); closeModal(); };
  f.onsubmit = async e => {
    e.preventDefault();
    try { await post(`/api/groups/${g.id}/recurrings`, { id: r?.id, name: f.rname.value, text: f.text.value, runner: f.runner.value, reviewer: f.reviewer.value, everyDays: f.everyDays.value === '' ? 0 : f.everyDays.value, everyUpdates: f.everyUpdates.value, auto: f.auto.checked }); closeModal(); toast('已保存'); }
    catch (err) { toast(err.message); }
  };
  openModal(r ? `改「${r.name}」` : '新的定期派活', f);
}
function memberPopover(anchor, m) {
  const g = curGroup();
  const d = el('div');
  const modelTxt = m.model ? `${m.model}${m.reasoningEffort ? ` · ${m.reasoningEffort}` : ''}` : (m.reasoningEffort ? `默认 · ${m.reasoningEffort}` : '默认');
  d.innerHTML = `<strong>${esc(m.label)}</strong> <span class="muted">${m.seat}</span>${m.isForeman ? '<span class="badge-foreman">席位管家</span>' : ''}
  <dl><dt>状态</dt><dd><span class="sdot s-${m.state}" style="display:inline-block"></span> ${esc(m.stateLabel)}${m.working.length ? '（' + m.working.join('、') + '）' : ''}</dd>
  <dt>软件分组</dt><dd>${esc(m.team || '未分组')}</dd>
  <dt>模型 / 强度</dt><dd>${esc(modelTxt)}</dd>
  <dt>客户端</dt><dd>${esc(m.client || '—')}</dd>
  <dt>工作窗口</dt><dd>${esc(m.title || `desk·${g.id}·${g.name}`)}${m.titleStale ? ` <span class="stale">已过期，应为 desk·${g.id}·${esc(g.name)}</span>` : ''}</dd>
  ${m.handoffTs ? `<dt>接班留言</dt><dd>${fmtTime(m.handoffTs)}：${esc(m.handoff.slice(0, 120))}${m.handoff.length > 120 ? '…' : ''}</dd>` : ''}
  <dt>怎么找到</dt><dd>${esc(m.openHint || '在它的客户端侧栏里搜上面的会话标题')}</dd>
  <dt>唤醒方式</dt><dd>${m.wake ? esc(m.wake) : '—'}${m.registered ? '' : '（还没登记）'}</dd>
  <dt>最后报到</dt><dd>${m.lastSeen ? fmtTime(m.lastSeen) : '—'}</dd></dl>`;
  const row = el('div', { class: 'prow' });
  if (m.openLink) row.append(el('a', { class: 'btn', href: m.openLink, target: '_blank', rel: 'noopener' }, '打开它的窗口'));
  row.append(el('button', { class: 'btn', onclick: async () => copy(m.title || `desk·${g.id}·${g.name}`, '已复制会话标题，去它的客户端侧栏搜') }, '复制会话标题'));
  row.append(el('button', { class: 'btn', onclick: async () => { const j = await api(`/api/groups/${g.id}/join-text/${m.agent}`); copy(j.text, '已复制入群口令'); } }, '复制入群口令'));
  if (m.joined) row.append(el('button', { class: 'btn', title: '它换了聊天窗口、上下文满了或窗口崩了：把口令粘进它新开的会话，接着用同一个席位', onclick: async () => { try { const j = await api(`/api/groups/${g.id}/handoff-text/${m.agent}`); copy(j.text, '已复制接班口令，粘进它新开的会话'); } catch (e) { toast(e.message); } } }, '会话接班'));
  if (m.canAutoProvision || m.canRotate) {
    const isAgy = m.clientKind === 'antigravity';
    const act = m.session ? (isAgy ? '派管家自动接班 / 自愈' : '自动接班（建新窗口并切绑）') : (isAgy ? '派管家自动建窗' : '自动建窗并入群');
    row.append(el('button', { class: 'btn', title: isAgy ? '派已指定的常驻 Antigravity 管家席位按本席位模型/思考强度建出顶层独立会话' : '新建 Codex 持久会话并切换绑定。接班时会尝试归档原会话。', onclick: async () => {
      if (!confirm(`对 ${m.seat} 执行「${act}」？\n当前模型/强度：${modelTxt}${m.session ? "\n请先停下旧窗口的写入，接班可能会归档旧会话。" : ""}`)) return;
      try {
        toast(`${m.seat} 正在${act}…`);
        const j = await api(`/api/groups/${g.id}/members/${m.agent}/provision`, { method: 'POST', body: JSON.stringify({ mode: m.session ? 'rotate' : 'create' }) });
        toast(formatProvisionNote(m.seat, j.provision || {}));
        $('#popover').hidden = true;
      } catch (e) { toast(e.message); }
    } }, m.session ? (isAgy ? '派管家接班' : '自动接班') : (isAgy ? '派管家建窗' : '自动建窗')));
  }
  if (m.clientKind === 'antigravity' && S.config?.antigravitySeats) {
    row.append(el('button', { class: 'btn', title: '轻量常驻 Antigravity 席位，负责代建新窗、巡检席位、清理残留与记录问题', onclick: async () => {
      try {
        await api('/api/foreman', { method: 'POST', body: JSON.stringify({ seat: m.isForeman ? '' : m.seat }) });
        S.models = null;
        await loadState();
        toast(m.isForeman ? `已取消 ${m.seat} 的席位管家角色` : `已将 ${m.seat} 设为全站席位管家`);
        $('#popover').hidden = true;
      } catch (e) { toast(e.message); }
    } }, m.isForeman ? '取消席位管家' : '设为席位管家'));
    if (m.isForeman) {
      for (const cleanup of [false, true]) {
        row.append(el('button', { class: 'btn', onclick: async () => {
          if (cleanup && !confirm('派管家巡检，并尝试归档无绑定的旧工作台会话？此操作会改变客户端中的归档状态。')) return;
          try {
            const j = await post('/api/foreman/audit', { cleanup });
            toast(`已派管家 ${j.foremanSeat || m.seat} ${cleanup ? '巡检并归档' : '只读巡检'} ${j.task || ''}`);
            $('#popover').hidden = true;
          } catch (e) { toast(e.message); }
        } }, cleanup ? '巡检并归档旧窗' : '只读巡检'));
      }
    }
  }
  row.append(el('button', { class: 'btn', onclick: () => { $('#popover').hidden = true; editRole(g, m); } }, '职位/模型'));
  row.append(el('button', { class: 'btn danger', onclick: async () => { if (!confirm(`把 ${m.label} 移出 ${g.id}？它未完成的派活会被取消。`)) return; await api(`/api/groups/${g.id}/members/${m.agent}`, { method: 'DELETE' }); $('#popover').hidden = true; } }, '移出群'));
  d.append(row);
  popover(anchor, d);
}

$('#notice').onclick = e => { if (e.target.closest('a')) return; const n = e.currentTarget; if (n.classList.contains('notice-fold') && !n.classList.contains('notice-open')) { n.classList.add('notice-open'); return; } editNotice(); };
function editNotice() {
  const g = curGroup();
  const f = el('form', { class: 'form' });
  f.innerHTML = `<label><span>群公告（200–600 字为宜：目标、分工、已定的事、在做的事、待你定的事）</span><textarea name="notice" rows="10"></textarea></label><div class="row"><button type="button" class="btn" data-x>取消</button><button class="btn primary">保存</button></div>`;
  f.notice.value = g.notice || '';
  f.querySelector('[data-x]').onclick = closeModal;
  f.onsubmit = async e => { e.preventDefault(); await api(`/api/groups/${g.id}`, { method: 'PATCH', body: JSON.stringify({ notice: f.notice.value }) }); closeModal(); };
  openModal(`${g.id} 群公告`, f);
}

function agentPicker(exclude = []) {
  const all = Object.values(S.agents).filter(a => !exclude.includes(a.name));
  const names = all.filter(a => !a.retired), retired = all.filter(a => a.retired);
  const box = el('div');
  const autoAvailable = S.config?.codexSeats || S.config?.antigravitySeats;
  const foremanNow = S.config?.foreman || S.models?.foreman || '';
  // 仅展开已选成员的配置，留空使用客户端默认值。
  box.innerHTML = `<div class="pick">${names.map(a => {
    const kind = agentKind(a);
    const modelCtrls = seatsEnabled(kind)
      ? `<select aria-label="模型" class="pick-model" data-model="${esc(a.name)}" data-kind="${kind}" disabled></select><select aria-label="思考强度" class="pick-effort" data-effort="${esc(a.name)}" data-row-unchecked="1" disabled></select>`
      : '';
    return `<div class="pick-row"><label class="check"><input type="checkbox" value="${esc(a.name)}"> <span class="sdot" style="background:${esc(a.color)}"></span>${esc(a.label)} <span class="muted small">${esc(a.name)}</span></label><input type="text" class="pick-role" data-role="${esc(a.name)}" list="pickRolePresets" placeholder="职位如 s01" maxlength="16" disabled>${modelCtrls}<button type="button" class="pick-del" data-del="${esc(a.name)}" title="从名单移除 ${esc(a.label)}（不删记录、旧消息照常显示，可恢复）">移除</button></div>`;
  }).join('') || '<span class="muted small">还没有 agent 登记过</span>'}</div>
  ${retired.length ? `<details class="pick-retired"><summary class="muted small">已移除 ${retired.length} 个 · 点开可恢复</summary><div class="pick-retired-list">${retired.map(a => `<span class="pick-ret"><span class="sdot" style="background:${esc(a.color)}"></span>${esc(a.label)} <span class="muted small">${esc(a.name)}</span><button type="button" class="btn ghost small" data-restore="${esc(a.name)}">恢复</button></span>`).join('')}</div></details>` : ''}
  ${autoAvailable ? `<label class="check" style="margin-top:8px"><input type="checkbox" data-auto-provision> 仅本次为新成员自动建窗</label>
  <div class="muted small">${S.config?.codexSeats ? 'Codex 直接创建会话。' : ''}${S.config?.antigravitySeats ? (foremanNow ? `Antigravity 由管家 ${esc(foremanNow)} 代建。` : 'Antigravity 需先指定管家。') : ''}不支持的席位使用入群口令。</div>` : '<div class="muted small">当前使用入群口令。自动建窗默认关闭，启用方式见接入说明。</div>'}
  <label style="display:block;margin-top:8px"><span class="muted small">软件分组（可选）：这次拉进来的人都归到这个分组，比如一批 AE 会话填 AE</span><input type="text" data-team list="pickTeamPresets" maxlength="16" placeholder="如 AE、C4D、Spine"></label>
  <label style="display:block;margin-top:8px"><span class="muted small">还没登记的 agent：填它将来用的名字（小写，逗号分隔），入群口令里会带上登记步骤</span><input type="text" data-new placeholder="比如 writer, reviewer"></label>`;
  box.insertAdjacentHTML('beforeend', `<datalist id="pickRolePresets">${rolePresets().map(r => `<option value="${esc(r)}"${ROLE_PRESETS.includes(r) ? '' : ' label="台账专家"'}>`).join('')}</datalist><datalist id="pickTeamPresets">${teamPresets().map(r => `<option value="${esc(r)}">`).join('')}</datalist>`);
  for (const ms of box.querySelectorAll('.pick-model')) {
    const es = box.querySelector(`[data-effort="${CSS.escape(ms.dataset.model)}"]`);
    populateModelSelect(ms, es, ms.dataset.kind, '', '');
  }
  box.team = () => box.querySelector('[data-team]').value.trim();
  box.autoProvision = () => !!box.querySelector('[data-auto-provision]')?.checked;
  box.addEventListener('click', async e => {
    const del = e.target.closest('[data-del]'), res = e.target.closest('[data-restore]');
    const name = del?.dataset.del || res?.dataset.restore; if (!name) return;
    e.preventDefault();
    if (del && !confirm(`从拉人名单移除「${S.agents[name]?.label || name}」？\n\n不删它的登记和旧消息，以后可以在「已移除」里恢复；它重新登记也会自动回来。`)) return;
    try {
      const j = await api(`/api/agents/${encodeURIComponent(name)}/retire`, { method: 'POST', body: JSON.stringify({ retired: !!del }) });
      if (j.agent) S.agents[name] = j.agent;
      if (del) { del.closest('.pick-row').remove(); toast(`已移除 ${S.agents[name]?.label || name}。要恢复：再打开拉人，底部「已移除」里点恢复`); }
      else { toast(`已恢复 ${S.agents[name]?.label || name}，重新打开拉人窗口就能看到`); res.closest('.pick-ret').remove(); }
    } catch (err) { toast(/^(not found|HTTP 404)$/.test(String(err.message || err)) ? '这个功能要重启 agent desk 后才能用' : (err.message || String(err))); }
  });
  box.addEventListener('change', e => {
    const c = e.target.closest('input[type=checkbox]'); if (!c || c.hasAttribute('data-auto-provision')) return;
    const key = CSS.escape(c.value);
    const r = box.querySelector(`[data-role="${key}"]`);
    const ms = box.querySelector(`[data-model="${key}"]`);
    const es = box.querySelector(`[data-effort="${key}"]`);
    if (r) { r.disabled = !c.checked; if (c.checked) r.focus(); }
    if (ms) ms.disabled = !c.checked;
    if (es) {
      es.dataset.rowUnchecked = c.checked ? '0' : '1';
      es.disabled = !c.checked || es.classList.contains('fixed-effort');
    }
  });
  box.roles = () => Object.fromEntries([...box.querySelectorAll('.pick-role:not(:disabled)')].map(i => [i.dataset.role, i.value.trim()]).filter(([, v]) => v));
  box.models = () => Object.fromEntries([...box.querySelectorAll('.pick-model:not(:disabled)')].map(i => [i.dataset.model, i.value.trim()]).filter(([, v]) => v));
  box.efforts = () => Object.fromEntries([...box.querySelectorAll('.pick-effort:not(:disabled):not(.fixed-effort)')].map(i => [i.dataset.effort, i.value.trim()]).filter(([, v]) => v));
  box.values = () => [...new Set([...[...box.querySelectorAll('.pick input[type=checkbox]:checked')].map(i => i.value), ...box.querySelector('[data-new]').value.split(/[,，\s]+/).map(s => s.trim().toLowerCase()).filter(Boolean)])];
  return box;
}
async function setRoles(g, pick, onlyAgents = null) {
  const allow = onlyAgents ? new Set(onlyAgents) : null;
  const roles = pick.roles(), models = pick.models(), efforts = pick.efforts(), team = pick.team();
  const targets = new Set([...Object.keys(roles), ...Object.keys(models), ...Object.keys(efforts), ...(team ? pick.values() : [])]);
  for (const agent of targets) {
    if (allow && !allow.has(agent)) continue;
    await api(`/api/groups/${g.id}/members/${agent}`, { method: 'PATCH', body: JSON.stringify({
      ...(roles[agent] ? { role: roles[agent] } : {}),
      ...(models[agent] ? { model: models[agent] } : {}),
      ...(efforts[agent] ? { reasoningEffort: efforts[agent] } : {}),
      ...(team ? { team } : {}),
    }) });
  }
}
async function provisionAfterAdd(g, names, pick) {
  const uniq = [...new Set(names)];
  if (!pick.autoProvision()) return { manual: uniq, notes: [] };
  const manual = [], notes = [];
  for (const n of uniq) {
    if (!S.agents[n]) { manual.push(n); continue; } // 尚未登记的新 agent 先走入群口令里的登记步骤
    const kind = agentKind(S.agents[n]);
    if (!seatsEnabled(kind)) { manual.push(n); continue; }
    try {
      const j = await api(`/api/groups/${g.id}/members/${n}/provision`, { method: 'POST', body: JSON.stringify({ mode: 'create' }) });
      notes.push(formatProvisionNote(n, j.provision || {}));
    } catch (e) {
      notes.push(`${n} 自动建窗未执行（${e.message}），已转入群口令`);
      manual.push(n);
    }
  }
  return { manual, notes };
}
function validatePickMeta(pick) {
  const roles = pick.roles(), team = pick.team();
  for (const [ag, role] of Object.entries(roles)) {
    if (/[@\s「」"`]/.test(role)) throw new Error(`${ag} 的职位「${role}」不能含空格、@ 或引号`);
  }
  if (team && /[@\s「」"`]/.test(team)) throw new Error(`软件分组「${team}」不能含空格、@ 或引号`);
}
async function showJoinTexts(g, names) {
  const d = el('div');
  d.append(el('p', {}, '把下面每段口令复制到对应 agent 的<strong>客户端里新开的会话</strong>，它会自己入群并开始守候。那个会话以后就是它在本群的工作窗口。'));
  for (const n of names) {
    const j = await api(`/api/groups/${g.id}/join-text/${n}`);
    const pre = el('pre', { class: 'join' }); pre.textContent = j.text;
    d.append(el('div', {}, `<strong>${esc(agentLabel(n))}</strong>`), pre, el('button', { class: 'btn', onclick: () => copy(j.text, `已复制 ${n} 的入群口令`) }, '复制'));
  }
  openModal(`${g.id} 入群口令`, d);
}
$('#btnNewGroup').onclick = async () => {
  await ensureModelCatalog();
  const f = el('form', { class: 'form' });
  f.innerHTML = `<label><span>群名</span><input type="text" name="name" required placeholder="比如 演示群"></label>
  <label><span>分组（可选）</span><input type="text" name="category" list="cats" placeholder="项目 / 研究 / 杂事"></label>
  <datalist id="cats">${[...new Set(S.groups.map(g => g.category).filter(Boolean))].map(c => `<option value="${esc(c)}">`).join('')}</datalist>
  <label><span>绑定项目（可选：协作根目录内的文件夹名；没有就先点工具页签「项目…」新建）</span><input type="text" name="project" list="projNames" placeholder="比如 demo"></label>${projDatalist()}
  <label><span>台账通知（绑定项目后生效）</span><select name="hubFeed"><option value="2">分级：普通版本动态只进台账面板，甲方反馈、定稿、废弃、版本倒退进群</option><option value="1">全部进群（新版本和状态变化都进）</option><option value="0">不进群</option></select></label>
  <label><span>拉哪些 agent 进群</span></label><div data-pick></div>
  <div class="row"><button type="button" class="btn" data-x>取消</button><button class="btn primary">建群</button></div>`;
  const pick = agentPicker(); f.querySelector('[data-pick]').append(pick);
  f.querySelector('[data-x]').onclick = closeModal;
  f.onsubmit = async e => {
    e.preventDefault();
    try {
      validatePickMeta(pick);
      const members = pick.values();
      const j = await post('/api/groups', { name: f.name.value, category: f.category.value, project: f.project.value, hubFeed: Number(f.hubFeed.value), members });
      await setRoles(j.group, pick);
      const { manual, notes } = members.length ? await provisionAfterAdd(j.group, members, pick) : { manual: [], notes: [] };
      await loadState(); await selectGroup(j.group.gid);
      if (notes.length) toast(notes.join('；'));
      if (manual.length) await showJoinTexts(j.group, manual); else closeModal();
    } catch (err) { toast(err.message); }
  };
  openModal('新建群', f);
  f.name.focus();
};
$('#btnAddMember').onclick = async () => {
  await ensureModelCatalog();
  const g = curGroup();
  const f = el('form', { class: 'form' });
  const pick = agentPicker(g.members.map(m => m.agent));
  f.append(pick); f.append(el('div', { class: 'row' }, '<button type="button" class="btn" data-x>取消</button><button class="btn primary">拉进群</button>'));
  f.querySelector('[data-x]').onclick = closeModal;
  f.onsubmit = async e => {
    e.preventDefault();
    const names = pick.values();
    if (!names.length) return toast('先选一个');
    try {
      validatePickMeta(pick);
      const existingSet = new Set(g.members.map(m => m.agent));
      const newlyAdded = [];
      for (const n of names) {
        const r = await post(`/api/groups/${g.id}/members`, { agent: n });
        if (r.added === true || (r.added === undefined && !existingSet.has(n))) newlyAdded.push(n);
      }
      await setRoles(g, pick, newlyAdded);
      const { manual, notes } = newlyAdded.length ? await provisionAfterAdd(g, newlyAdded, pick) : { manual: [], notes: ['所选成员均已在群内，未重复建窗'] };
      await loadState();
      if (notes.length) toast(notes.join('；'));
      if (manual.length) await showJoinTexts(g, manual); else closeModal();
    } catch (err) { toast(err.message); }
  };
  openModal(`拉人进 ${g.id}`, f);
};
$('#btnGroupSettings').onclick = () => {
  const g = curGroup();
  const f = el('form', { class: 'form' });
  f.innerHTML = `<label><span>群名</span><input type="text" name="name" required></label><label><span>分组</span><input type="text" name="category"></label>
  <label><span>绑定项目</span><input type="text" name="project" list="projNames"></label>${projDatalist()}
  <label><span>台账通知（绑定项目后生效）</span><select name="hubFeed"><option value="2">分级：普通版本动态只进台账面板，甲方反馈、定稿、废弃、版本倒退进群</option><option value="1">全部进群（新版本和状态变化都进）</option><option value="0">不进群</option></select></label>
  <label class="check"><input type="checkbox" name="pinned"> 置顶</label><label class="check"><input type="checkbox" name="archived"> 归档（不在列表里显示，记录保留）</label>
  <label><span>互相协作：每张派活上 agent 之间最多几轮问答不用你批（0 = 关，agent 的 @ 都要你批）</span><input type="number" name="autoCap" min="0" max="20" step="1"></label>
  <div class="muted small">一轮 = 问 → 答 → 确认，只有提问算轮次。到上限、对方没守候时转回你手上。派活消息里写「轮次≤N」可以单独放宽。</div>
  <div class="row"><button type="button" class="btn" data-x>取消</button><button class="btn primary">保存</button></div>`;
  f.name.value = g.name; f.category.value = g.category; f.project.value = g.project; f.pinned.checked = g.pinned; f.archived.checked = g.archived; f.autoCap.value = g.autoCap || 0;
  f.hubFeed.value = String(Number(g.hubFeed ?? 1));
  if (g.hubIssue) f.project.parentElement.append(el('span', { class: 'muted small' }, esc(g.hubIssue)));
  f.querySelector('[data-x]').onclick = closeModal;
  f.onsubmit = async e => { e.preventDefault(); if (f.archived.checked && !g.archived && !confirmArchive(g)) return; try { await api(`/api/groups/${g.id}`, { method: 'PATCH', body: JSON.stringify({ name: f.name.value, category: f.category.value, project: f.project.value, hubFeed: Number(f.hubFeed.value), pinned: f.pinned.checked, archived: f.archived.checked, autoCap: Number(f.autoCap.value) || 0 }) }); closeModal(); await loadState(); } catch (err) { toast(err.message); } };
  openModal(`${g.id} 设置`, f);
};

const filesCache = new Map();
async function fileInfo(n) {
  if (filesCache.has(n)) return filesCache.get(n);
  const hit = S.files.find(f => f.n === n);
  if (hit) { filesCache.set(n, hit); return hit; }
  const j = await api('/api/files'); for (const f of j.files) filesCache.set(f.n, f);
  return filesCache.get(n) || null;
}
function ctxLinks(root) {
  const g = curGroup(); if (!g?.project) return;
  for (const t of S.tools.filter(t => t.contextLink?.pattern)) {
    let re; try { re = new RegExp(t.contextLink.pattern, 'g'); } catch { continue; }
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, { acceptNode: n => n.parentElement.closest('code,pre,a,.ref,.fref,.ctx') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT });
    const nodes = []; while (walker.nextNode()) nodes.push(walker.currentNode);
    for (const n of nodes) {
      const s = n.nodeValue; re.lastIndex = 0; if (!re.test(s)) continue; re.lastIndex = 0;
      const frag = document.createDocumentFragment(); let last = 0, m;
      while ((m = re.exec(s))) {
        frag.append(s.slice(last, m.index));
        const a = el('span', { class: 'ctx', title: `${t.label}：点一下复制查看命令` }); a.textContent = m[0];
        const cmd = (t.contextLink.template || '{match}').replaceAll('{match}', m[1] || m[0]).replaceAll('{project}', g.project);
        a.onclick = () => copy(cmd, `已复制 ${t.label} 命令`);
        frag.append(a); last = m.index + m[0].length;
      }
      frag.append(s.slice(last)); n.replaceWith(frag);
    }
  }
}
const isHandoffTask = task => task.kind === 'ask' || task.kind === 'answer';
function isAgentExchange(m) {
  if (m.kind === 'brief' || m.tasks?.some(isHandoffTask)) return true;
  const original = m.task && S.msgs.find(x => x.id === m.replyTo);
  return !!original?.tasks?.some(task => task.id === m.task && isHandoffTask(task));
}
function messageAudience(m) {
  if (m.sender === 'user') return 'self';
  if ((m.kind !== 'chat' && m.kind !== 'brief') || m.sender.startsWith('test:')) return null;
  return isAgentExchange(m) ? 'exchange' : 'addressed';
}
function markAttention(row, pending) {
  row.classList.toggle('needs-attention', pending);
  row.querySelector('.msg-attention').hidden = !pending;
}

function editInline(m, body, textEl) {
  if (body.querySelector('.medit')) return;
  const box = el('div', { class: 'medit' });
  const ta = el('textarea', { rows: Math.min(12, Math.max(3, m.text.split('\n').length + 1)) }); ta.value = m.text;
  const save = el('button', { class: 'btn primary' }, '保存'), cancel = el('button', { class: 'btn ghost' }, '取消');
  const hint = el('span', { class: 'muted small' }, 'Ctrl+Enter 保存 · Esc 取消 · 改 @ 不会重新派活');
  const bar = el('div', { class: 'medit-bar' }); bar.append(save, cancel, hint);
  box.append(ta, bar);
  textEl.hidden = true; textEl.after(box);
  const close = () => { box.remove(); textEl.hidden = false; };
  const doSave = async () => {
    const v = ta.value.trim(); if (!v) return toast('不能改成空的；要删掉请用撤回');
    if (v === m.text) return close();
    save.disabled = true;
    try { await api(`/api/messages/${m.id}`, { method: 'PATCH', body: JSON.stringify({ text: v }) }); toast('已修改'); }
    catch (e) { toast(e.message); save.disabled = false; }
  };
  save.onclick = doSave; cancel.onclick = close;
  ta.onkeydown = e => { if (e.key === 'Escape') { e.preventDefault(); close(); } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); doSave(); } };
  ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length);
}

function rigCardNode(m) {
  let card = m.card;
  const wrap = el('div', { class: 'rcard' });
  const head = el('div', { class: 'rcard-head' });
  const title = el('div', { class: 'rcard-title' });
  const pill = el('span', { class: 'rcard-pill' });
  head.append(title, pill);
  const meta = el('div', { class: 'rcard-meta' });
  const paths = el('div', { class: 'rcard-paths' });
  const linkRow = el('div', { class: 'rcard-link', hidden: '' });
  const acts = el('div', { class: 'rcard-actions' });
  const btnOpen = el('button', { class: 'btn primary', type: 'button' }, '打开 Spine 绑定校准');
  const btnReveal = el('button', { class: 'btn', type: 'button' }, '定位目录');
  const btnRefresh = el('button', { class: 'btn ghost', type: 'button', title: '检查是否已保存 rig-spec.confirmed.json' }, '刷新状态');
  acts.append(btnOpen, btnReveal, btnRefresh);
  wrap.append(head, meta, paths, linkRow, acts);

  const render = c => {
    card = c;
    title.innerHTML = `<span class="rcard-ico">🦴</span><span>Spine 绑定校准 · ${esc(c.role || '未命名角色')}</span>`;
    const missing = !c.draftExists || !c.psdExists;
    pill.className = 'rcard-pill ' + (missing ? 'bad' : c.confirmed ? 'ok' : 'warn');
    pill.textContent = missing ? '文件缺失' : c.confirmed ? '已保存确认版' : '待校准';
    pill.title = c.confirmed ? ('已检测到：' + c.confirmedPath) : missing ? '初稿或 PSD 已不在原路径' : '保存后会生成 rig-spec.confirmed.json';
    const parts = [`${c.bones || 0} 根骨`, `${c.layers || 0} 图层`];
    if (c.lowConfidence > 0) parts.push(`<span class="rcard-low">${c.lowConfidence} 处低把握度</span>`);
    if (c.groupPath) parts.push(`图层组 ${esc(c.groupPath)}`);
    meta.innerHTML = parts.join(' · ');
    const psdName = (c.psd || '').split(/[\\/]/).pop() || c.psd || '未指定';
    paths.innerHTML = `<div class="rcard-path${c.draftExists ? '' : ' bad'}" title="${esc(c.draft || '')}">初稿：${esc(c.draft || '')}${c.draftExists ? '' : '（缺失）'}</div>`
      + `<div class="rcard-path${c.psdExists ? '' : ' bad'}" title="${esc(c.psd || '')}">PSD：${esc(psdName)}${c.psdExists ? '' : '（缺失）'}</div>`;
    btnOpen.disabled = missing;
  };
  render(card);

  btnOpen.onclick = async () => {
    btnOpen.disabled = true;
    const orig = btnOpen.textContent;
    btnOpen.textContent = '正在启动校准器…';
    let win = null;
    try {
      win = window.open('about:blank', '_blank');
      if (win && win.document) {
        win.document.title = `正在打开 Spine 绑定校准 · ${card.role || ''}`;
        win.document.body.innerHTML = '<div style="font:15px/1.6 system-ui,sans-serif;padding:32px;color:#333">正在读取 PSD 与 rig-spec 初稿，请稍候（大 PSD 首次解包可能需要 1–2 分钟，之后再开会走缓存秒开）…</div>';
      }
    } catch { win = null; }
    try {
      const j = await post('/api/tools/spine-rig-align/launch', { msgId: m.id });
      if (win && !win.closed) {
        win.location.href = j.url;
        linkRow.hidden = true;
      } else {
        const w2 = window.open(j.url, '_blank');
        if (!w2) {
          linkRow.hidden = false;
          linkRow.innerHTML = `浏览器拦截了新标签，请点击：<a href="${esc(j.url)}" target="_blank" rel="noopener">${esc(j.url)}</a>`;
        }
      }
      toast(j.reused ? '已复用校准页面' : '校准页面已打开');
    } catch (e) {
      if (win && !win.closed) { try { win.close(); } catch { } }
      toast(e.message);
    } finally {
      btnOpen.textContent = orig;
      btnOpen.disabled = !card.draftExists || !card.psdExists;
    }
  };
  btnReveal.onclick = async () => {
    try { await post('/api/tools/spine-rig-align/reveal', { msgId: m.id }); }
    catch (e) { toast(e.message); }
  };
  btnRefresh.onclick = async () => {
    btnRefresh.disabled = true;
    try {
      const r = await api(`/api/messages/${m.id}`);
      if (r.message?.card) {
        m.card = r.message.card;
        render(m.card);
        toast(m.card.confirmed ? '已检测到确认版（rig-spec.confirmed.json）' : '尚未保存确认版');
      }
    } catch (e) { toast(e.message); }
    finally { btnRefresh.disabled = false; }
  };
  return wrap;
}

function taskChips(tasks) {
  const chip = x => `<span class="tchip ${x.status}">${x.chain ? `⛓ ${x.chain} ` : ''}${x.id} → ${esc(agentLabel(x.agent))}${TASK_KIND[x.kind] || ''}：${TASK_LABEL[x.status] || x.status}</span>`;
  const box = el('div', { class: 'mtasks' });
  if (tasks.length < 3) { box.innerHTML = tasks.map(chip).join(''); return box; }
  const n = st => tasks.filter(x => st.includes(x.status)).length;
  const bad = n(['failed']), parts = [`派给 ${tasks.length} 人`, n(['done']) && `${n(['done'])} 完成`, n(['working', 'delivered']) && `${n(['working', 'delivered'])} 在做`, n(['queued']) && `${n(['queued'])} 排队`, bad && `${bad} 失败`].filter(Boolean);
  const sum = el('button', { type: 'button', class: 'tchip tsum' + (bad ? ' failed' : ''), title: '点开看每张单' }, parts.join(' · ') + ' ▾');
  const more = el('div', { class: 'mtasks-more', hidden: '' }, tasks.map(chip).join(''));
  sum.onclick = () => { more.hidden = !more.hidden; sum.textContent = parts.join(' · ') + (more.hidden ? ' ▾' : ' ▴'); };
  box.append(sum, more);
  return box;
}

const CONT_MS = 3 * 60000;
function dayLabel(ts) {
  const d = new Date(ts), t = new Date(); const day = x => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((day(t) - day(d)) / 86400000);
  return diff === 0 ? '今天' : diff === 1 ? '昨天' : `${d.getFullYear() !== t.getFullYear() ? d.getFullYear() + '年' : ''}${d.getMonth() + 1}月${d.getDate()}日`;
}
function decorateMsgs() {
  const box = $('#msgs'); if (!box) return;
  box.querySelectorAll(':scope > .day-sep').forEach(x => x.remove());
  let prev = null, prevDay = '';
  const rows = [...box.querySelectorAll(':scope > .msg')].filter(n => !n.hidden);
  rows.forEach((n, i) => {
    const ts = Number(n.dataset.ts), day = new Date(ts).toDateString();
    if (day !== prevDay) { n.before(el('div', { class: 'day-sep' }, `<span>${esc(dayLabel(ts))}</span>`)); prevDay = day; prev = null; }
    const chatty = !n.classList.contains('system') && !n.classList.contains('hubnote');
    const cont = chatty && prev && prev.dataset.sender === n.dataset.sender && prev.dataset.audience === n.dataset.audience && prev.dataset.kind === n.dataset.kind
      && ts - Number(prev.dataset.ts) < CONT_MS;
    n.classList.toggle('cont', !!cont);
    const next = rows[i + 1];
    const nextCont = next && chatty && next.dataset.sender === n.dataset.sender && next.dataset.audience === n.dataset.audience && next.dataset.kind === n.dataset.kind
      && Number(next.dataset.ts) - ts < CONT_MS && new Date(Number(next.dataset.ts)).toDateString() === day && !next.classList.contains('system');
    n.classList.toggle('tail', !nextCont);
    prev = chatty ? n : null;
  });
}
function msgNode(m) {
  const audience = messageAudience(m);
  const attention = el('span', { class: 'msg-attention' }, '待你处理');

  const mine = m.sender === 'user';
  const d = el('div', { class: 'msg' + (m.kind === 'system' || m.recalled ? ' system' : '') + (m.kind === 'hub' ? ' hubnote' : '') + (mine && !m.recalled ? ' mine' : '') + (m.kind === 'brief' ? ' briefmsg' : ''),
    id: 'm' + m.n, 'data-audience': audience, 'data-sender': m.sender, 'data-ts': m.ts, 'data-kind': m.kind });
  if (m.kind === 'system' || m.recalled) {
    const line = el('div', { class: 'mtext' }, m.recalled ? `${esc(mine ? '你' : agentLabel(m.sender))}撤回了一条消息（${m.id}）· ${fmtTime(m.recalled)}` : `${esc(m.text)} · ${fmtTime(m.ts)}`);
    line.append(attention); d.append(line);
    markAttention(d, S.attention.has(m.id));
    return d;
  }
  const label = agentLabel(m.sender);
  d.append(el('div', { class: 'avatar', style: `background:${agentColor(m.sender)}` }, esc(label.slice(0, 1).toUpperCase())));
  const b = el('div', { class: 'mbody' });
  const orig = m.replyTo && S.msgs.find(x => x.id === m.replyTo);
  const head = el('div', { class: 'mhead' }, `<span class="avatar mini" style="background:${agentColor(m.sender)}">${esc(label.slice(0, 1).toUpperCase())}</span><span class="who">${esc(label)}</span><span>${m.id}</span><span>${fmtTime(m.ts)}</span>${m.replyTo && !orig ? `<span class="ref" data-m="${m.replyTo.slice(1)}">回复 ${m.replyTo}</span>` : ''}${m.task ? `<span>${m.task}</span>` : ''}`);
  if (audience === 'addressed' || audience === 'exchange') head.append(el('span', { class: 'msg-audience' }, audience === 'addressed' ? '给你' : '交接'));
  if (m.clientTag) head.append(el('span', { class: 'client-chip' + (m.clientCard ? ' done' : ''), title: m.clientCard ? '这条甲方原话已记进台账' : '还没记进台账：群里说的事没记进台账就不算数，agent 记完会回填卡号' }, m.clientCard ? `甲方 · ${esc(m.clientCard)}` : '甲方 · 待记入'));
  if (m.edited && !m.recalled) head.append(el('span', { class: 'msg-edited', title: '改过原文：' + fmtTime(m.edited) }, '已编辑'));
  head.append(attention);
  b.append(head);
  const bub = el('div', { class: 'bubble' + (m.kind === 'brief' ? ' handoff' : '') });
  if (m.kind === 'brief') bub.append(el('div', { class: 'handoff-tag' }, '→ 交接（给 agent 的）'));

  if (orig) {
    const rp = el('div', { class: 'rprev', title: '跳到 ' + orig.id }, `<b>${esc(orig.sender === 'user' ? '你' : agentLabel(orig.sender))}</b>：${esc((orig.recalled ? '（已撤回）' : orig.text).replace(/\s+/g, ' ').slice(0, 40))}`);
    rp.onclick = e => { e.stopPropagation(); jumpTo(orig.id); };
    bub.append(rp);
  }
  b.append(bub);
  const t = el('div', { class: 'mtext' }, m.kind === 'hub' ? esc(m.text) : md(m.text)); bub.append(t);
  if (!String(m.text || '').trim() && m.files.length && !orig && !m.card) { t.hidden = true; bub.classList.add('media'); }

  if (m.kind !== 'hub') clampLong(bub, t, { brief: m.kind === 'brief', keepOpen: m.sender === 'user' || S.attention.has(m.id), title: m.id + ' · ' + label });
  const boundCard = m.kind === 'hub' && /^[A-Z]\d+$/.test(m.hubCard || '') && m.hubProject === curGroup()?.project && m.gid === S.cur;
  if (boundCard) {
    const g = curGroup();
    if (m.hubPreview) bub.append(hubPhotoButton(hubUrl(g, m.hubCard + '/preview') + '&v=' + m.hubRevision, m.hubCard + ' 小样', 'thumb hub-thumb', 'lazy'));
    bub.append(el('button', { class: 'btn', onclick: () => openHubCard(g, m.hubCard) }, '查看台账卡片'));
    if (/^V\d+$/.test(m.hubCard || '')) bub.append(el('button', { class: 'btn', title: '逐帧看小样、画框写批注', onclick: () => reviewVersion(g, m.hubCard) }, '审阅 / 批注'));
  }
  if (m.card?.type === 'spine-rig-align') bub.append(rigCardNode(m));

  const fbox = el('div', { class: 'mfiles' });
  for (const n of m.files) {
    const ph = el('div'); fbox.append(ph);
    fileInfo(n).then(f => {
      if (!f) return;

      if (f.mime.startsWith('image/')) { const img = el('img', { class: 'thumb', src: `/f/${n}`, alt: f.name, loading: 'lazy', title: `${f.id} ${f.name}\n点开审阅：放大、逐帧、画框写批注` }); img.onclick = () => reviewChatFile(m, n, f); ph.replaceWith(img); }
      else { const isVid = f.mime.startsWith('video/'); const c = el('div', { class: 'fcard' + (isVid ? ' fvideo' : ''), title: isVid ? `${f.path}\n点开审阅：逐帧、画框写批注` : f.path }, `<span class="fi">${fileIcon(f.mime)}</span><div style="min-width:0"><div class="fn">${esc(f.name)}</div><div class="fs">${f.id} · ${fmtSize(f.size)}${isVid ? ' · 点开审阅' : ''}</div></div>`); c.onclick = () => isVid ? reviewChatFile(m, n, f) : preview(f); ph.replaceWith(c); }
    });
  }
  if (m.files.length) bub.append(fbox);
  if (m.tasks?.length) b.append(taskChips(m.tasks));
  const act = el('div', { class: 'mactions' });
  act.append(el('button', { title: '引用这条；发消息的是本群成员时自动 @ 它', onclick: () => {

    const who = curGroup()?.members.some(x => x.agent === m.sender) ? m.sender : null;
    const has = who && new RegExp('(^|\\s)@' + who + '(?![\\w-])').test(input.value);
    insertRef('>' + m.id + (who && !has ? ' @' + who : ''));
  } }, '引用'));
  act.append(el('button', { onclick: () => copy(m.text, '已复制原文') }, '复制'));

  if (m.sender === 'user' && m.kind === 'chat' && !m.recalled) {
    act.append(el('button', { title: '改这条的原文（派活单读的就是这条原文；改 @ 不会重新派活）', onclick: () => editInline(m, b, t) }, '编辑'));
    act.append(el('button', { title: '撤回这条；它派出去、还没做完的单会一起取消', onclick: async () => {
      const open = (m.tasks || []).filter(x => ['queued', 'delivered', 'working'].includes(x.status));
      if (!confirm(`撤回 ${m.id}？${open.length ? `\n它派出的 ${open.map(x => x.id).join('、')} 会一起取消。` : ''}`)) return;
      try { await post(`/api/messages/${m.id}/recall`); toast('已撤回'); } catch (e) { toast(e.message); }
    } }, '撤回'));
  }
  if (m.sender === 'user' && m.kind === 'chat' && !m.recalled) act.append(el('button', { title: '把这条标成甲方反馈（只挂标签，agent 负责记进台账）', onclick: async () => {
    try { await post(`/api/messages/${m.id}/client`, { on: !m.clientTag }); toast(m.clientTag ? '已取消甲方标记' : '已标成甲方反馈，等 agent 记进台账'); }
    catch (e) { toast(e.message); }
  } }, m.clientTag ? '取消甲方' : '记为甲方'));
  b.append(act);
  d.append(b);
  markAttention(d, S.attention.has(m.id));
  if (m.kind !== 'hub' || boundCard) ctxLinks(t);
  return d;
}

const MSG_FILTERS = { foryou: '只看给我的', mine: '我说的和回我的', hub: '只看台账', system: '只看系统' };
const msgFilter = () => ls.get('msgFilter', {})[S.cur] || 'chat';
const wantsQuiet = () => ['all', 'hub'].includes(msgFilter());
function setMsgFilter(value, scrollBottom = true) {
  const saved = ls.get('msgFilter', {});
  saved[S.cur] = value;
  ls.set('msgFilter', saved);
  if (S.msgsQuiet !== wantsQuiet()) return loadMessages();
  renderMessages(scrollBottom);
}
function passFilter(m, f = msgFilter()) {
  if (f === 'all') return true;

  if (f === 'chat') return m.kind === 'hub' ? curGroup()?.hubFeed === 2 && !m.hubQuiet : m.kind !== 'system';
  if (f === 'foryou') return m.kind !== 'hub' && m.kind !== 'system' && !isAgentExchange(m);
  if (f === 'hub') return m.kind === 'hub';
  if (f === 'system') return m.kind === 'system';
  if (f === 'mine') return m.sender === 'user' || !!m.replyTo && S.msgs.some(x => x.id === m.replyTo && x.sender === 'user');
  if (f.startsWith('@')) return m.sender === f.slice(1);
  return true;
}
const filterSelect = el('select', { 'aria-label': '消息筛选', onchange: () => setMsgFilter(filterSelect.value) });
const filterCount = el('span', { class: 'muted small' });
const filterModes = el('div', { class: 'msgfilter-modes', role: 'group', 'aria-label': '消息范围' });
for (const [value, label] of [['chat', '聊天'], ['all', '全部']]) {
  filterModes.append(el('button', { type: 'button', 'data-filter': value, onclick: () => setMsgFilter(value) }, label));
}
function updateFilterCount(f) {
  const hidden = S.msgs.filter(m => !passFilter(m, f)).length;
  filterCount.textContent = hidden ? `已隐藏 ${hidden} 条` : '';
  filterCount.hidden = !hidden;
}
function renderFilterBar() {
  const bar = $('#msgFilter'); if (!bar) return; const g = curGroup(); if (!g) return;
  if (!bar.firstChild) bar.append(filterModes, filterSelect, filterCount);
  filterSelect.replaceChildren(el('option', { value: '', disabled: '' }, '更多筛选'));
  for (const [k, v] of Object.entries(MSG_FILTERS)) filterSelect.append(el('option', { value: k }, v));
  for (const mb of g.members) filterSelect.append(el('option', { value: '@' + mb.agent }, '只看 ' + esc((mb.role ? mb.role + '·' : '') + mb.label)));
  const f = msgFilter();
  filterSelect.value = f;
  if (!filterSelect.value) filterSelect.value = '';
  for (const button of filterModes.children) button.setAttribute('aria-pressed', String(button.dataset.filter === f));
  updateFilterCount(f);
}
function renderMessages(scrollBottom = true) {
  const box = $('#msgs'); const prevH = box.scrollHeight, prevTop = box.scrollTop;
  box.innerHTML = '';
  renderFilterBar();
  if (S.hasMore) box.append(el('button', { class: 'btn ghost more-btn', onclick: () => loadMessages(S.msgs[0].n) }, '加载更早的消息'));
  const f = msgFilter();
  for (const m of S.msgs) { const n = msgNode(m); n.hidden = !passFilter(m, f); box.append(n); }
  if (!S.msgs.length) box.append(el('div', { class: 'empty' }, '还没有消息。'));
  decorateMsgs();
  if (scrollBottom) box.scrollTop = box.scrollHeight; else box.scrollTop = box.scrollHeight - prevH + prevTop;
  if (scrollBottom) unseenNew = 0;
  syncToLatest();
}

let unseenNew = 0;
function syncToLatest() {
  const box = $('#msgs'), btn = $('#toLatest'); if (!box || !btn) return;
  const far = box.scrollHeight - box.scrollTop - box.clientHeight > 200;
  if (!far) unseenNew = 0;
  btn.hidden = !far;
  btn.style.bottom = (($('#composer')?.offsetHeight || 0) + 14) + 'px';
  const n = $('#toLatestN'); n.hidden = !unseenNew; n.textContent = unseenNew > 99 ? '99+' : unseenNew;
}
function goLatest() { const box = $('#msgs'); unseenNew = 0; box.scrollTop = box.scrollHeight; syncToLatest(); }
$('#msgs').addEventListener('scroll', syncToLatest, { passive: true });
$('#toLatest').addEventListener('click', goLatest);
document.addEventListener('keydown', e => { if (e.key === 'End' && !e.target.closest('input, textarea, select, [contenteditable]') && !$('#chat').hidden && !$('#msgs').closest('[hidden]')) { e.preventDefault(); goLatest(); } });
function appendMessage(m) {
  if (S.msgs.some(x => x.n === m.n)) { S.msgs = S.msgs.map(x => x.n === m.n ? m : x); const o = document.getElementById('m' + m.n); if (o) { const n = msgNode(m); n.hidden = !passFilter(m); o.replaceWith(n); decorateMsgs(); } return; }
  const box = $('#msgs'); const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  S.msgs.push(m); box.querySelector(':scope > .empty')?.remove(); const node = msgNode(m); node.hidden = !passFilter(m); box.append(node);
  if (node.hidden) updateFilterCount(msgFilter());
  decorateMsgs();
  if (atBottom || m.sender === 'user') box.scrollTop = box.scrollHeight; else if (!node.hidden) unseenNew++;
  syncToLatest();
  if (!document.hidden) markRead();
}
async function refreshTaskChips() {

  if (!S.cur) return;
  const j = await api(`/api/groups/S${S.cur}/messages?limit=80`);
  const map = new Map(j.messages.map(m => [m.n, m]));
  S.msgs = S.msgs.map(m => map.get(m.n) || m);
  for (const m of j.messages) { const o = document.getElementById('m' + m.n); if (o && m.tasks?.length) { const n = msgNode(m); n.hidden = !passFilter(m); o.replaceWith(n); } }
  decorateMsgs();
}
$('#msgs').addEventListener('click', async e => {
  const r = e.target.closest('.ref'); const f = e.target.closest('.fref');
  if (r) {
    const a = +r.dataset.m, b = +(r.dataset.m2 || a);
    const here = document.getElementById('m' + a);
    if (here && a === b) { here.scrollIntoView({ block: 'center', behavior: 'smooth' }); here.classList.remove('flash'); void here.offsetWidth; here.classList.add('flash'); return; }
    const box = el('div');
    for (let i = Math.min(a, b); i <= Math.max(a, b) && i - Math.min(a, b) < 30; i++) {
      try { const j = await api('/api/messages/' + i); box.append(el('div', { style: 'margin-bottom:8px' }, `<div class="muted small">${j.message.id} · ${esc(agentLabel(j.message.sender))} · ${j.message.group}</div><div class="mtext">${md(j.message.text)}</div>`)); } catch {  }
    }
    popover(r, box.childElementCount ? box : '找不到这条消息');
  } else if (f) { const info = await fileInfo(+f.dataset.f); if (info) preview(info); }
});

const input = $('#input');
const screenshotDrafts = new Map();

function removeScreenshotDraft(gid, ids) {
  const files = screenshotDrafts.get(gid);
  if (!files) return;
  for (const id of ids) files.delete(id);
  if (!files.size) screenshotDrafts.delete(gid);
  if (S.cur === gid) renderScreenshotDrafts();
}

function renderScreenshotDrafts() {
  const box = $('#screenshotDrafts');
  const gid = S.cur;
  const files = screenshotDrafts.get(gid);
  box.replaceChildren();
  box.hidden = !files?.size;
  if (!files) return;
  for (const file of files.values()) {
    const card = el('div', { class: 'screenshot-draft' });
    const zoom = el('button', { class: 'screenshot-draft-preview', type: 'button', title: `放大查看 ${file.name}`, onclick: () => preview(file) });
    zoom.append(el('img', { src: `/f/${file.n}`, alt: '待发送截图' }));
    const remove = el('button', { class: 'screenshot-draft-remove', type: 'button', 'aria-label': `移除待发送截图 ${file.name}`, title: '移除待发送截图', onclick: () => removeScreenshotDraft(gid, [file.id]) }, '×');
    card.append(zoom, remove);
    box.append(card);
  }
}

function insertRef(tok) { const v = input.value; const pre = v && !/\s$/.test(v) ? ' ' : ''; input.value = v + pre + tok + ' '; input.focus(); input.setSelectionRange(input.value.length, input.value.length); }
async function send() {
  const g = curGroup();
  const sendButton = $('#btnSend');
  if (!g || sendButton.disabled) return;
  const original = input.value;
  const includeAll = $('#readAll').checked;
  const discuss = $('#discuss').checked ? { closer: $('#discussCloser').value } : null;
  const snapshots = [...(screenshotDrafts.get(g.gid)?.keys() ?? [])];
  let text = original.trim();
  const refs = snapshots.map(id => `[${id}]`).filter(ref => !text.includes(ref));
  text = [text, refs.join(' ')].filter(Boolean).join('\n');
  if (!text) return;
  if (includeAll && !text.includes('读全部')) text += '\n（读全部）';
  sendButton.disabled = true;
  try {
    const j = await post(`/api/groups/${g.id}/messages`, { text, discuss });
    removeScreenshotDraft(g.gid, snapshots);
    if (S.cur !== g.gid) return;
    if (input.value === original) input.value = '';
    if ($('#readAll').checked === includeAll) $('#readAll').checked = false;
    if (discuss) { $('#discuss').checked = false; $('#discussCloser').hidden = true; }
    if (discuss && j.tasks.length < 2) toast('集体讨论要派给两人以上，这条按普通派活发出');
    appendMessage(j.msg);
    $('#sendHint').textContent = j.tasks.length ? `已派活：${j.tasks.join('、')}` : (/@\w/.test(text) ? '' : '没有 @ 任何成员，只是留言');
    setTimeout(() => $('#sendHint').textContent = '', 5000);
  } catch (err) { toast(err.message); }
  finally { sendButton.disabled = false; }
}
$('#btnSend').onclick = send;

$('#discuss').onchange = () => {
  const sel = $('#discussCloser'), g = curGroup();
  sel.hidden = !$('#discuss').checked; if (sel.hidden || !g) return;
  const roles = [...new Set(g.members.map(m => m.role).filter(Boolean))];
  sel.innerHTML = `<option value="">收口：自动</option>${g.members.map(m => `<option value="${esc(m.agent)}">收口：${esc((m.role ? m.role + '·' : '') + m.label)}</option>`).join('')}${roles.map(r => `<option value="${esc(r)}">收口：职位 ${esc(r)}</option>`).join('')}`;
};
let mention = { open: false, items: [], sel: 0, start: 0 };

const QUICK = [
  { k: '到货整理', t: '@▯ 新素材到货了，整理一下', hub: 1, d: '不分来源、不用看板点：hub intake sort 一条做完' },
  { k: '整理为素材', t: '@▯ 这批整理为素材，进通用素材库', hub: 1, d: 'hub intake sort --素材库，整包进库再做说明和拼图' },
  { k: '甲方反馈', t: '甲方：…', hub: 1, d: '「甲方：」开头的消息会挂上「甲方 · 待记入」，等台账 agent 记进 F 卡' },
  { k: '回滚版本', t: '@▯ 把 … 回滚到 V…', hub: 1, d: '旧版都留着备份：hub restore' },
  { k: '回看改到位', t: '@▯ 回看是否改到位：…', d: '引用它上次交的消息再点这条更准' },
  { k: '检查补录台账', t: '@中台 检查补录台账', hub: 1, role: '中台', d: '中台对一遍群里说过的事有没有进台账' },
  { k: '迁入工程', t: '@▯ 把正在做的工程迁入项目：…（旧文件夹路径）', hub: 1, d: 'hub migrate new 盘点出方案，check 通过就入库；有冲突会停下来问你' },
  { k: '打包终版', t: '@▯ 打包终版', hub: 1, d: '先整理工程、出方案给你看，你确认了再打包' },
  { k: '复盘', t: '@▯ 复盘这个项目', hub: 1, d: '按项目复盘；候选在「台账 → 复盘候选」里选去向' },
  { k: '跨项目总结', t: '@▯ 跨项目总结「…」', d: '主题在工具页签「跨项目总结…」里建' },
  { k: '找层', t: '@▯ 在工程里找层「…」', d: '描述图层名和文件位置' },
  { k: '审核评判', t: '@▯ 你审核评判下', d: '先引用要评的那条消息' },
  { k: '列建议', t: '@▯ 做完后罗列下还有什么建议', d: '' },
  { k: '写接班留言', t: '@▯ 上下文快满了，写接班留言再换会话', d: 'desk handoff：做到哪、文件在哪、下一步' },
];
const QUICK_KEY = 'desk.quick.custom';
const quickCustom = () => { try { return JSON.parse(localStorage.getItem(QUICK_KEY) || '[]'); } catch { return []; } };
let quick = { open: false, items: [], sel: 0, slash: false, keep: false };
function openQuick(q = '', slash = false) {
  const g = curGroup(); if (!g) return;
  const roles = new Set(g.members.map(m => m.role).filter(Boolean));
  const built = QUICK.filter(x => (!x.hub || g.hubBound) && (!x.role || roles.has(x.role)));
  const mine = quickCustom().map((t, i) => ({ k: t.length > 14 ? t.slice(0, 14) + '…' : t, t, d: '我的常用', mine: i }));
  const s = q.toLowerCase();
  const items = [...mine, ...built].filter(x => !s || x.k.toLowerCase().includes(s) || x.t.toLowerCase().includes(s));
  if (input.value.trim() && !slash) items.push({ k: '＋ 把输入框里的话存为常用', save: true, d: '存在这台电脑的浏览器里' });
  if (!items.length) return closeQuick();
  quick = { open: true, items, sel: 0, slash, keep: false }; drawQuick();
}
function drawQuick() {
  const p = $('#mentionPop'); p.innerHTML = ''; p.classList.add('quick-pop');
  p.append(el('div', { class: 'quick-tip muted small' }, '快捷指令：点一下填进输入框（也可以开头打 / 筛选）'));
  quick.items.forEach((x, i) => {
    const d = el('div', { class: (i === quick.sel ? 'sel ' : '') + 'quick-item', title: x.t || '' }, `<strong>${esc(x.k)}</strong><span class="muted small">${esc(x.d || '')}</span>`);
    if (x.mine != null) d.append(el('button', { class: 'quick-del', title: '删掉这条常用', onmousedown: e => { e.preventDefault(); e.stopPropagation(); const a = quickCustom(); a.splice(x.mine, 1); localStorage.setItem(QUICK_KEY, JSON.stringify(a)); openQuick(); quick.keep = true; } }, '×'));
    d.onmousedown = e => { e.preventDefault(); pickQuick(x); };
    p.append(d);
  });
  p.hidden = false;
}
$('#btnQuick').onclick = () => { if (quick.open) return closeQuick(); openQuick(); quick.keep = true; };
document.addEventListener('mousedown', e => { if (quick.open && !e.target.closest('#mentionPop, #btnQuick, #input')) closeQuick(); });
function closeQuick() { if (!quick.open) return; quick.open = false; const p = $('#mentionPop'); p.hidden = true; p.classList.remove('quick-pop'); }
function pickQuick(x) {
  if (!x) return;
  if (x.save) { const t = input.value.trim(); const a = quickCustom().filter(y => y !== t); a.unshift(t); localStorage.setItem(QUICK_KEY, JSON.stringify(a.slice(0, 30))); closeQuick(); toast('已存为常用'); return; }
  let v = input.value;
  if (quick.slash) v = v.replace(/^\/[^\s/]*/, '');
  const tpl = x.t; const at = tpl.indexOf('@▯');
  const text = tpl.replace('@▯', '@');
  const pre = v.trim() ? v.replace(/\s*$/, '') + (quick.slash ? ' ' : '\n') : '';
  input.value = pre + text; closeQuick(); input.focus();
  if (at >= 0) { const pos = pre.length + at + 1; input.setSelectionRange(pos, pos); input.dispatchEvent(new Event('input')); return; }
  const dot = text.indexOf('…');
  if (dot >= 0) input.setSelectionRange(pre.length + dot, pre.length + dot + 1); else input.setSelectionRange(input.value.length, input.value.length);
}
input.addEventListener('keydown', e => {
  if (quick.open) {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); quick.sel = (quick.sel + (e.key === 'ArrowDown' ? 1 : -1) + quick.items.length) % quick.items.length; drawQuick(); return; }
    if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); pickQuick(quick.items[quick.sel]); return; }
    if (e.key === 'Escape') { e.preventDefault(); closeQuick(); return; }
  }
  if (mention.open) {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); mention.sel = (mention.sel + (e.key === 'ArrowDown' ? 1 : -1) + mention.items.length) % mention.items.length; drawMention(); return; }
    if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); pickMention(mention.items[mention.sel]); return; }
    if (e.key === 'Escape') { closeMention(); return; }
  }
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); }
});
function stripQuotedMentions(s) {
  return String(s || '').replace(/```[\s\S]*?```/g, ' ').replace(/`[^`\n]*`/g, ' ').replace(/「[^」\n]*」|“[^”\n]*”|"[^"\n]*"|『[^』\n]*』/g, ' ');
}
function findUnjoinedMentions(text, members) {
  const plain = stripQuotedMentions(text);
  const hit = new Set();
  for (const m of members || []) {
    if (m.role && new RegExp('@' + m.role.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![\\w\\u4e00-\\u9fa5])').test(plain)) hit.add(m.agent.toLowerCase());
  }
  for (const x of plain.matchAll(/@([a-zA-Z][a-zA-Z0-9_-]*)/g)) {
    const n = x[1].toLowerCase();
    if (n === 'all') {
      for (const m of members || []) if (m.perms?.all !== false) hit.add(m.agent.toLowerCase());
    } else hit.add(n);
  }
  return (members || []).filter(m => m.state === 'unjoined' && hit.has(m.agent.toLowerCase()));
}
function updateUnjoinedHint() {
  const hint = $('#sendHint'), g = curGroup();
  if (!hint || !g) return;
  const unjoined = findUnjoinedMentions(input.value, g.members);
  if (unjoined.length) {
    hint.textContent = `提示：${unjoined.map(m => '@' + m.agent).join('、')} 尚未入群，发送后派活将排队`;
    hint.dataset.unjoined = '1';
  } else if (hint.dataset.unjoined === '1') {
    hint.textContent = '';
    delete hint.dataset.unjoined;
  }
}
input.addEventListener('input', () => {
  updateUnjoinedHint();
  const g = curGroup(); if (!g) return;
  const sl = /^\/([^\s/]*)$/.exec(input.value.slice(0, input.selectionStart));
  if (sl && !input.value.includes('\n')) { closeMention(); return openQuick(sl[1], true); }
  if (quick.open && quick.slash) closeQuick();
  const before = input.value.slice(0, input.selectionStart); const m = /(^|\s)@([\w一-龥-]*)$/.exec(before);
  if (!m) return closeMention();
  const q = m[2].toLowerCase();

  const roles = [...new Set(g.members.map(x => x.role).filter(Boolean))].map(r => {
    const who = g.members.filter(x => x.role === r).map(x => x.label);
    return { name: r, role: r, label: `按职位点名 → ${who.join('、')}`, state: '', isRole: true };
  });
  const items = [...g.members.map(x => ({ name: x.agent, label: x.label, role: x.role, duty: x.duty, state: x.state })), ...roles, { name: 'all', label: '本群所有成员', state: '' }]
    .filter(x => x.name.toLowerCase().startsWith(q) || x.label.toLowerCase().includes(q) || (x.role || '').toLowerCase().includes(q));
  if (!items.length) return closeMention();
  mention = { open: true, items, sel: 0, start: before.length - m[2].length - 1 }; drawMention();
});
input.addEventListener('blur', () => setTimeout(() => { closeMention(); if (!quick.keep) closeQuick(); }, 150));
function drawMention() { const p = $('#mentionPop'); p.innerHTML = ''; mention.items.forEach((x, i) => { const d = el('div', { class: i === mention.sel ? 'sel' : '', title: x.state === 'unjoined' ? '尚未入群，派活将排队等待入群' : (x.duty ? '职责：' + x.duty : '') }, `${x.state ? `<span class="sdot s-${x.state}"></span>` : ''}${x.role && !x.isRole ? `<span class="role">${esc(x.role)}</span>` : ''}<strong>@${esc(x.name)}</strong>${x.state === 'unjoined' ? '<span class="mention-unjoined">未入群·派活将排队</span>' : ''}<span class="muted small">${esc(x.label)}${x.duty ? ' · ' + esc(x.duty.slice(0, 24)) + (x.duty.length > 24 ? '…' : '') : (!x.role && !x.isRole && x.name !== 'all' ? ' · 未设职位' : '')}</span>`); d.onmousedown = e => { e.preventDefault(); pickMention(x); }; p.append(d); }); p.hidden = false; }
function closeMention() { const was = mention.open; mention.open = false; if (was || !quick.open) $('#mentionPop').hidden = true; }
function pickMention(x) { const v = input.value, pos = input.selectionStart; const sp = /^\s/.test(v.slice(pos)) ? '' : ' '; input.value = v.slice(0, mention.start) + '@' + x.name + sp + v.slice(pos); const np = mention.start + x.name.length + 1 + (sp ? 1 : 1); input.setSelectionRange(np, np); closeMention(); updateUnjoinedHint(); input.focus(); }

async function uploadFile(file, group) {
  if (file.size > S.config.bigFileMB * 1024 * 1024) throw new Error(`${file.name} 超过 ${S.config.bigFileMB} MB：请用「登记路径」，只登记不复制`);
  const query = new URLSearchParams({ name: file.name });
  if (group) query.set('group', group.id);
  const j = await api(`/api/files?${query}`, { method: 'POST', body: file, headers: { 'Content-Type': 'application/octet-stream' } });
  filesCache.set(j.file.n, j.file);
  return j.file;
}
async function upload(files) {
  const g = curGroup();
  for (const file of files) {
    toast(`上传中：${file.name}`);
    try {
      const saved = await uploadFile(file, g);
      insertRef(`[${saved.id}]`); toast(`${saved.duplicate ? '文件库里已有，复用' : '已上传'} ${saved.id}`);
    } catch (err) { toast(err.message); }
  }
  loadFiles();
}
const shotSaver = group => async file => {
  const saved = await uploadFile(file, group);
  return () => {
    if (!screenshotDrafts.has(group.gid)) screenshotDrafts.set(group.gid, new Map());
    screenshotDrafts.get(group.gid).set(saved.id, saved);
    if (S.cur === group.gid) {
      renderScreenshotDrafts();
      input.focus();
    }
    loadFiles().catch(() => {});
  };
};

let clipping = false;
async function quickShot(classic = false) {
  const group = curGroup();
  if (!group || clipping) return;
  if (classic) return openScreenshot(shotSaver(group));
  clipping = true;
  const btn = $('#btnScreenshot');
  btn.classList.add('busy');
  toast('拖动框选截图区域，Esc 取消');
  try {
    const r = await fetch('/api/screen/clip', { method: 'POST', credentials: 'same-origin' });
    if (r.status === 204) return;
    if (r.ok && (r.headers.get('content-type') || '').startsWith('image/')) return openClippedShot(shotSaver(group), await r.blob());
    openScreenshot(shotSaver(group));
    if (r.status !== 404) toast('系统截图没成功，改用浏览器截图');
  } catch { openScreenshot(shotSaver(group)); }
  finally { clipping = false; btn.classList.remove('busy'); }
}
$('#btnScreenshot').onclick = e => quickShot(e.shiftKey);
document.addEventListener('keydown', e => {
  if (e.ctrlKey && e.altKey && !e.shiftKey && (e.key === 'a' || e.key === 'A')) { e.preventDefault(); quickShot(); }
});
$('#btnAttach').onclick = () => $('#fileInput').click();
$('#fileInput').onchange = e => { upload([...e.target.files]); e.target.value = ''; };
input.addEventListener('paste', e => { const fs = [...(e.clipboardData?.files || [])]; if (fs.length) { e.preventDefault(); upload(fs); } });
let dragN = 0;
$('#chat').addEventListener('dragenter', e => { if ([...e.dataTransfer.types].includes('Files')) { dragN++; $('#dropzone').hidden = false; } });
$('#chat').addEventListener('dragleave', () => { if (--dragN <= 0) { dragN = 0; $('#dropzone').hidden = true; } });
$('#chat').addEventListener('dragover', e => e.preventDefault());
$('#chat').addEventListener('drop', e => { e.preventDefault(); dragN = 0; $('#dropzone').hidden = true; const fs = [...e.dataTransfer.files]; if (fs.length) upload(fs); });
$('#btnRegister').onclick = () => {
  const f = el('form', { class: 'form' });
  f.innerHTML = `<p class="muted small" style="margin:0">适合很大的文件（渲染视频等）。超过 ${S.config.bigFileMB} MB 的只记下本机路径、不复制；小的会复制进文件库。</p>
  <label><span>本机文件的完整路径（资源管理器里按住 Shift 右键 →「复制文件地址」）</span><input type="text" name="path" required placeholder="在这里粘贴绝对路径"></label>
  <div class="row"><button type="button" class="btn" data-x>取消</button><button class="btn primary">登记</button></div>`;
  f.querySelector('[data-x]').onclick = closeModal;
  f.onsubmit = async e => { e.preventDefault(); try { const j = await post('/api/files/register', { path: f.path.value.trim(), group: curGroup()?.id }); filesCache.set(j.file.n, j.file); insertRef(`[${j.file.id}]`); closeModal(); toast(`已登记 ${j.file.id}${j.file.copied ? '（已复制）' : '（原位，未复制）'}`); loadFiles(); } catch (err) { toast(err.message); } };
  openModal('登记本机文件', f); f.path.focus();
};

const placeNote = f => f.gone ? ' · <b class="warn-text">原文件已不在</b>' : f.changed ? ' · <b class="warn-text">原文件登记后改过</b>' : '';

async function preview(f) {
  const w = el('div', { class: 'preview' });
  const bar = el('div', { class: 'pbar' }, `<span>${f.id} · ${fmtSize(f.size)} · ${esc(f.mime)}${f.copied ? '' : ' · 原位登记'}${placeNote(f)}</span><span class="spacer"></span>`);
  const pv = el('div', { class: 'pv' });
  const src = `/f/${f.n}`;
  const m = f.mime;
  bar.append(el('button', { class: 'btn', onclick: () => insertRef(`[${f.id}]`) }, '引用'));
  bar.append(el('button', { class: 'btn', onclick: () => post(`/api/files/${f.n}/open`).catch(e => toast(e.message)) }, '用本机程序打开'));
  bar.append(el('button', { class: 'btn', onclick: () => post(`/api/files/${f.n}/reveal`).catch(e => toast(e.message)) }, '在资源管理器中定位'));
  bar.append(el('button', { class: 'btn', onclick: () => copy(f.path, '已复制路径') }, '复制路径'));
  w.append(bar, pv);
  openModal(f.name, w, { wide: true });
  if (m.startsWith('image/')) pv.append(el('img', { src, alt: f.name }));
  else if (m.startsWith('video/')) { const v = el('video', { src, controls: '', preload: 'metadata' }); v.onerror = () => { pv.innerHTML = '<p class="muted">浏览器播放不了这种编码。点上面「用本机程序打开」。</p>'; }; pv.append(v); }
  else if (m.startsWith('audio/')) pv.append(el('audio', { src, controls: '' }));
  else if (m === 'application/pdf') pv.append(el('iframe', { src, title: f.name }));
  else if (m.startsWith('text/') || m === 'application/json') {
    pv.classList.add('doc');
    if (f.size > 3 * 1024 * 1024) { pv.innerHTML = '<p class="muted">文件超过 3 MB，不在这里显示。用本机程序打开。</p>'; return; }
    const t = await (await fetch(src)).text();
    if (m === 'text/markdown') pv.innerHTML = `<div class="mtext">${md(t)}</div>`;
    else if (m === 'text/csv') pv.innerHTML = csvTable(t);
    else if (m === 'application/json') { let s = t; try { s = JSON.stringify(JSON.parse(t), null, 2); } catch {  } pv.append(Object.assign(el('pre', { class: 'textv' }), { textContent: s })); }
    else pv.append(Object.assign(el('pre', { class: 'textv' }), { textContent: t }));
  } else if (/word|excel|sheet|presentation|powerpoint|msword/.test(m)) pv.innerHTML = '<p class="muted">Office 文件暂时不能在这里预览（P2 会接 LibreOffice 转 PDF）。点上面「用本机程序打开」。</p>';
  else pv.innerHTML = '<p class="muted">这种类型不能预览。可以「在资源管理器中定位」。</p>';
}

for (const tab of document.querySelectorAll('.tab')) tab.onclick = () => {
  for (const other of document.querySelectorAll('.tab')) {
    const active = tab === other;
    other.classList.toggle('active', active);
    other.setAttribute('aria-selected', String(active));
    $('#pane-' + other.dataset.tab).hidden = !active;
  }
  if (tab.dataset.tab === 'tools') loadTools();
  if (tab.dataset.tab === 'hub') loadHubPanel();
  if (tab.dataset.tab === 'overview') loadOverview();
};

const OV_KIND = { recurring: '定期派活到期', proposal: '提议', ask: '问你', error: '失败', undelivered: '没送达', stuck: '可能卡住', chain_cap: '链到上限', wake_fail: '唤起失败', wake_unclaimed: '唤起了没领单', watch_lost: '守候断了' };
const ago = ts => { const m = Math.round((Date.now() - ts) / 60000); return m < 1 ? '刚刚' : m < 60 ? m + ' 分钟' : m < 1440 ? Math.round(m / 60) + ' 小时' : Math.round(m / 1440) + ' 天'; };
let ovReq = 0, ovTimer;
const softOverview = () => { clearTimeout(ovTimer); ovTimer = setTimeout(() => loadOverview().catch(() => {}), 400); };
function jumpTo(mid) {
  if (!mid) return; let n = document.getElementById('m' + String(mid).replace(/^M/, ''));
  if (n?.hidden) { setMsgFilter('all', false); n = document.getElementById('m' + String(mid).replace(/^M/, '')); toast('已切到「全部」以显示这条'); }
  if (n) { n.scrollIntoView({ block: 'center' }); n.classList.add('flash'); } else toast(mid + ' 不在已加载的消息里，往上翻一下'); }
async function loadOverview() {
  const g = curGroup(); if (!g) return;
  const req = ++ovReq;
  const { overview: o } = await api(`/api/groups/${g.id}/overview`);
  if (req !== ovReq || S.cur !== g.gid) return;
  const line = $('#ovLine'); line.hidden = false; line.textContent = '概况：' + o.line;
  const pane = $('#pane-overview'); pane.innerHTML = '';
  const sec = (title, items, render, empty) => {
    const box = el('div', { class: 'ov-sec' }, `<div class="ov-h">${title}<span class="muted"> ${items.length || ''}</span></div>`);
    if (!items.length) box.append(el('div', { class: 'muted small' }, empty));
    for (const it of items) { const row = render(it); if (it.msg || it.reply) { row.classList.add('ov-link'); row.onclick = () => jumpTo(it.reply || it.msg); } box.append(row); }
    pane.append(box);
  };
  sec('等你定', o.needYou, i => {
    const row = el('div', { class: 'ov-row warn' }, `<b>${OV_KIND[i.kind] || i.kind}</b> · ${esc(agentLabel(i.agent))}：${esc(i.what || i.text)}`);

    const act = el('div', { class: 'ov-act' });
    const doIt = (verb, label) => { const b = el('button', { class: 'linkbtn' + (verb === 'ignore' ? ' muted' : '') }, label);
      b.onclick = async e => { e.stopPropagation(); b.disabled = true; try { const j = await post(`/api/inbox/${i.id}/${verb}`); toast(verb === 'accept' ? `已投递 ${j.task || ''}` : `已标为${label}`); softInbox(); softOverview(); } catch (err) { b.disabled = false; toast(err.message); } };
      act.append(b); };
    if (i.kind === 'proposal') { doIt('accept', '同意'); doIt('ignore', '忽略'); }
    else {

      if (['wake_fail', 'wake_unclaimed'].includes(i.kind) && i.task) {
        const b = el('button', { class: 'linkbtn' }, '重试唤起');
        b.onclick = async e => { e.stopPropagation(); b.disabled = true; try { await post(`/api/tasks/${i.task}/wake`); toast('已重新唤起 ' + i.task); softInbox(); softOverview(); } catch (err) { b.disabled = false; toast(err.message); } };
        act.append(b);
      }
      if (i.copy) act.append(el('button', { class: 'linkbtn', onclick: e => { e.stopPropagation(); copy(i.copy, '已复制提醒，粘进它的窗口'); } }, '复制提醒'));
      if (i.log) act.append(el('button', { class: 'linkbtn', title: i.log, onclick: e => { e.stopPropagation(); copy(i.log, '已复制日志路径'); } }, '日志路径'));
      if (i.id.startsWith('I') || ['undelivered', 'stuck'].includes(i.kind)) { doIt('done', '已完成'); doIt('ignore', '忽略'); }
    }
    row.append(act); return row;
  }, '没有等你的事');
  sec('正在做', o.doing, d => el('div', { class: 'ov-row' }, `${d.role ? `<span class="role">${esc(d.role)}</span>` : ''}<b>${esc(agentLabel(d.agent))}</b> ${d.task} · ${ago(d.since)}：${esc(d.what)}${d.waitingOn.length ? `<span class="muted">（在等 ${d.waitingOn.map(a => esc(agentLabel(a))).join('、')} 答复）</span>` : ''}`), '没有在做的活');
  if (o.asks.length) sec('agent 之间在问', o.asks, a => el('div', { class: 'ov-row' }, `${esc(agentLabel(a.by))} → <b>${esc(agentLabel(a.agent))}</b> ${a.task}：${esc(a.what)}`), '');
  sec('你最近说的', o.said, s => el('div', { class: 'ov-row' }, `<span class="muted">${s.msg} · ${fmtTime(s.ts)}</span> ${esc(s.what)}`), '还没说过话');
  sec('最近交了', o.done, d => el('div', { class: 'ov-row' }, `<b>${esc(agentLabel(d.agent))}</b> ${d.task}${d.status === 'failed' ? ' <span class="bad">失败</span>' : ''}：${esc(d.what)}${d.result ? `<div class="muted small">→ ${esc(d.result)}</div>` : ''}`), '三天内没有交付');
  pane.append(el('div', { class: 'muted small' }, `自动整理，不发进群；点一行跳到原消息。更新于 ${fmtTime(o.ts)}`));
}
$('#ovLine').onclick = () => { $('.tab[data-tab="overview"]').click(); $('#right').classList.add('open'); };

const hubUrl = (g, resource = '') => '/api/groups/' + g.id + '/hub' + (resource ? '/' + resource : '') + '?project=' + encodeURIComponent(g.project);
let hubBinding = '', panelRequest = 0, hubTimer;
function syncHubTab(g) {
  const tab = $('.tab[data-tab="hub"]');
  tab.hidden = !(g.hubBound ?? !!g.project);
  if (tab.hidden && !$('#pane-hub').hidden) $('.tab[data-tab="files"]').click();
  const key = hubUrl(g);
  if (key === hubBinding) return;
  hubBinding = key;
  if (!$('#pane-hub').hidden) loadHubPanel();
}
async function openHubCard(g, id) {
  try {
    const { card } = await api(hubUrl(g, id));
    if (hubBinding !== hubUrl(g)) return;
    const box = el('div', { class: 'hub-detail' });
    const fields = el('dl');
    for (const [key, value] of Object.entries(card.fields)) {
      if (value == null || !String(value) || ['id','标题','名称','提交凭据','提交工作包要求'].includes(key)) continue;
      fields.append(el('dt', {}, esc(key)), el('dd', {}, esc([].concat(value).join('、'))));
    }
    box.append(fields);
    if (card.preview) box.append(hubPhotoButton(hubUrl(g, id + '/preview') + '&v=' + card.time, id + ' 小样', 'hub-image'));
    if (/^V\d+$/.test(id)) box.append(el('button', { class: 'btn', onclick: () => { closeModal(); reviewVersion(g, id); } }, '审阅 / 批注（逐帧看小样、画框写批注）'));
    box.append(el('pre', { class: 'hub-body' }, esc(card.body)));
    openModal(id + ' · ' + (card.fields.标题 || card.fields.名称 || ''), box, { wide: true });
  } catch (err) { toast(err.message); }
}

async function reviewChatFile(m, n, f) {
  const g = curGroup(); if (!g) return preview(f);
  const files = (await Promise.all(m.files.map(x => fileInfo(x)))).filter(Boolean);
  openReview({ g, chat: { files, start: n, msgId: m.id }, api, toast, uploadFile, preview });
}

const reviewVersion = (g, id, startAnnotation) => openReview({ g, id, hubUrl, api, toast, startAnnotation, onChanged: () => { refreshTimeline?.(); } });

const flowState = { open: false, q: '' }, flowCache = { url: '', t: 0, data: null };
function flowSection(g) {
  const box = el('details', { class: 'hub-section flow-section' });
  box.open = flowState.open;
  box.append(el('summary', {}, '<h3>工程流转</h3><small class="muted">接班不用翻工程：每个工程的软件、做法、现行版、上下游</small>'));
  const bar = el('div', { class: 'flow-bar' });
  const q = el('input', { type: 'search', placeholder: '镜号（s01）或工程路径片段', value: flowState.q });
  const list = el('div', { class: 'flow-list' });
  bar.append(q); box.append(bar, list);
  let req = 0;
  const load = async () => {
    const mine = ++req; flowState.q = q.value.trim();
    list.textContent = '正在整理…';
    const v = flowState.q, isShot = /^(?:s|sc|镜头)?\s*\d{1,3}$/i.test(v);
    const url = '/api/groups/' + g.id + '/flow' + (v ? (isShot ? '?shot=' : '?file=') + encodeURIComponent(v) : '');
    try {

      const hit = flowCache.url === url && Date.now() - flowCache.t < 20000;
      const { flow } = hit ? flowCache.data : await api(url);
      if (!hit) Object.assign(flowCache, { url, t: Date.now(), data: { flow } });
      if (mine !== req) return;
      list.replaceChildren(el('p', { class: 'muted small' }, esc(`${flow.nodes.length} / ${flow.total} 个工程${flow.shot ? ' · 镜头 ' + flow.shot : ''} · 有现行版的在前`)));
      const ver = id => el('button', { class: 'linkish', type: 'button', onclick: () => openHubCard(g, id) }, esc(id));
      for (const n of flow.nodes.slice(0, 80)) {
        const item = el('details', { class: 'flow-node' + (n.viaLine ? ' wide' : '') });
        const span = n.shots.length ? n.shots.join('、') : n.wide.length ? `跨 ${n.wide.length} 镜` : '';
        item.append(el('summary', {}, `<strong>${esc(n.key)}</strong><small>${esc([n.software.join('/') || '软件未记', n.lines.join('、'), span, n.count + ' 版'].filter(Boolean).join(' · '))}</small>`));
        const body = el('div', { class: 'flow-body' });
        const row = (label, ...parts) => { const p = el('p', {}); p.append(el('b', {}, esc(label) + '：'), ...parts.map(x => typeof x === 'string' ? document.createTextNode(x) : x)); body.append(p); };
        const now = [ver(n.latest.id), ` ${n.latest.status} · ${n.latest.title}`];
        row('最新', ...now);
        const cur = n.current.filter(c => c.id !== n.latest.id);
        if (cur.length) row('现行', ...cur.flatMap(c => [ver(c.id), `（${c.status}） `]));
        if (n.method.text) row('做法', ver(n.method.id), ' ' + n.method.text.replace(/\s+/g, ' ').slice(0, 400));
        if (n.next) row('下一步', n.next);
        if (n.tools.length) row('工具', n.tools.join('、'));
        if (n.skills.length) row('技能', n.skills.join('、'));
        if (n.from.length) row('上游', n.from.map(x => `${x.key}（${x.via}）`).join('；'));
        if (n.to.length) row('下游', n.to.map(x => `${x.key}（${x.via}）`).join('；'));
        if (n.scripts.length) row('脚本', n.scripts.join('、'));
        if (n.outputs.length) row('出片到', n.outputs.join('、'));
        if (n.workers.length) row('做过的人', n.workers.join('、'));
        item.append(body); list.append(item);
      }
      if (flow.nodes.length > 80) list.append(el('p', { class: 'muted small' }, esc(`还有 ${flow.nodes.length - 80} 个，输入镜号或路径缩小范围`)));
      if (!flow.nodes.length) list.append(el('p', { class: 'muted small' }, '没有对得上的版本卡'));
    } catch (err) { if (mine === req) list.textContent = err.message; }
  };
  let t; q.addEventListener('input', () => { clearTimeout(t); t = setTimeout(load, 300); });
  box.addEventListener('toggle', () => { flowState.open = box.open; if (box.open && !list.childElementCount) load(); });
  if (box.open) load();
  return box;
}

const DEST_LABEL = { skill: '独立 skill', 并入: '并进总 skill', 案例: '存成案例' };
const CAND_OPEN = ['待勾选', '要', '不要'];

function candCard(c, { pick, cross = false }) {
  const box = el('div', { class: 'cand' + (c.状态 === '待勾选' ? ' cand-todo' : '') });
  const dest = c.改进 ? '补进 ' + c.改进 : (DEST_LABEL[c.去向] || c.去向 || '') + (c.去向 === '并入' && c.伞 ? ' ' + c.伞 : '');
  box.innerHTML = `<div class="cand-head"><strong>${esc(c.id)} · ${esc(c.标题 || c.名称)}</strong><span class="pill">${esc(c.状态)}</span></div>`
    + `<div class="muted small">${esc(c.名称)}${c.范围 ? ' · ' + esc(c.范围) : ''}${dest ? ' · 建议：' + esc(dest) : ''}${c.复用?.跨项目 ? ' · 别的项目也出现过' : ''}${c.提出 ? ' · ' + esc(agentLabel(c.提出)) + ' 提' : ''}</div>`;
  const more = el('details', { class: 'cand-more' }, `<summary>说明和依据</summary><div class="small">${esc(c.说明 || '')}</div><div class="muted small">依据：${esc(c.来源.join('、') || '无')}</div>${c.记录.length ? `<div class="muted small">${c.记录.map(esc).join('<br>')}</div>` : ''}${c.路径 ? `<div class="muted small">${esc(c.路径)}</div>` : ''}`);
  box.append(more);
  if (CAND_OPEN.includes(c.状态)) {
    const acts = el('div', { class: 'cand-acts' });
    const go = async (v, 伞 = '') => { try { await pick(c.id, v, 伞); toast(`${c.id} 已选：${v === '不要' ? '不要' : DEST_LABEL[v] || v}`); } catch (e) { toast(e.message); } };
    const btn = (label, v, on) => acts.append(el('button', { class: 'btn' + (on ? '' : ' ghost'), onclick: () => go(v) }, esc(label)));
    if (c.改进) btn('补进 ' + c.改进, 'skill', c.状态 === '要');
    else {
      btn('独立 skill', 'skill', c.状态 === '要' && c.去向 === 'skill');
      acts.append(el('button', { class: 'btn' + (c.状态 === '要' && c.去向 === '并入' ? '' : ' ghost'), onclick: () => { const u = prompt('并进哪个总 skill？写总 skill 的名字', c.伞 || ''); if (u) go('并入', u.trim()); } }, '并进总 skill'));
      if (!cross) btn('存成案例', '案例', c.状态 === '要' && c.去向 === '案例');
    }
    btn('不要', '不要', c.状态 === '不要');
    if (c.状态 !== '待勾选') btn('重选', '待勾选', false);
    box.append(acts);
  }
  return box;
}

async function feedbackSection(g) {
  const box = el('section', { class: 'hub-section' }, '<h3>甲方反馈</h3>');
  try {
    const { feedback: f } = await api(`/api/groups/${g.id}/hub/feedback`);
    if (!f.rounds.length) { box.append(el('span', { class: 'muted small' }, '还没有记过甲方反馈。消息用「甲方：」开头（⚡ 里有），台账 agent 会记进 F 卡，这里就能按轮看原话和附件')); return box; }
    box.querySelector('h3').textContent = `甲方反馈（${f.rounds.length} 轮${f.没完成 ? `，${f.没完成} 条待办没完成` : ''}）`;
    for (const r of [...f.rounds].reverse()) {
      const d = el('details', { class: 'fb-round' }, `<summary><strong>${esc(r.id)}</strong> ${esc(r.标题 || '')} <span class="muted small">· ${esc(r.开始 || '')}${r.最后 ? ' ~ ' + esc(r.最后) : ''} · ${r.原话} 条原话 · ${esc(r.状态)}</span></summary>`);
      d.addEventListener('toggle', async () => {
        if (!d.open || d.dataset.loaded) return; d.dataset.loaded = '1';
        const list = el('div', { class: 'fb-list' }, '<span class="muted small">读取中…</span>'); d.append(list);
        try {
          const { round } = await api(`/api/groups/${g.id}/hub/feedback/${r.id}`);
          list.replaceChildren();
          if (round.说明) list.append(el('p', { class: 'muted small' }, esc(round.说明)));
          for (const e of round.原话) {
            const it = el('div', { class: 'fb-item' + (e.撤回 ? ' fb-gone' : '') });
            it.innerHTML = `<div class="muted small">${esc(r.id)}-原话 ${e.n} · ${esc([e.时间, e.渠道, e.谁].filter(Boolean).join(' · '))}${e.撤回 ? ' · 已撤回' : ''}</div><div class="fb-text">${esc(e.文字 || '（没有文字）')}</div>`
              + ((e.链接 || []).length ? `<div class="small">${e.链接.map(l => `<a href="${esc(l)}" target="_blank" rel="noopener">${esc(l)}</a>`).join(' ')}</div>` : '');
            if (e.附件.length) {
              const atts = el('div', { class: 'fb-atts' });
              for (const a of e.附件) {
                const url = `/api/groups/${g.id}/hub/feedback/${r.id}/file?rel=${encodeURIComponent(a.rel)}`;
                if (!a.有) { atts.append(el('span', { class: 'muted small' }, `${esc(a.name)}（文件不见了）`)); continue; }
                atts.append(a.kind === '图' ? el('a', { href: url, target: '_blank', rel: 'noopener', title: a.name }, `<img src="${url}" alt="${esc(a.name)}" loading="lazy">`)
                  : el('a', { href: url, target: '_blank', rel: 'noopener', class: 'small' }, `${a.kind === '视频' ? '▶ ' : '📎 '}${esc(a.name)} <span class="muted">${fmtSize(a.size)}</span>`));
              }
              it.append(atts);
            }
            list.append(it);
          }
          if (round.待办.length) list.append(el('div', { class: 'muted small' }, `待办 ${round.待办.length} 条：` + round.待办.map(t => `${esc(t.id)} ${esc(t.状态)}`).join('、')));
        } catch (err) { list.textContent = err.message; }
      });
      box.append(d);
    }
  } catch (e) { box.append(el('span', { class: 'muted small' }, esc(e.message))); }
  return box;
}
async function retroSection(g) {
  const box = el('section', { class: 'hub-section' }, '<h3>复盘候选</h3>');
  try {
    const j = await api(`/api/groups/${g.id}/hub/candidates`);
    const todo = j.candidates.filter(c => c.状态 === '待勾选').length;
    box.querySelector('h3').textContent = `复盘候选${todo ? `（${todo} 个等你选去向）` : ''}`;
    if (!j.candidates.length) box.append(el('span', { class: 'muted small' }, j.复盘 ? '复盘写了，还没提候选' : '还没复盘。想复盘时拉一个 agent 会话说「复盘」，它按台账规则做'));
    const list = el('div', { class: 'cand-list' });
    const order = c => CAND_OPEN.includes(c.状态) ? (c.状态 === '待勾选' ? 0 : 1) : 2;
    for (const c of [...j.candidates].sort((a, b) => order(a) - order(b))) list.append(candCard(c, { pick: async (id, v, 伞) => { await post(`/api/groups/${g.id}/hub/candidates/${id}/pick`, { pick: v, 伞 }); loadHubPanel(); } }));
    box.append(list);
  } catch (e) { box.append(el('span', { class: 'muted small' }, esc(e.message))); }
  box.append(el('button', { class: 'btn ghost', onclick: () => openCross() }, '跨项目总结…'));
  return box;
}
async function openCross(theme = '') {
  const body = el('div', { class: 'cross' });
  openModal('跨项目总结', body, { wide: true });
  let j; try { j = await api('/api/hub/cross'); } catch (e) { body.textContent = e.message; return; }
  const top = el('div', { class: 'cross-top' });
  const sel = el('select', {}, '<option value="">选一个主题…</option>' + j.themes.map(t => `<option value="${esc(t.name)}">${esc(t.name)}（${t.项目数} 个项目${t.待选 ? `，${t.待选} 个等你选` : ''}）</option>`).join(''));
  sel.value = theme; sel.onchange = () => openCross(sel.value);
  top.append(sel, el('button', { class: 'btn ghost', onclick: () => newForm() }, '新建主题'));
  body.append(top);
  const pane = el('div'); body.append(pane);
  const projPick = (chosen = []) => { const w = el('div', { class: 'cross-projs' }); for (const p of j.projects) w.append(el('label', {}, `<input type="checkbox" value="${esc(p)}"${chosen.includes(p) ? ' checked' : ''}> ${esc(p)}`)); return w; };
  function newForm() {
    pane.replaceChildren();
    const name = el('input', { placeholder: '主题名，比如「三维流程项目」' }); const note = el('input', { placeholder: '一句话说明（可空）' }); const projs = projPick();
    pane.append(el('p', { class: 'muted small' }, '几个同类项目放在一起，提炼单个项目提不出的骨架、流程、路由。建好后拉一个 agent 会话说「跨项目总结 主题名」。'), name, note, projs,
      el('button', { class: 'btn', onclick: async () => { try { const picked = [...projs.querySelectorAll('input:checked')].map(i => i.value); const r = await post('/api/hub/cross', { 名称: name.value.trim(), 项目: picked, 说明: note.value.trim() }); openCross(r.name); } catch (e) { toast(e.message); } } }, '建主题'));
  }
  if (!theme) { if (!j.themes.length) newForm(); else pane.append(el('p', { class: 'muted small' }, '选一个主题看项目和候选，或新建一个。')); return; }
  let t; try { t = (await api('/api/hub/cross/' + encodeURIComponent(theme))).theme; } catch (e) { pane.textContent = e.message; return; }
  pane.append(el('p', { class: 'small' }, `${esc(t.说明 || '')}<span class="muted">　${t.轮次.length} 轮总结${t.轮次.length ? '，上次 ' + esc(t.轮次.at(-1).时间) : ''} · ${esc(t.文件夹)}</span>`));
  const inNow = t.项目.filter(p => p.在).map(p => p.文件夹);
  pane.append(el('div', { class: 'small' }, '项目：' + t.项目.filter(p => p.在).map(p => `${esc(p.别名)} ${esc(p.名称)}${p.复盘 ? '' : '<span class="muted">（还没复盘）</span>'}`).join('　')));
  const ed = el('details', {}, '<summary class="small">加 / 移出项目</summary>'); const pp = projPick(inNow); ed.append(pp, el('button', { class: 'btn ghost', onclick: async () => {
    const now = [...pp.querySelectorAll('input:checked')].map(i => i.value);
    try { await post('/api/hub/cross/' + encodeURIComponent(theme) + '/edit', { 加: now.filter(x => !inNow.includes(x)), 减: inNow.filter(x => !now.includes(x)) }); openCross(theme); } catch (e) { toast(e.message); }
  } }, '保存'));
  pane.append(ed, el('h3', {}, `候选（${t.候选.length}）`));
  if (!t.候选.length) pane.append(el('span', { class: 'muted small' }, '还没有候选：拉 agent 会话说「跨项目总结 ' + esc(theme) + '」'));
  for (const c of t.候选) pane.append(candCard(c, { cross: true, pick: async (id, v, 伞) => { await post('/api/hub/cross/' + encodeURIComponent(theme) + '/pick', { id, pick: v, 伞 }); openCross(theme); } }));
}

let projectNames = [];
const projDatalist = () => { if (!projectNames.length) api('/api/hub/projects').then(j => { projectNames = j.projects.filter(p => p.status !== '已归档').map(p => p.folder); const d = document.getElementById('projNames'); if (d) d.innerHTML = projectNames.map(n => `<option value="${esc(n)}">`).join(''); }).catch(() => {}); return `<datalist id="projNames">${projectNames.map(n => `<option value="${esc(n)}">`).join('')}</datalist>`; };
async function openProjects(focus = '') {
  const body = el('div', { class: 'projs' });
  openModal('项目', body, { wide: true });
  let j; try { j = await api('/api/hub/projects'); } catch (e) { body.textContent = e.message; return; }
  projectNames = j.projects.filter(p => p.status !== '已归档').map(p => p.folder);
  const again = () => openProjects(focus);
  const setStatus = async (p, status, extra = {}) => { await post('/api/hub/projects/' + encodeURIComponent(p.folder) + '/status', { status, ...extra }); toast(`${p.folder}：${status}`); again(); };

  const form = el('details', { class: 'proj-new' }, '<summary><strong>＋ 新建项目</strong></summary>');
  const name = el('input', { placeholder: '项目名（就是协作根下的文件夹名），比如 demo' });
  const line = el('input', { placeholder: '一句话：这个项目要做成什么（可空）' });
  const spec = el('input', { placeholder: '规格：比如 1920x1080 30fps（可空）' });
  const withGroup = el('label', { class: 'check small' }, '<input type="checkbox" checked> 建好后接着建一个群绑定它');
  form.append(name, line, spec, withGroup, el('button', { class: 'btn primary', onclick: async () => {
    try { const r = await post('/api/hub/projects', { name: name.value.trim(), 一句话: line.value, 规格: spec.value }); toast('已建项目：' + r.folder); afterCreate(r.folder, withGroup.querySelector('input').checked); } catch (e) { toast(e.message); }
  } }, '建项目'));
  if (!j.projects.length) form.open = true;
  body.append(el('p', { class: 'muted small' }, `协作根：${esc(j.root)}。完成、归档只改台账里的项目状态，项目文件夹里的东西不动；随时能重新打开。`), form);
  function afterCreate(folder, group) {
    if (!group) return openProjects(folder);
    closeModal(); $('#btnNewGroup').onclick();
    const f = document.querySelector('#modal form'); if (f) { f.name.value = folder; f.project.value = folder; f.category.value = '项目'; }
  }

  const ACTS = { 进行中: [['完成…', '已完成'], ['归档', '已归档']], 已完成: [['归档', '已归档'], ['重新打开', '进行中']], 已归档: [['重新打开', '进行中']] };
  for (const st of j.statuses) {
    const ps = j.projects.filter(p => p.status === st);
    if (!ps.length) continue;
    const sec = el('details', { class: 'proj-sec' }, `<summary><strong>${esc(st)}</strong>（${ps.length}）</summary>`);
    sec.open = st !== '已归档' || ps.some(p => p.folder === focus);
    for (const p of ps) {
      const row = el('div', { class: 'proj-row' + (p.folder === focus ? ' proj-focus' : '') });
      const live = p.groups.filter(g => !g.archived);
      row.innerHTML = `<div class="proj-main"><strong>${esc(p.folder)}</strong>${p.name !== p.folder ? ` <span class="muted">${esc(p.name)}</span>` : ''}`
        + `<div class="muted small">更新 ${esc(p.updated || '—')}${p.groups.length ? ' · 群 ' + p.groups.map(g => esc(g.id + ' ' + g.name) + (g.archived ? '（已归档）' : '')).join('、') : ' · 没有群绑定'}${p.记录[0] ? ` · 上次改状态 ${esc(p.记录[0].时间)} ${esc(p.记录[0].从)}→${esc(p.记录[0].到)}` : ''}</div></div>`;
      const acts = el('div', { class: 'proj-acts' });
      if (p.建议) acts.append(el('span', { class: 'pill' }, 'agent 建议：' + esc(p.建议)),
        el('button', { class: 'btn', onclick: () => p.建议 === '已完成' && p.status === '进行中' ? closeout(p) : setStatus(p, p.建议).catch(e => toast(e.message)) }, '采纳'),
        el('button', { class: 'btn ghost', onclick: () => setStatus(p, p.status, { why: '没采纳建议' }).catch(e => toast(e.message)) }, '不采纳'));
      for (const [label, to] of ACTS[st] || []) acts.append(el('button', { class: 'btn ghost', onclick: () => {
        if (to === '已完成' && st === '进行中') return closeout(p);
        if (to === '已归档' && live.length && confirm(`同时把绑定它的群 ${live.map(g => g.id).join('、')} 也归档吗？（群的记录保留，取消 = 只归档项目）`))
          return setStatus(p, to).then(() => Promise.all(live.map(g => api('/api/groups/' + g.id, { method: 'PATCH', body: JSON.stringify({ archived: true }) })))).then(loadState).catch(e => toast(e.message));
        setStatus(p, to).catch(e => toast(e.message));
      } }, esc(label)));
      if (!p.groups.length && st === '进行中') acts.append(el('button', { class: 'btn ghost', onclick: () => afterCreate(p.folder, true) }, '建群绑定'));
      acts.append(el('button', { class: 'btn ghost', title: '改名、规格、一句话、从台账删除', onclick: () => settings(p) }, '设置…'));
      row.append(acts); sec.append(row);
    }
    body.append(sec);
  }
  if (j.others.length) {
    const sec = el('details', { class: 'proj-sec' }, `<summary>协作根下还没接入台账的文件夹（${j.others.length}）</summary>`);
    for (const o of j.others) sec.append(el('div', { class: 'proj-row' }, `<div class="proj-main">${esc(o)}</div>`), el('button', { class: 'btn ghost', onclick: async () => {
      if (!confirm(`把「${o}」接入台账？只建台账和文件基线，不移动任何文件。`)) return;
      try { const r = await post('/api/hub/projects', { name: o, adopt: true }); toast(`已接入 ${r.folder}（基线 ${r.文件} 个文件）`); openProjects(r.folder); } catch (e) { toast(e.message); }
    } }, '接入'));
    body.append(sec);
  }

  api('/api/hub/deleted').then(({ deleted }) => {
    if (!deleted.length) return;
    const sec = el('details', { class: 'proj-sec' }, `<summary>已删除的台账（${deleted.length}）</summary>`);
    for (const d of deleted) {
      const row = el('div', { class: 'proj-row' }, `<div class="proj-main">${esc(d.名称)}<div class="muted small">${esc(d.删除)} 删除 · ${fmtSize(d.大小)}${d.可恢复 ? '' : ' · ' + esc(d.为什么不能)}</div></div>`);
      if (d.可恢复) row.append(el('button', { class: 'btn ghost', onclick: async () => { try { const r = await post('/api/hub/deleted/' + encodeURIComponent(d.id) + '/restore'); toast('已恢复「' + r.名称 + '」'); openProjects(d.文件夹); } catch (e) { toast(e.message); } } }, '恢复'));
      sec.append(row);
    }
    body.append(sec);
  }).catch(() => {});

  async function settings(p) {
    body.replaceChildren(el('p', {}, '正在读项目设置…'));
    let s; try { s = (await api('/api/hub/projects/' + encodeURIComponent(p.folder) + '/settings')).settings; } catch (e) { body.textContent = e.message; return; }
    const f = el('form', { class: 'form' });
    f.innerHTML = `<label><span>名称（看板和台账里显示的名字）</span><input name="名称" required></label>
      <label class="check"><input type="checkbox" name="改文件夹"> 项目文件夹也改成这个名字（现在：${esc(s.folder)}）</label>
      <div class="muted small" data-fnote>只改显示的名字，文件夹不动。</div>
      <label><span>规格</span><input name="规格" placeholder="1920×1080 / 25fps / 30s"></label>
      <label><span>一句话</span><input name="一句话" placeholder="这个项目要做成什么"></label>
      <div class="row"><button type="button" class="btn" data-back>返回</button><button class="btn primary">保存</button></div>`;
    f.名称.value = s.名称; f.规格.value = s.规格; f.一句话.value = s.一句话;
    f.改文件夹.onchange = () => { f.querySelector('[data-fnote]').textContent = f.改文件夹.checked ? '改文件夹名前先在软件里关掉这个项目的工程。工程里用相对路径引用的素材照常能找到；别的工程用完整路径引用了这里的东西要重新链接。绑定它的群会跟着改绑定。' : '只改显示的名字，文件夹不动。'; };
    f.querySelector('[data-back]').onclick = again;
    f.onsubmit = async e => {
      e.preventDefault();
      try {
        const r = await post('/api/hub/projects/' + encodeURIComponent(p.folder) + '/settings', { 名称: f.名称.value, 改文件夹: f.改文件夹.checked, 规格: f.规格.value, 一句话: f.一句话.value });
        toast(r.warnings?.length ? '已保存。' + r.warnings[0] : '已保存'); projectNames = [];
        if (r.folder !== p.folder) await loadState();
        openProjects(r.folder);
      } catch (err) { toast(err.message); }
    };
    const del = el('details', { class: 'proj-danger' }, '<summary class="small">从台账删除…</summary>');
    const ack = el('label', { class: 'check small' }, '<input type="checkbox"> 我知道了，从台账删除这个项目');
    del.append(el('p', { class: 'small' }, `<b>只删台账，项目文件都不动。</b>会挪走这个项目的需求、版本记录、批注、经验和工程历史（<code>_hub</code>），挪到协作根旁的 <code>.hub\\已删除\\</code>，在这个窗口「已删除的台账」里能恢复；确定不要了，再去那里手动删才释放空间。${p.groups.length ? `绑定它的群（${p.groups.map(g => esc(g.id)).join('、')}）会失去台账，群和聊天记录还在。` : ''}`), ack,
      el('button', { class: 'btn danger', onclick: async () => { if (!ack.querySelector('input').checked) return toast('先勾上确认'); try { const r = await post('/api/hub/projects/' + encodeURIComponent(p.folder) + '/delete'); toast(`已从台账删除「${r.项目}」，项目文件都没动`); projectNames = []; openProjects(); } catch (e) { toast(e.message); } } }, '删除'));
    body.replaceChildren(el('h3', {}, `${esc(p.folder)} · 项目设置`), f, del);
  }

  async function closeout(p) {
    body.replaceChildren(el('p', {}, `正在读 ${esc(p.folder)} 的收束清单…`));
    let c; try { c = await api('/api/hub/projects/' + encodeURIComponent(p.folder) + '/closeout'); } catch (e) { body.textContent = e.message; return; }
    const rows = c.rows.map(r => `<tr><td>${esc(r.title || '')}</td><td>${esc(r.version)}</td><td>${esc(r.state)}</td><td>${r.adopted ? esc(r.adopted) : '<span class="muted">未采用</span>'}${r.adopted && r.adopted !== r.version ? `<span class="muted"> · 遗留 ${esc(r.version)}</span>` : ''}</td></tr>`).join('');
    const why = el('input', { placeholder: '说明（可空）' });
    body.replaceChildren(el('h3', {}, `完成 ${esc(p.folder)}：收束清单`),
      el('p', { class: 'muted small' }, '每个成果：现在的版本、状态、采用了哪一版。确认后项目记为「已完成」，清单原样记进项目卡；有没采用的也照样能完成。'),
      c.rows.length ? el('table', { class: 'proj-table' }, `<tr><th>成果</th><th>现在</th><th>状态</th><th>采用</th></tr>${rows}`) : el('p', { class: 'muted' }, '这个项目还没有登记过版本。'),
      why, el('div', { class: 'row' }, ''));
    body.lastChild.append(el('button', { class: 'btn', onclick: again }, '返回'), el('button', { class: 'btn primary', onclick: () => setStatus(p, '已完成', { rows: c.rows, why: why.value.trim() }).catch(e => toast(e.message)) }, '确认完成'));
  }
}
async function loadHubPanel() {
  const pane = $('#pane-hub'), g = curGroup();
  if (pane.hidden || !g?.project) return;
  const request = ++panelRequest;
  if (pane.dataset.binding !== hubUrl(g)) { pane.textContent = '正在读取台账…'; pane.dataset.binding = hubUrl(g); }
  try {
    const { panel } = await api(hubUrl(g));
    if (request !== panelRequest || hubBinding !== hubUrl(g) || pane.hidden) return;
    pane.replaceChildren();
    const section = (title, rows, empty) => {
      const box = el('section', { class: 'hub-section' });
      box.append(el('h3', {}, esc(title)));
      for (const r of rows) box.append(el('button', { class: 'hub-row', onclick: () => openHubCard(g, r.id) },
        '<strong>' + esc(r.id + ' · ' + r.title) + '</strong><small>' + esc(r.status) + '</small>'));
      if (!rows.length) box.append(el('span', { class: 'muted small' }, esc(empty)));
      pane.append(box);
    };
    if (!panel.watching) pane.append(el('p', { class: 'muted small' }, '项目监听暂未连接'));
    section('等你处理', panel.waiting, '暂无待处理项');
    if (panel.notes) section('记一笔（等中台整理）', panel.notes, 'agent 用 desk note 记的事实会出现在这里');
    section('进行中的工作包', panel.running, '暂无进行中的工作包');
    if (panel.shots) {
      const box = el('section', { class: 'hub-section' }, '<h3>镜头</h3>');
      for (const s of panel.shots) box.append(el('p', {}, '<strong>' + esc(s.镜头) + '</strong> · ' + esc(s.未闭环 + '/' + s.需求数 + ' 条需求未闭环') + (s.执行线.length ? ' · ' + esc(s.执行线.join('、')) : '')));
      if (!panel.shots.length) box.append(el('span', { class: 'muted small' }, '尚未登记镜头'));
      pane.append(box);
    }
    pane.append(flowSection(g));
    const fbBox = el('section', { class: 'hub-section' }); pane.append(fbBox);
    feedbackSection(g).then(b => { if (request === panelRequest) fbBox.replaceWith(b); });
    const retroBox = el('section', { class: 'hub-section' }); pane.append(retroBox);
    retroSection(g).then(b => { if (request === panelRequest) retroBox.replaceWith(b); });
    section('最近改动', panel.recent, '还没有卡片');
    pane.append(el('button', { class: 'btn ghost', title: '完成、归档这个项目，或新建项目', onclick: () => openProjects(g.project) }, '项目状态…'));
    pane.append(el('button', { class: 'btn', onclick: async () => {
      try { const result = await post('/api/tools/hub/open'); if (result.url) window.open(result.url, '_blank', 'noopener'); }
      catch (err) { toast(err.message); }
    } }, '打开完整看板'));
  } catch (err) {
    if (request === panelRequest && hubBinding === hubUrl(g)) pane.textContent = err.message;
  }
}
$('#allFiles').onchange = loadFiles;
function renderFiles() {
  const box = $('#fileList'); box.innerHTML = '';
  for (const f of S.files) {
    filesCache.set(f.n, f);
    const r = el('div', { class: 'frow', title: f.path }, `<span class="fi">${fileIcon(f.mime)}</span><div class="fmain"><div class="fn">${esc(f.name)}</div><div class="fs">${f.id} · ${fmtSize(f.size)}${f.group ? ' · ' + f.group : ''} · ${esc(agentLabel(f.uploader))}${f.copied ? '' : ' · 原位'}${placeNote(f)}</div></div>`);
    const b = el('button', { class: 'btn ghost', title: '引用到输入框' }, '引用'); b.onclick = e => { e.stopPropagation(); insertRef(`[${f.id}]`); };
    r.append(b); r.onclick = () => preview(f); box.append(r);
  }
  if (!S.files.length) box.append(el('div', { class: 'muted small' }, '这里还没有文件。拖进聊天区就能上传。'));
}
async function renderTools() {
  const box = $('#toolList'); box.innerHTML = '';
  for (const t of S.tools) {
    const c = el('div', { class: 'tool' });
    c.innerHTML = `<div class="tool-head"><span class="sdot ${t.online == null ? '' : t.online ? 's-waiting' : 's-offline'}" title="${t.online == null ? '' : t.online ? '在线' : '未启动'}"></span><span class="tname">${esc(t.label)}</span></div><div class="tool-desc">${esc(t.description || '')}</div>`;
    const btn = el('button', { class: 'btn' }, '打开');
    btn.onclick = async () => { try { const j = await post(`/api/tools/${t.id}/open`); if (j.url) window.open(j.url, '_blank', 'noopener'); else toast(`已启动 ${t.label}`); } catch (e) { toast(e.message); } };
    c.querySelector('.tool-head').append(btn);
    box.append(c);
    if (t.widget) {
      const wbox = el('div', {}, '<span class="muted small">读取中…</span>'); c.append(wbox);
      api(`/api/tools/${t.id}/widget`).then(j => {
        if (!j.widget) { wbox.innerHTML = `<span class="muted small">${esc(j.error || '没有数据')}</span>`; return; }
        wbox.innerHTML = j.widget.rows.map(r => `<div class="wrow" title="${esc(r.resetAt ? '重置/到期：' + r.resetAt : '')}"><span>${esc(r.label)}</span><span class="muted">${esc(r.value)}</span>${r.pct != null ? `<div class="bar"><i class="l-${r.level}" style="width:${Math.max(2, Math.min(100, r.pct))}%"></i></div>` : ''}</div>`).join('');
      }).catch(e => { wbox.innerHTML = `<span class="muted small">${esc(e.message)}</span>`; });
    }
  }
  if (!S.tools.length) box.append(el('div', { class: 'muted small' }, '没有挂工具。在 tools.d\\ 放一份清单文件就能挂上。'));
  box.append(el('button', { class: 'btn ghost', title: '新建 / 接入项目，完成、归档、重新打开', onclick: () => openProjects() }, '项目…'));
  box.append(el('button', { class: 'btn ghost', title: '几个同类项目一起提炼骨架、流程、路由；候选在这里选去向', onclick: () => openCross() }, '跨项目总结…'));
}

$('#btnInbox').onclick = () => { const d = $('#inboxDrawer'); d.hidden = !d.hidden; if (!d.hidden) renderInbox(); };
$('#closeInbox').onclick = () => $('#inboxDrawer').hidden = true;
const KIND = { recurring: '定期派活到期', proposal: '提议派活', ask: 'agent 问你', error: '报告失败', undelivered: '没送达', stuck: '可能卡住', chain_cap: '对话链到上限', wake_fail: '唤起失败', wake_unclaimed: '唤起了没领单', watch_lost: '守候断了' };
const REASON = { capped: '到上限', offline: '对方没守候', burst: '太频繁', halted: '链已停止', fanout: '人数超了', side: '答复里点名' };
function renderInbox() {
  const box = $('#inboxList'); box.innerHTML = '';
  for (const it of S.inbox) {
    const why = it.kind === 'proposal' && it.data?.reason ? ' · ' + (REASON[it.data.reason] || it.data.reason) : '';
    const c = el('div', { class: 'iitem k-' + it.kind + (why ? ' r-' + it.data.reason : '') }, `<div class="ik">${KIND[it.kind] || it.kind}${why} · ${it.group} · ${fmtTime(it.ts)}</div><div>${esc(it.text)}</div>`);
    const a = el('div', { class: 'ia' });
    const go = el('button', { class: 'btn' }, '去群里看'); go.onclick = async () => { await selectGroup(it.gid); jumpTo(it.msg); };
    a.append(go);
    if (it.kind === 'proposal') { a.append(el('button', { class: 'btn primary', onclick: async () => { try { const j = await post(`/api/inbox/${it.id}/accept`); toast('已投递 ' + j.task); } catch (e) { toast(e.message); } } }, '同意投递')); a.append(el('button', { class: 'btn', onclick: () => post(`/api/inbox/${it.id}/resolve`) }, '忽略')); }
    else if (it.kind === 'chain_cap') {
      const cid = 'C' + it.data.chain;
      a.append(el('button', { class: 'btn primary', onclick: async () => { try { await post(`/api/chains/${cid}/extend`, { by: 1 }); toast(`${cid} 已加 1 轮`); } catch (e) { toast(e.message); } } }, '续 1 轮'));
      a.append(el('button', { class: 'btn danger', onclick: async () => { try { await post(`/api/chains/${cid}/stop`); toast(`${cid} 已停止`); } catch (e) { toast(e.message); } } }, '停'));
      a.append(el('button', { class: 'btn', onclick: () => post(`/api/inbox/${it.id}/resolve`) }, '让它收口'));
    }
    else if (['wake_fail', 'wake_unclaimed', 'watch_lost'].includes(it.kind)) {
      if (it.kind !== 'watch_lost') a.append(el('button', { class: 'btn primary', onclick: async () => { try { await post(`/api/tasks/${it.task}/wake`); toast('已重新唤起 ' + it.task); } catch (e) { toast(e.message); } } }, '重试唤起'));
      if (it.data?.copy) a.append(el('button', { class: 'btn', onclick: () => copy(it.data.copy, '已复制提醒，粘进它的窗口') }, '复制提醒'));
      if (it.data?.log) a.append(el('button', { class: 'btn', title: it.data.log, onclick: () => copy(it.data.log, '已复制日志路径') }, '日志路径'));
      a.append(el('button', { class: 'btn', onclick: () => post(`/api/inbox/${it.id}/ignore`) }, '忽略'));
    }
    else if (it.kind === 'undelivered') a.append(el('button', { class: 'btn primary', onclick: () => copy(it.copy, '已复制提醒，粘进它的窗口') }, '复制提醒'));
    else if (it.id.startsWith('I')) a.append(el('button', { class: 'btn', onclick: () => post(`/api/inbox/${it.id}/resolve`) }, '已处理'));
    c.append(a); box.append(c);
  }
  if (!S.inbox.length) box.append(el('div', { class: 'muted' }, '没有要你处理的事。'));
}

function updateNotifyBtn() { const b = $('#btnNotify'); if (!('Notification' in window)) { b.hidden = true; return; } const on = Notification.permission === 'granted'; b.textContent = on ? '🔔' : '🔕'; b.title = on ? '系统通知已开' : Notification.permission === 'denied' ? '系统通知被浏览器拦了（在浏览器设置里打开）' : '开启系统通知：新回复和待处理事项弹通知'; b.classList.toggle('on', on); b.disabled = Notification.permission !== 'default'; }

function autoGrow() { const t = $('#input'); if (!t) return; t.style.height = 'auto'; t.style.height = Math.min(t.scrollHeight + 2, Math.round((parseFloat(getComputedStyle(t).lineHeight) || 20) * 10 + 20)) + 'px'; }
$('#input').addEventListener('input', autoGrow);
setInterval(() => { const t = $('#input'); if (t && !t.value && t.style.height) t.style.height = ''; }, 1500);
$('#btnNotify').onclick = async () => { await Notification.requestPermission(); updateNotifyBtn(); };
function notifyOS(title, body) { try { if ('Notification' in window && Notification.permission === 'granted' && (document.hidden || !document.hasFocus())) new Notification(title, { body, icon: '/static/icon.svg' }); } catch {  } }

let refreshT = null; const softRefresh = () => { clearTimeout(refreshT); refreshT = setTimeout(() => loadState().catch(() => {}), 250); };
let inboxT = null; const softInbox = () => { clearTimeout(inboxT); inboxT = setTimeout(() => loadInbox(true).catch(() => {}), 300); };
function connect() {

  if (new URLSearchParams(location.search).get('app') === '1') sessionStorage.setItem('deskApp', '1');
  const es = new EventSource('/api/events' + (sessionStorage.getItem('deskApp') === '1' ? '?app=1' : ''));
  es.onmessage = e => {
    const ev = JSON.parse(e.data);
    if (ev.type === 'message') {
      const g = S.groups.find(x => x.gid === ev.gid);
      if (g && !ev.msg.hubQuiet && ev.msg.n >= g.lastMsg) { g.lastMsg = ev.msg.n; g.lastTs = ev.msg.ts; g.lastPreview = { sender: ev.msg.sender, kind: ev.msg.kind, text: ev.msg.recalled ? '（撤回了一条消息）' : String(ev.msg.text || '').replace(/\s+/g, ' ').slice(0, 40) }; }
      if (ev.gid === S.cur && (!ev.edited || S.msgs.some(m => m.n === ev.msg.n))) appendMessage(ev.msg);
      if (ev.msg.sender !== 'user' && !['system','hub'].includes(ev.msg.kind)) notifyOS(`${agentLabel(ev.msg.sender)} · ${g?.name || ''}`, ev.msg.text.slice(0, 120));
      renderGroups(); softInbox(); if (ev.gid === S.cur) softOverview();
    } else if (ev.type === 'task') { softRefresh(); softInbox(); if (ev.gid === S.cur) { refreshTaskChips().catch(() => {}); softOverview(); } }
    else if (ev.type === 'hub' && ev.gid === S.cur && (refreshTimeline(), !$('#pane-hub').hidden)) {
      clearTimeout(hubTimer); hubTimer = setTimeout(loadHubPanel, 180);
    }
    else if (ev.type === 'inbox') { softInbox(); softOverview(); }
    else if (ev.type === 'todos') refreshTodos(ev.gid);
    else if (ev.type === 'files') { if (!$('#pane-files').hidden) loadFiles(); }
    else softRefresh();
  };
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) markRead(); });

setInterval(() => { loadState().catch(() => {}); loadInbox(true).catch(() => {}); }, 30000);

$('#btnReload').onclick = () => location.reload();
document.addEventListener('keydown', e => { if (e.key === 'F5' || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'r')) { e.preventDefault(); location.reload(); } });

let bootSeen = null;
async function checkBoot() {
  try {
    const j = await (await fetch('/api/ping', { cache: 'no-store' })).json();
    if (!j.boot) return;
    if (bootSeen === null) { bootSeen = j.boot; return; }
    if (j.boot !== bootSeen && !document.getElementById('reloadBar')) {
      const bar = el('div', { id: 'reloadBar', class: 'reload-bar' }, '服务已重启或更新，刷新一下才能用上新功能。');
      bar.append(el('button', { class: 'btn primary', onclick: () => location.reload() }, '立即刷新'));
      bar.append(el('button', { class: 'btn ghost', onclick: () => bar.remove() }, '稍后'));
      document.body.append(bar);
    }
  } catch {  }
}
checkBoot(); setInterval(checkBoot, 20000);
window.addEventListener('focus', checkBoot);

(async () => {
  updateNotifyBtn();
  try { await loadState(); } catch (e) { $('#emptyState').innerHTML = `<h2>连不上服务</h2><p>${esc(e.message)}</p>`; return; }
  loadTools().catch(() => {}); loadInbox().catch(() => {});
  connect();
  const last = ls.get('cur', null);
  if (last && S.groups.some(g => g.gid === last)) selectGroup(last); else loadFiles();
})();
