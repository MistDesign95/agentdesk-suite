import { DEAD_V, cardVisible } from './schema.mjs';
import { superseded as supersededOf } from './chain.mjs';

const ID_COLL = new Intl.Collator('en', { numeric: true });

export const SIZE = {
  R: [232, 86], D: [232, 66], W: [252, 104], V: [252, 214], Vdead: [252, 64], C: [232, 66], A: [232, 66],
};
const COL_R = 24, COL_W = 280, COL_V = 556, STEP_V = 284, HEAD = 56, PAD = 24, GAP = 14, LANE_GAP = 40;
export const CAP_HEAD = 40;
const CAP_PER_ROW = 4;

const capRank = c => (c.fields.状态 !== '未确认' ? 2 : c.fields.提醒 === '是' ? 0 : 1);
const capOrder = (a, b) => capRank(a) - capRank(b) || ID_COLL.compare(a.id, b.id);

function avoidOverlap(local) {
  const M = 6;
  const hit = (a, b) => a.x < b.x + b.w + M && b.x < a.x + a.w + M && a.y < b.y + b.h + M && b.y < a.y + a.h + M;
  const placed = local.filter(n => n.pinned);
  if (!placed.length) return;
  for (const n of local.filter(n => !n.pinned).sort((a, b) => a.x - b.x || a.y - b.y)) {
    for (let guard = 0; guard < 500; guard++) {
      const o = placed.find(p => hit(n, p)); if (!o) break;
      n.y = o.y + o.h + GAP;
    }
    placed.push(n);
  }
}

export function layout(cards, pinned = {}, opts = {}) {
  const { showDead = true, showDone = false, showVoid = false, collapsed = {} } = opts;
  const lines = cards.filter(c => c.type === 'L').sort((a, b) => ID_COLL.compare(a.id, b.id));
  const lineIds = new Set(lines.map(l => l.id));
  const laneOf = c => {
    const l = c.fields.线;
    if (c.type === 'D' && (l === '全局' || !l)) return '全局';
    return lineIds.has(l) ? l : '';
  };
  const superseded = showDead ? null : supersededOf(cards);
  const visible = c => c.type !== 'H' && c.type !== 'L' && cardVisible(c, { showDead, showDone, showVoid, superseded });
  const shown = cards.filter(c => c.type !== 'L' && c.type !== 'H' && visible(c));
  const laneKeys = [];
  if (shown.some(c => laneOf(c) === '全局')) laneKeys.push('全局');
  for (const l of lines) laneKeys.push(l.id);
  if (shown.some(c => laneOf(c) === '')) laneKeys.push('');

  const lanes = []; const nodes = []; const edges = [];
  let y = 0; let maxW = 960;
  for (const key of laneKeys) {
    const line = lines.find(l => l.id === key);
    const name = key === '全局' ? '全局' : key === '' ? '未归线' : `${key} ${line.fields.名称}`;
    const lane = { id: key || '_', key, name, x: 0, y, w: 0, h: 0, status: line ? line.fields.状态 : '' };
    const inLane = shown.filter(c => laneOf(c) === key);
    const local = [];
    const place = (c, x, yy, kind) => {
      const [w, h] = SIZE[kind];
      const pin = pinned[c.id];
      if (pin && pin.lane === lane.id) local.push({ c, x: pin.dx, y: pin.dy, w, h, kind, pinned: true });
      else local.push({ c, x, y: yy, w, h, kind, pinned: false });
    };
    if (collapsed[lane.id]) {
      lane.h = HEAD; lane.collapsed = true; lane.hiddenCount = inLane.length;
      lanes.push(lane); y += HEAD + LANE_GAP; continue;
    }

    if (key === '全局') {
      let gx = COL_R;
      for (const c of inLane) { place(c, gx, HEAD, c.type === 'D' ? 'D' : c.type); gx += SIZE.D[0] + GAP; }
      avoidOverlap(local);
      let right = gx; let bottom = HEAD + SIZE.D[1] + GAP;
      for (const n of local) { right = Math.max(right, n.x + n.w + PAD); bottom = Math.max(bottom, n.y + n.h + GAP); }
      lane.h = bottom + PAD - GAP; lane.w = right; maxW = Math.max(maxW, right);
      for (const n of local) nodes.push({ id: n.c.id, lane: lane.id, x: n.x, y: lane.y + n.y, dx: n.x, dy: n.y, w: n.w, h: n.h, kind: n.kind, pinned: n.pinned });
      lanes.push(lane); y += lane.h + LANE_GAP; continue;
    }

    let cy = HEAD;
    const leftCol = [...inLane.filter(c => c.type === 'R'), ...inLane.filter(c => c.type === 'D'), ...inLane.filter(c => c.type === 'A')];
    for (const c of leftCol) { const k = c.type; if (!pinned[c.id] || pinned[c.id].lane !== lane.id) { place(c, COL_R, cy, k); cy += SIZE[k][1] + GAP; } else place(c, 0, 0, k); }
    let bottom = cy;

    cy = HEAD;
    for (const c of inLane.filter(c => c.type === 'W')) { if (!pinned[c.id] || pinned[c.id].lane !== lane.id) { place(c, COL_W, cy, 'W'); cy += SIZE.W[1] + GAP; } else place(c, 0, 0, 'W'); }
    bottom = Math.max(bottom, cy);

    const vs = inLane.filter(c => c.type === 'V');
    const vid = new Set(vs.map(v => v.id));
    const kids = new Map();
    const roots = [];
    for (const v of vs) {
      const par = v.fields.基于 && vid.has(v.fields.基于) ? v.fields.基于 : null;
      if (par) { if (!kids.has(par)) kids.set(par, []); kids.get(par).push(v); } else roots.push(v);
    }
    const byNum = (a, b) => ID_COLL.compare(a.id, b.id);
    roots.sort(byNum); for (const k of kids.values()) k.sort(byNum);
    const rows = [];
    const seen = new Set();
    const dfs = (v, depth, row) => {
      if (seen.has(v.id)) return; seen.add(v.id);
      (rows[row] ||= []).push({ v, depth });
      const ch = kids.get(v.id) || [];
      ch.forEach((c, i) => dfs(c, depth + 1, i === 0 ? row : rows.length));
    };
    for (const r of roots) dfs(r, 0, rows.length);
    let ry = HEAD;
    for (const row of rows) {
      let rh = 0;
      for (const { v, depth } of row) {
        const kind = DEAD_V.includes(v.fields.状态) ? 'Vdead' : 'V';
        place(v, COL_V + depth * STEP_V, ry, kind);
        rh = Math.max(rh, SIZE[kind][1]);
      }
      ry += rh + GAP;
    }
    bottom = Math.max(bottom, ry);

    const cs = inLane.filter(c => c.type === 'C').sort(capOrder);
    if (cs.length) {
      const open = cs.filter(c => c.fields.状态 === '未确认');
      const folded = !!collapsed[`cap:${lane.id}`];
      const capY = bottom + 10;

      const warn = open.filter(c => c.fields.提醒 === '是');
      lane.cap = { y: capY, folded, n: cs.length, open: open.map(c => c.id), warn: warn.length, bulk: open.filter(c => c.fields.提醒 !== '是').map(c => c.id) };
      if (folded) bottom = capY + CAP_HEAD;
      else {
        let cx = COL_R; let cyCur = capY + CAP_HEAD; let rowMax = cyCur; let i = 0;
        for (const c of cs) {
          if (pinned[c.id] && pinned[c.id].lane === lane.id) { place(c, 0, 0, 'C'); continue; }
          if (i && i % CAP_PER_ROW === 0) { cyCur += SIZE.C[1] + GAP; cx = COL_R; }
          place(c, cx, cyCur, 'C'); cx += SIZE.C[0] + GAP; rowMax = cyCur + SIZE.C[1]; i++;
        }
        bottom = Math.max(bottom, rowMax + GAP);
      }
    }
    avoidOverlap(local);

    let right = COL_V + STEP_V;
    for (const n of local) { right = Math.max(right, n.x + n.w + PAD); bottom = Math.max(bottom, n.y + n.h + GAP); }
    lane.h = Math.max(bottom + PAD - GAP, HEAD + 90);
    lane.w = right;
    maxW = Math.max(maxW, right);
    for (const n of local) nodes.push({ id: n.c.id, lane: lane.id, x: n.x, y: lane.y + n.y, dx: n.x, dy: n.y, w: n.w, h: n.h, kind: n.kind, pinned: n.pinned });
    lanes.push(lane);
    y += lane.h + LANE_GAP;
  }
  for (const l of lanes) l.w = maxW;
  const ids = new Set(nodes.map(n => n.id));
  for (const c of shown) if (c.type === 'V' && c.fields.基于 && ids.has(c.fields.基于) && ids.has(c.id)) edges.push({ from: c.fields.基于, to: c.id, kind: '基于' });
  return { lanes, nodes, edges, width: maxW, height: y };
}

const COLOR = { 待审: '3', 当前: '5', 定稿: '4', 废弃: '1', 在做: '5', 进行中: '5' };

export function toJsonCanvas(cards, lay) {
  const byId = Object.fromEntries(cards.map(c => [c.id, c]));
  const nodes = [];
  for (const l of lay.lanes) nodes.push({ id: `lane-${l.id}`, type: 'group', label: l.name, x: l.x, y: l.y, width: l.w, height: l.h });
  for (const n of lay.nodes) {
    const c = byId[n.id];
    const node = { id: n.id, type: 'file', file: `卡/${n.id}.md`, x: n.x, y: n.y, width: n.w, height: n.h, 'hub-lane': n.lane, 'hub-dx': n.dx, 'hub-dy': n.dy };
    if (n.pinned) node['hub-pinned'] = true;
    const col = COLOR[c?.fields?.状态] || (c?.fields?.提醒 === '是' ? '2' : null);
    if (col) node.color = col;
    nodes.push(node);
  }
  const edges = lay.edges.map(e => ({ id: `e-${e.from}-${e.to}`, fromNode: e.from, toNode: e.to, fromSide: 'right', toSide: 'left', label: '' }));
  return { nodes, edges };
}

export function pinnedFromCanvas(canvas) {
  const out = {};
  for (const n of (canvas && canvas.nodes) || []) if (n['hub-pinned']) out[n.id] = { lane: n['hub-lane'], dx: n['hub-dx'], dy: n['hub-dy'] };
  return out;
}
