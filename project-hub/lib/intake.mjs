import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { TOOL_DIR, listCards, createCard, updateCard, readCard, tryReadCard, resolveLine, collabRoot, isProject, setToolSection, setToolCard, libraryRoot, isLibrary, projectAt } from './store.mjs';
import { ZONE, OPEN_J, isUser, USER } from './schema.mjs';
import { walk, readJSON, writeJSON, writeAtomic, readText, ensureDir, exists, now, fmtSize, fromRel, rel, sleepSync } from './util.mjs';
import { logEvent, archiveForVersion } from './history.mjs';
import { getSection } from './fm.mjs';
import { tryFileLock } from './lock.mjs';
import { libraryTree } from './library.mjs';
import { isIndexArtifact, markArrived } from './libindex.mjs';
import { markRegistered, refreshIndex } from './scan.mjs';
import { packageTimelineSources } from './timeline-source.mjs';
import { localAssetPath, lockedAsset, noteLockedUpdate, replaceAsset, restoreAsset } from './asset-history.mjs';

export const PACKAGE_EXT = ['.aep', '.aepx', '.prproj', '.c4d', '.blend', '.spine', '.hip', '.hiplc', '.ma', '.mb', '.max', '.nk', '.drp'];
const ARCHIVE_RE = /\.(zip|rar|7z|tar|tgz|tar\.gz)$/i;
const JUNK_RE = /^(__MACOSX|\.DS_Store|Thumbs\.db|desktop\.ini|~\$.*|\._.*)$/i;
const ACTIONS = ['放入', '整包', '新项目', '丢弃', '留下'];
const stableMs = () => (process.env.HUB_INTAKE_STABLE_MS != null ? +process.env.HUB_INTAKE_STABLE_MS : 20000);

export const zoneOf = p => path.join(p.root, ZONE);
const dirOf = p => path.join(p.hub, '到货');
const jsonOf = (p, jid) => path.join(dirOf(p), `${jid}.json`);
export const planFileOf = (p, jid) => path.join(dirOf(p), `${jid}-方案.md`);
const stateOf = p => path.join(p.state, '临时存储.json');
const posix = s => String(s || '').replace(/\\/g, '/');

export const LIB = '@库';
const inLib = d => { const x = posix(d); return x === LIB || x.startsWith(LIB + '/'); };
export function resolveDst(p, dst) {
  const d = posix(dst);
  if (inLib(d)) { const lib = libraryRoot(); if (!lib) throw new Error('还没设置通用素材库'); return path.join(lib, ...d.slice(LIB.length).split('/').filter(Boolean)); }
  return fromRel(p.root, d);
}

const PACK_WALK = { ignoreDir: n => isIndexArtifact(n, true), ignoreFile: n => isIndexArtifact(n, false) };
function samePack(a, b) {
  const fa = walk(a, PACK_WALK), fb = walk(b, PACK_WALK);
  if (fa.length !== fb.length) return false;
  const mb = new Map(fb.map(f => [f.rel, f.size]));
  if (fa.some(f => mb.get(f.rel) !== f.size)) return false;
  return fa.every(f => hashFile(path.join(a, ...f.rel.split('/'))) === hashFile(path.join(b, ...f.rel.split('/'))));
}

const useFile = () => path.join(libraryRoot(), '.库', '使用.json');
function libUse(rel, project, jid, add = true) {
  if (!libraryRoot()) return;
  const f = useFile(); const d = readJSON(f, { 说明: '通用素材库里每个包被哪些项目用着（工具维护）', 包: {} }) || { 包: {} };
  const k = posix(rel).replace(/^@库\/?/, '');
  const e = d.包[k] || (d.包[k] = { 项目: {} });
  if (add) { const x = e.项目[project] || (e.项目[project] = { 首次: now(), 到货: [] }); if (!x.到货.includes(jid)) x.到货.push(jid); }
  else { delete e.项目[project]; if (!Object.keys(e.项目).length) delete d.包[k]; }
  ensureDir(path.dirname(f)); writeJSON(f, d);
}

const fpFile = () => path.join(libraryRoot(), '.库', '指纹.json');
function libIndex() { return readJSON(fpFile(), null) || { 说明: '通用素材库里每个包 / 文件的指纹，用来认出重复（工具维护；直接往库里拷了东西可以运行 hub lib reindex 重建）', 包: {} }; }
export function fingerprint(abs) {
  const st = fs.statSync(abs);
  if (!st.isDirectory()) return { 指纹: `md5:${hashFile(abs)}`, 文件数: 1, 大小: st.size };
  const files = walk(abs, PACK_WALK);
  return { 指纹: crypto.createHash('sha1').update(files.map(f => `${f.rel}:${f.size}`).sort().join('\n')).digest('hex'), 文件数: files.length, 大小: files.reduce((a, f) => a + f.size, 0) };
}
function libFind(fp) {
  const lib = libraryRoot(); if (!lib) return '';
  for (const [k, v] of Object.entries(libIndex().包)) if (v.指纹 === fp.指纹 && v.文件数 === fp.文件数 && v.大小 === fp.大小 && exists(path.join(lib, ...k.split('/')))) return k;
  return '';
}
function libIndexSet(rel, abs) {
  const lib = libraryRoot(); if (!lib) return;
  const d = libIndex(); const k = posix(rel).replace(/^@库\/?/, '');
  if (abs && exists(abs)) d.包[k] = { ...fingerprint(abs), 时间: now() }; else delete d.包[k];
  ensureDir(path.dirname(fpFile())); writeJSON(fpFile(), d);
}

export function reindexLibrary() {
  const lib = libraryRoot(); if (!lib || !exists(lib)) throw new Error('还没有通用素材库');
  const d = { ...libIndex(), 包: {} };
  const cats = new Set(libraryTree(lib).map(c => c.rel));
  const visit = rel => {
    let ents = []; try { ents = fs.readdirSync(rel ? path.join(lib, ...rel.split('/')) : lib, { withFileTypes: true }); } catch {}
    for (const e of ents) {
      if (e.name.startsWith('.') || e.name.startsWith('_') || (!rel && /\.md$/i.test(e.name))) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;

      if (e.isDirectory() && (cats.has(r) || !rel)) visit(r);
      else { try { d.包[r] = { ...fingerprint(path.join(lib, ...r.split('/'))), 时间: now() }; } catch {} }
    }
  };
  visit('');
  ensureDir(path.dirname(fpFile())); writeJSON(fpFile(), d);
  return Object.keys(d.包).length;
}
function libUsers(rel) { const d = readJSON(useFile(), null); const e = d && d.包[posix(rel).replace(/^@库\/?/, '')]; return e ? Object.keys(e.项目) : []; }

export function ensureZone(p) { try { ensureDir(zoneOf(p)); } catch {} }

function listItem(abs) {
  const st = fs.statSync(abs);
  if (!st.isDirectory()) return { files: [{ rel: '', size: st.size, mtime: Math.round(st.mtimeMs) }], dir: false };
  return { files: walk(abs, {}), dir: true };
}
function sigOf(abs) {
  const it = listItem(abs);
  let total = 0; for (const f of it.files) total += f.size;
  return { sig: crypto.createHash('sha256').update(JSON.stringify(it.files.map(f => [f.rel, f.size, f.mtime]))).digest('hex'), count: it.files.length, size: total, dir: it.dir };
}

function busyFiles(abs) {
  const it = listItem(abs); const out = [];
  for (const f of it.files.slice(0, 2000)) {
    const full = f.rel ? path.join(abs, ...f.rel.split('/')) : abs;
    try { const fd = fs.openSync(full, 'r+'); fs.closeSync(fd); } catch (e) { if (e.code === 'EBUSY') out.push(full); }
  }
  return out;
}
export function hashFile(abs) {
  const h = crypto.createHash('md5'); const buf = Buffer.alloc(4 << 20);
  const fd = fs.openSync(abs, 'r');
  try { let n; while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(n === buf.length ? buf : buf.subarray(0, n)); }
  finally { fs.closeSync(fd); }
  return h.digest('hex');
}

export function versionKey(stem) {
  const re = /(?:[\s_\-.]*(?:v|ver|版本)\s?\d+|[\s_\-.]*(?:final|最终版?|终版|定稿|修改版?|新版|副本|拷贝|copy)|[\s_\-.]*[(（]\d+[)）]|[\s_\-.]+\d{4}[\-.]?\d{2}[\-.]?\d{2}|[\s_\-.]+\d{6,8}|[\s_\-.]+\d{1,2}[.\-]\d{1,2})$/i;
  let s = String(stem);
  for (let i = 0; i < 8; i++) { const t = s.replace(re, ''); if (!t || t === s) break; s = t; }
  return s;
}
function uniqueIn(dir, name) {
  let n = name; const { name: base, ext } = path.parse(name);
  for (let i = 2; exists(path.join(dir, n)); i++) n = `${base}_${i}${ext}`;
  return n;
}
function mojibake(name) { return /�|[─-╿]{2,}|[À-ÿ]{3,}/.test(name); }
function ymd(t) { return String(t || now()).slice(0, 10).replace(/-/g, ''); }

export function rulesFile(p) {
  const own = path.join(p.hub, '存放规则.md');
  if (exists(own)) return own;
  return isLibrary(p) ? path.join(TOOL_DIR, '素材库', '存放规则.md') : path.join(TOOL_DIR, '存放规则.md');
}

export function loadRules(p) {
  const text = readText(rulesFile(p), '') || '';
  const rows = [];
  const list = s => s.split(/[,，、\s]+/).filter(Boolean);
  const term = c => {
    if (c === '含工程') return { k: 'pkg' };
    if (c === '其余') return { k: 'any' };
    let m = c.match(/^名含[:：](.+)$/); if (m) return { k: 'name', v: list(m[1]).map(x => x.toLowerCase()) };
    m = c.match(/^来源[:：](.+)$/); if (m) return { k: 'src', v: list(m[1]) };
    m = c.match(/^含[:：](.+)$/); if (m) return { k: 'has', v: list(m[1]).filter(x => x.startsWith('.')).map(x => x.toLowerCase()) };
    m = c.match(/^主要[:：](.+)$/); if (m) return { k: 'main', v: list(m[1]).filter(x => x.startsWith('.')).map(x => x.toLowerCase()) };
    const exts = list(c).filter(x => x.startsWith('.')).map(x => x.toLowerCase());
    return exts.length ? { k: 'ext', v: exts } : null;
  };
  for (const line of text.split(/\r?\n/)) {
    if (!/^\s*\|/.test(line) || /^\s*\|\s*-/.test(line)) continue;
    const cells = line.trim().replace(/^\||\|$/g, '').split('|').map(s => s.trim());
    if (cells.length < 3 || cells[0] === '类别') continue;
    const [类别, 认法, 放到] = cells;
    const groups = 认法.split(/[；;]/).map(s => s.trim()).filter(Boolean).map(g => g.split(/\s*[+＋]\s*/).map(t => term(t.trim())).filter(Boolean)).filter(g => g.length);
    const keep = /拿不准|留下|问用户/.test(放到) || !/[\w一-龥{}@]/.test(放到.replace(/[（(].*[）)]/g, ''));
    rows.push({ 类别, groups, conds: groups.flat(), 放到: keep ? '' : posix(放到).replace(/\/+$/, '') });
  }
  return rows;
}

function statsOf(abs, name) {
  let files;
  try { files = fs.statSync(abs).isDirectory() ? walk(abs, {}) : [{ rel: path.basename(abs), size: fs.statSync(abs).size }]; } catch { files = []; }
  const sizeBy = new Map(); const countBy = new Map(); let total = 0;
  for (const f of files) { const e = path.extname(f.rel).toLowerCase(); sizeBy.set(e, (sizeBy.get(e) || 0) + f.size); countBy.set(e, (countBy.get(e) || 0) + 1); total += f.size; }
  return { name: `${name} ${files.slice(0, 300).map(f => f.rel).join(' ')}`.toLowerCase(), exts: new Set(sizeBy.keys()), sizeBy, countBy, total, count: files.length,
    hasPkg: files.some(f => PACKAGE_EXT.includes(path.extname(f.rel).toLowerCase())) };
}
function matchRule(rules, { name, isPkg, src, stats }) {
  const low = String(name || '').toLowerCase(); const ext = (low.match(/\.[^./\s]+$/) || [''])[0];
  const share = vs => { if (!stats) return 0; if (stats.total > 0) return vs.reduce((a, e) => a + (stats.sizeBy.get(e) || 0), 0) / stats.total; return stats.count ? vs.reduce((a, e) => a + (stats.countBy.get(e) || 0), 0) / stats.count : 0; };
  const ok = c => {
    if (c.k === 'pkg') return isPkg && (stats ? stats.hasPkg : true);
    if (c.k === 'any') return true;
    if (c.k === 'name') return c.v.some(w => low.includes(w) || (stats && stats.name.includes(w)));
    if (c.k === 'src') return !!src && c.v.includes(src);
    if (c.k === 'has') return !!stats && c.v.some(e => stats.exts.has(e));
    if (c.k === 'main') return share(c.v) >= 0.5;
    if (c.k === 'ext') return !isPkg && c.v.includes(ext);
    return false;
  };
  for (const r of rules) if (r.groups.some(g => g.every(ok))) return r;
  return null;
}

function pack(dst, name) { if (!/\{包名\}/.test(dst)) return null; return dst.replace(/\/?\{包名\}/g, name ? `/${name}` : '').replace(/^\//, ''); }

export function sourceMatters(p, ...srcs) { return loadRules(p).some(r => r.conds.some(c => c.k === 'src' && srcs.some(s => s && c.v.includes(s)))); }

function libDst(name, stats, isPkg) {
  const lib = libraryRoot(); if (!lib) return null;
  const lp = projectAt(lib);
  const r = matchRule(loadRules(lp), { name, isPkg, stats });
  if (r && r.放到) {
    const base = pack(r.放到, isPkg ? name : '');
    const d = base != null ? (isPkg ? base : `${base}/${name}`) : `${r.放到}/${name}`;
    return { dst: `${LIB}/${d}`.replace(/\/{2,}/g, '/'), 类别: r.类别 };
  }
  return { dst: `${LIB}/${ZONE}/${name}`, 类别: '' };
}

export function fillDst(dst, j) {
  const v = { 来源: j.fields.来源 || '', 提供方: j.fields.提供方 || '', 日期: ymd(j.fields.到货) };
  return posix(dst).split('/').map(seg => {
    if (!/\{(来源|提供方|日期)\}/.test(seg)) return seg;
    return seg.replace(/\{(来源|提供方|日期)\}/g, (_, k) => v[k]).replace(/^[_\-\s]+|[_\-\s]+$/g, '').replace(/[_\-]{2,}/g, '_');
  }).filter(Boolean).join('/');
}

function loadState(p) { const s = readJSON(stateOf(p), null) || {}; return { seen: s.seen || {}, batch: s.batch || {} }; }
function saveState(p, s) { ensureDir(p.state); writeJSON(stateOf(p), s); }

export function detectIntake(p, { wait = false, by = '工具' } = {}) {
  const zone = zoneOf(p);
  if (!exists(zone)) return { 新批: [], 等待: [], 区: zone };
  for (let round = 0; round < (wait ? 4 : 1); round++) {
    const r = detectOnce(p, by);
    if (!r.等待.length || !wait) return r;
    sleepSync(Math.min(stableMs() + 500, 25000));
    if (round === 3) return r;
  }
  return detectOnce(p, by);
}
function detectOnce(p, by) {
  const zone = zoneOf(p); const st = loadState(p); const t = Date.now();
  let names = [];
  try { names = fs.readdirSync(zone).filter(n => !n.startsWith('.') && !/^(Thumbs\.db|desktop\.ini)$/i.test(n)); } catch {}
  for (const k of Object.keys(st.seen)) if (!names.includes(k)) delete st.seen[k];
  for (const k of Object.keys(st.batch)) if (!names.includes(k)) delete st.batch[k];
  const ready = []; const waiting = [];
  for (const n of names) {
    if (st.batch[n]) continue;
    let s; try { s = sigOf(path.join(zone, n)); } catch { continue; }
    const prev = st.seen[n];
    if (prev && prev.sig === s.sig && t - prev.at >= stableMs() && !busyFiles(path.join(zone, n)).length) ready.push({ name: n, ...s });
    else { st.seen[n] = { sig: s.sig, at: prev && prev.sig === s.sig ? prev.at : t }; waiting.push(n); }
  }
  const created = [];
  if (ready.length) created.push(makeBatch(p, st, ready, by));
  saveState(p, st);
  return { 新批: created, 等待: waiting, 区: zone };
}

function makeBatch(p, st, ready, by, { 来源 = '', 提供方 = '', 说明 = '' } = {}) {
  const items = ready.map(r => ({ 名称: r.name, 类型: r.dir ? '文件夹' : ARCHIVE_RE.test(r.name) ? '压缩包' : '文件', 文件数: r.count, 大小: r.size }));
  const total = items.reduce((a, b) => a + b.大小, 0); const count = items.reduce((a, b) => a + b.文件数, 0);
  const title = items.length === 1 ? items[0].名称 : `${items[0].名称} 等 ${items.length} 项`;
  const c = createCard(p, 'J', {
    fields: { 标题: title.slice(0, 60), 到货: now(), 文件数: String(count), 大小: fmtSize(total), 来源: String(来源 || ''), 提供方: String(提供方 || '') },
    sections: { 说明: String(说明 || '') || '（一句话说明：要用在哪，告诉 agent 或 hub intake info 补）' },
    by,
  });
  ensureDir(dirOf(p));
  writeJSON(jsonOf(p, c.id), { id: c.id, 到货: now(), 条目: items, 方案: null, 结果: null });
  for (const r of ready) { st.batch[r.name] = c.id; delete st.seen[r.name]; }
  logEvent(p, { 动作: '到货', 到货: c.id, 条目: items.map(i => i.名称), by });
  return c.id;
}

export function addToIntake(p, sources, { by, 来源 = '', 提供方 = '', 说明 = '' } = {}) {
  if (!by) throw new Error('要写明是谁（--by …）');
  const srcs = [].concat(sources || []).map(s => String(s).trim().replace(/^["']|["']$/g, '')).filter(Boolean);
  if (!srcs.length) throw new Error('要写素材在哪：hub intake add <文件或文件夹的完整路径> [更多…] -p 项目 --by 你');
  const zone = zoneOf(p); ensureDir(zone);
  const st = loadState(p); const names = [];
  const under = (a, b) => { const r = path.relative(b, a); return !r.startsWith('..') && !path.isAbsolute(r); };
  for (const s of srcs) {
    const abs = path.resolve(s);
    if (!exists(abs)) throw new Error(`找不到 ${s}`);
    if (under(abs, zone)) {
      const r = path.relative(zone, abs);
      if (!r || r.includes(path.sep)) throw new Error(`${s} 在临时存储区里面一层：写最上层那个文件或文件夹`);
      if (st.batch[r]) throw new Error(`${r} 已经在 ${st.batch[r]} 这一批里了：接着 hub intake plan ${st.batch[r]}`);
      names.push(r); continue;
    }
    if (under(abs, p.hub)) throw new Error(`${s} 在台账自己的文件夹里，不能当素材`);
    if (under(abs, p.root)) throw new Error(`${path.relative(p.root, abs)} 已经在项目里了：直接用，不用再走到货（要换位置用 hub move）`);
    const base = path.basename(abs); const ext = fs.statSync(abs).isDirectory() ? '' : path.extname(base); const stem = ext ? base.slice(0, -ext.length) : base;
    let name = base; for (let k = 2; exists(path.join(zone, name)) || names.includes(name); k++) name = `${stem}_${k}${ext}`;
    fs.cpSync(abs, path.join(zone, name), { recursive: true, preserveTimestamps: true, errorOnExist: true, force: false });
    names.push(name);
  }
  const ready = names.map(n => ({ name: n, ...sigOf(path.join(zone, n)) }));
  const id = makeBatch(p, st, ready, by, { 来源, 提供方, 说明 });
  saveState(p, st);
  return { id, 条目: names, 区: zone };
}

export function intakeStatus(p) {
  const st = loadState(p); let names = [];
  try { names = fs.readdirSync(zoneOf(p)).filter(n => !n.startsWith('.') && !/^(Thumbs\.db|desktop\.ini)$/i.test(n)); } catch {}
  const js = listCards(p, { type: 'J' });
  return {
    区: zoneOf(p), 有区: exists(zoneOf(p)),
    未编批: names.filter(n => !st.batch[n]),
    待处理: js.filter(j => OPEN_J.includes(j.fields.状态)).map(j => ({ id: j.id, 状态: j.fields.状态, 标题: j.fields.标题 })),
  };
}
export function readBatch(p, jid) {
  const j = readCard(p, jid);
  if (j.type !== 'J') throw new Error(`${jid} 不是到货卡`);
  const data = readJSON(jsonOf(p, jid), null);
  if (!data) throw new Error(`${jid} 的到货记录不见了（_hub/到货/${jid}.json）`);
  return { j, data };
}
function itemsOf(p, jid) { const st = loadState(p); return Object.entries(st.batch).filter(([, v]) => v === jid).map(([k]) => k); }

function extract(archive, outDir) {
  ensureDir(outDir);
  const tries = [['tar', ['-xf', archive, '-C', outDir]]];
  if (/\.zip$/i.test(archive)) {
    if (process.platform === 'win32') tries.push(['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Expand-Archive -LiteralPath '${archive.replace(/'/g, "''")}' -DestinationPath '${outDir.replace(/'/g, "''")}' -Force`]]);
    else tries.push(['unzip', ['-q', '-o', archive, '-d', outDir]]);
  }
  for (const [cmd, args] of tries) {
    try {
      const r = spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true, timeout: 30 * 60 * 1000 });
      if (r.status === 0 && fs.readdirSync(outDir).length) return { ok: true };
    } catch {}
  }
  try { fs.rmSync(outDir, { recursive: true, force: true }); } catch {}
  return { ok: false };
}

function extractArchives(p, jid, data) {
  const zone = zoneOf(p); const st = loadState(p); const notes = [];
  for (const it of data.条目) {
    if (it.类型 !== '压缩包' || it.解压到 || it.解压失败) continue;
    const src = path.join(zone, it.名称);
    if (!exists(src)) continue;
    const tmp = path.join(zone, `.解压-${jid}-${Date.now()}`);
    const r = extract(src, tmp);
    if (!r.ok) { it.解压失败 = true; notes.push(`${it.名称} 解不了：请手动解压后把解出来的东西扔进临时存储区`); continue; }
    let ents = fs.readdirSync(tmp).filter(n => n !== '__MACOSX');
    let from = tmp; let name = it.名称.replace(ARCHIVE_RE, '');
    if (ents.length === 1 && fs.statSync(path.join(tmp, ents[0])).isDirectory()) { from = path.join(tmp, ents[0]); name = ents[0]; }
    name = uniqueIn(zone, name);
    fs.renameSync(from, path.join(zone, name));
    if (from !== tmp) try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
    it.解压到 = name;
    st.batch[name] = jid;
    const s = sigOf(path.join(zone, name));
    data.条目.push({ 名称: name, 类型: '文件夹', 文件数: s.count, 大小: s.size, 来自: it.名称 });
    const bad = walk(path.join(zone, name), {}).filter(f => mojibake(f.rel)).length;
    if (bad) notes.push(`${it.名称} 解出来有 ${bad} 个文件名像乱码（压缩时的编码问题）：建议你手动解压或让对方重新打包`);
  }
  saveState(p, st);
  return notes;
}

function projectFilesBySize(p) {
  const idx = readJSON(path.join(p.state, '文件索引.json'), null);
  const map = new Map();
  const add = (r, size) => { if (!size) return; if (!map.has(size)) map.set(size, []); map.get(size).push(r); };
  if (idx && idx.文件) for (const [r, v] of Object.entries(idx.文件)) add(r, v[0]);
  else for (const f of walk(p.root, { ignoreDir: (n, rp) => rp === '_hub' || rp === ZONE || n.startsWith('.') })) add(f.rel, f.size);
  return map;
}
function hasPackage(abs) { return walk(abs, {}).some(f => PACKAGE_EXT.includes(path.extname(f.rel).toLowerCase())); }

export function draftPlan(p, jid, by, { redo = false, autoAssets = false } = {}) {
  const { j, data } = readBatch(p, jid);
  if (!OPEN_J.includes(j.fields.状态)) throw new Error(`${jid} 已经${j.fields.状态}了`);
  if (exists(planFileOf(p, jid)) && !redo) throw new Error(`${jid} 已有方案：${rel(p.root, planFileOf(p, jid))}。改完运行 hub intake check ${jid}；要重出初稿加 --重来`);
  const notes = extractArchives(p, jid, data);
  writeJSON(jsonOf(p, jid), data);
  const zone = zoneOf(p); const rules = loadRules(p); const src = j.fields.来源 || '';
  const rows = [];
  const add = r => rows.push({ n: rows.length + 1, 动作: '放入', 放到: '', 登记版本: '', 标记: '', 说明: '', ...r });
  const pkgCount = data.条目.filter(it => it.类型 === '文件夹' && exists(path.join(zone, it.名称)) && !isProject(path.join(zone, it.名称)) && hasPackage(path.join(zone, it.名称))).length;
  const lib = isLibrary(p);

  const place = (r, name, isPkg, stats) => {
    if (!r || !r.放到) return null;
    if (/\{分类\}/.test(r.放到)) { const d = libDst(name, stats, isPkg); return d && { dst: d.dst, 类别: d.类别, 待归类: !d.类别 }; }
    const base = pack(r.放到, isPkg ? name : '');
    if (isPkg) return { dst: base ?? (pkgCount > 1 ? `${r.放到}/${name}` : r.放到), 类别: r.类别 };
    return { dst: `${base ?? r.放到}/${name}`.replace(/\/{2,}/g, '/'), 类别: r.类别 };
  };
  const libTag = (pl, what) => (pl.待归类 ? `${what}：通用素材库认不出分类，先放进库的临时存储区，在库里再整理` : inLib(pl.dst) ? `${what}，放进通用素材库「${pl.类别}」` : '');
  for (const it of data.条目) {
    const abs = path.join(zone, it.名称);
    if (!exists(abs)) continue;
    if (it.类型 === '压缩包') { add({ 文件: it.名称, 动作: it.解压到 ? '丢弃' : '留下', 标记: it.解压到 ? `已解压到 ${it.解压到}` : '解不了', 说明: it.解压到 ? '压缩包原件不留，丢进回收站' : '请手动解压' }); continue; }
    if (JUNK_RE.test(it.名称)) { add({ 文件: it.名称, 动作: '丢弃', 标记: '系统垃圾文件' }); continue; }
    if (it.类型 === '文件夹') {
      if (isProject(abs)) { add({ 文件: `${it.名称}/`, 动作: '新项目', 放到: it.名称, 标记: '是台账项目', 说明: '同事用台账做的完整项目：作为新项目接入（挪到协作项目文件夹下）' }); continue; }
      const stats = statsOf(abs, it.名称);
      const rp = matchRule(rules, { name: it.名称, isPkg: true, src, stats });
      if (lib || (rp && /\{包名\}/.test(rp.放到))) {

        const pl = place(rp, it.名称, true, stats);
        if (!pl) { add({ 文件: `${it.名称}/`, 动作: '留下', 说明: '按分类手册认不出放哪：问用户' }); continue; }
        add({ 文件: `${it.名称}/`, 动作: '整包', 放到: pl.dst, 标记: lib ? `素材包「${pl.类别}」` : libTag(pl, '素材包') || '素材包，整包放', 说明: lib && /\/其他\//.test(pl.dst) ? '小类请按分类手册挑' : '' });
        continue;
      }
      if (hasPackage(abs)) {
        const r = matchRule(rules, { name: it.名称, isPkg: true, src, stats });
        add({ 文件: `${it.名称}/`, 动作: r && r.放到 ? '整包' : '留下', 放到: r && r.放到 ? (pack(r.放到, it.名称) ?? (pkgCount > 1 ? `${r.放到}/${it.名称}` : r.放到)) : '', 标记: '含工程文件，整包放', 说明: r && r.放到 ? '' : '没有对应规则，问用户' });
        continue;
      }
      const junkDone = new Set();
      for (const f of walk(abs, {}).sort((a, b) => a.rel.localeCompare(b.rel, 'zh'))) {
        const segs = f.rel.split('/');
        const ji = segs.findIndex(s => JUNK_RE.test(s));
        if (ji >= 0) { const jp = `${it.名称}/${segs.slice(0, ji + 1).join('/')}`; if (!junkDone.has(jp)) { junkDone.add(jp); add({ 文件: ji < segs.length - 1 ? `${jp}/` : jp, 动作: '丢弃', 标记: '系统垃圾文件' }); } continue; }
        const r = matchRule(rules, { name: `${it.名称}/${f.rel}`, isPkg: false, src });
        const sub = segs.slice(0, -1).join('/');
        add({ 文件: `${it.名称}/${f.rel}`, 动作: r && r.放到 ? '放入' : '留下', 放到: r && r.放到 ? [pack(r.放到, it.名称) ?? r.放到, sub, segs[segs.length - 1]].filter(Boolean).join('/') : '', 说明: r && r.放到 ? '' : '没有对应规则，问用户' });
      }
      continue;
    }
    const stats = statsOf(abs, it.名称);
    const r = matchRule(rules, { name: it.名称, isPkg: false, src, stats });
    const pl = place(r, it.名称, false, stats);
    add({ 文件: it.名称, 动作: pl ? '放入' : '留下', 放到: pl ? pl.dst : '', 标记: pl ? (lib ? `「${pl.类别}」` : libTag(pl, '第三方素材')) : '', 说明: pl ? '' : '没有对应规则，问用户' });
  }
  const checked = examine(p, j, rows, { suggest: true, autoAssets });
  writePlanFile(p, j, checked.rows, notes);
  updateCard(p, jid, { note: `出了方案初稿（${checked.rows.length} 行）${notes.length ? '；' + notes.join('；') : ''}` }, by);
  return { 方案: rel(p.root, planFileOf(p, jid)), rows: checked.rows, 问题: checked.errors, 提醒: [...notes, ...checked.warnings] };
}

function examine(p, j, rows, { suggest = false, rename = false, autoAssets = false } = {}) {
  const zone = zoneOf(p); const errors = []; const warnings = [];
  const bySize = isLibrary(p) ? new Map() : projectFilesBySize(p); const hashCache = new Map();
  const h = abs => { if (!hashCache.has(abs)) hashCache.set(abs, hashFile(abs)); return hashCache.get(abs); };
  const seenDst = new Map(); const batchBySize = new Map();
  let needSrc = false;

  const keepTag = t => { const f = String(t || '').split('；')[0]; return /^(含工程|素材包|第三方素材|「)/.test(f) ? f : ''; };
  const out = rows.map(r => ({ ...r, 标记: ['放入', '整包'].includes(r.动作) ? keepTag(r.标记) : r.标记 }));
  const libMode = isLibrary(p);
  const assetsByName = new Map();
  const identify = file => `${versionKey(path.parse(file).name)}${path.extname(file)}`.toLowerCase();
  if (autoAssets) for (const file of [...bySize.values()].flat()) {
    if (!/^(01_参考|02_素材)\//.test(file)) continue;
    const key = identify(file);
    if (!assetsByName.has(key)) assetsByName.set(key, []);
    assetsByName.get(key).push(file);
  }
  for (const r of out) {
    const tag = s => { r.标记 = r.标记 ? `${r.标记}；${s}` : s; };
    if (!ACTIONS.includes(r.动作)) { errors.push(`#${r.n} 动作「${r.动作}」不认识（只能是 ${ACTIONS.join(' / ')}）`); continue; }
    const srcAbs = path.join(zone, ...posix(r.文件).replace(/\/$/, '').split('/'));
    if (!exists(srcAbs)) { errors.push(`#${r.n} 找不到 ${r.文件}（临时存储区里没有）`); continue; }
    if (r.动作 === '留下' || r.动作 === '丢弃') continue;
    if (r.动作 === '新项目') {
      const name = posix(r.放到 || '').split('/').pop();
      if (!name) { errors.push(`#${r.n} 新项目要写项目文件夹名`); continue; }
      r.放到 = name;
      if (exists(path.join(collabRoot(), name))) errors.push(`#${r.n} 协作项目文件夹里已有「${name}」，换个名字`);
      continue;
    }
    let dst = fillDst(r.放到, j);
    if (!dst) { errors.push(`#${r.n} 没写放到哪`); continue; }
    if (/(^|\/)\.\.(\/|$)/.test(dst) || /^[a-z]:/i.test(dst) || dst.startsWith('/')) { errors.push(`#${r.n} 放到「${r.放到}」要写项目里的相对路径（或 @库/… 放进通用素材库）`); continue; }
    const top = dst.split('/')[0];
    if (top === '_hub' || top === ZONE) { errors.push(`#${r.n} 不能放进 ${top}`); continue; }
    if (inLib(dst) && !libraryRoot()) { errors.push(`#${r.n} 还没设置通用素材库`); continue; }
    if (!j.fields.来源 && /\{来源\}/.test(r.放到)) needSrc = true;
    const isFile = r.动作 === '放入';
    if (isFile && fs.statSync(srcAbs).isDirectory()) { errors.push(`#${r.n} ${r.文件} 是文件夹：要么「整包」，要么拆成一个个文件写`); continue; }
    if (!isFile && !fs.statSync(srcAbs).isDirectory()) { errors.push(`#${r.n} ${r.文件} 是文件，用「放入」`); continue; }

    if ((libMode || inLib(dst)) && !dst.startsWith(`${LIB}/${ZONE}/`)) {
      let hit = ''; try { hit = libFind(fingerprint(srcAbs)); } catch {}
      if (hit) {
        const ref = libMode ? hit : `${LIB}/${hit}`;
        tag(`库里已有：${ref}`);
        if (suggest) { r.动作 = '丢弃'; r.放到 = ''; r.说明 = r.说明 || (libMode ? '库里已有同样的，不再存一份' : '通用素材库里已有同样的，不再存一份，记为这个项目也在用'); }
        else warnings.push(`#${r.n} 库里已有同样的 ${ref}，建议丢弃`);
        continue;
      }
    }
    if (isFile) {
      const size = fs.statSync(srcAbs).size;

      if (size > 0) {
        const same = (batchBySize.get(size) || []).find(o => h(o.abs) === h(srcAbs));
        if (same) {
          const o = out.find(x => x.n === same.n);
          const clean = f => { const st = path.parse(path.basename(f)).name; return (versionKey(st) === st ? 0 : 1000) + st.length; };
          if (suggest && o && o.动作 === '放入' && clean(r.文件) < clean(o.文件)) {

            if (o._dst) seenDst.delete(o._dst);
            r.放到 = o.放到.includes('/') ? `${path.posix.dirname(o.放到)}/${path.posix.basename(posix(r.文件))}` : r.放到;
            o.动作 = '丢弃'; o.放到 = ''; o._dst = undefined; o.标记 = `和 #${r.n} 一模一样`;
            same.n = r.n; same.abs = srcAbs;
          } else { tag(`和 #${same.n} 一模一样`); if (suggest) { r.动作 = '丢弃'; r.放到 = ''; } else warnings.push(`#${r.n} 和 #${same.n} 一模一样，建议丢弃`); continue; }
        } else { if (!batchBySize.has(size)) batchBySize.set(size, []); batchBySize.get(size).push({ n: r.n, abs: srcAbs }); }

        const dupe = (bySize.get(size) || []).find(rp => { try { return h(fromRel(p.root, rp)) === h(srcAbs); } catch { return false; } });
        if (dupe) { tag(`重复：项目里已有 ${dupe}`); if (suggest) { r.动作 = '丢弃'; r.放到 = ''; } else warnings.push(`#${r.n} 项目里已有一模一样的 ${dupe}，建议丢弃`); continue; }
      }

      if ((inLib(dst) || libMode) && exists(resolveDst(p, dst)) && fs.statSync(resolveDst(p, dst)).isFile() && h(resolveDst(p, dst)) === h(srcAbs)) {
        tag(`库里已有：${dst}`); if (suggest) { r.动作 = '丢弃'; r.放到 = ''; } else warnings.push(`#${r.n} 通用素材库里已有一模一样的 ${dst}，建议丢弃`); continue;
      }

      const dir = path.posix.dirname(dst); const base = path.posix.basename(dst); const { name: stem, ext } = path.parse(base);
      const dirAbs = resolveDst(p, dir); const key = versionKey(stem);
      let olds = [];
      try { olds = fs.readdirSync(dirAbs).filter(n => path.extname(n).toLowerCase() === ext.toLowerCase() && versionKey(path.parse(n).name).toLowerCase() === key.toLowerCase()); } catch {}
      const candidates = autoAssets ? assetsByName.get(identify(base)) || [] : [];
      if (autoAssets && !libMode && !inLib(dst) && (olds.length || candidates.length || exists(resolveDst(p, dst)))) {
        const direct = olds.find(n => n.toLowerCase() === base.toLowerCase());
        const existing = direct ? `${dir}/${direct}` : olds.length === 1 ? `${dir}/${olds[0]}` : candidates.length === 1 ? candidates[0] : '';
        if (!existing || PACKAGE_EXT.includes(ext.toLowerCase()) || dir.startsWith('03_工程') || dir.startsWith('04_输出')) {
          errors.push(`#${r.n} 无法确认 ${r.文件} 对应的原素材，请指定要更新的素材`); continue;
        }
        const target = existing;
        if (!fs.lstatSync(localAssetPath(p, target)).isFile()) { errors.push(`#${r.n} 目标不是文件：${target}`); continue; }
        if (lockedAsset(p, target)) {
          const targetDir = path.posix.dirname(target);
          let next = Math.max(1, ...[...olds, ...candidates].map(n => Number(path.parse(n).name.match(/_v(\d+)$/i)?.[1]) || 1)) + 1;
          do { dst = `${targetDir}/${key}_v${next++}${ext}`; } while (seenDst.has(dst) || exists(resolveDst(p, dst)));
          r._lockedTarget = target;
          tag(`已锁定 ${target}，新版放旁边`);
        } else {
          dst = target;
          r._replace = true;
          tag(`原位更新 ${target}`);
        }
      } else if (olds.length || exists(resolveDst(p, dst))) {
        let max = 1; for (const n of olds) { const m = path.parse(n).name.match(/_v(\d+)$/i); if (m) max = Math.max(max, +m[1]); }
        for (const o of seenDst.keys()) { const m = path.posix.basename(o).match(new RegExp(`^${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}_v(\\d+)\\.`, 'i')); if (m && path.posix.dirname(o) === dir) max = Math.max(max, +m[1]); }
        const want = `${dir}/${key}_v${max + 1}${ext}`;
        if (exists(resolveDst(p, dst)) || dst !== want) {
          if (suggest || rename || exists(resolveDst(p, dst))) {
            if (!suggest && !rename) { errors.push(`#${r.n} ${dst} 已经有文件了（不会覆盖）：改成 ${want}`); continue; }
            r.放到 = r.放到.includes('{') ? `${path.posix.dirname(r.放到)}/${key}_v${max + 1}${ext}` : want; dst = want;
          }
        }
        tag(`新版本 v${max + 1}，旧版 ${olds.find(n => !/_v\d+$/i.test(path.parse(n).name)) || olds[0] || base} 不动`);
      }
    } else if (exists(resolveDst(p, dst))) {

      if ((inLib(dst) || libMode) && samePack(srcAbs, resolveDst(p, dst))) {
        tag(`库里已有：${dst}`);
        if (suggest) { r.动作 = '丢弃'; r.放到 = ''; r.说明 = r.说明 || '通用素材库里已有同样的包，不再存一份，记为这个项目也在用'; } else warnings.push(`#${r.n} 通用素材库里已有同样的包 ${dst}，建议丢弃（会记为这个项目也在用）`);
        continue;
      }
      if (suggest || rename) { const n = uniqueIn(path.dirname(resolveDst(p, dst)), path.posix.basename(dst)); dst = `${path.posix.dirname(dst)}/${n}`; r.放到 = r.放到.includes('{') ? `${path.posix.dirname(r.放到)}/${n}` : dst; tag('同名文件夹已有，改了名'); }
      else { errors.push(`#${r.n} ${dst} 已经有了（不会覆盖），换个名字`); continue; }
    }
    if (r.登记版本) { try { resolveLine(p, r.登记版本); } catch (e) { errors.push(`#${r.n} 登记版本：${e.message}`); } }
    if (seenDst.has(dst)) errors.push(`#${r.n} 和 #${seenDst.get(dst)} 放到同一个位置 ${dst}`);
    else seenDst.set(dst, r.n);

    if (/\{(来源|提供方|日期)\}/.test(r.放到) && j.fields.来源) tag(`实际放到：${dst}`);
    r._dst = dst;
  }

  const listed = new Set(out.map(r => posix(r.文件).replace(/\/$/, '')));
  for (const it of itemsOf(p, j.id)) {
    const abs = path.join(zone, it);
    if (listed.has(it)) continue;
    let st; try { st = fs.statSync(abs); } catch { continue; }
    if (!st.isDirectory()) { warnings.push(`${it} 没写进方案，会留在临时存储区`); continue; }
    const miss = walk(abs, {}).filter(f => !listed.has(`${it}/${f.rel}`) && ![...listed].some(l => `${it}/${f.rel}`.startsWith(l + '/')));
    if (miss.length) warnings.push(`${it} 里有 ${miss.length} 个文件没写进方案，会留在临时存储区`);
  }
  return { rows: out, errors, warnings };
}

const HEAD = ['#', '文件', '动作', '放到', '登记版本', '标记', '说明'];

function planExtra(text) {
  const out = []; let seen = false;
  for (const l of String(text || '').split(/\r?\n/)) {
    if (/^\s*\|/.test(l)) { seen = true; continue; }
    if (!seen && (/^#\s/.test(l) || /^>/.test(l))) continue;
    out.push(l);
  }
  return out.join('\n').trim();
}
export function writePlanFile(p, j, rows, notes = []) {
  const extra = planExtra(readText(planFileOf(p, j.id), '') || '');
  const esc = s => String(s ?? '').replace(/\|/g, '／').replace(/\r?\n/g, ' ');
  const lines = [
    `# ${j.id} 到货方案：${j.fields.标题}`,
    '',
    `> 来源：${j.fields.来源 || '（没选）'}｜提供方：${j.fields.提供方 || '（没写）'}｜到货：${j.fields.到货}｜规则：${rel(TOOL_DIR, rulesFile(p)).startsWith('..') ? rel(p.root, rulesFile(p)) : '工具目录\\存放规则.md'}`,
    '> 改这张表，然后运行 `hub intake check ' + j.id + ' -p 项目 --by 你`。自检通过即入库。有疑问、冲突或需单独处理的条目时在交活回复说明。',
    '> 动作：放入（文件）/ 整包（文件夹原样放，不拆）/ 新项目（同事的完整台账项目）/ 丢弃（需另行明确处理）/ 留下（暂留临时存储区，说明原因）。',
    '> 放到：项目里的相对路径，文件写到文件名；可以用 {来源} {提供方} {日期}（执行时换成这批的实际值，标记里写着「实际放到」；来源改了不用重出方案）。表格外面写的说明，check 重写方案时会留在表格后面。项目里已经有对应文件夹时改用已有的。出新版只整理不替换：用 名字_v2 放旁边，在用的旧文件不动。',
    '> 登记版本：整包的工程要登记成版本时写线名（比如 动画）。标记由工具填，改了也会被重算。',
    ...notes.map(n => `> ⚠ ${n}`),
    '',
    `| ${HEAD.join(' | ')} |`,
    `|${HEAD.map(() => '---').join('|')}|`,
    ...rows.map(r => `| ${r.n} | ${esc(r.文件)} | ${esc(r.动作)} | ${esc(r.放到)} | ${esc(r.登记版本)} | ${esc(r.标记)} | ${esc(r.说明)} |`),
    '',
    ...(extra ? [extra, ''] : []),
  ];
  writeAtomic(planFileOf(p, j.id), lines.join('\n'));
}
export function parsePlanFile(p, jid) {
  const text = readText(planFileOf(p, jid), null);
  if (text == null) throw new Error(`${jid} 还没有方案：先运行 hub intake plan ${jid}`);
  const rows = [];
  for (const line of text.split(/\r?\n/)) {
    if (!/^\s*\|/.test(line) || /^\s*\|\s*-/.test(line)) continue;
    const c = line.trim().replace(/^\||\|$/g, '').split('|').map(s => s.trim());
    if (c[0] === '#' || !/^\d+$/.test(c[0])) continue;
    rows.push({ n: +c[0], 文件: c[1] || '', 动作: c[2] || '留下', 放到: c[3] || '', 登记版本: c[4] || '', 标记: c[5] || '', 说明: c[6] || '' });
  }
  if (!rows.length) throw new Error(`${jid} 的方案表是空的`);
  return rows;
}

export function checkPlan(p, jid, by, { autoAssets = false } = {}) {
  const { j, data } = readBatch(p, jid);
  if (!OPEN_J.includes(j.fields.状态)) throw new Error(`${jid} 已经${j.fields.状态}了`);
  const rows = parsePlanFile(p, jid);
  const r = examine(p, j, rows, { rename: true, autoAssets });
  writePlanFile(p, j, r.rows);
  if (r.errors.length) return { ok: false, 问题: r.errors, 提醒: r.warnings };
  data.方案 = { by, 时间: now(), rows: r.rows.map(({ _dst, _replace, _lockedTarget, ...x }) => x) };
  writeJSON(jsonOf(p, jid), data);
  const cnt = k => r.rows.filter(x => x.动作 === k).length;
  const summary = [`放入 ${cnt('放入')}、整包 ${cnt('整包')}、新项目 ${cnt('新项目')}、丢弃 ${cnt('丢弃')}、留下 ${cnt('留下')}（${by} ${now()}）`,
    ...r.rows.filter(x => /新版本|重复|一模一样/.test(x.标记)).slice(0, 12).map(x => `- #${x.n} ${x.文件}：${x.标记}`)].join('\n');
  if (j.fields.状态 !== '待确认') updateCard(p, jid, { fields: { 状态: '待确认' } }, by);
  setToolSection(p, jid, '方案', summary);
  return { ok: true, 问题: [], 提醒: r.warnings, rows: r.rows };
}

function recycle(p, jid, absList) {
  if (!absList.length) return { 回收站: 0, 挪到: '' };
  let left = absList.filter(exists);
  if (process.platform === 'win32' && left.length) {
    const tmp = path.join(os.tmpdir(), `project-hub-recycle-${Date.now()}.txt`);
    const ps1 = path.join(os.tmpdir(), `project-hub-recycle-${Date.now()}.ps1`);
    fs.writeFileSync(tmp, '﻿' + left.join('\r\n'), 'utf8');
    fs.writeFileSync(ps1, '﻿' + [
      'Add-Type -AssemblyName Microsoft.VisualBasic',
      `foreach ($x in Get-Content -LiteralPath '${tmp.replace(/'/g, "''")}' -Encoding UTF8) {`,
      '  if (-not $x) { continue }',
      "  try { if (Test-Path -LiteralPath $x -PathType Container) { [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($x, 'OnlyErrorDialogs', 'SendToRecycleBin') } elseif (Test-Path -LiteralPath $x) { [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($x, 'OnlyErrorDialogs', 'SendToRecycleBin') } } catch {}",
      '}',
    ].join('\r\n'), 'utf8');
    try { spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ps1], { windowsHide: true, timeout: 10 * 60 * 1000 }); } catch {}
    try { fs.unlinkSync(tmp); fs.unlinkSync(ps1); } catch {}
    left = left.filter(exists);
  }
  const n = absList.length - left.length;
  if (!left.length) return { 回收站: n, 挪到: '' };

  const bin = path.join(dirOf(p), '回收', jid); const zone = zoneOf(p);
  for (const a of left) {
    const r = path.relative(zone, a); const d = path.join(bin, r.startsWith('..') ? path.basename(a) : r);
    try { ensureDir(path.dirname(d)); fs.renameSync(a, d); } catch {}
  }
  return { 回收站: n, 挪到: rel(p.root, bin), 挪走: left.length };
}
function moveInto(src, dst) {
  ensureDir(path.dirname(dst));
  try { fs.renameSync(src, dst); }
  catch (e) {
    if (e.code !== 'EXDEV') throw e;
    fs.cpSync(src, dst, { recursive: true, preserveTimestamps: true, errorOnExist: true, force: false });
    fs.rmSync(src, { recursive: true });
  }
}
function removeEmptyTree(dir) {
  let st; try { st = fs.statSync(dir); } catch { return; }
  if (!st.isDirectory()) return;
  for (const n of fs.readdirSync(dir)) removeEmptyTree(path.join(dir, n));
  try { if (!fs.readdirSync(dir).length) fs.rmdirSync(dir); } catch {}
}

export function applyPlan(p, jid, by, edits = []) {
  if (!by) throw new Error('请写明实际执行人（--by …）');
  if (!isUser(by) && edits.length) throw new Error('请修改方案后重新自检，入库时不能临时跳过条目');
  return withIntakeWrite(p, () => executePlan(p, jid, by, edits, { checkedIntake: !isUser(by) }));
}

export function checkAndApply(p, jid, by, { allowKeep = false } = {}) {
  try {
    return withIntakeWrite(p, () => {
      const checked = checkPlan(p, jid, by);
      if (!checked.ok) return checked;
      return { ...checked, applied: executePlan(p, jid, by, [], { checkedIntake: true, allowKeep }) };
    });
  } catch (error) {
    return { ok: false, 问题: error.问题 || [error.message], 已执行: error.done || [] };
  }
}

export async function applyAnsweredPlan(p, jid, by) {
  const { verifyReceipt } = await import('./intake-auto.mjs');
  const receipt = verifyReceipt(p, jid);
  return withIntakeWrite(p, () => executePlan(p, jid, by, [], receipt));
}
function withIntakeWrite(p, action) {
  const { release } = tryFileLock(path.join(dirOf(p), '.入库.lock'));
  if (!release) throw new Error('本项目正在入库或撤回，稍后重试');
  try { return action(); }
  finally { release(); }
}
function executePlan(p, jid, by, edits = [], { autoAssets = false, checkedIntake = false, allowKeep = false } = {}) {
  const { j, data } = readBatch(p, jid);
  if (j.fields.状态 !== '待确认') throw new Error(`${jid} 现在是「${j.fields.状态}」，要先有 agent 检查过的方案（待确认）`);
  let rows = (data.方案 && data.方案.rows || []).map(r => ({ ...r }));
  for (const e of edits || []) {
    const r = rows.find(x => x.n === +e.n); if (!r) continue;
    if (e.on === false) { r.动作 = '留下'; r.说明 = r.说明 ? `${r.说明}（用户没勾）` : '用户没勾'; }
    if (e.放到 != null && e.放到 !== r.放到) r.放到 = posix(e.放到).trim();
  }
  const chk = examine(p, j, rows, { rename: true, autoAssets });
  if (chk.errors.length) { const e = new Error(`方案有问题，没执行：\n${chk.errors.join('\n')}`); e.问题 = chk.errors; throw e; }
  if (checkedIntake) {

    const unsure = chk.rows.filter(r => !['放入', '整包', ...(allowKeep ? ['留下'] : [])].includes(r.动作) || r._dst?.startsWith(`@库/${ZONE}/`));
    if (allowKeep && !chk.rows.some(r => ['放入', '整包'].includes(r.动作))) unsure.push(...chk.rows.filter(r => r.动作 === '留下'));
    const issues = [...chk.warnings, ...unsure.map(r => `#${r.n} ${r.文件}：${r.说明 || r.动作}`)];
    if (!chk.rows.length) issues.push('方案为空');
    if (issues.length) {
      const e = new Error('到货方案有未解决的条目，整批未执行');
      e.问题 = issues;
      throw e;
    }
  }
  rows = chk.rows;
  const zone = zoneOf(p);
  const srcAbs = r => path.join(zone, ...posix(r.文件).replace(/\/$/, '').split('/'));
  const busy = rows.filter(r => ['放入', '整包', '新项目'].includes(r.动作)).flatMap(r => busyFiles(srcAbs(r)));
  if (busy.length) throw new Error(`还有文件正在拷贝或被软件占用，等一下再确认：${busy.slice(0, 3).map(b => path.basename(b)).join('、')}${busy.length > 3 ? ' 等' : ''}`);

  const done = []; const placed = []; const vcards = []; const newProjects = []; const libIn = []; const libPending = []; const libArrived = []; let failed = '';
  for (const r of rows) {
    if (!['放入', '整包', '新项目'].includes(r.动作)) continue;
    const src = srcAbs(r);
    const dst = r.动作 === '新项目' ? path.join(collabRoot(), r.放到) : resolveDst(p, r._dst);
    try {
      const proof = { 到货: jid, 原名: r.文件, 来源: j.fields.来源 || '项目临时存储区', 提供方: j.fields.提供方 || '', 到货时间: j.fields.到货 };
      if (autoAssets && r._replace) {
        const result = replaceAsset(p, r._dst, localAssetPath(p, `${ZONE}/${r.文件}`), proof, by);
        if (!result) throw new Error('源文件与原位文件相同，请核对到货内容');
        const st = fs.statSync(dst);
        done.push({ n: r.n, 文件: r.文件, 动作: '原位替换', 到: r._dst, 大小: st.size, 时间: Math.round(st.mtimeMs), 素材版: result.版本, 指纹: result.指纹, 旧版: result.上版, 通知: result.文本 });
        placed.push(r._dst);
        continue;
      }
      if (exists(dst)) throw new Error(`${r.动作 === '新项目' || inLib(r._dst) ? dst : rel(p.root, dst)} 已经有了`);
      if (autoAssets) { localAssetPath(p, `${ZONE}/${r.文件}`); localAssetPath(p, r._dst); }
      moveInto(src, dst);
      const st = fs.statSync(dst);
      const lib = r.动作 !== '新项目' && inLib(r._dst);
      done.push({ n: r.n, 文件: r.文件, 动作: r.动作, 到: r.动作 === '新项目' ? dst : lib ? r._dst : rel(p.root, dst), 大小: st.size, 时间: Math.round(st.mtimeMs), ...(lib ? { 库: true } : {}) });
      if (autoAssets && r._lockedTarget) done.at(-1).通知 = noteLockedUpdate(p, r._lockedTarget, r._dst, proof).文本;
      if (r.动作 === '新项目') { newProjects.push(dst); continue; }
      if (lib) {
        if (r._dst.startsWith(`${LIB}/${ZONE}/`)) { libPending.push(r._dst); continue; }
        libIn.push(r._dst); libUse(r._dst, p.name, jid); libIndexSet(r._dst, dst); if (r.动作 === '整包') libArrived.push(r._dst.replace(/^@库\/?/, '')); continue;
      }
      if (isLibrary(p)) { libIndexSet(rel(p.root, dst), dst); if (r.动作 === '整包' && !rel(p.root, dst).startsWith(`${ZONE}/`)) libArrived.push(rel(p.root, dst)); }
      const files = r.动作 === '整包' ? walk(dst, {}).map(f => `${rel(p.root, dst)}/${f.rel}`) : [rel(p.root, dst)];
      placed.push(...files);
      if (r.动作 === '整包' && r.登记版本) vcards.push({ r, dir: rel(p.root, dst), files });
    } catch (e) { failed = `#${r.n} ${r.文件}：${e.message}`; break; }
  }

  const toBin = failed ? [] : rows.filter(r => r.动作 === '丢弃').map(srcAbs).filter(exists);
  const bin = recycle(p, jid, toBin);

  for (const it of itemsOf(p, jid)) removeEmptyTree(path.join(zone, it));
  for (const it of data.条目) { const a = path.join(zone, it.名称); if (exists(a) && fs.statSync(a).isDirectory()) removeEmptyTree(a); }
  if (!failed) { const st = loadState(p); for (const [k, v] of Object.entries(st.batch)) if (v === jid) delete st.batch[k]; saveState(p, st); }

  if (placed.length) { markRegistered(p, placed); refreshIndex(p, placed); }

  for (const v of vcards) {
    const main = v.files.filter(f => PACKAGE_EXT.includes(path.extname(f).toLowerCase())).slice(0, 5);
    const sources = main.length === 1 && !isLibrary(p) ? packageTimelineSources(v.files) : [];
    const c = createCard(p, 'V', {
      fields: { 标题: `${path.posix.basename(v.dir)}（交接）`, 线: resolveLine(p, v.r.登记版本), 执行人: j.fields.提供方 || '交接', 文件: main, 状态: '待审' },
      sections: { 改动: `从到货 ${jid} 整包放入 ${v.dir}（来源：${j.fields.来源 || '没选'}${j.fields.提供方 ? `，${j.fields.提供方}` : ''}）。打开前先检查有没有缺失素材。` },
      sources,
      by,
    });
    const a = archiveForVersion(p, c.id, main, by);
    if (a.done.length) updateCard(p, c.id, { fields: { 存档: a.done } }, '工具');
    markRegistered(p, main);
    done.find(d => d.n === v.r.n).版本 = c.id;
  }

  const libRefs = failed ? [] : rows.filter(r => r.动作 === '丢弃' && /库里已有：@库\//.test(r.标记)).map(r => r.标记.match(/库里已有：(@库\/[^；\s]+)/)[1]);
  for (const x of libRefs) libUse(x, p.name, jid);

  const regFile = path.join(p.hub, '素材.json'); const reg = readJSON(regFile, { 说明: '到货放进项目的素材与版本（工具维护）', 素材: {} }) || { 素材: {} };
  reg.通用素材 = reg.通用素材 || {};
  for (const x of [...libIn, ...libRefs]) { const e = reg.通用素材[x] || (reg.通用素材[x] = { 到货: [], 说明: '在通用素材库里（项目外，多个项目共用）；打包终版时要复制进包' }); if (!e.到货.includes(jid)) e.到货.push(jid); }
  for (const d of done.filter(x => x.动作 === '放入' && !x.库)) {
    const r = rows.find(x => x.n === d.n); const dir = path.posix.dirname(d.到); const { name, ext } = path.parse(d.到);
    const key = `${dir}/${versionKey(name.replace(/_v\d+$/i, ''))}${ext}`;
    const e = reg.素材[key] || (reg.素材[key] = { 版本: [] });
    const m = name.match(/_v(\d+)$/i); const v = m ? +m[1] : 1;
    if (v > 1 && !e.版本.some(x => x.版本 === 1)) {
      const old = fs.readdirSync(fromRel(p.root, dir)).find(n => n !== path.posix.basename(d.到) && path.extname(n) === ext && versionKey(path.parse(n).name).toLowerCase() === versionKey(name.replace(/_v\d+$/i, '')).toLowerCase() && !/_v\d+$/i.test(path.parse(n).name));
      if (old) e.版本.push({ 版本: 1, 路径: `${dir}/${old}`, 原名: old, 到货: '', 时间: '' });
    }
    e.版本.push({ 版本: v, 路径: d.到, 原名: path.posix.basename(r.文件), 到货: jid, 时间: now() });
  }
  writeJSON(regFile, reg);

  const arrived = libArrived;
  if (arrived.length) markArrived(arrived, { 来自: isLibrary(p) ? (j.fields.提供方 || j.fields.来源 || '') : p.name, 到货: jid });
  data.结果 = { by, 时间: now(), done, 回收: bin, 失败: failed, rows: rows.map(({ _dst, _replace, _lockedTarget, ...x }) => x) };
  writeJSON(jsonOf(p, jid), data);
  const cnt = k => done.filter(d => d.动作 === k).length;
  const dests = [...new Set(done.map(d => (d.动作 === '新项目' ? `协作项目/${path.basename(d.到)}` : d.到.split('/').slice(0, 2).join('/'))))];
  const lines = [
    `放入 ${cnt('放入')} 个文件、整包 ${cnt('整包')} 个${cnt('新项目') ? `、新项目 ${cnt('新项目')} 个` : ''}；${bin.回收站 ? `${bin.回收站} 个进了回收站` : ''}${bin.挪到 ? `${bin.回收站 ? '，' : ''}${bin.挪走} 个挪到 ${bin.挪到}（没进得了回收站）` : ''}${!bin.回收站 && !bin.挪到 ? '没有丢弃' : ''}；留在临时存储区 ${rows.filter(r => r.动作 === '留下').length} 个`,

    ...(() => { const put = done.filter(d => ['放入', '整包'].includes(d.动作)); return [...put.slice(0, 30).map(d => `- ${d.文件} → ${d.到}`), ...(put.length > 30 ? [`- 等 ${put.length} 项（全部在 _hub/到货/${jid}.json）`] : [])]; })(),
    ...done.filter(d => d.通知).map(d => `- ${d.通知}`),
    ...rows.filter(r => /新版本/.test(r.标记) && done.some(d => d.n === r.n)).map(r => `- ${r._dst}：${r.标记.match(/新版本[^；]*/)[0]}`),
    ...done.filter(d => d.版本).map(d => `- 整包工程 ${d.到} 登记成 ${d.版本}`),
    ...libIn.map(x => `- 放进通用素材库：${x}（多个项目共用）`),
    ...libPending.map(x => `- 通用素材库认不出分类，先放进了库的临时存储区：${x}（在看板「通用素材库」里再整理）`),
    ...libRefs.map(x => `- 通用素材库里已有，没再存：${x}（记为这个项目也在用）`),
    ...newProjects.map(n => `- 新项目：${n}`),
    arrived.length ? `- 新放进库的 ${arrived.length} 个包还没做说明和预览：每个包 hub lib prep "<包>" → 做预览、写说明 → hub lib done "<包>"（PROTOCOL-到货.md「通用素材库」）` : '',
    failed ? `⚠ 做到一半停了：${failed}。已经移入的项目可由用户用 hub intake undo ${jid} 撤回` : '',
  ].filter(Boolean).join('\n');
  if (!failed && !isUser(by)) {
    updateCard(p, jid, { fields: { 去向: dests }, note: checkedIntake ? '按自检通过的方案入库' : autoAssets ? '按项目素材规则自动入库（回执见自动到货记录）' : '按旧用途回答流程入库（回执见自动到货记录）' }, by);
    setToolCard(p, jid, { fields: { 状态: '已整理' } });
  } else updateCard(p, jid, { fields: failed ? { 去向: dests } : { 状态: '已整理', 去向: dests } }, by);
  setToolSection(p, jid, '结果', lines);
  logEvent(p, { 动作: '到货整理', 到货: jid, 放入: cnt('放入'), 整包: cnt('整包'), 回收: bin, 失败: failed, by });
  if (failed) { const e = new Error(`做到一半停了：${failed}`); e.done = done; throw e; }
  return { done, 回收: bin, 新项目: newProjects, 版本: done.filter(d => d.版本).map(d => d.版本), 结果: lines };
}

export function undoPlan(p, jid, by) {
  return withIntakeWrite(p, () => undoBatch(p, jid, by));
}
function undoBatch(p, jid, by) {
  if (!isUser(by)) throw new Error('撤销到货要用户来');
  const { j, data } = readBatch(p, jid);
  if (!data.结果 || !(data.结果.done || []).length) throw new Error(`${jid} 还没有执行过`);
  if (j.fields.状态 === '已撤销') throw new Error(`${jid} 已经撤销过了`);
  const back = path.join(zoneOf(p), `撤回-${jid}`); const moved = []; const skipped = [];
  for (const d of [...data.结果.done].reverse()) {
    const abs = d.动作 === '新项目' ? d.到 : resolveDst(p, d.到);
    try {
      if (d.库) { libUse(d.到, p.name, jid, false); const others = libUsers(d.到); if (others.length) { skipped.push(`${d.到}（别的项目也在用：${others.slice(0, 3).join('、')}，留在库里）`); continue; } }
      const st = fs.statSync(abs);
      if (!st.isDirectory() && (st.size !== d.大小 || Math.abs(Math.round(st.mtimeMs) - d.时间) > 2000)) { skipped.push(`${d.到}（之后被改过）`); continue; }
      if (d.动作 === '原位替换') { restoreAsset(p, d.到, d.旧版, by); moved.push(d.到); continue; }
      const to = path.join(back, ...posix(d.文件).replace(/\/$/, '').split('/'));
      moveInto(abs, to); moved.push(d.到);
      if (d.库 || isLibrary(p)) libIndexSet(d.到, null);
      if (d.版本) { const v = tryReadCard(p, d.版本); if (v) updateCard(p, d.版本, { fields: { 状态: '废弃' }, note: `到货 ${jid} 被撤销` }, USER); }
    } catch (e) { skipped.push(`${d.到}（${e.code === 'ENOENT' ? '已经不在了' : e.message}）`); }
  }
  const regFile = path.join(p.hub, '素材.json'); const reg = readJSON(regFile, null);
  if (reg && reg.素材) { for (const [k, e] of Object.entries(reg.素材)) { e.版本 = e.版本.filter(v => v.到货 !== jid); if (!e.版本.some(v => v.到货)) delete reg.素材[k]; } }
  if (reg && reg.通用素材) for (const [k, e] of Object.entries(reg.通用素材)) { e.到货 = e.到货.filter(x => x !== jid); if (!e.到货.length) { delete reg.通用素材[k]; if (!(data.结果.done || []).some(d => d.到 === k)) libUse(k, p.name, jid, false); } }
  if (reg) writeJSON(regFile, reg);
  if (moved.length) refreshIndex(p, moved.filter(m => !path.isAbsolute(m) && !inLib(m)));
  data.撤销 = { by, 时间: now(), moved, skipped }; writeJSON(jsonOf(p, jid), data);
  const binNote = data.结果.回收 && (data.结果.回收.回收站 || data.结果.回收.挪到) ? `；丢弃的${data.结果.回收.回收站 ? ` ${data.结果.回收.回收站} 个在 Windows 回收站` : ''}${data.结果.回收.挪到 ? ` 在 ${data.结果.回收.挪到}` : ''}，要的话自己还原` : '';
  updateCard(p, jid, { fields: { 状态: '已撤销' }, note: `撤销：${moved.length} 项放回 ${ZONE}/撤回-${jid}${skipped.length ? `；没动 ${skipped.length} 项：${skipped.slice(0, 3).join('、')}` : ''}${binNote}` }, by);
  logEvent(p, { 动作: '撤销到货', 到货: jid, moved: moved.length, skipped: skipped.length, by });
  return { moved, skipped, 回到: rel(p.root, back) };
}

export function batchView(p, jid) {
  const { j, data } = readBatch(p, jid);
  let rows = data.方案 ? data.方案.rows : null; let draft = false;
  if (!rows && exists(planFileOf(p, jid))) { try { rows = parsePlanFile(p, jid); draft = true; } catch {} }
  if (rows && j.fields.状态 === '待确认') rows = rows.map(r => ({ ...r, 实际: ['放入', '整包'].includes(r.动作) ? fillDst(r.放到, j) : r.放到 }));
  return { id: jid, fields: j.fields, 说明: getSection(j.body, '说明') || '', 条目: data.条目, rows, 草稿: draft, 结果: data.结果 || null, 撤销: data.撤销 || null, 方案文件: rel(p.root, planFileOf(p, jid)) };
}
