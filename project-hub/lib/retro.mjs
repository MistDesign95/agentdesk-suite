import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { readProjectCard, listCards, listProjects, projectAt, skillsRoot, skillsRules, tryReadCard } from './store.mjs';
import { readText, readJSON, writeJSON, writeAtomic, ensureDir, exists, withLock, now, today, stamp, splitList, parseTime } from './util.mjs';
import { sections, getSection } from './fm.mjs';
import { isUser, normProjectStatus, TYPES, typeOf, SCORE_FIELDS, ATTRIBUTIONS, ATTR_EXECUTOR } from './schema.mjs';
import { listExp, handoffPits, similar, grams } from './exp.mjs';
import { fbStats } from './feedback.mjs';
import { checkStatLines } from './check.mjs';
import { deskPits, deskRetro, skillUsage } from './desk-link.mjs';
import { listExperts } from './expert.mjs';

export const retroDir = p => (p.cross ? p.hub : path.join(p.hub, '收尾'));
export const retroFiles = p => (p.cross
  ? { 素材: path.join(p.hub, '素材.md'), 复盘: path.join(p.hub, '总结.md'), 候选: path.join(p.hub, '候选.json') }
  : { 素材: path.join(retroDir(p), '复盘素材.md'), 复盘: path.join(retroDir(p), '复盘.md'), 候选: path.join(retroDir(p), '候选.json') });

export const scopeArg = p => (p.cross ? `--主题 "${p.name}"` : `-p "${p.name}"`);
const scopeName = p => (p.cross ? `跨项目总结「${p.名称 || p.name}」（项目：${(p.项目 || []).map(x => x.名称).join('、')}）` : `项目「${readProjectCard(p).fields.名称 || p.name}」`);

function crossProject(p, alias) {
  const x = (p.项目 || []).find(y => y.别名 === alias);
  if (!x) return null;
  const q = projectAt(x.root); return exists(q.card) ? { ...x, q } : null;
}
const cut = (s, n = 80) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
const A = v => (Array.isArray(v) ? v : v ? [v] : []);

export function readSkillMeta(file) {
  const t = (readText(file, '') || '').replace(/\r\n/g, '\n');
  if (!t.startsWith('---\n')) return null;
  const end = t.indexOf('\n---', 4); if (end < 0) return null;
  const lines = t.slice(4, end).split('\n');
  const out = {};
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(name|description)\s*:\s*(.*)$/);
    if (!m) continue;
    let v = m[2].trim();
    if (/^[>|][-+]?$/.test(v)) { const buf = []; while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1])) buf.push(lines[++i].trim()); v = buf.join(' '); }
    else if ((v.startsWith('"') && v.endsWith('"') && v.length > 1) || (v.startsWith("'") && v.endsWith("'") && v.length > 1)) v = v.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\').replace(/''/g, "'");
    out[m[1]] = v;
  }
  return out.name || out.description ? out : null;
}
export function listSkills(root = skillsRoot()) {
  if (!root || !exists(root)) return [];
  const out = [];
  let ents = []; try { ents = fs.readdirSync(root, { withFileTypes: true }); } catch {}
  for (const e of ents) {
    if (!e.isDirectory() || e.name.startsWith('.') || e.name.startsWith('_')) continue;
    const f = path.join(root, e.name, 'SKILL.md');
    if (!exists(f)) continue;
    const m = readSkillMeta(f) || {};
    out.push({ folder: e.name, name: m.name || e.name, description: m.description || '', path: path.join(root, e.name) });
  }
  return out.sort((a, b) => a.folder.localeCompare(b.folder));
}

export function findSkills(q, { limit = 8, skills = listSkills() } = {}) {
  const s = String(q || '').trim(); if (!s) return [];
  const g = grams(s); const low = s.toLowerCase();
  return skills.map(k => {
    const text = `${k.name} ${k.description}`;
    const hit = text.toLowerCase().includes(low) ? 1 : 0;
    return { ...k, 相似: Math.max(hit, similar(g, text)) };
  }).filter(k => k.相似 >= 0.2).sort((a, b) => b.相似 - a.相似).slice(0, limit);
}

export const DESTS = ['skill', '并入', '案例'];
export const DEST_NAME = { skill: '独立 skill', 并入: '并进总 skill', 案例: '存成案例' };
export const SCOPES = ['通用', '领域', '专项'];
export const SCOPE_NOTE = { 通用: '哪个项目都用得上', 领域: '某一类活（比如 C4D→AE 衔接）会反复用', 专项: '很窄，只有碰上类似情况才用得上' };
export const destOf = c => (DESTS.includes(c?.去向) ? c.去向 : 'skill');

export const CROSS_KINDS = ['骨架', '流程', '路由', '规律'];
export const CROSS_KIND_NOTE = { 骨架: '这类项目拆几条线、几个阶段、每段交什么', 流程: '环节顺序、进出检查点（做法指向窄 skill）', 路由: '遇到什么情况走哪条路：看什么判断 → 选哪条 → 代价 → 去哪个 skill；也包括给窄 skill 补触发词（用户会怎么说、不该用时去哪）', 规律: '单个项目看不出的：同一件事在几个项目里结果不同、为什么' };

export function crossNear(p, text, { skills = listSkills(), self = null } = {}) {
  const g = grams(text); const out = new Map();
  const put = (name, s, from) => { if (!name) return; const o = out.get(name); if (!o || s > o.s) out.set(name, { name, s, from: o && o.s > s ? o.from : from }); };
  for (const k of skills) put(k.folder, similar(g, `${k.name} ${k.description}`), '已有 skill');
  const fromCand = (c, tag) => { if (['撤回', '不要'].includes(c.状态) || (tag === '本主题' && self && c.id === self.id)) return; const name = c.改进 || (destOf(c) === '并入' ? c.伞 : destOf(c) === '案例' ? '' : c.名称); put(name, similar(g, `${c.标题} ${c.说明}`) * 1.2, `${tag} ${c.id}「${cut(c.标题, 24)}」`); };
  for (const x of (p.项目 || []).filter(x => x.在)) { let cs = []; try { cs = listCandidates(projectAt(x.root)); } catch {} for (const c of cs) fromCand(c, x.别名); }
  for (const c of listCandidates(p)) fromCand(c, '本主题');
  return [...out.values()].sort((a, b) => b.s - a.s);
}
const NEAR_MUST = 0.15;
export function normDest(v) {
  const s = String(v || '').trim();
  if (!s) return '';
  if (/^(skill|独立|新skill|新 skill|技能|改进)$/i.test(s)) return 'skill';
  if (/^(并入|并进|参考页|总skill|总 skill|伞)$/i.test(s)) return '并入';
  if (/^(案例|存成案例|case)$/i.test(s)) return '案例';
  throw new Error(`去向只能是：skill（独立 skill）/ 并入（并进总 skill，配 --并入 <总 skill 名>）/ 案例（存成案例）`);
}
const MARK_S = '<!-- project-hub:目录 start -->'; const MARK_E = '<!-- project-hub:目录 end -->';

export function umbrellaInfo(name, root = skillsRoot()) {
  if (!root || !name) return { 有: false };
  const dir = path.join(root, name); const f = path.join(dir, 'SKILL.md');
  if (!exists(f)) return { 有: false, dir, file: f, 托管: true };
  const t = readText(f, '') || '';
  let pages = []; try { pages = fs.readdirSync(path.join(dir, 'references')).filter(x => x.endsWith('.md')); } catch {}
  return { 有: true, dir, file: f, 托管: t.includes(MARK_S), 页: pages };
}

export const SKILL_KB = 12; export const REF_KB = 20; export const DESC_MAX = 400;
const COUNT_RE = /(?:共|总共|一共|合计|下面|以下|内含|收录了?)\s*\d+\s*条|\d+\s*条\s*(?:实测)?\s*(?:踩?坑|经验|规则|注意事项)/g;
export const kb = n => `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
const refDirs = dir => ['references', 'reference'].map(d => path.join(dir, d)).filter(d => exists(d));

function skillMds(dir) {
  const out = { 'SKILL.md': path.join(dir, 'SKILL.md') };
  for (const d of refDirs(dir)) { let xs = []; try { xs = fs.readdirSync(d).filter(x => x.toLowerCase().endsWith('.md')); } catch {} for (const x of xs) out[`${path.basename(d)}/${x}`] = path.join(d, x); }
  return out;
}
const mdHashes = dir => Object.fromEntries(Object.entries(skillMds(dir)).filter(([, f]) => exists(f)).map(([r, f]) => [r, hashOf(f)]));
const blockCount = t => (String(t || '').match(/<!-- project-hub:(?:[^>]*?:)?K\d+ start -->/g) || []).length;

export function skillSize(dir) {
  const files = skillMds(dir);
  const sizeOf = f => { try { return fs.statSync(f).size; } catch { return 0; } };
  const size = sizeOf(files['SKILL.md']);
  const pages = Object.entries(files).filter(([r]) => r !== 'SKILL.md').map(([rel, f]) => ({ rel, size: sizeOf(f) }));
  const text = readText(files['SKILL.md'], '') || '';
  const counts = [...new Set([...text.matchAll(COUNT_RE)].map(m => m[0].replace(/\s+/g, ' ')))].slice(0, 3);
  const warns = [];
  const name = path.basename(dir);
  if (size > SKILL_KB * 1024) warns.push(`${name} 的 SKILL.md ${kb(size)}，超过 ${SKILL_KB} KB 线（每次触发整份读进去）：这次顺手整理到线内（正文挪进 references\\ 分页，SKILL.md 留索引）；这次整理不动就提一个 --改进 ${name} 的整理候选给用户，别接着往上加`);
  const big = pages.filter(x => x.size > REF_KB * 1024);
  if (big.length) warns.push(`${name} 的分页超过 ${REF_KB} KB：${big.map(x => `${x.rel}（${kb(x.size)}）`).join('、')}——按主题再拆`);
  if (counts.length) warns.push(`${name} 里手写了条数：「${counts.join('」「')}」——条数一变就对不上，删掉`);

  const desc = String((readSkillMeta(files['SKILL.md']) || {}).description || '');
  if (desc.length > DESC_MAX) warns.push(`${name} 的 description ${desc.length} 个字符，超过 ${DESC_MAX}（每次对话都读）：压到 300 左右，只留做什么、什么时候用、触发词`);
  const pit = desc.match(/坑|实测|已弃用|不存在/);
  if (pit) warns.push(`${name} 的 description 里有「${pit[0]}」这类踩坑的话：做法和坑写进正文 / 分页，description 只留做什么、什么时候用、触发词`);
  return { size, pages, paged: pages.length > 0, counts, warns, over: size > SKILL_KB * 1024 || big.length > 0 };
}

export function searchSkill(dir, q, limit = 5) {
  const g = grams(q); const hits = [];
  for (const [rel, f] of Object.entries(skillMds(dir))) {
    const lines = (readText(f, '') || '').split(/\r?\n/);
    lines.forEach((l, i) => {

      if (!/^\s*(#{2,5}\s|[-*]\s+\*\*|\d+\.\s|\|)/.test(l) || /^\s*[-*]?\s*\*\*(现象|原因|做法|验证|判据|适用|来源|结论|代价)\*\*/.test(l)) return;
      if (/^\s*\|/.test(l) && l.replace(/[|`*:\s-]/g, '').length < 12) return;
      const s = similar(g, grams(l)); if (s >= 0.12) hits.push({ rel, line: i + 1, s, text: cut(l.replace(/^\s*(#+|[-*])\s*/, ''), 70) });
    });
  }
  return hits.sort((a, b) => b.s - a.s).slice(0, limit);
}

export function skillRefs(dir, skills = listSkills()) {
  const names = new Set(skills.map(k => k.folder)); const self = path.basename(dir);
  const text = Object.values(skillMds(dir)).map(f => readText(f, '') || '').join('\n');
  const all = new Set([...text.matchAll(/(?<![\w./\\-])([a-z][a-z0-9]*(?:-[a-z0-9]+)+)(?![\w/\\-]|\.\w)/g)].map(m => m[1]));
  const ticked = new Set([...text.matchAll(/`([a-z][a-z0-9]*(?:-[a-z0-9]+)+)`/g)].map(m => m[1]));
  return { hit: [...all].filter(t => t !== self && names.has(t)), miss: [...ticked].filter(t => t !== self && !names.has(t)) };
}

export function labelLines(V, R = []) {
  const A2 = v => (Array.isArray(v) ? v : v ? [v] : []);
  const scored = V.filter(v => SCORE_FIELDS.some(k => +v.fields[k]));
  const attributed = V.filter(v => A2(v.fields.归因).length);
  const withSkill = V.filter(v => A2(v.fields.技能).length || v.fields.模型);
  if (!scored.length && !attributed.length && !withSkill.length) return [];
  const avg = (vs, k) => { const xs = vs.map(v => +v.fields[k]).filter(Boolean); return xs.length ? `${(xs.reduce((a, b) => a + b, 0) / xs.length).toFixed(1)}（${xs.length} 版）` : '—'; };
  const execBad = v => A2(v.fields.归因).some(a => ATTR_EXECUTOR.includes(a));
  const out = [`- 打了分的 ${scored.length} 版 / 共 ${V.length} 版：质量平均 ${avg(V, '质量')}，贴合平均 ${avg(V, '贴合')}`];
  if (attributed.length) {
    const cnt = {}; for (const v of attributed) for (const a of A2(v.fields.归因)) cnt[a] = (cnt[a] || 0) + 1;
    out.push(`- 归因（${attributed.length} 版）：${ATTRIBUTIONS.filter(a => cnt[a]).map(a => `${a} ${cnt[a]}${ATTR_EXECUTOR.includes(a) ? '' : '〔不算执行方〕'}`).join('、')}`);
    for (const v of attributed.slice(-8)) out.push(`  - ${v.id}［${v.fields.状态}${v.fields.执行人 ? '｜' + v.fields.执行人 : ''}］${cut(v.fields.标题, 30)}：${A2(v.fields.归因).join('、')}${v.fields.归因说明 ? ` — ${cut(v.fields.归因说明, 60)}` : ''}`);
  }

  const group = (keyOf, label) => {
    const g = {}; for (const v of V) for (const k of keyOf(v)) (g[k] ||= []).push(v);
    const rows = Object.entries(g).filter(([, vs]) => vs.some(v => SCORE_FIELDS.some(k => +v.fields[k]) || A2(v.fields.归因).length)).sort((a, b) => b[1].length - a[1].length).slice(0, 12);
    if (rows.length) out.push(`- 按${label}：${rows.map(([k, vs]) => `${k}（${vs.length} 版，质量 ${avg(vs, '质量')}，贴合 ${avg(vs, '贴合')}${vs.filter(execBad).length ? `，执行方的返工 ${vs.filter(execBad).length}` : ''}）`).join('；')}`);
  };
  group(v => (v.fields.执行人 ? [v.fields.执行人] : []), '执行人');
  group(v => (v.fields.模型 ? [v.fields.模型] : []), '模型');
  group(v => A2(v.fields.技能), '技能');

  const n = {}; for (const v of V) for (const r of A2(v.fields.解决)) n[String(r).toUpperCase()] = (n[String(r).toUpperCase()] || 0) + 1;
  const many = Object.entries(n).filter(([, k]) => k >= 3).sort((a, b) => b[1] - a[1]).slice(0, 6);
  if (many.length) out.push(`- 改了好几版的需求：${many.map(([id, k]) => `${id} ${k} 版${(R.find(r => r.id === id) || { fields: {} }).fields.标题 ? `「${cut(R.find(r => r.id === id).fields.标题, 20)}」` : ''}`).join('、')}`);
  return out;
}

const blockTag = (p, id) => `project-hub:${String(p.cross ? `跨项目-${p.名称 || p.name}` : (readProjectCard(p).fields.名称 || path.basename(p.root))).replace(/[\s:>]+|-{2,}/g, '_')}:${id}`;

export function listUmbrellas(root = skillsRoot()) {
  return listSkills(root).map(k => ({ ...k, ...umbrellaInfo(k.folder, root) })).filter(k => k.托管 || (k.页 || []).length);
}

export function listCases(p) {
  const dir = path.join(retroDir(p), '案例');
  let fsx = []; try { fsx = fs.readdirSync(dir).filter(f => f.endsWith('.md')); } catch {}
  return fsx.map(f => {
    const file = path.join(dir, f); const t = readText(file, '') || '';
    const m = f.match(/^(K\d+)-(.+)\.md$/);
    return { id: m ? m[1] : '', 名称: m ? m[2] : f.replace(/\.md$/, ''), 标题: ((t.match(/^#\s+(.+)$/m) || [])[1] || f).replace(/^案例：/, ''), file, text: t };
  });
}

export function reuseOf(p, c) {
  if (p.cross) { const ps = [...new Set(A(c.来源).map(x => String(x).split(':')[0]))]; return { 项目数: ps.length, 跨项目: true, 例子: [] }; }
  const texts = [c.标题, ...sourceLines(p, A(c.来源)).map(l => l.replace(/^- \S+［[^］]*］/, ''))].filter(Boolean).map(t => grams(t));
  const hits = [];
  for (const o of otherProjectItems(p, { cases: true, cands: true })) {
    const g = grams(o.内容); const s = texts.reduce((m, t) => Math.max(m, similar(t, g)), 0);
    if (s >= 0.4) hits.push({ ...o, 相似: Math.round(s * 100) / 100 });
  }
  hits.sort((a, b) => b.相似 - a.相似);
  return { 项目数: new Set(hits.map(h => h.项目)).size, 例子: hits.slice(0, 4).map(h => ({ 项目: h.项目, id: h.id, 类: h.类, 内容: cut(h.内容, 60) })) };
}

export const NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export function checkSkillName(n) {
  const s = String(n || '').trim();
  if (!s) return '要给 skill 起个英文名（--名称 example-check 这种：小写字母、数字、连字符）';
  if (!NAME_RE.test(s) || s.length > 64) return `skill 名「${s}」不合格式：只能用小写字母、数字和连字符（-），最多 64 个字符，比如 example-check`;
  if (/claude|anthropic/.test(s)) return 'skill 名里不能有 claude 或 anthropic';
  return '';
}
function loadCands(p) { const j = readJSON(retroFiles(p).候选, null); return j && Array.isArray(j.候选) ? j : { 说明: '视觉工作室维护：skill 候选。agent 用 hub skill propose 加，用户在看板「经验 · 收尾」里勾「要 / 不要」，勾了「要」的 agent 才 hub skill write。', 候选: [] }; }
export function listCandidates(p) { return loadCands(p).候选; }
const SRC_RE = /^(E\d+|[RVDWHCAJF]\d{3,}(?:-A\d+|-\d+)?|L\d+)$/;
const CROSS_SRC_RE = /^(P\d+):(E\d+|K\d+|复盘|[RVDWHCAJF]\d{3,}(?:-A\d+|-\d+)?|L\d+)$/;
function checkSources(p, src) {
  if (p.cross) {
    const list = splitList(src).map(x => x.replace(/^p/, 'P').replace(/:(.+)$/, (m, y) => ':' + (y === '复盘' ? y : y.toUpperCase())));
    if (!list.length) throw new Error('要写依据：--来源 P1:E002,P2:K003,P3:复盘（P1 是主题里第几个项目，hub cross show 能看到；冒号后面是那个项目里的经验、卡片、候选编号，或「复盘」）');
    for (const id of list) {
      const m = id.match(CROSS_SRC_RE); if (!m) throw new Error(`依据编号不对：${id}（写成 P1:E002、P2:V007、P3:K002、P1:复盘）`);
      const x = crossProject(p, m[1]); if (!x) throw new Error(`主题「${p.name}」里没有 ${m[1]}（或者那个项目找不到了）`);
      if (m[2] === '复盘') { if (!exists(retroFiles(x.q).复盘)) throw new Error(`${m[1]}（${x.名称}）还没写复盘`); continue; }
      if (m[2].startsWith('K')) { if (!listCandidates(x.q).some(c => c.id === m[2])) throw new Error(`${m[1]}（${x.名称}）没有候选 ${m[2]}`); continue; }
      checkSources(x.q, m[2]);
    }
    return list;
  }
  const list = splitList(src).map(x => x.toUpperCase());
  if (!list.length) throw new Error('要写依据：--来源 E002,H003,D001（经验编号或卡片编号，说明这个流程从哪来的）');
  const exps = new Set(listExp(p).map(e => e.id));
  for (const id of list) {
    if (!SRC_RE.test(id)) throw new Error(`依据编号不对：${id}（经验 E001、卡片 V007 / H003、批注 V007-A01）`);
    if (id.startsWith('E')) { if (!exps.has(id)) throw new Error(`没有这条经验：${id}`); continue; }
    if (!tryReadCard(p, id.replace(/-A\d+$/, ''))) throw new Error(`没有这张卡：${id}`);
  }
  return list;
}

export function proposeSkill(p, { id = '', 名称, 标题, 说明, 来源, 改进, 去向, 并入, 范围, 类型, 查重 } = {}, by) {
  if (!by) throw new Error('要写明是谁（--by …）');
  const warnings = [];
  return withLock(p.lock, () => {
    const data = loadCands(p);
    let c = id ? data.候选.find(x => x.id === id) : null;
    if (id && !c) throw new Error(`没有这个候选：${id}`);
    if (c && !['待勾选', '不要', '撤回'].includes(c.状态)) throw new Error(`${id} 已经是「${c.状态}」，不能再改；要改写法，等写的时候再改`);
    const imp0 = String(改进 ?? c?.改进 ?? '').trim();
    const name = String(名称 ?? c?.名称 ?? imp0).trim();
    const bad = checkSkillName(name); if (bad) throw new Error(bad);
    const title = String(标题 ?? c?.标题 ?? '').trim();
    if (!title) throw new Error('要写中文标题（--标题 …），给用户看的');
    const desc = String(说明 ?? c?.说明 ?? '').replace(/\s+/g, ' ').trim();
    if (desc.length < 10) throw new Error('要写说明（--说明 …）：这个 skill 做什么、什么时候用。这句会成为 skill 的 description');
    if (desc.length > 1024) throw new Error('说明最多 1024 个字符（skill 的 description 有这个上限）');
    const src = 来源 != null || !c ? checkSources(p, 来源) : c.来源;
    const imp = imp0;
    const scope = String(范围 ?? c?.范围 ?? '').trim();
    if (!SCOPES.includes(scope)) throw new Error(`要写范围：--范围 通用|领域|专项（通用＝${SCOPE_NOTE.通用}；领域＝${SCOPE_NOTE.领域}；专项＝${SCOPE_NOTE.专项}）`);
    const umb = String(并入 ?? (normDest(去向) === '并入' ? c?.伞 : '') ?? '').trim();
    let dest = normDest(去向) || (umb ? '并入' : (c ? destOf(c) : 'skill'));
    if (dest === '并入') {
      const u = umb || c?.伞 || '';
      if (!u) throw new Error('并进哪个总 skill？加 --并入 <总 skill 英文名>（已有的总 skill 看复盘素材第 9 节；没有就起一个这一类活的名字，比如 example-workflow）');
      const bad = checkSkillName(u); if (bad) throw new Error(`总 skill ${bad}`);
      if (u === name) throw new Error('参考页的名字不能和总 skill 一样');
    }
    if (imp && dest !== 'skill') throw new Error('--改进 是在已有 skill 上补；并入 / 案例 不和它一起用');
    const umbName = dest === '并入' ? (umb || c?.伞) : '';
    const root = skillsRoot();
    const skills = listSkills(root);

    let kind = ''; let dup = ''; let near = [];
    if (p.cross) {
      kind = String(类型 ?? c?.类型 ?? '').trim();
      if (!CROSS_KINDS.includes(kind)) throw new Error(`跨项目总结只提四类，要写 --类型 ${CROSS_KINDS.join('|')}（${CROSS_KINDS.map(k => `${k}＝${CROSS_KIND_NOTE[k]}`).join('；')}）。单个坑、某个环节的窄做法、已经被哪个项目收进 skill 的，不在跨项目里提（PROTOCOL-收尾「跨项目总结」）`);
      if (dest === '案例') throw new Error('跨项目的候选不存成案例（案例是单个项目的）：去向写独立 skill 或 --改进 已有的');
      dup = String(查重 ?? c?.查重 ?? '').replace(/\s+/g, ' ').trim();
      near = crossNear(p, `${title} ${desc}`, { skills, self: c });
      const top = near.slice(0, 5).filter(x => x.s >= 0.08).map(x => `${x.name}（${x.s.toFixed(2)}，${x.from}）`).join('、');
      if (dup.length < 6) throw new Error(`要先查重：--查重 "最像的 skill：差在哪"（对一遍素材第 7、8、9 节：已有的全部 skill、各项目提炼过的、这个主题以前的）。工具算的最像的：${top || '（没算出相近的）'}`);
      const must = near.filter(x => x.s >= NEAR_MUST && x.name !== imp).slice(0, 2).filter(x => !dup.includes(x.name));
      if (must.length) throw new Error(`最像的是${must.map(x => `「${x.name}」（${x.s.toFixed(2)}，${x.from}）`).join('、')}：--查重 里要点名说清跟它差在哪；是同一件事就改用 --改进 ${must[0].name}（工具算的最像的：${top}）`);

      const same = listCandidates(p).filter(x => x !== c && x.id !== c?.id && x.类型 === kind && !x.改进 && destOf(x) === 'skill' && !['撤回', '不要'].includes(x.状态));
      if (same.length && !imp) throw new Error(`这个主题已经有${kind}类的 skill：${same.map(x => `${x.名称}（${x.id}，${x.状态}）`).join('、')}。在它上面改：--改进 ${same[0].名称}`);
      const legacy = listCandidates(p).filter(x => x !== c && x.id !== c?.id && !x.类型 && !x.改进 && destOf(x) === 'skill' && x.状态 === '已写');
      const miss = legacy.filter(x => x.名称 !== imp && !dup.includes(x.名称));
      if (!imp && miss.length) throw new Error(`这个主题以前写过 ${miss.map(x => `${x.名称}（${x.id}「${cut(x.标题, 24)}」）`).join('、')}：是同一类就 --改进 它；是另一类（比如它是流程、这条是路由），--查重 里点名说清差别`);
    }
    if (dest !== 'skill') {
      if (dest === '并入' && root) {
        const ui = umbrellaInfo(umbName, root);
        if (exists(path.join(ui.dir, 'references', `${name}.md`)) && c?.状态 !== '在写') throw new Error(`总 skill「${umbName}」里已经有 references/${name}.md：换个名字，或改用 --改进 ${umbName}`);
        if (ui.有 && !ui.托管) warnings.push(`「${umbName}」已经有了，但不是台账建的总 skill：写的时候按这台电脑的规矩来（改别人的 skill 可能要投提案）`);
        if (!ui.有) warnings.push(`还没有「${umbName}」这个总 skill：写的时候工具会先建一个骨架（这一类活的总说明 + 目录）`);
      }
    } else if (imp) {
      if (root && !skills.some(k => k.folder === imp || k.name === imp)) throw new Error(`skill 位置里没有「${imp}」，不能在它上面改进（hub skill find 关键词 查一下名字）`);
    } else {
      if (root && exists(path.join(root, name))) throw new Error(`skill 位置里已经有「${name}」：要在它上面改进就加 --改进 ${name}；是另一回事就换个名字`);
      const near = findSkills(`${title} ${desc}`, { limit: 3, skills }).filter(k => k.相似 >= 0.4);
      if (near.length) warnings.push(`已有的这几个看着相近：${near.map(k => k.folder).join('、')}。是同一件事就改用 --改进 <名字>`);
    }
    if (!root && dest !== '案例') warnings.push('这台电脑还没定 skill 放在哪，查不了重；写之前要定（看板「经验 · 收尾」里设，或 hub setup --技能位置 <文件夹>）');
    const others = data.候选.filter(x => x !== c && x.名称 === name && !['撤回', '不要'].includes(x.状态));
    if (others.length) throw new Error(`这个项目里已经有同名候选：${others.map(x => x.id).join('、')}`);
    const reuse = reuseOf(p, { 标题: title, 来源: src });
    if (dest === 'skill' && !imp && scope === '专项' && !reuse.项目数) warnings.push('范围是「专项」、别的项目也没出现过：建议存成案例（--去向 案例），或并进这一类活的总 skill（--并入 <名字>）；独立 skill 的说明会常驻每个 agent 的开头');
    if (dest === '案例' && reuse.项目数) warnings.push(`别的项目里也出现过（${reuse.例子.map(x => `${x.项目} ${x.id}`).join('、')}）：已经是第二次碰上了，可以考虑并进总 skill 或做成独立 skill`);
    const rec = `${now()} ${by} ${c ? '改了候选' : '提出'}（${kind ? kind + '｜' : ''}${scope}｜${DEST_NAME[dest]}${umbName ? ' ' + umbName : ''}）`;
    const fields = { 名称: name, 标题: title, 说明: desc, 来源: src, 改进: imp, 范围: scope, 去向: dest, 伞: umbName || '', 复用: reuse, ...(p.cross ? { 类型: kind, 查重: dup, 相近: near.slice(0, 5).filter(x => x.s >= 0.08).map(x => ({ 名称: x.name, 相似: +x.s.toFixed(2), 来自: x.from })) } : {}) };
    if (c) Object.assign(c, fields, { 状态: '待勾选', 记录: [...(c.记录 || []), rec] });
    else {
      const n = data.候选.reduce((m, x) => Math.max(m, +String(x.id).slice(1) || 0), 0) + 1;
      c = { id: `K${String(n).padStart(3, '0')}`, ...fields, 状态: '待勾选', 提出: by, 时间: now(), 路径: '', 记录: [rec] };
      data.候选.push(c);
    }
    ensureDir(retroDir(p)); writeJSON(retroFiles(p).候选, data);
    return { cand: c, warnings };
  });
}

function mutate(p, id, fn) {
  return withLock(p.lock, () => {
    const data = loadCands(p);
    const c = data.候选.find(x => x.id === id);
    if (!c) throw new Error(`没有这个候选：${id}`);
    const r = fn(c);
    writeJSON(retroFiles(p).候选, data);
    return r === undefined ? c : r;
  });
}

export function pickCandidate(p, id, pick, by, { 伞 = '' } = {}) {
  if (!isUser(by)) throw new Error(`写不写、写成什么只有用户能定：告诉用户去 desk 的「${p.cross ? '跨项目总结' : '台账 → 复盘候选'}」里选`);
  const v = String(pick || '').trim();
  let st, dest = '';
  if (v === '不要') st = '不要';
  else if (v === '待勾选' || v === '重来') st = '待勾选';
  else if (v === '要') st = '要';
  else { dest = normDest(v); if (!dest) throw new Error('只能选：skill / 并入 / 案例 / 不要'); if (p.cross && dest === '案例') throw new Error('跨项目的候选不存成案例（案例是单个项目的）'); st = '要'; }
  return mutate(p, id, c => {
    if (!['待勾选', '要', '不要'].includes(c.状态)) throw new Error(`${id} 已经「${c.状态}」，不能再改`);
    if (st === '要') {
      const d = dest || destOf(c);
      if (c.改进 && d !== 'skill') throw new Error(`${id} 是在「${c.改进}」上补的，只能选补进去或不要`);
      if (d === '并入') {
        const u = String(伞 || c.伞 || '').trim();
        if (!u) throw new Error('并进哪个总 skill？要写总 skill 的名字');
        const bad = checkSkillName(u); if (bad) throw new Error(`总 skill ${bad}`);
        if (u === c.名称) throw new Error('总 skill 不能和这一页同名');
        c.伞 = u;
      }
      if (c.状态 === '要' && destOf(c) === d && (d !== '并入' || !伞 || 伞 === c.伞)) return c;
      c.去向 = d; c.状态 = '要';
      c.记录 = [...(c.记录 || []), `${now()} ${by} 选了「${c.改进 ? '补进 ' + c.改进 : DEST_NAME[d]}${d === '并入' ? ' ' + c.伞 : ''}」`];
      return;
    }
    if (c.状态 === st) return c;
    c.状态 = st; c.记录 = [...(c.记录 || []), `${now()} ${by} ${st === '待勾选' ? '改回待勾选' : '选了「不要」'}`];
  });
}

export function dropCandidate(p, id, by) {
  if (!by) throw new Error('要写明是谁（--by …）');
  return mutate(p, id, c => {
    if (!['待勾选', '不要'].includes(c.状态)) throw new Error(`${id} 是「${c.状态}」，不能撤回${c.状态 === '要' ? '（用户已经勾了要；不想写了先问用户）' : ''}`);
    c.状态 = '撤回'; c.记录 = [...(c.记录 || []), `${now()} ${by} 撤回`];
  });
}

export function sourceLines(p, ids) {
  if (p.cross) {
    const out = [];
    for (const id of ids) {
      const m = String(id).match(CROSS_SRC_RE); if (!m) continue;
      const x = crossProject(p, m[1]); if (!x) { out.push(`- ${id}（项目找不到了）`); continue; }
      const tag = `${m[1]} ${x.名称}`;
      if (m[2] === '复盘') { const t = readText(retroFiles(x.q).复盘, '') || ''; out.push(`- ${id}［${tag} 复盘］${cut(t.replace(/^#.*$/m, '').replace(/^>.*$/gm, ''), 200)}（全文：${retroFiles(x.q).复盘}）`); continue; }
      if (m[2].startsWith('K')) { const c = listCandidates(x.q).find(k => k.id === m[2]); if (c) out.push(`- ${id}［${tag} 候选·${c.状态}${c.改进 ? '·补进 ' + c.改进 : c.伞 ? '·并入 ' + c.伞 : ''}］${c.名称}「${c.标题}」：${cut(c.说明, 140)}${c.路径 ? `（写在：${c.路径}）` : ''}`); continue; }
      for (const l of sourceLines(x.q, [m[2]])) out.push(l.replace(/^- (\S+)［/, `- ${m[1]}:$1［${x.名称}·`));
    }
    return out;
  }
  const exps = Object.fromEntries(listExp(p).map(e => [e.id, e]));
  const out = [];
  for (const id of ids) {
    if (id.startsWith('E')) { const e = exps[id]; if (e) out.push(`- ${id}［经验·${e.类}${e.软件.length ? '·' + e.软件.join(',') : ''}］${cut(e.内容, 200)}`); continue; }
    const cid = id.replace(/-A\d+$/, '');
    const c = tryReadCard(p, cid); if (!c) continue;
    const T = TYPES[c.type]; const f = c.fields;
    let extra = '';
    if (c.type === 'H') extra = getSection(c.body, '坑') || getSection(c.body, '做到');
    else if (c.type === 'D') extra = getSection(c.body, '内容');
    else if (c.type === 'V') extra = getSection(c.body, '改动') || getSection(c.body, '画面');
    else if (c.type === 'R') extra = getSection(c.body, '说明');
    else if (c.type === 'W') extra = getSection(c.body, '要做');
    else if (c.type === 'C') extra = getSection(c.body, '事实');
    if (id.includes('-A')) { const a = id.split('-')[1]; const l = (getSection(c.body, '批注') || '').split('\n').find(x => x.startsWith(`- ${a}`)); extra = l ? l.replace(/^- /, '') : extra; }
    out.push(`- ${id}［${c.type === 'L' ? '执行线' : T ? T.name : ''}］${cut(f.标题 || f.名称 || '', 60)}${extra ? '：' + cut(extra, 160) : ''}`);
  }
  return out;
}
const yq = s => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
const hashOf = f => crypto.createHash('sha1').update(fs.readFileSync(f)).digest('hex');

export function writeSkill(p, id, by) {
  if (!by) throw new Error('要写明是谁（--by …）');
  const rules = skillsRules();
  const where = scopeName(p);
  return withLock(p.lock, () => {
    const data = loadCands(p);
    const c = data.候选.find(x => x.id === id);
    if (!c) throw new Error(`没有这个候选：${id}`);
    if (!['要', '在写'].includes(c.状态)) throw new Error(c.状态 === '待勾选' ? `${id} 用户还没选：告诉用户去 desk 的「${p.cross ? '跨项目总结' : '台账 → 复盘候选'}」里选去向（独立 skill / 并进总 skill / 存成案例 / 不要），选了才写` : `${id} 是「${c.状态}」，不用写`);
    const dest = destOf(c);
    const root = skillsRoot();
    if (dest !== '案例' && !root) throw new Error('这台电脑还没定 skill 放在哪。问用户：让他在看板「经验 · 收尾」里设，或运行 hub setup --技能位置 <文件夹完整路径>');
    const src = sourceLines(p, c.来源 || []);
    const head = rules ? `写之前先读这台电脑的规矩：${rules}（登记、命名、改别人 skill 的办法按它来）` : '';
    const meta = `来源：视觉工作室从${where}提炼（候选 ${id}）｜${today()} ${by} 写｜范围：${c.范围 || '（待写：通用 / 领域 / 专项）'}｜适用：（待写：什么软件、版本、什么情况下；没有限制就写"不限"）｜最后验证：${today()}`;
    const pageBody = what => [
      `## 什么时候${what}`, '（待写：遇到什么情况、用户会怎么说；什么情况不适用）', '',
      '## 怎么做', '（待写：一步一步。写清用哪个软件、哪个命令或脚本，每步做完怎么检查）', '',
      '## 容易出错的地方', '（待写：从下面的依据里整理，每条写"现象 → 怎么避免"）', '',
      '## 依据（来自视觉工作室，留着方便以后查来源）', `${where}（${p.root}）：`, ...src, '',
    ];
    const done = `写完：hub skill done ${id} ${scopeArg(p)} --by ${by}`;

    const POINT = '只写顺序、判断和交接检查；具体做法一律指向窄 skill（写 skill 的英文名），一格超过两句就是在复述，挪进窄 skill 或删成一句指向。';
    const kindBody = k => ({
      骨架: ['## 什么时候用', '（待写：接到哪一类活时先读这一页；用户会怎么说；什么情况不适用）', '',
        '## 怎么拆', '| 线 / 阶段 | 产出什么 | 交给谁、交什么 | 去哪个 skill |', '|---|---|---|---|', '| （待写） | | | |', '',
        '## 开工第一天先定的', '（待写：哪些决定先跟用户 / 甲方定，没定会在哪一段返工）', ''],
      流程: ['## 什么时候用', '（待写：接到哪一类活时先读这一页；用户会怎么说；什么情况不适用）', '',
        '## 环节总表（顺序别换）', '| 环节 | 做什么（一句） | 交给下一环节前查什么 | 去哪个 skill |', '|---|---|---|---|', '| （待写） | | | |', '',
        '## 什么时候回头', '（待写：哪个检查没过回到哪一环；几个项目里返工最贵的是哪一步）', ''],
      路由: ['## 什么时候用', '（待写：碰上什么情况先读这一页；用户会怎么说）', '',
        '## 判断表', '| 先看什么 | 是这样 → 走哪条 | 是那样 → 走哪条 | 走错的代价（哪个项目吃过） | 去哪个 skill |', '|---|---|---|---|---|', '| （待写） | | | | |', '',
        '## 拿不准的时候', '（待写：先问用户哪一句；默认走哪条）', ''],
      规律: ['## 是什么规律', '（待写：一句话）', '',
        '## 在几个项目里各是什么样', '（待写：P1、P2… 各自的情况，为什么不同）', '',
        '## 下次怎么用', '（待写：开工 / 某个环节碰上时怎么判断；去哪个 skill）', ''],
    })[k] || [];
    let msg = []; let file; let backup = '';
    const backupOf = f0 => {
      const bdir = path.join(retroDir(p), '技能备份'); ensureDir(bdir);
      const b = path.join(bdir, `${path.basename(path.dirname(f0))}-${stamp()}-SKILL.md`);
      if (!c.备份 || !exists(c.备份)) { fs.copyFileSync(f0, b); c.备份 = b; c.原哈希 = hashOf(f0); return b; }
      return c.备份;
    };
    if (dest === '案例') {
      const dir = path.join(retroDir(p), '案例'); ensureDir(dir);
      file = path.join(dir, `${id}-${c.名称}.md`);
      if (!exists(file)) writeAtomic(file, [`# 案例：${c.标题}`, '', `> ${meta}`,
        '> 存成案例：只在这个项目遇到过的做法，不进 skill 列表。以后别的项目碰上类似情况，agent 用 hub find 搜得到；再碰上一次就值得升级成 skill 或总 skill 里的一页。', '',
        `<!-- 工具生成的骨架：把标着 待写 的括号换成实际内容（用不上的那一节整节删掉），写完运行 hub skill done ${id} ${scopeArg(p)} --by ${by}。这行注释可以删 -->`, '',
        `> 一句话：${c.说明}`, '', ...pageBody('碰得上')].join('\n'));
      c.路径 = file;
      msg = [`存成案例：${file}`, '把标着「待写」的括号换成实际内容。写给以后碰上类似情况的 agent：情况、做法、坑，具体到软件和步骤；用不上的节删掉。', '依据：', ...src, done];
    } else if (dest === '并入') {
      const u = umbrellaInfo(c.伞, root);
      const pageRel = `references/${c.名称}.md`;
      const page = [`# ${c.标题}`, '', `> ${meta}`, '',
        `<!-- 工具生成的骨架（总 skill「${c.伞}」里的一页参考）：把标着 待写 的括号换成实际内容，用不上的那一节整节删掉。写完运行 hub skill done ${id} ${scopeArg(p)} --by ${by}。这行注释可以删 -->`, '',
        ...pageBody('读这一页')].join('\n');
      const line = `- **${c.标题}**：${cut(c.说明, 110)} → 读 \`${pageRel}\``;
      if (u.托管) {
        c.伞托管 = true;
        if (!u.有) {
          ensureDir(u.dir);
          writeAtomic(u.file, ['---', `name: ${c.伞}`, `description: "（待写：这一类活的总说明——做什么、什么时候用、触发词；每页最多 1–2 个触发词，目标 300 字符，不超过 400）"`, '---', '',
            '# （待写：这一类活的中文名）', '',
            `> 总 skill：同一类活里的几种做法，一种一页放在 references/，按下面的目录挑着读（不用全读）。由视觉工作室建立（${today()}，${where}）｜执行前提：（待写：要用到的软件、插件；没有就写"无"）`, '',
            '## 什么时候用', '（待写：这一类活的范围；什么情况不该用）', '',
            '## 目录（遇到什么情况读哪一页）', MARK_S, MARK_E, ''].join('\n'));
          c.伞新建 = true;
        } else backup = backupOf(u.file);
        file = path.join(u.dir, ...pageRel.split('/'));
        ensureDir(path.dirname(file));
        if (!exists(file)) writeAtomic(file, page);
        const t = readText(u.file, '') || '';
        if (!t.includes(pageRel)) writeAtomic(u.file, t.replace(MARK_E, `${line}\n${MARK_E}`));
        c.路径 = file;
        msg = [`并进总 skill「${c.伞}」：写了一页参考 ${file}，目录里加了一行。`, head,
          c.伞新建 ? `总 skill 是新建的：${u.file} 里标着「待写」的也要写——description 写这一类活的总说明和触发词（agent 靠它决定要不要用；目标 300 字符，不超过 400，不写做法和坑）。` : `总 skill 原来的 SKILL.md 已备份：${backup}。这一页别处没有的触发词补 1–2 个进它的 description，能替换就不追加（目标 300 字符，不超过 400）。`,
          '依据：', ...src, done].filter(Boolean);
      } else {

        backup = exists(u.file) ? backupOf(u.file) : '';
        const dir = path.join(retroDir(p), '待并入'); ensureDir(dir);
        file = path.join(dir, `${id}-${c.伞}-${c.名称}.md`);
        if (!exists(file)) writeAtomic(file, page);
        c.伞托管 = false; c.路径 = file;
        msg = [`「${c.伞}」不是台账建的总 skill（可能归别人管），工具没动它。这一页先写在：${file}`, head,
          `写完以后按规矩：能直接改的，把这一页放进 ${path.join(u.dir, 'references')}\\，在它的 SKILL.md 里加一行目录（${line}）；要投提案的就投提案。`,
          '依据：', ...src, `${done}（放进去了直接 done；投了提案加 --说明 "提案在 …"）`].filter(Boolean);
      }
    } else if (c.改进) {
      const k = listSkills(root).find(x => x.folder === c.改进 || x.name === c.改进);
      if (!k) throw new Error(`skill 位置里找不到「${c.改进}」了`);
      file = path.join(k.path, 'SKILL.md');
      backup = backupOf(file);
      c.路径 = path.dirname(file);
      const sz = skillSize(k.path);

      if (sz.paged && (!c.备份页 || !exists(c.备份页))) {
        const bd = path.join(retroDir(p), '技能备份', `${k.folder}-${stamp()}-分页`);
        for (const [rel, f] of Object.entries(skillMds(k.path))) if (rel !== 'SKILL.md') { ensureDir(path.dirname(path.join(bd, ...rel.split('/')))); fs.copyFileSync(f, path.join(bd, ...rel.split('/'))); }
        c.备份页 = bd;
      }
      if (!c.原哈希们) c.原哈希们 = mdHashes(k.path);
      const hits = searchSkill(k.path, `${c.标题} ${c.说明}`);
      const big = sz.pages.slice().sort((a, b) => b.size - a.size)[0];
      msg = [`改进已有的 skill：${file}`, `原件已备份：${backup}${c.备份页 ? `；分页备份在 ${c.备份页}` : ''}`, head,
        `现在：SKILL.md ${kb(sz.size)}${sz.paged ? `，${sz.pages.length} 页分页（最大 ${big.rel} ${kb(big.size)}）` : '，没有分页'}`,
        ...sz.warns.map(w => `⚠ ${w}`),
        '写法照 PROTOCOL-收尾.md「往已有 skill 里补内容：先并后加」：先拿症状词搜这个 skill，已有同一个坑就并进那一条，和旧说法冲突就改旧的那条（再全文搜一遍旧数值），确实没有才新增。',
        hits.length ? `工具按标题找到的相近段落（只是线索，要自己读）：\n${hits.map(h => `- ${h.rel}:${h.line}　${h.text}`).join('\n')}` : '',
        sz.paged ? '这个 skill 有分页：正文写进对应主题那一页，SKILL.md 的索引只加一行（症状 → 一句结论 → 读哪一页），不在文末加块。'
          : rules ? '' : `没有分页、也没有规矩文件：不删原有内容，在 SKILL.md 末尾加一段带标记的补充（<!-- ${blockTag(p, id)} start --> … <!-- ${blockTag(p, id)} end -->），写清是从${where}来的、补了什么。`,
        `每一条：标题写症状；写「适用」（软件版本、通道、渲染器）；现象、原因、做法、验证；来源只留一句「${p.cross ? `跨项目总结「${p.名称 || p.name}」` : (readProjectCard(p).fields.名称 || path.basename(p.root))} ${id}」。不手写条数。`,
        c.类型 ? `这是跨项目的「${c.类型}」：${POINT}${c.类型 === '路由' ? '改的是窄 skill 的话（给它补路由），只改 description 和「什么时候用 / 不该用」：用户会怎么说、什么情况走它、不该用时去哪；正文不动；description 补 1–2 个别处没有的触发词，能替换就不追加，不超过 400 字符。' : ''}` : '',
        c.查重 ? `查重时说的差别：${c.查重}` : '',
        `要补的：${c.标题}——${c.说明}`, '依据：', ...src,
        `${done}（没改原件、改成投提案的话加 --说明 "…" 写清去向）`].filter(Boolean);
    } else {
      const dir = path.join(root, c.名称); file = path.join(dir, 'SKILL.md');
      if (c.状态 !== '在写' && exists(dir)) throw new Error(`skill 位置里已经有「${c.名称}」了：换名字（hub skill propose --改 ${id} --名称 …），或改成在它上面改进`);
      if (!exists(file)) {
        ensureDir(dir);
        writeAtomic(file, ['---', `name: ${c.名称}`, `description: ${yq(c.说明)}`, '---', '',
          `# ${c.标题}`, '', `> ${meta.replace('最后验证', '执行前提：（待写：要用到的软件、插件、脚本或路径；没有就写"无"）｜最后验证')}`, '',
          `<!-- 工具生成的骨架：把标着 待写 的括号换成实际内容（用不上的那一节整节删掉），写完运行 hub skill done ${id} ${scopeArg(p)} --by ${by}。这行注释可以删 -->`, '',
          ...(c.类型 ? [`<!-- ${c.类型}类 skill：${POINT} -->`, '', ...kindBody(c.类型), '## 依据（来自视觉工作室，留着方便以后查来源）', `${where}：`, ...src, ''] : pageBody('用'))].join('\n'));
      }
      c.路径 = dir;
      msg = [`新建了 skill 骨架：${file}`, head, c.类型 ? `跨项目的「${c.类型}」：${POINT}description 里写清用户会怎么说、碰上什么情况先读它。` : '', c.查重 ? `查重时说的差别：${c.查重}` : '', '把标着「待写」的括号换成实际内容；description 那一行写得具体些（做什么 + 什么时候用），agent 靠它决定要不要用这个 skill。',
        '需要脚本或参考资料的，放进同一个文件夹（scripts\\、references\\），在 SKILL.md 里写明什么时候读。', '依据：', ...src, done].filter(Boolean);
    }
    if (c.状态 !== '在写') { c.状态 = '在写'; c.记录 = [...(c.记录 || []), `${now()} ${by} 开始写（${c.改进 ? '补进 ' + c.改进 : DEST_NAME[dest]}${dest === '并入' ? ' ' + c.伞 : ''}）`]; }
    c.文件 = file;
    writeJSON(retroFiles(p).候选, data);
    return { cand: c, file, backup, rules, text: msg.join('\n') };
  });
}

const leftTodo = t => (String(t || '').replace(/<!--[\s\S]*?-->/g, '').match(/（待写[^）]*）/g) || []).length;
function checkSkillFile(file, { sameName = true } = {}) {
  const problems = [];
  if (!exists(file)) return [`找不到 ${file}`];
  const m = readSkillMeta(file) || {};
  const folder = path.basename(path.dirname(file));
  if (!m.name) problems.push(`${file} 开头缺少 name`);
  else if (sameName && m.name !== folder) problems.push(`name（${m.name}）要和文件夹名（${folder}）一样`);
  if (!m.description) problems.push(`${file} 开头缺少 description`);
  else if (m.description.length > 1024) problems.push('description 超过 1024 个字符');
  return problems;
}

export function finishSkill(p, id, by, { 说明 = '' } = {}) {
  if (!by) throw new Error('要写明是谁（--by …）');
  return withLock(p.lock, () => {
    const data = loadCands(p);
    const c = data.候选.find(x => x.id === id);
    if (!c) throw new Error(`没有这个候选：${id}`);
    if (c.状态 !== '在写') throw new Error(`${id} 是「${c.状态}」${c.状态 === '要' ? '：先 hub skill write ' + id : ''}`);
    const dest = destOf(c);
    const problems = []; const warnings = [];
    if (dest === '案例') {
      const f = c.文件 || c.路径;
      if (!exists(f)) problems.push(`找不到 ${f}`);
      else { const n = leftTodo(readText(f, '')); if (n) problems.push(`还有 ${n} 处标着「待写」的没写`); }
    } else if (dest === '并入') {
      const u = umbrellaInfo(c.伞);
      const pageRel = `references/${c.名称}.md`;
      const inUmb = path.join(u.dir || '', ...pageRel.split('/'));
      if (c.伞托管) {
        if (!exists(inUmb)) problems.push(`找不到 ${inUmb}`);
        else { const n = leftTodo(readText(inUmb, '')); if (n) problems.push(`这一页还有 ${n} 处标着「待写」的没写`); }
        problems.push(...checkSkillFile(u.file));
        const t = readText(u.file, '') || '';
        const n2 = leftTodo(t); if (n2) problems.push(`总 skill 的 SKILL.md 还有 ${n2} 处标着「待写」的没写`);
        if (exists(u.file) && !t.includes(pageRel)) problems.push(`总 skill 的目录里没有这一页（${pageRel}）`);
        if (exists(u.file)) warnings.push(...skillSize(u.dir).warns);
      } else {
        const f = c.文件 || c.路径;
        if (!exists(f)) problems.push(`找不到 ${f}`);
        else { const n = leftTodo(readText(f, '')); if (n) problems.push(`这一页还有 ${n} 处标着「待写」的没写`); }
        if (!exists(inUmb) && !说明) problems.push(`还没放进「${c.伞}」（${inUmb}）。按规矩投了提案的话加 --说明 "提案在 …"`);
        if (exists(inUmb)) c.路径 = inUmb;
      }
    } else {
      const file = path.join(c.路径 || '', 'SKILL.md');
      problems.push(...checkSkillFile(file, { sameName: !c.改进 }));
      if (exists(file)) {
        const t = readText(file, '') || '';
        const n = leftTodo(t); if (n) problems.push(`还有 ${n} 处标着「待写」的没写`);
        if (c.改进) {

          const now2 = c.原哈希们 ? mdHashes(c.路径) : null;
          const changed = now2 ? Object.keys({ ...c.原哈希们, ...now2 }).some(r => c.原哈希们[r] !== now2[r]) : c.原哈希 ? hashOf(file) !== c.原哈希 : true;
          if (!changed && !说明) problems.push(`原来的 SKILL.md${c.备份页 ? ' 和分页' : ''}都没改过。补充写进去了吗？如果按规矩改成了投提案，加 --说明 "提案在 …"`);
          if (c.备份页 && c.备份 && exists(c.备份) && blockCount(t) > blockCount(readText(c.备份, ''))) warnings.push('这个 skill 有分页：正文应该写进对应的分页，SKILL.md 的索引只加一行，不在文末加块');
        } else if (!t.includes(id) && !t.includes('依据')) warnings.push('SKILL.md 里没看到「依据」一节，来源最好留着');
        warnings.push(...skillSize(c.路径).warns);
        if (c.类型) {

          const refs = skillRefs(c.路径);
          if (refs.miss.length) warnings.push(`指向的 skill 找不到：${refs.miss.slice(0, 6).join('、')}——名字写错了，或者那个 skill 已经改名 / 合并了`);
          if (!c.改进 && ['骨架', '流程', '路由'].includes(c.类型) && !refs.hit.length) warnings.push(`这个${c.类型}类 skill 一个窄 skill 都没指向：做法要写成「去哪个 skill」，不复述`);
          if (c.改进 && c.类型 === '路由' && c.备份 && exists(c.备份) && (readSkillMeta(c.备份) || {}).description === (readSkillMeta(file) || {}).description) warnings.push('description 没改：如果是给窄 skill 补路由，主要改的就是它（用户会怎么说、什么情况走它、不该用时去哪）');
        }
      }
    }
    if (problems.length) throw new Error(`还不能算写完：\n- ${problems.join('\n- ')}`);
    c.状态 = '已写'; c.完成 = now();
    c.记录 = [...(c.记录 || []), `${now()} ${by} 写完${说明 ? '：' + String(说明).replace(/\s+/g, ' ') : ''}`];
    writeJSON(retroFiles(p).候选, data);
    return { cand: c, warnings };
  });
}

function spanDays(a, b) { const x = parseTime(a), y = parseTime(b); return x && y ? Math.max(1, Math.round((y - x) / 86400000) + 1) : 0; }
function otherProjectItems(p, { cases = false, cands = false } = {}) {
  const out = [];
  let ps = []; try { ps = listProjects({ includeSample: false }).projects; } catch {}
  for (const x of ps) {
    if (path.resolve(x.root) === path.resolve(p.root)) continue;
    const q = projectAt(x.root);
    try { for (const e of listExp(q)) out.push({ 项目: x.name, id: e.id, 类: e.类, 内容: e.内容 }); } catch {}
    try { for (const h of handoffPits(q)) out.push({ 项目: x.name, id: h.id, 类: '交班的坑', 内容: h.内容 }); } catch {}
    try { for (const d of deskPits(q).pits) out.push({ 项目: x.name, id: d.msg, 类: '软件坑', 内容: d.text }); } catch {}
    if (cases) try { for (const k of listCases(q)) out.push({ 项目: x.name, id: k.id || k.名称, 类: '案例', 内容: `${k.标题} ${(k.text.match(/^> 一句话：(.+)$/m) || [])[1] || ''}`, file: k.file }); } catch {}
    if (cands) try { for (const k of listCandidates(q)) if (!['撤回', '不要'].includes(k.状态)) out.push({ 项目: x.name, id: k.id, 类: '候选', 内容: k.标题 }); } catch {}
  }
  return out;
}

export function buildRetro(p) {
  const pc = readProjectCard(p); const f = pc.fields; const pname = f.名称 || p.name;
  const cards = listCards(p);
  const of = t => cards.filter(c => c.type === t);
  const exps = listExp(p); const pits = handoffPits(p, cards);
  const dp = deskPits(p);
  const lines = of('L');
  const lname = id => (lines.find(l => l.id === id) || {}).fields?.名称 || (id === '全局' ? '全局' : id || '未归线');
  const times = cards.map(c => c.fields.创建).concat(f.创建).filter(Boolean).sort();
  const last = cards.map(c => c.fields.更新).concat(f.更新).filter(Boolean).sort().pop() || '';
  const count = t => { const cs = of(t); if (!cs.length) return ''; const by = {}; for (const c of cs) if (c.fields.状态) by[c.fields.状态] = (by[c.fields.状态] || 0) + 1; return `${TYPES[t].name} ${cs.length}${Object.keys(by).length ? `（${Object.entries(by).map(([k, v]) => k + ' ' + v).join('、')}）` : ''}`; };
  const out = [];
  out.push(`# 复盘素材：${pname}`, '');
  out.push(`> 工具生成（hub retro），每次重新生成会覆盖，别在这里写东西。agent 照这一页写复盘（\`_hub/收尾/复盘.md\`）、挑 skill 候选；要细节再按编号读卡（\`_hub/卡/编号.md\`）。`, '');
  out.push(`生成：${now()}｜项目状态：${normProjectStatus(f.状态)}｜时间：${(times[0] || '').slice(0, 10)} → ${last.slice(0, 10)}${times[0] ? `（${spanDays(times[0], last)} 天）` : ''}`);
  if (f.规格) out.push(`规格：${f.规格}`);
  const one = getSection(pc.body, '一句话'); if (one && !/^（/.test(one)) out.push(`一句话：${cut(one, 200)}`);
  out.push(`卡片：${['V', 'R', 'D', 'W', 'H', 'C', 'J'].map(count).filter(Boolean).join('；') || '还没有'}`);
  const people = {}; for (const c of cards) { const w = c.fields.执行人 || c.fields.接手; if (w) people[w] = (people[w] || 0) + 1; }
  if (Object.keys(people).length) out.push(`谁做的（按卡数）：${Object.entries(people).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join('、')}`);
  out.push('');

  out.push(`## 1. 经验（hub exp ${exps.length} 条，desk 软件坑 ${dp.pits.length} 条）`);
  out.push(`### desk 交活附的软件坑`);
  if (!dp.ok) out.push(`（${dp.note}）`);
  else if (!dp.pits.length) out.push(`（${dp.note || '绑定这个项目的群里没有 [软件坑] 行'}）`);
  for (const d of dp.pits) out.push(`- ${d.msg}［${d.group}｜${d.sender}｜${new Date(d.ts).toLocaleString('sv-SE').slice(0, 10)}］${cut(d.text, 240)}`);
  if (dp.pits.length) out.push('（M 号是 desk 消息号，不能直接当候选的 --来源：要用哪条，先 `hub exp` 归档拿到 E 号，或引对应的版本 / 工作包 / 交班卡）');
  if (!exps.length) out.push('（hub exp 没记过：日常坑改写在 desk 交活回复里，见上面；收尾确认过的经验再用 hub exp 归档）');
  for (const k of ['坑', '好用', '流程']) {
    const es = exps.filter(e => e.类 === k); if (!es.length) continue;
    out.push(`### ${k}`);
    for (const e of es) out.push(`- ${e.id}［${[e.by, ...e.卡, ...e.软件].filter(Boolean).join('｜')}］${cut(e.内容, 240)}`);
  }
  const odd = exps.filter(e => !['坑', '好用', '流程'].includes(e.类));
  for (const e of odd) out.push(`- ${e.id}［${e.类}｜${e.by}］${cut(e.内容, 240)}`);
  out.push('');

  out.push(`## 2. 交班卡里写的坑（${pits.length} 条）`);
  if (!pits.length) out.push('（没有）');
  for (const h of pits.slice(-40)) out.push(`- ${h.id}［${[h.by, lname(h.线) !== '未归线' ? lname(h.线) : '', h.工作包, String(h.时间).slice(5, 10)].filter(Boolean).join('｜')}］${cut(h.内容, 200)}`);
  out.push('');

  const ds = of('D').filter(d => d.fields.状态 !== '撤销');
  out.push(`## 3. 定下来的事（决定 ${ds.length}${of('D').length > ds.length ? `，另有撤销 ${of('D').length - ds.length}` : ''}）`);
  if (!ds.length) out.push('（没有）');
  for (const d of ds) { const t = getSection(d.body, '内容'); out.push(`- ${d.id}［${lname(d.fields.线)}］${cut(d.fields.标题, 60)}${t ? '：' + cut(t, 120) : ''}`); }
  for (const d of of('D').filter(d => d.fields.状态 === '撤销')) out.push(`- ${d.id}（撤销了）${cut(d.fields.标题, 60)}`);
  out.push('');

  out.push('## 4. 返工和来回');
  const V = of('V'); const R = of('R'); const C = of('C');
  const annLines = v => (getSection(v.body, '批注') || '').split('\n').filter(l => /^- A\d+/.test(l));
  for (const l of [...lines, { id: '', fields: { 名称: '未归线' } }]) {
    const vs = V.filter(v => (v.fields.线 || '') === l.id);
    const rs = R.filter(r => (r.fields.线 || '') === l.id);
    if (!vs.length && !rs.length) continue;
    const fin = vs.filter(v => v.fields.状态 === '定稿').map(v => v.id);
    const dead = vs.filter(v => v.fields.状态 === '废弃').length;
    const anns = vs.reduce((n, v) => n + annLines(v).length, 0);
    const chain = vs.length > 1 ? `（${vs.slice(0, 12).map(v => v.id).join('→')}${vs.length > 12 ? '→…' : ''}）` : '';
    out.push(`- ${l.id ? l.id + ' ' : ''}${l.fields.名称}：${vs.length} 版${chain}${fin.length ? `，定稿 ${fin.join('、')}` : '，还没定稿'}${dead ? `，废弃 ${dead}` : ''}；需求 ${rs.length}${anns ? `；用户批注 ${anns} 条` : ''}`);
  }
  const voided = R.filter(r => r.fields.状态 === '作废');
  if (voided.length) out.push(`- 作废的需求 ${voided.length}：${voided.slice(0, 10).map(r => `${r.id} ${cut(r.fields.标题, 24)}`).join('｜')}${voided.length > 10 ? '…' : ''}`);
  if (C.length) {

    const byL = {}; for (const c of C) { const k = lname(c.fields.线); byL[k] = (byL[k] || 0) + 1; }
    const bySrc = {}; for (const c of C) { const k = c.fields.来源 || '没写来源'; (bySrc[k] ||= []).push(c); }
    const srcText = Object.entries(bySrc).map(([k, v]) => `${k} ${v.length}`).join('、');
    out.push(`- 没登记就改了的（补录卡）${C.length} 张，按来源：${srcText}；按线：${Object.entries(byL).map(([k, v]) => `${k} ${v}`).join('、')}。`);
    out.push('  - 来源「扫描」= 扫描发现的新文件 / 改动，常是 agent 自己存的工程或渲染，不等于用户手改；判断谁动的手看卡里的说明和时间，别按张数直接算成「用户还得自己动手」。');
    for (const [k, v] of Object.entries(bySrc)) out.push(`  - ${k}：${v.slice(-6).map(c => `${c.id} ${cut(c.fields.标题, 24)}`).join('｜')}`);
  }
  if (!V.length && !R.length) out.push('（还没有版本和需求）');
  out.push('');

  const lab = labelLines(V, R);
  out.push('### 你的打分和归因（质量、贴合 1–5；归因里只有「执行没做好」「理解偏了」算在执行方头上）');
  out.push(...(lab.length ? lab : ['（还没有版本打过分、标过归因：在看板版本卡上点几下就有，不是必填）']));
  out.push('');

  const chk = checkStatLines(p, cards);
  if (chk.length) { out.push('### 检查和审核（自查 / 脚本 / 独立审核的结论，和你的评价对不对得上；每个包出了几版、你插手几次）'); out.push(...chk); out.push(''); }

  const annR = R.filter(r => /批注/.test(r.fields.来源 || ''));
  out.push(`## 5. 用户在画面上指出的问题（批注转的需求 ${annR.length}）`);
  if (!annR.length) out.push('（没有）');
  for (const r of annR.slice(-30)) out.push(`- ${r.id}［${r.fields.状态}｜${r.fields.来源}］${cut(r.fields.标题, 90)}`);
  out.push('');

  const dr = deskRetro(p);
  out.push(`## 5b. 你在 desk 群里的追问和纠正（${dr.followUps.length} 条${dr.groups.length ? `，群 ${dr.groups.join('、')}` : ''}）`);
  if (!dr.ok || !dr.groups.length) out.push(`（${dr.note || '没有'}）`);
  else {
    out.push('「说的是」= 被引用消息的作者（谁的活），「交给」= @ 到的人。要看原话前后文用 `desk msgs <席位> <消息编号>`。');
    out.push('', '| 席位 | 职位 | 用户派活 | 被问 | 交活 | 被追问/纠正 |', '|---|---|---|---|---|---|');
    for (const s of dr.seats) out.push(`| ${s.agent} | ${s.role || ''} | ${s.tasks} | ${s.asks} | ${s.delivered} | ${s.followUps} |`);
    out.push('');
    for (const f of dr.followUps) out.push(`- ${f.msg} ${new Date(f.ts).toISOString().slice(5, 10)}${f.annotation ? '［聊天批注］' : ''}${f.client ? '［甲方］' : ''} 说的是 ${f.about.join('、')}${f.to.length && f.to.join() !== f.about.join() ? ` → 交给 ${f.to.join('、')}` : ''}：${f.text}`);
  }
  out.push('');

  const SHOT_ROLE = /^(s|sc|镜)\s*\d+/i; const NOT_EXPERT = new Set(['中台']);
  const exMap = new Map(); try { for (const e of listExperts()) exMap.set(String(e.名字 || '').trim(), e); } catch {   }
  const exCands = (dr.seats || []).filter(s => s.role ? !SHOT_ROLE.test(s.role) && !NOT_EXPERT.has(s.role) : s.tasks >= 10);
  out.push(`## 5c. 专家候选（${exCands.length}）`);
  if (!exCands.length) out.push('（没有：desk 里没有不按镜头分活的职位，也没有派活 10 次以上的无职位席位）');
  else {
    out.push('专家档案名就用 desk 职位名：以后给哪个席位设这个职位，就是继续用这个专家。建档、改档都要用户同意（`--用户同意 "原话"`），规矩照 `PROTOCOL-专家.md` 第 3 节写，依据从 5b 里这个席位被纠正的那几条取。');
    if (exMap.size) out.push(`已有专家档案（先看能不能对上，对得上就把职位设成这个名字、改档补规矩，别重复建）：${[...exMap.keys()].join('、')}`);
    for (const s of exCands) {
      const ex = s.role ? exMap.get(s.role) : null;
      const ev = dr.followUps.filter(f => f.about.includes(s.agent)).slice(-6).map(f => f.msg).join('、');
      const stat = `派活 ${s.tasks}、被问 ${s.asks}、交活 ${s.delivered}、被追问/纠正 ${s.followUps}`;
      if (ex) out.push(`- **${s.role}**（${s.agent}；${stat}）：已有专家档案「${s.role}」（${ex.状态 || '试用'}，第 ${ex.修订 || 1} 版）。把这次被纠正的做法补进规矩 / 验收：\`hub expert edit "${s.role}" --规矩 … --原因 "依据：${ev || '5b'}" --用户同意 "…" --by 你\`${ev ? `；依据 ${ev}` : ''}`);
      else if (s.role) out.push(`- **${s.role}**（${s.agent}；${stat}）：还没有同名专家档案。建议按职位名建：\`hub expert new "${s.role}" --执行端 … --适合 … --技能 … --规矩 … --验收 … --原因 "依据：${ev || '5b'}" --用户同意 "…" --by 你\`${ev ? `；依据 ${ev}` : ''}`);
      else out.push(`- ${s.agent}（没设职位；${stat}）：活多但没职位。先问用户这类活叫什么（职位名 = 专家名），在 desk 给它设上职位，再按上面建档${ev ? `；依据 ${ev}` : ''}`);
    }
  }
  out.push('');

  const sw = {}; const tl = {};
  for (const v of V) { for (const s of A(v.fields.软件)) sw[s] = (sw[s] || 0) + 1; for (const t of A(v.fields.工具)) tl[t] = (tl[t] || 0) + 1; }
  out.push('## 6. 用到的软件和工具（按版本数）');
  out.push(`- 软件：${Object.entries(sw).map(([k, v]) => `${k} ${v}`).join('、') || '版本卡里没写'}`);
  out.push(`- 工具 / skill：${Object.entries(tl).map(([k, v]) => `${k} ${v}`).join('、') || '版本卡里没写'}`);
  const su = skillUsage(p, [pname]);
  if (!su.ok) out.push(`- 使用登记：${su.note}`);
  else if (!su.rows.length) out.push('- 使用登记：这个项目没有登记（未观测，不等于没用）');
  else { out.push(`- 使用登记（${su.rows.length} 条）：`); for (const r of su.rows) out.push(`  - ${r.skill}${r.id ? ' ' + r.id : ''}［${r.agent}｜${String(r.time).slice(0, 10)}］${cut(r.result, 120)}`); }
  out.push('');

  const J = of('J');
  if (J.length) {
    out.push(`## 7. 别人给的东西（到货 ${J.length} 批）`);
    for (const j of J.slice(-12)) out.push(`- ${j.id}［${j.fields.状态}｜${j.fields.来源 || '没写来源'}${j.fields.提供方 ? '｜' + j.fields.提供方 : ''}］${cut(j.fields.标题, 40)} → ${A(j.fields.去向).join('、') || '—'}`);
    out.push('');
  }

  if (of('F').length) {
    try {
      const st = fbStats(p); const n = k => st.rows.reduce((m, r) => m + (r[k] || 0), 0);
      out.push(`## 甲方反馈（项目反馈待办 ${st.rows.length} 轮）`);
      out.push(`- 原话 ${n('原话')} 条，待办 ${n('待办')} 条（完成 ${n('完成')}、不做 ${n('不做')}、没完成 ${n('待做') + n('改好了')}）；重复提 ${st.关系.重复}、推翻以前的 ${st.关系.推翻}、细化 ${st.关系.细化}`);
      if (st.chains.length) out.push(`- 变化链 ${st.chains.length} 条（同一件事前后改过几次）`);
      out.push('- 细节：hub fb summary（写进 _hub/收尾/项目反馈统计.md）；用户要需求偏移总结时照 PROTOCOL-收尾.md「项目反馈总结」写', '');
    } catch {}
  }

  const mine = [...exps.map(e => ({ id: e.id, 类: e.类, 内容: e.内容 })), ...pits.map(h => ({ id: h.id, 类: '交班的坑', 内容: h.内容 })), ...dp.pits.map(d => ({ id: d.msg, 类: '软件坑', 内容: d.text }))].map(x => ({ ...x, g: grams(x.内容) }));
  const rep = [];
  for (let i = 0; i < mine.length; i++) for (let j = i + 1; j < mine.length; j++) { if (mine[i].id === mine[j].id) continue; const s = similar(mine[i].g, mine[j].g); if (s >= 0.4) rep.push(`- ${mine[i].id} ≈ ${mine[j].id}：${cut(mine[i].内容, 60)}`); }
  const others = otherProjectItems(p, { cases: true }).map(x => ({ ...x, g: grams(x.内容) }));
  const cross = [];
  for (const m of mine) {
    const hits = others.map(o => ({ o, s: similar(m.g, o.g) })).filter(x => x.s >= 0.4).sort((a, b) => b.s - a.s).slice(0, 3);
    if (hits.length) cross.push({ m, hits, n: new Set(hits.map(h => h.o.项目)).size });
  }
  cross.sort((a, b) => b.n - a.n);
  out.push('## 8. 反复出现的（最值得写成 skill）');
  if (!rep.length && !cross.length) out.push('（没找到明显重复的）');
  if (rep.length) { out.push('这个项目里说了不止一次的：'); out.push(...rep.slice(0, 12)); }
  if (cross.length) {
    out.push('别的项目里也出现过的：');
    for (const x of cross.slice(0, 12)) out.push(`- ${x.m.id} ${cut(x.m.内容, 50)} ≈ ${x.hits.map(h => `${h.o.项目} ${h.o.id}${h.o.类 === '案例' ? '［案例］' : ''}（${cut(h.o.内容, 30)}）`).join('；')}`);
    const promo = cross.filter(x => x.hits.some(h => h.o.类 === '案例'));
    if (promo.length) out.push(`其中 ${promo.length} 条碰上了别的项目存的案例：第二次碰上了，该升级——提候选时并进总 skill 或做成独立 skill，依据里写上那个案例。`);
  }
  out.push('');

  const root = skillsRoot(); const rules = skillsRules();
  const skills = listSkills(root);
  out.push(`## 9. 已有的 skill（查重用）`);
  if (!root) out.push('这台电脑还没定 skill 放在哪。写之前要问用户（看板「经验 · 收尾」里能设）。');
  else {
    out.push(`skill 位置：${root}（${skills.length} 个）${rules ? `｜写之前先读这台电脑的规矩：${rules}` : ''}`);
    const items = [...mine.map(m => m.g), ...ds.map(d => grams(`${d.fields.标题} ${getSection(d.body, '内容')}`)), ...V.map(v => grams(`${v.fields.标题} ${A(v.fields.软件).join(' ')} ${A(v.fields.工具).join(' ')}`))];
    const ranked = skills.map(k => { const g = grams(`${k.name.replace(/-/g, ' ')} ${k.description}`); return { ...k, s: items.reduce((m, x) => Math.max(m, similar(g, x)), 0) + (A(Object.keys(tl)).some(t => t === k.folder || t === k.name) ? 1 : 0) }; }).sort((a, b) => b.s - a.s);
    const umbs = new Map(listUmbrellas(root).map(k => [k.folder, k]));
    const tag = k => (umbs.has(k.folder) ? `［总 skill，${(umbs.get(k.folder).页 || []).length} 页参考］` : '');
    const top = ranked.filter(k => k.s >= 0.2).slice(0, 15);

    const sizeTag = k => { const z = skillSize(k.path); return `［SKILL.md ${kb(z.size)}${z.paged ? `，${z.pages.length} 页分页` : ''}${z.over ? `，⚠ 超线：先整理再往里加` : ''}］`; };
    if (top.length) { out.push('和这个项目沾边的：'); for (const k of top) out.push(`- ${k.folder}${tag(k)}${sizeTag(k)}：${cut(k.description, 90)}`); }
    const rest = ranked.filter(k => !top.includes(k));
    if (rest.length) out.push(`其他：${rest.map(k => k.folder + (umbs.has(k.folder) ? '［总］' : '')).join('、')}`);
    if (umbs.size) out.push(`总 skill（窄的做法可以并进去当一页参考）：${[...umbs.keys()].join('、')}`);
  }
  out.push('');

  const cands = listCandidates(p);
  out.push(`## 10. 已有的 skill 候选（${cands.length}）`);
  if (!cands.length) out.push('（还没有）');
  for (const c of cands) out.push(`- ${c.id} ${c.名称}「${c.标题}」［${c.状态}｜${c.范围 || '没写范围'}｜${c.改进 ? '改进 ' + c.改进 : DEST_NAME[destOf(c)]}${destOf(c) === '并入' ? ' ' + c.伞 : ''}${c.复用 ? `｜别的项目出现过 ${c.复用.项目数} 个` : ''}］依据 ${A(c.来源).join(',')}`);
  const myCases = listCases(p);
  if (myCases.length) out.push(`这个项目已经存的案例：${myCases.map(k => `${k.id} ${k.标题}`).join('；')}`);
  out.push('');

  const files = retroFiles(p);
  out.push('## 接下来');
  out.push(`1. 写复盘到 \`_hub/收尾/复盘.md\`${exists(files.复盘) ? '（已经有一份了：在原来的上面更新，别另起一份）' : ''}：一页就够——做成了什么、哪里顺、哪里来回改了几次和为什么、下次怎么做。写给用户看，大白话。`);
  out.push('2. 挑能复用的做法当候选，一个候选只管一件事。每个先想清楚**范围**和**去向**（独立 skill 的说明会常驻每个 agent 的开头，窄的多了会挑错、互相打架）：');
  out.push('   - 范围：通用（哪个项目都用得上）/ 领域（某一类活会反复用，比如 C4D→AE 衔接）/ 专项（很窄，碰上类似情况才用得上）。');
  out.push('   - 独立 skill（默认）：通用的，或第 8 节里别的项目也出现过的流程。和第 9 节已有的重复就 --改进 <已有名字>。');
  out.push('   - 并进总 skill（--并入 <总 skill 名>）：领域里的一种窄做法，写成总 skill 里的一页参考。同一类的放进同一个总 skill（第 9 节标了「总 skill」的先看能不能放）；没有就起一个这一类活的名字。');
  out.push('   - 存成案例（--去向 案例）：只在这个项目遇到过、别的项目没出现过的专项做法。不进 skill 列表，以后 hub find 搜得到。');
  out.push('   - 只是一个坑、几行就说清的：别单独提，写进对应软件 skill 的「坑」（--改进 那个 skill）。代价大的坑（丢文件、整段重渲）再少见也值得写进去。');
  out.push('   工具会算「别的项目出现过几次」：专项、0 次的建议存成案例；碰上了别的项目的案例（第 8 节），该升级。');
  out.push(`   \`hub skill propose --名称 英文名 --标题 中文标题 --说明 "做什么、什么时候用" --来源 E002,H003 --范围 领域 [--并入 总skill名 | --去向 案例] -p "${p.name}" --by 你\``);
  out.push('3. 告诉用户去 desk 群的「台账 → 复盘候选」选去向（独立 skill / 并进总 skill / 存成案例 / 不要）。用户选了的，才 `hub skill write K001`，写完 `hub skill done K001`。');
  ensureDir(retroDir(p));
  const text = out.join('\n') + '\n';
  writeAtomic(files.素材, text);
  return { file: files.素材, text, stats: { 经验: exps.length, 交班坑: pits.length, 软件坑: dp.pits.length, 决定: ds.length, 重复: rep.length, 跨项目: cross.length, 已有skill: skills.length, 候选: cands.length } };
}

export function retroInfo(p) {
  const files = retroFiles(p);
  const st = f => { try { return fs.statSync(f).mtimeMs; } catch { return 0; } };
  const root = skillsRoot();
  const skills = listSkills(root);
  const names = new Set(skills.map(k => k.folder));
  const cands = listCandidates(p).map(c => ({ ...c, 去向: destOf(c), 已有同名: destOf(c) === 'skill' && !c.改进 && names.has(c.名称) && c.状态 !== '已写' && c.状态 !== '在写', 依据: sourceLines(p, A(c.来源)) }));
  return {
    经验: listExp(p), 交班坑: handoffPits(p), 候选: cands,
    案例: listCases(p).map(k => ({ id: k.id, 名称: k.名称, 标题: k.标题, file: k.file })),
    总skill: root ? listUmbrellas(root).map(k => ({ name: k.folder, 页: (k.页 || []).length, description: k.description })) : [],
    技能位置: root, 技能规矩: skillsRules(), 已有skill: skills.length,
    复盘: exists(files.复盘) ? { text: readText(files.复盘, '') || '', 时间: st(files.复盘) } : null,
    素材: exists(files.素材) ? { 时间: st(files.素材) } : null,
  };
}
