const ENGINE = /\.(?:aepx?|c4d|spine|psd|psb|blend|ma|mb|hipnc|hip|prproj|nk|max|ztl|kra|clip|sai|ai|skp|uproject|unity)$/i;
const SCRIPT = /\.(?:jsx|jsxbin|py|mjs|cjs|js|ps1|bat|cmd|sh|vbs)$/i;
const OUT_DIR = /^(?:render|renders|输出|导出|export|exports|out|output|交付)$/i;
const LIVE = new Set(['当前', '定稿']);
const flat = v => Array.isArray(v) ? v.filter(Boolean).join('、') : (v == null ? '' : String(v));
const list = v => [].concat(v ?? []).map(x => String(x).trim()).filter(Boolean);
const norm = f => String(f).trim().replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\.\//, '');
const num = id => Number(String(id).slice(1)) || 0;
const clip = (s, n) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };

export function workKeys(card, root = '') {
  const base = root ? norm(root).replace(/\/$/, '').toLowerCase() + '/' : '';
  const rel = f => (base && f.toLowerCase().startsWith(base) ? f.slice(base.length) : f);
  const files = list(card.fields.文件).map(norm).map(rel);
  const engines = [...new Set(files.filter(f => ENGINE.test(f)))];
  if (engines.length) return engines;
  const first = files[0] || list(card.fields.小样).map(norm).map(rel)[0];
  if (!first) return [];
  const parts = first.split('/'); parts.pop();
  const cut = parts.findIndex(s => OUT_DIR.test(s));
  const dir = (cut > 0 ? parts.slice(0, cut) : parts).join('/');
  return dir ? [dir + '/'] : [];
}

function section(body, name) {
  const m = String(body || '').match(new RegExp(`^##\\s*${name}\\s*\\n([\\s\\S]*?)(?=^##\\s|$(?![\\s\\S]))`, 'm'));
  return m ? m[1].trim() : '';
}

export function buildFlow(cards, { shotsOf = () => [], live = null, root = '' } = {}) {
  const versions = cards.filter(c => c.type === 'V');
  const byId = new Map(versions.map(c => [c.id, c]));
  const keysOf = new Map(versions.map(c => [c.id, workKeys(c, root)]));
  const nodes = new Map();
  const node = key => {
    if (!nodes.has(key)) nodes.set(key, { key, kind: key.endsWith('/') ? '目录' : '工程', software: new Map(), tools: new Map(), skills: new Map(), lines: new Set(), shots: new Set(), wide: new Set(), workers: new Set(),
      versions: [], scripts: new Map(), outputs: new Map(), from: new Map(), to: new Map() });
    return nodes.get(key);
  };
  const bump = (map, v) => { for (const x of list(v)) map.set(x, (map.get(x) || 0) + 1); };
  for (const c of [...versions].sort((a, b) => num(a.id) - num(b.id))) {
    const f = c.fields;
    const got = shotsOf(c.id) || [];
    const shots = list(Array.isArray(got) ? got : got.own), wide = Array.isArray(got) ? [] : list(got.wide);
    for (const key of keysOf.get(c.id)) {
      const n = node(key);
      bump(n.software, f.软件); bump(n.tools, f.工具); bump(n.skills, f.技能);
      for (const l of list(f.线)) n.lines.add(l);
      for (const s of shots) n.shots.add(s);
      for (const s of wide) n.wide.add(s);
      for (const w of list(f.执行人)) n.workers.add(w);
      n.versions.push(c);
      const at = num(c.id), put = (map, k) => { map.delete(k); map.set(k, at); };
      for (const file of [...list(f.文件), ...list(f.存档)].map(norm)) if (SCRIPT.test(file)) put(n.scripts, file);
      for (const m of String(c.body || '').matchAll(/_hub\/脚本\/[^\s，。；、()（）\]`'"]+/g)) put(n.scripts, m[0].replace(/[.,;:]+$/, ''));
      for (const file of list(f.小样).map(norm)) { const d = file.split('/').slice(0, -1).join('/'); if (d) put(n.outputs, d + '/'); }
    }
  }

  const link = (fromKey, toKey, via) => {
    if (!fromKey || fromKey === toKey || !nodes.has(fromKey) || !nodes.has(toKey)) return;
    const a = nodes.get(fromKey).to, b = nodes.get(toKey).from;
    if (!a.has(toKey)) a.set(toKey, via); if (!b.has(fromKey)) b.set(fromKey, via);
  };
  for (const c of versions) {
    const refs = new Set(list(c.fields.基于).filter(x => /^V\d+$/.test(x)));
    for (const m of (flat(c.fields.来源) + ' ' + flat(c.fields.来源清单) + ' ' + section(c.body, '来源')).matchAll(/\bV\d{2,}\b/g)) refs.add(m[0]);
    const mine = keysOf.get(c.id);
    for (const r of refs) {
      if (!byId.has(r)) continue;
      const theirs = keysOf.get(r);

      for (const fk of theirs) if (!mine.includes(fk)) for (const tk of mine) if (!theirs.includes(tk)) link(fk, tk, `${r}→${c.id}`);
    }
  }
  const top = map => [...map].sort((a, b) => b[1] - a[1]).map(([k, n]) => (n > 1 ? `${k}×${n}` : k));
  const out = [...nodes.values()].map(n => {
    const vs = n.versions.sort((a, b) => num(b.id) - num(a.id));
    const latest = vs[0];
    const current = vs.filter(c => LIVE.has(flat(c.fields.状态)) || live?.has(c.id));

    const basis = vs.find(c => flat(c.fields.状态) !== '废弃') || latest;
    const left = section(basis.body, '遗留');
    const recent = map => [...map.keys()].reverse();
    return {
      key: n.key, kind: n.kind, software: top(n.software), tools: top(n.tools).slice(0, 8), skills: top(n.skills).slice(0, 8), lines: [...n.lines], shots: [...n.shots], wide: [...n.wide].filter(s => !n.shots.has(s)), workers: recent(new Map([...n.workers].map(w => [w, 1]))).slice(0, 8),
      count: vs.length, first: { id: vs.at(-1).id, time: flat(vs.at(-1).fields.创建) }, latest: { id: latest.id, status: flat(latest.fields.状态), time: flat(latest.fields.更新 || latest.fields.创建), title: clip(flat(latest.fields.标题), 80) },
      current: current.slice(0, 4).map(c => ({ id: c.id, status: live?.has(c.id) ? '实挂' : flat(c.fields.状态), title: clip(flat(c.fields.标题), 80) })),
      method: { id: basis.id, text: section(basis.body, '改动') || section(basis.body, '画面') },
      next: (left.match(/下一步[:：]\s*(.+)/) || [])[1] || '',
      scripts: recent(n.scripts).slice(0, 10), outputs: recent(n.outputs).slice(0, 4),
      from: [...n.from].map(([key, via]) => ({ key, via })), to: [...n.to].map(([key, via]) => ({ key, via })),
      updated: Math.max(...vs.map(c => c.mtime || 0)),
    };
  });

  out.sort((a, b) => (b.current.length > 0) - (a.current.length > 0) || b.updated - a.updated);
  const byShot = {};
  for (const n of out) for (const s of [...n.shots, ...n.wide]) (byShot[s] ||= []).push(n.key);
  return { nodes: out, byShot };
}

export function pickFlow(flow, { shot, file } = {}) {
  let nodes = flow.nodes;

  if (shot) nodes = [...nodes.filter(n => n.shots.includes(shot)), ...nodes.filter(n => !n.shots.includes(shot) && n.wide.includes(shot)).map(n => ({ ...n, viaLine: true }))];
  if (file) { const q = norm(file).toLowerCase(); nodes = nodes.filter(n => n.key.toLowerCase().includes(q)); }
  return nodes;
}

export function flowText(nodes, { title = '工程流转', detail = true, limit = 40 } = {}) {
  if (!nodes.length) return `## ${title}\n（没有对得上的版本卡。版本卡「文件」里写了工程文件或产物路径才会进索引。）`;
  const lines = [`## ${title}（${nodes.length} 个工程；有现行版的在前，再按最近更新）`];
  for (const n of nodes.slice(0, limit)) {
    const span = n.shots.length ? '镜头 ' + clip(n.shots.join('、'), 60) : n.wide.length ? `跨 ${n.wide.length} 镜（按执行线）` : '';
    const head = [n.software.join('/') || '软件未记', n.lines.join('、'), span, `${n.count} 版 ${n.first.id}→${n.latest.id}`].filter(Boolean).join(' ｜ ');
    lines.push(`- **${n.key}**${n.kind === '目录' ? '（无工程文件，按产物目录归）' : ''}${n.viaLine ? '（全片 / 跨镜工程）' : ''}  ${head}`);
    const cur = n.current.filter(c => c.id !== n.latest.id);
    const now = `最新 ${n.latest.id}(${n.latest.status})` + (cur.length ? ' ｜ 现行 ' + cur.map(c => `${c.id}(${c.status})`).join(' ') : '');
    const via = [n.tools.length ? '工具 ' + n.tools.join('、') : '', n.skills.length ? '技能 ' + n.skills.join('、') : ''].filter(Boolean).join(' ｜ ');
    lines.push(`  ${now}${via ? ' ｜ ' + via : ''}`);
    if (n.from.length) lines.push(`  ← 上游 ${n.from.map(x => `${x.key}（${x.via}）`).join('；')}`);
    if (n.to.length) lines.push(`  → 下游 ${n.to.map(x => `${x.key}（${x.via}）`).join('；')}`);
    if (!detail) continue;
    if (n.method.text) lines.push(`  做法（${n.method.id}）：${clip(n.method.text, 220)}`);
    if (n.next) lines.push(`  下一步：${clip(n.next, 120)}`);
    if (n.scripts.length) lines.push(`  脚本：${n.scripts.join('、')}`);
    if (n.outputs.length) lines.push(`  出片到：${n.outputs.join('、')}`);
    if (n.workers.length) lines.push(`  做过的人：${n.workers.join('、')}`);
  }
  if (nodes.length > limit) lines.push(`…还有 ${nodes.length - limit} 个，按镜头或路径过滤再看`);
  return lines.join('\n');
}
