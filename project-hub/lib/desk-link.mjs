import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const toolRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const deskDir = () => process.env.AGENT_DESK_DIR || path.join(toolRoot, '..', 'agent-desk');
const usageFile = () => process.env.HUB_SKILL_USAGE || path.join(toolRoot, '.local', 'usage.jsonl');

let pitsMod = null, pitsWhy = '';
try { pitsMod = await import(pathToFileURL(path.join(deskDir(), 'lib', 'pits.mjs')).href); }
catch { pitsWhy = `没找到 agent desk（${deskDir()}），desk 里的软件坑没带上`; }

const folderOf = p => path.basename(path.resolve(p.root));

export function deskPits(p) {
  if (!pitsMod) return { ok: false, pits: [], groups: [], note: pitsWhy };
  try { return pitsMod.projectPits(folderOf(p)); }
  catch (e) { return { ok: false, pits: [], groups: [], note: '读 agent desk 失败：' + e.message }; }
}

export function deskRetro(p) {
  if (!pitsMod?.projectRetro) return { ok: false, groups: [], seats: [], followUps: [], note: pitsWhy || 'agent desk 版本太旧，没有复盘导出' };
  try { return pitsMod.projectRetro(folderOf(p)); }
  catch (e) { return { ok: false, groups: [], seats: [], followUps: [], note: '读 agent desk 失败：' + e.message }; }
}

const TASK_SUFFIX_RE = /^(?:[\s/_:·、,-]+(?:sc\d+|s\d+|[rvwtdfhjcl]\d{2,}|p\d{2,}|m\d{2,}|k\d{2,}|a\d{2,}))+\s*$/i;

export function skillUsage(p, names = []) {
  const file = usageFile();
  if (!fs.existsSync(file)) return { ok: false, rows: [], note: `没有使用登记文件（${file}）` };
  const folder = folderOf(p);
  const folderLow = folder.toLowerCase();
  const want = [...new Set([folder, p.name, ...names].filter(Boolean).map(s => String(s).trim().toLowerCase()))];
  const rootAbs = path.resolve(p.root);
  const rootNorm = rootAbs.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const parentNorm = path.dirname(rootAbs).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const parentPrefix = `${parentNorm}/`;
  const evidenceOwner = ev => {
    if (!ev) return 'none';
    const low = String(ev).replace(/\\/g, '/').toLowerCase();
    if (low === rootNorm || low.includes(`${rootNorm}/`)) return 'self';
    const idx = low.indexOf(parentPrefix);
    if (idx >= 0) {
      const rest = low.slice(idx + parentPrefix.length);
      const seg = rest.split('/')[0];
      if (seg && seg !== folderLow) return 'other';
    }
    return 'none';
  };
  const matchProject = proj => {
    if (!proj) return false;
    const low = proj.toLowerCase();
    return want.some(w => low === w || (low.startsWith(w) && TASK_SUFFIX_RE.test(low.slice(w.length))));
  };
  const rows = [];
  const seen = new Set();
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let r; try { r = JSON.parse(line); } catch { continue; }
    const owner = evidenceOwner(r.evidence);
    if (owner === 'other') continue;
    if (owner !== 'self' && !matchProject(String(r.project || '').trim())) continue;
    if (r.event_id) {
      if (seen.has(r.event_id)) continue;
      seen.add(r.event_id);
    }

    rows.push({ skill: r.skill, id: r.id || '', agent: r.agent || '未登记', result: r.result || '', evidence: r.evidence || '', time: r.time || '' });
  }
  return { ok: true, rows, note: '' };
}
