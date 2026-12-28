import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { libraryRoot, readProjectCard } from './store.mjs';
import { readJSON, fromRel, exists, splitList } from './util.mjs';
import { PROJECT_EXT } from './schema.mjs';
import { zoneOf } from './intake.mjs';
import { scanFileRefs } from './refs.mjs';

const MAX_SCAN = 1.5 * 1024 ** 3;
const norm = s => String(s || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
const under = (a, root) => !!root && (norm(a) === norm(root) || norm(a).startsWith(norm(root) + '/'));

export function looseRoots(p, home = os.homedir()) {
  const out = [{ 根: zoneOf(p), 叫: '临时存储区' }];
  for (const [d, n] of [['Downloads', '下载'], ['Desktop', '桌面'], [path.join('OneDrive', 'Desktop'), '桌面'], [path.join('OneDrive', '桌面'), '桌面']]) {
    const abs = path.join(home, d); if (exists(abs)) out.push({ 根: abs, 叫: n });
  }
  return out;
}

function allowedOutside(p) {
  let ext = []; try { ext = splitList(readProjectCard(p).fields.外部素材); } catch {}
  return [libraryRoot(), ...ext].filter(Boolean);
}

export function aeLoose(p, summary) {
  const zone = zoneOf(p); const ok = allowedOutside(p); const res = { 临时: [], 项目外: [] };
  for (const f of (summary && summary.素材) || []) {
    const a = f.路径; if (!a) continue;
    if (under(a, zone)) res.临时.push(a);
    else if (under(a, p.root) || ok.some(r => under(a, r))) continue;
    else res.项目外.push(a);
  }
  return res;
}

export function fileLoose(p, rels, { roots = null } = {}) {
  const rs = roots || looseRoots(p); const out = [];
  for (const r of [].concat(rels || [])) {
    if (!PROJECT_EXT.includes(path.extname(r).toLowerCase())) continue;
    const abs = fromRel(p.root, r); let st; try { st = fs.statSync(abs); } catch { continue; }
    if (!st.isFile() || st.size > MAX_SCAN) continue;
    let res; try { res = scanFileRefs(abs, rs.map(x => x.根)); } catch { continue; }
    for (const h of res.结果 || []) { const n = rs.find(x => x.根 === h.根); out.push({ 文件: r, 叫: n ? n.叫 : h.根, 例子: h.例子 || [] }); }
  }
  return out;
}

export function looseWarnings({ ae = null, files = [] } = {}, where = '') {
  const w = []; const few = xs => xs.slice(0, 3).join('、') + (xs.length > 3 ? ` 等 ${xs.length} 个` : '');
  const tail = '新素材要先到货整理（hub intake add <路径>，PROTOCOL 底线 5），用户确认放好后，在软件里把素材替换到项目里的新位置';
  if (ae && ae.临时.length) w.push(`${where}引用了临时存储区里的素材：${few(ae.临时)}。整理时它们会被挪走，工程会找不到。先把这一批整理完（hub intake），再在 AE 里替换到放好的位置`);
  if (ae && ae.项目外.length) w.push(`${where}引用了项目外的素材：${few(ae.项目外)}。${tail}`);
  for (const f of files) w.push(`${f.文件} 里写着${f.叫}的路径（比如 ${f.例子[0] || '…'}）：${f.叫 === '临时存储区' ? '整理时这些文件会被挪走。先整理完再在软件里替换路径' : tail}`);
  return w;
}
