import fs from 'node:fs';
import path from 'node:path';
import { listCards, libraryRoot, collabRoot, readProjectCard } from './store.mjs';
import { readJSON, walk, fmtSize, fromRel, now, ensureDir, writeAtomic, exists } from './util.mjs';
import { LIVE_V, PROJECT_EXT, softwareOfExt } from './schema.mjs';
import { keyFile, normSummary } from './aediff.mjs';
import { scanFileRefs } from './refs.mjs';
import { RENDER_DIR } from './render.mjs';

const slash = s => String(s || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
const under = (a, root) => !!root && (slash(a) === slash(root) || slash(a).startsWith(slash(root) + '/'));
export const PACK_ROOT = '_终版打包';

export const PACK_WAY = {
  AE: { 目录: 'AE', 方式: 'AE「文件 → 依赖项 → 收集文件」到这里（要精简就先「精简项目」，收集完关掉原工程、不保存）' },
  C4D: { 目录: '三维', 方式: 'C4D「文件 → 保存工程（包含资源）」到这里（之后当前文档变成包里那份：关掉，回原项目接着用）；render\\ 只留定稿用的那次渲染' },
  Blender: { 目录: '三维', 方式: '复制 .blend 到这里 → 「文件 → 外部数据 → 全部转成相对路径」并把贴图一起复制，或「打包资源」' },
  PS: { 目录: 'PS', 方式: 'PS「文件 → 打包」到这里（链接的智能对象一起收）' },
  Spine: { 目录: 'Spine', 方式: '.spine 连同 images 文件夹和导出的 json / skel / atlas，按原来的相对位置复制' },
  PR: { 目录: 'PR', 方式: 'PR「文件 → 项目管理器 → 收集文件并复制到新位置」' },
};
const wayOf = sw => PACK_WAY[sw] || { 目录: sw || '其他', 方式: '按原来的相对位置连同它用到的文件一起复制，再打开检查' };

function dirSize(abs) {
  let n = 0, size = 0, subs = 0;
  try { subs = fs.readdirSync(abs, { withFileTypes: true }).filter(e => e.isDirectory()).length; } catch { return null; }
  for (const f of walk(abs, { max: 200000 })) { n++; size += f.size || 0; }
  return { 文件: n, 大小: size, 子文件夹: subs };
}

function aeRefs(p, rel) {
  const s = readJSON(keyFile(p, rel), null); if (!s || !s.摘要) return null;
  const d = normSummary(s.摘要); const lib = libraryRoot();
  const r = { 时间: s.时间, 共: 0, 项目里: 0, 库: 0, 项目外: [], 缺失: [] };
  for (const f of d.素材 || []) {
    r.共++;
    if (f.缺失) r.缺失.push(f.路径 || f.名);
    if (under(f.路径, p.root)) r.项目里++; else if (under(f.路径, lib)) r.库++; else if (f.路径) r.项目外.push(f.路径);
  }
  return r;
}

export function finalVersions(p, cards = null) {
  const all = cards || listCards(p);
  const lines = all.filter(c => c.type === 'L' && c.fields.状态 !== '已删除');
  const V = all.filter(c => c.type === 'V' && LIVE_V.includes(c.fields.状态)).sort((a, b) => String(b.fields.创建).localeCompare(String(a.fields.创建)) || b.id.localeCompare(a.id));
  const out = [];
  for (const l of [...lines, { id: '', fields: { 名称: '未归线' } }]) {
    const vs = V.filter(v => (v.fields.线 || '') === l.id);
    const fin = vs.filter(v => v.fields.状态 === '定稿');
    if (fin.length) for (const v of fin) out.push({ 线: l, 版本: v, 定稿: true });
    else if (vs[0]) out.push({ 线: l, 版本: vs[0], 定稿: false });
  }
  return out;
}

export function defaultPackDir(p, at = new Date()) {
  const name = (readProjectCard(p).fields.名称 || p.name).replace(/[\\/:*?"<>|]/g, '_');
  const d = now(at).slice(0, 10).replace(/-/g, '');
  return path.join(collabRoot() || path.dirname(p.root), PACK_ROOT, `${name}_终版_${d}`);
}

export function finalPlan(p, { to = '', by = '' } = {}) {
  const pkg = to ? String(to) : defaultPackDir(p);
  const all = listCards(p);
  const vs = finalVersions(p, all);
  const lib = libraryRoot();
  const projOf = v => [].concat(v.fields.文件 || []).filter(f => PROJECT_EXT.includes(path.extname(f).toLowerCase()));

  const fallback = x => all.filter(v => v.type === 'V' && LIVE_V.includes(v.fields.状态) && (v.fields.线 || '') === x.线.id && projOf(v).length)
    .sort((a, b) => String(b.fields.创建).localeCompare(String(a.fields.创建)) || b.id.localeCompare(a.id))[0];
  const rows = []; const seen = new Set();
  for (const x of vs) {
    let files = projOf(x.版本); let from = '';
    if (!files.length) { const fb = fallback(x); if (fb) { files = projOf(fb); from = fb.id; } }
    if (!files.length) rows.push({ ...x, 工程: '', 软件: '', 说明: '这一版和这条线上的现行版本都没登记工程文件，问用户进包的是哪个工程' });
    for (const f of files) {
      if (seen.has(f)) continue; seen.add(f);
      const abs = fromRel(p.root, f); const sw = softwareOfExt(path.extname(f));
      const rd = dirSize(path.join(path.dirname(abs), RENDER_DIR));
      rows.push({ ...x, 工程: f, 软件: sw, 在: exists(abs), render: rd, ae: sw === 'AE' ? aeRefs(p, f) : null, 取自: from });
    }
  }
  const reg = readJSON(path.join(p.hub, '素材.json'), null) || {};
  const libUsed = Object.keys(reg.通用素材 || {});
  const L = [];
  const pname = readProjectCard(p).fields.名称 || p.name;
  L.push(`# 打包方案：${pname}`, '');
  L.push(`> 工具 ${now()} 按台账出的初稿${by ? `（${by} 运行）` : ''}。**第一目标：包在别的电脑、别的位置打开不缺东西、能渲染。** agent 按实际的格式、文件、引用改这一页（预设只是起点），改完给用户看、确认了再打包。规则见 PROTOCOL-收尾.md「打包终版」。`, '');
  L.push(`包放在：\`${pkg}\``, '（协作项目文件夹里以 _ 开头的文件夹不算项目，扫描也不管；用户想放别处就改这一行）', '');
  L.push('## 1. 进包的工程', '');
  if (!rows.length) L.push('台账里还没有现行版本（待审 / 当前 / 定稿）。先问用户哪些工程进包。');
  for (const r of rows) {
    const head = `- **${r.线.id ? `${r.线.id} ${r.线.fields.名称}` : '未归线'}**：${r.版本.id}「${r.版本.fields.标题}」${r.定稿 ? '（定稿）' : `（${r.版本.fields.状态}，**这条线还没定稿**：问用户进不进包、用哪一版）`}`;
    L.push(head);
    if (!r.工程) { L.push(`  - ${r.说明}`); continue; }
    const w = wayOf(r.软件); const name = path.basename(r.工程).replace(/\.[^.]+$/, '');
    L.push(`  - 工程：\`${r.工程}\`${r.软件 ? `（${r.软件}）` : ''}${r.取自 ? `（这一版没登记工程，取自 ${r.取自}，确认一下）` : ''}${r.在 === false ? ' ⚠ 现在找不到这个文件' : ''}`);
    L.push(`  - 包里放：\`工程\\${w.目录}\\${name}\\\``);
    L.push(`  - 怎么打包：${w.方式}`);
    if (r.render) L.push(`  - 工程旁的 render\\：${r.render.文件} 个文件、${fmtSize(r.render.大小)}、${r.render.子文件夹} 个子文件夹 → 只带定稿用到的（被别的工程读的序列也要带）`);
    else L.push('  - 工程旁没有 render\\');
    if (r.ae) {
      const a = r.ae;
      L.push(`  - 引用（AE 对账摘要 ${a.时间}）：素材 ${a.共} 个，项目里 ${a.项目里}、通用素材库 ${a.库}、项目外 ${a.项目外.length}${a.缺失.length ? `、**缺失 ${a.缺失.length}**` : ''}`);
      if (a.项目外.length) L.push(`    - 项目外（要收进包）：${a.项目外.slice(0, 5).map(x => `\`${x}\``).join('、')}${a.项目外.length > 5 ? ` 等 ${a.项目外.length} 个` : ''}`);
      if (a.缺失.length) L.push(`    - 缺失（打包前先在 AE 里找回或问用户）：${a.缺失.slice(0, 5).map(x => `\`${x}\``).join('、')}${a.缺失.length > 5 ? ` 等 ${a.缺失.length} 个` : ''}`);
      L.push('    - 摘要可能是旧的：打包前在 AE 里跑一次 ae-summary.jsx → hub ae-diff 再看');
    } else if (r.软件 === 'AE') L.push('  - 引用：还没有 AE 对账摘要。在 AE 里跑 ae-summary.jsx → `hub ae-diff`，看素材、项目外、缺失');
    else L.push(`  - 引用：工具读不到，在软件里查（C4D：纹理管理器 / 项目资源检查器；Blender：外部数据 → 报告丢失文件），或 \`hub refs ${r.工程} --找 <文件夹>\``);
  }
  L.push('', '## 2. 项目外的东西', '');
  L.push(libUsed.length ? `- 通用素材库（\`${lib}\`）里用到的，要复制进包：${libUsed.map(x => `\`${x}\``).join('、')}` : '- 台账里没记用到通用素材库（到货时放进库的才记得到；工程里直接引用的看上面的「引用」）');
  L.push('- 字体、第三方插件：工程收不进去。字体文件授权允许才放进 `字体\\`，不允许就在说明里列名字和来源；插件列名字和版本');
  L.push('', '## 3. 预设的包结构（按实际改）', '', '```');
  L.push(`${path.basename(pkg)}\\`,
    '  说明.md              每个工程做什么用、用什么软件和版本打开、要装的插件和字体、从哪个合成 / 场景看起、检查结果、已知问题',
    '  工程\\',
    '    AE\\<工程名>\\         收集文件的结果：<工程名>.aep + (Footage)\\',
    '    三维\\<工程名>\\       C4D 保存工程（包含资源）：<工程名>.c4d + tex\\；render\\ 只留定稿用的',
    '    Spine\\<工程名>\\      .spine + images\\ + 导出的 json / skel / atlas',
    '    PS\\<工程名>\\         PS 打包的结果',
    '  成片\\                 定稿的输出（从各工程的 render\\ 里复制）',
    '  字体\\                 授权允许才放',
    '  素材授权\\             第三方素材的授权文件',
    '```', '');
  L.push('## 4. 按实际调整（写在这里，给用户看）', '',
    '- 工程之间有引用（AE 读三维 render\\ 里的序列）：序列不大就让 AE 收集文件一起收；很大（几十 GB 的 EXR）就把两个工程按原来的相对位置一起放进包、不重复复制。哪种都以「从包里打开能找到」为准。',
    '- 不进包的：旧版、备份、缓存、没用到的渲染；模拟缓存这类重算很贵、渲染又要用的才带。',
    '- （agent 在这里写：每个工程实际用什么方式、哪些不进包和为什么、要问用户的）', '');
  L.push('## 5. 打包后检查', '',
    `- [ ] \`hub final check "${pkg}" -p "${p.root}"\`：包里的工程没有写着原项目、通用素材库位置的路径（AE 按相对位置能找回的，以打开为准）`,
    '- [ ] 每个工程从包里打开：不缺素材 / 贴图 / 字体 / 插件（AE：文件 → 依赖项；C4D：纹理管理器；Blender：报告丢失文件）',
    '- [ ] 渲一帧和定稿对比',
    '- [ ] 说明.md 写好检查结果', '');
  const file = path.join(p.hub, '收尾', '打包方案.md');
  ensureDir(path.dirname(file)); writeAtomic(file, L.join('\n'));
  return { file, 包: pkg, 工程: rows.map(r => ({ 线: r.线.id, 版本: r.版本.id, 定稿: r.定稿, 工程: r.工程, 软件: r.软件 })) };
}

export function finalCheck(p, pkgDir, { 找 = [] } = {}) {
  const pkg = String(pkgDir || '');
  if (!pkg || !exists(pkg)) throw new Error(`找不到包文件夹：${pkg || '（没写）'}`);
  const roots = [p.root, libraryRoot(), ...[].concat(找 || [])].filter(Boolean);
  const files = walk(pkg, { max: 100000 }).filter(f => PROJECT_EXT.includes(path.extname(f.rel).toLowerCase()));
  const res = { 包: pkg, 工程: [], 问题: [], 说明: exists(path.join(pkg, '说明.md')) };
  for (const f of files) {
    const abs = path.join(pkg, ...f.rel.split('/'));
    let r; try { r = scanFileRefs(abs, roots, { 全部: true }); } catch (e) { res.工程.push({ 文件: f.rel, 跳过: e.message }); continue; }
    if (r.跳过) { res.工程.push({ 文件: f.rel, 跳过: r.跳过 }); continue; }

    const hits = (r.结果 || []).map(x => ({ 根: x.根, 例子: (x.全部 || x.例子 || []).filter(e => !under(e, pkg)) })).filter(x => x.例子.length);
    res.工程.push({ 文件: f.rel, 指向: hits });
    for (const h of hits) res.问题.push(`${f.rel} 还写着 ${h.根} 里的路径（${h.例子.length} 处，比如 ${h.例子[0]}）`);
  }
  if (!files.length) res.问题.push('包里没找到工程文件');
  if (!res.说明) res.问题.push('包里还没有 说明.md');
  return res;
}
