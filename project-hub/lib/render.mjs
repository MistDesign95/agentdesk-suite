import fs from 'node:fs';
import { writerFor } from './occupy.mjs';
import path from 'node:path';
import { fromRel, rel, ensureDir, readJSON, writeJSON, now, parseTime } from './util.mjs';
import { PROJECT_EXT, VIDEO_EXT, softwareOfExt, USER } from './schema.mjs';

export const RENDER_DIR = 'render';

export const RENDER_EXT = [...VIDEO_EXT, '.exr', '.png', '.jpg', '.jpeg', '.tif', '.tiff', '.tga', '.dpx', '.psd'];
const BAD_NAME = /[\\/:*?"<>|]/g;

const slash = s => String(s || '').replace(/\\/g, '/');

export function inRenderDir(r) { return slash(r).split('/').slice(0, -1).some(x => x.toLowerCase() === RENDER_DIR); }

export const inHub = r => /^_hub\//i.test(slash(r));

export function renderDirFor(p, proj, { 名 = '', create = false } = {}) {
  const s = String(proj || '').trim().replace(/^["']|["']$/g, '');
  if (!s) throw new Error('要写是哪个工程：hub render 03_工程/c4d/主场景.c4d [--名 镜头06] -p 项目');
  const abs = path.isAbsolute(s) || /^[A-Za-z]:[\\/]/.test(s) ? s : fromRel(p.root, slash(s));
  const warn = [];
  let isDir = false; try { isDir = fs.statSync(abs).isDirectory(); } catch { warn.push(`找不到 ${s}：先确认工程的位置（render 文件夹按这个位置建）`); }
  if (!isDir && !PROJECT_EXT.includes(path.extname(abs).toLowerCase())) warn.push(`${path.basename(abs)} 看着不像工程文件（${PROJECT_EXT.join(' ')}）`);
  const r0 = path.relative(p.root, abs);
  if (r0.startsWith('..') || path.isAbsolute(r0)) warn.push('这个工程不在项目文件夹里：渲染会出到项目外，台账看不到。工程该先迁进项目（PROTOCOL-迁入.md）');
  const base = isDir ? abs : path.dirname(abs);
  const sub = String(名 || '').trim().replace(BAD_NAME, '_');

  const dir = path.join(path.basename(base).toLowerCase() === RENDER_DIR ? base : path.join(base, RENDER_DIR), sub);
  if (create) ensureDir(dir);
  const inside = !(r0.startsWith('..') || path.isAbsolute(r0));
  return { 相对: inside ? rel(p.root, dir) : dir, 绝对: dir, 工程: inside ? rel(p.root, abs) : abs, 提醒: warn };
}

export function checkRenderPaths(p, rels) {
  const out = [];
  for (const r of [].concat(rels || []).filter(Boolean)) {
    const s = slash(r);
    if (path.isAbsolute(s) || /^[A-Za-z]:\//.test(s)) { out.push(`小样 ${r} 在项目外：渲染要出到对应工程旁的 render\\ 里（hub render <工程> 给路径），再登记`); continue; }
    if (inHub(s) || inRenderDir(s)) continue;
    if (!RENDER_EXT.includes(path.posix.extname(s).toLowerCase()) && path.posix.extname(s)) continue;
    out.push(`小样 ${r} 不在工程旁的 render\\ 里：渲染一律出到渲出它的工程所在文件夹的 render\\（PROTOCOL 底线 4）。用户指定过别处就算了，没指定就挪过去（hub move）再登记`);
  }
  return out;
}

export function strayRender(dirRel, files) {
  const d = slash(dirRel);
  if (inHub(d + '/x') || inRenderDir(d + '/x')) return false;
  const exts = files.map(f => path.posix.extname(slash(f)).toLowerCase());
  const video = exts.some(e => VIDEO_EXT.includes(e));
  const seq = files.length > 12 && exts.filter(e => RENDER_EXT.includes(e)).length > 12;
  return video || seq;
}

export function aeQueueOutside(summary, aepAbs) {
  const want = slash(path.join(path.dirname(aepAbs), RENDER_DIR)).toLowerCase().replace(/\/+$/, '') + '/';
  const res = { 待渲: [], 已渲: [], 应在: path.join(path.dirname(aepAbs), RENDER_DIR) };
  for (const x of (summary && summary.渲染) || []) {
    if (!x.路径) continue;
    if (slash(x.路径).toLowerCase().startsWith(want)) continue;
    (x.状态 === 'DONE' ? res.已渲 : res.待渲).push(x);
  }
  return res;
}

const renderLog = p => path.join(p.state, '渲染.json');
export function noteRenderDir(p, relDir, { 工程 = '', by = '' } = {}) {
  const r = slash(relDir).replace(/\/+$/, ''); if (!r || path.isAbsolute(r) || /^[A-Za-z]:\//.test(r) || r.startsWith('..')) return;
  const d = readJSON(renderLog(p), null) || { 说明: '工具维护：hub render 开过的渲染文件夹（里面新出的东西扫描时不出补录卡）', 文件夹: {} };
  d.文件夹[r] = { ...(d.文件夹[r] || {}), 工程, by, 时间: now() };
  ensureDir(p.state); writeJSON(renderLog(p), d);
}

function renderRoot(r) { const parts = slash(r).split('/'); const i = parts.slice(0, -1).findIndex(x => x.toLowerCase() === RENDER_DIR); return i < 0 ? '' : parts.slice(0, i + 1).join('/'); }

export function splitAgentRenders(p, files, { projFiles = [], occ = {} } = {}) {
  const log = (readJSON(renderLog(p), null) || {}).文件夹 || {};
  const keys = Object.keys(log).sort((a, b) => b.length - a.length);
  const agent = new Map(); const rest = [];
  const hasSpineJobs = Object.values(occ).some(row => row.mode === 'cli' && row.targetKind === 'dir');
  for (const f of files) {
    const d = path.posix.dirname(slash(f.rel));
    let hit = keys.find(k => d === k || d.startsWith(k + '/'));
    const activeAgent = row => row && row.by !== USER && !row.stale && parseTime(row.since) <= f.mtime + 60000;
    if (!hit && hasSpineJobs) {
      const job = writerFor(occ, 'Spine', path.resolve(p.root, f.rel));
      if (job?.mode === 'cli' && activeAgent(job)) hit = '占用:' + d;
    }
    if (!hit) {
      const root = renderRoot(f.rel);
      if (root) {
        const base = path.posix.dirname(root);
        const nearby = projFiles.filter(x => path.posix.dirname(slash(x)) === (base === '.' ? '.' : base));

        if (nearby.some(x => {
          const writer = writerFor(occ, softwareOfExt(path.posix.extname(x)), path.resolve(p.root, x));
          return writer?.mode !== 'cli' && activeAgent(writer);
        })) hit = '占用:' + d;
      }
    }
    if (hit) { if (!agent.has(hit)) agent.set(hit, []); agent.get(hit).push(f); } else rest.push(f);
  }
  return { agent, rest };
}

export const renderKeyName = k => k.replace(/^占用:/, '');

export function recordRenderOutputs(p, agent) {
  if (!agent.size) return;
  const d = readJSON(renderLog(p), null) || { 说明: '工具维护：hub render 开过的渲染文件夹（里面新出的东西扫描时不出补录卡）', 文件夹: {} };
  for (const [k, fs0] of agent) {
    const occ = k.startsWith('占用:');
    const box = occ ? (d.占用时渲的 ||= {}) : d.文件夹;
    const key = renderKeyName(k);
    const e = box[key] || (box[key] = { 时间: now() });
    e.输出 = (e.输出 || 0) + fs0.length; e.最近 = now(new Date(Math.max(...fs0.map(x => x.mtime))));
  }
  ensureDir(p.state); writeJSON(renderLog(p), d);
}
