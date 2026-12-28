#!/usr/bin/env node
// dcc-kit/find-layer.mjs - find the layer the user mentioned, straight from the project files (no AE/PS/Spine needed).
//
//   node find-layer.mjs <project folder | file ...> <name> [--regex] [--ext aep,psd,json] [--all] [--max 200] [--json]
//
// Reads:  .aep  comps -> layers (layer name; unrenamed layers use their source's name), folders, footage
//         .psd/.psb  layer names with their group path
//         Spine .json  bones, slots, skin attachments
//         .c4d  is compressed: listed only; search inside C4D with  python c4d\run.py find -p q=<name>
// Matching: ignores case, spaces, full/half width and separators (_ - · | .), so "Layer 01" finds "Layer_01".
//           Several words = all must appear.  --regex uses the raw pattern instead.
// Skips:    _hub, 历史, 自动保存 / Auto-Save, node_modules, .git (pass --all to include autosaves and _hub)
// Exit:     0 found | 1 nothing found | 2 usage / path error
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const HERE = path.dirname(fileURLToPath(import.meta.url));

const argv = process.argv.slice(2);
const flag = n => { const i = argv.indexOf(n); if (i < 0) return null; const v = argv[i + 1]; argv.splice(i, 2); return v; };
const bool = n => { const i = argv.indexOf(n); if (i < 0) return false; argv.splice(i, 1); return true; };
const asJson = bool('--json'), useRegex = bool('--regex'), all = bool('--all');
const exts = (flag('--ext') || 'aep,psd,psb,json,c4d').split(',').map(s => '.' + s.trim().toLowerCase().replace(/^\./, ''));
const max = Number(flag('--max') || 200);
if (argv.length < 2) {
  console.error('usage: node find-layer.mjs <project folder | file ...> <name> [--regex] [--ext aep,psd,json] [--all] [--max 200] [--json]');
  process.exit(2);
}
const query = argv.pop();
const roots = argv;

const norm = s => String(s ?? '').normalize('NFKC').toLowerCase().replace(/[\s_\-·・|.。,，、:：/\\]+/g, '');
let test;
if (useRegex) { const re = new RegExp(query, 'i'); test = s => re.test(String(s ?? '')); }
else { const words = query.split(/\s+/).map(norm).filter(Boolean); test = s => { const n = norm(s); return words.every(w => n.includes(w)); }; }

// ---------------------------------------------------------------- walk
const SKIP = all ? /[\\/](node_modules|\.git)[\\/]/i : /[\\/](node_modules|\.git|_hub|历史|自动保存|Adobe After Effects 自动保存|Auto-Save)[\\/]/i;
const files = [];
function collect(p) {
  let st; try { st = fs.statSync(p); } catch { console.error('not found: ' + p); process.exit(2); }
  if (st.isFile()) { files.push(p); return; }
  const stack = [p];
  while (stack.length) {
    const d = stack.pop(); let list = [];
    try { list = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of list) {
      const f = path.join(d, e.name);
      if (SKIP.test(f + path.sep)) continue;
      if (e.isDirectory()) stack.push(f);
      else if (exts.includes(path.extname(e.name).toLowerCase())) files.push(f);
    }
  }
}
roots.forEach(collect);

// ---------------------------------------------------------------- AEP (RIFX)
function readAep(file) {
  const buf = fs.readFileSync(file);
  if (buf.toString('latin1', 0, 4) !== 'RIFX') throw new Error('not RIFX');
  const id = o => buf.toString('latin1', o, o + 4);
  const kids = (o, end) => { const r = []; while (o + 8 <= end) { const c = id(o), s = buf.readUInt32BE(o + 4), d = o + 8; if (d + s > buf.length) break; r.push({ c, d, s, lt: c === 'LIST' ? id(d) : null }); o = d + s + (s & 1); } return r; };
  const utf8 = ch => { const u = ch.find(x => x.c === 'Utf8'); return u ? buf.toString('utf8', u.d, u.d + u.s) : ''; };
  const findDeep = (o, end, want) => { for (const k of kids(o, end)) { if (k.c === want) return k; if (k.c === 'LIST') { const r = findDeep(k.d + 4, k.d + k.s, want); if (r) return r; } } return null; };
  const items = new Map(); // id -> {type, name, folder}
  const comps = [];
  const TYPE = { 1: 'folder', 4: 'comp', 7: 'footage' };
  function walkItems(o, end, folder) {
    for (const k of kids(o, end)) {
      if (k.c !== 'LIST') continue;
      if (k.lt !== 'Item') { if (['Fold', 'Sfdr'].includes(k.lt)) walkItems(k.d + 4, k.d + k.s, folder); continue; }
      const ch = kids(k.d + 4, k.d + k.s);
      const idta = ch.find(x => x.c === 'idta');
      const type = idta ? TYPE[buf.readUInt16BE(idta.d)] || 'item' : 'item';
      const iid = idta && idta.s >= 20 ? buf.readUInt32BE(idta.d + 16) : null;
      let name = utf8(ch);
      if (!name && type === 'footage') {
        const al = findDeep(k.d + 4, k.d + k.s, 'alas');
        if (al) { try { const j = JSON.parse(buf.toString('utf8', al.d, al.d + al.s)); name = path.basename(j.fullpath || ''); } catch { } }
      }
      const it = { id: iid, type, name, folder };
      items.set(iid, it);
      if (type === 'comp') {
        const layers = [];
        for (const l of ch.filter(x => x.lt === 'Layr')) {
          const lc = kids(l.d + 4, l.d + l.s);
          const ld = lc.find(x => x.c === 'ldta');
          layers.push({ name: utf8(lc), src: ld && ld.s >= 44 ? buf.readUInt32BE(ld.d + 40) : 0 });
        }
        comps.push({ ...it, layers });
      }
      if (type === 'folder') walkItems(k.d + 4, k.d + k.s, folder ? folder + '/' + name : name);
    }
  }
  walkItems(12, buf.length, '');
  const hits = [];
  for (const c of comps) {
    const cpath = (c.folder ? c.folder + '/' : '') + c.name;
    if (test(c.name)) hits.push({ kind: 'comp', where: cpath, name: c.name, layers: c.layers.length });
    c.layers.forEach((l, i) => {
      const src = items.get(l.src);
      const shown = l.name || src?.name || '';
      if (test(shown) || (src && test(src.name))) hits.push({ kind: 'layer', where: cpath, index: i + 1, name: shown || `（未命名，第 ${i + 1} 层）`, renamed: !!l.name, source: src ? `${src.type}:${src.name}` : null });
    });
  }
  for (const it of items.values()) if (it.type === 'footage' && test(it.name)) hits.push({ kind: 'footage', where: it.folder || '/', name: it.name });
  return { hits, stats: { comps: comps.length, layers: comps.reduce((s, c) => s + c.layers.length, 0), items: items.size } };
}

// ---------------------------------------------------------------- PSD / PSB
function readPsd(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const head = Buffer.alloc(26); fs.readSync(fd, head, 0, 26, 0);
    if (head.toString('latin1', 0, 4) !== '8BPS') throw new Error('not PSD');
    const psb = head.readUInt16BE(4) === 2;
    let pos = 26;
    const u32 = at => { const b = Buffer.alloc(4); fs.readSync(fd, b, 0, 4, at); return b.readUInt32BE(0); };
    pos += 4 + u32(pos);            // color mode data
    pos += 4 + u32(pos);            // image resources
    const lmLen = psb ? Number((BigInt(u32(pos)) << 32n) | BigInt(u32(pos + 4))) : u32(pos);
    pos += psb ? 8 : 4;
    if (lmLen < (psb ? 10 : 6)) return { hits: [], stats: { layers: 0 } };   // flat image (render frames etc.)
    const want = Math.min(lmLen, 512 * 1024 * 1024);
    const buf = Buffer.alloc(want); fs.readSync(fd, buf, 0, want, pos);
    const liLen = psb ? Number(buf.readBigUInt64BE(0)) : buf.readUInt32BE(0);
    if (!liLen) return { hits: [], stats: { layers: 0 } };
    let o = psb ? 8 : 4;           // layer info length
    const count = Math.abs(buf.readInt16BE(o)); o += 2;
    const recs = [];
    for (let i = 0; i < count; i++) {
      o += 16; const nch = buf.readUInt16BE(o); o += 2 + nch * (psb ? 10 : 6);
      o += 12;                      // PSD blending mode record including opacity and flags
      const extra = buf.readUInt32BE(o); o += 4; const eEnd = o + extra;
      let e = o; e += 4 + buf.readUInt32BE(e); e += 4 + buf.readUInt32BE(e);
      const pl = buf[e]; let name = buf.toString('latin1', e + 1, e + 1 + pl); e += ((1 + pl + 3) & ~3);
      let section = 0;
      while (e + 12 <= eEnd) {
        const sig = buf.toString('latin1', e, e + 4), key = buf.toString('latin1', e + 4, e + 8);
        if (sig !== '8BIM' && sig !== '8B64') break;
        const big = psb && ['LMsk', 'Lr16', 'Lr32', 'Layr', 'Mt16', 'Mt32', 'Mtrn', 'Alph', 'FMsk', 'lnk2', 'FEid', 'FXid', 'PxSD'].includes(key);
        const len = big ? Number(buf.readBigUInt64BE(e + 8)) : buf.readUInt32BE(e + 8);
        const d = e + 8 + (big ? 8 : 4);
        if (key === 'luni') { const n = buf.readUInt32BE(d); name = ''; for (let k = 0; k < n; k++) name += String.fromCharCode(buf.readUInt16BE(d + 4 + k * 2)); }
        if (key === 'lsct' || key === 'lsdk') section = buf.readUInt32BE(d);
        e = d + len + (len & 1);
      }
      recs.push({ name, section });
      o = eEnd;
    }
    // records are bottom-to-top; walk top-down to build group paths
    const hits = [], stack = [];
    let n = 0;
    for (let i = recs.length - 1; i >= 0; i--) {
      const r = recs[i];
      if (r.section === 3) { stack.pop(); continue; }       // end-of-group marker
      n++;
      const where = stack.join('/') || '/';
      if (test(r.name)) hits.push({ kind: r.section === 1 || r.section === 2 ? 'group' : 'layer', where, name: r.name, index: n });
      if (r.section === 1 || r.section === 2) stack.push(r.name);
    }
    return { hits, stats: { layers: n } };
  } finally { fs.closeSync(fd); }
}

// ---------------------------------------------------------------- Spine JSON
function readSpine(file) {
  const st = fs.statSync(file);
  if (st.size > 64 * 1024 * 1024) return null;
  const head = Buffer.alloc(4096); const fd = fs.openSync(file, 'r'); fs.readSync(fd, head, 0, 4096, 0); fs.closeSync(fd);
  if (!/"skeleton"\s*:/.test(head.toString('utf8'))) return null;
  let j; try { j = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
  if (!Array.isArray(j.bones) || typeof j.skeleton !== 'object') return null;   // QA reports etc. also have "skeleton"
  const hits = [];
  for (const b of j.bones || []) if (test(b.name)) hits.push({ kind: 'bone', where: b.parent ? 'parent ' + b.parent : '/', name: b.name });
  for (const s of j.slots || []) if (test(s.name) || test(s.attachment)) hits.push({ kind: 'slot', where: 'bone ' + s.bone, name: s.name, attachment: s.attachment || null });
  const skins = Array.isArray(j.skins) ? j.skins : Object.entries(j.skins || {}).map(([name, attachments]) => ({ name, attachments }));
  for (const sk of skins) for (const [slot, atts] of Object.entries(sk.attachments || {})) for (const a of Object.keys(atts)) if (test(a)) hits.push({ kind: 'attachment', where: `skin ${sk.name} / slot ${slot}`, name: a });
  return { hits, stats: { bones: (j.bones || []).length, slots: (j.slots || []).length } };
}

// ---------------------------------------------------------------- run
const results = [], errors = [], c4d = [];
let scanned = 0;
for (const f of files) {
  const ext = path.extname(f).toLowerCase();
  try {
    let r = null;
    if (ext === '.aep') r = readAep(f);
    else if (ext === '.psd' || ext === '.psb') r = readPsd(f);
    else if (ext === '.json') r = readSpine(f);
    else if (ext === '.c4d') { c4d.push(f); continue; }
    if (!r) continue;
    scanned++;
    if (r.hits.length) results.push({ file: f, type: ext.slice(1), ...r, mtime: fs.statSync(f).mtime.toISOString() });
  } catch (e) { errors.push({ file: f, error: e.message }); }
}
results.sort((a, b) => b.mtime.localeCompare(a.mtime));
const total = results.reduce((s, r) => s + r.hits.length, 0);

if (asJson) {
  console.log(JSON.stringify({ ok: total > 0, query, regex: useRegex, scanned, matches: total, files: results.map(r => ({ ...r, hits: r.hits.slice(0, max) })), c4d, errors }, null, 1));
} else {
  console.log(`找「${query}」：读了 ${scanned} 个文件（aep / psd / Spine json），${total} 处命中，${results.length} 个文件${errors.length ? `；${errors.length} 个读不了` : ''}`);
  let shown = 0;
  const rest = [];
  for (const r of results) {
    if (shown >= max) { rest.push(r); continue; }
    console.log(`\n${r.file}  （${r.mtime.slice(0, 16).replace('T', ' ')}，${r.hits.length} 处）`);
    for (const h of r.hits) {
      if (shown++ >= max) break;
      const extra = h.kind === 'layer' && r.type === 'aep' ? `第 ${h.index} 层${h.source && !h.renamed ? '' : h.source ? `，源 ${h.source}` : ''}` : h.attachment ? `附件 ${h.attachment}` : h.layers != null ? `${h.layers} 层` : '';
      console.log(`  ${h.kind.padEnd(10)} ${h.where}  →  ${h.name}${extra ? '  （' + extra + '）' : ''}`);
    }
  }
  if (rest.length) {
    console.log(`\n另有 ${rest.length} 个文件也命中（新的在前）：`);
    for (const r of rest.slice(0, 15)) console.log(`  ${r.file}（${r.hits.length} 处）`);
    if (rest.length > 15) console.log(`  …还有 ${rest.length - 15} 个`);
  }
  if (shown >= max) console.log(`\n只列了前 ${max} 处：加 --max 500，或换更准的名字、只给一个文件夹/文件，或 --json 看全部`);
  if (c4d.length) console.log(`\n另有 ${c4d.length} 个 .c4d 读不了离线内容（文件是压缩的）。要找 C4D 里的对象：在 C4D 打开后运行  python "${path.join(HERE, 'c4d', 'run.py')}" find -p "q=${query}"`);
  if (errors.length) for (const e of errors.slice(0, 5)) console.log(`读不了：${e.file}（${e.error}）`);
}
process.exit(total > 0 ? 0 : 1);
