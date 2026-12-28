import path from 'node:path';
import { createCard } from './store.mjs';
import { readJSON, writeJSON, now, ensureDir } from './util.mjs';
import { lineForPath } from './scan.mjs';
import { listCards } from './store.mjs';
import { fromRel } from './util.mjs';
import { aeQueueOutside } from './render.mjs';
import { aeLoose } from './usecheck.mjs';

export function keyFile(p, relFile) { return path.join(p.state, '工程摘要', relFile.replace(/[\\/:*?"<>|]/g, '_') + '.json'); }

export function normSummary(s) {
  if (!s) return s;
  if (s.合成 || s.素材) return s;
  return {
    工程: s.file, 未保存: s.dirty,
    合成: (s.comps || []).map(c => ({ 名: c.name, 时长: c.duration, 帧率: c.fps, 宽: c.width, 高: c.height, 图层数: c.numLayers, 图层: c.layers, 指纹: c.fingerprint })),
    素材: (s.footage || []).map(f => ({ 名: f.name, 路径: f.path, 缺失: f.missing })),
    渲染: (s.renders || []).map(r => ({ 合成: r.comp, 状态: r.status, 路径: r.path })),
  };
}

export function diffSummaries(a, b) {
  a = normSummary(a); b = normSummary(b);
  const facts = [];
  const comps = s => Object.fromEntries((s.合成 || s.comps || []).map(c => [c.名 || c.name, c]));
  const A = comps(a), B = comps(b);
  const added = Object.keys(B).filter(k => !(k in A));
  const removed = Object.keys(A).filter(k => !(k in B));
  if (added.length) facts.push(`新增合成：${added.slice(0, 8).join('、')}${added.length > 8 ? ` 等 ${added.length} 个` : ''}`);
  if (removed.length) facts.push(`删除合成：${removed.slice(0, 8).join('、')}${removed.length > 8 ? ` 等 ${removed.length} 个` : ''}`);
  for (const k of Object.keys(B)) {
    if (!(k in A)) continue;
    const x = A[k], y = B[k]; const ch = [];
    const num = v => Math.round((+v || 0) * 100) / 100;
    if (num(x.时长) !== num(y.时长)) ch.push(`时长 ${num(x.时长)}s→${num(y.时长)}s`);
    if (x.宽 !== y.宽 || x.高 !== y.高) ch.push(`尺寸 ${x.宽}×${x.高}→${y.宽}×${y.高}`);
    if (num(x.帧率) !== num(y.帧率)) ch.push(`帧率 ${num(x.帧率)}→${num(y.帧率)}`);
    const lx = new Set(x.图层 || []), ly = new Set(y.图层 || []);
    const la = [...ly].filter(n => !lx.has(n)), lr = [...lx].filter(n => !ly.has(n));
    if ((x.图层数 ?? lx.size) !== (y.图层数 ?? ly.size)) ch.push(`图层 ${x.图层数 ?? lx.size}→${y.图层数 ?? ly.size}`);
    if (la.length) ch.push(`新图层：${la.slice(0, 5).join('、')}${la.length > 5 ? '…' : ''}`);
    if (lr.length) ch.push(`去掉图层：${lr.slice(0, 5).join('、')}${lr.length > 5 ? '…' : ''}`);
    if (x.指纹 && y.指纹 && x.指纹 !== y.指纹 && !ch.length) ch.push('关键帧/属性有改动（图层结构没变）');
    if (ch.length) facts.push(`合成「${k}」：${ch.join('；')}`);
  }
  const foot = s => Object.fromEntries((s.素材 || []).map(f => [f.路径 || f.名, f]));
  const FA = foot(a), FB = foot(b);
  const fa = Object.keys(FB).filter(k => !(k in FA)), fr = Object.keys(FA).filter(k => !(k in FB));
  if (fa.length) facts.push(`新素材：${fa.slice(0, 5).map(x => path.basename(x)).join('、')}${fa.length > 5 ? ` 等 ${fa.length} 个` : ''}`);
  if (fr.length) facts.push(`移除素材：${fr.slice(0, 5).map(x => path.basename(x)).join('、')}${fr.length > 5 ? ` 等 ${fr.length} 个` : ''}`);
  const miss = Object.values(FB).filter(f => f.缺失).map(f => path.basename(f.路径 || f.名));
  if (miss.length) facts.push(`⚠ 缺失素材：${miss.slice(0, 5).join('、')}${miss.length > 5 ? ` 等 ${miss.length} 个` : ''}`);
  return facts;
}

export function aeReconcile(p, relFile, summaryPath, by, { mode = '开工' } = {}) {
  const cur = readJSON(summaryPath, null);
  if (!cur) throw new Error(`读不了摘要：${summaryPath}（应是 ae-summary.jsx 输出的 JSON）`);
  const data = normSummary(cur.result || cur.AEB_OUT || cur);
  if (!data || (!data.合成 && !data.素材)) throw new Error('摘要里没有合成/素材信息，确认是 ae-summary.jsx 的输出');
  const kf = keyFile(p, relFile);
  const prev = readJSON(kf, null);
  ensureDir(path.dirname(kf));
  writeJSON(kf, { 时间: now(), by, 摘要: data });

  const 渲染 = aeQueueOutside(data, fromRel(p.root, relFile));

  const 素材 = aeLoose(p, data);
  if (mode === '收工') return { stored: true, facts: [], 渲染, 素材 };
  if (!prev) return { stored: true, baseline: true, facts: [], 渲染, 素材 };
  const facts = diffSummaries(prev.摘要, data);
  if (!facts.length) return { stored: true, facts, 渲染, 素材 };
  const lines = listCards(p, { type: 'L' });
  const c = createCard(p, 'C', {
    fields: { 标题: `${path.basename(relFile)} 有未登记的改动`, 线: lineForPath(lines, relFile), 来源: '对账', 文件: [relFile], 提醒: facts.some(f => f.startsWith('⚠')) ? '是' : '否' },
    sections: { 事实: `上次对账：${prev.时间}（${prev.by}）\n` + facts.map(f => `- ${f}`).join('\n') },
    by,
  });
  return { stored: true, facts, card: c.id, 渲染, 素材 };
}
