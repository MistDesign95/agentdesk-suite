import fs from 'node:fs';
import path from 'node:path';
import { listProjects, projectAt, skillsRoot } from './store.mjs';
import { readText, exists } from './util.mjs';
import { listExp, handoffPits, similar, grams } from './exp.mjs';
import { listSkills, listCases, retroFiles } from './retro.mjs';
import { listThemes, themeAt } from './cross.mjs';
import { readLibIndex } from './libindex.mjs';

const cut = (s, n) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };

function snippet(text, words, n = 140) {
  const t = String(text || '').replace(/\s+/g, ' ').trim(); const low = t.toLowerCase();
  const at = words.map(w => low.indexOf(w)).filter(i => i >= 0).sort((a, b) => a - b)[0];
  if (at == null || at < 40) return cut(t, n);
  return '…' + cut(t.slice(at - 30), n - 1);
}

function paragraphs(t) {
  const out = []; let cur = []; let head = '';
  for (const line of String(t || '').replace(/\r\n/g, '\n').split('\n')) {
    if (/^#{1,6}\s/.test(line)) { if (cur.length) out.push({ head, text: cur.join(' ') }); cur = []; head = line.replace(/^#+\s*/, ''); continue; }
    if (!line.trim()) { if (cur.length) out.push({ head, text: cur.join(' ') }); cur = []; continue; }
    if (/^\s*([-*]|\d+\.)\s/.test(line) && cur.length) { out.push({ head, text: cur.join(' ') }); cur = []; }
    cur.push(line.trim());
  }
  if (cur.length) out.push({ head, text: cur.join(' ') });
  return out.filter(x => x.text.length >= 8 && !/^>/.test(x.text));
}

export function findEverything(q, { project = null, limit = 30, skills = true } = {}) {
  const s = String(q || '').trim(); if (!s) return [];
  const words = s.toLowerCase().split(/\s+/).filter(Boolean);
  const g = grams(s);
  const score = text => {
    const low = String(text || '').toLowerCase();
    const all = words.every(w => low.includes(w));
    const sim = similar(g, String(text || ''));
    if (all) return 1 + sim;
    const some = words.filter(w => low.includes(w)).length / words.length;
    const v = Math.max(sim, some >= 0.5 && words.length > 1 ? some * 0.6 : 0);
    return v >= 0.25 ? v : 0;
  };
  const hits = [];
  const add = (x, text) => { const v = score(text); if (v) hits.push({ ...x, 摘录: x.摘录 || snippet(text, words), 分: Math.round(v * 100) / 100 }); };

  if (skills && !project) {
    const root = skillsRoot();
    for (const k of listSkills(root)) {
      add({ 类: 'skill', 项目: '', 编号: k.folder, 标题: k.name, 摘录: cut(k.description, 140), 位置: path.join(k.path, 'SKILL.md') }, `${k.name.replace(/-/g, ' ')} ${k.description}`);
      let refs = []; try { refs = fs.readdirSync(path.join(k.path, 'references')).filter(f => f.endsWith('.md')); } catch {}
      for (const f of refs) {
        const file = path.join(k.path, 'references', f); const t = readText(file, '') || '';
        const title = (t.match(/^#\s+(.+)$/m) || [])[1] || f;
        add({ 类: 'skill 参考页', 项目: '', 编号: `${k.folder}/references/${f}`, 标题: title, 位置: file }, `${title} ${t.slice(0, 3000)}`);
      }
    }
  }
  let ps = [];
  if (project) ps = [{ root: project.root, name: project.name }];
  else { try { ps = listProjects({ includeSample: false }).projects.map(x => ({ root: x.root, name: x.name })); } catch {} }
  for (const x of ps) {
    const p = project || projectAt(x.root);
    const pname = x.name;
    try { for (const e of listExp(p)) add({ 类: `经验·${e.类}`, 项目: pname, 编号: e.id, 标题: cut(e.内容, 40), 摘录: cut(e.内容, 160), 位置: path.join(p.hub, '经验.md') }, `${e.内容} ${e.软件.join(' ')}`); } catch {}
    try { for (const h of handoffPits(p)) add({ 类: '交班的坑', 项目: pname, 编号: h.id, 标题: cut(h.内容, 40), 摘录: cut(h.内容, 160), 位置: path.join(p.hub, '卡', `${h.id}.md`) }, h.内容); } catch {}
    try { for (const k of listCases(p)) add({ 类: '案例', 项目: pname, 编号: k.id || k.名称, 标题: k.标题, 位置: k.file }, `${k.标题} ${k.text.slice(0, 4000)}`); } catch {}
    try {
      const f = retroFiles(p).复盘;
      if (exists(f)) for (const para of paragraphs(readText(f, ''))) add({ 类: '复盘', 项目: pname, 编号: para.head ? cut(para.head, 20) : '', 标题: cut(para.text, 40), 摘录: snippet(para.text, words), 位置: f }, `${para.head} ${para.text}`);
    } catch {}
  }

  if (!project) {
    try {
      for (const t of listThemes()) {
        const th = themeAt(t.name); const f = retroFiles(th).复盘;
        if (exists(f)) for (const para of paragraphs(readText(f, ''))) add({ 类: '跨项目总结', 项目: th.名称, 编号: para.head ? cut(para.head, 20) : '', 标题: cut(para.text, 40), 摘录: snippet(para.text, words), 位置: f }, `${para.head} ${para.text}`);
      }
    } catch {}
  }

  if (!project) {
    try {
      const d = readLibIndex();
      for (const p of Object.values((d && d.包) || {})) if (p.rel && !p.散件) add({ 类: '素材库', 项目: '通用素材库', 编号: p.名称, 标题: p.一句话 || p.名称, 摘录: cut(`${p.一句话 || ''} ${(p.关键词 || []).join('、')}`, 140), 位置: p.说明 ? path.join(d.root, ...p.说明.split('/')) : path.join(d.root, ...p.rel.split('/')) }, `${p.名称} ${p.一句话 || ''} ${(p.关键词 || []).join(' ')} ${p.rel}`);
    } catch {}
  }
  const rank = { 案例: 0, 'skill 参考页': 0, skill: 1 };
  hits.sort((a, b) => b.分 - a.分 || (rank[a.类] ?? 2) - (rank[b.类] ?? 2));
  return hits.slice(0, limit);
}
