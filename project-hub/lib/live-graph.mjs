import { liveIdentity } from './live-identity.mjs';
export const liveRole = c => c.角色 === '中台' ? '中台' : /^审核|台账自检|速审调度|周期审核调度/.test(c.角色 || '') || /复审|审核|审查|预检|independent_(?:recheck|specialist)|visual_precheck|reviewer/.test(c.身份 || c.任务名 || '') ? '审核' : /^到货整理|到货调度$/.test(c.角色 || '') ? '整理' : '执行';
export function buildLiveGraph(sessions, byId = {}, name = '当前项目') {
  const ss = [...new Map(sessions.map(c => [c.id, c])).values()].sort((a, b) => a.id.localeCompare(b.id));
  const ids = new Set(ss.map(c => c.id));
  const parent = new Map(ss.filter(c => c.父 && c.父 !== c.id && ids.has(c.父)).map(c => [c.id, c.父]));

  for (const c of ss) { const seen = new Set([c.id]); let x = parent.get(c.id); while (x) { if (seen.has(x)) { parent.delete(c.id); break; } seen.add(x); x = parent.get(x); } }
  const nodes = [{ id: 'project', kind: 'project', label: name, parent: '', children: [] }];
  const groups = new Map();
  const groupOf = c => c.工作包 ? `w:${c.工作包}` : c.关联任务?.length ? `task:${c.关联任务[0].类型}` : 'unlinked';
  for (const c of ss) {
    if (liveRole(c) === '中台' || parent.has(c.id)) continue;
    const id = groupOf(c);
    if (!groups.has(id)) groups.set(id, { id, kind: 'group', card: c.工作包 || '', label: c.工作包 ? `${c.工作包} ${byId[c.工作包]?.fields.标题 || ''}`.trim() : id === 'unlinked' ? '待关联会话' : c.关联任务[0].类型, parent: 'project', children: [] });
  }
  nodes.push(...[...groups.values()].sort((a, b) => a.id === 'unlinked' ? 1 : b.id === 'unlinked' ? -1 : a.id.localeCompare(b.id)));
  for (const c of ss) nodes.push({ id: `s:${c.id}`, kind: 'session', c, label: `${liveIdentity(c)} · ${c.短号}`, parent: parent.has(c.id) ? `s:${parent.get(c.id)}` : liveRole(c) === '中台' ? 'project' : groupOf(c), children: [] });
  const map = new Map(nodes.map(x => [x.id, x]));
  for (const n of nodes) if (n.parent) map.get(n.parent)?.children.push(n.id);
  const priority = n => n.c && liveRole(n.c) === '中台' ? 0 : n.id === 'unlinked' ? 3 : n.kind === 'group' ? 1 : 2;
  for (const n of nodes) n.children.sort((a, b) => priority(map.get(a)) - priority(map.get(b)) || a.localeCompare(b));
  const edges = nodes.filter(n => n.parent).map(n => ({ from: n.parent, to: n.id, kind: n.kind === 'session' && n.parent.startsWith('s:') ? 'parent' : 'group' }));

  for (const g of groups.values()) if (g.card) for (const dep of [].concat(byId[g.card]?.fields.依赖 || [])) if (groups.has(`w:${dep}`) && dep !== g.card) edges.push({ from: `w:${dep}`, to: g.id, kind: 'dependency' });
  return { nodes, edges, map, root: map.get('project') };
}

export function layoutLiveGraph(graph, collapsed = new Set()) {
  const positions = new Map(); let row = 0; let maxDepth = 0;
  const visit = (id, depth) => {
    const n = graph.map.get(id); if (!n) return 0;
    maxDepth = Math.max(maxDepth, depth);
    const kids = collapsed.has(id) ? [] : n.children;
    const ys = kids.map(k => visit(k, depth + 1));
    const y = ys.length ? (ys[0] + ys[ys.length - 1]) / 2 : 26 + row++ * 126;
    positions.set(id, { x: 28 + depth * 282, y, w: 224, h: 98 }); return y;
  };
  visit('project', 0);
  return { positions, width: 56 + maxDepth * 282 + 224, height: Math.max(180, 52 + row * 126), edges: graph.edges.filter(e => positions.has(e.from) && positions.has(e.to)) };
}
