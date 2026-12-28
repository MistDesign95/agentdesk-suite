import fs from 'node:fs';
import path from 'node:path';
import { TOOL_DIR } from './store.mjs';
import { now, stamp, ensureDir, writeJSON, readJSON, copyFile, walk } from './util.mjs';

const VDIR = () => process.env.HUB_VERSIONS_DIR || path.join(TOOL_DIR, '.local', '_versions');

const SKIP_TOP = new Set(['.local', '_versions', '问题', '自检', 'config.json', '.local/settings.json', '.local/notes.md', '维护状态.json', '存放规则.md', 'runtime', 'node_modules', '.git']);

function codeFiles() {
  return walk(TOOL_DIR, {
    ignoreDir: (n, rp) => !rp.includes('/') && SKIP_TOP.has(n) || n === 'node_modules' || n === '.state' || n === '.hub',
    ignoreFile: (n, rp) => (!rp.includes('/') && SKIP_TOP.has(n)) || n.endsWith('.tmp'),
  }).filter(f => !f.rel.startsWith('test/样板项目/'));
}

export function listVersions() {
  let d = []; try { d = fs.readdirSync(VDIR()).filter(x => !x.startsWith('.')).sort(); } catch {}
  return d.map(v => ({ id: v, ...(readJSON(path.join(VDIR(), v, '存档说明.json'), {}) || {}) }));
}

export function saveVersion(note, by, { tag = '' } = {}) {
  if (!by) throw new Error('要写明是谁（--by …）');
  const id = `${stamp()}${tag ? '_' + tag : ''}`;
  let dir = path.join(VDIR(), id);
  for (let i = 2; fs.existsSync(dir); i++) dir = path.join(VDIR(), `${id}_${i}`);
  const files = codeFiles();
  for (const f of files) copyFile(path.join(TOOL_DIR, ...f.rel.split('/')), path.join(dir, ...f.rel.split('/')));
  writeJSON(path.join(dir, '存档说明.json'), { 时间: now(), by, 说明: note, 文件数: files.length });

  const all = listVersions();
  for (const v of all.slice(0, Math.max(0, all.length - 20))) fs.rmSync(path.join(VDIR(), v.id), { recursive: true, force: true });
  return path.basename(dir);
}

export function rollback(target, by) {
  const all = listVersions().filter(v => !v.id.endsWith('_回退前'));
  if (!all.length) throw new Error('还没有存档版本');
  const v = target ? all.find(x => x.id === target || x.id.startsWith(target)) : all[all.length - 1];
  if (!v) throw new Error(`没有存档 ${target}`);
  const before = saveVersion(`回退到 ${v.id} 之前的状态`, by, { tag: '回退前' });
  const src = path.join(VDIR(), v.id);
  const files = walk(src, {}).filter(f => f.rel !== '存档说明.json');

  const keep = new Set(files.map(f => f.rel));
  for (const f of codeFiles()) if (!keep.has(f.rel) && !f.rel.startsWith('test/')) { try { fs.unlinkSync(path.join(TOOL_DIR, ...f.rel.split('/'))); } catch {} }
  for (const f of files) copyFile(path.join(src, ...f.rel.split('/')), path.join(TOOL_DIR, ...f.rel.split('/')));
  return { to: v.id, before };
}
