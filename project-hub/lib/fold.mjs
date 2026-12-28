import { listCards, updateCard, tryReadCard } from './store.mjs';
import { getSection } from './fm.mjs';
import { USER, isUser } from './schema.mjs';
import { foldable, chainBefore, pendingReqs, foldPreview, keysOf, keyLabel, altOf } from './chain.mjs';

const arr = v => (Array.isArray(v) ? v : v ? [v] : []);
const base = f => String(f).split('/').pop();

function foldIds(p, ids, newId, by, cards) {
  const byId = Object.fromEntries(cards.map(c => [c.id, c]));
  const done = []; const warns = [];
  for (const id of ids) {
    const c = byId[id]; if (!c || !['待审', '当前'].includes(c.fields.状态)) continue;
    const r = updateCard(p, id, { fields: { 状态: '过版' }, note: `被 ${newId} 替代（同一工程：${keysOf(c).map(k => keyLabel(c, k)).join('、')}）` }, by);
    warns.push(...r.warnings); if (r.card.fields.状态 === '过版') done.push(id);
  }
  return { done, warns };
}

export function foldOnRegister(p, v, by) {
  const cards = listCards(p);
  const cur = cards.find(c => c.id === v.id) || v;
  if (!['待审', '当前'].includes(cur.fields.状态)) return { done: [], kept: [], warns: [] };
  const { fold, kept } = foldable(cards, { by, only: cur });
  const r = foldIds(p, fold.map(x => x.id), cur.id, by, cards);
  return { done: r.done, kept, warns: r.warns };
}

export function afterVersionStatus(p, id, before, by) {
  const res = { folded: [], closed: [], revived: [], warns: [], alt: '' };
  if (!isUser(by)) return res;
  const v = tryReadCard(p, id);
  if (!v || v.type !== 'V' || v.fields.状态 === before) return res;
  const s = v.fields.状态;

  if ((s === '当前' || s === '定稿') && altOf(v)) {
    const cards = listCards(p);
    const rest = cards.filter(c => c.type === 'V' && c.id !== id && altOf(c) === altOf(v) && (c.fields.线 || '') === (v.fields.线 || '') && ['待审', '当前'].includes(c.fields.状态));
    for (const c of rest) {
      const r = updateCard(p, c.id, { fields: { 状态: '过版' }, note: `被 ${id} 替代（备选「${altOf(v)}」里你选了 ${id}）` }, USER);
      res.warns.push(...r.warnings); if (r.card.fields.状态 === '过版') res.folded.push(c.id);
    }
    if (rest.length) res.alt = altOf(v);
  }
  if (v.fields.阶段 === '方向稿') return res;
  if (s === '当前' || s === '定稿') {
    const cards = listCards(p);
    const me = cards.find(c => c.id === id);
    const reqs = pendingReqs(cards, me);
    const older = chainBefore(cards, me).filter(c => ['待审', '当前'].includes(c.fields.状态));

    const { fold } = foldable(cards, { by: USER, only: me });
    const ids = new Set(fold.map(x => x.id));
    const r = foldIds(p, older.filter(c => ids.has(c.id) && !res.folded.includes(c.id)).map(c => c.id), id, USER, cards);
    res.folded.push(...r.done); res.warns.push(...r.warns);
    for (const rid of reqs) {
      const u = updateCard(p, rid, { fields: { 状态: '完成' }, note: `随 ${id} 一起验收（你把 ${id} 设为${s}）` }, USER);
      res.warns.push(...u.warnings); if (u.card.fields.状态 === '完成') res.closed.push(rid);
    }
  } else if (s === '废弃') {
    const cards = listCards(p).filter(c => c.type === 'V' && c.fields.状态 === '过版');

    for (const c of cards) {
      const all = [...(getSection(c.body, '记录') || '').matchAll(/状态：(待审|当前)→过版\n-[^\n]*? 被 (V\d+) 替代/g)];
      const m = all[all.length - 1];
      if (!m || m[2] !== id) continue;
      const u = updateCard(p, c.id, { fields: { 状态: m[1] }, note: `${id} 你废弃了，回到「${m[1]}」` }, USER);
      res.warns.push(...u.warnings); if (u.card.fields.状态 === m[1]) res.revived.push(c.id);
    }
  }
  return res;
}

export function statusInfo(r) {
  const bits = [];
  if (r.folded.length) bits.push(r.alt ? `备选「${r.alt}」里没选的和同工程的旧版本 ${r.folded.join('、')} 收为历史（过版）` : `同工程的旧版本 ${r.folded.join('、')} 收为历史（过版）`);
  if (r.closed.length) bits.push(`需求 ${r.closed.join('、')} 跟着标完成`);
  if (r.revived.length) bits.push(`被它替下的 ${r.revived.join('、')} 回来了`);
  return bits.join('；');
}

export function foldPlan(p) { return foldPreview(listCards(p)); }

export function foldApply(p, { versions = [], reqs = [] } = {}, by = USER) {
  const cards = listCards(p);
  const plan = foldPreview(cards);
  const okV = new Map(plan.groups.flatMap(g => g.版本).map(x => [x.id, x]));
  const okR = new Map(plan.reqs.map(x => [x.id, x]));
  const res = { versions: [], reqs: [], skipped: [], warns: [] };
  const lockedV = new Set(cards.filter(c => arr(c.fields.用户改过).includes('状态')).map(c => c.id));
  for (const id of arr(versions)) {
    const x = okV.get(id); if (!x || (!isUser(by) && lockedV.has(id))) { res.skipped.push(id); continue; }
    const r = foldIds(p, [id], x.替代.join('、'), by, cards); res.versions.push(...r.done); res.warns.push(...r.warns);
  }
  for (const id of arr(reqs)) {
    const x = okR.get(id); if (!x) { res.skipped.push(id); continue; }
    const u = updateCard(p, id, { fields: { 状态: '完成' }, note: `收起历史版本时一起标完成（${x.随} 你已经认可过）` }, by);
    res.warns.push(...u.warnings); if (u.card.fields.状态 === '完成') res.reqs.push(id);
  }
  return res;
}
