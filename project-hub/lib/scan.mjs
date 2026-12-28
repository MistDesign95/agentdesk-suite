import fs from 'node:fs';
import path from 'node:path';
import { config, listCards, createCard, updateCard, isLibrary } from './store.mjs';
import { walk, readJSON, writeJSON, readText, now, today, fmtSize, globToRe, parseTime, fromRel, exists, ensureDir, rel } from './util.mjs';
import { PROJECT_EXT, MEDIA_EXT, softwareOfExt, USER, ZONE, normProjectStatus } from './schema.mjs';
import { detectIntake, ensureZone } from './intake.mjs';
import { whoUses, writerFor } from './occupy.mjs';
import { dailySnapshot, pruneHistory, logEvent } from './history.mjs';
import { getSection } from './fm.mjs';
import { strayRender, splitAgentRenders, recordRenderOutputs, renderKeyName } from './render.mjs';

function ignoreMatchers() {
  const pats = (config().扫描忽略 || []).map(globToRe);
  return name => pats.some(re => re.test(name));
}

export const aeAutoSave = r => /(?:^|\/)自动保存\/[^/]*(?:自动保存|auto-save)\s*\d+\.aep$/i.test(r);
export function lineForPath(lines, relFile) {
  for (const l of lines) {
    for (const raw of [].concat(l.fields.路径 || [])) {
      const pat = String(raw).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/$/, '');
      if (!pat) continue;
      if (pat.includes('*')) { const re = globToRe(pat); if (re.test(relFile) || re.test(path.posix.basename(relFile))) return l.id; }
      else if (relFile === pat || relFile.startsWith(pat + '/')) return l.id;
    }
  }
  return '';
}

const scanStateFile = p => path.join(p.state, '扫描.json');
export function scanState(p) { return readJSON(scanStateFile(p), null) || {}; }

export function sinceLastScan(p) { const t = +scanState(p).扫描毫秒 || 0; return t ? Date.now() - t : Infinity; }
function saveScanState(p, patch) { try { writeJSON(scanStateFile(p), { ...scanState(p), ...patch }); } catch {} }
const PRUNE_EVERY = 3600000;

export function scanProject(p, { by = '扫描' } = {}) {

  if (isLibrary(p)) { const res = { 基线: false, 新增: [], 改动: [], 消失: [], 卡: [], 快照: [], 收件箱: [], 提示: [] }; try { ensureZone(p); res.到货 = detectIntake(p, { by }).新批; } catch (e) { res.提示.push(`临时存储区：${e.message}`); } return res; }
  const ign = ignoreMatchers();
  const files = walk(p.root, {
    ignoreDir: (n, rp) => ign(n) || rp === '_hub' || rp === ZONE || n.startsWith('.'),
    ignoreFile: (n,r) => ign(n) || aeAutoSave(r),
  });
  const idxFile = path.join(p.state, '文件索引.json');
  const old = readJSON(idxFile, null);
  const idx = {}; for (const f of files) idx[f.rel] = [f.size, f.mtime];
  const res = { 基线: false, 新增: [], 改动: [], 消失: [], 卡: [], 快照: [], 收件箱: [], 提示: [] };
  ensureDir(p.state);

  res.收件箱 = processInbox(p);

  try {
    const pc = readText(p.card, '') || '';
    if (normProjectStatus((pc.match(/^状态:\s*(.*)$/m) || [])[1]) === '进行中') ensureZone(p);
    res.到货 = detectIntake(p, { by }).新批;
  } catch (e) { res.提示.push(`临时存储区：${e.message}`); }

  const moved = old && old.根 && path.resolve(old.根) !== path.resolve(p.root);
  if (!old || moved) {
    writeJSON(idxFile, { 时间: now(), 根: p.root, 文件: idx });
    res.基线 = true; res.数量 = files.length; if (moved) res.提示.push(`项目换了位置（原来在 ${old.根}），重新建立了基线`);
    logEvent(p, { 动作: moved ? '换位置后重建基线' : '扫描基线', 数量: files.length, 原位置: moved ? old.根 : undefined, by });
    saveScanState(p, { 上次扫描: now(), 扫描毫秒: Date.now() });
    return res;
  }
  const prev = old.文件 || {};
  for (const f of files) {
    const o = prev[f.rel];
    if (!o) res.新增.push(f);
    else if (o[0] !== f.size || Math.abs(o[1] - f.mtime) > 2000) res.改动.push({ ...f, 旧大小: o[0] });
  }
  for (const r of Object.keys(prev)) if (!(r in idx) && !aeAutoSave(r)) res.消失.push({ rel: r, size: prev[r][0] });

  const cards = listCards(p);
  const lines = cards.filter(c => c.type === 'L');
  const V = cards.filter(c => c.type === 'V');
  const openC = cards.filter(c => c.type === 'C' && c.fields.状态 === '未确认');
  const reg = readJSON(path.join(p.state, '已登记.json'), {}) || {};

  const registered = (relFile, mtime) => (reg[relFile] && reg[relFile] >= mtime - 1500) ||
    V.some(v => [].concat(v.fields.文件 || [], v.fields.小样 || []).includes(relFile) && !reg[relFile] && parseTime(v.fields.创建) >= mtime - 60000);
  const isProj = r => PROJECT_EXT.includes(path.posix.extname(r).toLowerCase());
  const isMedia = r => MEDIA_EXT.includes(path.posix.extname(r).toLowerCase());

  const upsert = (key, title, line, fact, files, remind = false) => {
    const exist = openC.find(c => c.fields.键 === key && String(c.fields.创建 || '').startsWith(today()));
    if (exist) {
      const prevFact = getSection(exist.body, '事实');
      updateCard(p, exist.id, { fields: { 文件: [...new Set([...(exist.fields.文件 || []), ...files])] }, sections: { 事实: `${prevFact}\n${fact}` } }, by);
      res.卡.push(exist.id);
    } else {
      const c = createCard(p, 'C', { fields: { 标题: title, 线: line, 来源: '扫描', 文件: files, 提醒: remind ? '是' : '否', 键: key }, sections: { 事实: fact }, by });
      res.卡.push(c.id);
    }
  };

  const occ = whoUses();
  const snapCtx = {};
  for (const f of res.改动.filter(x => isProj(x.rel))) {
    const sw = softwareOfExt(path.posix.extname(f.rel));
    const writer = sw && writerFor(occ, sw, path.resolve(p.root, f.rel));
    const busy = writer && writer.by !== USER && parseTime(writer.since) <= f.mtime + 60000;

    const snap = busy ? { ok: false } : dailySnapshot(p, f.rel, snapCtx);
    if (snap.ok) res.快照.push(snap.rel); else if (snap.why) res.提示.push(snap.why);
    if (registered(f.rel, f.mtime)) continue;
    if (busy) { res.提示.push(`${f.rel} 在 ${writer.by} 占用 ${sw} 期间被保存，等它登记版本/交班，不出补录卡`); continue; }
    upsert(`改:${f.rel}`, `${path.posix.basename(f.rel)} 被保存`, lineForPath(lines, f.rel),
      `- ${now(new Date(f.mtime))} ${sw ? sw + ' ' : ''}工程 ${f.rel} 被保存（${fmtSize(f.旧大小)}→${fmtSize(f.size)}），没有对应的版本卡。${snap.ok ? `当天快照：${snap.rel}` : ''}`,
      [f.rel]);
  }
  for (const f of res.新增.filter(x => isProj(x.rel))) {
    if (registered(f.rel, f.mtime)) continue;
    const bad = /[_\-\s](v\d+|backup|bak|备份|副本|copy)\b|[_\-\s]?(副本|备份)|\(\d+\)\.[^.]+$/i.test(path.posix.basename(f.rel));
    upsert(`新:${f.rel}`, `新工程 ${path.posix.basename(f.rel)}`, lineForPath(lines, f.rel),
      `- ${now(new Date(f.mtime))} 出现新工程文件 ${f.rel}（${fmtSize(f.size)}）。${bad ? '⚠ 名字像备份/另存版本：按约定工程只留一个固定名字，历史交给 _hub/历史。' : ''}`,
      [f.rel], bad);
  }
  for (const f of res.消失.filter(x => isProj(x.rel))) {
    upsert(`删:${f.rel}`, `${path.posix.basename(f.rel)} 不见了`, lineForPath(lines, f.rel),
      `- ${now()} 工程 ${f.rel} 上次扫描还在，这次不见了（改名、移动或删除）。如果不是你做的，请查看。`, [f.rel], true);
  }

  const media = [...res.新增, ...res.改动].filter(x => isMedia(x.rel) && !registered(x.rel, x.mtime));
  const split = splitAgentRenders(p, media, { projFiles: files.filter(x => isProj(x.rel)).map(x => x.rel), occ });
  recordRenderOutputs(p, split.agent);
  if (split.agent.size) res.渲染 = [...split.agent].map(([k, v]) => ({ 文件夹: renderKeyName(k), 个: v.length }));

  const byDir = new Map();
  for (const f of split.rest) {
    const d = path.posix.dirname(f.rel);
    if (!byDir.has(d)) byDir.set(d, []);
    byDir.get(d).push(f);
  }
  for (const [d, arr] of byDir) {
    arr.sort((a, b) => a.rel.localeCompare(b.rel));
    const names = arr.map(x => path.posix.basename(x.rel));
    const seq = arr.length > 12;
    const desc = seq ? `${arr.length} 个文件（${names[0]} … ${names[names.length - 1]}，像序列帧）` : names.join('、');
    const latest = Math.max(...arr.map(x => x.mtime));
    const stray = strayRender(d, arr.map(x => x.rel)) ? '。注意：这里不是工程旁的 render\\ 文件夹——渲染要出到渲出它的工程所在文件夹的 render\\ 里（是你自己放的就不用管）' : '';
    upsert(`媒:${d}`, `${d === '.' ? '根目录' : d} 有新输出`, lineForPath(lines, arr[0].rel),
      `- ${now(new Date(latest))} ${d === '.' ? '根目录' : d}/ 新增或更新：${desc}${stray}`, seq ? [d] : arr.map(x => x.rel));
  }

  if (!old || old.根 !== p.root || res.新增.length || res.改动.length || res.消失.length) writeJSON(idxFile, { 时间: now(), 根: p.root, 文件: idx });
  const st = scanState(p);
  const patch = { 上次扫描: now(), 扫描毫秒: Date.now() };
  if (res.快照.length || !(Date.now() - (+st.清理毫秒 || 0) < PRUNE_EVERY)) {
    const pr = pruneHistory(p); Object.assign(patch, { 上次清理: now(), 清理毫秒: Date.now() });
    if (pr.removed.length) res.提示.push(`清理了 ${pr.removed.length} 份过期快照`);
  }
  saveScanState(p, patch);
  res.卡 = [...new Set(res.卡)];
  if (res.卡.length || res.快照.length) logEvent(p, { 动作: '扫描', 卡: res.卡, 快照: res.快照.length, by });
  return res;
}

export function refreshIndex(p, rels) {
  const idxFile = path.join(p.state, '文件索引.json');
  const old = readJSON(idxFile, null);
  if (!old) return;
  for (const r of rels) {
    if (r.startsWith('_hub/') || r.startsWith(ZONE + '/')) continue;
    const abs = fromRel(p.root, r);
    try { const st = fs.statSync(abs); old.文件[r] = [st.size, Math.round(st.mtimeMs)]; } catch { delete old.文件[r]; }
  }
  writeJSON(idxFile, old);
}

export function markRegistered(p, rels) {
  const f = path.join(p.state, '已登记.json');
  const reg = readJSON(f, {}) || {};
  for (const r of rels) { try { reg[r] = Math.round(fs.statSync(fromRel(p.root, r)).mtimeMs); } catch {} }
  ensureDir(p.state); writeJSON(f, reg);
}

function processInbox(p) {
  const out = [];
  let fsx = [];
  try { fsx = fs.readdirSync(p.inbox, { withFileTypes: true }); } catch { return out; }
  for (const e of fsx) {
    if (!e.isFile() || e.name === '说明.txt' || e.name.startsWith('.') || e.name.endsWith('.tmp')) continue;
    const src = path.join(p.inbox, e.name);

    try { const st = fs.statSync(src); if (Date.now() - st.mtimeMs < 10000) continue; } catch { continue; }
    const dstDir = p.samples; ensureDir(dstDir);
    let dst = path.join(dstDir, e.name);
    for (let i = 2; exists(dst); i++) dst = path.join(dstDir, e.name.replace(/(\.[^.]+)?$/, `_${i}$1`));
    fs.renameSync(src, dst);
    const r = rel(p.root, dst);
    const c = createCard(p, 'V', { fields: { 标题: path.parse(e.name).name, 小样: [r], 来源: '收件箱' }, sections: { 改动: '（从收件箱登记，补一句改了什么）' }, by: '用户' });
    out.push(c.id);
  }
  return out;
}
