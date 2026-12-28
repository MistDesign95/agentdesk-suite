'use strict';
/* 额度看板前端 · 无依赖。数据全部来自本机 /api/*，不直接读文件。 */

const $ = (s) => document.querySelector(s);
const API = ''; // 同源
const STATUS_TEXT = { ok: '正常', warn: '需注意', error: '取数失败', manual: '手动条目', mixed: '自动+手填', stale: '过期（久未更新）', unknown: '未取数' };
const state = { providers: [], meta: null, logTab: null, logDay: null, auto: true, timer: null, busy: false };

async function api(path, opts = {}) {
  const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
  const token = localStorage.getItem('quotaToken');
  if (token) headers['Authorization'] = `Bearer ${token}`;
  headers['x-quota-actor'] = 'web-ui';
  const r = await fetch(API + path, { ...opts, headers });
  const text = await r.text();
  let json; try { json = JSON.parse(text); } catch { json = { raw: text }; }
  if (!r.ok) throw new Error(json.error || `HTTP ${r.status}`);
  return json;
}

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function ago(iso) {
  if (!iso) return '—';
  const d = (Date.now() - Date.parse(iso)) / 1000;
  if (!Number.isFinite(d)) return '—';
  if (d < 60) return `${Math.round(d)} 秒前`;
  if (d < 3600) return `${Math.round(d / 60)} 分钟前`;
  if (d < 86400) return `${Math.round(d / 3600)} 小时前`;
  return `${Math.round(d / 86400)} 天前`;
}

function localTime(iso) {
  if (!iso) return '—';
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return String(iso);
  const d = new Date(t);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function fillClass(m) {
  if (m.fromManual) return 'manual';
  if (m.percent == null) return '';
  const v = m.percentBasis === 'used' ? m.percent : 100 - m.percent;
  return v >= 90 ? 'err' : v >= 70 ? 'warn' : '';
}

function meterHTML(m) {
  const basis = m.percentBasis === 'used' ? '已用' : '余量';
  const head = m.percent != null
    ? `<span>${esc(m.label)} <b>${m.percent}%</b> <span class="muted">（${basis}）</span></span>`
    : `<span>${esc(m.label)} <b>${esc(m.value ?? m.remaining ?? '—')}${esc(m.unit || '')}</b></span>`;
  // 有重置/到期时刻就显示它，并把"剩 N 天/小时"缀在后面（两者都有信息量，别二选一）
  const parts = [];
  if (m.resetAt) parts.push(`重置/到期 ${esc(localTime(m.resetAt))}`);
  if (m.remaining != null && m.unit) parts.push(`剩 ${esc(m.remaining)}${esc(m.unit)}`);
  const right = parts.length ? `<span title="${esc(m.resetAt || '')}">${parts.join(' · ')}</span>` : '<span></span>';
  const bar = m.percent != null ? `<div class="track"><div class="fill ${fillClass(m)}" style="width:${Math.max(1.5, m.percent)}%"></div></div>` : '';
  const detail = m.detail ? `<div class="detail">${esc(m.detail)}</div>` : '';
  return `<div class="meter"><div class="row">${head}${right}</div>${bar}${detail}</div>`;
}

function cardHTML(p) {
  const cls = STATUS_TEXT[p.status] ? p.status : 'unknown';
  const meters = (p.meters || []).length
    ? p.meters.map(meterHTML).join('')
    : `<div class="empty">还没有数值 —— 点下面的「手填」录入（余额 / 订阅到期都可以），或用 <code>node cli.mjs set ${esc(p.id)} …</code> 写入。${p.kind === 'auto' ? `若是自动服务一直取不到数，点「刷新」跑一次探针，再看「日志」里的错误原文。` : ''}</div>`;
  const kv = Object.entries(p.watched || {});
  const kvHTML = kv.length
    ? `<dl class="kv">${kv.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl>` : '';
  const note = p.note || p.error
    ? `<div class="note ${p.error || /⚠️/.test(p.note || '') ? 'warn' : ''}">${esc(p.note || '')}${p.error ? `<div class="err">${esc(p.error)}</div>` : ''}</div>` : '';
  const links = [p.officialUrl ? `<a href="${esc(p.officialUrl)}" target="_blank" rel="noreferrer">官网/额度页</a>` : '',
    p.planUrl ? `<a href="${esc(p.planUrl)}" target="_blank" rel="noreferrer">套餐/价格</a>` : ''].filter(Boolean).join(' · ');
  return `<div class="card" data-id="${esc(p.id)}">
    <div class="top">
      <div style="flex:1">
        <h2>${esc(p.name)}</h2>
        <div class="muted" style="font-size:12px">${esc(p.id)} · <span class="badge">${esc(p.category || '')}</span> <span class="badge">${esc(p.kind)}</span>${p.plan ? ` · ${esc(p.plan)}` : ''}${p.account ? ` · ${esc(p.account)}` : ''}</div>
      </div>
      <span class="pill s-${cls}">${STATUS_TEXT[cls]}</span>
    </div>
    <div class="meters">${meters}</div>
    ${kvHTML}
    ${note}
    <div class="muted" style="font-size:11.5px">来源 ${esc(p.source || '—')}${p.manualSource ? `（自动通道另有：${esc(p.manualSource)}）` : ''} · 数值更新 ${esc(ago(p.fetchedAt))}${p.stale ? `（⚠️ 超 ${esc(p.manualStaleHours ?? 24)}h）` : ''}${p.scanAt ? ` · 上次探针 ${esc(ago(p.scanAt))}${p.scanStatus && p.scanStatus !== 'ok' ? `（${esc(p.scanStatus)}）` : ''}` : ''}</div>
    <div class="acts">
      <button onclick="qbRefresh('${esc(p.id)}')" ${p.kind === 'manual' ? 'disabled title="手动服务没有探针"' : ''}>刷新</button>
      <button onclick="qbManual('${esc(p.id)}')">手填</button>
      <button onclick="qbLog('${esc(p.id)}')">日志</button>
      ${links ? `<span style="flex:1"></span><span style="align-self:center">${links}</span>` : ''}
    </div>
  </div>`;
}

function render() {
  $('#cards').innerHTML = state.providers.map(cardHTML).join('');
  const t = state.providers.reduce((a, p) => a + (p.status === 'error' ? 1 : 0), 0);
  $('#sub').textContent = `${state.providers.length} 个服务 · 更新于 ${localTime(state.meta?.now || new Date().toISOString())} · 今日 ${state.meta?.today || ''}` + (t ? ` · ${t} 个取数失败` : '');
  $('#footer').innerHTML = `quota-board · 数据目录 <code>${esc(state.meta?.dataDir || '')}</code> · 日志目录 <code>${esc(state.meta?.logDir || '')}</code>`
    + `<br>日志按服务分目录：<code>logs/&lt;服务id&gt;/&lt;日期&gt;.jsonl</code>；本工具自身的操作审计在 <code>logs/system/</code>，HTTP 访问在 <code>logs/http/</code>。`
    + `<br>token ${state.meta?.authRequired ? '已启用：写操作用 <code>Authorization: Bearer &lt;token&gt;</code>（本页存在浏览器 localStorage.quotaToken）' : '未设置（写操作不校验；要给别的程序用建议设置 QUOTA_BOARD_TOKEN）'}`;
}

async function load() {
  const j = await api('/api/providers');
  state.providers = j.providers || [];
  render();
  if (!state.logTab) { state.logTab = state.providers[0]?.id || null; renderLogTabs(); }
  await loadLog();
}

async function refreshOne(id) {
  const btn = document.querySelector(`.card[data-id="${id}"] button`);
  if (btn) { btn.disabled = true; btn.textContent = '取数中…'; }
  try {
    const j = await api('/api/snapshot', { method: 'POST', body: JSON.stringify({ id, actor: 'web-ui' }) });
    const r = j.results?.[0];
    if (r && r.status === 'error') alert(`${id} 取数失败：\n${r.error || r.note || ''}`);
  } catch (e) { alert(`刷新失败：${e.message}`); }
  await load();
}

async function refreshAll() {
  if (state.busy) return;
  state.busy = true;
  $('#btnRefresh').disabled = true; $('#btnRefresh').textContent = '取数中…';
  try { await api('/api/snapshot', { method: 'POST', body: JSON.stringify({ actor: 'web-ui' }) }); }
  catch (e) { alert(`刷新失败：${e.message}`); }
  await load();
  state.busy = false;
  $('#btnRefresh').disabled = false; $('#btnRefresh').textContent = '全部刷新';
}

function renderLogTabs() {
  const tabs = [...state.providers.map((p) => ({ id: p.id, label: p.name })), { id: 'system', label: '系统操作' }, { id: 'http', label: 'HTTP 访问' }];
  $('#logTabs').innerHTML = tabs.map((t) => `<button class="${t.id === state.logTab ? 'active' : ''}" onclick="qbLog('${t.id}')">${esc(t.label)}</button>`).join('');
}

async function loadLog() {
  if (!state.logTab) return;
  const q = new URLSearchParams({ limit: '200' });
  if (state.logDay) q.set('day', state.logDay);
  let j;
  try { j = await api(`/api/logs/${encodeURIComponent(state.logTab)}?${q}`); }
  catch (e) { $('#logBody').innerHTML = `<tr><td colspan="5" class="err">${esc(e.message)}</td></tr>`; return; }
  state.logDay = j.day || null;
  $('#logDay').innerHTML = (j.days || []).map((d) => `<option ${d === j.day ? 'selected' : ''}>${d}</option>`).join('') || '<option>无</option>';
  $('#logMeta').textContent = `logs/${state.logTab}/${j.day || '—'}.jsonl · 共 ${j.count || 0} 行（显示最近 ${(j.lines || []).length}）`;
  const rows = (j.lines || []).map((x) => {
    const M = (x.meters || []).map((m) => `${m.label}=${m.percent != null ? m.percent + '%' : (m.value ?? m.remaining ?? '—')}${m.unit || ''}`).join(' ');
    const body = [M, x.note, x.message, x.error, x.path ? `${x.method || ''} ${x.path}${x.query || ''} → ${x.status ?? ''} ${x.ms != null ? x.ms + 'ms' : ''}` : '', x.data ? String(x.data) : ''].filter(Boolean).join(' ｜ ');
    return `<tr><td class="mono">${esc(localTime(x.ts))}</td><td>${esc(x.event || '')}</td><td>${esc(x.status || x.level || '')}</td><td class="mono">${esc(x.actor || x.trigger || x.ua?.slice(0, 18) || '')}</td><td>${esc(body)}</td></tr>`;
  }).join('');
  $('#logBody').innerHTML = rows || '<tr><td colspan="5" class="empty">这天没有记录</td></tr>';
}

// ── 手填对话框 ──────────────────────────────────────────────
let manualId = null;

/** 订阅到期模板：days 天后到期；周期用来算百分比（月付 30 / 年付 365） */
function daysFromNow(n) {
  const d = new Date(Date.now() + n * 86400000);
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T00:00:00`;
}
function applyPreset(kind) {
  if (kind === 'monthly') { $('#fKey').value = 'subscription'; $('#fLabel').value = '订阅到期'; $('#fUnit').value = '天'; $('#fRemaining').value = 30; $('#fPeriod').value = 30; $('#fReset').value = daysFromNow(30); }
  else if (kind === 'yearly') { $('#fKey').value = 'subscription'; $('#fLabel').value = '订阅到期'; $('#fUnit').value = '天'; $('#fRemaining').value = 365; $('#fPeriod').value = 365; $('#fReset').value = daysFromNow(365); }
  else if (kind === 'balance') { $('#fKey').value = 'balance'; $('#fLabel').value = '账户余额'; $('#fUnit').value = '元'; $('#fRemaining').value = ''; $('#fPeriod').value = ''; $('#fPercent').value = ''; $('#fReset').value = ''; $('#fValue').value = ''; }
  $('#fDetail').value = $('#fDetail').value || '手动录入';
}
window.qbPreset = applyPreset;
function openManual(id) {
  manualId = id;
  const p = state.providers.find((x) => x.id === id);
  if (!p) return;
  const first = p.meters?.[0];
  $('#dlgTitle').textContent = `手填 / 覆盖：${p.name}`;
  $('#fKey').value = p.kind === 'manual' ? (first?.key || 'balance') : (first?.key || 'manual');
  $('#fLabel').value = first?.label || (p.kind === 'manual' ? '账户余额' : '手动覆盖');
  $('#fValue').value = first?.value ?? first?.remaining ?? '';
  $('#fUnit').value = first?.unit || '';
  $('#fRemaining').value = first?.remaining ?? '';
  $('#fPercent').value = first?.percent ?? '';
  $('#fPeriod').value = first?.periodDays ?? '';
  $('#fReset').value = (first?.resetAt || '').slice(0, 19);
  $('#fDetail').value = first?.detail || '';
  $('#fWatched').value = Object.entries(p.watched || {}).map(([k, v]) => `${k}=${v}`).join('\n');
  $('#fNote').value = '';
  $('#dlg').showModal();
}

async function saveManual() {
  const key = $('#fKey').value.trim() || 'manual';
  const meter = { label: $('#fLabel').value.trim() || key };
  const num = (v) => (v === '' ? undefined : Number(v));
  if (num($('#fValue').value) !== undefined) meter.value = num($('#fValue').value);
  if ($('#fUnit').value.trim()) meter.unit = $('#fUnit').value.trim();
  const remaining = num($('#fRemaining').value);
  const period = num($('#fPeriod').value);
  if (remaining !== undefined) meter.remaining = remaining;
  if (period !== undefined) meter.periodDays = period;
  if (num($('#fPercent').value) !== undefined) { meter.percent = num($('#fPercent').value); meter.percentBasis = 'stock'; }
  // 与 CLI 的 add-prepay 同口径：只剩"剩余量 + 周期"时自动算百分比；超出周期不给百分比（别硬凑成 100%）
  else if (remaining !== undefined && period !== undefined && period > 0 && remaining >= 0 && remaining <= period) {
    meter.percent = Math.round((remaining / period) * 100); meter.percentBasis = 'stock';
  }
  if ($('#fReset').value.trim()) meter.resetAt = $('#fReset').value.trim();
  if ($('#fDetail').value.trim()) meter.detail = $('#fDetail').value.trim();
  const watched = {};
  for (const line of $('#fWatched').value.split('\n')) {
    const i = line.indexOf('=');
    if (i > 0) watched[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  const body = { id: manualId, meters: { [key]: meter }, watched, actor: 'web-ui' };
  if ($('#fNote').value.trim()) body.note = $('#fNote').value.trim();
  try { await api('/api/set', { method: 'POST', body: JSON.stringify(body) }); }
  catch (e) { alert(`保存失败：${e.message}`); return; }
  $('#dlg').close();
  await load();
}

// ── 全局钩子（卡片内 onclick 用） ───────────────────────────
window.qbRefresh = refreshOne;
window.qbManual = openManual;
window.qbLog = async (id) => { state.logTab = id; state.logDay = null; renderLogTabs(); await loadLog(); document.querySelector('#logBody').closest('section').scrollIntoView({ behavior: 'smooth', block: 'start' }); };

function setAuto(on) {
  state.auto = on;
  $('#btnAuto').textContent = `自动 60s：${on ? '开' : '关'}`;
  if (state.timer) clearInterval(state.timer);
  if (on) state.timer = setInterval(() => load().catch(() => {}), 60000);
}

$('#btnRefresh').onclick = refreshAll;
$('#btnAuto').onclick = () => setAuto(!state.auto);
$('#logReload').onclick = () => loadLog();
$('#logDay').onchange = (e) => { state.logDay = e.target.value; loadLog(); };
$('#dlgCancel').onclick = () => $('#dlg').close();
$('#dlgSave').onclick = saveManual;

setAuto(true);
load().catch((e) => { $('#sub').textContent = `加载失败：${e.message}`; });
