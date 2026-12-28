const flat = v => Array.isArray(v) ? v.join('、') : String(v ?? '');
const list = v => (Array.isArray(v) ? v : String(v ?? '').split(/[,，、;；\n]/)).map(s => String(s).trim()).filter(Boolean);
const cardId = v => String(v ?? '').trim().toUpperCase();
const num = id => Number(String(id).replace(/\D/g, '')) || 0;
const OPEN = ['待做', '在做', '待审'];
const shotKey = s => { const m = /^s(?:c)?0*(\d+)$/i.exec(s); return m ? Number(m[1]) : 1e6; };
export const shotLabel = s => { const m = /^s(?:c)?0*(\d+)$/i.exec(s); return m ? 'sc' + String(m[1]).padStart(2, '0') : s; };

export const CATS = [
  { key: 'rhythm', label: '整体节奏', re: /节奏|串片|时点|剪辑样片|总时长|切点/ },
  { key: 'audio', label: '配音配乐', re: /配音|配乐|旁白|音乐|音效|VO\d|混音|语气|语速/i },
  { key: 'transition', label: '转场', re: /转场/ },
  { key: 'char', label: '角色动画', re: /spine|骨骼|骨链|呼吸|飘动|摆动|角色|四肢|绑定|网格|mask/i },
  { key: 'scene', label: '三维场景', re: /c4d|三维|投射|相机|场景|3d/i },
  { key: 'ai', label: 'AI 生成', re: /minimax|libtv|抽卡|生图|ai生成|\bai\b|即梦|可灵|runway/i },
  { key: 'ref', label: '分镜资料', re: /分镜|资料|会议|纪要|质量描述|对标/ },
  { key: 'fx', label: 'AE 合成特效', re: /./ },
];
const catOf = text => CATS.find(c => c.re.test(text)) || CATS.at(-1);
const catLabel = key => CATS.find(c => c.key === key)?.label || key;

export function buildBoard(cards, opt = {}) {
  const { indexShots } = opt;
  const R = cards.filter(c => c.type === 'R');
  const V = cards.filter(c => c.type === 'V');
  const L = new Map(cards.filter(c => c.type === 'L').map(c => [c.id, c]));
  const byId = new Map(R.map(r => [r.id, r]));

  const shotsOf = new Map();
  if (indexShots) { const ix = indexShots(cards); for (const r of R) shotsOf.set(r.id, ix.requirementShots.get(r.id) || []); }
  else for (const r of R) {
    let cur = r, seen = new Set(), s = [];
    while (cur && !seen.has(cur.id)) { s = list(cur.fields.镜头).map(x => x.toLowerCase()); if (s.length) break; seen.add(cur.id); cur = byId.get(cardId(cur.fields.上级)); }
    shotsOf.set(r.id, s);
  }

  const shotRoot = new Map();
  for (const r of R) { const s = list(r.fields.镜头); if (s.length === 1 && !r.fields.上级 && !cardId(r.fields.线) && r.fields.状态 !== '作废') shotRoot.set(s[0].toLowerCase(), r); }
  const rootIds = new Set([...shotRoot.values()].map(r => r.id));

  const versionsOf = new Map();
  for (const v of V) for (const id of list(v.fields.解决).map(cardId)) { if (!versionsOf.has(id)) versionsOf.set(id, []); versionsOf.get(id).push(v); }

  const lineReqs = new Map();
  for (const r of R) { const l = cardId(r.fields.线); if (l) { if (!lineReqs.has(l)) lineReqs.set(l, []); lineReqs.get(l).push(r); } }
  const broad = id => {
    const line = L.get(id); const shots = list(line?.fields.镜头);
    return /AE|整体|整理|修复|分镜|资料/i.test(flat(line?.fields.名称)) || shots.length > 4;
  };

  const topOf = r => { let cur = r, seen = new Set(); while (cur && !seen.has(cur.id)) { seen.add(cur.id); const up = byId.get(cardId(cur.fields.上级)); if (!up || rootIds.has(up.id) || up.fields.状态 === '作废') return cur; cur = up; } return cur; };
  const groups = new Map();
  for (const r of R) {
    if (rootIds.has(r.id) || r.fields.状态 === '作废') continue;
    const top = topOf(r);
    const line = cardId(top.fields.线);
    const shots = shotsOf.get(top.id) || [];
    const key = line && !broad(line) ? `L:${line}|${shots.join(',')}` : `R:${top.id}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }

  const byObj = new Map();
  for (const [key, rs] of [...groups]) {
    if (!key.startsWith('R:')) continue;
    const head = rs[0]; const obj = flat(head.fields.对象).trim();
    if (!obj) continue;
    const k = obj + '|' + (shotsOf.get(head.id) || []).join(',');
    if (byObj.has(k)) { groups.get(byObj.get(k)).push(...rs); groups.delete(key); } else byObj.set(k, key);
  }

  const items = [];
  for (const [key, rs] of groups) {
    rs.sort((a, b) => num(a.id) - num(b.id));
    const head = rs[0];
    const lineId = cardId(head.fields.线); const line = L.get(lineId);
    const shots = [...new Set(rs.flatMap(r => shotsOf.get(r.id) || []))].sort((a, b) => shotKey(a) - shotKey(b) || a.localeCompare(b));
    const text = [flat(line?.fields.名称), ...rs.map(r => flat(r.fields.标题) + ' ' + flat(r.fields.对象))].join(' ');

    let cat = /转场/.test(rs.map(r => flat(r.fields.标题) + flat(r.fields.对象)).join(' ')) ? CATS.find(c => c.key === 'transition') : null;
    if (!cat && line && (!broad(lineId) || /分镜|资料/.test(flat(line.fields.名称)))) cat = catOf(flat(line.fields.名称));
    if (!cat || cat.key === 'fx') cat = catOf(text);
    const vers = [...new Map(rs.flatMap(r => versionsOf.get(r.id) || []).map(v => [v.id, v])).values()].sort((a, b) => num(b.id) - num(a.id));
    const live = vers.find(v => !['过版', '废弃'].includes(flat(v.fields.状态))) || vers[0] || null;
    const st = rs.map(r => flat(r.fields.状态));
    const status = st.includes('在做') ? '在做' : st.includes('待审') ? '待审' : st.includes('待做') ? '待做' : '完成';
    const clean = s => s.replace(/^T\d+\s*/, '').replace(/^M\d+\s*/, '');
    const title = key.startsWith('L:') && rs.length > 1 ? flat(line?.fields.名称) : (flat(head.fields.对象) || clean(flat(head.fields.标题)));
    items.push({
      id: key, title, cat: cat.key, status, shots, line: lineId || null, lineName: flat(line?.fields.名称) || null,
      reqs: rs.map(r => ({ id: r.id, title: flat(r.fields.标题), status: flat(r.fields.状态), source: flat(r.fields.来源), object: flat(r.fields.对象), parent: cardId(r.fields.上级) || null, time: flat(r.fields.更新 || r.fields.创建) })),
      versions: vers.map(v => ({ id: v.id, title: flat(v.fields.标题), status: flat(v.fields.状态), time: flat(v.fields.创建), preview: !!flat(v.fields.预览 || v.fields.小样), worker: flat(v.fields.执行人),
        part: flat(v.fields.部件), approved: flat(v.fields.状态) === '定稿' || opt.reviewOf?.(v) === '认可', live: opt.live ? opt.live.has(v.id) : null })),
      latest: live ? { id: live.id, status: flat(live.fields.状态) } : null,
      updated: Math.max(0, ...rs.map(r => r.mtime || 0), ...vers.map(v => v.mtime || 0)),
    });
  }

  const allShots = [...new Set([...shotRoot.keys(), ...items.flatMap(i => i.shots)])].sort((a, b) => shotKey(a) - shotKey(b) || a.localeCompare(b));
  const col = new Map(allShots.map((s, i) => [s, i]));
  const shotCols = allShots.map(s => { const r = shotRoot.get(s); return { shot: s, label: shotLabel(s), title: r ? flat(r.fields.标题).replace(/^S\d+\s*/i, '') : '', req: r?.id || null, status: r ? flat(r.fields.状态) : '' }; });

  const top = [], bottom = [], spans = [], transitions = [], cells = new Map(allShots.map(s => [s, []]));
  for (const it of items) {
    if (it.cat === 'audio') { bottom.push(it); continue; }
    if (!it.shots.length) { top.push(it); continue; }
    const idx = it.shots.map(s => col.get(s)).sort((a, b) => a - b);
    const a = idx[0], b = idx.at(-1);
    if (it.cat === 'transition' && b - a === 1) { it.at = a; transitions.push(it); continue; }
    if (a === b) { cells.get(allShots[a]).push(it); continue; }
    it.from = a; it.to = b; spans.push(it);
  }
  const order = it => [OPEN.indexOf(it.status) === -1 ? 9 : OPEN.indexOf(it.status), -it.updated];
  const sortItems = arr => arr.sort((x, y) => { const [a1, a2] = order(x), [b1, b2] = order(y); return a1 - b1 || a2 - b2; });

  const blocks = new Map();
  for (const it of spans) { const k = it.from + '-' + it.to; if (!blocks.has(k)) blocks.set(k, { from: it.from, to: it.to, items: [] }); blocks.get(k).items.push(it); }
  const rows = [];
  for (const bl of [...blocks.values()].sort((x, y) => (y.to - y.from) - (x.to - x.from) || x.from - y.from)) {
    sortItems(bl.items);
    let row = rows.find(r => r.every(o => o.to < bl.from || o.from > bl.to));
    if (!row) rows.push(row = []);
    row.push(bl);
  }
  const catOrder = CATS.map(c => c.key);
  const shotsOut = shotCols.map(c => {
    const its = cells.get(c.shot);
    const cats = [...new Set(its.map(i => i.cat))].sort((a, b) => catOrder.indexOf(a) - catOrder.indexOf(b))
      .map(k => ({ key: k, label: catLabel(k), items: sortItems(its.filter(i => i.cat === k)) }));
    return { ...c, cats, count: its.length };
  });
  const count = s => items.filter(i => i.status === s).length;
  return {
    shots: shotsOut, top: sortItems(top), bottom: sortItems(bottom),
    spanRows: rows.map(r => r.sort((x, y) => x.from - y.from)), transitions: sortItems(transitions).sort((x, y) => x.at - y.at),
    cats: CATS.map(c => ({ key: c.key, label: c.label })),
    stats: { items: items.length, reqs: R.length, open: items.filter(i => OPEN.includes(i.status)).length, review: count('待审'), working: count('在做'), todo: count('待做'), done: count('完成') },
  };
}
