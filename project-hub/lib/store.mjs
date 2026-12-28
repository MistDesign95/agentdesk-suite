import { guardHqClose } from './hq-policy.mjs';

import {readGoals,guardAlignment} from './goal-state.mjs';
import fs from 'node:fs';
import { prepareVersionSources, SOURCE_SECTION } from './timeline-source.mjs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { parseCard, serializeCard, setSection, appendToSection, getSection } from './fm.mjs';
import { closeoutRows, entrySlots } from './entry.mjs';
import { checkRequirementParent, checkVersionLine, shotIds } from './shot.mjs';
import { TYPES, COMMON_TAIL, LIST_FIELDS, PATH_LIST_FIELDS, USER_ONLY, USER_ONLY_FIELDS, normLabel, normCriteria, isUser, ID_RE, fmtId, typeOf, LINE_STATUSES, FORMAT_VERSION, PROJECT_STATUSES, normProjectStatus } from './schema.mjs';
import { now, ensureDir, exists, readText, readJSON, writeAtomic, writeJSON, withLock, splitList, rel, idCompare } from './util.mjs';

export const TOOL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const DEFAULT_CONFIG = {
  协作根: path.join(TOOL_DIR, '.local', 'projects'),
  端口: 17820,
  显示样板: false,
  快照: { 单文件上限MB: 800, 每文件保留天数: 14, 项目总上限MB: 6000, 刷新间隔分钟: 60 },
  扫描忽略: ['_hub', '.git', '.hub', 'node_modules', '__pycache__', 'Adobe After Effects 自动保存', 'Adobe After Effects Auto-Save', 'backup', '* 日志', '*Logs', 'Thumbs.db', 'desktop.ini', '.DS_Store', '~$*', '*.tmp', '*.lock', '*.crdownload'],
};

export function userConfigDir() { return path.join(TOOL_DIR, '.local'); }
export const LOCAL_FILE = () => process.env.HUB_LOCAL_FILE || path.join(userConfigDir(), 'settings.json');
export const LOCAL_NOTE = () => process.env.HUB_LOCAL_NOTE || path.join(userConfigDir(), 'notes.md');
let _cfg = null;
export function config() {
  if (_cfg) return _cfg;
  const shared = readJSON(path.join(TOOL_DIR, 'config.json'), {}) || {};
  const local = readJSON(LOCAL_FILE(), {}) || {};
  _cfg = { ...DEFAULT_CONFIG, ...shared, ...local, 快照: { ...DEFAULT_CONFIG.快照, ...(shared.快照 || {}), ...(local.快照 || {}) } };
  if (process.env.HUB_ROOT) _cfg.协作根 = path.resolve(process.env.HUB_ROOT);
  if (_cfg.协作根 && !path.isAbsolute(_cfg.协作根)) _cfg.协作根 = path.resolve(TOOL_DIR, _cfg.协作根);
  if (process.env.HUB_PORT) _cfg.端口 = +process.env.HUB_PORT;
  return _cfg;
}
export function resetConfig() { _cfg = null; }
export function readLocal() { return readJSON(LOCAL_FILE(), {}) || {}; }
export function saveLocal(patch) { writeJSON(LOCAL_FILE(), { ...readLocal(), ...patch }); resetConfig(); }
export function collabRoot() { return config().协作根 || ''; }
export function isConfigured() { const r = collabRoot(); return !!r && path.isAbsolute(r); }

export function setCollabRoot(dir) {
  const d = String(dir || '').trim().replace(/^"|"$/g, '');
  if (!d || !path.isAbsolute(d)) throw new Error('要写完整的文件夹路径');
  if (path.resolve(d) !== DEFAULT_CONFIG.协作根 && (path.resolve(d) === TOOL_DIR || path.resolve(d).startsWith(TOOL_DIR + path.sep))) throw new Error('项目文件夹不能放在工具文件夹里面');
  ensureDir(d);
  saveLocal({ 协作根: path.resolve(d) });
  return path.resolve(d);
}

export function libraryRoot() { const c = config(); if (c.通用素材库) return c.通用素材库; return isConfigured() ? path.join(collabRoot(), '_通用素材') : ''; }
export function isLibrary(p) { const l = libraryRoot(); return !!l && !!p && path.resolve(p.root) === path.resolve(l); }
export function setLibraryRoot(dir) {
  const d = String(dir || '').trim().replace(/^"|"$/g, '');
  if (!d) { saveLocal({ 通用素材库: '' }); return libraryRoot(); }
  if (!path.isAbsolute(d)) throw new Error('通用素材库要写完整路径');
  ensureDir(d); saveLocal({ 通用素材库: path.resolve(d) }); return path.resolve(d);
}

export function skillsRoot() { return process.env.HUB_SKILLS_DIR || config().技能位置 || ''; }
export function skillsRules() { return config().技能规矩 || ''; }
export function setSkillsRoot(dir, rules) {
  const clean = v => String(v || '').trim().replace(/^"|"$/g, '');
  const patch = {};
  if (dir !== undefined) {
    const d = clean(dir);
    if (d && !path.isAbsolute(d)) throw new Error('skill 位置要写完整路径（盘符开头的那种）');
    if (d) ensureDir(d);
    patch.技能位置 = d ? path.resolve(d) : '';
  }
  if (rules !== undefined) {
    const r = clean(rules);
    if (r && !path.isAbsolute(r)) throw new Error('规矩文件要写完整路径');
    if (r && !exists(r)) throw new Error(`找不到这个文件：${r}`);
    patch.技能规矩 = r ? path.resolve(r) : '';
  }
  saveLocal(patch);
  return { 技能位置: skillsRoot(), 技能规矩: skillsRules() };
}
export function globalStateDir() { return isConfigured() ? path.join(collabRoot(), '.hub') : path.join(os.tmpdir(), 'project-hub'); }
export function sampleRoot() { return path.join(TOOL_DIR, 'test'); }

export function projectAt(root) {
  root = path.resolve(root);
  const hub = path.join(root, '_hub');
  return {
    root, hub,
    name: path.basename(root),
    card: path.join(hub, '项目.md'),
    cards: path.join(hub, '卡'),
    lines: path.join(hub, '线'),
    history: path.join(hub, '历史'),
    samples: path.join(hub, '小样'),
    previews: path.join(hub, '预览'),
    inbox: path.join(hub, '收件箱'),
    state: path.join(hub, '.state'),
    canvas: path.join(hub, '画布.canvas'),
    lock: path.join(hub, '.state', 'lock'),
  };
}
export function isProject(root) { return exists(path.join(root, '_hub', '项目.md')); }

export function listProjects({ includeSample = config().显示样板 } = {}) {
  const root = collabRoot();
  const out = { projects: [], others: [], needSetup: !isConfigured() };
  let ents = [];
  try { ents = fs.readdirSync(root, { withFileTypes: true }); } catch {}
  for (const e of ents) {
    if (!e.isDirectory() || e.name.startsWith('.') || e.name.startsWith('_')) continue;
    const p = path.join(root, e.name);
    if (isProject(p)) out.projects.push(summary(projectAt(p)));
    else out.others.push({ name: e.name, root: p });
  }
  if (includeSample) {
    let s = [];
    try { s = fs.readdirSync(sampleRoot(), { withFileTypes: true }); } catch {}
    for (const e of s) {
      const p = path.join(sampleRoot(), e.name);
      if (e.isDirectory() && isProject(p)) out.projects.push({ ...summary(projectAt(p)), sample: true });
    }
  }
  out.projects.sort((a, b) => (b.updated || '').localeCompare(a.updated || ''));
  const lib = libraryRoot();
  out.library = lib && isProject(lib) ? { ...summary(projectAt(lib)), library: true } : null;
  return out;
}
function summary(p) {
  const pc = readProjectCard(p);
  let updated = pc.fields.更新 || pc.fields.创建 || '';
  try {
    for (const f of fs.readdirSync(p.cards)) {
      const st = fs.statSync(path.join(p.cards, f));
      const t = new Date(st.mtimeMs);
      const s = now(t);
      if (s > updated) updated = s;
    }
  } catch {}
  return { name: pc.fields.名称 || p.name, folder: p.name, root: p.root, status: normProjectStatus(pc.fields.状态), 建议: normProjectStatus(pc.fields.建议, ''), updated };
}

export function openProject(arg) {
  if (!isConfigured() && arg && !path.isAbsolute(arg)) throw new Error('这台电脑还没设置项目文件夹：在看板里选，或运行 hub setup <文件夹完整路径>');
  if (['通用素材库', '素材库', '@库', '库'].includes(arg)) { const l = libraryRoot(); if (!l || !isProject(l)) throw new Error('通用素材库还没建：运行 hub lib'); return projectAt(l); }
  if (!arg) {

    let d = process.cwd();
    for (let i = 0; i < 12; i++) {
      if (isProject(d)) return projectAt(d);
      const up = path.dirname(d); if (up === d) break; d = up;
    }
    throw new Error(`没指定项目（用 -p 项目名）。可选：${listProjects().projects.map(x => x.folder).join('、') || '（还没有项目）'}`);
  }
  if ((path.isAbsolute(arg) || arg.includes('/') || arg.includes('\\')) && isProject(arg)) return projectAt(arg);
  const cand = path.join(collabRoot(), arg);
  if (isProject(cand)) return projectAt(cand);
  const all = listProjects({ includeSample: true }).projects;
  const hit = all.find(x => x.name === arg || x.folder === arg) || all.find(x => x.name.includes(arg) || x.folder.includes(arg));
  if (hit) return projectAt(hit.root);
  throw new Error(`找不到项目「${arg}」。可选：${all.map(x => x.folder).join('、') || '（还没有项目）'}`);
}

export function readProjectCard(p) {
  const t = readText(p.card, '');
  const c = parseCard(t);
  return { ...c, file: p.card, id: '项目', type: 'P' };
}
export function writeProjectCard(p, fields, body, order) {
  writeAtomic(p.card, serializeCard(fields, body, order));
}

export function setProjectStatus(p, status, by, why = '', closeout = null) {
  if (!by) throw new Error('要写明是谁（--by …）');
  const st = normProjectStatus(status, '');
  if (!st) throw new Error(`项目状态只能是：${PROJECT_STATUSES.join(' / ')}`);
  return withLock(p.lock, () => {
    const c = readProjectCard(p);
    const f = { ...c.fields }; let body = c.body;
    const old = normProjectStatus(f.状态);
    if (closeout !== null) {
      if (!isUser(by) || old !== '进行中' || st !== '已完成') throw new Error('请重新查看项目状态后收束');
      const rows = closeoutRows(entrySlots(listCards(p, { type: 'V' })));
      if (JSON.stringify(rows) !== JSON.stringify(closeout)) throw new Error('成果已更新，请重新查看收束清单');
      const receipts = rows.map(row => {
        const [line, key] = JSON.parse(row.identity);
        const name = key.startsWith('version:') ? row.title : key.replace(/^dir:/, '');
        const carry = row.version !== row.adopted ? ` · 遗留 ${row.version}（${row.state}）` : '';
        return `- ${line || '未归线'} · ${name} · ${row.adopted ? '采用 ' + row.adopted : '未采用'}${carry}`;
      });
      body = appendToSection(body, '收束清单', [`### ${now()} · ${by}`, ...(receipts.length ? receipts : ['本次没有成果'])].join('\n'));
    }
    const tail = why ? `（${String(why).replace(/\s+/g, ' ').slice(0, 200)}）` : '';
    if (!isUser(by)) {
      if (old === st) return { status: old, 建议: '', warnings: [`项目已经是「${st}」`] };
      f.建议 = st; f.更新 = now();
      body = appendToSection(body, '记录', `- ${now()} ${by} 建议 项目状态→${st}${tail}`);
      writeProjectCard(p, f, body, c.order);
      return { status: old, 建议: st, warnings: ['项目状态只有用户能定，已记为建议（用户在看板上点一下就能采纳）'] };
    }
    const sug = normProjectStatus(f.建议, '');
    if (old === st && !sug) return { status: st, 建议: '', warnings: [] };
    if (old === st) body = appendToSection(body, '记录', `- ${now()} ${by} 没采纳建议（项目状态→${sug}）${tail}`);
    else body = appendToSection(body, '记录', `- ${now()} ${by} 项目状态：${old}→${st}${tail}`);
    f.状态 = st; delete f.建议; f.更新 = now();
    writeProjectCard(p, f, body, c.order);
    return { status: st, 建议: '', warnings: [] };
  });
}

export function projectStatusLog(p, { limit = 10 } = {}) {
  let body = ''; try { body = readProjectCard(p).body; } catch { return []; }
  const out = [];
  for (const l of body.split('\n')) {
    const m = l.match(/^- (\d{4}-\d{2}-\d{2} \d{2}:\d{2}) (\S+) 项目状态：(\S+?)→(\S+?)(?:（(.*)）)?\s*$/);
    if (m && PROJECT_STATUSES.includes(m[3]) && PROJECT_STATUSES.includes(m[4])) out.push({ 时间: m[1], by: m[2], 从: m[3], 到: m[4], 说明: m[5] || '' });
  }
  return out.reverse().slice(0, limit);
}

export function initProject(root, { 名称, 规格 = '', 一句话 = '', by = '用户' } = {}) {
  const p = projectAt(root);
  if (isProject(root)) throw new Error(`这里已经是项目了：${root}`);
  for (const d of [p.cards, p.lines, p.history, p.samples, p.previews, p.inbox, p.state, path.join(root, '_临时存储')]) ensureDir(d);
  const fields = { 类型: '项目', 名称: 名称 || p.name, 状态: '进行中', 规格, 外部素材: [], 格式版本: String(FORMAT_VERSION), 创建: now(), 更新: now() };
  const body = `## 一句话\n${一句话 || '（这个项目要做成什么，一两句）'}\n\n## 备注\n\n## 记录\n- ${now()} ${by} 新建项目\n`;
  writeProjectCard(p, fields, body, Object.keys(fields));
  writeAtomic(path.join(p.inbox, '说明.txt'), '把要登记的渲染、截图、小样丢进这个文件夹，下次刷新看板或 agent 开工时会自动登记。\n');
  writeAtomic(path.join(p.history, '说明.txt'), '这里是工具自动存的历史：\n- 名字@V007 = 第 7 号版本登记时的存档（不会自动删）\n- 名字@YYYY-MM-DD = 当天自动快照；名字@YYYY-MM-DD_1530 = agent 改之前的备份（按保留天数自动清理）\n要回到旧版，在看板上点那个版本的「恢复为工作版本」，不要直接拖出来覆盖。\n');
  return p;
}

export function cardPath(p, id) {
  const t = typeOf(id);
  if (t === 'L') return path.join(p.lines, `${id}.md`);
  if (!t) throw new Error(`编号格式不对：${id}（应像 V007、R012、L01）`);
  return path.join(p.cards, `${id}.md`);
}

const CARD_CACHE = new Map();
const statKey = st => `${st.mtimeMs}|${st.size}|${st.ino}`;
const copyParsed = c => ({ ...c, fields: Object.fromEntries(Object.entries(c.fields).map(([k, v]) => [k, Array.isArray(v) ? [...v] : v])), order: Array.isArray(c.order) ? [...c.order] : c.order, errors: Array.isArray(c.errors) ? [...c.errors] : c.errors });
function loadCardFile(full) {
  const st = fs.statSync(full); const k = statKey(st);
  const hit = CARD_CACHE.get(full);
  if (hit && hit.k === k) return { c: copyParsed(hit.c), mtime: st.mtimeMs, miss: false };
  const c = parseCard(readText(full, ''));
  CARD_CACHE.set(full, { k, c: copyParsed(c) });
  return { c, mtime: st.mtimeMs, miss: true };
}

const DISK_LOADED = new Set(); const MISSES = new Map();
const diskCacheFile = p => path.join(p.state, '卡缓存.json');
const writableProject = p => { try { return !path.resolve(p.root).startsWith(path.resolve(sampleRoot()) + path.sep) && fs.statSync(p.state).isDirectory(); } catch { return false; } };
function loadDiskCache(p) {
  if (DISK_LOADED.has(p.hub)) return; DISK_LOADED.add(p.hub);
  const d = readJSON(diskCacheFile(p), null); if (!d || d.版本 !== 1 || !d.卡) return;
  for (const [r, e] of Object.entries(d.卡)) { const full = path.join(p.hub, ...r.split('/')); if (!CARD_CACHE.has(full) && e && e.k && e.c) CARD_CACHE.set(full, e); }
}
function saveDiskCache(p, files) {
  if (!writableProject(p)) return;
  const out = {};
  for (const full of files) { const e = CARD_CACHE.get(full); if (e) out[rel(p.hub, full)] = e; }
  try { writeAtomic(diskCacheFile(p), JSON.stringify({ 说明: '工具自动生成的读卡缓存（按修改时间核对，删了也没关系，下次会重建）', 版本: 1, 卡: out })); } catch {}
}

export function clearCardCache() { CARD_CACHE.clear(); DISK_LOADED.clear(); MISSES.clear(); }

export function readCard(p, id) {
  const f = cardPath(p, id);
  let r; try { r = loadCardFile(f); } catch { throw new Error(`没有这张卡：${id}`); }
  return { id, type: typeOf(id), ...r.c, file: f, mtime: r.mtime };
}
export function tryReadCard(p, id) { try { return readCard(p, id); } catch { return null; } }

export function listCards(p, { type = null } = {}) {
  const out = [];
  loadDiskCache(p);
  let miss = 0; const seen = [];
  const dirs = type === 'L' ? [p.lines] : type ? [p.cards] : [p.cards, p.lines];
  for (const d of dirs) {
    let fsx = [];
    try { fsx = fs.readdirSync(d); } catch {}
    for (const f of fsx) {
      if (!f.endsWith('.md')) continue;
      const id = f.slice(0, -3);
      const t = typeOf(id);
      if (!t || (type && t !== type)) continue;
      try {
        const full = path.join(d, f);
        const r = loadCardFile(full);
        if (r.miss) miss++; seen.push(full);
        out.push({ id, type: t, ...r.c, file: full, mtime: r.mtime });
      } catch {}
    }
  }

  if (!type) {
    const n = (MISSES.get(p.hub) || 0) + miss; MISSES.set(p.hub, n);
    if (n >= 20 || (miss && !exists(diskCacheFile(p)))) { saveDiskCache(p, seen); MISSES.set(p.hub, 0); }
  }
  return out.sort((a, b) => idCompare(a.id, b.id));
}

function nextNumber(p, letter) {
  let max = 0;
  const d = letter === 'L' ? p.lines : p.cards;
  let fsx = [];
  try { fsx = fs.readdirSync(d); } catch {}
  if (letter === 'L') { try { fsx = fsx.concat(fs.readdirSync(path.join(d, '已删除'))); } catch {} }
  for (const f of fsx) {
    const m = f.match(letter === 'L' ? /^L(\d+)(?:_\d+)?\.md$/ : new RegExp(`^${letter}(\\d+)\\.md$`));
    if (m) max = Math.max(max, +m[1]);
  }
  return max + 1;
}

function normalizeFields(fields) {
  const out = {};
  for (const [k, v] of Object.entries(fields || {})) {
    if (v === undefined) continue;
    if (k === '镜头') out[k] = shotIds(v);
    else if (k === '上级') out[k] = String(v ?? '').trim().toUpperCase();
    else out[k] = LIST_FIELDS.has(k) ? splitList(v, { paths: PATH_LIST_FIELDS.has(k) }) : (Array.isArray(v) ? v.join('、') : String(v));
  }
  return out;
}

function guardVersionLine(p, fields, id = '') {
  if (!fields.文件?.length || !/^L\d+$/i.test(fields.线 || '')) return;
  checkVersionLine(p.root, fields, listCards(p, { type: 'L' }), listCards(p, { type: 'V' }).filter(version => version.id !== id), listCards(p, { type: 'R' }));
}

export function versionProof(p,f) {
  return [...new Set([].concat(f.文件||[],f.小样||[],f.预览||[]))].flatMap(rel=>{
    const file=path.resolve(p.root,rel);
    if(!file.startsWith(path.resolve(p.root)+path.sep)) return [];
    try {const st=fs.statSync(file);return st.isFile()?[{rel,size:st.size,mtime:Math.round(st.mtimeMs)}]:[];} catch{return [];}
  });
}
export function createCard(p, letter, { fields = {}, sections = {}, sources = [], by } = {}) {
  if (String(letter).toUpperCase() === 'W' && ['完成', '关闭'].includes(String(fields.状态 || '').trim())) guardHqClose(p, by);
  if (!by) throw new Error('要写明是谁（--by 用户 / Claude / Codex …）');
  const T = TYPES[letter];
  if (!T) throw new Error(`没有这种卡：${letter}（可用：${Object.keys(TYPES).join(' ')}）`);
  fields = normalizeFields(fields);
  if (!fields.标题) throw new Error('卡片要有标题（--标题 …）');
  if (fields.状态 && T.statuses.length && !T.statuses.includes(fields.状态)) throw new Error(`${T.name}卡的状态只能是：${T.statuses.join(' / ')}`);
  if (fields.状态 && (USER_ONLY[letter] || []).includes(fields.状态) && !isUser(by)) throw new Error(`「${fields.状态}」只有用户能定。agent 可以用 hub propose 提议。`);

  for (const k of USER_ONLY_FIELDS[letter] || []) {
    if (fields[k] == null || fields[k] === '' || (Array.isArray(fields[k]) && !fields[k].length)) { delete fields[k]; continue; }
    if (!isUser(by)) throw new Error(`「${k}」只有用户能打（版本的打分和归因是用户的评价）。登记版本时写 --技能、--模型 就行`);
    const r = normLabel(k, fields[k]); if (r.error) throw new Error(r.error); fields[k] = r.value;
  }

  if (letter === 'W' && sections.完成标准) sections = { ...sections, 完成标准: normCriteria(sections.完成标准).text };
  if (fields.工作包) fields.工作包 = String(fields.工作包).trim().toUpperCase();
  return withLock(p.lock, () => {
    ensureDir(p.cards);
    let n = nextNumber(p, letter);
    let id, file;
    for (let tries = 0; ; tries++) {
      id = fmtId(letter, n); file = cardPath(p, id);
      if (!exists(file)) break;
      n++; if (tries > 1000) throw new Error('编号分配失败');
    }
    const f = { id, 类型: T.name };
    for (const k of T.fields) f[k] = fields[k] ?? (LIST_FIELDS.has(k) ? [] : '');
    for (const [k, v] of Object.entries(fields)) if (!(k in f)) f[k] = v;
    if (letter === 'R') {
      if (f.上级) checkRequirementParent(id, f.上级, parent => tryReadCard(p, parent));
      for (const field of ['上级', '镜头', '对象']) if (!f[field]?.length) delete f[field];
    }
    if (letter==='V') {
      guardVersionLine(p, f);
      const provenance = prepareVersionSources(p, f, sources);
      sections = { ...sections };
      delete sections[SOURCE_SECTION];
      if (provenance.length) sections[SOURCE_SECTION] = JSON.stringify(provenance);
      delete f.提交工作包要求;
      f.提交目标版=String(readGoals(p).目标.length);
      f.提交凭据=JSON.stringify(versionProof(p,f));
      const pack=/^W\d+$/i.test(f.工作包||'')?tryReadCard(p,f.工作包):null;
      f.提交目标线=f.线||pack?.fields.线||'全局';
      if(pack)f.提交工作包要求=JSON.stringify({工作包:pack.id,标题:pack.fields.标题,要做:getSection(pack.body,'要做'),完成标准:getSection(pack.body,'完成标准')});
    }
    if (T.statuses.length && !fields.状态) f.状态 = letter === 'V' && isUser(by) ? '当前' : T.defaultStatus;
    if ('执行人' in f && !f.执行人 && (letter === 'V' || letter === 'H')) f.执行人 = by;
    if (letter === 'R' && !f.来源) f.来源 = by;
    f.创建 = now(); f.更新 = now(); f.用户改过 = [];
    if (letter === 'D' && !f.线) f.线 = '全局';
    let body = '';
    for (const s of T.sections) body = setSection(body, s, sections[s] || '', { before: null });
    for (const [k, v] of Object.entries(sections)) if (!T.sections.includes(k)) body = setSection(body, k, v, { before: null });
    body = setSection(body, '记录', `- ${now()} ${by} 新建`, { before: null });
    const order = ['id', '类型', ...T.fields, ...Object.keys(f).filter(k => !['id', '类型', ...T.fields, ...COMMON_TAIL].includes(k)), ...COMMON_TAIL];
    fs.writeFileSync(file, serializeCard(f, body, order), { encoding: 'utf8', flag: 'wx' });
    return readCard(p, id);
  });
}

export function updateCard(p, id, { fields = {}, sections = {}, note = '', reviewSlot = null, goalGuard = false, closeConsent = '' } = {}, by) {
  if (!by) throw new Error('要写明是谁（--by …）');
  const warnings = [];
  return withLock(p.lock, () => {
    const c = readCard(p, id);
    if (goalGuard)guardAlignment(p,c,listCards(p,{type:'R'}));
    if (reviewSlot) {
      const slot = entrySlots(listCards(p, { type: 'V' })).find(s => s.identity === reviewSlot.identity);
      if (slot?.current.id !== id || slot.state !== reviewSlot.state || !['需修改', '待你审阅'].includes(slot.state)) throw new Error('该成果已更新，请重新打开审阅');
    }
    const T = TYPES[c.type];
    const f = { ...c.fields };
    let body = c.body;
    const locked = new Set(splitList(f.用户改过));
    const recs = [];
    const user = isUser(by);
    for (let [k, raw] of Object.entries(normalizeFields(fields))) {
      if (k === '工作包') raw = raw.trim().toUpperCase();
      const old = f[k];
      const same = JSON.stringify(old ?? (LIST_FIELDS.has(k) ? [] : '')) === JSON.stringify(raw);
      if (same && !(reviewSlot && k === '状态' && raw === '当前' && !locked.has(k))) continue;
      if (['id', '类型', '创建', '更新', '用户改过','提交目标版','提交目标线','提交凭据','提交工作包要求'].includes(k)) { warnings.push(`「${k}」由工具维护，不能改`); continue; }
      if (k === '状态') {
        if (c.type === 'W' && ['完成', '关闭'].includes(raw)) guardHqClose(p, by, closeConsent);
        const allowed = c.type === 'L' ? LINE_STATUSES : (T ? T.statuses : []);
        if (allowed.length && !allowed.includes(raw)) { warnings.push(`状态只能是：${allowed.join(' / ')}`); continue; }
        if (!user && (USER_ONLY[c.type] || []).includes(raw)) {
          warnings.push(`「${raw}」只有用户能定，已记为建议`);
          recs.push(`- ${now()} ${by} 建议 状态→${raw}`); f.建议 = raw; continue;
        }
      }
      if ((USER_ONLY_FIELDS[c.type] || []).includes(k)) {
        const r = normLabel(k, raw); if (r.error) { warnings.push(r.error); continue; }
        if (!user) { warnings.push(`「${k}」只有用户能打，已记为建议`); recs.push(`- ${now()} ${by} 建议 ${k}→${fmtVal(r.value)}`); continue; }
        if (JSON.stringify(old ?? (LIST_FIELDS.has(k) ? [] : '')) === JSON.stringify(r.value)) continue;
        f[k] = r.value; locked.add(k); recs.push(`- ${now()} ${by} ${k}：${fmtChange(old, r.value)}`); continue;
      }
      if (!user && locked.has(k)) {
        warnings.push(`「${k}」用户改过，agent 不覆盖，已记为建议`);
        recs.push(`- ${now()} ${by} 建议 ${k}→${fmtVal(raw)}`); continue;
      }
      f[k] = raw;
      if (user) locked.add(k);
      if (k === '状态' && f.建议 && user) delete f.建议;
      recs.push(`- ${now()} ${by} ${k}：${fmtChange(old, raw)}`);
    }
    if (c.type === 'R' && f.上级 && f.上级 !== c.fields.上级) checkRequirementParent(c.id, f.上级, parent => tryReadCard(p, parent));
    if (c.type === 'V' && (f.线 !== c.fields.线 || f.文件 !== c.fields.文件)) guardVersionLine(p, f, c.id);
    for (let [s, text] of Object.entries(sections || {})) {
      if (text == null) continue;
      if (c.type === 'W' && s === '完成标准' && String(text).trim()) { const nc = normCriteria(text); text = nc.text; warnings.push(...nc.warnings); }
      if (getSection(body, s) === String(text).trim()) continue;

      const lockKey = s === '进度' ? '进度' : '正文';
      if (!user && locked.has(lockKey)) {
        warnings.push(`${lockKey === '进度' ? '进度' : '正文'}用户改过，agent 不覆盖「${s}」，已追加到记录`);
        recs.push(`- ${now()} ${by} 补充（${s}）：${String(text).replace(/\s+/g, ' ').slice(0, 300)}`); continue;
      }
      body = setSection(body, s, text, { before: '记录' });
      if (user) locked.add(lockKey);
      recs.push(`- ${now()} ${by} 改了「${s}」`);
    }
    if (note) recs.push(`- ${now()} ${by} ${String(note).replace(/\s+/g, ' ')}`);
    if (!recs.length) return { card: c, warnings };
    for (const r of recs) body = appendToSection(body, '记录', r);
    f.更新 = now();
    f.用户改过 = [...locked];
    const cur = fs.statSync(c.file).mtimeMs;
    if (cur !== c.mtime) throw new Error(`卡片 ${id} 刚被别人改过，请重试`);
    writeAtomic(c.file, serializeCard(f, body, c.order));
    return { card: readCard(p, id), warnings };
  });
}
function fmtVal(v) { if (Array.isArray(v)) return v.length ? v.join(',') : '空'; return v === '' || v == null ? '空' : String(v); }

export function fmtChange(old, raw) {
  const a = fmtVal(old), b = fmtVal(raw);
  if (a.length + b.length <= 300 || !(Array.isArray(old) || Array.isArray(raw))) return `${a}→${b}`;
  const A = [].concat(old || []), B = [].concat(raw || []);
  const add = B.filter(x => !A.includes(x)), gone = A.filter(x => !B.includes(x));
  const few = xs => xs.slice(0, 3).join('、') + (xs.length > 3 ? ` 等 ${xs.length} 项` : '');
  return `${A.length} 项→${B.length} 项${add.length ? `（加了 ${few(add)}）` : ''}${gone.length ? `（去掉 ${few(gone)}）` : ''}`;
}

export function noteCard(p, id, text, by) { return updateCard(p, id, { note: text }, by); }

export function setToolSection(p, id, name, text) {
  return withLock(p.lock, () => {
    const c = readCard(p, id);
    let body = c.body;
    const cur = getSection(body, name);
    if (!text && !cur) return c;
    body = text ? setSection(body, name, text, { before: '记录' }) : body.replace(new RegExp(`## ${name}\\n[\\s\\S]*?(?=\\n## |$)`), '').replace(/\n{3,}/g, '\n\n');
    writeAtomic(c.file, serializeCard({ ...c.fields, 更新: now() }, body, c.order));
    return readCard(p, id);
  });
}

export function setToolCard(p, id, { fields = {}, sections = {} } = {}) {
  return withLock(p.lock, () => {
    const c = readCard(p, id);
    let body = c.body;
    for (const [k, v] of Object.entries(sections)) {
      body = v ? setSection(body, k, v, { before: '记录' }) : body.replace(new RegExp(`## ${k}\\n[\\s\\S]*?(?=\\n## |$)`), '').replace(/\n{3,}/g, '\n\n');
    }
    writeAtomic(c.file, serializeCard({ ...c.fields, ...fields, 更新: now() }, body, c.order));
    return readCard(p, id);
  });
}

export function createLine(p, { 名称, 路径 = [], 上游 = [], 镜头, 目标 = '', by }) {
  if (!by) throw new Error('要写明是谁（--by …）');
  if (!名称) throw new Error('执行线要有名称');
  名称 = String(名称).trim();

  if (/^L\d+$/i.test(名称)) throw new Error(`「${名称}」是线的编号，不能当新线的名字。要改这条线：hub line-edit ${名称.toUpperCase()} --路径 … / --名称 … / --目标 …`);
  if (/^(全局|未归线)$/.test(名称)) throw new Error(`「${名称}」不能当线名`);
  return withLock(p.lock, () => {
    ensureDir(p.lines);
    const exist = listCards(p, { type: 'L' }).find(l => l.fields.名称 === 名称);
    if (exist) throw new Error(`已经有这条线：${exist.id} ${名称}`);
    const n = nextNumber(p, 'L');
    const id = `L${String(n).padStart(2, '0')}`;
    const f = { id, 类型: '线', 名称, 状态: '进行中', 路径: splitList(路径), 上游: splitList(上游), 创建: now(), 更新: now(), 用户改过: [] };
    if (镜头 !== undefined) f.镜头 = shotIds(镜头);
    const body = `## 目标\n${目标 || '（这条线要做成什么）'}\n\n## 备注\n\n## 记录\n- ${now()} ${by} 新建\n`;
    fs.writeFileSync(cardPath(p, id), serializeCard(f, body, Object.keys(f)), { encoding: 'utf8', flag: 'wx' });
    return readCard(p, id);
  });
}

export function lineName(p, lid, linesCache) {
  if (!lid) return '未归线';
  if (lid === '全局') return '全局';
  const ls = linesCache || listCards(p, { type: 'L' });
  const l = ls.find(x => x.id === lid || x.fields.名称 === lid);
  return l ? l.fields.名称 : lid;
}

export function resolveLine(p, v) {
  if (!v) return '';
  if (v === '全局') return '全局';
  const ls = listCards(p, { type: 'L' });
  const l = ls.find(x => x.id === v || x.fields.名称 === v);
  if (!l) throw new Error(`没有这条线：${v}（现有：${ls.map(x => `${x.id} ${x.fields.名称}`).join('、') || '无，先用 hub line 建'}）`);
  return l.id;
}

export function relPath(p, abs) { return rel(p.root, abs); }
