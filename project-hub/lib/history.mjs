import fs from 'node:fs';
import path from 'node:path';
import { config, readCard, updateCard, listCards } from './store.mjs';
import { fromRel, rel, copyFile, exists, ensureDir, now, today, stamp, fmtSize, walk, writeJSON, readJSON, parseTime } from './util.mjs';
import { PROJECT_EXT } from './schema.mjs';

export function historyRel(relFile, tag) {
  const ext = path.extname(relFile);
  const base = relFile.slice(0, relFile.length - ext.length);
  return `_hub/历史/${base}@${tag}${ext}`;
}

function capBytes() { return (config().快照.单文件上限MB || 800) * 1024 * 1024; }
function capTotal() { return (config().快照.项目总上限MB || 6000) * 1024 * 1024; }

const DATED_RE = /@(\d{4}-\d{2}-\d{2})(?:_\d{4})?(?:_恢复前)?\.[^./]+$/;

function copyIn(p, relFile, tag) {
  const src = fromRel(p.root, relFile);
  if (!exists(src)) return { ok: false, why: `文件不存在：${relFile}` };
  const st = fs.statSync(src);
  if (st.size > capBytes()) return { ok: false, why: `${relFile} 有 ${fmtSize(st.size)}，超过单文件上限（${config().快照.单文件上限MB}MB），没存。需要的话请手动另存到 _hub/历史/` };
  const hr = historyRel(relFile, tag);
  copyFile(src, fromRel(p.root, hr));
  try { fs.utimesSync(fromRel(p.root, hr), st.atime, st.mtime); } catch {}
  return { ok: true, rel: hr, size: st.size };
}

export function checkpoint(p, relFile, by) {
  const r = copyIn(p, relFile, stamp());
  logEvent(p, { 动作: '改前备份', 文件: relFile, 结果: r.ok ? r.rel : r.why, by });
  return r;
}

const vfFile = p => path.join(p.state, '版本文件.json');
export function noteVersionFiles(p, vid, files) {
  try {
    const m = readJSON(vfFile(p), {}) || {}; const row = {};
    for (const f of files) { try { const st = fs.statSync(fromRel(p.root, f)); row[f] = { 大小: st.size, 保存: Math.round(st.mtimeMs), 登记: Date.now() }; } catch {} }
    if (Object.keys(row).length) { m[vid] = row; ensureDir(p.state); writeJSON(vfFile(p), m); }
  } catch {}
}
export function versionFiles(p, vid) { try { return (readJSON(vfFile(p), {}) || {})[vid] || null; } catch { return null; } }
export function archiveForVersion(p, vid, files, by) {
  noteVersionFiles(p, vid, files);
  const done = []; const warn = [];
  for (const f of files) {
    if (!PROJECT_EXT.includes(path.extname(f).toLowerCase())) continue;
    const r = copyIn(p, f, vid);
    if (r.ok) done.push(r.rel); else warn.push(r.why);
  }
  if (done.length || warn.length) logEvent(p, { 动作: '版本存档', 版本: vid, 存档: done, 问题: warn, by });
  return { done, warn };
}

export function dailySnapshot(p, relFile, ctx = {}) {
  const src = fromRel(p.root, relFile);
  let st; try { st = fs.statSync(src); } catch { return { ok: false, why: `文件不存在：${relFile}` }; }
  const gap = (config().快照.刷新间隔分钟 ?? 60) * 60000;
  try { const old = fs.statSync(fromRel(p.root, historyRel(relFile, today()))); if (Math.abs(st.mtimeMs - old.mtimeMs) < gap) return { ok: false, skip: '刚存过' }; } catch {}
  if (st.size > capBytes()) return copyIn(p, relFile, today());
  if (!ctx.usage) ctx.usage = historyUsage(p);
  if (ctx.usage.fixed + st.size > capTotal()) {
    const why = ctx.warned ? '' : `_hub/历史 里不会自动清理的文件（版本存档等）已经 ${fmtSize(ctx.usage.fixed)}，超过项目总上限（${config().快照.项目总上限MB || 6000}MB），当天快照先不存（存了也会马上被清掉）。不要的存档请你自己在 _hub/历史 里删，或者在 .local/settings.json 调大 快照.项目总上限MB`;
    ctx.warned = true;
    return { ok: false, skip: '超上限', why };
  }
  const r = copyIn(p, relFile, today());
  if (r.ok) ctx.made = true;
  return r;
}

export function historyUsage(p) {
  let total = 0; let dated = 0;
  for (const f of walk(path.join(p.hub, '历史'), {})) { total += f.size; if (DATED_RE.test(f.rel)) dated += f.size; }
  return { total, dated, fixed: total - dated };
}

export function restoreVersion(p, vid, by, onlyFile = null) {
  const v = readCard(p, vid);
  const arch = [].concat(v.fields.存档 || []);
  if (!arch.length) throw new Error(`${vid} 没有工程存档（登记时没有工程文件，或文件超过上限没存）`);
  const restored = []; const backups = [];
  for (const a of arch) {
    const m = a.match(/^_hub\/历史\/(.+)@[^@/]+(\.[^./]+)$/);
    if (!m) continue;
    const working = `${m[1]}${m[2]}`;
    if (onlyFile && working !== onlyFile) continue;
    if (!exists(fromRel(p.root, a))) throw new Error(`存档不见了：${a}`);
    if (exists(fromRel(p.root, working))) {
      const b = copyIn(p, working, `${stamp()}_恢复前`);
      if (b.ok) backups.push(b.rel);
    }
    copyFile(fromRel(p.root, a), fromRel(p.root, working));
    restored.push(working);
  }
  const fields = {};
  if (v.fields.状态 === '过版') fields.状态 = '当前';
  updateCard(p, vid, { fields, note: `恢复为工作版本：${restored.join('、')}（恢复前的文件已备份：${backups.join('、') || '无'}）` }, by);
  logEvent(p, { 动作: '恢复', 版本: vid, 文件: restored, 备份: backups, by });
  return { restored, backups };
}

export function pruneHistory(p) {
  const keepDays = config().快照.每文件保留天数 || 14;
  const cap = capTotal();
  const hdir = path.join(p.hub, '历史');
  const files = walk(hdir, {});
  const dated = [];
  let total = 0;
  for (const f of files) {
    total += f.size;
    const m = f.rel.match(DATED_RE);
    if (m) dated.push({ ...f, t: parseTime(m[1]) });
  }
  const removed = [];
  const cutoff = Date.now() - keepDays * 86400000;
  for (const f of dated) if (f.t < cutoff) { try { fs.unlinkSync(path.join(hdir, ...f.rel.split('/'))); removed.push(f.rel); total -= f.size; } catch {} }

  const left = dated.filter(f => !removed.includes(f.rel)).sort((a, b) => a.t - b.t || a.mtime - b.mtime);
  while (total > cap && left.length > 1) {
    const f = left.shift();
    try { fs.unlinkSync(path.join(hdir, ...f.rel.split('/'))); removed.push(f.rel); total -= f.size; } catch {}
  }
  return { removed, total };
}

export function historySize(p) {
  let total = 0; let versions = 0;
  for (const f of walk(path.join(p.hub, '历史'), {})) { total += f.size; if (/@V\d+\.[^./]+$/.test(f.rel)) versions += f.size; }
  return { total, versions };
}

const BACKUP_RE = [
  /[_\-\s]?(v|V|ver)\d+[a-z]?(?=\.[^.]+$)/,
  /[_\-\s]?(backup|bak|备份|副本|copy|拷贝)[_\-\s\d]*(?=\.[^.]+$)/i,

  /[_\-\s]?\d{6,8}([_\-]\d{2,6})?(?=\.[^.]+$)/,
  / \(\d+\)(?=\.[^.]+$)/,
];
function stemOf(name) {
  let s = name;
  for (let i = 0; i < 3; i++) for (const re of BACKUP_RE) s = s.replace(re, '');
  return s;
}

export function tidyPlan(p) {
  return tidyPlanFrom(walk(p.root, { ignoreDir: (n, rp) => n === '_hub' || rp === '_临时存储' || n.startsWith('.') }));
}

export function tidyPlanFrom(all) {
  const files = all.filter(f => PROJECT_EXT.includes(path.extname(f.rel).toLowerCase()) && !/^(_hub|_临时存储)\//.test(f.rel) && !f.rel.split('/').some(x => x.startsWith('.')));
  const groups = new Map();
  for (const f of files) {
    const dir = path.posix.dirname(f.rel);
    const key = `${dir}/${stemOf(path.posix.basename(f.rel)).toLowerCase()}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(f);
  }
  const plan = [];
  for (const [key, arr] of groups) {
    if (arr.length < 2) continue;
    arr.sort((a, b) => b.mtime - a.mtime);

    const clean = arr.find(x => stemOf(path.posix.basename(x.rel)) === path.posix.basename(x.rel));
    const keep = clean || arr[0];
    plan.push({ 保留: keep.rel, 收走: arr.filter(x => x !== keep).map(x => ({ rel: x.rel, size: x.size, mtime: now(new Date(x.mtime)) })) });
  }

  return plan;
}

export function tidyApply(p, plan, by) {
  const moved = [];
  for (const g of plan) for (const x of g.收走) {
    const src = fromRel(p.root, x.rel);
    if (!exists(src)) continue;
    const dst = fromRel(p.root, `_hub/历史/整理/${x.rel}`);
    ensureDir(path.dirname(dst));
    if (exists(dst)) continue;
    fs.renameSync(src, dst);
    moved.push({ from: x.rel, to: rel(p.root, dst) });
  }
  const manifest = path.join(p.state, `整理-${stamp()}.json`);
  writeJSON(manifest, { 时间: now(), by, moved });
  logEvent(p, { 动作: '整理旧备份', 数量: moved.length, 清单: rel(p.root, manifest), by });
  return { moved, manifest };
}

export function tidyUndo(p) {
  let fsx = [];
  try { fsx = fs.readdirSync(p.state).filter(f => /^整理-.*\.json$/.test(f)).sort(); } catch {}
  if (!fsx.length) throw new Error('没有可撤销的整理记录');
  const mf = path.join(p.state, fsx[fsx.length - 1]);
  const m = readJSON(mf, { moved: [] });
  const back = [];
  for (const x of m.moved) {
    const src = fromRel(p.root, x.to); const dst = fromRel(p.root, x.from);
    if (exists(src) && !exists(dst)) { ensureDir(path.dirname(dst)); fs.renameSync(src, dst); back.push(x.from); }
  }
  fs.renameSync(mf, mf.replace(/\.json$/, '.已撤销.json'));
  return { back };
}

export function logEvent(p, ev) {
  try {
    ensureDir(p.state);
    const f = path.join(p.state, `流水-${today().slice(0, 7)}.jsonl`);
    fs.appendFileSync(f, JSON.stringify({ 时间: now(), ...ev }) + '\n', 'utf8');
  } catch {}
}
