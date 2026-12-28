import { TYPES, cardVisible } from './schema.mjs';
import { superseded as supersededOf } from './chain.mjs';
const ZH = new Intl.Collator('zh-Hans-CN', { numeric: true });

export const TABLE_TYPES = ['R', 'V', 'W', 'D', 'C', 'A', 'H'];
export const DEFAULT_TYPES = ['R', 'V', 'W', 'D', 'C', 'A'];
const ORDER = { R: 0, D: 1, A: 2, W: 3, V: 4, C: 5, H: 6 };
export const COLUMNS = ['编号', '预览', '标题', '类型', '线', '状态', '谁', '关联', '软件', '文件', '创建', '更新'];
export const FIXED_COLS = ['编号', '标题'];
export const DEFAULT_COLS = ['编号', '预览', '标题', '类型', '线', '状态', '谁', '关联', '更新'];
export const GROUPS = ['线', '类型', '状态', '谁', '不分组'];

export const EDITABLE = {
  R: ['标题', '线', '状态', '谁'], V: ['标题', '线', '状态', '谁'], W: ['标题', '线', '状态', '谁'],
  D: ['标题', '线', '状态'], C: ['标题', '线', '状态'], A: ['标题', '线', '状态'], H: ['标题'],
};
export const whoField = c => (c.type === 'W' ? '接手' : '执行人');

const A = v => (Array.isArray(v) ? v : v ? [v] : []);
const num = id => parseInt(String(id).replace(/\D/g, ''), 10) || 0;

export function visibleCard(c, opts = {}) { return cardVisible(c, opts); }

export function laneKey(c, lineIds) {
  const l = c.fields?.线;
  if (c.type === 'D' && (l === '全局' || !l)) return '全局';
  return lineIds.has(l) ? l : '';
}

export function cellText(c, k, lineName = id => id) {
  const f = c.fields || {};
  switch (k) {
    case '编号': return c.id;
    case '标题': return f.标题 || f.名称 || '';
    case '类型': return TYPES[c.type]?.name || c.type;
    case '线': return f.线 === '全局' || (c.type === 'D' && !f.线) ? '全局' : f.线 ? `${f.线} ${lineName(f.线)}` : '未归线';
    case '状态': return f.状态 || '';
    case '谁': return f[whoField(c)] || '';
    case '关联': return [f.基于 ? `基于 ${f.基于}` : '', A(f.解决).length ? `解决 ${A(f.解决).join(' ')}` : '', A(f.范围).length ? `范围 ${A(f.范围).join(' ')}` : '', f.工作包 ? `工作包 ${f.工作包}` : ''].filter(Boolean).join('；');
    case '软件': return A(f.软件).join(' ');
    case '文件': return A(f.文件).join('、');
    case '创建': return f.创建 || '';
    case '更新': return f.更新 || '';
    default: return '';
  }
}

export function tableRows(cards, { types = DEFAULT_TYPES, q = '', showDead = true, showDone = false, showVoid = false, sort = null } = {}) {
  const lines = cards.filter(c => c.type === 'L');
  const lineName = id => lines.find(l => l.id === id)?.fields.名称 || id;
  const words = String(q || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  const superseded = showDead ? null : supersededOf(cards);
  let rows = cards.filter(c => types.includes(c.type) && visibleCard(c, { showDead, showDone, showVoid, superseded }));
  if (words.length) {
    rows = rows.filter(c => {
      const hay = [c.id, ...['标题', '线', '状态', '谁', '关联', '软件', '文件'].map(k => cellText(c, k, lineName))].join(' ').toLowerCase();
      return words.every(w => hay.includes(w));
    });
  }
  const base = (a, b) => (ORDER[a.type] - ORDER[b.type]) || (num(a.id) - num(b.id));
  if (sort && sort.k && COLUMNS.includes(sort.k) && sort.k !== '预览') {
    const dir = sort.dir === 'desc' ? -1 : 1;
    const key = c => (sort.k === '编号' ? `${ORDER[c.type]}-${String(num(c.id)).padStart(6, '0')}` : cellText(c, sort.k, lineName));
    rows.sort((a, b) => {
      const va = key(a), vb = key(b);
      if (!va !== !vb) return va ? -1 : 1;
      return (ZH.compare(String(va), String(vb)) * dir) || base(a, b);
    });
  } else rows.sort(base);
  return rows;
}

export function groupRows(rows, by, cards, { keepEmpty = false } = {}) {
  if (!by || by === '不分组') return [{ key: null, name: '', rows }];
  const lines = cards.filter(c => c.type === 'L').sort((a, b) => num(a.id) - num(b.id));
  if (by === '线') {
    const ids = new Set(lines.map(l => l.id));
    const out = [{ key: '全局', name: '全局', rows: [] }, ...lines.map(l => ({ key: l.id, name: `${l.id} ${l.fields.名称}`, line: l, rows: [] })), { key: '', name: '未归线', rows: [] }];
    const at = Object.fromEntries(out.map(g => [g.key, g]));
    for (const c of rows) at[laneKey(c, ids)].rows.push(c);
    return out.filter(g => g.rows.length || (keepEmpty && g.line));
  }
  if (by === '类型') {
    return Object.keys(ORDER).sort((a, b) => ORDER[a] - ORDER[b]).map(t => ({ key: t, name: TYPES[t]?.name || t, rows: rows.filter(c => c.type === t) })).filter(g => g.rows.length);
  }
  const keyOf = by === '状态' ? c => c.fields?.状态 || '' : c => c.fields?.[whoField(c)] || '';
  const order = by === '状态' ? [...new Set(Object.values(TYPES).flatMap(t => t.statuses))] : [];
  const seen = [];
  for (const c of rows) { const k = keyOf(c); if (!seen.includes(k)) seen.push(k); }
  seen.sort((a, b) => {
    if (!a !== !b) return a ? -1 : 1;
    const ia = order.indexOf(a), ib = order.indexOf(b);
    if (ia !== ib) return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib);
    return a === '用户' ? -1 : b === '用户' ? 1 : a.localeCompare(b, 'zh-Hans-CN');
  });
  return seen.map(k => ({ key: k, name: k ? (k === '用户' ? '你' : k) : (by === '状态' ? '没有状态' : '还没定'), rows: rows.filter(c => keyOf(c) === k) }));
}

export function toCSV(rows, cols, cards) {
  const lines = cards.filter(c => c.type === 'L');
  const lineName = id => lines.find(l => l.id === id)?.fields.名称 || id;
  const cs = cols.filter(k => k !== '预览');
  const esc = v => { const s = String(v ?? ''); return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  return [cs.join(','), ...rows.map(c => cs.map(k => esc(cellText(c, k, lineName))).join(','))].join('\r\n') + '\r\n';
}
