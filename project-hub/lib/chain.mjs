import { PROJECT_EXT, USER } from './schema.mjs';

const arr = v => (Array.isArray(v) ? v : v ? [v] : []);
const extOf = f => (String(f).match(/\.[^./\\]+$/) || [''])[0].toLowerCase();
const norm = f => String(f).replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
const num = c => +String(c.id).slice(1) || 0;
const lineOf = c => (c.fields || {}).线 || '';
const st = c => (c.fields || {}).状态 || '';

export const projOf = v => [...new Set(arr((v.fields || {}).文件).filter(f => PROJECT_EXT.includes(extOf(f))).map(norm))];

const VER_TAIL = /(?:(?:[\s_.\-]+|(?<=[^\x00-\x7f]))(?:v|ver|version)[\s_.\-]?\d+[a-z]?|[\s_\-]*(?:第\d+版|版本\d+))$/i;
export function stemKey(f) {
  const n = norm(f); const i = n.lastIndexOf('/'); const dir = n.slice(0, i + 1); const name = n.slice(i + 1);
  const dot = name.lastIndexOf('.'); const stem = dot > 0 ? name.slice(0, dot) : name; const ext = dot > 0 ? name.slice(dot) : '';
  const cut = stem.replace(VER_TAIL, '');
  return dir + (cut ? cut : stem) + ext;
}

export function keysOf(v) {
  const pj = projOf(v); if (pj.length) return [...new Set(pj.map(stemKey))];
  const fs = arr((v.fields || {}).文件).map(norm).filter(Boolean);
  const src = fs.length ? fs : arr((v.fields || {}).小样).map(norm).filter(f => f && !/^_hub\//.test(f));
  if (!src.length) return [];
  let common = null;
  for (const f of src) { const d = f.split('/').slice(0, -1); if (!common) { common = d; continue; } let i = 0; while (i < common.length && common[i] === d[i]) i++; common = common.slice(0, i); }
  return common && common.length >= 2 ? ['dir:' + common.join('/')] : [];
}

export function keyLabel(v, k) {
  if (k.startsWith('dir:')) { const d = k.slice(4); const orig = arr((v.fields || {}).文件).concat(arr((v.fields || {}).小样)).map(f => String(f).replace(/\\/g, '/')).find(f => f.toLowerCase().startsWith(d + '/')); return `文件夹 ${(orig ? orig.slice(0, d.length) : d).split('/').slice(-2).join('/')}`; }
  const orig = arr((v.fields || {}).文件).find(f => norm(f) === k) || arr((v.fields || {}).文件).find(f => stemKey(f) === k); return String(orig || k).replace(/\\/g, '/').split('/').pop();
}

export const userAccepted = v => st(v) === '当前' && (arr((v.fields || {}).用户改过).includes('状态') || (v.fields || {}).执行人 === USER);
const isAccepted = v => st(v) === '定稿' || userAccepted(v);
const LIVE = ['待审', '当前'];
const baseName = f => String(f).split('/').pop();

export const altOf = v => String((v.fields || {}).备选 || '').trim();
const ALT_LIVE = ['待审', '当前', '定稿'];
export function altGroups(cards) {
  const groups = new Map();
  for (const v of cards) {
    if (v.type !== 'V' || !altOf(v) || !ALT_LIVE.includes(st(v))) continue;
    const k = JSON.stringify([lineOf(v), altOf(v)]);
    if (!groups.has(k)) groups.set(k, { 线: lineOf(v), 组: altOf(v), 版本: [] });
    groups.get(k).版本.push(v);
  }
  for (const g of groups.values()) { g.版本.sort((a, b) => num(a) - num(b)); g.开着 = g.版本.length > 1 && !g.版本.some(isAccepted); }
  return [...groups.values()];
}

export function openAlt(cards) {
  const m = new Map();
  for (const g of altGroups(cards)) if (g.开着) for (const v of g.版本) m.set(v.id, g);
  return m;
}

export function superseded(cards) {
  const alt = openAlt(cards); const out = new Set();
  const liveNewer = v => ALT_LIVE.includes(st(v)) && (v.fields || {}).阶段 !== '方向稿' && !alt.has(v.id);
  for (const c of cards) {
    if (c.type !== 'V' || !ALT_LIVE.includes(st(c)) || alt.has(c.id)) continue;
    if (covered(cards, c, liveNewer).ok) out.add(c.id);
  }
  return out;
}

export function covered(cards, c, need = v => st(v) !== '废弃') {
  const files = keysOf(c); if (!files.length) return { ok: false, by: [] };
  const newer = cards.filter(v => v.type === 'V' && v.id !== c.id && num(v) > num(c) && lineOf(v) === lineOf(c) && need(v));
  const by = new Set();
  for (const f of files) { const hit = newer.filter(v => keysOf(v).includes(f)).sort((a, b) => num(b) - num(a))[0]; if (!hit) return { ok: false, by: [] }; by.add(hit.id); }
  return { ok: true, by: [...by] };
}

export function foldable(cards, { by = USER, only = null } = {}) {
  const user = String(by).trim() === USER;
  const onlyFiles = only ? keysOf(only) : null;
  const out = []; const kept = []; const alt = openAlt(cards);
  for (const c of cards) {
    if (c.type !== 'V' || !LIVE.includes(st(c)) || (only && c.id === only.id)) continue;
    if (alt.has(c.id)) { if (only && altOf(only) && altOf(only) === altOf(c)) kept.push({ id: c.id, why: `和 ${only.id} 同在备选组「${altOf(c)}」，等用户选` }); continue; }
    const files = keysOf(c); if (!files.length) continue;
    if (only && (lineOf(c) !== lineOf(only) || num(c) > num(only) || !files.some(f => onlyFiles.includes(f)))) continue;
    const locked = arr(c.fields.用户改过).includes('状态');
    const acc = userAccepted(c);
    const cov = covered(cards, c, acc ? isAccepted : undefined);
    if (!cov.ok) { if (acc && covered(cards, c).ok) kept.push({ id: c.id, why: `你认可过的当前版，等你看过同工程更新的版本再收` }); continue; }
    if (!user && locked) { kept.push({ id: c.id, why: '状态是你点的，agent 不替你收' }); continue; }
    out.push({ id: c.id, 线: lineOf(c), 状态: st(c), 工程: files, 工程名: files.map(k => keyLabel(c, k)), 替代: cov.by, 标题: c.fields.标题 || '' });
  }
  return { fold: out, kept };
}

export function chainBefore(cards, v) {
  const files = keysOf(v); if (!files.length) return [];
  return cards.filter(c => c.type === 'V' && c.id !== v.id && num(c) < num(v) && lineOf(c) === lineOf(v) && keysOf(c).some(f => files.includes(f)));
}

export function pendingReqs(cards, v) {
  const byId = Object.fromEntries(cards.map(c => [c.id, c]));
  const vs = [v, ...chainBefore(cards, v).filter(c => st(c) !== '废弃')];
  const ids = [...new Set(vs.flatMap(x => arr(x.fields.解决)).map(x => String(x).toUpperCase()))];
  return ids.filter(id => byId[id] && byId[id].type === 'R' && st(byId[id]) === '待审').sort((a, b) => num({ id: a }) - num({ id: b }));
}

export function acceptedReqs(cards) {
  const R = Object.fromEntries(cards.filter(c => c.type === 'R' && st(c) === '待审').map(c => [c.id, c]));
  const acc = cards.filter(v => v.type === 'V' && isAccepted(v));
  const out = {};
  for (const v of cards.filter(x => x.type === 'V' && st(x) !== '废弃')) {
    const files = keysOf(v);
    const a = acc.filter(x => x.id === v.id || (files.length && lineOf(x) === lineOf(v) && num(x) > num(v) && keysOf(x).some(f => files.includes(f)))).sort((a, b) => num(b) - num(a))[0];
    if (!a) continue;
    for (const rid of arr(v.fields.解决).map(x => String(x).toUpperCase())) if (R[rid] && !out[rid]) out[rid] = { id: rid, 标题: R[rid].fields.标题 || '', 随: a.id };
  }
  return Object.values(out);
}

export function foldPreview(cards) {
  const { fold, kept } = foldable(cards, { by: USER });
  const groups = {};
  for (const x of fold) {
    const k = `${x.线}|${x.工程.join('+')}`;
    (groups[k] ||= { 线: x.线, 工程: x.工程名, 版本: [], 留: [] }).版本.push(x);
  }
  const byId = Object.fromEntries(cards.map(c => [c.id, c]));

  for (const g of Object.values(groups)) { const ids = [...new Set(g.版本.flatMap(x => x.替代))].filter(id => byId[id]); g.留 = ids.filter(id => !g.版本.some(x => x.id === id)); }
  return { groups: Object.values(groups), kept, reqs: acceptedReqs(cards) };
}
