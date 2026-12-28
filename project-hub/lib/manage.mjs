import fs from 'node:fs';
import path from 'node:path';
import { collabRoot, isConfigured, projectAt, isProject, isLibrary, readProjectCard, writeProjectCard, sampleRoot, libraryRoot, saveLocal } from './store.mjs';
import { appendToSection } from './fm.mjs';
import { isUser } from './schema.mjs';
import { now, stamp, ensureDir, exists, readJSON, writeJSON, walk, withLock } from './util.mjs';
import { whoUses } from './occupy.mjs';

const BAD = /[\\/:*?"<>|\r\n\t]/g;
const isSampleP = p => path.resolve(p.root).startsWith(path.resolve(sampleRoot()) + path.sep);
function guard(p, by, what) {
  if (!isUser(by)) throw new Error(`${what}项目只有用户能做：请用户在看板上点项目名旁的「⋯」。agent 不要自己改项目文件夹名，也不要删 _hub`);
  if (isSampleP(p)) throw new Error(`示例项目不能${what}；不想看到它，可以在「⋯」里点「隐藏示例项目」`);
  if (isLibrary(p)) throw new Error(`通用素材库不能在这里${what}`);
}
export const trashDir = p => path.join(path.dirname(p.root), '.hub', '已删除');
const busy = e => ['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY'].includes(e.code);

export function hubSize(p) {
  let total = 0, hist = 0, files = 0;
  for (const f of walk(p.hub, {})) { total += f.size; files++; if (f.rel.startsWith('历史/')) hist += f.size; }
  return { 总共: total, 历史: hist, 文件: files };
}

export function renameProject(p, { 名称, 改文件夹 = false } = {}, by) {
  guard(p, by, '改名');
  const name = String(名称 || '').replace(/\s+/g, ' ').trim();
  if (!name) throw new Error('新名字不能是空的');
  if (name.length > 60) throw new Error('名字最多 60 个字');
  const old = readProjectCard(p).fields.名称 || p.name;
  const warnings = [];
  let q = p;
  let folder = p.name;
  if (改文件夹) {
    folder = name.replace(BAD, '_').replace(/[. ]+$/, '');
    if (!folder) throw new Error('这个名字做不了文件夹名');
    if (/^[._]/.test(folder)) throw new Error('文件夹名不能以 _ 或 . 开头（工具会把这种文件夹当成自己的，不列出来）');
    if (folder !== p.name) {
      const dst = path.join(path.dirname(p.root), folder);
      if (exists(dst) && path.resolve(dst).toLowerCase() !== path.resolve(p.root).toLowerCase()) throw new Error(`已经有一个叫「${folder}」的文件夹了，换个名字`);
      const occ = Object.entries(whoUses()).filter(([, v]) => v.project && [p.name, old].includes(v.project) && v.by !== '用户');
      if (occ.length) warnings.push(`${occ.map(([k, v]) => `${v.by} 在用 ${k}`).join('、')}（这个项目）：它手上的路径会变，提醒它重新 hub brief`);
      try { fs.renameSync(p.root, dst); }
      catch (e) { if (busy(e)) throw new Error('改不了文件夹名：里面有文件正被打开（AE、C4D、资源管理器窗口、看板里正在播的视频……）。关掉再试。名字也没改'); throw e; }
      q = projectAt(dst);

      const idx = path.join(q.state, '文件索引.json');
      const ix = readJSON(idx, null); if (ix && ix.根) { ix.根 = q.root; writeJSON(idx, ix); }

      const lib = libraryRoot(); const uf = lib ? path.join(lib, '.库', '使用.json') : '';
      const u = uf ? readJSON(uf, null) : null;
      if (u && u.包) { let n = 0; for (const e of Object.values(u.包)) if (e.项目 && e.项目[p.name] && !e.项目[folder]) { e.项目[folder] = e.项目[p.name]; delete e.项目[p.name]; n++; } if (n) writeJSON(uf, u); }
      warnings.push('工程里用相对路径引用的素材不受影响（AE 会按相对位置自动找回）；别的工程如果用完整路径引用了这个文件夹里的东西，要重新链接一下');
    }
  }
  withLock(q.lock, () => {
    const c = readProjectCard(q);
    const f = { ...c.fields, 名称: name, 更新: now() };
    const body = appendToSection(c.body, '记录', `- ${now()} ${by} 改名：${old} → ${name}${folder !== p.name ? `（文件夹 ${p.name} → ${folder}）` : ''}`);
    writeProjectCard(q, f, body, c.order);
  });
  return { root: q.root, 名称: name, 文件夹: path.basename(q.root), warnings };
}

export function deleteProject(p, by) {
  guard(p, by, '删除');
  if (!isProject(p.root)) throw new Error('这里不是台账项目');
  const pc = readProjectCard(p);
  const size = hubSize(p);
  const id = `${p.name}_${stamp()}`;
  const dir = path.join(trashDir(p), id);
  ensureDir(dir);
  try { fs.renameSync(p.hub, path.join(dir, '_hub')); }
  catch (e) { try { fs.rmdirSync(dir); } catch {} if (busy(e)) throw new Error('删不了：台账文件夹正被占用（可能有 agent 正在写，或者资源管理器开着 _hub）。稍后再试，什么都没动'); throw e; }
  const info = { 项目: pc.fields.名称 || p.name, 文件夹: p.name, 原位置: p.root, 删除: now(), by, 大小: size.总共, 历史: size.历史 };
  writeJSON(path.join(dir, '说明.json'), info);
  fs.writeFileSync(path.join(dir, '说明.txt'), [
    `这是项目「${info.项目}」的台账（卡片、版本记录、批注、经验、工程历史），${info.删除} 在看板上从台账删除。`,
    `原项目文件夹：${p.root}（里面的工程、素材、渲染没有动过）。`,
    '要恢复：看板左下「已删除的台账」→ 恢复；或者把这里的 _hub 文件夹挪回原项目文件夹。',
    '确定不要了：直接删掉这个文件夹（这时才真正释放空间）。', '',
  ].join('\r\n'), 'utf8');

  const zone = path.join(p.root, '_临时存储');
  try { if (exists(zone) && !fs.readdirSync(zone).length) fs.rmdirSync(zone); } catch {}
  return { 去处: dir, 大小: size.总共, 历史: size.历史, 项目: info.项目 };
}

export function listDeleted() {
  if (!isConfigured()) return [];
  const d = path.join(collabRoot(), '.hub', '已删除');
  let ents = []; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch {}
  const out = [];
  for (const e of ents) {
    if (!e.isDirectory()) continue;
    const info = readJSON(path.join(d, e.name, '说明.json'), null);
    if (!info || !exists(path.join(d, e.name, '_hub'))) continue;
    const ok = !!info.原位置 && exists(info.原位置) && !exists(path.join(info.原位置, '_hub'));
    out.push({ id: e.name, 名称: info.项目, 文件夹: info.文件夹, 原位置: info.原位置, 删除: info.删除, 大小: info.大小 || 0, 可恢复: ok, 为什么不能: ok ? '' : !exists(info.原位置 || '') ? '原项目文件夹不见了（改名或挪走了？）' : '原项目文件夹里已经有台账了' });
  }
  return out.sort((a, b) => String(b.删除).localeCompare(String(a.删除)));
}
export function deletedDir() { return isConfigured() ? path.join(collabRoot(), '.hub', '已删除') : ''; }

export function restoreDeleted(id, by) {
  if (!isUser(by)) throw new Error('恢复删掉的台账只有用户能做');
  const it = listDeleted().find(x => x.id === id);
  if (!it) throw new Error(`没有这个已删除的台账：${id}`);
  if (!it.可恢复) throw new Error(`恢复不了：${it.为什么不能}。可以手动把 ${path.join(deletedDir(), id, '_hub')} 挪进项目文件夹`);
  const src = path.join(deletedDir(), id);
  try { fs.renameSync(path.join(src, '_hub'), path.join(it.原位置, '_hub')); }
  catch (e) { if (busy(e)) throw new Error('恢复不了：文件正被占用，稍后再试'); throw e; }
  for (const f of ['说明.json', '说明.txt']) { try { fs.unlinkSync(path.join(src, f)); } catch {} }
  try { fs.rmdirSync(src); } catch {}
  const q = projectAt(it.原位置);
  try { withLock(q.lock, () => { const c = readProjectCard(q); writeProjectCard(q, { ...c.fields, 更新: now() }, appendToSection(c.body, '记录', `- ${now()} ${by} 恢复台账（${it.删除} 删除的）`), c.order); }); } catch {}
  return { root: q.root, 名称: it.名称 };
}

export function showSample(show) { saveLocal({ 显示样板: !!show }); return { 显示示例: !!show }; }
