import fs from 'node:fs';
import path from 'node:path';
import { libraryRoot } from './store.mjs';
import { readJSON, writeJSON, writeAtomic, ensureDir, exists, readText, now, walk, fmtSize } from './util.mjs';
import { libraryTree } from './library.mjs';
import { videoInfo } from './media.mjs';
import { grams, similar } from './exp.mjs';

export const README = 'AGENT-README.md';
export const PREVIEW_DIR = '_agent_previews';
export const LIST_FILE = '清单.json';
export const INDEX_MD = '素材索引.md';

export const isIndexArtifact = (name, isDir) => (isDir ? name === PREVIEW_DIR : name === README);
const IMG = ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp'];
const VID = ['.mp4', '.mov', '.m4v'];
const slash = s => String(s || '').replace(/\\/g, '/');
const cut = (s, n = 80) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
const idxFile = lib => path.join(lib, '.库', '索引.json');
const top = rel => rel.split('/')[0];

const KIND = {
  '01': { 名: '三维模型', 预览: true, 做法: '包里自带预览图就拿它们拼图；没有就在软件里给每个模型渲一张白模缩图（动软件前 hub occupy），做不了就在说明里逐个写清模型是什么、面数、格式' },
  '02': { 名: '材质贴图', 预览: true, 做法: '每张贴图一张 512px 缩图，按用途分组拼图（每张拼图最多 20 格、格子下写文件名）；16 位图按 0–65535 归一化再缩，别直接转 8 位（会截白）；灰度遮罩可以另出一张拉开对比的辅助图，但写明不能拿它判断原图亮度' },
  '03': { 名: 'HDRI', 预览: true, 做法: '每张 HDRI 色调映射后出一张 1024px 宽的缩图拼在一起，写上分辨率和适合的光照（室内 / 室外 / 影棚、时间、色温）' },
  '04': { 名: '体积VDB', 预览: false, 做法: '有预览图就拼图；没有就在说明里写清每个缓存的帧数、尺寸和内容' },
  '05': { 名: '视频素材', 预览: true, 做法: '每个视频取开头、中间、结尾三帧拼成一排，写上时长、帧率、分辨率、有没有 Alpha' },
  '06': { 名: '图片素材', 预览: true, 做法: '每张图一张缩图，按内容分组拼图（每张拼图最多 20 格、格子下写文件名）' },
  '07': { 名: '音频', 预览: false, 做法: '不用预览图；说明里列每个文件的时长、情绪、适合的地方' },
  '08': { 名: '字体', 预览: true, 做法: '每个字体一行样张（中文、英文、数字各一句），拼成一两张图' },
  '09': { 名: '模板工程', 预览: true, 做法: '包里自带预览图 / 预览视频就用它；没有就截一张工程的主画面' },
  '10': { 名: '预设', 预览: false, 做法: '能出效果对比图就出（比如 LUT 套在一张标准图上）；不方便就在说明里写清每个预设做什么' },
  '11': { 名: '插件脚本', 预览: false, 做法: '不用预览图；说明里写版本、装到哪、授权（装插件会改系统，agent 不替用户装）' },
  '12': { 名: '教程案例', 预览: false, 做法: '说明里写这个教程教什么、附带的工程怎么打开' },
};
const kindOf = rel => KIND[top(rel).slice(0, 2)] || { 名: '其他', 预览: false, 做法: '能出预览就出' };

export function listPackages(lib = libraryRoot()) {
  if (!lib || !exists(lib)) return [];
  const cats = new Set(libraryTree(lib).map(c => c.rel));
  const out = [];
  const visit = rel => {
    let ents = []; try { ents = fs.readdirSync(rel ? path.join(lib, ...rel.split('/')) : lib, { withFileTypes: true }); } catch {}
    for (const e of ents) {
      if (e.name.startsWith('.') || e.name.startsWith('_') || (!rel && !e.isDirectory())) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (!rel && !/^\d{2}_/.test(e.name)) continue;
      if (/^90_/.test(r)) continue;
      if (e.isDirectory() && (cats.has(r) || !rel)) visit(r);
      else out.push({ rel: r, 文件夹: e.isDirectory() });
    }
  };
  visit('');
  return out;
}

function imageHead(abs, ext) {
  let fd; try {
    fd = fs.openSync(abs, 'r');
    const b = Buffer.alloc(65536); const n = fs.readSync(fd, b, 0, b.length, 0);
    if (ext === '.png' && n > 26 && b.toString('latin1', 1, 4) === 'PNG') return { 宽: b.readUInt32BE(16), 高: b.readUInt32BE(20), 位: b[24] };
    if ((ext === '.jpg' || ext === '.jpeg') && b[0] === 0xff && b[1] === 0xd8) {
      let i = 2;
      while (i + 9 < n) {
        if (b[i] !== 0xff) { i++; continue; }
        const m = b[i + 1]; const len = b.readUInt16BE(i + 2);
        if (m >= 0xc0 && m <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(m)) return { 宽: b.readUInt16BE(i + 7), 高: b.readUInt16BE(i + 5), 位: b[i + 4] };
        i += 2 + len;
      }
    }
  } catch {} finally { try { if (fd != null) fs.closeSync(fd); } catch {} }
  return null;
}

function packFiles(abs) {
  return walk(abs, { ignoreDir: n => n === PREVIEW_DIR || n.startsWith('.'), ignoreFile: n => n === README || n === 'Thumbs.db' || n === 'desktop.ini' });
}

export function readmeMeta(text) {
  const t = String(text || '');
  let one = (t.match(/^>\s*一句话[:：]\s*(.+)$/m) || [])[1] || '';
  if (!one || /（待写/.test(one)) {

    const para = t.replace(/```[\s\S]*?```/g, '').split(/\n\s*\n/).map(x => x.trim()).find(x => x && !/^(#|>|\||-|\d+\.|维护|<!--)/.test(x));
    one = /（待写/.test(one) ? '' : cut(para || '', 90);
  }
  const kw = ((t.match(/^>\s*关键词[:：]\s*(.+)$/m) || [])[1] || '').replace(/（待写[^）]*）/g, '');
  return { 一句话: cut(one.replace(/\*\*/g, ''), 120), 关键词: kw.split(/[,，、;；\s]+/).map(s => s.trim()).filter(Boolean), 待写: (t.replace(/<!--[\s\S]*?-->/g, '').match(/（待写[^）]*）/g) || []).length };
}

function previewsOf(abs) {
  const d = path.join(abs, PREVIEW_DIR);
  let fs0 = []; try { fs0 = fs.readdirSync(d).filter(n => IMG.includes(path.extname(n).toLowerCase())); } catch {}

  const single = n => /^T\d{3,}_|_(raw|contrast|thumb|缩图)\.[^.]+$/i.test(n);
  return [...fs0.filter(n => !single(n)).sort(), ...fs0.filter(single).sort()].map(n => `${PREVIEW_DIR}/${n}`);
}

function usersOf(lib) { return ((readJSON(path.join(lib, '.库', '使用.json'), null) || {}).包) || {}; }

function packInfo(lib, x, uses, old = {}) {
  const abs = path.join(lib, ...x.rel.split('/'));
  const k = kindOf(x.rel);
  const base = { rel: x.rel, 名称: path.posix.basename(x.rel), 分类: path.posix.dirname(x.rel), 一级: top(x.rel), 类: k.名, 用在: Object.keys((uses[x.rel] || {}).项目 || {}) };
  if (!x.文件夹) {
    let st = null; try { st = fs.statSync(abs); } catch {}
    return { ...base, 散件: true, 文件数: 1, 大小: st ? st.size : 0, 格式: { [path.extname(x.rel).toLowerCase().slice(1) || '无']: 1 }, 状态: '不用' };
  }
  const files = packFiles(abs);
  const fmt = {}; for (const f of files) { const e = path.extname(f.rel).toLowerCase().slice(1) || '无'; fmt[e] = (fmt[e] || 0) + 1; }
  const rd = path.join(abs, README); const has = exists(rd);
  const meta = has ? readmeMeta(readText(rd, '')) : { 一句话: '', 关键词: [], 待写: 0 };
  const pv = previewsOf(abs);
  const done = has && !meta.待写 && (!k.预览 || pv.length);
  const lack = [!has ? '说明' : meta.待写 ? `说明还有 ${meta.待写} 处待写` : '', k.预览 && !pv.length ? '预览' : ''].filter(Boolean);
  return {
    ...base, 文件数: files.length, 大小: files.reduce((a, f) => a + f.size, 0), 格式: fmt,
    说明: has ? `${x.rel}/${README}` : '', 一句话: meta.一句话, 关键词: meta.关键词, 预览: pv.slice(0, 8), 预览数: pv.length,
    清单: exists(path.join(abs, PREVIEW_DIR, LIST_FILE)) ? `${x.rel}/${PREVIEW_DIR}/${LIST_FILE}` : exists(path.join(abs, PREVIEW_DIR, 'inventory.json')) ? `${x.rel}/${PREVIEW_DIR}/inventory.json` : '',
    状态: done ? '已做' : '待做', 缺: lack, 新到: old.新到 || null, 做: old.做 || null,
  };
}

export function buildLibIndex({ by = '工具' } = {}) {
  const lib = libraryRoot(); if (!lib || !exists(lib)) throw new Error('还没有通用素材库');
  const old = (readJSON(idxFile(lib), null) || {}).包 || {};
  const uses = usersOf(lib);
  const packs = listPackages(lib).map(x => packInfo(lib, x, uses, old[x.rel]));
  for (const p of packs) if (p.状态 === '已做' && p.新到) p.新到 = null;
  const data = { 说明: '通用素材库的索引（工具维护：hub lib index 重建）。给人看的是库根目录的 素材索引.md', 时间: now(), by, 包: Object.fromEntries(packs.map(p => [p.rel, p])) };
  ensureDir(path.join(lib, '.库')); writeJSON(idxFile(lib), data);
  writeAtomic(path.join(lib, INDEX_MD), indexMarkdown(lib, packs));
  return { 包: packs, 待做: packs.filter(p => p.状态 === '待做'), 文件: path.join(lib, INDEX_MD) };
}
export function readLibIndex() {
  const lib = libraryRoot(); if (!lib) return null;
  const d = readJSON(idxFile(lib), null);
  return d ? { ...d, root: lib } : null;
}

const fmtLine = fmt => Object.entries(fmt).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([e, n]) => `${e}×${n}`).join(' ');
function indexMarkdown(lib, packs) {
  const real = packs.filter(p => !p.散件); const todo = real.filter(p => p.状态 === '待做');
  const total = packs.reduce((a, p) => a + (p.大小 || 0), 0);
  const L = [];
  L.push('# 通用素材库 · 总索引', '');
  L.push(`> 工具 ${now()} 生成（hub lib index），别手改。每个包的说明在包里的 \`${README}\`，预览（拼图、缩图、文件清单）在包里的 \`${PREVIEW_DIR}\\\`。`);
  L.push('> **找素材**：agent 用 `hub lib find 关键词`，人在这页 Ctrl+F。先看包的说明和拼图，**别逐个打开原图**（素材都很大）；工程里引用库里的原文件，别引用预览图。');
  L.push(`> 共 ${real.length} 个包（做好说明和预览的 ${real.length - todo.length}，还没做的 ${todo.length}）、${packs.length - real.length} 个散件，${fmtSize(total)}。路径都相对于 \`${lib}\`。`, '');
  if (todo.length) {
    L.push(`## 还没做说明和预览的（${todo.length}）`, '', '到库的时候做一次最省：`hub lib prep "<包>" --by 你` → 做预览、写说明 → `hub lib done "<包>" --by 你`。', '');
    for (const p of todo) L.push(`- \`${p.rel}\`：${p.文件数} 个文件 ${fmtSize(p.大小)}（${fmtLine(p.格式)}）｜缺：${p.缺.join('、')}${p.新到 ? `｜${String(p.新到.时间).slice(5, 10)} 新到${p.新到.来自 ? `（${p.新到.来自}）` : ''}` : ''}${p.用在.length ? `｜用在：${p.用在.join('、')}` : ''}`);
    L.push('');
  }
  const tops = [...new Set(packs.map(p => p.一级))].sort();
  for (const t of tops) {
    const ps = packs.filter(p => p.一级 === t); L.push(`## ${t}`, '');
    const subs = [...new Set(ps.map(p => p.分类))].sort();
    for (const s of subs) {
      if (s !== t) L.push(`### ${s.split('/').slice(1).join(' / ')}`);
      for (const p of ps.filter(x => x.分类 === s)) {
        if (p.散件) { L.push(`- ${p.名称}（散件，${fmtSize(p.大小)}）${p.用在.length ? `｜用在：${p.用在.join('、')}` : ''}`); continue; }
        L.push(`- **${p.名称}**${p.状态 === '待做' ? '（还没做说明 / 预览）' : ''}｜${p.一句话 || '—'}｜${p.文件数} 个文件 ${fmtSize(p.大小)}（${fmtLine(p.格式)}）`);
        const extra = [p.关键词.length ? `关键词：${p.关键词.join('、')}` : '', p.说明 ? `说明：\`${p.说明}\`` : '', p.预览数 ? `预览：${p.预览.slice(0, 3).map(x => `\`${x.split('/').pop()}\``).join('、')}${p.预览数 > 3 ? ` 等 ${p.预览数} 张` : ''}` : '', p.用在.length ? `用在：${p.用在.join('、')}` : ''].filter(Boolean);
        if (extra.length) L.push(`  ${extra.join('｜')}`);
      }
      L.push('');
    }
  }
  return L.join('\n') + '\n';
}

export function markArrived(rels, { 来自 = '', 到货 = '' } = {}) {
  const lib = libraryRoot(); if (!lib || !rels.length) return;
  const d = readJSON(idxFile(lib), null) || { 包: {} };
  for (const r of rels) { const k = slash(r).replace(/^@库\/?/, ''); d.包[k] = { ...(d.包[k] || {}), 新到: { 时间: now(), 来自, 到货 } }; }
  ensureDir(path.join(lib, '.库')); writeJSON(idxFile(lib), d);
  try { buildLibIndex({ by: '到货' }); } catch {}
}

export function resolvePackage(ref) {
  const lib = libraryRoot(); if (!lib) throw new Error('还没有通用素材库');
  const s = slash(ref).replace(/^@库\/?/, '').replace(/\/+$/, '').trim();
  if (!s) throw new Error('要写是哪个包：hub lib prep "02_材质贴图/平铺纹理/包名"（或包名里的几个字）');
  const abs0 = path.isAbsolute(ref) ? slash(path.relative(lib, ref)) : s;
  const all = listPackages(lib).filter(x => x.文件夹);
  const hit = all.find(x => x.rel === abs0) || all.find(x => path.posix.basename(x.rel) === s) || null;
  if (hit) return hit;
  const near = all.filter(x => x.rel.toLowerCase().includes(s.toLowerCase()));
  if (near.length === 1) return near[0];
  throw new Error(near.length ? `「${ref}」对上了好几个包：${near.slice(0, 6).map(x => x.rel).join('；')}。写完整一点` : `库里没有「${ref}」这个包（hub lib todo 看没做的，hub lib find 关键词 找）`);
}

export function prepPackage(ref, by) {
  if (!by) throw new Error('要写明是谁（--by …）');
  const lib = libraryRoot(); const x = resolvePackage(ref);
  const abs = path.join(lib, ...x.rel.split('/')); const k = kindOf(x.rel);
  const files = packFiles(abs).sort((a, b) => a.rel.localeCompare(b.rel, 'zh'));
  ensureDir(path.join(abs, PREVIEW_DIR));
  const rows = files.map((f, i) => {
    const ext = path.extname(f.rel).toLowerCase(); const r = { 编号: `T${String(i + 1).padStart(3, '0')}`, 文件: f.rel, 大小: f.size };
    if (['.png', '.jpg', '.jpeg'].includes(ext)) Object.assign(r, imageHead(path.join(abs, ...f.rel.split('/')), ext) || {});
    if (VID.includes(ext)) { const v = videoInfo(path.join(abs, ...f.rel.split('/'))); if (v) Object.assign(r, { 帧率: v.fps, 帧数: v.frames, 时长: v.duration }); }
    return r;
  });
  writeJSON(path.join(abs, PREVIEW_DIR, LIST_FILE), { 说明: `工具 ${now()} 列的原文件清单（hub lib prep）：编号、相对路径、大小，图片带宽高和位深、视频带帧率帧数。原文件不改名，工程里引用原文件`, 包: x.rel, 文件: rows });
  const rd = path.join(abs, README); const had = exists(rd);
  const fmt = {}; for (const f of files) { const e = path.extname(f.rel).toLowerCase().slice(1) || '无'; fmt[e] = (fmt[e] || 0) + 1; }
  const dims = [...new Set(rows.filter(r => r.宽).map(r => `${r.宽}×${r.高}${r.位 === 16 ? '（16 位）' : ''}`))].slice(0, 4);
  if (!had) {
    writeAtomic(rd, [
      `# ${path.posix.basename(x.rel)}：素材说明`, '',
      '> 一句话：（待写：这是什么素材、最适合拿来做什么）',
      '> 关键词：（待写：中英文都写，逗号隔开，比如 污迹, 划痕, 粗糙度, smudge, scratch——找素材的 agent 靠它搜到这个包）',
      `> 维护：${by} ${now().slice(0, 10)}（骨架由 hub lib prep 生成）｜来源与授权：见本目录 \`_授权.txt\`（没有就补一个，格式见库里的 分类手册.md 第 4 节）`,
      `> 内容：${files.length} 个文件 ${fmtSize(files.reduce((a, f) => a + f.size, 0))}（${fmtLine(fmt)}${dims.length ? `；${dims.join('、')}` : ''}）｜文件清单：\`${PREVIEW_DIR}/${LIST_FILE}\``, '',
      '<!-- 工具生成的骨架：把标着 待写 的括号换成实际内容，用不上的那一节整节删掉。写完运行 hub lib done。这行注释可以删 -->', '',
      '## 最快调用', '（待写：先看哪张拼图、怎么从清单查到原文件、接进工程时要注意的设置——色彩空间、比例尺、单位、帧率）', '',
      '## 预览', `（待写：${PREVIEW_DIR}\\ 里每张拼图一行：文件名、包含哪些、适合什么）`, '',
      '## 挑选建议', '（待写：看过图之后的推荐——哪几个文件适合什么用途；文件名有怪拼写的标出来）', '',
      '## 坑', '（待写：格式、位深、色彩空间、命名、授权上要注意的；没有就删掉这一节）', '',
    ].join('\n'));
  }
  const L = [
    `${had ? '说明已经有了' : '写了说明骨架'}：${rd}`,
    `文件清单：${path.join(abs, PREVIEW_DIR, LIST_FILE)}（${files.length} 个文件，${fmtLine(fmt)}${dims.length ? `；${dims.join('、')}` : ''}）`,
    `预览放在：${path.join(abs, PREVIEW_DIR)}\\`,
    `这是「${k.名}」：${k.做法}。${k.预览 ? '至少要有一张拼图。' : '预览图可以不做。'}`,
    '做法：用这台电脑上现成的东西做（Python + Pillow、ffmpeg、软件自己的导出），脚本可以放在 _agent_previews\\ 里方便以后重建。不要往库里装依赖；**原文件不改名、不挪、不缩、不覆盖**，只往 _agent_previews\\ 里写。',
    '拼图要能一眼认出来：每格下面写文件名（或清单里的编号），一张拼图最多 20 格，按用途或子文件夹分组。素材很多时先做拼图，单张缩图可以不做。',
    `然后把 ${README} 里标着「待写」的写实：一句话和关键词最要紧（找素材的 agent 靠它们搜到这个包）。`,
    `写完：hub lib done "${x.rel}" --by ${by}`,
  ];
  return { 包: x.rel, 说明: rd, 清单: path.join(abs, PREVIEW_DIR, LIST_FILE), text: L.join('\n') };
}

export function finishPackage(ref, by) {
  if (!by) throw new Error('要写明是谁（--by …）');
  const lib = libraryRoot(); const x = resolvePackage(ref);
  const info = packInfo(lib, x, usersOf(lib));
  const problems = [];
  if (!info.说明) problems.push(`还没有 ${README}（先 hub lib prep "${x.rel}" --by ${by}）`);
  else {
    const t = readText(path.join(lib, ...x.rel.split('/'), README), '') || '';
    const m = readmeMeta(t);
    if (m.待写) problems.push(`说明里还有 ${m.待写} 处标着「待写」`);
    if (!/^>\s*一句话[:：]/m.test(t) || !m.一句话) problems.push('说明开头要有「> 一句话：…」（总索引里显示的就是它）');
    if (!m.关键词.length) problems.push('说明开头要有「> 关键词：…」（中英文都写，找素材靠它）');
  }
  if (kindOf(x.rel).预览 && !info.预览数) problems.push(`${PREVIEW_DIR}\\ 里还没有预览图（拼图）`);
  if (problems.length) throw new Error(`还不能算做完：\n- ${problems.join('\n- ')}`);
  const d = readJSON(idxFile(lib), null) || { 包: {} };
  d.包[x.rel] = { ...(d.包[x.rel] || {}), 做: { by, 时间: now() }, 新到: null };
  writeJSON(idxFile(lib), d);
  const r = buildLibIndex({ by });
  return { 包: x.rel, 总索引: r.文件, 还没做: r.待做.length };
}

export function findInLibrary(q, { limit = 8 } = {}) {
  const lib = libraryRoot(); if (!lib) return [];
  let d = readJSON(idxFile(lib), null);
  if (!d || !d.包 || !Object.values(d.包).some(p => p.rel)) { try { buildLibIndex(); d = readJSON(idxFile(lib), null); } catch { return []; } }
  const words = String(q || '').toLowerCase().split(/[\s,，、]+/).filter(Boolean);
  if (!words.length) return [];
  const qg = grams(q);
  const hits = [];
  for (const p of Object.values(d.包 || {})) {
    if (!p.rel) continue;
    const abs = path.join(lib, ...p.rel.split('/'));
    const readme = p.说明 ? (readText(path.join(lib, ...p.说明.split('/')), '') || '') : '';
    let names = [];
    if (p.清单) { const j = readJSON(path.join(lib, ...p.清单.split('/')), null); names = (Array.isArray(j) ? j.map(r => r.file || r.文件) : ((j && j.文件) || []).map(r => r.文件)).filter(Boolean); }
    const fields = [[p.名称, 3], [p.一句话, 3], [(p.关键词 || []).join(' '), 4], [p.rel, 1], [readme, 1]];
    let score = 0;
    for (const w of words) { for (const [t, wt] of fields) if (String(t || '').toLowerCase().includes(w)) score += wt; }
    const fileHits = names.filter(n => words.some(w => n.toLowerCase().includes(w)));
    score += Math.min(3, fileHits.length);
    if (!score) { const s = similar(qg, grams(`${p.名称} ${p.一句话} ${(p.关键词 || []).join(' ')} ${readme.slice(0, 3000)}`)); if (s >= 0.2) score = s * 2; }
    if (score > 0) hits.push({ 包: p.rel, 绝对: abs, 名称: p.名称, 分: score, 一句话: p.一句话 || '', 关键词: p.关键词 || [], 说明: p.说明 ? path.join(lib, ...p.说明.split('/')) : '', 预览: (p.预览 || []).slice(0, 3).map(x => path.join(abs, ...x.split('/'))), 文件: fileHits.slice(0, 5), 状态: p.状态, 散件: !!p.散件 });
  }
  return hits.sort((a, b) => b.分 - a.分).slice(0, limit);
}

export function libIndexInfo() {
  let d = readLibIndex();
  if (!d || !d.包 || !Object.values(d.包).some(p => p.rel)) { try { buildLibIndex(); d = readLibIndex(); } catch { return null; } }
  const packs = Object.values(d.包).filter(p => p.rel);
  return { 时间: d.时间, 文件: path.join(d.root, INDEX_MD), 包数: packs.filter(p => !p.散件).length, 散件: packs.filter(p => p.散件).length, 已做: packs.filter(p => p.状态 === '已做').length,
    待做: packs.filter(p => p.状态 === '待做').map(p => ({ rel: p.rel, 名称: p.名称, 缺: p.缺, 文件数: p.文件数, 大小: p.大小, 新到: p.新到 })) };
}
