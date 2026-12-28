import path from 'node:path';
import { readCard, setToolCard, updateCard } from './store.mjs';
import { logEvent } from './history.mjs';
import { now, splitList, withLock } from './util.mjs';
import { PRODUCTION_DONE, FB_TID, OPEN_R, isUser, parseCriteria } from './schema.mjs';
import { getSection } from './fm.mjs';
import { readRound, setProductionTodo } from './feedback.mjs';

export const CLIENT_EVENTS = ['已发甲方', '甲方过了', '甲方要求修改'];

export function clientEvents(card) {
  try { const events = JSON.parse(card?.fields.甲方事件 || '[]'); return Array.isArray(events) ? events : []; }
  catch { return []; }
}

const requirementId = /^R\d{3,}$/;
const versionLinks = card => new Set([].concat(card.fields.解决 || []).map(id => String(id).toUpperCase()));

export function approvedClientItems(card, criteria, scope) {
  const clientItems = criteria.filter(item => item.判 === '甲方');
  const links = versionLinks(card);
  const requirements = item => item.要求.toUpperCase().match(/\bR\d{3,}\b/g) || [];
  const numbers = new Set();
  for (const id of scope) {
    if (id === '整版') {
      for (const item of clientItems) numbers.add(item.n);
    } else if (/^\d+$/.test(id) && clientItems.some(item => item.n === Number(id))) {
      numbers.add(Number(id));
    } else if (requirementId.test(id) && links.has(id)) {
      const specific = clientItems.filter(item => requirements(item).includes(id));
      const matches = specific.length ? specific : clientItems.filter(item => requirements(item).length === 0);
      for (const item of matches) numbers.add(item.n);
    }
  }
  return numbers;
}

export function productionLock(p, change) {
  return withLock(path.join(p.state, '制作关单.lock'), change);
}

export function changeRequirement(p, id, version, close, by) {
  const r = readCard(p, id);
  if (r.type !== 'R') return false;
  const eligible = close ? OPEN_R.includes(r.fields.状态)
    : r.fields.状态 === PRODUCTION_DONE && r.fields.制作版本 === version;
  if (!eligible) return false;
  const 状态 = close ? PRODUCTION_DONE : '在做';
  const result = updateCard(p, r.id, { fields: { 状态, 制作版本: close ? version : '' }, note: `${version} ${close ? '制作关单' : '按甲方反馈重开'}` }, by);
  return result.card.fields.状态 === 状态;
}

export function recordClientEvent(p, vid, kind, input, by) {
  if (!by || !CLIENT_EVENTS.includes(kind)) throw new Error(`事件只能是 ${CLIENT_EVENTS.join(' / ')}，并写明记录人`);
  const text = String(input.原话 || '').trim();
  const scope = [...new Set(splitList(input.范围).map(x => x.toUpperCase()))];
  const reference = String(input.来源 || '').trim();
  if (!text || !scope.length || (!isUser(by) && !reference)) throw new Error('请写甲方原话、明确范围和消息来源');
  const date = String(input.时间 || '').trim() || now();
  if (!Number.isFinite(Date.parse(date))) throw new Error('事件时间无效');
  return productionLock(p, () => {
    const card = readCard(p, String(vid).toUpperCase());
    if (card.type !== 'V') throw new Error('甲方事件必须挂在版本上');
    const w = card.fields.工作包 ? readCard(p, card.fields.工作包) : null;
    const criteria = w ? parseCriteria(getSection(w.body, '完成标准')) : [];
    const links = versionLinks(card);
    if (kind === '甲方过了' && !approvedClientItems(card, criteria, scope).size) {
      throw new Error(`${card.id} 的通过范围（${scope.join('、')}）没有匹配到由甲方判定的完成标准项`);
    }
    for (const id of scope) {
      if (id === '整版' && kind !== '甲方要求修改' && scope.length === 1) continue;
      if (/^\d+$/.test(id) && kind !== '甲方要求修改' && criteria.some(c => c.n === Number(id) && c.判 === '甲方')) continue;
      if (!links.has(id) || !(requirementId.test(id) || FB_TID.test(id))) throw new Error(`${id} 不在 ${card.id} 的可记录范围内`);
      if (FB_TID.test(id)) {
        if (!readRound(p, id.split('-')[0]).待办.some(t => t.id === id)) throw new Error(`找不到 ${id}`);
      } else readCard(p, id);
    }
    const events = clientEvents(card);
    let event = events.find(e => e.kind === kind && e.text === text && e.ref === reference && JSON.stringify(e.scope) === JSON.stringify(scope) && (!input.时间 || e.time === date));
    if (!event) {
      event = { id: `C${events.length + 1}`, kind, text, scope, ref: reference, time: date, by };
      setToolCard(p, card.id, { fields: { 甲方事件: JSON.stringify([...events, event]) } });
      logEvent(p, { 动作: '甲方事件', 版本: card.id, 事件: event.id, 类型: kind, 范围: scope, by });
    }
    if (kind === '甲方要求修改') {
      const reopened = scope.map(id => FB_TID.test(id) ? setProductionTodo(p, id, card.id, false) : changeRequirement(p, id, card.id, false, '工具'));
      if (reopened.some(Boolean) && w?.fields.状态 === PRODUCTION_DONE && w.fields.制作版本 === card.id) {
        updateCard(p, w.id, { fields: { 状态: '进行中', 制作版本: '', 甲方返工版本: card.id }, note: `${card.id} 甲方要求修改：${scope.join('、')}` }, '工具');
      }
    }
    return event;
  });
}
