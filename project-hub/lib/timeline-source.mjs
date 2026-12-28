import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { getSection } from './fm.mjs';
import { keysOf } from './chain.mjs';
import { MEDIA_EXT } from './schema.mjs';
import { insideDir, rel } from './util.mjs';

export const SOURCE_SECTION = '素材来源';
export const SEQUENCE_EXT = new Set(['.png', '.exr', '.tif', '.tiff', '.tga', '.jpg', '.jpeg', '.dpx', '.hdr', '.bmp', '.webp', '.psd']);
const MEDIA = new Set([...MEDIA_EXT, '.aif', '.aiff', '.flac', '.mxf', '.psd', '.psb']);
const fold = value => process.platform === 'win32' ? value.toLowerCase() : value;
const arr = value => [].concat(value || []);

export function projectFile(p, name, { directory = false } = {}) {
  if (typeof name !== 'string' || !name || /[:\x00-\x1f]/.test(name)) throw new Error('来源须使用项目内的相对路径');
  const root = fs.realpathSync(p.root);
  const requested = path.resolve(root, name);
  if (!insideDir(root, requested, { self: directory })) throw new Error('来源路径超出项目目录');
  const actual = fs.realpathSync(requested);
  if (!insideDir(root, actual, { self: directory })) throw new Error('来源链接指向项目外');
  const stat = fs.statSync(actual);
  if (directory ? !stat.isDirectory() : !stat.isFile()) throw new Error('素材来源类型与实际路径不符');
  return { path: rel(root, requested), abs: actual, stat };
}

export function sourceKey(row) {
  return fold(row.kind === 'sequence' ? `sequence:${row.dir}/${row.prefix}#${row.ext}` : `file:${row.path}`);
}

export function sequenceAt(file) {
  const { dir, name, ext } = path.posix.parse(file);
  const tail = /\d+$/.exec(name);
  if (!tail || !SEQUENCE_EXT.has(ext.toLowerCase())) return null;
  return { kind: 'sequence', dir: dir || '.', prefix: name.slice(0, tail.index), ext: ext.toLowerCase() };
}

export function packageTimelineSources(files) {
  const groups = new Map();
  const singles = [];
  for (const file of files) {
    if (!MEDIA.has(path.extname(file).toLowerCase())) continue;
    const sequence = sequenceAt(file);
    if (!sequence) { singles.push({ kind: 'file', path: file }); continue; }
    const key = sourceKey(sequence);
    if (!groups.has(key)) groups.set(key, { sequence, files: [] });
    groups.get(key).files.push(file);
  }
  return [...singles, ...[...groups.values()].map(({ sequence, files }) => files.length > 1 ? sequence : { kind: 'file', path: files[0] })];
}

const stamp = stat => [stat.size, stat.mtimeMs];
function fingerprint(p, row) {
  if (row.kind === 'file') return JSON.stringify(stamp(projectFile(p, row.path).stat));
  const dir = projectFile(p, row.dir, { directory: true });
  const frames = [];
  for (const entry of fs.readdirSync(dir.abs, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = path.posix.join(dir.path, entry.name);
    const group = sequenceAt(file);
    if (group && sourceKey(group) === sourceKey(row)) frames.push([entry.name, ...stamp(fs.statSync(path.join(dir.abs, entry.name)))]);
  }
  if (!frames.length) throw new Error(`序列没有可登记的帧：${row.dir}/${row.prefix}…${row.ext}`);
  frames.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return createHash('sha256').update(JSON.stringify(frames)).digest('hex');
}

export function prepareVersionSources(p, fields, declared = []) {
  if (!Array.isArray(declared)) throw new Error('来源清单须为 JSON 数组');
  const keys = keysOf({ fields });
  if (!declared.length && (!fields.线 || keys.length !== 1)) return [];
  const explicitFiles = new Set(declared.filter(row => row?.kind === 'file').map(row => fold(String(row.path).replaceAll('\\', '/'))));
  const implicit = keys.length === 1 ? arr(fields.文件).filter(file => MEDIA.has(path.extname(file).toLowerCase()) && !explicitFiles.has(fold(file.replaceAll('\\', '/')))) : [];
  const automatic = implicit.flatMap(file => {
    try { return [{ kind: 'file', path: projectFile(p, file).path }]; } catch { return []; }
  });
  const result = new Map();
  for (const row of [...automatic, ...declared]) {
    if (!row || !['file', 'sequence'].includes(row.kind)) throw new Error('来源类型须为 file 或 sequence');
    const key = row.chain || (keys.length === 1 ? keys[0] : null);
    if (!fields.线 || !keys.includes(key)) throw new Error('请在来源清单明确填写这个版本所登记的工程链路径');
    let source;
    if (row.kind === 'file') source = { kind: 'file', path: projectFile(p, row.path).path };
    else {
      const { prefix, ext } = row;
      if (typeof prefix !== 'string' || /[\\/:*?"<>|\x00-\x1f]/.test(prefix) || !SEQUENCE_EXT.has(ext?.toLowerCase())) throw new Error('序列须指定有效的前缀和扩展名');
      source = { kind: 'sequence', dir: projectFile(p, row.dir, { directory: true }).path || '.', prefix, ext: ext.toLowerCase() };
    }
    const digest = fingerprint(p, source);
    const k = sourceKey(source);
    const chain = `${fields.线}|${key}`;
    if (result.has(k) && result.get(k).chain !== chain) throw new Error('同一素材在同一版本内登记了多个不同工程链');
    result.set(k, { ...source, chain, digest });
  }
  return [...result.values()];
}

export function recordedSources(card) {
  try {
    const records = JSON.parse(getSection(card.body, SOURCE_SECTION));
    return Array.isArray(records) ? records.filter(row => row && ['file', 'sequence'].includes(row.kind) && typeof row.chain === 'string' && typeof row.digest === 'string') : [];
  } catch { return []; }
}

export function sourceMatcher(p, cards) {
  const versionIds = new Set(cards.map(card => card.id));
  const indexed = new Map();
  const checked = new Map();
  for (const card of cards) for (const row of recordedSources(card)) {
    const key = sourceKey(row);
    if (!indexed.has(key)) indexed.set(key, []);
    indexed.get(key).push({ ...row, id: card.id });
  }
  return (file, sequence, name) => {
    const row = file && !path.isAbsolute(file) && (sequence ? sequenceAt(file) : { kind: 'file', path: file });
    const key = row && sourceKey(row);
    const records = indexed.get(key) || [];
    if (records.length && !checked.has(key)) {
      try { checked.set(key, fingerprint(p, row)); } catch { checked.set(key, null); }
    }
    const verified = records.filter(record => record.digest === checked.get(key));
    if (verified.length === 1) return { status: 'matched', reason: '来源清单与文件指纹一致', candidates: [verified[0].id], chain: verified[0].chain, current: verified[0].id };
    const named = String(`${file || ''} ${name || ''}`).match(/(?<![A-Za-z0-9])V\d{3,}(?!\d)/gi) || [];
    const candidates = [...new Set([...records.map(record => record.id), ...named.map(id => id.toUpperCase()).filter(id => versionIds.has(id))])];
    const reason = verified.length > 1 ? '多版登记了相同来源' : records.length ? '来源指纹已变化或不可访问' : candidates.length ? '名称含版本号，缺少登记凭据' : '暂无来源登记';
    return { status: candidates.length ? 'candidate' : 'none', reason, candidates, chain: null, current: null };
  };
}
