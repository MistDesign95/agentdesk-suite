import { esc } from './md.js';
import { layout, saveLayout, splitter, fullscreen } from './layout.js';

const F = {
  g: null,
  hooks: {},
  switchFn: null,
  onBackChat: null,
  data: null,
  err: '',
  loading: false,
  sel: null,
  q: '',
  shot: '',
  sw: 'all',
  onlyLinked: true,
  autoExpandedIso: false,
  qFocused: '',
};

const NODE_W = 256;
const NODE_H = 104;
const COL_GAP = 108;
const ROW_GAP = 22;
const CLUSTER_PAD_X = 20;
const CLUSTER_PAD_Y = 24;
const CLUSTER_GAP_Y = 38;
const ZMIN = 0.2;
const ZMAX = 2.0;

const $ = s => document.querySelector(s);
const h = (tag, attrs = {}, html = '') => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith('on')) e[k] = v;
    else if (v !== false && v != null) e.setAttribute(k, v === true ? '' : v);
  }
  if (html) e.innerHTML = html;
  return e;
};
const lower = s => String(s || '').toLowerCase();
const shotNum = s => { const m = /^s(?:c)?0*(\d+)$/i.exec(s); return m ? Number(m[1]) : 1e6; };
const shotSort = (a, b) => shotNum(a) - shotNum(b) || a.localeCompare(b);

function swCategory(n) {
  const raw = (n.software || []).join(' ') + ' ' + n.key;
  if (/\bae\b|after\s*effects|\.aepx?$/i.test(raw)) return { key: 'ae', label: 'AE', cls: 'sw-ae', color: '#6c72ff' };
  if (/\bc4d\b|cinema|\.c4d$/i.test(raw)) return { key: 'c4d', label: 'C4D', cls: 'sw-c4d', color: '#f28c38' };
  if (/spine|\.spine$/i.test(raw)) return { key: 'spine', label: 'Spine', cls: 'sw-spine', color: '#2eb67d' };
  if (/minimax|libtv|imagegen|可灵|即梦|抽卡|生成式|runway|comfy|wan/i.test(raw)) return { key: 'ai', label: 'AI生成', cls: 'sw-ai', color: '#d95bb8' };
  if (/\.ps[db]$|photoshop|psd/i.test(raw)) return { key: 'psd', label: 'PSD', cls: 'sw-psd', color: '#3898ec' };
  if (/配音|旁白|音频|audio|混音|vo\d/i.test(raw)) return { key: 'audio', label: '音频', cls: 'sw-audio', color: '#e5a00d' };
  return { key: 'other', label: (n.software?.[0] || n.kind || '其他').replace(/×\d+$/, ''), cls: 'sw-other', color: '#8b95a5' };
}

function shortLabel(key) {
  const parts = String(key || '').split('/').filter(Boolean);
  if (!parts.length) return { name: key || '未命名', parent: '' };
  const last = parts.at(-1);

  const generic = /^(透明序列|返工\d*|render|renders|输出|导出|交付|a\d.*|b\d.*|0\d_.*)$/i.test(last);
  if (generic && parts.length >= 2) {
    return { name: `${parts.at(-2)} / ${last}`, parent: parts.slice(0, -2).join('/') };
  }
  return { name: last, parent: parts.slice(0, -1).join('/') };
}

function ensureDom() {
  if ($('#fgView')) return;
  const view = h('section', { id: 'fgView', class: 'fg-root', hidden: true });
  const anchor = $('#tlView') || $('#chat');
  anchor.after(view);
}

export function attachFlowGraph(g, hooks, { switchEl, onBackChat } = {}) {
  F.hooks = hooks || {};
  F.switchFn = switchEl || F.switchFn;
  F.onBackChat = onBackChat || F.onBackChat;
  ensureDom();
  if (g?.hubBound && F.g?.id === g.id) { F.g = g; return; }
  F.g = g?.hubBound ? g : null;
  F.data = null;
  F.err = '';
  F.sel = null;
  F.q = '';
  F.shot = '';
  F.sw = 'all';
  F.onlyLinked = true;
  F.autoExpandedIso = false;
  F.qFocused = '';
  if (!F.g) $('#fgView').hidden = true;
}

export function setFlowGraphVisible(visible) {
  ensureDom();
  const v = $('#fgView');
  if (!v) return;
  v.hidden = !visible || !F.g;
  if (!v.hidden) {
    if (!F.data && !F.loading) loadFlow();
    else render();
  }
}

let refreshTimer;
export function refreshFlowGraph() {
  if (!F.g) return;
  const v = $('#fgView');
  if (!v || v.hidden) { F.data = null; return; }
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => loadFlow(), 600);
}

async function loadFlow() {
  if (!F.g) return;
  const gid = F.g.id;
  F.loading = true;
  render();
  try {
    const r = await fetch(`/api/groups/${gid}/flow`, { credentials: 'same-origin' }).then(x => x.json());
    if (F.g?.id !== gid) return;
    if (!r.ok) throw new Error(r.error || '读取工程流转失败');
    F.data = r.flow;
    F.err = '';
    const linked = (F.data?.nodes || []).filter(n => (n.from?.length || 0) + (n.to?.length || 0) > 0);
    if (!linked.length && F.onlyLinked && !F.autoExpandedIso) {
      F.onlyLinked = false;
      F.autoExpandedIso = true;
    }
  } catch (e) {
    if (F.g?.id !== gid) return;
    F.data = null;
    F.err = e.message || String(e);
  } finally {
    F.loading = false;
    if (!$('#fgView')?.hidden) render();
  }
}

function hitNode(n, q) {
  if (!q) return true;
  const hay = [
    n.key, ...(n.software || []), ...(n.tools || []), ...(n.skills || []),
    ...(n.shots || []), ...(n.shots || []).map(s => s.replace(/^s/i, 'sc')),
    ...(n.lines || []), ...(n.workers || []), ...(n.scripts || []),
    n.latest?.id, n.latest?.title, ...(n.current || []).map(c => c.id + ' ' + c.title),
    n.method?.text, n.next,
  ].map(lower).join(' ');
  return q.split(/\s+/).every(w => hay.includes(w));
}

function computeLineage(selKey, byKey) {
  const ancestors = new Set();
  const descendants = new Set();
  if (!selKey || !byKey.has(selKey)) return { ancestors, descendants };
  const qUp = [selKey];
  while (qUp.length) {
    const k = qUp.shift();
    for (const e of byKey.get(k)?.from || []) {
      if (byKey.has(e.key) && e.key !== selKey && !ancestors.has(e.key)) {
        ancestors.add(e.key);
        qUp.push(e.key);
      }
    }
  }
  const qDn = [selKey];
  while (qDn.length) {
    const k = qDn.shift();
    for (const e of byKey.get(k)?.to || []) {
      if (byKey.has(e.key) && e.key !== selKey && !descendants.has(e.key)) {
        descendants.add(e.key);
        qDn.push(e.key);
      }
    }
  }
  return { ancestors, descendants };
}

function layoutGraph(visibleNodes) {
  const byKey = new Map(visibleNodes.map(n => [n.key, n]));
  const visSet = new Set(byKey.keys());

  const edges = [];
  const adj = new Map(visibleNodes.map(n => [n.key, new Set()]));
  const outMap = new Map(visibleNodes.map(n => [n.key, []]));
  const inMap = new Map(visibleNodes.map(n => [n.key, []]));

  for (const n of visibleNodes) {
    for (const e of n.to || []) {
      if (!visSet.has(e.key) || e.key === n.key) continue;
      const edge = { from: n.key, to: e.key, via: e.via || '', cyclic: false };
      edges.push(edge);
      adj.get(n.key).add(e.key);
      adj.get(e.key).add(n.key);
      outMap.get(n.key).push(edge);
      inMap.get(e.key).push(edge);
    }
  }

  const seen = new Set();
  const comps = [];
  const isolated = [];
  for (const n of visibleNodes) {
    if (seen.has(n.key)) continue;
    const q = [n.key], members = [];
    seen.add(n.key);
    while (q.length) {
      const k = q.shift();
      members.push(byKey.get(k));
      for (const nb of adj.get(k)) {
        if (!seen.has(nb)) { seen.add(nb); q.push(nb); }
      }
    }
    if (members.length === 1 && outMap.get(members[0].key).length === 0) isolated.push(members[0]);
    else comps.push(members);
  }

  comps.sort((a, b) => {
    const ca = a.some(x => x.current?.length), cb = b.some(x => x.current?.length);
    if (ca !== cb) return cb - ca;
    if (b.length !== a.length) return b.length - a.length;
    return Math.max(...b.map(x => x.updated || 0)) - Math.max(...a.map(x => x.updated || 0));
  });

  const pos = new Map();
  const clusters = [];
  let cursorY = 32;
  let maxRight = 720;

  comps.forEach((members, idx) => {
    const mKeys = new Set(members.map(m => m.key));
    const color = new Map();
    const dagOut = new Map(members.map(m => [m.key, []]));
    const dagIn = new Map(members.map(m => [m.key, []]));

    const ordered = [...members].sort((a, b) => inMap.get(a.key).length - inMap.get(b.key).length || (a.first?.id || '').localeCompare(b.first?.id || ''));
    const dfs = u => {
      color.set(u, 1);
      for (const e of outMap.get(u)) {
        if (!mKeys.has(e.to)) continue;
        const c = color.get(e.to) || 0;
        if (c === 1) {
          e.cyclic = true;
        } else {
          dagOut.get(u).push(e.to);
          dagIn.get(e.to).push(u);
          if (c === 0) dfs(e.to);
        }
      }
      color.set(u, 2);
    };
    for (const m of ordered) if (!color.get(m.key)) dfs(m.key);

    const rank = new Map(members.map(m => [m.key, 0]));
    const indeg = new Map(members.map(m => [m.key, dagIn.get(m.key).length]));
    const q = members.filter(m => indeg.get(m.key) === 0).map(m => m.key);
    while (q.length) {
      const u = q.shift();
      const ru = rank.get(u);
      for (const v of dagOut.get(u)) {
        if (ru + 1 > rank.get(v)) rank.set(v, ru + 1);
        indeg.set(v, indeg.get(v) - 1);
        if (indeg.get(v) === 0) q.push(v);
      }
    }

    const maxRank = Math.max(0, ...rank.values());
    const layers = Array.from({ length: maxRank + 1 }, () => []);
    for (const m of members) layers[rank.get(m.key)].push(m);

    const rowIdx = new Map();
    layers[0].sort((a, b) => (b.current?.length > 0) - (a.current?.length > 0) || (b.updated || 0) - (a.updated || 0));
    layers[0].forEach((m, i) => rowIdx.set(m.key, i));
    for (let r = 1; r < layers.length; r++) {
      layers[r].sort((a, b) => {
        const avg = k => {
          const ps = dagIn.get(k);
          if (!ps.length) return 999;
          return ps.reduce((s, p) => s + (rowIdx.get(p) ?? 0), 0) / ps.length;
        };
        return avg(a.key) - avg(b.key) || (b.updated || 0) - (a.updated || 0);
      });
      layers[r].forEach((m, i) => rowIdx.set(m.key, i));
    }

    const maxRows = Math.max(...layers.map(l => l.length));
    const innerW = layers.length * NODE_W + Math.max(0, layers.length - 1) * COL_GAP;
    const innerH = maxRows * NODE_H + Math.max(0, maxRows - 1) * ROW_GAP;
    const cX = 28;
    const cY = cursorY;
    const cW = innerW + CLUSTER_PAD_X * 2;
    const cH = innerH + CLUSTER_PAD_Y * 2;

    layers.forEach((layer, col) => {
      const colH = layer.length * NODE_H + Math.max(0, layer.length - 1) * ROW_GAP;
      const offsetY = Math.round((innerH - colH) / 2);
      layer.forEach((m, r) => {
        pos.set(m.key, {
          x: cX + CLUSTER_PAD_X + col * (NODE_W + COL_GAP),
          y: cY + CLUSTER_PAD_Y + offsetY + r * (NODE_H + ROW_GAP),
          w: NODE_W,
          h: NODE_H,
        });
      });
    });

    const cEdges = edges.filter(e => mKeys.has(e.from) && mKeys.has(e.to)).length;
    const cShots = [...new Set(members.flatMap(m => m.shots || []))].sort(shotSort);
    const shotHint = cShots.length ? ` · ${cShots.length > 4 ? `${cShots.length} 镜` : cShots.join('、')}` : '';
    clusters.push({
      x: cX, y: cY, w: cW, h: cH, iso: false,
      title: `串联链 #${idx + 1} · ${members.length} 个工程 · ${cEdges} 条流转${shotHint}`,
    });
    maxRight = Math.max(maxRight, cX + cW + 40);
    cursorY += cH + CLUSTER_GAP_Y;
  });

  if (isolated.length) {
    const isoCols = Math.min(5, Math.max(3, Math.floor((Math.max(maxRight, 1100) - 80) / (NODE_W + 24))));
    const isoGapX = 20;
    const isoRows = Math.ceil(isolated.length / isoCols);
    const innerW = Math.min(isolated.length, isoCols) * NODE_W + Math.max(0, Math.min(isolated.length, isoCols) - 1) * isoGapX;
    const innerH = isoRows * NODE_H + Math.max(0, isoRows - 1) * ROW_GAP;
    const cX = 28;
    const cY = cursorY;
    const cW = innerW + CLUSTER_PAD_X * 2;
    const cH = innerH + CLUSTER_PAD_Y * 2;

    isolated.forEach((m, i) => {
      const col = i % isoCols, row = Math.floor(i / isoCols);
      pos.set(m.key, {
        x: cX + CLUSTER_PAD_X + col * (NODE_W + isoGapX),
        y: cY + CLUSTER_PAD_Y + row * (NODE_H + ROW_GAP),
        w: NODE_W,
        h: NODE_H,
      });
    });
    clusters.push({
      x: cX, y: cY, w: cW, h: cH, iso: true,
      title: `独立工程（暂未登记上下游关联 · ${isolated.length} 个）`,
    });
    maxRight = Math.max(maxRight, cX + cW + 40);
    cursorY += cH + 40;
  }

  return { pos, edges, clusters, width: Math.max(maxRight, 720), height: Math.max(cursorY + 32, 420), byKey };
}

async function copyPointer(id, btn) {
  try {
    const r = await fetch(`/api/groups/${F.g.id}/pointer/${id}`, { credentials: 'same-origin' }).then(x => x.json().catch(() => ({ ok: false, error: '接口不可用' })));
    if (!r.ok) throw new Error(r.error || '读取指令失败');
    await navigator.clipboard.writeText(r.text);
    F.hooks.toast?.(`已复制 ${id} 的指令`);
    if (btn) { const old = btn.textContent; btn.textContent = '已复制'; setTimeout(() => { btn.textContent = old; }, 1200); }
  } catch (e) {
    F.hooks.toast?.('复制失败：' + e.message);
  }
}

async function copyText(txt, tip) {
  try {
    await navigator.clipboard.writeText(txt);
    F.hooks.toast?.(tip || '已复制');
  } catch {
    F.hooks.toast?.('复制失败');
  }
}

function render() {
  const root = $('#fgView');
  if (!root || root.hidden) return;
  const focusQ = document.activeElement?.classList.contains('fg-q');
  const qSelStart = focusQ ? document.activeElement.selectionStart : null;
  root.innerHTML = '';

  const allNodes = F.data?.nodes || [];
  const allByKey = new Map(allNodes.map(n => [n.key, n]));
  const totalLinked = allNodes.filter(n => (n.from?.length || 0) + (n.to?.length || 0) > 0).length;
  const totalEdges = allNodes.reduce((s, n) => s + (n.to?.length || 0), 0);
  const allShots = [...new Set(allNodes.flatMap(n => [...(n.shots || []), ...(n.wide || [])]))].sort(shotSort);

  const top = h('div', { class: 'fg-top' });
  if (F.switchFn) top.append(F.switchFn('flow'));
  top.append(h('b', {}, esc(F.g?.name || '')));

  if (F.data) {
    const qIn = h('input', { type: 'search', class: 'fg-q', placeholder: '搜工程名、V号、脚本、技能…', value: F.q });
    qIn.oninput = () => { F.q = qIn.value; render(); };
    top.append(qIn);

    if (allShots.length) {
      const sel = h('select', { class: 'fg-sel', title: '按镜头筛选关联工程' });
      sel.append(h('option', { value: '' }, `全部镜头 (${allShots.length})`));
      for (const s of allShots) sel.append(h('option', { value: s, selected: F.shot === s }, s));
      sel.onchange = () => { F.shot = sel.value; F.sel = null; render(); };
      top.append(sel);
    }

    const swDefs = [
      ['all', '全部', null],
      ['ae', 'AE', '#6c72ff'],
      ['c4d', 'C4D', '#f28c38'],
      ['spine', 'Spine', '#2eb67d'],
      ['ai', 'AI生成', '#d95bb8'],
      ['other', '其他', '#8b95a5'],
    ];
    const chips = h('div', { class: 'fg-chips' });
    for (const [k, lbl, col] of swDefs) {
      chips.append(h('button', {
        type: 'button',
        class: 'fg-chip' + (F.sw === k ? ' on' : ''),
        onclick: () => { F.sw = k; render(); },
      }, `${col ? `<i style="background:${col}"></i>` : ''}${lbl}`));
    }
    top.append(chips);

    const linkedToggle = h('label', { class: 'check small', title: '默认只显示有上下游串联关系的工程；勾选后展开全部独立工程' },
      `<input type="checkbox"${!F.onlyLinked ? ' checked' : ''}> 也显示独立工程 (${allNodes.length - totalLinked})`);
    linkedToggle.querySelector('input').addEventListener('change', e => { F.onlyLinked = !e.target.checked; render(); });
    top.append(linkedToggle);
  }

  top.append(h('span', { class: 'spacer' }));
  if (F.data) top.append(h('span', { class: 'fg-stat' }, `${totalLinked} 串联 / ${allNodes.length} 工程 · ${totalEdges} 条流转`));
  top.append(h('button', { type: 'button', class: 'icon-btn', title: '重新读取工程串联数据', onclick: () => loadFlow() }, '⟳'));
  top.append(h('button', { type: 'button', class: 'icon-btn', title: '全屏（Esc 退出）', onclick: () => fullscreen(root, { title: '工程串联节点图 · ' + (F.g?.name || ''), onClose: render }) }, '⤢'));
  root.append(top);

  if (focusQ) {
    const elQ = top.querySelector('.fg-q');
    if (elQ) { elQ.focus(); if (qSelStart != null) elQ.setSelectionRange(qSelStart, qSelStart); }
  }

  if (F.loading && !F.data) { root.append(h('div', { class: 'fg-empty' }, '正在读取工程流转串联数据…')); return; }
  if (F.err) { root.append(h('div', { class: 'fg-empty' }, `工程串联读不到：${esc(F.err)}`)); return; }
  if (!allNodes.length) {
    root.append(h('div', { class: 'fg-empty' }, '台账里还没有可串联的工程记录。<br>交活时填上工程文件路径和 <code>--base</code>（基于哪一版），这里就会自动画出上下游节点图。'));
    return;
  }

  const qNorm = lower(F.q).trim();
  let visible = allNodes.filter(n => {
    if (F.onlyLinked && !qNorm && (n.from?.length || 0) + (n.to?.length || 0) === 0) return false;
    if (F.shot && !(n.shots || []).includes(F.shot) && !(n.wide || []).includes(F.shot)) return false;
    if (F.sw !== 'all') {
      const cat = swCategory(n).key;
      if (F.sw === 'other' ? ['ae', 'c4d', 'spine', 'ai'].includes(cat) : cat !== F.sw) return false;
    }
    return true;
  });

  if (F.shot && visible.length) {
    const keep = new Set(visible.map(n => n.key));
    for (const n of [...visible]) {
      for (const e of [...(n.from || []), ...(n.to || [])]) {
        if (allByKey.has(e.key) && !keep.has(e.key)) { keep.add(e.key); visible.push(allByKey.get(e.key)); }
      }
    }
  }

  if (F.sel && !visible.some(n => n.key === F.sel)) F.sel = null;

  const body = h('div', { class: 'fg-body' + (layout.tlSideCollapsed ? ' side-folded' : '') });
  body.style.setProperty('--fg-side', (layout.tlSideCollapsed ? 36 : (layout.tlSide || 340)) + 'px');

  const canvas = h('div', { class: 'fg-canvas', tabindex: 0 });
  if (!visible.length) {
    canvas.append(h('div', { class: 'fg-empty' }, '当前筛选条件下没有工程节点。<br>可以取消勾选筛选或勾选「也显示独立工程」。'));
    body.append(canvas, h('div', { class: 'splitter' }), renderSide(allByKey));
    root.append(body);
    return;
  }

  const graph = layoutGraph(visible);
  const { ancestors, descendants } = computeLineage(F.sel, graph.byKey);
  const hasSel = !!F.sel;

  const world = h('div', { class: 'fg-world' });
  world.style.width = graph.width + 'px';
  world.style.height = graph.height + 'px';

  for (const c of graph.clusters) {
    const box = h('div', { class: 'fg-cluster' + (c.iso ? ' iso' : '') });
    box.style.cssText = `left:${c.x}px;top:${c.y}px;width:${c.w}px;height:${c.h}px;`;
    box.append(h('div', { class: 'fg-cluster-h' }, esc(c.title)));
    world.append(box);
  }

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'fg-svg');
  svg.setAttribute('width', String(graph.width));
  svg.setAttribute('height', String(graph.height));
  const defs = document.createElementNS(SVG_NS, 'defs');
  const makeMarker = (id, fill) => {
    const m = document.createElementNS(SVG_NS, 'marker');
    m.setAttribute('id', id);
    m.setAttribute('viewBox', '0 0 10 10');
    m.setAttribute('refX', '9');
    m.setAttribute('refY', '5');
    m.setAttribute('markerWidth', '7');
    m.setAttribute('markerHeight', '7');
    m.setAttribute('orient', 'auto');
    const p = document.createElementNS(SVG_NS, 'path');
    p.setAttribute('d', 'M 0 1.2 L 9.2 5 L 0 8.8 z');
    p.setAttribute('fill', fill);
    m.appendChild(p);
    return m;
  };
  defs.appendChild(makeMarker('fg-arr', 'var(--muted)'));
  defs.appendChild(makeMarker('fg-arr-up', 'var(--ok)'));
  defs.appendChild(makeMarker('fg-arr-dn', 'var(--accent)'));
  svg.appendChild(defs);

  const outIdxMap = new Map();
  const edgeLabels = [];
  for (const e of graph.edges) {
    const a = graph.pos.get(e.from), b = graph.pos.get(e.to);
    if (!a || !b) continue;
    const x1 = a.x + a.w, y1 = a.y + a.h / 2;
    const x2 = b.x, y2 = b.y + b.h / 2;

    const isUpEdge = hasSel && (e.to === F.sel || ancestors.has(e.to)) && ancestors.has(e.from);
    const isDnEdge = hasSel && (e.from === F.sel || descendants.has(e.from)) && descendants.has(e.to);
    const cls = 'fg-edge' + (e.cyclic ? ' cyclic' : '') + (isUpEdge ? ' up' : isDnEdge ? ' down' : hasSel ? ' dim' : '');

    let d, lx, ly;
    if (e.cyclic || x2 <= x1 + 8) {

      const lift = Math.max(46, Math.abs(x1 - x2) * 0.22);
      const topY = Math.min(a.y, b.y) - lift;
      d = `M ${a.x + a.w / 2} ${a.y} C ${a.x + a.w / 2} ${topY}, ${b.x + b.w / 2} ${topY}, ${b.x + b.w / 2} ${b.y}`;
      lx = (a.x + b.x + a.w) / 2;
      ly = topY + 14;
    } else {
      const dx = Math.max(44, (x2 - x1) * 0.45);
      d = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
      const seq = outIdxMap.get(e.from) || 0;
      outIdxMap.set(e.from, seq + 1);
      lx = (x1 + x2) / 2;
      ly = (y1 + y2) / 2 + (seq % 2 === 0 ? -9 : 9);
    }

    const pathEl = document.createElementNS(SVG_NS, 'path');
    pathEl.setAttribute('d', d);
    pathEl.setAttribute('class', cls);
    pathEl.setAttribute('marker-end', isUpEdge ? 'url(#fg-arr-up)' : isDnEdge ? 'url(#fg-arr-dn)' : 'url(#fg-arr)');
    svg.appendChild(pathEl);

    if (e.via) {
      edgeLabels.push({ x: lx, y: ly, text: e.via, cls: isUpEdge ? 'up' : isDnEdge ? 'down' : hasSel ? 'dim' : '' });
    }
  }
  world.append(svg);

  for (const elbl of edgeLabels) {
    const tag = h('div', { class: 'fg-elbl' + (elbl.cls ? ' ' + elbl.cls : '') }, esc(elbl.text));
    tag.style.left = elbl.x + 'px';
    tag.style.top = elbl.y + 'px';
    world.append(tag);
  }

  const nodeEls = new Map();
  for (const n of visible) {
    const p = graph.pos.get(n.key);
    if (!p) continue;
    const sw = swCategory(n);
    const { name, parent } = shortLabel(n.key);
    const matched = qNorm ? hitNode(n, qNorm) : false;
    const isSel = F.sel === n.key;
    const isUp = ancestors.has(n.key);
    const isDn = descendants.has(n.key);
    const isDim = (hasSel && !isSel && !isUp && !isDn) || (!!qNorm && !matched && !isSel);
    const inCnt = (n.from || []).filter(x => graph.byKey.has(x.key)).length;
    const outCnt = (n.to || []).filter(x => graph.byKey.has(x.key)).length;
    const liveBadge = n.current?.length ? n.current[0].status : '';
    const shotList = n.shots?.length ? (n.shots.length > 3 ? `${n.shots.slice(0, 2).join('、')}等${n.shots.length}镜` : n.shots.join('、')) : (n.wide?.length ? `全片/${n.wide.length}镜` : '');

    const card = h('div', {
      class: `fg-node ${sw.cls}` + (isSel ? ' sel' : '') + (isUp ? ' up' : '') + (isDn ? ' down' : '') + (matched ? ' hit' : '') + (isDim ? ' dim' : ''),
      tabindex: 0,
      title: `${n.key}\n最新 ${n.latest?.id || ''}（${n.latest?.status || ''}）· 共 ${n.count} 版`,
    });
    card.style.cssText = `left:${p.x}px;top:${p.y}px;height:${p.h}px;`;
    if (inCnt) card.append(h('span', { class: 'fg-port in' }));
    if (outCnt) card.append(h('span', { class: 'fg-port out' }));

    card.append(h('div', { class: 'fg-n-top' },
      `<span class="fg-sw">${esc(sw.label)}</span>` +
      (liveBadge ? `<span class="fg-badge live">${esc(liveBadge)}</span>` : '') +
      (F.shot && !(n.shots || []).includes(F.shot) && (n.wide || []).includes(F.shot) ? '<span class="fg-badge wide">跨镜</span>' : '') +
      ((inCnt || outCnt) ? `<span class="fg-deg">${inCnt ? '←' + inCnt : ''}${inCnt && outCnt ? ' ' : ''}${outCnt ? '→' + outCnt : ''}</span>` : '')
    ));
    card.append(h('div', { class: 'fg-n-name' }, esc(name)));
    card.append(h('div', { class: 'fg-n-sub' }, esc(parent || n.latest?.title || n.kind)));
    card.append(h('div', { class: 'fg-n-foot' },
      `<span class="fg-ver">${esc(n.latest?.id || '')}</span>` +
      `<span>${n.count}版</span>` +
      (shotList ? `<span class="fg-shots">${esc(shotList)}</span>` : '')
    ));

    card.onclick = e => {
      e.stopPropagation();
      F.sel = F.sel === n.key ? null : n.key;
      if (F.sel && layout.tlSideCollapsed) { layout.tlSideCollapsed = false; saveLayout(); }
      render();
    };
    card.onkeydown = e => { if (e.key === 'Enter') card.click(); };
    world.append(card);
    nodeEls.set(n.key, card);
  }

  canvas.append(world);

  canvas.addEventListener('click', e => {
    if (e.target === canvas || e.target === world) {
      if (F.sel) { F.sel = null; render(); }
    }
  });

  const vwKey = 'fgView:' + F.g.id;
  let vw = (() => { try { return JSON.parse(sessionStorage.getItem(vwKey) || 'null'); } catch { return null; } })();
  const zoomBox = h('div', { class: 'fg-zoom' });
  const pctBtn = h('button', { type: 'button', class: 'fg-zbtn', title: '回到 100%' });
  canvas.append(zoomBox);
  canvas.append(h('div', { class: 'fg-legend' },
    '<span><i style="background:var(--ok)"></i>上游来源</span>' +
    '<span><i style="background:var(--accent)"></i>下游去向</span>' +
    '<span>滚轮缩放 · 拖动平移 · 点节点高亮血缘</span>'
  ));

  const saveVw = () => { try { sessionStorage.setItem(vwKey, JSON.stringify(vw)); } catch { } };
  const applyVw = () => {
    world.style.transform = `translate(${vw.x}px,${vw.y}px) scale(${vw.s})`;
    pctBtn.textContent = Math.round(vw.s * 100) + '%';
  };
  const centerPt = () => [canvas.clientWidth / 2, canvas.clientHeight / 2];
  const zoomAt = (ns, px, py) => {
    ns = Math.min(ZMAX, Math.max(ZMIN, ns));
    const r = ns / vw.s;
    vw.x = px - (px - vw.x) * r;
    vw.y = py - (py - vw.y) * r;
    vw.s = ns;
    applyVw(); saveVw();
  };
  const fit = widthOnly => {
    const cw = Math.max(300, canvas.clientWidth), ch = Math.max(240, canvas.clientHeight);
    const s = Math.min(1, Math.max(ZMIN, widthOnly ? (cw - 32) / graph.width : Math.min((cw - 32) / graph.width, (ch - 64) / graph.height)));
    vw = { x: Math.max(16, (cw - graph.width * s) / 2), y: 16, s };
    applyVw(); saveVw();
  };
  const focusNodeKey = key => {
    const p = graph.pos.get(key);
    if (!p) return;
    const cw = canvas.clientWidth, ch = canvas.clientHeight;
    const ns = Math.max(vw.s, 0.85);
    vw.s = Math.min(ZMAX, ns);
    vw.x = cw / 2 - (p.x + p.w / 2) * vw.s;
    vw.y = ch / 2 - (p.y + p.h / 2) * vw.s;
    applyVw(); saveVw();
  };

  zoomBox.append(
    h('button', { type: 'button', class: 'fg-zbtn', title: '缩小（-）', onclick: () => zoomAt(vw.s / 1.25, ...centerPt()) }, '−'),
    pctBtn,
    h('button', { type: 'button', class: 'fg-zbtn', title: '放大（+）', onclick: () => zoomAt(vw.s * 1.25, ...centerPt()) }, '+'),
    h('button', { type: 'button', class: 'fg-zbtn', title: '适应全图（0）', onclick: () => fit(false) }, '看全部'),
    h('button', { type: 'button', class: 'fg-zbtn', title: '按宽铺满（1）', onclick: () => fit(true) }, '铺满宽'),
  );
  pctBtn.onclick = () => zoomAt(1, ...centerPt());

  const sp = h('div', { class: 'splitter' });
  const side = renderSide(allByKey, {
    onSelectNode: key => {
      if (!graph.pos.has(key)) {
        F.onlyLinked = false; F.shot = ''; F.sw = 'all'; F.q = '';
      }
      F.sel = key;
      if (layout.tlSideCollapsed) { layout.tlSideCollapsed = false; saveLayout(); }
      render();
      requestAnimationFrame(() => {
        const el = $('#fgView .fg-node.sel');
        if (el) el.scrollIntoView?.({ block: 'nearest' });
      });
    },
    onFocusNode: focusNodeKey,
  });

  body.append(canvas, sp, side);
  root.append(body);
  splitter(sp, {
    dir: -1, min: 260, max: 560, get: () => layout.tlSide || 340,
    set: w => { layout.tlSide = w; body.style.setProperty('--fg-side', w + 'px'); },
    onEnd: saveLayout,
  });

  requestAnimationFrame(() => {
    if (!vw || !(vw.s > 0)) fit(true);
    else applyVw();
    if (qNorm && qNorm !== F.qFocused) {
      const firstHit = visible.find(n => hitNode(n, qNorm));
      if (firstHit) { F.qFocused = qNorm; focusNodeKey(firstHit.key); }
    }
    if (!qNorm) F.qFocused = '';
  });

  canvas.addEventListener('wheel', e => {
    e.preventDefault();
    const rect = canvas.getBoundingClientRect();
    const px = e.clientX - rect.left, py = e.clientY - rect.top;
    const line = e.deltaMode === 1 ? 16 : 1;
    const dx = e.deltaX * line, dy = e.deltaY * line;
    const mouseWheel = e.deltaMode === 1 || (dx === 0 && Math.abs(dy) >= 50 && Number.isInteger(dy));
    if (e.shiftKey && !e.ctrlKey) { vw.x -= dy || dx; applyVw(); saveVw(); }
    else if (e.ctrlKey || mouseWheel) zoomAt(vw.s * Math.exp(-dy * (e.ctrlKey ? 0.01 : 0.0015)), px, py);
    else { vw.x -= dx; vw.y -= dy; applyVw(); saveVw(); }
  }, { passive: false });

  let drag = null, moved = false;
  canvas.addEventListener('pointerdown', e => {
    if (e.button === 2 || e.target.closest('.fg-zoom')) return;
    moved = false;
    drag = { x: e.clientX, y: e.clientY, vx: vw.x, vy: vw.y, id: e.pointerId };
  });
  canvas.addEventListener('pointermove', e => {
    if (!drag || e.pointerId !== drag.id) return;
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    if (!moved && Math.hypot(dx, dy) < 4) return;
    if (!moved) { moved = true; canvas.setPointerCapture(e.pointerId); canvas.classList.add('panning'); }
    vw.x = drag.vx + dx; vw.y = drag.vy + dy; applyVw();
  });
  const endDrag = () => { if (drag) { drag = null; canvas.classList.remove('panning'); if (moved) saveVw(); } };
  canvas.addEventListener('pointerup', endDrag);
  canvas.addEventListener('pointercancel', endDrag);
  canvas.addEventListener('click', e => { if (moved) { e.stopPropagation(); e.preventDefault(); moved = false; } }, true);

  canvas.addEventListener('keydown', e => {
    if (e.target.closest('input, select')) return;
    if (e.key === '+' || e.key === '=') zoomAt(vw.s * 1.25, ...centerPt());
    else if (e.key === '-' || e.key === '_') zoomAt(vw.s / 1.25, ...centerPt());
    else if (e.key === '0') fit(false);
    else if (e.key === '1') fit(true);
    else if (e.key === 'Escape' && F.sel) { F.sel = null; render(); }
    else return;
    e.preventDefault();
  });
}

function renderSide(allByKey, { onSelectNode, onFocusNode } = {}) {
  const folded = !!layout.tlSideCollapsed;
  const side = h('aside', { class: 'fg-side' + (folded ? ' folded' : '') });
  const n = F.sel ? allByKey.get(F.sel) : null;
  const head = h('div', { class: 'fg-side-head' });
  if (!folded) head.append(h('b', {}, n ? esc(shortLabel(n.key).name) : '工程节点详情'));
  head.append(h('button', {
    type: 'button', class: 'icon-btn',
    title: folded ? '展开详情栏' : '收起详情栏',
    onclick: () => { layout.tlSideCollapsed = !layout.tlSideCollapsed; saveLayout(); render(); },
  }, folded ? '◂' : '▸'));
  side.append(head);
  if (folded) return side;

  const sc = h('div', { class: 'fg-side-scroll' });
  if (!n) {
    sc.append(h('div', { class: 'muted small', style: 'line-height:1.65' },
      '点击任意工程节点查看它的上下游血缘、做法摘要、最新版与脚本。<br><br>' +
      '• <b>绿线（上游）</b>：这个工程依赖或基于哪些上游工程；<br>' +
      '• <b>蓝线（下游）</b>：后续有哪些工程基于它继续加工；<br>' +
      '• 顶部可按镜头、软件或关键字筛选，也可勾选「也显示独立工程」查看全部。'
    ));
    side.append(sc);
    return side;
  }

  const pEl = h('div', { class: 'fg-path', title: '点击复制工程路径' }, esc(n.key));
  pEl.onclick = () => copyText(n.key, '已复制工程路径');
  sc.append(pEl);

  const metaTags = h('div', { class: 'fg-tags' });
  const sw = swCategory(n);
  metaTags.append(h('span', { class: 'fg-tag accent' }, esc(sw.label)));
  metaTags.append(h('span', { class: 'fg-tag' }, `${n.count} 版 (${esc(n.first?.id || '')}→${esc(n.latest?.id || '')})`));
  for (const s of (n.shots || []).slice(0, 8)) metaTags.append(h('span', { class: 'fg-tag' }, esc(s)));
  if ((n.shots || []).length > 8) metaTags.append(h('span', { class: 'fg-tag' }, `+${n.shots.length - 8}镜`));
  for (const t of (n.tools || []).slice(0, 4)) metaTags.append(h('span', { class: 'fg-tag' }, esc(t)));
  for (const sk of (n.skills || []).slice(0, 4)) metaTags.append(h('span', { class: 'fg-tag ok' }, esc(sk)));
  sc.append(metaTags);

  if (n.from?.length) {
    const box = h('div');
    box.append(h('div', { class: 'fg-sec' }, `← 上游来源（${n.from.length}）`));
    const rel = h('div', { class: 'fg-rel' });
    for (const u of n.from) {
      const item = h('button', { type: 'button', class: 'fg-rel-item up', title: u.key },
        `<span class="fg-rn">${esc(shortLabel(u.key).name)}</span><span class="fg-rv">${esc(u.via || '')}</span>`);
      item.onclick = () => { onSelectNode?.(u.key); onFocusNode?.(u.key); };
      rel.append(item);
    }
    box.append(rel);
    sc.append(box);
  }
  if (n.to?.length) {
    const box = h('div');
    box.append(h('div', { class: 'fg-sec' }, `→ 下游去向（${n.to.length}）`));
    const rel = h('div', { class: 'fg-rel' });
    for (const d of n.to) {
      const item = h('button', { type: 'button', class: 'fg-rel-item down', title: d.key },
        `<span class="fg-rn">${esc(shortLabel(d.key).name)}</span><span class="fg-rv">${esc(d.via || '')}</span>`);
      item.onclick = () => { onSelectNode?.(d.key); onFocusNode?.(d.key); };
      rel.append(item);
    }
    box.append(rel);
    sc.append(box);
  }

  const verBox = h('div');
  verBox.append(h('div', { class: 'fg-sec' }, '关键版本'));
  const verList = h('div', { class: 'fg-rel' });
  const shownVers = [];
  if (n.latest?.id) shownVers.push({ ...n.latest, role: '最新' });
  for (const c of n.current || []) {
    if (!shownVers.some(x => x.id === c.id)) shownVers.push({ ...c, role: c.status || '现行' });
    else shownVers.find(x => x.id === c.id).role = `最新 · ${c.status || '现行'}`;
  }
  for (const v of shownVers) {
    const row = h('div', { class: 'fg-ver-row', title: '打开版本卡' });
    row.append(h('div', { class: 'fg-vmain' },
      `<b>${esc(v.id)}</b> <span class="fg-tag ok">${esc(v.role)}</span> <span class="muted small">${esc(v.status || '')}</span>` +
      `<div class="fg-vtitle">${esc(v.title || '')}</div>`
    ));
    const cp = h('button', { type: 'button', class: 'tl-copy', title: `复制 ${v.id} 指令` }, '复制指令');
    cp.onclick = e => { e.stopPropagation(); copyPointer(v.id, cp); };
    row.append(cp);
    row.onclick = () => F.hooks.openHubCard?.(F.g, v.id);
    verList.append(row);
  }
  verBox.append(verList);
  sc.append(verBox);

  if (n.method?.text) {
    const mb = h('div');
    mb.append(h('div', { class: 'fg-sec' }, `做法摘要（${esc(n.method.id || '')}）`));
    mb.append(h('div', { class: 'fg-method' }, esc(n.method.text)));
    sc.append(mb);
  }
  if (n.next) {
    const nb = h('div');
    nb.append(h('div', { class: 'fg-sec' }, '下一步'));
    nb.append(h('div', { class: 'fg-method' }, esc(n.next)));
    sc.append(nb);
  }

  if (n.scripts?.length) {
    const sb = h('div');
    sb.append(h('div', { class: 'fg-sec' }, `用过的脚本（${n.scripts.length}）`));
    const cl = h('div', { class: 'fg-code-list' });
    for (const s of n.scripts) {
      const it = h('div', { class: 'fg-code-item', title: '点击复制脚本路径' }, esc(s));
      it.onclick = () => copyText(s, '已复制脚本路径');
      cl.append(it);
    }
    sb.append(cl);
    sc.append(sb);
  }
  if (n.outputs?.length) {
    const ob = h('div');
    ob.append(h('div', { class: 'fg-sec' }, '出片目录'));
    const cl = h('div', { class: 'fg-code-list' });
    for (const o of n.outputs) {
      const it = h('div', { class: 'fg-code-item', title: '点击复制目录' }, esc(o));
      it.onclick = () => copyText(o, '已复制目录路径');
      cl.append(it);
    }
    ob.append(cl);
    sc.append(ob);
  }
  if (n.workers?.length) {
    sc.append(h('div', { class: 'muted small' }, `做过的人：${esc(n.workers.join('、'))}`));
  }

  const acts = h('div', { class: 'fg-acts' });
  if (n.latest?.id) {
    acts.append(h('button', {
      type: 'button', class: 'btn primary',
      onclick: () => (F.hooks.openReview || F.hooks.openHubCard)?.(F.g, n.latest.id),
    }, `审阅 / 批注 ${esc(n.latest.id)}`));
    const cpBtn = h('button', { type: 'button', class: 'btn' }, `复制指令 ${esc(n.latest.id)}`);
    cpBtn.onclick = () => copyPointer(n.latest.id, cpBtn);
    acts.append(cpBtn);
  }
  acts.append(h('button', {
    type: 'button', class: 'btn',
    onclick: () => {
      F.hooks.insertText?.(`${n.key}${n.latest?.id ? `（${n.latest.id}）` : ''} `);
      F.onBackChat?.();
    },
  }, '引用到群'));
  sc.append(acts);

  side.append(sc);
  return side;
}
