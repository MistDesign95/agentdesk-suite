import fs from 'node:fs';
import path from 'node:path';
import { readJSON, writeJSON, readText, writeAtomic, withLock, now, splitList } from './util.mjs';
import { typeOf, isUser, SOFTWARE, EXP_KINDS, EXP_KIND_NOTE } from './schema.mjs';
import { tryReadCard, listCards } from './store.mjs';
import { sections } from './fm.mjs';

export { EXP_KINDS, EXP_KIND_NOTE };
const ALIAS = { 窍门: '好用', 技巧: '好用', 做法: '好用', 有用: '好用', 注意: '坑', 踩坑: '坑', 问题: '坑', 教训: '坑', 步骤: '流程', 套路: '流程', 方法: '流程' };
export function normKind(k) { const t = String(k || '').trim(); if (EXP_KINDS.includes(t)) return t; return ALIAS[t] || ''; }

const HEAD = `# 经验（随手记）

> 做的过程中随手记一句：好用的做法、踩过的坑、以后还会照着做的几步。项目收尾时 agent 从这里提炼 skill。
> 用 \`hub exp "内容" --类 坑 [--卡 V007] [--软件 AE] -p 项目 --by 你\` 加，或在看板「经验 · 收尾」里记。
> 手写也行：一条一行，照下面的格式，编号接着往下排。只有用户删条目；记错了就再记一条更正。
> 格式：- 编号 | 时间 | 谁 | 类（好用/坑/流程） | 卡（可空） | 软件（可空） | 内容

`;

export const expFile = p => path.join(p.hub, '经验.md');

function parseLine(l) {
  const m = l.match(/^-\s*(E\d+)\s*\|(.*)$/);
  if (!m) return null;
  const parts = m[2].split('|');
  if (parts.length < 6) return null;
  const [时间, by, 类, 卡, 软件, ...rest] = parts.map(x => x.trim());
  return { id: m[1], 时间, by, 类: normKind(类) || 类, 卡: splitList(卡 === '—' ? '' : 卡), 软件: splitList(软件 === '—' ? '' : 软件), 内容: rest.join('|').trim() };
}
export function listExp(p) {
  const t = readText(expFile(p), '') || '';
  return t.split(/\r?\n/).map(parseLine).filter(Boolean);
}
const fmt = e => `- ${e.id} | ${e.时间} | ${e.by} | ${e.类} | ${e.卡.join(',') || '—'} | ${e.软件.join(',') || '—'} | ${e.内容}`;

const pinsFile=p=>path.join(p.hub,'开工经验.json');
export function pinExperience(p,wid,items,by) {
  if(!by || tryReadCard(p,wid)?.type!=='W') throw new Error('须指定工作包及记录人');
  const ids=splitList(items).map(x=>x.toUpperCase()), known=new Set(listExp(p).map(e=>e.id));
  if(!ids.length || ids.some(id=>!known.has(id))) throw new Error('请指定本项目已有的经验编号');
  return withLock(p.lock,()=>{
    const pins=readJSON(pinsFile(p),{}) || {};
    pins[wid]=[...new Set([...(pins[wid]||[]),...ids])];writeJSON(pinsFile(p),pins);
    return pins[wid];
  });
}
export function startupExperience(p,w,focus=null) {
  const pins=(readJSON(pinsFile(p),{}) || {})[w.id] || [];
  const query=grams([w.fields.标题,...sections(w.body).filter(s=>['要做','完成标准'].includes(s.name)).map(s=>s.text)].join(' '));
  const scored=listExp(p).map(e=>({e,score:similar(query,grams(e.内容)),direct:e.卡.includes(w.id)||e.卡.includes(focus?.id)}));
  const chosen=scored.filter(x=>pins.includes(x.e.id)||x.direct);
  const extra=scored.filter(x=>!chosen.includes(x)&&x.score>=0.32).sort((a,b)=>b.score-a.score);
  return [...chosen,...extra.slice(0,Math.max(0,4-chosen.length))].map(x=>x.e);
}

export function addExp(p, { 内容, 类 = '好用', 卡 = [], 软件 = [] } = {}, by) {
  if (!by) throw new Error('要写明是谁（--by …）');
  const text = String(内容 || '').replace(/\r?\n+/g, ' / ').replace(/\s+/g, ' ').trim();
  if (!text) throw new Error('经验要写内容：一句话，什么做法好用 / 哪里踩坑 / 哪几步以后还会照着做');
  if (text.length > 600) throw new Error('一条经验最多 600 字。长的拆成几条，或者写进相关卡片的说明里');
  const kind = normKind(类);
  if (!kind) throw new Error(`「类」只能是：${EXP_KINDS.join(' / ')}`);
  const cards = splitList(卡).map(x => x.toUpperCase());
  const warnings = [];
  for (const id of cards) {
    if (!typeOf(id)) throw new Error(`卡片编号不对：${id}（应像 V007、H003、L01）`);
    if (!tryReadCard(p, id)) throw new Error(`没有这张卡：${id}`);
  }
  const sw = splitList(软件).map(x => SOFTWARE.find(s => s.toLowerCase() === x.toLowerCase()) || x);
  return withLock(p.lock, () => {
    const all = listExp(p);
    const n = all.reduce((m, e) => Math.max(m, +e.id.slice(1)), 0) + 1;
    const e = { id: `E${String(n).padStart(3, '0')}`, 时间: now(), by: String(by).replace(/\|/g, '/'), 类: kind, 卡: cards, 软件: sw, 内容: text };
    let t = readText(expFile(p), null);
    if (t == null || !t.trim()) t = HEAD;
    if (!t.endsWith('\n')) t += '\n';
    writeAtomic(expFile(p), t + fmt(e) + '\n');
    const same = all.find(x => similar(x.内容, text) >= 0.7);
    if (same) warnings.push(`和 ${same.id} 很像（${same.内容.slice(0, 30)}…），确认不是重复记`);
    return { entry: e, warnings };
  });
}

export function deleteExp(p, id, by) {
  if (!isUser(by)) throw new Error('经验只有用户能删。记错了就再记一条更正');
  return withLock(p.lock, () => {
    const t = readText(expFile(p), '') || '';
    const lines = t.split(/\r?\n/);
    const i = lines.findIndex(l => { const e = parseLine(l); return e && e.id === id; });
    if (i < 0) throw new Error(`没有这条经验：${id}`);
    const gone = parseLine(lines[i]);
    lines.splice(i, 1);
    writeAtomic(expFile(p), lines.join('\n'));
    return gone;
  });
}

export function handoffPits(p, cards = null) {
  const hs = (cards || listCards(p, { type: 'H' })).filter(c => c.type === 'H');
  const out = [];
  for (const h of hs) {
    const s = (sections(h.body || '').find(x => x.name === '坑') || {}).text || '';
    for (const raw of s.split(/\r?\n|；/)) {
      const t = raw.replace(/^[-*•\d.、\s]+/, '').trim();
      if (!t || /^（.*）$/.test(t) || /^(无|没有|暂无|—|-)$/.test(t)) continue;
      out.push({ id: h.id, 时间: h.fields.创建 || '', by: h.fields.执行人 || '', 线: h.fields.线 || '', 工作包: h.fields.工作包 || '', 内容: t });
    }
  }
  return out;
}

const STOP = new Set('的了是要在把被和与就也都很不还会能让用到上下里时后前再一个这那有没着过给对'.split(''));
export function grams(s) {
  const t = String(s || '').toLowerCase();
  const out = new Set();
  for (const w of t.match(/[a-z0-9]+/g) || []) if (w.length > 1 || /\d/.test(w)) out.add('w:' + w);
  for (const run of t.match(/[\u3400-\u9fff]+/g) || []) {
    for (let i = 0; i < run.length; i++) { if (!STOP.has(run[i])) out.add(run[i]); if (i < run.length - 1) out.add(run.slice(i, i + 2)); }
  }
  return out;
}

export function similar(a, b) {
  const A = a instanceof Set ? a : grams(a); const B = b instanceof Set ? b : grams(b);
  if (!A.size || !B.size) return 0;
  let n = 0; for (const x of A) if (B.has(x)) n++;
  return n < 3 ? 0 : n / Math.sqrt(A.size * B.size);
}
