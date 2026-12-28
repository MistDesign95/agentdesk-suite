import fs from 'node:fs';
import path from 'node:path';
import { listCards, readCard, updateCard, config } from './store.mjs';
import { getSection } from './fm.mjs';
import { now, parseTime, short, fromRel, rel } from './util.mjs';
import { isUser, LIVE_V } from './schema.mjs';

export const PROGRESS = '进度';
export const PROGRESS_TYPES = ['W', 'R'];
const REC_RE = /^- (\d{4}-\d{2}-\d{2} \d{2}:\d{2}) (\S+) (.*)$/;

export function nudgeConfig() {
  const c = (config() || {}).交班提醒 || {};
  return { 笔数: +c.笔数 > 0 ? +c.笔数 : 8, 分钟: +c.分钟 > 0 ? +c.分钟 : 90, 回看小时: +c.回看小时 > 0 ? +c.回看小时 : 12 };
}

export function records(c) {
  const out = [];
  for (const line of (getSection(c.body, '记录') || '').split('\n')) {
    const m = line.match(REC_RE); if (m) out.push({ t: parseTime(m[1]), time: m[1], by: m[2], text: m[3] });
  }
  return out;
}
const hasNext = c => /下一步/.test(getSection(c.body, '遗留') || '');

export function lastHandoff(cards, by) {
  let last = 0;
  for (const c of cards) {
    if (c.type === 'H' && c.fields.执行人 === by) last = Math.max(last, parseTime(c.fields.创建));
    if (c.type === 'V' && hasNext(c) && records(c).some(r => r.by === by && r.text === '新建')) last = Math.max(last, parseTime(c.fields.创建));
    if (PROGRESS_TYPES.includes(c.type)) for (const r of records(c)) if (r.by === by && /^(改了「进度」|补充（进度）)/.test(r.text)) last = Math.max(last, r.t);
  }
  return last;
}

export function handoffNudge(p, by, { at = Date.now(), cards = null } = {}) {
  if (!by || isUser(by) || ['扫描', '看板', '工具'].includes(by)) return null;
  const cfg = nudgeConfig();
  const all = cards || listCards(p);
  const last = lastHandoff(all, by);
  const from = Math.max(last, at - cfg.回看小时 * 3600000);
  const ws = [];
  for (const c of all) for (const r of records(c)) if (r.by === by && r.t > from) ws.push(r);
  if (!ws.length) return null;
  const first = Math.min(...ws.map(r => r.t));
  const mins = Math.round((at - first) / 60000);
  if (ws.length < cfg.笔数 && !(mins >= cfg.分钟 && ws.length >= 3)) return null;
  const span = mins >= 60 ? `${Math.floor(mins / 60)} 小时${mins % 60 ? ` ${mins % 60} 分` : ''}` : `${mins} 分钟`;
  const head = last ? `上次留「下一步」是 ${short(now(new Date(last)))}，之后` : '在这个项目还没留过「下一步」，最近';
  return `⏰ 交班提醒：${by} ${head}在台账里已经记了 ${ws.length} 笔${mins >= 5 ? `，最早一笔是 ${span}前` : ''}。现在留一下下一步，接班的人才接得上：` +
    `刚出了版本就在 hub new V 里写 --下一步；没有版本就 hub next <工作包或需求> --做到 "…" --下一步 "…" -p … --by ${by}。` +
    `有进程还在跑、改了没登记的脚本、或要换人 / 换软件接手，才写交班卡 hub handoff。`;
}

export function progressText({ 做到 = '', 下一步 = '', 续接 = '' }, by, at = new Date()) {
  const lines = [`更新：${now(at)} ${by}`];
  if (做到) lines.push(`做到：${String(做到).trim()}`);
  lines.push(`下一步：${String(下一步).trim()}`);
  if (续接) lines.push(`续接文档：${String(续接).trim()}`);
  return lines.join('\n');
}

export function parseProgress(text) {
  const t = String(text || ''); if (!t.trim()) return null;
  const get = k => { const m = t.match(new RegExp(`^${k}：(.*)$`, 'm')); return m ? m[1].trim() : ''; };
  const up = t.match(/^更新：(\d{4}-\d{2}-\d{2} \d{2}:\d{2})\s*(\S*)/m);
  return { 时间: up ? up[1] : '', 谁: up ? up[2] : '', 做到: get('做到'), 下一步: get('下一步'), 续接: get('续接文档') };
}

export function resolveDoc(p, doc) {
  const s = String(doc || '').trim().replace(/^["']|["']$/g, ''); if (!s) return null;
  const drive = /^[A-Za-z]:[\\/]/.test(s);
  const abs = path.isAbsolute(s) || drive ? s : fromRel(p.root, s);
  const win = process.platform === 'win32'; const norm = x => win ? path.resolve(x).toLowerCase() : path.resolve(x);
  const inside = drive && !win ? false : norm(abs).startsWith(norm(p.root) + path.sep);
  return { 相对: inside ? rel(p.root, abs) : s, 绝对: abs, 在项目外: !inside };
}

export function writeProgress(p, id, { 做到 = '', 下一步 = '', 续接 = '' } = {}, by) {
  const c = readCard(p, id);
  if (!PROGRESS_TYPES.includes(c.type)) throw new Error(`进度写在工作包（W）或需求（R）上；${id} 是${c.type === 'L' ? '执行线，写在这条线上正在做的工作包或需求上' : c.type === 'V' ? '版本卡：版本的下一步在登记时写 --下一步（已经登记了就 hub set ' + id + ' 遗留="…\\n下一步：…"）' : '别的卡'}`);
  if (!String(下一步 || '').trim()) throw new Error('轻交班至少写 --下一步（接班的人第一件该做什么）');
  const warnings = [];
  let doc = null;
  if (续接) {
    doc = resolveDoc(p, 续接);
    if (doc.在项目外) warnings.push(`续接文档在项目外（${doc.相对}）：接班的人和看板都不一定看得到。续接文档只留一份，放进项目的 _hub/脚本/<需求>/ 里，别在外面另存一份再复制`);
    else if (!fs.existsSync(doc.绝对)) warnings.push(`找不到续接文档 ${doc.相对}`);
  }
  const r = updateCard(p, id, { sections: { [PROGRESS]: progressText({ 做到, 下一步, 续接: doc ? doc.相对 : '' }, by) } }, by);
  return { card: r.card, warnings: [...warnings, ...r.warnings] };
}

export function progressForBrief(p, text) {
  const pr = parseProgress(text); if (!pr) return '';
  let out = String(text).trim();
  if (pr.续接) {
    const d = resolveDoc(p, pr.续接);
    let st = null; try { st = fs.statSync(d.绝对); } catch {}
    const info = st
      ? `（现在 ${short(now(st.mtime))} 更新、${Math.max(1, Math.round(st.size / 1024))} KB；最新的写在最上面，只读开头一段${st.mtimeMs > parseTime(pr.时间) + 5 * 60000 ? '。⚠ 它比这条进度新，先读它最上面一段' : ''}）`
      : '（现在找不到这个文件）';
    out = out.replace(/^(续接文档：.*)$/m, `$1${info}`);
  }
  return out;
}

export function latestVersion(cards, { line = '', scope = [], by = '' } = {}) {
  const vs = cards.filter(c => c.type === 'V' && LIVE_V.includes(c.fields.状态))
    .sort((a, b) => String(b.fields.创建).localeCompare(String(a.fields.创建)) || b.id.localeCompare(a.id));

  const mine = v => [].concat(v.fields.解决 || []).some(r => scope.includes(r)) || (by && v.fields.执行人 === by && (!line || v.fields.线 === line));
  if (scope.length || by) { const hit = vs.find(mine); if (hit) return hit; }
  return line ? vs.find(v => v.fields.线 === line) || null : vs[0] || null;
}
