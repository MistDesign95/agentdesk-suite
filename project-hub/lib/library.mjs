import fs from 'node:fs';
import path from 'node:path';
import { TOOL_DIR, libraryRoot, isProject, initProject, projectAt } from './store.mjs';
import { ZONE } from './schema.mjs';
import { ensureDir, exists, readText } from './util.mjs';

export const LIB_NAME = '通用素材库';
const TEMPLATE = n => path.join(TOOL_DIR, '素材库', n);

export function libraryTree(lib = libraryRoot()) {
  const own = lib ? path.join(lib, '分类手册.md') : '';
  const text = readText(own && exists(own) ? own : TEMPLATE('分类手册.md'), '') || '';
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\|\s*`(\d{2}_[^`]+)`\s*\|([^|]*)\|([^|]*)\|([^|]*)\|/);
    if (!m) continue;
    const top = m[1].trim(); const cell = m[4].trim();
    out.push({ rel: top, 说明: m[2].replace(/\*\*/g, '').trim(), 提示: cell.includes('/') ? '' : cell.replace(/\*\*/g, '') });
    if (!cell.includes('/') && /^(按|随|只放)/.test(cell)) continue;
    for (const item of splitTop(cell)) {
      const name = item.replace(/[（(].*$/s, '').trim();
      if (!name || /[\\:*?"<>|]/.test(name) || name.length > 20) continue;
      out.push({ rel: `${top}/${name}`, 说明: '' });
      const sub = item.match(/[（(]下分[:：]([^）)]*)[）)]/);
      if (sub) for (const s of sub[1].split('/').map(x => x.trim()).filter(Boolean)) if (!/[\\:*?"<>|]/.test(s)) out.push({ rel: `${top}/${name}/${s}`, 说明: '' });
    }
  }
  return out;
}

function splitTop(s) {
  const out = []; let cur = ''; let depth = 0;
  for (const ch of s) {
    if (ch === '（' || ch === '(') depth++;
    if (ch === '）' || ch === ')') depth = Math.max(0, depth - 1);
    if (ch === '/' && depth === 0) { out.push(cur.trim()); cur = ''; } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

export function ensureLibrary() {
  const lib = libraryRoot(); if (!lib) return null;
  ensureDir(lib);
  if (!isProject(lib)) initProject(lib, { 名称: LIB_NAME, 一句话: '多个项目共用的第三方素材（素材网站、素材包、买的模板、插件安装包）。规矩见库里的 分类手册.md。', by: '工具' });
  const manual = path.join(lib, '分类手册.md');
  if (!exists(manual) && exists(TEMPLATE('分类手册.md'))) fs.copyFileSync(TEMPLATE('分类手册.md'), manual);
  const rules = path.join(lib, '_hub', '存放规则.md');
  if (!exists(rules) && exists(TEMPLATE('存放规则.md'))) fs.copyFileSync(TEMPLATE('存放规则.md'), rules);
  for (const c of libraryTree(lib)) ensureDir(path.join(lib, ...c.rel.split('/')));
  ensureDir(path.join(lib, ZONE)); ensureDir(path.join(lib, '.库'));
  return projectAt(lib);
}

export function libraryOverview() {
  const lib = libraryRoot(); if (!lib || !exists(lib)) return { root: lib, 分类: [] };
  const tree = libraryTree(lib); const cats = new Set(tree.map(x => x.rel));
  const order = new Map(tree.map((x, i) => [x.rel, i]));

  const count = rel => { let n = 0; try { for (const e of fs.readdirSync(path.join(lib, ...rel.split('/')), { withFileTypes: true })) { if (e.name.startsWith('.')) continue; const r = `${rel}/${e.name}`; n += e.isDirectory() && cats.has(r) ? count(r) : 1; } } catch {} return n; };
  const byOrder = (a, b) => (order.has(a) ? order.get(a) : 1e6) - (order.has(b) ? order.get(b) : 1e6) || a.localeCompare(b, 'zh');
  const tops = fs.readdirSync(lib, { withFileTypes: true }).filter(e => e.isDirectory() && /^\d{2}_/.test(e.name)).map(e => e.name).sort();
  return {
    root: lib,
    分类: tops.map(t => {
      let subs = []; try { subs = fs.readdirSync(path.join(lib, t), { withFileTypes: true }).filter(e => !e.name.startsWith('.')); } catch {}
      const info = tree.find(x => x.rel === t) || {};
      const hasCats = subs.some(e => e.isDirectory() && cats.has(`${t}/${e.name}`));
      return {
        名称: t, 说明: info.说明 || '', 提示: info.提示 || '',

        小类: hasCats ? subs.filter(e => e.isDirectory()).map(e => `${t}/${e.name}`).sort(byOrder).map(r => ({ 名称: r.split('/').pop(), 项: count(r) })) : [],
        包数: hasCats ? 0 : subs.length,
        散放: hasCats ? subs.filter(e => !e.isDirectory()).length : 0,
      };
    }),
  };
}
