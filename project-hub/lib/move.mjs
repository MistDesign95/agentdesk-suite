import fs from 'node:fs';
import path from 'node:path';
import { listCards } from './store.mjs';
import { serializeCard, appendToSection } from './fm.mjs';
import { readJSON, writeJSON, writeAtomic, exists, ensureDir, now, walk, withLock } from './util.mjs';
import { ZONE } from './schema.mjs';
import { logEvent } from './history.mjs';
import { refreshIndex } from './scan.mjs';

export function normRel(r) {
  const s = String(r || '').trim().replace(/^"|"$/g, '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '').replace(/\/{2,}/g, '/');
  if (!s) throw new Error('路径是空的');
  if (path.isAbsolute(s) || /^[A-Za-z]:/.test(s)) throw new Error(`要写项目里的相对路径：${r}`);
  if (s.split('/').some(x => x === '..' || x === '.')) throw new Error(`路径里不能有 .. ：${r}`);
  return s;
}
const swap = (v, a, b) => (v === a ? b : v.startsWith(a + '/') ? b + v.slice(a.length) : null);
const busy = e => ['EPERM', 'EBUSY', 'EACCES'].includes(e.code);

export function rewriteLedgerPaths(p, pairs, by) {
  const all = pairs.flatMap(([a, b], i) => [[a, b, i], [`_hub/历史/${a}`, `_hub/历史/${b}`, i]]);
  let used = null;

  const files = pairs.map(([a, b], i) => { const ea = path.posix.extname(a); return ea ? [`_hub/历史/${a.slice(0, -ea.length)}@`, `_hub/历史/${b.slice(0, -path.posix.extname(b).length || undefined)}@`, ea, i] : null; }).filter(Boolean);
  const map = v => {
    v = String(v);
    for (const [a, b, i] of all) { const r = swap(v, a, b); if (r != null) { if (used) used.add(i); return r; } }
    for (const [a, b, ext, i] of files) if (v.startsWith(a) && v.endsWith(ext) && !v.slice(a.length).includes('/')) { if (used) used.add(i); return b + v.slice(a.length); }
    return null;
  };
  const cards = [];
  withLock(p.lock, () => {
    for (const c of listCards(p)) {
      const f = { ...c.fields }; used = new Set();
      for (const k of ['文件', '小样', '存档', '路径', '去向', '在改文件', '输入', '预览']) {
        const v = f[k]; if (v == null || v === '') continue;
        if (Array.isArray(v)) { const nv = v.map(x => map(x) ?? x); if (nv.some((x, i) => x !== v[i])) f[k] = nv; }
        else { const nv = map(v); if (nv != null) f[k] = nv; }
      }
      if (typeof f.键 === 'string') { const m = f.键.match(/^([^:]+):(.*)$/); const nv = m && map(m[2]); if (nv != null) f.键 = `${m[1]}:${nv}`; }
      const hit = [...used].map(i => pairs[i]); used = null;
      if (!hit.length) continue;
      const body = appendToSection(c.body, '记录', `- ${now()} ${by} 文件搬了位置，路径跟着改：${hit.slice(0, 4).map(([a, b]) => `${a} → ${b}`).join('；')}${hit.length > 4 ? ` 等 ${hit.length} 处` : ''}`);
      writeAtomic(c.file, serializeCard({ ...f, 更新: now() }, body, c.order));
      cards.push(c.id);
    }
  });

  const rekey = (file, sub) => {
    const d = readJSON(file, null); if (!d) return;
    const o = sub ? d[sub] : d; if (!o || typeof o !== 'object') return;
    const n = {}; let ch = false;
    for (const [k, v] of Object.entries(o)) { const nk = map(k); if (nk != null) ch = true; n[nk ?? k] = v; }
    if (!ch) return;
    if (sub) { d[sub] = n; writeJSON(file, d); } else writeJSON(file, n);
  };
  rekey(path.join(p.state, '文件索引.json'), '文件');
  rekey(path.join(p.state, '已登记.json'), null);

  const regF = path.join(p.hub, '素材.json'); const reg = readJSON(regF, null);
  if (reg && reg.素材) {
    const n = {}; let ch = false;
    for (const [k, e] of Object.entries(reg.素材)) { const nk = map(k); if (nk != null) ch = true; for (const v of e.版本 || []) { const np = map(v.路径 || ''); if (np != null) { v.路径 = np; ch = true; } } n[nk ?? k] = e; }
    if (ch) { reg.素材 = n; writeJSON(regF, reg); }
  }

  let jfs = []; try { jfs = fs.readdirSync(path.join(p.hub, '到货')).filter(f => /^J\d+\.json$/.test(f)); } catch {}
  for (const jf of jfs) {
    const f = path.join(p.hub, '到货', jf); const d = readJSON(f, null);
    if (!d || !d.结果 || !Array.isArray(d.结果.done)) continue;
    let ch = false; for (const x of d.结果.done) { if (x.库 || !x.到) continue; const n = map(x.到); if (n != null) { x.到 = n; ch = true; } }
    if (ch) writeJSON(f, d);
  }
  return { 卡: cards };
}

export function moveOne(p, from, to, { mode = '搬', by = '工具', ledger = true } = {}) {
  const inside = !(path.isAbsolute(String(from)) || /^[A-Za-z]:[\\/]/.test(String(from)));
  const fromRel = inside ? normRel(from) : '';
  const src = inside ? path.join(p.root, ...fromRel.split('/')) : path.resolve(String(from));
  const toRel = normRel(to);
  const top = toRel.split('/')[0];
  if (top === '_hub' || top === ZONE || (inside && ['_hub', ZONE].includes(fromRel.split('/')[0]))) throw new Error('台账自己的文件夹（_hub、_临时存储）不能这样搬');
  if (inside && (toRel === fromRel || toRel.startsWith(fromRel + '/'))) throw new Error(`不能搬进自己里面：${fromRel} → ${toRel}`);
  if (!inside && path.resolve(src).toLowerCase().startsWith(path.resolve(p.root).toLowerCase() + path.sep)) throw new Error(`${src} 已经在项目里了，写项目里的相对路径`);
  if (!exists(src)) throw new Error(`找不到：${inside ? fromRel : src}`);
  const dst = path.join(p.root, ...toRel.split('/'));
  if (exists(dst)) throw new Error(`目标已经有东西了：${toRel}（换个名字，或者先把它挪开）`);
  const isDir = fs.statSync(src).isDirectory();
  const files = isDir ? walk(src, {}) : [{ rel: '', size: fs.statSync(src).size }];
  const size = files.reduce((n, f) => n + f.size, 0);
  ensureDir(path.dirname(dst));
  let how = mode === '复制' ? '复制' : '搬';
  if (how === '搬') {
    try { fs.renameSync(src, dst); }
    catch (e) {
      if (e.code === 'EXDEV') how = '复制（跨盘，原件留着）';
      else if (busy(e)) throw new Error(`搬不动 ${inside ? fromRel : src}：里面有文件正被打开（AE、C4D、资源管理器、看板里正在播的视频……）。关掉再试，什么都没动`);
      else throw e;
    }
  }
  if (how !== '搬') {
    try { fs.cpSync(src, dst, { recursive: true, preserveTimestamps: true, errorOnExist: true, force: false }); }
    catch (e) { try { fs.rmSync(dst, { recursive: true, force: true }); } catch {} throw new Error(`复制 ${inside ? fromRel : src} 失败：${e.message}`); }
  }
  const out = { 从: inside ? fromRel : src, 到: toRel, 方式: how, 文件数: files.length, 大小: size };
  if (ledger) {
    if (inside && how === '搬') {

      const hs = path.join(p.hub, '历史', ...fromRel.split('/')); const hd = path.join(p.hub, '历史', ...toRel.split('/'));
      if (exists(hs) && !exists(hd)) { try { ensureDir(path.dirname(hd)); fs.renameSync(hs, hd); } catch {} }
      if (!isDir) {
        const hdir = path.join(p.hub, '历史', ...path.posix.dirname(fromRel).split('/')); const stem = path.posix.basename(fromRel).replace(/\.[^.]+$/, ''); const ext = path.posix.extname(fromRel);
        let ents = []; try { ents = fs.readdirSync(hdir); } catch {}
        for (const n of ents) if (n.startsWith(stem + '@') && n.endsWith(ext)) { const t = path.join(p.hub, '历史', ...path.posix.dirname(toRel).split('/'), path.posix.basename(toRel).replace(/\.[^.]+$/, '') + n.slice(stem.length)); try { ensureDir(path.dirname(t)); fs.renameSync(path.join(hdir, n), t); } catch {} }
      }
      out.卡 = rewriteLedgerPaths(p, [[fromRel, toRel]], by).卡;
    } else {

      refreshIndex(p, isDir ? files.map(f => `${toRel}/${f.rel}`) : [toRel]);
    }
    logEvent(p, { 动作: '搬动', 从: out.从, 到: toRel, 方式: how, 文件数: files.length, by });
  }
  return out;
}
