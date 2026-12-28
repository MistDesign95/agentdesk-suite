import fs from 'node:fs';
import path from 'node:path';
import { walk } from './util.mjs';
import { PROJECT_EXT } from './schema.mjs';

export const REF_EXT = [...new Set([...PROJECT_EXT, '.aepx', '.mogrt', '.json', '.atlas'])];
const MAX_FILE = 4 * 1024 ** 3;
const CHUNK = 16 * 1024 * 1024;

function needlesOf(root) {
  const r0 = String(root).trim();
  const r = (/^[A-Za-z]:[\\/]/.test(r0) ? path.win32.normalize(r0) : path.resolve(r0)).replace(/[\\/]+$/, '');
  const tail = r.replace(/^[A-Za-z]:/, '');
  const out = [];
  for (const t of new Set([tail.replace(/\//g, '\\'), tail.replace(/\\/g, '/')])) {
    if (t.length < 4) continue;
    out.push({ enc: 'utf8', buf: Buffer.from(t, 'utf8') }, { enc: 'utf16le', buf: Buffer.from(t, 'utf16le') });
    const low = t.toLowerCase();
    if (low !== t) out.push({ enc: 'utf8', buf: Buffer.from(low, 'utf8') }, { enc: 'utf16le', buf: Buffer.from(low, 'utf16le') });
  }
  return out;
}
const STOP = new Set([0, 0x22, 0x0a, 0x0d, 0x09, 0x3c, 0x3e, 0x7c]);

function extract(buf, at, enc, nlen) {
  if (enc === 'utf8') {
    const L = c => (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a);
    let s = at; if (at >= 2 && ((L(buf[at - 2]) && buf[at - 1] === 0x3a) || (buf[at - 2] === 0x2f && L(buf[at - 1])))) s = at - 2;
    let e = at + nlen; while (e < buf.length && e - at < 600 && !STOP.has(buf[e]) && buf[e] >= 0x20) e++;
    return buf.slice(s, e).toString('utf8');
  }
  const L = c => (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a);
  let s = at; if (at >= 4) { const a = buf.readUInt16LE(at - 4), b = buf.readUInt16LE(at - 2); if ((L(a) && b === 0x3a) || (a === 0x2f && L(b))) s = at - 4; }
  let e = at + nlen; while (e + 1 < buf.length && e - at < 1200) { const c = buf.readUInt16LE(e); if (c < 0x20 || STOP.has(c)) break; e += 2; }
  return buf.slice(s, e).toString('utf16le');
}

const tidy = s => (/^[A-Za-z]:|^\/[A-Za-z]\/|\\/.test(s) ? s.replace(/\//g, '\\').replace(/^\\([a-z])\\/i, (m, d) => `${d.toUpperCase()}:\\`).replace(/^([a-z]):/, (m, d) => `${d.toUpperCase()}:`) : s);

export function scanFileRefs(file, roots, { 全部 = false } = {}) {
  const st = fs.statSync(file);
  if (st.size > MAX_FILE) return { 跳过: `超过 ${MAX_FILE / 1024 ** 3}GB，没查` };
  const tasks = roots.map(r => ({ 根: r, ns: needlesOf(r), 次数: 0, 例子: new Set(), all: new Set() }));
  const K = Math.max(8, ...tasks.flatMap(t => t.ns.map(n => n.buf.length))) + 1300;
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(CHUNK + K);
    let pos = 0; let carry = 0;
    for (;;) {
      const n = fs.readSync(fd, buf, carry, CHUNK, pos); pos += n;
      const len = carry + n; const eof = n === 0 || pos >= st.size;
      const view = buf.subarray(0, len);
      const lim = eof ? len : len - K;
      for (const t of tasks) for (const nd of t.ns) {
        let i = view.indexOf(nd.buf, 0);
        while (i >= 0 && i < lim) {
          t.次数++;
          if (t.例子.size < 6 || (全部 && t.all.size < 5000)) { const x = tidy(extract(view, i, nd.enc, nd.buf.length)); if (t.例子.size < 6) t.例子.add(x); if (全部) t.all.add(x); }
          i = view.indexOf(nd.buf, i + nd.buf.length);
        }
      }
      if (eof) break;
      view.copy(buf, 0, len - K, len); carry = K;
    }
  } finally { fs.closeSync(fd); }
  return { 结果: tasks.filter(t => t.次数).map(t => ({ 根: t.根, 次数: t.次数, 例子: [...t.例子], ...(全部 ? { 全部: [...t.all] } : {}) })) };
}

export function scanTreeRefs(dir, roots, { exts = REF_EXT, ignore = () => false, files = null, all = false } = {}) {
  const list = files || walk(dir, { ignoreDir: (n, rp) => n === '_hub' || n.startsWith('.') || ignore(n, rp), ignoreFile: n => !exts.includes(path.extname(n).toLowerCase()) });
  const out = [];
  for (const f of list) {
    let r; try { r = scanFileRefs(path.join(dir, ...f.rel.split('/')), roots, { 全部: all }); } catch (e) { out.push({ 文件: f.rel, 跳过: e.message }); continue; }
    if (r.跳过) out.push({ 文件: f.rel, 跳过: r.跳过 });
    else if (r.结果.length) out.push({ 文件: f.rel, 指向: r.结果 });
  }
  return { 查了: list.length, 结果: out };
}
