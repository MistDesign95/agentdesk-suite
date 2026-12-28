import fs from 'node:fs';
import path from 'node:path';

export function pad(n, w = 2) { return String(n).padStart(w, '0'); }

export function now(d = new Date()) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
export function today(d = new Date()) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function stamp(d = new Date()) {
  return `${today(d)}_${pad(d.getHours())}${pad(d.getMinutes())}`;
}

const PT = new Map();
export function parseTime(s) {
  if (!s) return 0;
  const k = String(s); const hit = PT.get(k); if (hit !== undefined) return hit;
  const m = k.match(/(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?/);
  const t = m ? new Date(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0)).getTime() : 0;
  if (PT.size > 50000) PT.clear();
  PT.set(k, t); return t;
}

const ID_COLL = new Intl.Collator('en', { numeric: true });
export const idCompare = (a, b) => ID_COLL.compare(a, b);

export function short(s) {
  const m = String(s || '').match(/\d{4}-(\d{2}-\d{2})(?: (\d{2}:\d{2}))?/);
  return m ? (m[2] ? `${m[1]} ${m[2]}` : m[1]) : String(s || '');
}

export function rel(from, to) { return path.relative(from, to).split(path.sep).join('/'); }
export function fromRel(root, r) { return path.join(root, ...String(r).split(/[\\/]+/).filter(Boolean)); }

export function insideDir(base, target, { self = false } = {}) {
  const fold = s => process.platform === 'win32' ? s.toLowerCase() : s;
  const b = fold(path.resolve(base)), t = fold(path.resolve(target));
  return (self && t === b) || t.startsWith(b.endsWith(path.sep) ? b : b + path.sep);
}

export function safeRel(base, r, { self = true } = {}) {
  const abs = path.resolve(fromRel(base, r || ''));
  if (!insideDir(base, abs, { self })) throw new Error('不能打开项目外的位置');
  return abs;
}

export function ensureDir(p) { fs.mkdirSync(p, { recursive: true }); }
export function exists(p) { try { fs.accessSync(p); return true; } catch { return false; } }
export function readText(p, fallback = null) {
  try { return fs.readFileSync(p, 'utf8').replace(/^﻿/, ''); } catch { return fallback; }
}
export function readJSON(p, fallback = null) {
  const t = readText(p, null);
  if (t == null) return fallback;
  try { return JSON.parse(t); } catch { return fallback; }
}

export function writeAtomic(p, content) {
  ensureDir(path.dirname(p));
  const tmp = `${p}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, content, 'utf8');
  try { fs.renameSync(tmp, p); }
  catch (e) {

    try { fs.writeFileSync(p, content, 'utf8'); } finally { try { fs.unlinkSync(tmp); } catch {} }
  }
}
export function writeJSON(p, obj) { writeAtomic(p, JSON.stringify(obj, null, 2) + '\n'); }

export { withLock } from './lock.mjs';
export function sleepSync(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

export function splitList(v, { paths = false } = {}) {
  if (v == null || v === '') return [];
  if (Array.isArray(v)) return v.map(x => String(x).trim()).filter(Boolean);
  return String(v).split(paths ? /\s*[,;\n]\s*/ : /[,，、;；]\s*/).map(s => s.trim()).filter(Boolean);
}
export function fmtSize(bytes) {
  if (bytes == null) return '?';
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(0)}KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)}MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)}GB`;
}
export function copyFile(src, dst) { ensureDir(path.dirname(dst)); fs.copyFileSync(src, dst); }

export function walk(root, { ignoreDir = () => false, ignoreFile = () => false, max = 200000 } = {}) {
  const out = [];
  const stack = [''];
  while (stack.length) {
    const r = stack.pop();
    let ents;
    try { ents = fs.readdirSync(r ? path.join(root, ...r.split('/')) : root, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      const rp = r ? `${r}/${e.name}` : e.name;
      if (e.isDirectory()) { if (!ignoreDir(e.name, rp)) stack.push(rp); }
      else if (e.isFile()) {
        if (ignoreFile(e.name, rp)) continue;
        try {
          const st = fs.statSync(path.join(root, ...rp.split('/')));
          out.push({ rel: rp, size: st.size, mtime: Math.round(st.mtimeMs) });
        } catch {}
        if (out.length >= max) return out;
      }
    }
  }
  return out;
}

export function globToRe(g) {
  let s = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*') { if (g[i + 1] === '*') { s += '.*'; i++; } else s += '[^/]*'; }
    else if (c === '?') s += '[^/]';
    else s += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${s}$`, 'i');
}
