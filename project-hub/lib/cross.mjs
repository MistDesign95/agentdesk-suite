import fs from 'node:fs';
import path from 'node:path';
import { collabRoot, isConfigured, openProject, projectAt, readProjectCard, listCards, skillsRoot, skillsRules } from './store.mjs';
import { readJSON, writeJSON, writeAtomic, ensureDir, exists, withLock, now, readText, parseTime } from './util.mjs';
import { normProjectStatus, PROJECT_EXT, softwareOfExt } from './schema.mjs';
import { listExp, handoffPits, similar, grams } from './exp.mjs';
import { deskPits } from './desk-link.mjs';
import { getSection } from './fm.mjs';
import { checkStatLines } from './check.mjs';
import { retroFiles, listCandidates, listCases, listSkills, listUmbrellas, destOf, DEST_NAME, scopeArg, sourceLines, skillSize, kb, skillRefs, CROSS_KINDS, CROSS_KIND_NOTE, labelLines } from './retro.mjs';

export const CROSS_DIR = '_跨项目总结';
const A = v => (Array.isArray(v) ? v : v ? [v] : []);
const cut = (s, n = 80) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
const safe = s => String(s || '').trim().replace(/[\\/:*?"<>|]/g, '_').replace(/^\.+/, '').slice(0, 60);

export function crossRoot() {
  if (!isConfigured()) throw new Error('这台电脑还没设置项目文件夹');
  return path.join(collabRoot(), CROSS_DIR);
}
const metaFile = dir => path.join(dir, '主题.json');

export function themeAt(name) {
  const dir = path.join(crossRoot(), safe(name));
  const m = readJSON(metaFile(dir), null);
  if (!m) {
    const all = listThemes().map(t => t.name);
    throw new Error(`没有跨项目总结主题「${name}」${all.length ? `。已有：${all.join('、')}` : '。先建一个：hub cross new <主题> --项目 A,B,C --by 你'}`);
  }
  const 项目 = A(m.项目).map(x => {
    const root = path.join(collabRoot(), x.文件夹);
    const q = projectAt(root); const has = exists(q.card);
    let 名称 = x.名称; let 状态 = '';
    if (has) { try { const pc = readProjectCard(q); 名称 = pc.fields.名称 || x.文件夹; 状态 = normProjectStatus(pc.fields.状态); } catch {} }
    return { ...x, 名称, root, 在: has, 状态 };
  });
  return { cross: true, name: path.basename(dir), 名称: m.名称 || path.basename(dir), 说明: m.说明 || '', root: dir, hub: dir, lock: path.join(dir, '.state', 'lock'), 项目, 轮次: A(m.轮次), 创建: m.创建 || '', meta: m };
}
function saveMeta(t, patch) { const m = { ...t.meta, ...patch }; writeJSON(metaFile(t.root), m); return m; }

const activeOf = t => t.项目.filter(x => !x.移出);

export function listThemes() {
  let dirs = []; try { dirs = fs.readdirSync(crossRoot(), { withFileTypes: true }).filter(e => e.isDirectory()); } catch {}
  const out = [];
  for (const e of dirs) {
    const m = readJSON(metaFile(path.join(crossRoot(), e.name)), null); if (!m) continue;
    let cands = []; try { cands = readJSON(path.join(crossRoot(), e.name, '候选.json'), {}).候选 || []; } catch {}
    const r = A(m.轮次);
    out.push({ name: e.name, 名称: m.名称 || e.name, 项目数: A(m.项目).filter(x => !x.移出).length, 轮次: r.length, 上次: r.length ? r[r.length - 1].时间 : '', 待选: cands.filter(c => c.状态 === '待勾选').length, 要写: cands.filter(c => c.状态 === '要').length });
  }
  return out.sort((a, b) => String(b.上次 || '').localeCompare(String(a.上次 || '')));
}

function resolveProjects(list) {
  const out = [];
  for (const n of A(list).flatMap(x => String(x).split(/[,，、]/)).map(s => s.trim()).filter(Boolean)) {
    const q = openProject(n);
    if (path.resolve(path.dirname(q.root)) !== path.resolve(collabRoot())) throw new Error(`「${n}」不在协作项目文件夹里（示例项目、通用素材库不能放进跨项目总结）`);
    out.push({ 文件夹: path.basename(q.root), 名称: readProjectCard(q).fields.名称 || path.basename(q.root) });
  }
  return out;
}

export function newTheme(名称, { 项目 = [], 说明 = '' } = {}, by) {
  if (!by) throw new Error('要写明是谁（--by …）');
  const name = safe(名称); if (!name) throw new Error('主题要有名字，比如：三维项目流程');
  const dir = path.join(crossRoot(), name);
  if (exists(metaFile(dir))) throw new Error(`已经有主题「${name}」了：加项目用 hub cross add "${name}" --项目 …`);
  const ps = resolveProjects(项目);
  if (ps.length < 2) throw new Error('跨项目总结至少放两个项目：--项目 A,B（项目名或文件夹名，逗号隔开）');
  const seen = new Set(); const items = [];
  for (const x of ps) { if (seen.has(x.文件夹)) continue; seen.add(x.文件夹); items.push({ 别名: `P${items.length + 1}`, ...x, 加入: now(), by }); }
  ensureDir(dir);
  writeJSON(metaFile(dir), { 名称: String(名称).trim(), 说明: String(说明 || '').trim(), 项目: items, 轮次: [], 创建: now(), by });
  return themeAt(name);
}

export function editTheme(name, { 加 = [], 减 = [], 说明 = null } = {}, by) {
  if (!by) throw new Error('要写明是谁（--by …）');
  const t = themeAt(name);
  return withLock(t.lock, () => {
    const items = t.meta.项目.map(x => ({ ...x }));
    const added = []; const removed = [];
    for (const x of resolveProjects(加)) {
      const old = items.find(y => y.文件夹 === x.文件夹);
      if (old) { if (old.移出) { delete old.移出; old.加入 = now(); added.push(old.别名); } continue; }
      const n = items.reduce((m, y) => Math.max(m, +String(y.别名).slice(1) || 0), 0) + 1;
      items.push({ 别名: `P${n}`, ...x, 加入: now(), by }); added.push(`P${n}`);
    }
    for (const n of A(减).flatMap(x => String(x).split(/[,，、]/)).map(s => s.trim()).filter(Boolean)) {
      const hit = items.find(y => y.别名 === n.toUpperCase() || y.文件夹 === n || y.名称 === n);
      if (!hit) throw new Error(`主题里没有「${n}」`);
      if (!hit.移出) { hit.移出 = now(); removed.push(hit.别名); }
    }
    if (items.filter(x => !x.移出).length < 2) throw new Error('跨项目总结至少留两个项目');
    saveMeta(t, { 项目: items, ...(说明 != null ? { 说明: String(说明).trim() } : {}) });
    return { added, removed, theme: themeAt(name) };
  });
}

function spanOf(cards, pc) {
  const ts = cards.map(c => c.fields.创建).concat(pc.fields.创建).filter(Boolean).sort();
  const last = cards.map(c => c.fields.更新).filter(Boolean).sort().pop() || '';
  const a = ts[0] || ''; const days = a && last ? Math.max(1, Math.round((parseTime(last) - parseTime(a)) / 86400000) + 1) : 0;
  return { 起: a.slice(0, 10), 止: last.slice(0, 10), 天: days };
}
function softwareOfV(v) {
  const s = new Set(A(v.fields.软件));
  for (const f of A(v.fields.文件)) { const e = (String(f).match(/\.[^./\\]+$/) || [''])[0].toLowerCase(); if (PROJECT_EXT.includes(e)) { const w = softwareOfExt(e); if (w) s.add(w); } }
  return [...s];
}

function retroGist(text, n = 700) {
  const t = String(text || '');
  const secs = t.split(/^## /m).slice(1).map(s => { const i = s.indexOf('\n'); return { h: s.slice(0, i).trim(), b: s.slice(i + 1).trim() }; });
  const key = secs.find(s => /下次|教训|改进|经验|该怎么|建议/.test(s.h));
  const body = key ? `「${key.h}」${key.b}` : t.replace(/^#.*$/m, '').replace(/^>.*$/gm, '').trim();
  return { 节: secs.map(s => s.h), 摘: cut(body, n) };
}

export function buildCross(name, by) {
  if (!by) throw new Error('要写明是谁（--by …）');
  const t = themeAt(name);
  const ps = activeOf(t).filter(x => x.在);
  const missing = activeOf(t).filter(x => !x.在);
  if (ps.length < 2) throw new Error(`主题「${t.名称}」里找得到的项目不到两个${missing.length ? `（找不到：${missing.map(x => x.文件夹).join('、')}）` : ''}`);

  const rounds = t.轮次.map(r => ({ ...r }));
  const today = now().slice(0, 10);
  let cur = rounds[rounds.length - 1]; let fresh = false;
  if (!cur || String(cur.时间).slice(0, 10) !== today) { cur = { n: rounds.length + 1 }; rounds.push(cur); fresh = true; }
  Object.assign(cur, { 时间: now(), by, 项目: ps.map(x => x.别名) });
  const prev = rounds.length > 1 ? rounds[rounds.length - 2] : null;
  const since = prev ? parseTime(prev.时间) : 0;
  const isNew = time => !!since && parseTime(time) > since;
  const newProj = new Set(prev ? ps.filter(x => !A(prev.项目).includes(x.别名)).map(x => x.别名) : []);
  const star = (time, alias) => (newProj.has(alias) || isNew(time) ? '★ ' : '');

  const data = ps.map(x => {
    const q = projectAt(x.root); const pc = readProjectCard(q); const cards = listCards(q);
    const of = ty => cards.filter(c => c.type === ty);
    return { x, q, pc, cards, of, exps: listExp(q), pits: handoffPits(q, cards), dpits: deskPits(q).pits, cands: listCandidates(q), cases: listCases(q), rf: retroFiles(q) };
  });
  const out = [];
  out.push(`# 跨项目总结素材：${t.名称}`, '');
  out.push(`> 工具 ${now()} 生成（第 ${cur.n} 轮，${by} 运行）。每轮重新生成，别手改；agent 写的是同一个文件夹里的 \`总结.md\`。规则见 PROTOCOL-收尾.md「跨项目总结」。`);
  if (t.说明) out.push(`> 主题说明：${t.说明}`);
  if (prev) out.push(`> 上一轮：第 ${prev.n} 轮 ${prev.时间}（${A(prev.项目).join('、')}）。**标 ★ 的是上一轮之后新增的**${newProj.size ? `；新加进来的项目：${[...newProj].join('、')}` : ''}。`);
  if (missing.length) out.push(`> 找不到的项目（改名或删了？）：${missing.map(x => `${x.别名} ${x.文件夹}`).join('、')}`);
  out.push('');

  out.push('## 1. 项目一览', '');
  for (const d of data) {
    const sp = spanOf(d.cards, d.pc); const V = d.of('V'); const R = d.of('R');
    const fin = V.filter(v => v.fields.状态 === '定稿').length;
    const rework = R.filter(r => /返工|重做|改回|再改|又/.test(r.fields.标题 || '')).length;
    const rt = exists(d.rf.复盘) ? `复盘 ${Math.round(fs.statSync(d.rf.复盘).size / 1024)} KB` : '没写复盘';
    out.push(`- **${d.x.别名} ${d.x.名称}**${newProj.has(d.x.别名) ? ' ★新加' : ''}（${d.x.状态 || '进行中'}｜${sp.起}～${sp.止}${sp.天 ? `，${sp.天} 天` : ''}${d.pc.fields.规格 ? `｜${d.pc.fields.规格}` : ''}）：线 ${d.of('L').filter(l => l.fields.状态 !== '已删除').length}、版本 ${V.length}（定稿 ${fin}）、需求 ${R.length}${rework ? `（标题里像返工的 ${rework}）` : ''}、经验 ${d.exps.length}、交班的坑 ${d.pits.length}、desk 软件坑 ${d.dpits.length}、候选 ${d.cands.length}、${rt}`);
    out.push(`  文件夹：${d.x.root}`);
  }
  out.push('');

  out.push('## 2. 管线对比（每个项目分了哪几条线、每条线用了什么软件、出了几版）', '');
  const swAll = {};
  for (const d of data) {
    const ls = d.of('L').filter(l => l.fields.状态 !== '已删除');
    const parts = ls.map(l => {
      const vs = d.of('V').filter(v => v.fields.线 === l.id);
      const sw = [...new Set(vs.flatMap(softwareOfV))];
      for (const w of sw) (swAll[w] ||= new Set()).add(d.x.别名);
      const up = A(l.fields.上游); const goal = cut((d.cards.find(c => c.id === l.id)?.body || '').match(/## 目标\n([^\n#]+)/)?.[1] || '', 40);
      return `${l.id} ${l.fields.名称}〔${sw.join('、') || '—'}｜${vs.length} 版${up.length ? `｜上游 ${up.join(',')}` : ''}〕${goal && !/^（/.test(goal) ? `：${goal}` : ''}`;
    });
    out.push(`- ${d.x.别名}：${parts.join(' → ') || '（没分线）'}`);
  }
  const sws = Object.entries(swAll).sort((a, b) => b[1].size - a[1].size);
  if (sws.length) out.push('', `软件出现在：${sws.map(([w, s]) => `${w}（${[...s].join(' ')}）`).join('；')}`);
  out.push('');

  out.push('## 3. 各项目自己的复盘（收尾时写的；这里只摘一段，全文按路径读）', '');
  for (const d of data) {
    if (!exists(d.rf.复盘)) { out.push(`- ${d.x.别名} ${d.x.名称}：还没写复盘（只能靠下面的经验和坑；需要的话先让那个项目跑一遍收尾）`); continue; }
    const st = fs.statSync(d.rf.复盘); const g = retroGist(readText(d.rf.复盘, ''));
    out.push(`- ${star(now(new Date(st.mtimeMs)), d.x.别名)}${d.x.别名} ${d.x.名称}：${d.rf.复盘}（${now(new Date(st.mtimeMs))} 更新｜小节：${g.节.join(' / ') || '—'}）`);
    out.push(`  > ${g.摘}`);
  }
  out.push('');

  out.push('## 4. 决定与改主意（路由 skill 的原料：碰上什么情况、选了哪条路、为什么；撤销的是改过主意的）', '');
  for (const d of data) {
    const ds = d.of('D'); const rs = d.of('R');
    out.push(`### ${d.x.别名} ${d.x.名称}`);
    const line = c => `${star(c.fields.创建 || c.fields.时间 || '', d.x.别名)}${d.x.别名}:${c.id}〔${c.fields.状态 || '有效'}${c.fields.线 ? '｜' + c.fields.线 : ''}〕${cut(c.fields.标题, 50)}${(() => { const t = cut(String(getSection(c.body || '', '内容') || '').replace(/（待写[^）]*）/g, ''), 90); return t ? `：${t}` : ''; })()}`;
    const rev = ds.filter(c => c.fields.状态 === '撤销'); const live = ds.filter(c => c.fields.状态 !== '撤销');
    if (!ds.length) out.push('- 没有决定卡（路由的依据去这个项目复盘的「哪里来回改」里找）');
    if (rev.length) { out.push(`- 改过主意的（撤销 ${rev.length}）：`); for (const c of rev.slice(-15)) out.push(`  - ${line(c)}`); }
    if (live.length) { out.push(`- 现在有效的（${live.length}）：`); for (const c of live.slice(-20)) out.push(`  - ${line(c)}`); }
    if (rs.length) out.push(`- 用户怎么说的（需求标题，最近 ${Math.min(rs.length, 20)} 条；写路由的「用户会怎么说」、补窄 skill 的触发词用）：${rs.slice(-20).map(r => `「${cut(r.fields.标题, 30)}」`).join(' ')}`);

    const lab = labelLines(d.of('V'), rs);
    if (lab.length) { out.push('- 用户的打分和归因：'); for (const l of lab) out.push(`  ${l}`); }

    const chk = checkStatLines(d.q, d.cards);
    if (chk.length) { out.push('- 检查和审核：'); for (const l of chk) out.push(`  ${l}`); }
  }
  out.push('');

  const items = [];
  for (const d of data) {
    for (const e of d.exps) items.push({ p: d.x.别名, id: `${d.x.别名}:${e.id}`, 类: e.类, 软件: e.软件, 内容: e.内容, 时间: e.时间 });
    for (const h of d.pits) items.push({ p: d.x.别名, id: `${d.x.别名}:${h.id}`, 类: '交班的坑', 软件: [], 内容: h.内容, 时间: h.时间 });
    for (const k of d.dpits) items.push({ p: d.x.别名, id: `${d.x.别名}:${k.msg}`, 类: '软件坑', 软件: [], 内容: k.text, 时间: new Date(k.ts).toLocaleString('sv-SE').slice(0, 16) });
    for (const k of d.cases) items.push({ p: d.x.别名, id: `${d.x.别名}:${k.id || k.名称}`, 类: '案例', 软件: [], 内容: `${k.标题} ${(k.text.match(/^> 一句话：(.+)$/m) || [])[1] || ''}`, 时间: '' });
  }
  for (const it of items) it.g = grams(it.内容);

  const clusters = [];
  for (const it of items) {
    let best = null, bs = 0;
    for (const c of clusters) for (const m of c.items) { const s = similar(m.g, it.g); if (s > bs) { bs = s; best = c; } }
    if (best && bs >= 0.24) best.items.push(it); else clusters.push({ items: [it] });
  }
  const multi = clusters.map(c => ({ ...c, ps: new Set(c.items.map(i => i.p)) })).filter(c => c.ps.size >= 2).sort((a, b) => b.ps.size - a.ps.size || b.items.length - a.items.length);

  const inMulti = new Set(multi.flatMap(c => c.items));

  const taken = {};
  for (const d of data) for (const c of d.cands) {
    if (!['已写', '在写', '要'].includes(c.状态)) continue;
    const dest = destOf(c); const nm = dest === '案例' ? `案例 ${c.id}` : (c.改进 || (dest === '并入' ? c.伞 : c.名称));
    for (const sid of A(c.来源)) taken[`${d.x.别名}:${String(sid).toUpperCase()}`] ||= `${nm}（${d.x.别名}:${c.id}）`;
  }
  const takenOf = id => taken[String(id).toUpperCase()] || '';
  out.push(`## 5. 反复出现的（两个以上项目都碰上的）（${multi.length} 组）`, '', '> 工具按字面找的相近，不一定全对；第 6 节里说法不同的同一件事要你自己认出来。标「已收进」的，项目收尾时已经写进 skill 了，跨项目不再提；没收进的也别单独提成坑：看它能不能变成流程里的一个检查点、或者路由里的一条判断依据（代价写一句）。', '');
  if (!multi.length) out.push('（没找到明显相近的。经验写得越具体，这里越准）');
  for (const c of multi.slice(0, 40)) {
    out.push(`- ${[...c.ps].join('+')}（${c.items.length} 条）`);
    for (const i of c.items.slice(0, 6)) out.push(`  - ${star(i.时间, i.p)}${i.id}［${i.类}${i.软件.length ? '·' + i.软件.join(',') : ''}］${cut(i.内容, 140)}${takenOf(i.id) ? ` → 已收进 ${takenOf(i.id)}` : ''}`);
    if (c.items.length > 6) out.push(`  - ……还有 ${c.items.length - 6} 条`);
  }
  if (multi.length > 40) out.push(`- ……还有 ${multi.length - 40} 组`);
  out.push('');

  out.push('## 6. 各项目的经验和坑（只列第 5 节没出现的；流程、好用的全列，坑每个项目最多 40 条；标「已收进」的不再提）', '');
  for (const d of data) {
    const mine = items.filter(i => i.p === d.x.别名 && !inMulti.has(i) && i.类 !== '案例');
    if (!mine.length) continue;
    out.push(`### ${d.x.别名} ${d.x.名称}（全文：${path.join(d.q.hub, '经验.md')}）`);
    for (const k of ['流程', '好用', '坑', '交班的坑', '软件坑']) {
      const xs = mine.filter(i => i.类 === k); if (!xs.length) continue;
      const lim = k === '坑' || k === '交班的坑' || k === '软件坑' ? 40 : 200;
      out.push(`- ${k}（${xs.length}）：`);
      for (const i of xs.slice(-lim)) out.push(`  - ${star(i.时间, i.p)}${i.id}${i.软件.length ? `〔${i.软件.join(',')}〕` : ''} ${cut(i.内容, 120)}${takenOf(i.id) ? ` → 已收进 ${takenOf(i.id)}` : ''}`);
      if (xs.length > lim) out.push(`  - ……更早的 ${xs.length - lim} 条在经验.md 里`);
    }
  }
  out.push('');

  const root = skillsRoot(); const skills = root ? listSkills(root) : []; const umbs = root ? listUmbrellas(root) : [];
  const fed = {};
  for (const d of data) for (const c of d.cands) {
    if (['撤回', '不要'].includes(c.状态)) continue;
    const dest = destOf(c); const key = c.改进 || (dest === '并入' ? c.伞 : dest === '案例' ? '（案例）' : c.名称);
    (fed[key] ||= []).push({ id: `${d.x.别名}:${c.id}`, p: d.x.别名, 名称: c.名称, 标题: c.标题, 状态: c.状态, dest, 时间: c.时间 });
  }
  out.push('## 7. 各项目收尾时提炼过的 skill（这几个项目真正用到的窄 skill：路由 / 流程要能指到它们；里面的坑不在跨项目里重补）', '');
  const keys = Object.keys(fed).filter(k => k !== '（案例）').sort((a, b) => new Set(fed[b].map(x => x.p)).size - new Set(fed[a].map(x => x.p)).size || fed[b].length - fed[a].length);
  for (const k of keys) {
    const xs = fed[k]; const sk = skills.find(s => s.folder === k || s.name === k);
    let size = '';
    if (sk) { const f = path.join(sk.path, 'SKILL.md'); const txt = readText(f, '') || ''; const blocks = (txt.match(/<!-- project-hub:(?:[^>]*?:)?K\d+ start -->/g) || []).length; const z = skillSize(sk.path); size = `｜现在 SKILL.md ${kb(z.size)}、${txt.split('\n').length} 行${z.paged ? `、${z.pages.length} 页分页` : ''}${z.over ? '（⚠ 超线）' : ''}${blocks ? `，台账补过 ${blocks} 段` : ''}${umbs.some(u => u.folder === k) ? `，总 skill ${(umbs.find(u => u.folder === k).页 || []).length} 页参考` : ''}`; }
    out.push(`- **${k}**（${new Set(xs.map(x => x.p)).size} 个项目、${xs.length} 次${size}）：${xs.map(x => `${star(x.时间, x.p)}${x.id}${x.名称 !== k ? ` ${x.名称}` : ''}〔${x.dest === '并入' ? '一页参考' : x.dest === 'skill' && x.名称 === k ? '新建' : '补充'}·${x.状态}〕`).join('、')}`);
  }
  if (fed['（案例）']) out.push(`- 存成案例的：${fed['（案例）'].map(x => `${star(x.时间, x.p)}${x.id} ${x.标题}`).join('；')}（案例在各项目的 _hub/收尾/案例/；两个项目以上都有相近的，该升级）`);
  if (!keys.length && !fed['（案例）']) out.push('（这几个项目还没提炼过 skill）');
  out.push('');

  const mine = listCandidates(t);
  out.push('## 8. 已有的 skill（查重用：提候选前每一条都和这里对一遍；同一件事就 --改进，别另起）', '');
  if (!root) out.push('这台电脑还没定 skill 放在哪（写之前要定：看板「经验 · 收尾」里设，或 hub setup --技能位置 <文件夹>）。');
  else {
    out.push(`skill 位置：${root}（${skills.length} 个）${skillsRules() ? `｜写之前先读这台电脑的规矩：${skillsRules()}` : ''}`, '');

    const kindOf = {};
    for (const th of listThemes()) { let cs = []; try { cs = listCandidates(themeAt(th.name)); } catch {} for (const c of cs) if (c.状态 === '已写' && destOf(c) === 'skill') kindOf[c.改进 || c.名称] ||= `${c.类型 || '跨项目'}·${th.name} ${c.id}`; }
    const ours = mine.filter(c => c.状态 === '已写' && destOf(c) === 'skill' && !c.改进);
    if (ours.length) {
      out.push('**这个主题已经写过的（这一轮在它们上面 --改进，别另起同一类）**：');
      for (const c of ours) {
        const sk = skills.find(k => k.folder === c.名称);
        if (!sk) { out.push(`- ${c.名称}（${c.id}${c.类型 ? '·' + c.类型 : ''}）：skill 位置里找不到了（改名或合并了？）`); continue; }
        const z = skillSize(sk.path); const refs = skillRefs(sk.path, skills);
        const used = keys.filter(k => skills.some(x => x.folder === k) && k !== c.名称);
        const missed = used.filter(k => !refs.hit.includes(k));
        out.push(`- **${c.名称}**（${c.id}${c.类型 ? '·' + c.类型 : ''}｜SKILL.md ${kb(z.size)}${z.paged ? `、${z.pages.length} 页分页` : ''}）：${cut(sk.description, 110)}`);
        out.push(`  - 路由覆盖：指到了 ${refs.hit.length ? refs.hit.join('、') : '（一个都没有）'}${missed.length ? `；**这几个项目用过、它没指到的：${missed.join('、')}**` : ''}${refs.miss.length ? `；指向却找不到的：${refs.miss.join('、')}` : ''}`);
      }
      out.push('');
    }
    for (const k of skills) out.push(`- ${k.folder}${umbs.some(u => u.folder === k.folder) ? '［总 skill］' : ''}${kindOf[k.folder] ? `［${kindOf[k.folder]}］` : ''}${keys.includes(k.folder) ? '［这几个项目用过］' : ''}：${cut(k.description, 110)}`);
  }
  out.push('');

  out.push(`## 9. 这个主题以前的轮次和候选`, '');
  out.push(`轮次：${rounds.map(r => `第 ${r.n} 轮 ${String(r.时间).slice(0, 16)}（${A(r.项目).join('、')}）`).join('；')}`);
  for (const c of mine) out.push(`- ${c.id} ${c.名称}「${c.标题}」［${c.状态}｜${c.类型 ? c.类型 + '｜' : ''}${c.范围 || '没写范围'}｜${c.改进 ? '改进 ' + c.改进 : DEST_NAME[destOf(c)]}${destOf(c) === '并入' ? ' ' + c.伞 : ''}］依据 ${A(c.来源).join(',')}${c.路径 ? `｜${c.路径}` : ''}`);
  if (!mine.length) out.push('（还没有候选）');
  out.push('');

  const files = retroFiles(t); const hasSum = exists(files.复盘);
  out.push('## 接下来');
  out.push('跨项目总结只提单个项目提不出的东西：这一类活的**骨架、流程、路由**（决策 skill），和几个项目放在一起才看得出的**规律**。单个坑、某个环节里的窄做法、已经被哪个项目收进 skill 的（第 5、6 节标了「已收进」），都不在这里提。');
  out.push(`1. 写总结到 \`${files.复盘}\`${hasSum ? '（已经有了：在原来的上面更新，开头加一行「第 ' + cur.n + ' 轮：加了哪些项目 / 改了什么」，别另起一份）' : ''}。写给用户看，大白话：`);
  out.push('   - 这一类项目怎么拆（几条线、几个阶段、每段交什么），环节顺序和每个环节交出去前查什么；每一步只写一句，做法指向窄 skill（第 7、8 节）；');
  out.push('   - 碰上什么情况走哪条路（第 4 节的决定和改主意、第 3 节复盘里「哪里来回改」）：看什么判断、选哪条、走错的代价、去哪个 skill；');
  out.push('   - 几个项目不一样的地方和为什么（规格、甲方、交接方式）；下一个同类项目开工第一天先定什么。');
  out.push('2. **先查重**：把想提的每一条和第 8 节全部已有 skill、第 7 节各项目提炼过的、第 9 节这个主题以前的对一遍，在总结.md 末尾写「查重」：每一条最像谁、差在哪、所以是新提还是 --改进 谁。这个主题已经写过的骨架 / 流程 / 路由 skill（第 8 节开头），这一轮在它上面改，不另起同一类。');
  out.push('3. 提候选（一个候选只管一件事；依据写成 `P1:E002`、`P2:D003`、`P3:复盘`），只有四类，命令里写 `--类型`：');
  for (const k of CROSS_KINDS) out.push(`   - **${k}**：${CROSS_KIND_NOTE[k]}`);
  out.push('   加强路由：第 8 节「路由覆盖」里这几个项目用过、路由 / 流程 skill 没指到的窄 skill，补进路由；窄 skill 的 description 里缺了用户会怎么说（第 4 节需求标题）、什么时候该用它、不该用时去哪的，提 `--类型 路由 --改进 <那个窄 skill>`，只改 description 和「什么时候用」，正文不动。');
  out.push(`   \`hub skill propose --名称 英文名 --标题 中文标题 --说明 "做什么、什么时候用、用户会怎么说" --类型 ${CROSS_KINDS.join('|')} --查重 "最像的 skill：差在哪" --来源 P1:E002,P2:D003,P3:复盘 --范围 领域 [--改进 已有名] ${scopeArg(t)} --by 你\``);
  out.push('   工具会自己算最像的已有 skill 和各项目写过的；最像的那个 --查重 里没点名，或者这个主题已经有同一类的，会拒收。');
  out.push(`4. **到这里就停**，告诉用户去 desk 的「跨项目总结」（台账页签或工具页签）里选去向。用户选了的才 \`hub skill write K001 ${scopeArg(t)} --by 你\`，写完 \`hub skill done K001 ${scopeArg(t)} --by 你\`。`);
  const text = out.join('\n') + '\n';
  return withLock(t.lock, () => {
    writeAtomic(files.素材, text);
    saveMeta(t, { 轮次: rounds });
    return { file: files.素材, 轮: cur.n, 新一轮: fresh, text, stats: { 项目: ps.length, 反复: multi.length, 经验: items.length, 提炼过: keys.length, 候选: mine.length } };
  });
}

export function crossInfo(name) {
  const t = themeAt(name);
  const files = retroFiles(t);
  const st = f => { try { return fs.statSync(f).mtimeMs; } catch { return 0; } };
  const root = skillsRoot(); const skills = root ? listSkills(root) : []; const names = new Set(skills.map(k => k.folder));
  return {
    name: t.name, 名称: t.名称, 说明: t.说明, 文件夹: t.root, 创建: t.创建,
    项目: t.项目.map(x => ({ 别名: x.别名, 文件夹: x.文件夹, 名称: x.名称, 状态: x.状态, 在: x.在, 移出: x.移出 || '', 加入: x.加入 || '', 复盘: x.在 && exists(retroFiles(projectAt(x.root)).复盘) })),
    轮次: t.轮次,
    候选: listCandidates(t).map(c => ({ ...c, 去向: destOf(c), 依据: sourceLines(t, A(c.来源)), 已有同名: destOf(c) === 'skill' && !c.改进 && names.has(c.名称) && !['已写', '在写'].includes(c.状态) })),
    总结: exists(files.复盘) ? { text: readText(files.复盘, '') || '', 时间: st(files.复盘) } : null,
    素材: exists(files.素材) ? { 时间: st(files.素材) } : null,
    总skill: root ? listUmbrellas(root).map(k => ({ name: k.folder, 页: (k.页 || []).length })) : [],
    技能位置: root, 已有skill: skills.length,
  };
}
