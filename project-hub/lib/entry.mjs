import { keysOf, keyLabel, userAccepted, openAlt } from './chain.mjs';
import { getSection } from './fm.mjs';
import { LIVE_V, PRODUCTION_DONE } from './schema.mjs';

export const changeNote = '成果审阅：需修改';
const idNumber = card => Number(card.id.slice(1));

export function reviewState(card) {
  const state = card.fields.状态;
  if (state === '定稿') return '定稿';
  if (state === '当前' && userAccepted(card)) return '已认可';
  const history = getSection(card.body, '记录').split('\n').reverse();
  const decision = history.find(s => / 用户 (状态：|成果审阅：)/.test(s));

  if (decision && / 用户 成果审阅：需修改(（|$)/.test(decision)) return '需修改';
  return !card.fields.备选 && card.fields.制作状态 === PRODUCTION_DONE ? PRODUCTION_DONE : '待你审阅';
}

const STATE_RANK = { 待你审阅: 0, 需修改: 1, 已认可: 2, 定稿: 3, [PRODUCTION_DONE]: 4 };
export function sortSlots(slots) {
  return slots.map((s, i) => [s, i]).sort(([a, i], [b, j]) => (STATE_RANK[a.state] ?? 9) - (STATE_RANK[b.state] ?? 9) || idNumber(b.current) - idNumber(a.current) || i - j).map(([s]) => s);
}

export function groupSlots(slots) {
  const groups = new Map();
  for (const s of sortSlots(slots)) { if (!groups.has(s.line)) groups.set(s.line, []); groups.get(s.line).push(s); }
  const order = [...groups.keys()];
  return [...groups].sort(([a, x], [b, y]) => (x[0].state === '待你审阅' ? 0 : 1) - (y[0].state === '待你审阅' ? 0 : 1) || order.indexOf(a) - order.indexOf(b));
}

export function nextPending(slots, identity) {
  const all = groupSlots(slots).flatMap(([, xs]) => xs); const at = all.findIndex(s => s.identity === identity);
  const ok = s => s.state === '待你审阅' && s.identity !== identity;
  return all.slice(at + 1).find(ok) || all.slice(0, Math.max(at, 0)).find(ok) || null;
}

export function entrySlots(cards) {
  const slots = new Map();
  const identities = new Map();
  const alt = openAlt(cards);
  const versions = cards.filter(c => c.type === 'V').sort((a, b) => idNumber(a) - idNumber(b));
  for (const v of versions) {
    const line = v.fields.线 || '';
    const g = alt.get(v.id);
    if (g) {
      const identity = JSON.stringify([line, 'alt:' + g.组, v.id]);
      slots.set(identity, { identity, line, key: 'alt:' + g.组, title: v.fields.标题 || v.id, alt: g.组, altIds: g.版本.map(x => x.id), current: v, state: reviewState(v), history: [] });
      identities.set(v.id, { line, keys: keysOf(v) });
      continue;
    }
    const ownKeys = keysOf(v);
    let keys = ownKeys;
    const base = identities.get(v.fields.基于);
    if (!keys.length && base?.line === line) keys = base.keys;
    if (!keys.length) keys = ['version:' + v.id];
    identities.set(v.id, { line, keys });
    for (const key of keys) {
      const identity = JSON.stringify([line, key]);
      if (!slots.has(identity)) slots.set(identity, { identity, line, key, title: v.fields.标题 || v.id, seen: [] });
      const slot = slots.get(identity);
      if (!slot.seen.includes(v)) slot.seen.push(v);
      if (ownKeys.includes(key)) slot.title = keyLabel(v, key);
      if (v.fields.状态 === '过版') {
        const log = getSection(v.body, '记录');
        const approved = / 用户 状态：[^\n]+→(当前|定稿)$/m.test(log);
        const userVersion = v.fields.执行人 === '用户' && / 状态：当前→过版$/m.test(log);
        if (approved || userVersion) slot.lastApproved = v;
      }
      if (!LIVE_V.includes(v.fields.状态)) continue;
      slot.current = v;
      slot.state = reviewState(v);
      slot.previous = slot.lastApproved;
      if (slot.state === '已认可' || slot.state === '定稿') slot.accepted = slot.lastApproved = v;
    }
  }
  const visible = [...slots.values()].filter(slot => slot.current);
  for (const slot of visible) { if (!slot.alt) slot.history = slot.seen.filter(x => x !== slot.current).reverse(); delete slot.seen; }
  const labels = new Set();
  const repeated = new Set();
  for (const slot of visible) {
    const label = JSON.stringify([slot.line, slot.title]);
    if (labels.has(label)) repeated.add(label);
    labels.add(label);
  }
  for (const slot of visible) {
    if (repeated.has(JSON.stringify([slot.line, slot.title])) && !slot.key.startsWith('version:') && !slot.alt) {
      slot.title = slot.key.replace(/^dir:/, '');
    }
  }
  return visible;
}

export function closeoutRows(slots) {
  return slots.map(({ identity, title, current, state, accepted }) => ({
    identity, title, version: current.id, state, adopted: accepted?.id || '',
  }));
}
