import fs from 'node:fs';
import path from 'node:path';
import { readProjectCard, writeProjectCard, listCards, updateCard, resolveLine } from './store.mjs';
import { appendToSection } from './fm.mjs';
import { walk, readJSON, writeJSON, writeAtomic, readText, exists, ensureDir, now, today, fmtSize, withLock } from './util.mjs';
import { PROJECT_EXT, VIDEO_EXT, IMAGE_EXT, softwareOfExt, ZONE, isUser } from './schema.mjs';
import { moveOne, normRel } from './move.mjs';
import { scanFileRefs, scanTreeRefs } from './refs.mjs';
import { logEvent } from './history.mjs';
import { refreshIndex } from './scan.mjs';

export const MDIR = p => path.join(p.hub, '迁移');
const jsonOf = (p, id) => path.join(MDIR(p), `${id}.json`);
export const planOf = (p, id) => path.join(MDIR(p), `${id}-方案.md`);
export const reportOf = (p, id) => path.join(MDIR(p), `${id}-盘点.md`);
export const OPEN_M = ['待整理', '待确认', '已搬动'];
export const ACTIONS = ['搬', '复制', '不动'];

const ext = n => path.extname(n).toLowerCase();
const isAbs = s => /^[A-Za-z]:[\\/]/.test(String(s)) || path.isAbsolute(String(s));
const PROJ = new Set(PROJECT_EXT.filter(e => !['.psd', '.psb'].includes(e)));
const SEQ_EXT = new Set(['.png', '.exr', '.jpg', '.jpeg', '.tif', '.tiff', '.tga', '.dpx', '.bmp', '.webp']);
const VIDEO = new Set(VIDEO_EXT);
const IMG = new Set([...IMAGE_EXT, '.exr', '.tif', '.tiff', '.tga', '.dpx', '.hdr', '.svg', '.ai', '.eps']);
const AUDIO = new Set(['.wav', '.mp3', '.aac', '.aif', '.aiff', '.flac', '.m4a', '.ogg']);
const DOC = new Set(['.md', '.txt', '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.csv', '.ppt', '.pptx', '.rtf']);
const BAK = /(^_?备份|^_?backup|[_\-\s(（]?(备份|backup|bak|自动保存|auto-?save|历史版本|旧版|archive)([_\-\s)）]|$))/i;
const CONTAINER = /^(c4d ?out|renders?|out(put)?|输出|渲染|spine ?out|exports?|\(素材\)|（素材）|footage)$/i;
const SEQ_RE = /^(.*?)([_.\-\s]?)(\d{3,})\.[a-z0-9]+$/i;
const SIB_DIR = ['素材', '_素材', ' 素材', '文件夹', ' 文件夹', '_images', ' images', '_assets'];

const verNum = n => { const m = n.replace(/\.[^.]+$/, '').match(/v(\d+)[a-z]?$|(\d{8})(?:_\d{4,6})?$/i); return m ? +(m[1] || m[2]) : 0; };

export function famKey(name) {
  let s = name.replace(/\.[^.]+$/, '');
  for (let i = 0; i < 4; i++) s = s.replace(/[_\-\s]*(v\d+[a-z]?|\d{8}(_\d{4,6})?|\d{4}[-.]\d{2}[-.]\d{2}|副本|copy|拷贝|备份|backup|bak|（已转换）|\(已转换\)|\(\d+\)|-\s*副本)$/i, '');
  return s.toLowerCase();
}

function newId(p) {
  let n = 0; try { for (const f of fs.readdirSync(MDIR(p))) { const m = f.match(/^M(\d+)\.json$/); if (m) n = Math.max(n, +m[1]); } } catch {}
  return `M${String(n + 1).padStart(3, '0')}`;
}

function normSource(p, s) {
  const raw = String(s || '').trim().replace(/^"|"$/g, '');
  if (!raw) throw new Error('来源是空的');
  if (isAbs(raw)) {
    const abs = path.resolve(raw);
    const r = path.relative(p.root, abs);
    if (!r || (!r.startsWith('..') && !path.isAbsolute(r))) {
      if (!r) throw new Error('不能把整个项目当来源：选项目里具体的文件夹（比如 03_工程/交接）');
      return normSource(p, r.split(path.sep).join('/'));
    }
    const back = path.relative(abs, p.root);
    if (!back.startsWith('..') && !path.isAbsolute(back)) throw new Error(`来源 ${raw} 把这个项目也包在里面了：选它下面具体的文件夹`);
    if (!exists(abs) || !fs.statSync(abs).isDirectory()) throw new Error(`找不到这个文件夹：${raw}`);
    return { 内: false, abs, 显示: abs };
  }
  const rel = normRel(raw);
  if (['_hub', ZONE].includes(rel.split('/')[0])) throw new Error('台账自己的文件夹不能当来源');
  const abs = path.join(p.root, ...rel.split('/'));
  if (!exists(abs) || !fs.statSync(abs).isDirectory()) throw new Error(`项目里没有这个文件夹：${rel}`);
  return { 内: true, rel, abs, 显示: rel };
}

function seqSummary(files) {
  const g = new Map();
  for (const f of files) {
    const b = path.posix.basename(f.rel); if (!SEQ_EXT.has(ext(b))) continue;
    const m = b.match(SEQ_RE); if (!m) continue;
    const k = `${path.posix.dirname(f.rel)}|${m[1]}${m[2]}|${ext(b)}`;
    const e = g.get(k) || { 前缀: m[1] + m[2], 扩展: ext(b), 目录: path.posix.dirname(f.rel), 帧: [], 宽: m[3].length }; e.帧.push(+m[3]); g.set(k, e);
  }
  return [...g.values()].filter(e => e.帧.length >= 10).map(e => { e.帧.sort((a, b) => a - b); return `${e.目录 === '.' ? '' : e.目录 + '/'}${e.前缀}[${String(e.帧[0]).padStart(e.宽, '0')}-${String(e.帧[e.帧.length - 1]).padStart(e.宽, '0')}]${e.扩展}（${e.帧.length} 帧）`; });
}
function kindOfDir(abs) {
  const files = walk(abs, { max: 30000 });
  const size = files.reduce((n, f) => n + f.size, 0);
  const newest = files.reduce((m, f) => Math.max(m, f.mtime), 0);
  const proj = files.filter(f => PROJ.has(ext(f.rel)));
  const seqs = seqSummary(files);
  const by = k => files.filter(f => k.has(ext(f.rel))).reduce((n, f) => n + f.size, 0);
  let 种类 = '其他'; let 软件 = '';
  if (proj.length) {
    种类 = '工程';
    const cnt = {}; for (const f of proj) { const s = softwareOfExt(ext(f.rel)) || ext(f.rel).slice(1).toUpperCase(); cnt[s] = (cnt[s] || 0) + f.size; }
    软件 = Object.entries(cnt).sort((a, b) => b[1] - a[1])[0][0];
  } else if (seqs.length) 种类 = '序列';
  else {
    const m = [['视频', by(VIDEO)], ['音频', by(AUDIO)], ['图片', by(IMG)], ['PS', by(new Set(['.psd', '.psb']))], ['文档', by(DOC)]].sort((a, b) => b[1] - a[1])[0];
    if (m[1] > size * 0.5) 种类 = m[0];
  }
  return { 文件数: files.length, 大小: size, 最新: newest, 种类, 软件, 序列: seqs.slice(0, 6), 工程: proj.slice(0, 8).map(f => f.rel), files };
}
function hasProjOrSeq(abs) {
  let ents = []; try { ents = fs.readdirSync(abs, { withFileTypes: true }); } catch { return false; }
  if (ents.some(e => e.isFile() && PROJ.has(ext(e.name)))) return true;
  const nums = ents.filter(e => e.isFile() && SEQ_EXT.has(ext(e.name)) && SEQ_RE.test(e.name)).length;
  return nums >= 10;
}
function isContainer(abs, name) {
  let ents = []; try { ents = fs.readdirSync(abs, { withFileTypes: true }); } catch { return false; }
  if (ents.some(e => e.isFile() && PROJ.has(ext(e.name)))) return false;
  const dirs = ents.filter(e => e.isDirectory() && !e.name.startsWith('.'));
  if (dirs.length < 2) return false;
  return CONTAINER.test(name) || dirs.filter(d => hasProjOrSeq(path.join(abs, d.name))).length >= 2;
}
function statOf(abs) { const st = fs.statSync(abs); return { 大小: st.size, 最新: Math.round(st.mtimeMs) }; }

function itemsOf(src, dirAbs, depth = 0) {
  const out = [];
  let ents = []; try { ents = fs.readdirSync(dirAbs, { withFileTypes: true }); } catch { return out; }
  ents = ents.filter(e => !e.name.startsWith('.') && !/^(desktop\.ini|thumbs\.db)$/i.test(e.name));
  const used = new Set();
  const show = abs => (src.内 ? path.relative(src.root, abs).split(path.sep).join('/') : abs);

  const proj = ents.filter(e => e.isFile() && PROJ.has(ext(e.name))).map(e => ({ e, ...statOf(path.join(dirAbs, e.name)) }));
  const fams = new Map();
  for (const f of proj) { const k = `${famKey(f.e.name)}${ext(f.e.name)}`; if (!fams.has(k)) fams.set(k, []); fams.get(k).push(f); }
  const sibsOf = name => {
    const stem = name.replace(/\.[^.]+$/, '');
    return ents.filter(e => e.name !== name && (e.isFile() ? e.name.replace(/\.[^.]+$/, '') === stem && !PROJ.has(ext(e.name)) : SIB_DIR.some(s => e.name === stem + s))).map(e => e.name);
  };
  for (const arr of fams.values()) {
    arr.sort((a, b) => (Math.abs(b.最新 - a.最新) > 2000 ? b.最新 - a.最新 : verNum(b.e.name) - verNum(a.e.name)));
    const main = arr[0]; const sibs = sibsOf(main.e.name);
    const all = [main.e.name, ...sibs];
    let size = 0, files = 0, newest = main.最新;
    for (const n of all) { const a = path.join(dirAbs, n); if (fs.statSync(a).isDirectory()) { const k = kindOfDir(a); size += k.大小; files += k.文件数; newest = Math.max(newest, k.最新); } else { const s = statOf(a); size += s.大小; files++; } }
    for (const o of arr) { used.add(o.e.name); for (const s of sibsOf(o.e.name)) used.add(s); }
    out.push({ 路径: path.join(dirAbs, main.e.name), 显示: show(path.join(dirAbs, main.e.name)), 名: main.e.name, 目录: false, 种类: BAK.test(main.e.name) ? '备份' : '工程', 软件: softwareOfExt(ext(main.e.name)) || ext(main.e.name).slice(1).toUpperCase(), 同组: sibs, 旧版: arr.slice(1).map(o => o.e.name), 文件数: files, 大小: size, 最新: newest });
  }

  for (const e of ents.filter(x => x.isDirectory() && !used.has(x.name))) {
    const abs = path.join(dirAbs, e.name);
    if (BAK.test(e.name) || /^(Adobe After Effects 自动保存|Adobe After Effects Auto-Save|backup|自动保存)$/i.test(e.name)) { const k = kindOfDir(abs); out.push({ 路径: abs, 显示: show(abs), 名: e.name, 目录: true, 种类: '备份', 软件: k.软件, 文件数: k.文件数, 大小: k.大小, 最新: k.最新 }); continue; }
    if (depth < 2 && isContainer(abs, e.name)) { out.push(...itemsOf(src, abs, depth + 1).map(x => ({ ...x, 容器: x.容器 || show(abs) }))); continue; }
    const k = kindOfDir(abs);
    out.push({ 路径: abs, 显示: show(abs), 名: e.name, 目录: true, 种类: k.种类, 软件: k.软件, 序列: k.序列, 工程: k.工程, 文件数: k.文件数, 大小: k.大小, 最新: k.最新, _files: k.files });
  }

  for (const e of ents.filter(x => x.isFile() && !used.has(x.name))) {
    const n = e.name; const x = ext(n); const abs = path.join(dirAbs, n);
    const 种类 = BAK.test(n) ? '备份' : VIDEO.has(x) ? '视频' : AUDIO.has(x) ? '音频' : ['.psd', '.psb'].includes(x) ? 'PS' : IMG.has(x) ? '图片' : DOC.has(x) || x === '.json' ? '文档' : '其他';
    out.push({ 路径: abs, 显示: show(abs), 名: n, 目录: false, 种类, 软件: '', 文件数: 1, ...statOf(abs) });
  }
  return out;
}

function destOf(it, src) {
  const inJiao = src.内 && /(^|\/)交接(\/|$)/.test(it.显示);
  const base = it.目录 && inJiao ? it.名.replace(/[_\-\s]?20\d{6}$/, '') || it.名 : it.名;
  const hint = `${src.显示}/${it.容器 || ''}/${it.名}`;
  switch (it.种类) {
    case '工程': {
      const sw = it.软件;
      const top = sw === 'AE' ? '03_工程/AE' : ['C4D', 'Blender', 'HIP', 'MA', 'MB', 'MAX'].includes(sw) ? '03_工程/三维' : sw === 'Spine' ? '03_工程/Spine' : sw ? `03_工程/${sw}` : '03_工程';
      if (it.目录) return `${top}/${base}`;
      if (it.同组 && it.同组.length) return `${top}/${it.名.replace(/\.[^.]+$/, '')}/${it.名}`;
      return `${top}/${it.名}`;
    }

    case '序列': return `03_工程/${/spine/i.test(hint) ? 'Spine/' : /c4d|三维|render|渲染|blender|oc[\s_]|octane/i.test(hint) ? '三维/' : ''}render/${base}`;
    case '视频': return /进度|提交|预览|审核|成片|输出|小样|demo/i.test(it.名) ? `03_工程/AE/render/${it.名}` : `02_素材/视频/${it.名}`;
    case '音频': return `02_素材/音频/${it.名}`;
    case 'PS': return `02_素材/PS/${it.名}`;
    case '图片': return `02_素材/图片/${it.名}`;
    case '文档': return `00_资料/${it.名}`;
    default: return `02_素材/其他/${it.名}`;
  }
}

export function newMigration(p, sources, { 说明 = '', by } = {}) {
  if (!by) throw new Error('要写明是谁（--by …）');
  const srcs = [].concat(sources || []).filter(Boolean).map(s => ({ ...normSource(p, s), root: p.root }));
  if (!srcs.length) throw new Error('要写来源：旧的工作文件夹（完整路径），或者项目里要整理的文件夹（比如 03_工程/交接）');
  const open = listMigrations(p).find(m => OPEN_M.includes(m.状态));
  if (open) throw new Error(`这个项目还有一个没做完的迁移 ${open.id}（${open.状态}）：先做完或撤销它`);

  const pfiles = walk(p.root, { ignoreDir: (n, rp) => rp === '_hub' || rp === ZONE || n.startsWith('.') });
  const pidx = new Map(); const pname = new Map();
  for (const f of pfiles) { const b = path.posix.basename(f.rel).toLowerCase(); const k = `${b}|${f.size}`; if (!pidx.has(k)) pidx.set(k, f.rel); if (!pname.has(b)) pname.set(b, f.rel); }
  const items = []; const notes = []; const refsOld = []; const refsProj = [];
  srcs.forEach((s, i) => {
    for (const it of itemsOf(s, s.abs)) items.push({ ...it, 源: i });
    if (!s.内) {

      const olds = walk(s.abs, { max: 50000 }).filter(f => PROJ.has(ext(f.rel)) && f.size < 3 * 1024 ** 3);
      let budget = 8 * 1024 ** 3;
      for (const f of olds.sort((a, b) => b.mtime - a.mtime)) {
        if (budget <= 0) { notes.push(`旧目录里的工程太多，后面 ${olds.length - refsOld.length} 个没查引用`); break; }
        budget -= f.size;
        try { const r = scanFileRefs(path.join(s.abs, ...f.rel.split('/')), [s.abs], { 全部: true }); if (r.结果 && r.结果.length) refsOld.push({ 源: i, 文件: f.rel, 路径: r.结果[0].全部 || r.结果[0].例子 }); } catch {}
      }
    }
  });

  const outs = srcs.filter(s => !s.内).map(s => s.abs);
  if (outs.length) { const r = scanTreeRefs(p.root, outs, { ignore: (n, rp) => rp === ZONE, all: true }); for (const x of r.结果) if (x.指向) refsProj.push(x); }

  for (const it of items) {
    const s = srcs[it.源];
    if (!s.内 && it.种类 !== '备份') {
      if (!it.目录) {
        const hit = pidx.get(`${it.名.toLowerCase()}|${it.大小}`); if (hit && !(it.同组 || []).length) it.已在项目 = hit;
        else { const same = pname.get(it.名.toLowerCase()); if (same) it.同名 = same; }
      }
      else if (it._files && it._files.length) {
        const sample = [...it._files].sort((a, b) => b.size - a.size).slice(0, 30);
        const tops = {}; let hits = 0;
        for (const f of sample) { const h = pidx.get(`${path.posix.basename(f.rel).toLowerCase()}|${f.size}`); if (!h) continue; hits++; const top = h.slice(0, Math.max(0, h.length - f.rel.length - 1)); tops[top] = (tops[top] || 0) + 1; }
        if (hits >= Math.ceil(sample.length * 0.8)) it.已在项目 = Object.entries(tops).sort((a, b) => b[1] - a[1])[0][0] || '（项目里）';
      }
      const under = a => { const r = path.relative(it.路径, a); return !r || (!r.startsWith('..') && !path.isAbsolute(r)); };
      const abs = x => (/^\/[a-z]\//i.test(x) ? x : x).replace(/\//g, path.sep);
      it.旧引用 = refsOld.filter(r => r.源 === it.源 && r.文件 !== path.relative(s.abs, it.路径).split(path.sep).join('/') && (r.路径 || []).some(x => under(abs(x)))).map(r => r.文件);
      it.项目引用 = refsProj.filter(r => r.指向.some(t => (t.全部 || t.例子 || []).some(x => under(abs(x))))).map(r => r.文件);
    }
    delete it._files;
  }

  const lines = listCards(p, { type: 'L' });
  const lineFor = to => {
    const pick = re => (lines.find(l => re.test(l.fields.名称 || '')) || {}).fields?.名称 || '';
    if (/^03_工程\/AE\//.test(to)) return pick(/ae|合成|后期/i);
    if (/^03_工程\/三维\//.test(to)) return pick(/三维|c4d|3d|blender|渲染/i);
    if (/^03_工程\/Spine\//.test(to)) return pick(/spine|骨骼|角色动画/i);
    return '';
  };
  const rows = []; const usedDst = new Set();
  for (const it of items) {
    if (it.种类 === '备份') continue;
    const s = srcs[it.源];
    let 动作 = '搬'; let 到 = destOf(it, s); let 说明 = '';
    if (it.已在项目) { 动作 = '不动'; 到 = ''; 说明 = `项目里已经有一样的：${it.已在项目}`; }
    else if (it.同名 && it.种类 === '工程') { 动作 = '不动'; 到 = ''; 说明 = `项目里有同名的 ${it.同名}（内容不一样，可能那份更新），先不动`; }
    else if (it.种类 === '其他') { 动作 = '不动'; 到 = ''; 说明 = '拿不准是什么，先不动'; }
    if (s.内 && 到 === it.显示) { 动作 = '不动'; 到 = ''; 说明 = '已经在合适的位置'; }
    if (到 && /\/render\//.test(到) && !说明) 说明 = /^03_工程\/render\//.test(到) ? '渲染放在渲出它的工程旁的 render\\：拿不准是哪个工程渲的，确认后改「到」（是素材就放 02_素材）' : '渲染放在渲出它的工程旁的 render\\（按软件猜的，工程在子文件夹里就挪到那个子文件夹的 render\\）';
    if (到) { let d = 到; for (let k = 2; usedDst.has(d.toLowerCase()) || exists(path.join(p.root, ...d.split('/'))); k++) d = 到.replace(/(\.[^./]+)?$/, `_${k}$1`); 到 = d; usedDst.add(d.toLowerCase()); }
    rows.push({ n: rows.length + 1, 从: s.内 ? it.显示 : it.路径, 动作, 到, 线: 到 ? lineFor(到) : '', 标记: markOf(it), 说明 });
  }
  const id = newId(p);
  ensureDir(MDIR(p));
  const data = { id, 状态: '待整理', 来源: srcs.map(s => (s.内 ? s.rel : s.abs)), 说明, by, 创建: now(), 盘点: { 条目: items.length, 备份: items.filter(x => x.种类 === '备份').length, 提醒: notes } };
  writeJSON(jsonOf(p, id), data);
  writeAtomic(reportOf(p, id), reportText(p, id, srcs, items, refsOld, refsProj, notes));
  writePlan(p, data, rows);
  logEvent(p, { 动作: '迁移盘点', 迁移: id, 来源: data.来源, 条目: items.length, by });
  return { id, rows, 条目: items.length, 盘点: rel2(p, reportOf(p, id)), 方案: rel2(p, planOf(p, id)) };
}
const rel2 = (p, a) => path.relative(p.root, a).split(path.sep).join('/');
function markOf(it) {
  const m = [];
  if ((it.同组 || []).length) m.push(`连同：${it.同组.join('、')}`);
  if (it.同名) m.push(`项目里有同名的：${it.同名}`);
  if ((it.旧版 || []).length) m.push(`旧版 ${it.旧版.length} 个留在原处`);
  if ((it.项目引用 || []).length) m.push(`项目里 ${it.项目引用.length} 个工程在用它`);
  if ((it.旧引用 || []).length) m.push(`旧目录里 ${it.旧引用.length} 个工程引用它`);
  return m.join('；');
}

function reportText(p, id, srcs, items, refsOld, refsProj, notes) {
  const t = ms => (ms ? now(new Date(ms)).slice(5) : '');
  const L = [`# ${id} 盘点`, '', `> 工具生成（${now()}），只描述现状。要搬什么、搬到哪写在 \`${id}-方案.md\`。`, ''];
  srcs.forEach((s, i) => {
    const its = items.filter(x => x.源 === i);
    const tot = its.reduce((n, x) => n + x.大小, 0); const cnt = its.reduce((n, x) => n + x.文件数, 0);
    L.push(`## 来源 ${i + 1}：${s.显示}（${s.内 ? '项目里' : '项目外'}，${cnt} 个文件，${fmtSize(tot)}）`, '');
    const sec = (title, list, fmt) => { if (!list.length) return; L.push(`### ${title}（${list.length}）`); for (const x of list) L.push(fmt(x)); L.push(''); };
    const where = x => `\`${s.内 ? x.显示 : path.relative(s.abs, x.路径).split(path.sep).join('/')}\``;
    sec('工程', its.filter(x => x.种类 === '工程'), x => `- ${where(x)}｜${x.软件}｜${t(x.最新)} 保存｜${fmtSize(x.大小)}${x.目录 && (x.工程 || []).length ? `｜里面：${x.工程.slice(0, 4).join('、')}${x.工程.length > 4 ? '…' : ''}` : ''}${(x.同组 || []).length ? `｜连同 ${x.同组.join('、')}` : ''}${(x.旧版 || []).length ? `｜旧版：${x.旧版.join('、')}` : ''}${x.已在项目 ? `｜项目里已有：${x.已在项目}` : ''}${(x.项目引用 || []).length ? `｜项目里在用它：${x.项目引用.slice(0, 3).join('、')}` : ''}${(x.旧引用 || []).length ? `｜旧目录里引用它：${x.旧引用.slice(0, 3).join('、')}${x.旧引用.length > 3 ? '…' : ''}` : ''}`);
    sec('渲染 / 序列', its.filter(x => x.种类 === '序列'), x => `- ${where(x)}｜${x.文件数} 个文件，${fmtSize(x.大小)}｜${t(x.最新)}${(x.序列 || []).length ? `｜${x.序列.slice(0, 3).join('；')}` : ''}${x.已在项目 ? `｜项目里已有：${x.已在项目}` : ''}${(x.项目引用 || []).length ? `｜项目里在用它：${x.项目引用.slice(0, 3).join('、')}` : ''}${(x.旧引用 || []).length ? `｜旧目录里引用它：${x.旧引用.slice(0, 3).join('、')}${x.旧引用.length > 3 ? '…' : ''}` : ''}`);
    sec('素材（视频、音频、PS、图片）', its.filter(x => ['视频', '音频', 'PS', '图片'].includes(x.种类)), x => `- ${where(x)}｜${x.种类}｜${fmtSize(x.大小)}${x.目录 ? `，${x.文件数} 个文件` : ''}${x.已在项目 ? `｜项目里已有：${x.已在项目}` : ''}${(x.旧引用 || []).length ? `｜旧目录里引用它：${x.旧引用.slice(0, 3).join('、')}` : ''}`);
    sec('文档、说明', its.filter(x => x.种类 === '文档'), x => `- ${where(x)}｜${fmtSize(x.大小)}`);
    sec('拿不准的', its.filter(x => x.种类 === '其他'), x => `- ${where(x)}｜${fmtSize(x.大小)}${x.目录 ? `，${x.文件数} 个文件` : ''}`);
    sec('备份和自动保存（留在原处，不进方案）', its.filter(x => x.种类 === '备份'), x => `- ${where(x)}｜${fmtSize(x.大小)}`);
  });
  if (refsProj.length) { L.push('## 项目里的工程还引用着旧目录', ''); for (const r of refsProj) L.push(`- \`${r.文件}\`：${r.指向.map(x => `${x.次数} 处，比如 ${(x.例子 || [])[0] || ''}`).join('；')}`); L.push(''); }
  if (refsOld.length) { L.push('## 旧目录里的工程引用了什么（搬走被引用的东西，这些旧工程会找不到；它们本来就该当历史留着）', ''); for (const r of refsOld.slice(0, 40)) L.push(`- \`${r.文件}\`：${(r.路径 || []).length} 处，比如 ${(r.路径 || [])[0] || ''}`); if (refsOld.length > 40) L.push(`- ……还有 ${refsOld.length - 40} 个`); L.push(''); }
  if (notes.length) L.push('## 提醒', '', ...notes.map(n => `- ${n}`), '');
  return L.join('\n');
}

const HEAD = ['#', '从', '动作', '到', '线', '标记', '说明'];
function writePlan(p, data, rows, warn = []) {
  const esc = s => String(s ?? '').replace(/\|/g, '／').replace(/\r?\n/g, ' ');
  const L = [
    `# ${data.id} 迁移方案`, '',
    `> 来源：${data.来源.join('；')}${data.说明 ? `｜${data.说明}` : ''}`,
    `> 改这张表，然后运行 \`hub migrate check ${data.id} -p 项目 --by 你\`。**用户在看板上确认后工具才会搬**，你不要自己挪文件。盘点在 \`${data.id}-盘点.md\`。`,
    '> 从：项目外写完整路径，项目里写相对路径。动作：搬（同一个盘里是改名，原处就没了；跨盘自动改成复制、原件留着）/ 复制（原件留着）/ 不动（记一笔，不搬）。',
    '> 到：项目里的相对路径（目标不能已存在）。工程文件连同它的同名素材文件夹、同名 .json 会一起搬到「到」所在的文件夹（标记里写着「连同」）。',
    '> 线：搬过去以后归哪条线（写线名），工具会把那个文件夹设成这条线的对应文件夹。标记由工具算，改了也会被重算。',
    '> 工程里写死的路径（AE 素材、C4D 贴图、渲染输出）搬完要在软件里重新链接；搬完运行 hub migrate refs 查还有哪些指向旧位置。',
    ...warn.map(w => `> ⚠ ${w}`), '',
    `| ${HEAD.join(' | ')} |`, `|${HEAD.map(() => '---').join('|')}|`,
    ...rows.map(r => `| ${r.n} | ${esc(r.从)} | ${esc(r.动作)} | ${esc(r.到)} | ${esc(r.线)} | ${esc(r.标记)} | ${esc(r.说明)} |`), '',
  ];
  writeAtomic(planOf(p, data.id), L.join('\n'));
}
export function parsePlan(p, id) {
  const text = readText(planOf(p, id), null);
  if (text == null) throw new Error(`没有 ${id} 的方案`);
  const rows = [];
  for (const line of text.split(/\r?\n/)) {
    if (!/^\s*\|/.test(line) || /^\s*\|\s*-/.test(line)) continue;
    const c = line.trim().replace(/^\||\|$/g, '').split('|').map(s => s.trim());
    if (!/^\d+$/.test(c[0])) continue;
    rows.push({ n: +c[0], 从: c[1] || '', 动作: c[2] || '不动', 到: c[3] || '', 线: c[4] || '', 标记: c[5] || '', 说明: c[6] || '' });
  }
  return rows;
}
export function readMigration(p, id) { const d = readJSON(jsonOf(p, id), null); if (!d) throw new Error(`没有迁移 ${id}`); return d; }
export function listMigrations(p) {
  let fsx = []; try { fsx = fs.readdirSync(MDIR(p)).filter(f => /^M\d+\.json$/.test(f)).sort(); } catch {}
  return fsx.map(f => readJSON(path.join(MDIR(p), f), null)).filter(Boolean);
}

function siblingsOf(abs) {
  if (fs.statSync(abs).isDirectory() || !PROJ.has(ext(abs))) return [];
  const dir = path.dirname(abs); const name = path.basename(abs); const stem = name.replace(/\.[^.]+$/, '');
  let ents = []; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch {}
  return ents.filter(e => e.name !== name && (e.isFile() ? e.name.replace(/\.[^.]+$/, '') === stem && !PROJ.has(ext(e.name)) : SIB_DIR.some(s => e.name === stem + s))).map(e => path.join(dir, e.name));
}
const srcAbs = (p, from) => (isAbs(from) ? path.resolve(from) : path.join(p.root, ...normRel(from).split('/')));

function examine(p, data, rows) {
  const errors = []; const warnings = []; const dsts = new Map();
  const lines = listCards(p, { type: 'L' });
  for (const r of rows) {
    if (!ACTIONS.includes(r.动作)) { errors.push(`#${r.n} 动作只能是：${ACTIONS.join(' / ')}`); continue; }
    if (r.线 && !lines.some(l => l.id === r.线 || l.fields.名称 === r.线)) errors.push(`#${r.n} 没有这条线：${r.线}（现有：${lines.map(l => l.fields.名称).join('、') || '无'}）`);
    if (r.动作 === '不动') { r.标记 = r.标记 || ''; continue; }
    let abs; try { abs = srcAbs(p, r.从); } catch (e) { errors.push(`#${r.n} ${e.message}`); continue; }
    if (!exists(abs)) { errors.push(`#${r.n} 找不到：${r.从}`); continue; }
    let to; try { to = normRel(r.到); } catch (e) { errors.push(`#${r.n} 「到」${e.message}`); continue; }
    if (['_hub', ZONE].includes(to.split('/')[0])) { errors.push(`#${r.n} 不能搬进 ${to.split('/')[0]}`); continue; }
    const sibs = siblingsOf(abs);
    const destDir = fs.statSync(abs).isDirectory() ? '' : path.posix.dirname(to);
    const targets = [to, ...sibs.map(s => `${destDir === '.' ? '' : destDir + '/'}${path.basename(s)}`)];
    for (const t of targets) {
      const k = t.toLowerCase();
      if (dsts.has(k)) errors.push(`#${r.n} 和 #${dsts.get(k)} 搬到了同一个地方：${t}`); else dsts.set(k, r.n);
      if (exists(path.join(p.root, ...t.split('/')))) errors.push(`#${r.n} 目标已经有东西了：${t}`);
    }
    if (!isAbs(r.从)) { const f = normRel(r.从); if (to === f || to.startsWith(f + '/')) errors.push(`#${r.n} 不能搬进自己里面`); }
    r.标记 = [sibs.length ? `连同：${sibs.map(s => path.basename(s)).join('、')}` : '', ...String(r.标记 || '').split('；').filter(x => x && !x.startsWith('连同：'))].filter(Boolean).join('；');
  }

  const froms = rows.filter(r => r.动作 !== '不动').map(r => ({ n: r.n, a: (() => { try { return srcAbs(p, r.从); } catch { return ''; } })() })).filter(x => x.a);
  for (const x of froms) for (const y of froms) if (x !== y && y.a.startsWith(x.a + path.sep)) errors.push(`#${y.n} 在 #${x.n} 里面：#${x.n} 整个搬走后它就不在原处了，删掉 #${y.n} 或把 #${x.n} 改成更细的几行`);
  return { errors, warnings };
}

export function checkMigration(p, id, by) {
  const data = readMigration(p, id);
  if (!['待整理', '待确认'].includes(data.状态)) throw new Error(`${id} 已经「${data.状态}」了`);
  const rows = parsePlan(p, id);
  if (!rows.length) throw new Error(`${id} 的方案表是空的`);
  const r = examine(p, data, rows);
  writePlan(p, data, rows);
  if (r.errors.length) return { ok: false, 问题: r.errors, 提醒: r.warnings };
  data.状态 = '待确认'; data.方案 = { by, 时间: now() };
  writeJSON(jsonOf(p, id), data);
  return { ok: true, 问题: [], 提醒: r.warnings, rows };
}

export function applyMigration(p, id, by, edits = []) {
  if (!isUser(by)) throw new Error('迁移方案只有用户能确认执行：告诉用户去看板「迁入 / 整理工程」里逐条看过再点确认');
  const data = readMigration(p, id);
  if (!['待整理', '待确认'].includes(data.状态)) throw new Error(`${id} 已经「${data.状态}」了`);
  let rows = parsePlan(p, id);
  for (const e of edits || []) { const r = rows.find(x => x.n === +e.n); if (!r) continue; if (e.on === false) r.动作 = '不动'; if (e.到 != null && String(e.到).trim()) r.到 = String(e.到).trim(); }
  const chk = examine(p, data, rows);
  writePlan(p, data, rows);
  if (chk.errors.length) throw new Error(`方案有问题，没有执行：\n- ${chk.errors.join('\n- ')}`);
  const done = []; let failed = '';
  for (const r of rows.filter(x => x.动作 !== '不动')) {
    const abs = srcAbs(p, r.从); const to = normRel(r.到);
    const isDir = fs.statSync(abs).isDirectory();
    const members = [[abs, to], ...siblingsOf(abs).map(s => [s, `${path.posix.dirname(to) === '.' ? '' : path.posix.dirname(to) + '/'}${path.basename(s)}`])];
    if (isDir) members.splice(1);
    for (const [a, t] of members) {
      const inside = !path.relative(p.root, a).startsWith('..') && !path.isAbsolute(path.relative(p.root, a));
      const from = inside ? path.relative(p.root, a).split(path.sep).join('/') : a;
      try { const m = moveOne(p, from, t, { mode: r.动作 === '复制' ? '复制' : '搬', by }); done.push({ n: r.n, 从: m.从, 到: m.到, 方式: m.方式, 文件数: m.文件数, 大小: m.大小, 项目内: inside }); }
      catch (e) { failed = `#${r.n} ${e.message}`; break; }
    }
    if (failed) break;
  }

  const linesAdded = [];
  if (!failed) for (const r of rows.filter(x => x.动作 !== '不动' && x.线)) {
    try {
      const lid = resolveLine(p, r.线); const l = listCards(p, { type: 'L' }).find(x => x.id === lid);
      const abs = path.join(p.root, ...normRel(r.到).split('/'));
      const folder = exists(abs) && fs.statSync(abs).isDirectory() ? normRel(r.到) : path.posix.dirname(normRel(r.到));
      const cur = [].concat(l.fields.路径 || []);
      if (folder && folder !== '.' && !cur.some(x => folder === x || folder.startsWith(String(x).replace(/\/$/, '') + '/'))) { updateCard(p, lid, { fields: { 路径: [...cur, folder] }, note: `迁移 ${id}：对应文件夹加上 ${folder}` }, by); linesAdded.push({ 线: lid, 路径: folder }); }
    } catch {}
  }

  for (const s of data.来源) if (!isAbs(s)) removeEmpty(path.join(p.root, ...s.split('/')));
  data.结果 = { by, 时间: now(), done, 失败: failed, 线: linesAdded }; delete data.撤销;
  data.状态 = done.length ? '已搬动' : data.状态;
  writeJSON(jsonOf(p, id), data);
  withLock(p.lock, () => { const c = readProjectCard(p); writeProjectCard(p, { ...c.fields, 更新: now() }, appendToSection(c.body, '记录', `- ${now()} ${by} 迁移 ${id}：搬了 ${done.length} 项${failed ? `，在 ${failed.split(' ')[0]} 停下` : ''}`), c.order); });
  logEvent(p, { 动作: '迁移搬动', 迁移: id, 搬了: done.length, 失败: failed || undefined, by });
  if (failed && !done.length) throw new Error(`没搬成：${failed}`);
  return { done, 失败: failed, 线: linesAdded };
}
function removeEmpty(dir) {
  try {
    if (!fs.statSync(dir).isDirectory()) return false;
    for (const e of fs.readdirSync(dir)) removeEmpty(path.join(dir, e));
    if (!fs.readdirSync(dir).length) { fs.rmdirSync(dir); return true; }
  } catch {}
  return false;
}

export function undoMigration(p, id, by) {
  if (!isUser(by)) throw new Error('撤销迁移只有用户能做');
  const data = readMigration(p, id);
  if (data.状态 !== '已搬动') throw new Error(`${id} 是「${data.状态}」，不能撤销${data.状态 === '已完成' ? '（已经完成了）' : ''}`);
  const back = []; const skipped = [];
  for (const d of [...(data.结果?.done || [])].reverse()) {
    const dst = path.join(p.root, ...d.到.split('/'));
    if (!exists(dst)) { skipped.push(`${d.到}（不在了）`); continue; }
    try {
      if (d.方式 === '搬') {
        if (d.项目内) moveOne(p, d.到, d.从, { by });
        else {
          if (exists(d.从)) { skipped.push(`${d.从}（原处又有东西了）`); continue; }
          const files = fs.statSync(dst).isDirectory() ? walk(dst, {}).map(f => `${d.到}/${f.rel}`) : [d.到];
          ensureDir(path.dirname(d.从)); fs.renameSync(dst, d.从); refreshIndex(p, files);
        }
      } else {
        const t = path.join(p.root, ZONE, `撤回-${id}`, ...d.到.split('/'));
        const files = fs.statSync(dst).isDirectory() ? walk(dst, {}).map(f => `${d.到}/${f.rel}`) : [d.到];
        ensureDir(path.dirname(t)); fs.renameSync(dst, t); refreshIndex(p, files);
      }
      back.push(d.到);
    } catch (e) { skipped.push(`${d.到}（${e.message}）`); }
  }

  for (const d of data.结果?.done || []) {
    let dir = path.dirname(path.join(p.root, ...d.到.split('/')));
    while (dir.length > p.root.length && dir.startsWith(p.root)) { try { if (fs.readdirSync(dir).length) break; fs.rmdirSync(dir); } catch { break; } dir = path.dirname(dir); }
  }
  for (const a of data.结果?.线 || []) {
    try { const l = listCards(p, { type: 'L' }).find(x => x.id === a.线); if (l) updateCard(p, a.线, { fields: { 路径: [].concat(l.fields.路径 || []).filter(x => x !== a.路径) }, note: `撤销迁移 ${id}` }, by); } catch {}
  }
  data.撤销 = { by, 时间: now(), 搬回: back, 没动: skipped };
  data.状态 = '待确认'; delete data.结果; delete data.引用;
  writeJSON(jsonOf(p, id), data);
  logEvent(p, { 动作: '迁移撤销', 迁移: id, 搬回: back.length, by });
  return { 搬回: back, 没动: skipped };
}

export function migrationRefs(p, id) {
  const data = readMigration(p, id);
  const roots = new Set(data.来源.filter(isAbs));
  for (const d of data.结果?.done || []) roots.add(d.项目内 ? path.join(p.root, ...d.从.split('/')) : d.从);

  const list = [...roots].filter(a => ![...roots].some(b => b !== a && (a + path.sep).toLowerCase().startsWith(b.replace(/[\\/]+$/, '').toLowerCase() + path.sep)));
  const r = scanTreeRefs(p.root, list, { ignore: (n, rp) => rp === ZONE });
  data.引用 = { 时间: now(), 查了: r.查了, 结果: r.结果, 干净: !r.结果.some(x => x.指向) };
  writeJSON(jsonOf(p, id), data);
  return data.引用;
}

export function finishMigration(p, id, by) {
  if (!isUser(by)) throw new Error('完成迁移只有用户能定');
  const data = readMigration(p, id);
  if (data.状态 !== '已搬动') throw new Error(`${id} 是「${data.状态}」`);
  data.状态 = '已完成'; data.完成 = { by, 时间: now(), 引用干净: !!data.引用?.干净 };
  writeJSON(jsonOf(p, id), data);
  logEvent(p, { 动作: '迁移完成', 迁移: id, by });
  return data;
}

export function sealSource(p, id, i, by) {
  if (!isUser(by)) throw new Error('封存旧目录只有用户能做');
  const data = readMigration(p, id);
  if (!['已搬动', '已完成'].includes(data.状态)) throw new Error('搬动之后才能封存旧目录');
  const src = data.来源[+i];
  if (!src || !isAbs(src)) throw new Error('只能封存项目外的旧目录');
  if (!exists(src)) throw new Error(`找不到 ${src}（已经改过名？）`);
  const to = `${src.replace(/[\\/]+$/, '')}_已迁入_${today().replace(/-/g, '')}`;
  if (exists(to)) throw new Error(`已经有 ${to} 了`);
  try { fs.renameSync(src, to); } catch (e) { if (['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw new Error('改不了名：旧目录里有文件正被打开（AE、C4D、资源管理器……），关掉再试'); throw e; }
  const moved = (data.结果?.done || []).filter(d => !d.项目内 && d.从.startsWith(src)).map(d => `- ${d.从.slice(src.length + 1)} → 项目里的 ${d.到}（${d.方式}）`);
  fs.writeFileSync(path.join(to, '_已迁入说明.txt'), [`这个文件夹原来叫 ${path.basename(src)}，${now()} 封存。`, `正在做的东西已经迁入视觉工作室里的项目：${p.root}（迁移 ${id}）。以后在那边做，这里只当历史留着，别再往里存新东西。`, '', '搬走的：', ...(moved.length ? moved : ['（没有）']), '', '没搬的（备份、旧版、拿不准的）都还在这里。'].join('\r\n'), 'utf8');
  data.封存 = [...(data.封存 || []), { 来源: src, 改名为: to, by, 时间: now() }];
  writeJSON(jsonOf(p, id), data);
  logEvent(p, { 动作: '封存旧目录', 迁移: id, 来源: src, 改名为: to, by });
  return { 改名为: to };
}

export function migrationView(p, id) {
  const data = readMigration(p, id);
  let rows = []; try { rows = parsePlan(p, id); } catch {}
  return { ...data, rows, 盘点文本: readText(reportOf(p, id), '') || '', 方案文件: rel2(p, planOf(p, id)), 盘点文件: rel2(p, reportOf(p, id)) };
}
