import { listCards, readProjectCard, writeProjectCard, updateCard } from './store.mjs';
import { derive, lineAutoText, projectAutoText } from './derive.mjs';
import { layout, toJsonCanvas, pinnedFromCanvas } from './layout.mjs';
import { setAuto, getAuto, serializeCard } from './fm.mjs';
import { readJSON, writeJSON, writeAtomic, parseTime, now } from './util.mjs';

export function rollup(p, { by = '汇总', mergeCaptures = true } = {}) {
  let cards = listCards(p);

  const V = cards.filter(c => c.type === 'V');
  let changed = false;
  for (const c of mergeCaptures ? cards.filter(c => c.type === 'C' && c.fields.状态 === '未确认') : []) {
    const files = [].concat(c.fields.文件 || []);
    if (!files.length) continue;
    const hit = V.find(v => parseTime(v.fields.创建) >= parseTime(c.fields.创建) - 60000 && files.some(f => [].concat(v.fields.文件 || [], v.fields.小样 || []).some(x => x === f || x.startsWith(f + '/'))));
    if (hit) { updateCard(p, c.id, { fields: { 状态: '已归入' }, note: `已归入 ${hit.id}` }, by); changed = true; }
  }
  if (changed) cards = listCards(p);
  const d = derive(cards);
  const names = Object.fromEntries(d.lines.map(l => [l.id, l.fields.名称]));
  let wrote = changed;

  for (const l of d.lines) {
    const text = lineAutoText(l.id, d, names);
    if (getAuto(l.body) !== text) { writeAtomic(l.file, serializeCard(l.fields, setAuto(l.body, text), l.order)); wrote = true; }
  }

  const pc = readProjectCard(p);
  const ptext = projectAutoText(d, names);
  if (getAuto(pc.body) !== ptext) writeProjectCard(p, pc.fields, setAuto(pc.body, ptext), pc.order);

  const old = readJSON(p.canvas, null);
  const lay = layout(cards, pinnedFromCanvas(old));
  const canvas = toJsonCanvas(cards, lay);
  if (JSON.stringify(old) !== JSON.stringify(canvas)) writeJSON(p.canvas, canvas);

  return { derived: d, layout: lay, cards: wrote ? null : cards };
}

export function savePins(p, pins) {
  const old = readJSON(p.canvas, { nodes: [], edges: [] }) || { nodes: [], edges: [] };
  const byId = Object.fromEntries((old.nodes || []).map(n => [n.id, n]));
  for (const [id, pin] of Object.entries(pins || {})) {
    if (pin === null) { if (byId[id]) { delete byId[id]['hub-pinned']; } continue; }
    byId[id] = { ...(byId[id] || { id, type: 'file', file: `卡/${id}.md`, width: 232, height: 86 }), 'hub-lane': pin.lane, 'hub-dx': Math.round(pin.dx), 'hub-dy': Math.round(pin.dy), 'hub-pinned': true };
  }
  writeJSON(p.canvas, { ...old, nodes: Object.values(byId) });
  return rollup(p);
}
