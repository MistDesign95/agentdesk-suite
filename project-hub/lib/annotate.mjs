import fs from 'node:fs';
import path from 'node:path';
import { readCard, createCard, updateCard, tryReadCard, setToolSection } from './store.mjs';
import { readJSON, writeJSON, ensureDir, now, fromRel, exists } from './util.mjs';
import { logEvent } from './history.mjs';

const dirOf = p => path.join(p.hub, '批注');
const jsonOf = (p, vid) => path.join(dirOf(p), `${vid}.json`);

export function listAnnotations(p, vid) {
  return (readJSON(jsonOf(p, vid), { items: [] }) || { items: [] }).items || [];
}

const COLOR_NAMES = {
  '#FF0000': '红', '#FF8000': '橙', '#FFFF00': '黄', '#00FF00': '绿', '#00FFFF': '青', '#0040FF': '蓝', '#FF00FF': '品红', '#FFFFFF': '白', '#000000': '黑',
  '#FF4D4F': '红', '#FFD43B': '黄', '#3BC9DB': '青',
};
export const colorName = c => COLOR_NAMES[String(c || '').toUpperCase()] || '';

export function fmtShape(s) {
  const r = n => Math.round(n);
  const c = colorName(s.颜色);
  if (s.类型 === '框') return `${c}框(${r(s.x)},${r(s.y)} ${r(s.w)}×${r(s.h)})`;
  if (s.类型 === '圈') return `${c}圈(${r(s.x)},${r(s.y)} ${r(s.w)}×${r(s.h)}，中心 ${r(s.x + s.w / 2)},${r(s.y + s.h / 2)})`;
  if (s.类型 === '箭头') return `${c}箭头(${r(s.x1)},${r(s.y1)}→${r(s.x2)},${r(s.y2)})`;
  if (s.类型 === '画笔') {
    const p = s.点 || []; if (!p.length) return `${c}画笔`;
    const xs = p.map(q => q[0]), ys = p.map(q => q[1]);
    const x = Math.min(...xs), y = Math.min(...ys);
    return `${c}画笔(范围 ${r(x)},${r(y)} ${r(Math.max(...xs) - x)}×${r(Math.max(...ys) - y)})`;
  }
  return s.类型 || '';
}
export function where(a) {
  const parts = [];
  if (a.帧 != null && a.帧 !== '') parts.push(`第 ${a.帧} 帧（${a.时间码}，${a.fps}fps）`);
  if (a.尺寸) parts.push(`画面 ${a.尺寸[0]}×${a.尺寸[1]}`);
  return parts.join('，');
}
export function annotationText(p, vid, a) {
  const shapes = (a.图形 || []).map(fmtShape).join('、');
  return [
    `${vid} 批注 ${a.id}：${a.文字 || '（没写文字）'}`,
    where(a) ? `位置：${where(a)}` : '',
    shapes ? `标记（原始像素坐标）：${shapes}` : '',
    `截图：${path.join(p.root, ...a.图.split('/'))}`,
    a.需求 ? `已建成需求 ${a.需求}` : '',
  ].filter(Boolean).join('\n');
}

function syncSection(p, vid) {
  const items = listAnnotations(p, vid);
  const text = items.map(a => `- ${a.id}${a.帧 != null && a.帧 !== '' ? ` 第 ${a.帧} 帧（${a.时间码}）` : ''}：${a.文字 || '（没写文字）'}${a.需求 ? ` → ${a.需求}` : ''}｜图 ${a.图}${(a.图形 || []).length ? `｜${a.图形.map(fmtShape).join('、')}` : ''}`).join('\n');
  setToolSection(p, vid, '批注', text);
}

export function addAnnotation(p, vid, { dataUrl, meta = {}, makeReq = true }, by = '用户') {
  const v = readCard(p, vid);
  const m = String(dataUrl || '').match(/^data:image\/(jpeg|png);base64,(.+)$/);
  if (!m) throw new Error('截图格式不对');
  ensureDir(dirOf(p));
  const doc = readJSON(jsonOf(p, vid), { version: vid, items: [] }) || { version: vid, items: [] };
  let n = 1; for (const a of doc.items) n = Math.max(n, +String(a.id).slice(1) + 1);
  const id = `A${String(n).padStart(2, '0')}`;
  const ext = m[1] === 'png' ? 'png' : 'jpg';
  const rel = `_hub/批注/${vid}-${id}.${ext}`;
  fs.writeFileSync(fromRel(p.root, rel), Buffer.from(m[2], 'base64'));
  const item = {
    id, 时间: now(), by,
    媒体: meta.媒体 || '', 帧: meta.帧 ?? '', 时间码: meta.时间码 || '', fps: meta.fps || '',
    尺寸: meta.尺寸 || null, 图形: (meta.图形 || []).map(cleanShape), 文字: String(meta.文字 || '').trim(), 图: rel, 需求: '',
  };
  if (makeReq) {

    const hasFrame = item.帧 !== '' && item.帧 != null;
    const title = (item.文字.split(/\n/)[0] || `${vid} 批注 ${id}${hasFrame ? `（第 ${item.帧} 帧）` : ''}：只画了标记，没写文字`).slice(0, 40);
    const said = item.文字 ? `用户写的：${item.文字}` : '用户没写文字，只画了标记。先看截图里标的位置判断要改什么；判断不了就问用户，别猜。';
    const r = createCard(p, 'R', {
      fields: { 标题: title, 线: v.fields.线 || '', 来源: `${vid} 批注 ${id}` },
      sections: { 说明: [`针对 ${vid}「${v.fields.标题 || ''}」的批注 ${id}。`, said, where(item) ? `位置：${where(item)}` : '', item.图形.length ? `标记（原始像素坐标）：${item.图形.map(fmtShape).join('、')}` : '', `截图：${rel}（带标记，看这张就知道指的是哪里）`].filter(Boolean).join('\n') },
      by,
    });
    item.需求 = r.id;
  }
  doc.items.push(item);
  writeJSON(jsonOf(p, vid), doc);
  syncSection(p, vid);
  logEvent(p, { 动作: '批注', 版本: vid, 批注: id, 需求: item.需求, by });
  return item;
}

export function deleteAnnotation(p, vid, aid, by = '用户') {
  const doc = readJSON(jsonOf(p, vid), null);
  if (!doc) throw new Error(`${vid} 没有批注`);
  const a = doc.items.find(x => x.id === aid);
  if (!a) throw new Error(`没有批注 ${aid}`);
  doc.items = doc.items.filter(x => x.id !== aid);
  try { if (exists(fromRel(p.root, a.图))) fs.unlinkSync(fromRel(p.root, a.图)); } catch {}
  writeJSON(jsonOf(p, vid), doc);
  syncSection(p, vid);
  let req = '';
  if (a.需求) {
    const r = tryReadCard(p, a.需求);
    if (r && r.fields.状态 === '待做') { updateCard(p, a.需求, { fields: { 状态: '作废' }, note: `来源批注 ${vid} ${aid} 已被用户删除` }, by); req = a.需求; }
  }
  updateCard(p, vid, { note: `删除了批注 ${aid}${req ? `（需求 ${req} 一并作废）` : ''}` }, '看板');
  logEvent(p, { 动作: '删除批注', 版本: vid, 批注: aid, by });
  return { removed: aid, 作废需求: req };
}

const MAX_POINTS = 1500;
function cleanShape(s) {
  const n = v => Math.round(+v || 0);
  const look = { 颜色: String(s.颜色 || '').slice(0, 9), ...(+s.粗细 > 0 ? { 粗细: Math.round(+s.粗细 * 10) / 10 } : {}) };
  if (s.类型 === '框' || s.类型 === '圈') return { 类型: s.类型, x: n(s.x), y: n(s.y), w: n(s.w), h: n(s.h), ...look };
  if (s.类型 === '箭头') return { 类型: '箭头', x1: n(s.x1), y1: n(s.y1), x2: n(s.x2), y2: n(s.y2), ...look };
  if (s.类型 === '画笔') {
    let pts = [];
    for (const q of Array.isArray(s.点) ? s.点 : []) {
      if (!Array.isArray(q) || q.length < 2) continue;
      const p = [n(q[0]), n(q[1])]; const l = pts[pts.length - 1];
      if (!l || l[0] !== p[0] || l[1] !== p[1]) pts.push(p);
    }
    if (pts.length > MAX_POINTS) { const st = Math.ceil(pts.length / MAX_POINTS); pts = pts.filter((_, i) => i % st === 0 || i === pts.length - 1); }
    return { 类型: '画笔', 点: pts, ...look };
  }
  return { 类型: String(s.类型 || '') };
}
