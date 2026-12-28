import fs from 'node:fs';
import path from 'node:path';
import * as S from './store.mjs';
import { USER, isUser, FB_TODO, FB_USER_ONLY, FB_REL, FB_TID, PRODUCTION_DONE } from './schema.mjs';
import { readJSON, writeJSON, ensureDir, exists, now, withLock, rel, fromRel, fmtSize, splitList, parseTime } from './util.mjs';
import { logEvent } from './history.mjs';
import { getSection } from './fm.mjs';

export const FB_DIR = '项目反馈';
export const FB_NAME = '项目反馈待办';
const RID = /^F\d{3,}$/;
const URL_RE = /https?:\/\/[^\s<>"'，。；、）)】」]+/g;
const IMG = /\.(png|jpe?g|gif|webp|bmp)$/i;
const VID = /\.(mp4|mov|m4v|webm|mkv|avi)$/i;

export const fbDir = p => path.join(p.hub, FB_DIR);
const dataFile = (p, id) => path.join(fbDir(p), `${id}.json`);
const lockOf = p => path.join(p.state, 'fb.lock');
const pad = (n, w = 2) => String(n).padStart(w, '0');
const clip = (s, n) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
export const kindOf = r => (IMG.test(r) ? '图' : VID.test(r) ? '视频' : '文件');

function needRound(id) {
  const r = String(id || '').trim().toUpperCase();
  if (!RID.test(r)) throw new Error(`轮的编号不对：${id}（应像 F003）`);
  return r;
}
function needTodo(tid) {
  const m = String(tid || '').trim().toUpperCase().match(FB_TID);
  if (!m) throw new Error(`待办编号不对：${tid}（应像 F003-2）`);
  return { rid: m[1], tid: `${m[1]}-${m[2]}` };
}

export function listRounds(p) { return S.listCards(p, { type: 'F' }); }
export function currentRound(p) { const rs = listRounds(p); return rs[rs.length - 1] || null; }
export function readRound(p, id) {
  const d = readJSON(dataFile(p, id), null) || {};
  d.原话 ||= []; d.待办 ||= []; d.整理到 ||= 0; d.下一个 ||= d.待办.reduce((m, t) => Math.max(m, +String(t.id).split('-')[1] || 0), 0);
  return d;
}
const liveEntries = d => d.原话.filter(x => !x.撤回);

export function roundStatus(d) {
  const ws = liveEntries(d);
  if (!ws.length && !d.待办.length) return '空';
  if (ws.some(x => x.n > (d.整理到 || 0))) return '待整理';
  if (!d.待办.length) return ws.length ? '待整理' : '空';
  if (d.待办.every(t => ['完成', '不做', PRODUCTION_DONE].includes(t.状态))) return '全部完成';
  return '已整理';
}

function mutate(p, id, fn, { sync = true } = {}) {
  ensureDir(fbDir(p));
  const out = withLock(lockOf(p), () => { const d = readRound(p, id); const r = fn(d); writeJSON(dataFile(p, id), d); return r; });
  if (sync) syncCard(p, id);
  return out;
}

export function syncCard(p, id) {
  const d = readRound(p, id);
  const ws = d.原话;
  const last = ws.length ? ws[ws.length - 1].时间 : '';
  return S.setToolCard(p, id, {
    fields: { 状态: roundStatus(d), 最后: last },
    sections: { 原话: entriesText(p, d), 待办: todosText(p, id, d) },
  });
}

function entriesText(p, d) {
  if (!d.原话.length) return '';
  return d.原话.map(e => {
    if (e.撤回) return `原话 ${e.n}（已撤回）`;
    const head = [`原话 ${e.n}`, e.时间, e.渠道, e.谁].filter(Boolean).join('｜') + (e.by && !isUser(e.by) ? `（${e.by} 代记）` : '');
    const body = e.文字 ? e.文字.split('\n').map(l => `> ${l}`).join('\n') : '';
    const att = (e.附件 || []).length ? `附件：${e.附件.join('、')}` : '';
    const lk = (e.链接 || []).length ? `链接：${e.链接.join(' ')}` : '';
    const dest=(e.去向||[]).map(x=>[x.经由,x.包,x.影响].filter(Boolean).join(' → ')).join('；');
    return [head, body, att, lk, dest].filter(Boolean).join('\n');
  }).join('\n\n');
}

function todoLine(t) {
  const box = ['完成', PRODUCTION_DONE].includes(t.状态) ? '[x]' : t.状态 === '不做' ? '[-]' : '[ ]';
  const src = (t.出处 || []).length ? `（出处：原话 ${t.出处.join('、')}）` : '';
  const st = t.状态 === '待做' ? '' : `【${t.状态}】`;
  const sub = [];
  if (t.关系) sub.push(`${t.关系.类} ${t.关系.对象}`);
  if (t.建议) sub.push(`用户的修改建议：${t.建议.replace(/\n/g, ' ')}`);
  if ((t.版本 || []).length) sub.push(`改它的版本：${t.版本.join('、')}`);
  if (t.需求) sub.push(`已转成需求 ${t.需求}`);
  if (t.说明) sub.push(`说明：${t.说明.replace(/\n/g, ' ')}`);
  return `- ${box} ${t.id} ${st}${t.文字}${src}${sub.map(s => `\n  - ${s}`).join('')}`;
}
function todosText(p, id, d) { return d.待办.map(todoLine).join('\n'); }

export function linkEntry(p, id, n, wid, impact, via, by) {
  id=needRound(id);wid=String(wid||'').toUpperCase();impact=String(impact||'').trim();via=String(via||'').toUpperCase();
  if(!by || S.tryReadCard(p,wid)?.type!=='W' || !impact) throw new Error('须指定工作包、受影响范围或判项及记录人');
  if(via && !S.tryReadCard(p,via)) throw new Error('找不到中间卡 '+via);
  mutate(p,id,d=>{
    const e=liveEntries(d).find(e=>e.n===Number(n));if(!e) throw new Error('找不到有效的原话编号');
    const list=e.去向 ||= [], prior=list.find(x=>x.包===wid && x.经由===via);
    if(prior?.影响===impact) return;
    const link={包:wid,影响:impact,经由:via,记录人:by,时间:now()};
    if(prior) Object.assign(prior,link);else list.push(link);
  });
}
export function feedbackForPack(p,wid) {
  return listRounds(p).flatMap(r=>liveEntries(readRound(p,r.id)).flatMap(e=>(e.去向||[]).filter(x=>x.包===wid).map(x=>r.id+'#'+e.n+(x.经由?' → '+x.经由:'')+' → '+x.包+' · '+x.影响)));
}

export function newRound(p, { 标题 = '', by } = {}) {
  if (!by) throw new Error('要写明是谁（--by …）');
  const cur = currentRound(p);
  if (cur && roundStatus(readRound(p, cur.id)) === '空') return { card: cur, existed: true };
  const k = listRounds(p).length + 1;
  const c = S.createCard(p, 'F', { fields: { 标题: String(标题 || '').trim() || `第 ${k} 轮`, 开始: now(), 最后: '' }, by });
  ensureDir(fbDir(p)); writeJSON(dataFile(p, c.id), { 原话: [], 待办: [], 整理到: 0, 下一个: 0 });
  syncCard(p, c.id);
  logEvent(p, { 动作: '项目反馈开新一轮', 卡: c.id, by });
  return { card: S.readCard(p, c.id), existed: false };
}

function safeName(name) { return path.basename(String(name || 'file')).replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').slice(-120) || 'file'; }

export function reserveAttachment(p, id, n, name) {
  const dir = path.join(fbDir(p), id); ensureDir(dir);
  const base = `${pad(n)}-${safeName(name)}`;
  let dst = path.join(dir, base);
  for (let i = 2; exists(dst) || exists(dst + '.part'); i++) dst = path.join(dir, base.replace(/(\.[^.]+)?$/, `_${i}$1`));
  return dst;
}

export function commitAttachment(p, id, n, abs, by) {
  const r = rel(p.root, abs);
  mutate(p, id, d => { const e = d.原话.find(x => x.n === n); if (!e) throw new Error(`${id} 没有原话 ${n}`); e.附件 = [...new Set([...(e.附件 || []), r])]; });
  logEvent(p, { 动作: '项目反馈加附件', 卡: id, 原话: n, 文件: r, by });
  return r;
}

export function addEntry(p, { 轮 = '', 文字 = '', 渠道 = '', 谁 = '', 链接 = [], files = [], 新一轮 = false, 标题 = '', 待传 = 0, by } = {}) {
  if (!by) throw new Error('要写明是谁（--by …）');
  文字 = String(文字 || '').replace(/\r\n?/g, '\n').replace(/\s+$/, '').replace(/^\n+/, '');
  const links = [...new Set([...splitList(链接), ...(文字.match(URL_RE) || [])])];
  files = [].concat(files || []).filter(Boolean);
  for (const f of files) if (!exists(f)) throw new Error(`找不到文件：${f}`);
  if (!文字 && !files.length && !links.length && !待传) throw new Error('什么都没有：要写文字、附文件或贴链接');
  let id = 轮 ? needRound(轮) : '';
  if (id) S.readCard(p, id);
  if (新一轮) id = newRound(p, { 标题, by }).card.id;
  if (!id) id = (currentRound(p) || newRound(p, { by }).card).id;
  const n = mutate(p, id, d => {
    const n = d.原话.reduce((m, x) => Math.max(m, x.n), 0) + 1;
    d.原话.push({ n, 时间: now(), 渠道: String(渠道 || '').trim(), 谁: String(谁 || '').trim(), 文字, 附件: [], 链接: links, by });
    return n;
  }, { sync: false });
  const att = [];
  for (const f of files) {
    const dst = reserveAttachment(p, id, n, path.basename(f));
    if (fs.statSync(f).isDirectory()) fs.cpSync(f, dst, { recursive: true, preserveTimestamps: true }); else fs.copyFileSync(f, dst);
    att.push(rel(p.root, dst));
  }
  if (att.length) mutate(p, id, d => { const e = d.原话.find(x => x.n === n); e.附件 = att; }, { sync: false });
  syncCard(p, id);
  logEvent(p, { 动作: '记项目反馈', 卡: id, 原话: n, 附件: att.length, by });
  return { id, n, 附件: att, 链接: links };
}

export function withdrawEntry(p, id, n, by, { back = false } = {}) {
  id = needRound(id); n = +n;
  mutate(p, id, d => {
    const e = d.原话.find(x => x.n === n); if (!e) throw new Error(`${id} 没有原话 ${n}`);
    if (!back) { const used = d.待办.filter(t => (t.出处 || []).includes(n) && t.状态 !== '不做'); if (used.length) throw new Error(`原话 ${n} 已经整理进 ${used.map(t => t.id).join('、')}，先把那几条待办改掉或设为「不做」`); }
    if (back) delete e.撤回; else e.撤回 = `${now()} ${by}`;
  });
  logEvent(p, { 动作: back ? '恢复项目反馈原话' : '撤回项目反馈原话', 卡: id, 原话: n, by });
}

export function moveEntry(p, from, n, to, by) {
  from = needRound(from); to = needRound(to); n = +n;
  if (from === to) throw new Error('是同一轮');
  S.readCard(p, to);
  const moved = withLock(lockOf(p), () => {
    const a = readRound(p, from); const b = readRound(p, to);
    const i = a.原话.findIndex(x => x.n === n); if (i < 0) throw new Error(`${from} 没有原话 ${n}`);
    const used = a.待办.filter(t => (t.出处 || []).includes(n)); if (used.length) throw new Error(`原话 ${n} 已经整理进 ${used.map(t => t.id).join('、')}，不能挪；先把那几条待办改掉或删掉出处`);
    const e = a.原话.splice(i, 1)[0];
    const m = b.原话.reduce((k, x) => Math.max(k, x.n), 0) + 1;
    const att = [];
    for (const r of e.附件 || []) {
      const src = fromRel(p.root, r); if (!exists(src)) { att.push(r); continue; }
      const dst = reserveAttachment(p, to, m, path.basename(r).replace(/^\d+-/, ''));
      fs.renameSync(src, dst); att.push(rel(p.root, dst));
    }
    b.原话.push({ ...e, n: m, 附件: att, 挪来: `${from} 原话 ${n}（${now()} ${by}）` });
    b.原话.sort((x, y) => x.n - y.n);
    writeJSON(dataFile(p, to), b); writeJSON(dataFile(p, from), a);
    return m;
  });
  syncCard(p, from); syncCard(p, to);
  logEvent(p, { 动作: '挪项目反馈原话', 从: `${from}#${n}`, 到: `${to}#${moved}`, by });
  return { to, n: moved };
}

function allTodos(p) {
  const out = new Map();
  for (const c of listRounds(p)) for (const t of readRound(p, c.id).待办) out.set(t.id, { ...t, 轮: c.id });
  return out;
}
function parseRel(v, all, self) {
  if (!v) return null;
  if (typeof v === 'object') v = `${v.类}:${v.对象}`;
  const m = String(v).trim().match(/^(重复|推翻|细化)\s*[:：\s]?\s*(F\d{3,}-\d+)$/i);
  if (!m) throw new Error(`关系写法不对：${v}（写成 推翻:F002-3 / 重复:F001-2 / 细化:F002-1）`);
  const 对象 = m[2].toUpperCase();
  if (对象 === self) throw new Error('不能和自己有关系');
  if (all && !all.has(对象)) throw new Error(`没有这条待办：${对象}`);
  return { 类: m[1], 对象 };
}
function parseSrc(v, d) {
  const ns = [...new Set(String([].concat(v || []).join(',')).split(/[,，、\s]+/).map(s => s.replace(/^原话/, '')).filter(Boolean).map(Number))];
  for (const n of ns) { if (!Number.isInteger(n)) throw new Error(`出处要写原话编号（像 1,3）：${v}`); if (!d.原话.some(x => x.n === n && !x.撤回)) throw new Error(`这一轮没有原话 ${n}`); }
  return ns.sort((a, b) => a - b);
}

export function addTodos(p, id, items, by, { 整理完 = false } = {}) {
  if (!by) throw new Error('要写明是谁（--by …）');
  id = needRound(id); S.readCard(p, id);
  const all = allTodos(p);
  const ids = mutate(p, id, d => {
    const out = [];
    for (const it of items) {
      const 文字 = String(it.文字 || '').trim(); if (!文字) throw new Error('待办要写清楚要改什么');
      const tid = `${id}-${++d.下一个}`;
      d.待办.push({ id: tid, 文字, 出处: parseSrc(it.出处, d), 关系: parseRel(it.关系, all, tid), 建议: '', 状态: '待做', 版本: [], 需求: '', 说明: '', by, 建立: now(), 用户改过: isUser(by), 日志: [`${now()} ${by} 新建`] });
      out.push(tid);
    }
    if (整理完) d.整理到 = d.原话.reduce((m, x) => Math.max(m, x.n), 0);
    else advancePlanned(d);
    return out;
  });
  logEvent(p, { 动作: '整理项目反馈待办', 卡: id, 待办: ids, by });
  return ids;
}

function advancePlanned(d) {
  const used = new Set(d.待办.flatMap(t => t.出处 || []));
  const fresh = liveEntries(d).filter(x => x.n > (d.整理到 || 0));
  if (fresh.length && fresh.every(x => used.has(x.n))) d.整理到 = d.原话.reduce((m, x) => Math.max(m, x.n), 0);
}

export function markPlanned(p, id, by) {
  id = needRound(id);
  mutate(p, id, d => { d.整理到 = d.原话.reduce((m, x) => Math.max(m, x.n), 0); });
  logEvent(p, { 动作: '项目反馈标为已整理', 卡: id, by });
}

export function parsePlan(text) {
  const items = []; const warns = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    const l = raw.trim(); if (!/^([-*•]|\d+[.、)）])\s+/.test(l)) continue;
    const parts = l.replace(/^([-*•]|\d+[.、)）])\s+/, '').replace(/^\[[ xX-]\]\s*/, '').split(/\s*[|｜]\s*/);
    const it = { 文字: parts[0] };
    for (const x of parts.slice(1)) {
      let m;
      if ((m = x.match(/^出处\s*[:：]?\s*(.+)$/))) it.出处 = m[1];
      else if ((m = x.match(/^(重复|推翻|细化)\s*[:：]?\s*(F\d{3,}-\d+)$/i))) it.关系 = `${m[1]}:${m[2]}`;
      else if (x) { it.文字 += `｜${x}`; warns.push(`没认出「${x}」，并进了文字`); }
    }
    if (it.文字) items.push(it);
  }
  return { items, warns };
}

function editTodoIn(p, tid, fn) {
  const { rid } = needTodo(tid); tid = needTodo(tid).tid;
  return mutate(p, rid, d => { const t = d.待办.find(x => x.id === tid); if (!t) throw new Error(`没有这条待办：${tid}`); return fn(t, d); });
}

export function editTodo(p, tid, patch, by) {
  if (!by) throw new Error('要写明是谁（--by …）');
  const all = patch.关系 !== undefined ? allTodos(p) : null;
  const user = isUser(by);
  const r = editTodoIn(p, tid, (t, d) => {
    const ch = [];
    if (patch.建议 != null) {
      if (!user) throw new Error('「给 agent 的修改建议」只有用户写；你有不同看法就告诉用户');
      const v = String(patch.建议).trim(); if (v !== (t.建议 || '')) { t.建议 = v; ch.push('建议'); }
    }
    for (const k of ['文字', '出处', '关系']) {
      if (patch[k] === undefined) continue;
      if (!user && t.用户改过) throw new Error(`${t.id} 用户改过，agent 不改；有不同看法就告诉用户`);
      const v = k === '文字' ? String(patch[k]).trim() : k === '出处' ? parseSrc(patch[k], d) : parseRel(patch[k], all, t.id);
      if (k === '文字' && !v) throw new Error('待办要写清楚要改什么');
      if (JSON.stringify(v ?? null) !== JSON.stringify(t[k] ?? null)) { t[k] = v; ch.push(k); if (user) t.用户改过 = true; }
    }
    if (ch.length) (t.日志 ||= []).push(`${now()} ${by} 改 ${ch.join('、')}`);
    if (ch.includes('出处')) advancePlanned(d);
    return ch;
  });
  if (r.length) logEvent(p, { 动作: '改项目反馈待办', 待办: needTodo(tid).tid, 改: r, by });
  return r;
}

export function setTodoState(p, tid, 状态, by, { 版本 = [], 说明 = '' } = {}) {
  if (!by) throw new Error('要写明是谁（--by …）');
  if (!FB_TODO.includes(状态)) throw new Error(`状态只能是：${FB_TODO.join(' / ')}`);
  if (状态 === PRODUCTION_DONE) throw new Error('制作完成由版本和检查记录自动判定');
  if (!isUser(by) && FB_USER_ONLY.includes(状态)) throw new Error(`「${状态}」只有用户能定；做完了用 hub fb done 标「改好了」，等用户在看板上勾`);
  const vs = splitList(版本).map(v => String(v).toUpperCase());
  const r = editTodoIn(p, tid, t => {
    const old = t.状态;
    if (!isUser(by) && old === '完成') throw new Error(`${t.id} 用户已经勾了完成；要重做先告诉用户`);
    t.状态 = 状态; t.版本 = [...new Set([...(t.版本 || []), ...vs])];
    delete t.制作版本;
    if (说明) t.说明 = String(说明).trim();
    (t.日志 ||= []).push(`${now()} ${by} ${old}→${状态}${vs.length ? `（${vs.join('、')}）` : ''}${说明 ? `：${clip(说明, 60)}` : ''}`);
    return { old, 状态 };
  });
  logEvent(p, { 动作: '项目反馈待办状态', 待办: needTodo(tid).tid, 从: r.old, 到: 状态, 版本: vs, by });
  return r;
}

export function fixedByVersion(p, tids, vid, by) {
  const done = []; const warns = [];
  for (const x of [].concat(tids || [])) {
    if (!FB_TID.test(String(x).toUpperCase())) continue;
    try {
      const tid = needTodo(x).tid;
      editTodoIn(p, tid, t => {
        const old = t.状态;
        t.版本 = [...new Set([...(t.版本 || []), vid])];
        if (old === '待做') t.状态 = '改好了';
        (t.日志 ||= []).push(`${now()} ${by} ${vid} 改了它${old === '待做' ? '（待做→改好了）' : ''}`);
      });
      done.push(tid);
    } catch (e) { warns.push(`${x}：${e.message}`); }
  }
  if (done.length) logEvent(p, { 动作: '版本改了项目反馈待办', 版本: vid, 待办: done, by });
  return { done, warns };
}

export function setProductionTodo(p, tid, vid, close) {
  const { rid } = needTodo(tid);
  if (!readRound(p, rid).待办.some(t => t.id === tid)) return false;
  return editTodoIn(p, tid, t => {
    if (close ? t.状态 !== '改好了' || t.版本?.at(-1) !== vid : t.状态 !== PRODUCTION_DONE || t.制作版本 !== vid) return false;
    t.状态 = close ? PRODUCTION_DONE : '待做';
    if (close) t.制作版本 = vid;
    else delete t.制作版本;
    (t.日志 ||= []).push(`${now()} 工具 ${vid} ${close ? '制作关单' : '按甲方反馈重开'}`);
    return true;
  });
}

export function todoToRequirement(p, tid, by, { 线 = '' } = {}) {
  const { rid } = needTodo(tid); tid = needTodo(tid).tid;
  const d = readRound(p, rid); const t = d.待办.find(x => x.id === tid); if (!t) throw new Error(`没有这条待办：${tid}`);
  if (t.需求) throw new Error(`${tid} 已经转成 ${t.需求}`);
  const quotes = (t.出处 || []).map(n => d.原话.find(x => x.n === n)).filter(Boolean).map(e => `- 原话 ${e.n}（${e.时间}${e.渠道 ? ' ' + e.渠道 : ''}${e.谁 ? ' ' + e.谁 : ''}）：${clip(e.文字, 200)}${(e.附件 || []).length ? `（附件：${e.附件.join('、')}）` : ''}`);
  const 说明 = [`来自项目反馈待办 ${tid}（${rid}）。`, ...quotes, t.建议 ? `用户的修改建议：${t.建议}` : ''].filter(Boolean).join('\n');
  const fields = { 标题: t.文字, 来源: `${tid}` };
  if (线) fields.线 = S.resolveLine(p, 线);
  const c = S.createCard(p, 'R', { fields, sections: { 说明 }, by });
  editTodoIn(p, tid, x => { x.需求 = c.id; (x.日志 ||= []).push(`${now()} ${by} 转成需求 ${c.id}`); });
  logEvent(p, { 动作: '项目反馈待办转需求', 待办: tid, 需求: c.id, by });
  return c;
}

function backlinks(p) {
  const out = {};
  for (const [id, t] of allTodos(p)) if (t.关系) (out[t.关系.对象] ||= []).push({ id, 类: t.关系.类 });
  return out;
}

export function fbOverview(p) {
  const rounds = listRounds(p).map(c => {
    const d = readRound(p, c.id); const cnt = { 待做: 0, 改好了: 0, 完成: 0, 不做: 0, [PRODUCTION_DONE]: 0 };
    for (const t of d.待办) cnt[t.状态] = (cnt[t.状态] || 0) + 1;
    return { id: c.id, 标题: c.fields.标题, 状态: roundStatus(d), 开始: c.fields.开始, 最后: d.原话.length ? d.原话[d.原话.length - 1].时间 : '', 原话: liveEntries(d).length, 待办: cnt, 新原话: liveEntries(d).filter(x => x.n > d.整理到).length,
      待你看: d.待办.filter(t => t.状态 === '改好了').map(t => ({ id: t.id, 文字: t.文字, 版本: t.版本 || [] })),
      没完成: d.待办.filter(t => ['待做', '改好了'].includes(t.状态)).map(t => ({ id: t.id, 文字: t.文字, 状态: t.状态 })) };
  });
  const sum = k => rounds.reduce((n, r) => n + (r.待办[k] || 0), 0);
  return {
    rounds, 当前: rounds.length ? rounds[rounds.length - 1].id : '',
    没完成: sum('待做') + sum('改好了'), 待做: sum('待做'), 改好了: sum('改好了'),
    待整理: rounds.filter(r => r.状态 === '待整理').map(r => r.id),
    待你看: rounds.flatMap(r => r.待你看),
  };
}

export function fbRoundView(p, id) {
  id = needRound(id);
  const c = S.readCard(p, id); const d = readRound(p, id); const bl = backlinks(p);
  const ent = d.原话.map(e => ({ ...e, 附件: (e.附件 || []).map(r => { let size = 0; try { size = fs.statSync(fromRel(p.root, r)).size; } catch {} return { rel: r, name: path.basename(r).replace(/^\d+-/, ''), kind: kindOf(r), size, 有: exists(fromRel(p.root, r)) }; }), 新: e.n > d.整理到 }));
  return { id, 标题: c.fields.标题, 说明: getSection(c.body, '说明'), 状态: roundStatus(d), 开始: c.fields.开始, 整理到: d.整理到, 原话: ent, 待办: d.待办.map(t => ({ ...t, 被: bl[t.id] || [] })) };
}

function projName(p) { try { return S.readProjectCard(p).fields.名称 || p.name; } catch { return p.name; } }
const absOf = (p, r) => fromRel(p.root, r);

function quoteBlock(p, d, rid, ns) {
  return ns.map(n => d.原话.find(x => x.n === n)).filter(Boolean).map(e => {
    const head = `${rid} 原话 ${e.n}（${[e.时间, e.渠道, e.谁].filter(Boolean).join(' · ')}）`;
    const txt = e.文字 ? `「${e.文字.length > 400 ? e.文字.slice(0, 399) + '…（全文：hub fb list ' + rid + '）' : e.文字}」` : '（没有文字）';
    const att = (e.附件 || []).map(r => `  ${kindOf(r)}：${absOf(p, r)}`).join('\n');
    const lk = (e.链接 || []).length ? `  链接：${e.链接.join(' ')}` : '';
    return [head + '：' + txt, att, lk].filter(Boolean).join('\n');
  }).join('\n');
}

export function todoHandoff(p, tid, { header = true } = {}) {
  const { rid } = needTodo(tid); tid = needTodo(tid).tid;
  const d = readRound(p, rid); const t = d.待办.find(x => x.id === tid); if (!t) throw new Error(`没有这条待办：${tid}`);
  const all = allTodos(p); const bl = backlinks(p)[tid] || [];
  const out = [];
  if (header) out.push(`项目「${projName(p)}」（${p.root}）的项目反馈待办，交给你改：`);
  out.push(`${tid}：${t.文字}${t.状态 !== '待做' ? `（现在：${t.状态}${(t.版本 || []).length ? '，' + t.版本.join('、') : ''}）` : ''}`);
  if ((t.出处 || []).length) out.push('甲方原话：\n' + quoteBlock(p, d, rid, t.出处));
  if (t.关系) { const o = all.get(t.关系.对象); out.push(`和以前的关系：${t.关系.类} ${t.关系.对象}${o ? `（「${clip(o.文字, 40)}」，${o.状态}）` : ''}`); }
  if (bl.length) out.push(`后来的反馈：${bl.map(x => `被 ${x.id} ${x.类}`).join('；')}——先看那几条，别照旧的改`);
  out.push(t.建议 ? `用户给你的修改建议：${t.建议}` : '用户没写修改建议：按甲方原意改，拿不准先问用户。');
  if (t.需求) out.push(`这条已经转成需求 ${t.需求}，按需求卡走。`);
  if (header) out.push(`开工前：hub brief -p "${p.name}"（项目现状、规矩）；动软件前先 hub occupy。\n做完：登记版本时写 --解决 ${tid}（会自动标「改好了」）；没出版本就 hub fb done ${tid} --说明 "改了什么" -p "${p.name}" --by 你的名字。只能标「改好了」，勾完成由用户来。`);
  return out.join('\n');
}

export function roundHandoff(p, id) {
  id = needRound(id); const d = readRound(p, id);
  const open = d.待办.filter(t => t.状态 === '待做');
  if (!open.length) throw new Error(`${id} 没有待做的待办`);
  return [`项目「${projName(p)}」（${p.root}）的项目反馈待办 ${id}，下面 ${open.length} 条交给你改：`, '', ...open.map(t => todoHandoff(p, t.id, { header: false }) + '\n'),
    `开工前：hub brief -p "${p.name}"；动软件前先 hub occupy。\n做完：登记版本时写 --解决 ${open.map(t => t.id).join(',')}（会自动标「改好了」）；没出版本就逐条 hub fb done <编号> --说明 "改了什么" -p "${p.name}" --by 你的名字。只能标「改好了」，勾完成由用户来。`].join('\n');
}

export function planInstruction(p, id, toolDir = '') {
  id = needRound(id); const d = readRound(p, id); const c = S.readCard(p, id);
  const fresh = liveEntries(d).filter(x => x.n > d.整理到).map(x => x.n);
  const doc = toolDir ? path.join(toolDir, 'PROTOCOL-项目反馈.md') : 'PROTOCOL-项目反馈.md';
  return `项目「${projName(p)}」的项目反馈待办 ${id}（${c.fields.标题}，${String(c.fields.开始 || '').slice(5, 16)} 起）有 ${fresh.length} 条原话还没整理成待办${fresh.length ? `（原话 ${fresh.join('、')}）` : ''}。先读 ${doc}，然后：
1. hub fb list ${id} -p "${p.name}" 看原话、截图和视频的完整路径、链接；截图要打开看，视频看用户写的时间点，没写就抽几帧看；云文档链接打不开就说一声，别猜内容。
2. hub fb list -p "${p.name}" 看以前几轮的待办：这次是重复提的、推翻以前的、还是细化以前的，都标出来。
3. 写一份清单，每行一条：「- 要改什么 | 出处 1,3 | 推翻 F002-3」（一句话写清，按甲方原意，不加料；一条原话里有几件事就拆成几条）。
4. hub fb plan ${id} --文件 <清单> -p "${p.name}" --by 你的名字。
只整理，不开工改。整理完告诉我有几条、哪些和以前的冲突，我在看板「${FB_NAME}」里看、写修改建议。`;
}

export function addInstruction(p, toolDir = '') {
  const cur = currentRound(p);
  const doc = toolDir ? path.join(toolDir, 'PROTOCOL-项目反馈.md') : 'PROTOCOL-项目反馈.md';
  return `把我接下来给你的甲方反馈原样记进项目「${projName(p)}」的${FB_NAME}（${cur ? `当前这一轮 ${cur.id}` : '还没有轮，会自动开第 1 轮'}）。规则在 ${doc}：
- 文字长就先存成一个 txt：hub fb add --文字文件 <txt> [--渠道 微信] [--谁 …] -p "${p.name}" --by 你的名字；短的用 --文字 "…"
- 截图、视频、文档写在后面一起记：hub fb add <文件>… --文字 "…"（会复制进项目，原文件不动）；云文档贴链接 --链接 <网址>
- 一次记一条，原话不改写、不整理；我没说开新一轮就记进当前这一轮（我说了再加 --新一轮）。`;
}

const days = (a, b) => { const x = parseTime(a), y = parseTime(b); return x && y ? Math.round((y - x) / 86400000 * 10) / 10 : null; };

export function fbStats(p) {
  const rounds = listRounds(p).map(c => ({ c, d: readRound(p, c.id) }));
  const all = allTodos(p);
  const rel3 = { 重复: [], 推翻: [], 细化: [] };
  for (const [, t] of all) if (t.关系 && rel3[t.关系.类]) rel3[t.关系.类].push(t);

  const chains = [];
  for (const [id, t] of all) {
    if (!t.关系 || [...all.values()].some(x => x.关系 && x.关系.对象 === id)) continue;
    const chain = [{ id, 文字: t.文字, 类: t.关系.类 }]; let cur = t; const seen = new Set([id]);
    while (cur && cur.关系 && !seen.has(cur.关系.对象)) { const o = all.get(cur.关系.对象); seen.add(cur.关系.对象); if (!o) break; chain.unshift({ id: o.id, 文字: o.文字, 类: o.关系 ? o.关系.类 : '' }); cur = o; }
    chains.push(chain);
  }
  const rows = rounds.map(({ c, d }, i) => {
    const cnt = { 待做: 0, 改好了: 0, 完成: 0, 不做: 0, [PRODUCTION_DONE]: 0 }; for (const t of d.待办) cnt[t.状态]++;
    const prev = i ? rounds[i - 1].c.fields.开始 : '';
    return { id: c.id, 标题: c.fields.标题, 开始: c.fields.开始, 隔: prev ? days(prev, c.fields.开始) : null, 原话: liveEntries(d).length, 附件: liveEntries(d).reduce((n, e) => n + (e.附件 || []).length, 0), 待办: d.待办.length, ...cnt, 状态: roundStatus(d) };
  });
  const L = [];
  L.push(`# ${FB_NAME}统计：${projName(p)}`, `（${now()} 工具生成。写需求偏移总结时照着用：最初要什么 → 最后成了什么，哪几轮转了方向、为什么）`, '');
  L.push(`共 ${rows.length} 轮，${rows.reduce((n, r) => n + r.原话, 0)} 条原话，${all.size} 条待办（完成 ${rows.reduce((n, r) => n + r.完成, 0)}、不做 ${rows.reduce((n, r) => n + r.不做, 0)}、还没完成 ${rows.reduce((n, r) => n + r.待做 + r.改好了, 0)}）。重复提 ${rel3.重复.length} 条，推翻以前的 ${rel3.推翻.length} 条，细化以前的 ${rel3.细化.length} 条。`, '');
  L.push('## 每一轮');
  for (const r of rows) L.push(`- ${r.id} ${r.标题}｜${String(r.开始 || '').slice(0, 16)}${r.隔 != null ? `（距上一轮 ${r.隔} 天）` : ''}｜原话 ${r.原话} 条、附件 ${r.附件} 个｜待办 ${r.待办} 条：完成 ${r.完成}、不做 ${r.不做}、改好了待看 ${r.改好了}、待做 ${r.待做}｜${r.状态}`);
  if (chains.length) { L.push('', '## 变化链（同一件事前后怎么变的）'); for (const ch of chains) L.push(`- ${ch.map((x, i) => `${i ? `→（${x.类}）` : ''}${x.id}「${clip(x.文字, 30)}」`).join(' ')}`); }
  for (const k of ['推翻', '重复']) if (rel3[k].length) { L.push('', `## ${k === '推翻' ? '推翻了以前的' : '重复提的（以前提过、又提）'}`); for (const t of rel3[k]) { const o = all.get(t.关系.对象); L.push(`- ${t.id}「${clip(t.文字, 40)}」${k} ${t.关系.对象}「${o ? clip(o.文字, 40) : '?'}」（${o ? o.状态 : ''}）`); } }
  const drop = [...all.values()].filter(t => t.状态 === '不做');
  if (drop.length) { L.push('', '## 不做的'); for (const t of drop) L.push(`- ${t.id}「${clip(t.文字, 40)}」${t.说明 ? '：' + clip(t.说明, 60) : ''}`); }
  const open = [...all.values()].filter(t => ['待做', '改好了'].includes(t.状态));
  if (open.length) { L.push('', '## 还没完成的'); for (const t of open) L.push(`- ${t.id}「${clip(t.文字, 40)}」${t.状态}`); }
  const reqs = [...all.values()].filter(t => t.需求);
  if (reqs.length) { L.push('', '## 转成需求的'); for (const t of reqs) L.push(`- ${t.id} → ${t.需求}「${clip(t.文字, 40)}」`); }
  return { rows, 关系: { 重复: rel3.重复.length, 推翻: rel3.推翻.length, 细化: rel3.细化.length }, chains, text: L.join('\n') };
}

export function fbBriefLines(p) {
  const rs = listRounds(p); if (!rs.length) return [];
  const o = fbOverview(p); const out = [];
  const wait = o.rounds.filter(r => r.状态 === '待整理');
  const open = o.rounds.flatMap(r => r.没完成.filter(t => t.状态 === '待做'));
  const head = `${FB_NAME}（甲方反馈；规则 PROTOCOL-项目反馈.md）：${o.rounds.length} 轮，当前 ${o.当前}`;
  const bits = [];
  if (wait.length) bits.push(`待整理：${wait.map(r => `${r.id}（${r.新原话 || r.原话} 条原话）`).join('、')}——用户让你整理时再整理`);
  if (open.length) bits.push(`待做 ${open.length} 条：${open.slice(0, 6).map(t => `${t.id} ${clip(t.文字, 24)}`).join('｜')}${open.length > 6 ? '…' : ''}`);
  if (o.改好了) bits.push(`改好了等用户看 ${o.改好了} 条`);
  out.push(head + (bits.length ? '。' + bits.join('；') : '，没有待做的'));
  if (open.length) out.push(`做某一条前 hub fb show F00x-n 看原话、截图路径和用户的修改建议；做完登记版本时写 --解决 F00x-n。`);
  return out;
}
