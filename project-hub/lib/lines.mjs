import fs from 'node:fs';
import path from 'node:path';
import { listCards, readCard, tryReadCard, updateCard, cardPath, setToolSection, noteCard } from './store.mjs';
import { getSection } from './fm.mjs';
import { parseCard, serializeCard, appendToSection } from './fm.mjs';
import { TYPES, isUser, LINE_STATUSES } from './schema.mjs';
import { withLock, now, ensureDir, exists, writeAtomic, splitList, readText } from './util.mjs';

export const deletedLinesDir = p => path.join(p.lines, '已删除');

function needLine(p, id) {
  const l = tryReadCard(p, String(id || '').toUpperCase());
  if (!l || l.type !== 'L') throw new Error(`没有这条线：${id}`);
  return l;
}

export function editLine(p, id, ch = {}, by) {
  const l = needLine(p, id);
  const fields = {}; const sections = {};
  if (ch.名称 !== undefined) {
    const n = String(ch.名称).trim();
    if (!n) throw new Error('执行线要有名称');
    if (n !== l.fields.名称) {
      if (/^(全局|未归线)$/.test(n) || /^L\d+$/i.test(n)) throw new Error(`「${n}」不能当线名（会和编号、全局混在一起）`);
      const dup = listCards(p, { type: 'L' }).find(x => x.id !== l.id && x.fields.名称 === n);
      if (dup) throw new Error(`已经有叫「${n}」的线：${dup.id}`);
      fields.名称 = n;
    }
  }
  if (ch.路径 !== undefined) fields.路径 = splitList(ch.路径);
  if (ch.镜头 !== undefined) fields.镜头 = ch.镜头;
  if (ch.状态 !== undefined && ch.状态 !== '') {
    if (!LINE_STATUSES.includes(ch.状态)) throw new Error(`线的状态只能是：${LINE_STATUSES.join(' / ')}`);
    fields.状态 = ch.状态;
  }
  if (ch.目标 !== undefined) sections.目标 = String(ch.目标);
  return updateCard(p, l.id, { fields, sections }, by);
}

export const SPEC = '审阅规格';
export function reviewSpec(p, lineId) {
  const l = lineId && tryReadCard(p, String(lineId).toUpperCase());
  return l && l.type === 'L' ? getSection(l.body, SPEC).trim() : '';
}
export function setReviewSpec(p, lineId, text, { 原话 = '' } = {}, by) {
  if (!by) throw new Error('要写明是谁（--by …）');
  const l = needLine(p, lineId); const spec = String(text || '').replace(/\\n/g, '\n').trim();
  if (spec.length < 6) throw new Error('审阅规格写具体：看什么（成片 / 关键帧 / 局部）、什么格式和尺寸、哪几帧、跟哪版或哪张参考图对照');
  const old = getSection(l.body, SPEC).trim(); const quote = String(原话 || '').trim();
  if (old === spec) return { card: l, changed: false };
  if (old && !isUser(by) && !quote) throw new Error(`${l.id} 已有审阅规格，只有用户能改：用户说了要换，带上他的原话 --原话 "…"（执行人不能自己换）`);
  setToolSection(p, l.id, SPEC, spec);
  const how = !old ? '首次写审阅规格' : isUser(by) ? '改了审阅规格' : `按用户原话改审阅规格：「${quote.replace(/\s+/g, ' ').slice(0, 300)}」`;
  noteCard(p, l.id, `${how}：${spec.replace(/\s+/g, ' ').slice(0, 300)}`, by);
  return { card: readCard(p, l.id), changed: true, first: !old };
}

export function lineDeleteInfo(p, id) {
  const l = needLine(p, id);
  const all = listCards(p);
  const cards = all.filter(c => c.type !== 'L' && c.fields.线 === l.id);
  const 按类 = {};
  for (const c of cards) { const k = TYPES[c.type]?.name || c.type; 按类[k] = (按类[k] || 0) + 1; }
  const lines = all.filter(c => c.type === 'L' && c.id !== l.id);
  return {
    id: l.id, 名称: l.fields.名称, 卡数: cards.length, 按类, 卡: cards.map(c => c.id),
    上游引用: lines.filter(x => splitList(x.fields.上游).includes(l.id)).map(x => x.id),
    其他线: lines.map(x => ({ id: x.id, 名称: x.fields.名称 })),
    去处: deletedLinesDir(p),
  };
}

export function deleteLine(p, id, { 挪到 = '' } = {}, by) {
  if (!isUser(by)) throw new Error('删除执行线只有用户能做：请用户在看板上点线名旁的「⋯」→「删除这条线」');
  const l0 = needLine(p, id);
  const to = 挪到 && 挪到 !== '_' && 挪到 !== '未归线' ? String(挪到).toUpperCase() : '';
  if (to === l0.id) throw new Error('不能挪到要删的这条线上');
  if (to) needLine(p, to);
  return withLock(p.lock, () => {
    const l = readCard(p, l0.id);
    const name = l.fields.名称;
    const moved = []; const ups = [];
    for (const c of listCards(p)) {
      if (c.id === l.id) continue;
      if (c.type === 'L') {
        const up = splitList(c.fields.上游);
        if (!up.includes(l.id)) continue;
        const body = appendToSection(c.body, '记录', `- ${now()} ${by} 上游 ${l.id}（${name}）删除了，去掉这层关系`);
        writeAtomic(c.file, serializeCard({ ...c.fields, 上游: up.filter(x => x !== l.id), 更新: now() }, body, c.order));
        ups.push(c.id); continue;
      }
      if (c.fields.线 !== l.id) continue;
      const body = appendToSection(c.body, '记录', `- ${now()} ${by} 执行线 ${l.id}（${name}）删除了，这张卡挪到${to ? ` ${to}` : '「未归线」'}`);
      writeAtomic(c.file, serializeCard({ ...c.fields, 线: to, 更新: now() }, body, c.order));
      moved.push(c.id);
    }
    const dir = deletedLinesDir(p); ensureDir(dir);
    let dst = path.join(dir, `${l.id}.md`);
    for (let i = 2; exists(dst); i++) dst = path.join(dir, `${l.id}_${i}.md`);
    const f = { ...l.fields, 删除: now(), 删除挪到: to || '未归线', 删除挪走: moved, 删除上游于: ups };
    const body = appendToSection(l.body, '记录', `- ${now()} ${by} 删除这条线；${moved.length} 张卡挪到${to || '「未归线」'}${moved.length ? `：${moved.slice(0, 30).join(',')}${moved.length > 30 ? ' 等' : ''}` : ''}`);
    writeAtomic(dst, serializeCard(f, body, [...l.order, '删除', '删除挪到', '删除挪走', '删除上游于']));
    fs.unlinkSync(l.file);
    return { id: l.id, 名称: name, 挪到: to, 卡: moved, 存在: dst };
  });
}

export function listDeletedLines(p) {
  const dir = deletedLinesDir(p);
  let fsx = []; try { fsx = fs.readdirSync(dir); } catch {}
  const out = [];
  for (const n of fsx) {
    const m = n.match(/^(L\d+)(?:_\d+)?\.md$/); if (!m) continue;
    try {
      const c = parseCard(readText(path.join(dir, n), ''));
      out.push({ id: m[1], 文件: path.join(dir, n), 名称: c.fields.名称 || '', 删除: c.fields.删除 || '', 挪到: c.fields.删除挪到 || '未归线', 卡数: splitList(c.fields.删除挪走).length });
    } catch {}
  }
  return out.sort((a, b) => String(b.删除).localeCompare(String(a.删除)));
}

export function restoreLine(p, id, by) {
  if (!by) throw new Error('要写明是谁（--by …）');
  const lid = String(id || '').toUpperCase();
  const hit = listDeletedLines(p).find(x => x.id === lid);
  if (!hit) throw new Error(`没有删掉的线 ${id}${listDeletedLines(p).length ? `（删掉的有：${listDeletedLines(p).map(x => `${x.id} ${x.名称}`).join('、')}）` : ''}`);
  if (exists(cardPath(p, lid))) throw new Error(`${lid} 已经在了，不用恢复`);
  const dup = listCards(p, { type: 'L' }).find(x => x.fields.名称 === hit.名称);
  if (dup) throw new Error(`已经有叫「${hit.名称}」的线（${dup.id}），先把那条改个名再恢复`);
  return withLock(p.lock, () => {
    const c = parseCard(readText(hit.文件, ''));
    const from = c.fields.删除挪到 === '未归线' ? '' : (c.fields.删除挪到 || '');
    const back = [];
    for (const cid of splitList(c.fields.删除挪走)) {
      const x = tryReadCard(p, cid); if (!x || (x.fields.线 || '') !== from) continue;
      const body = appendToSection(x.body, '记录', `- ${now()} ${by} 执行线 ${lid}（${hit.名称}）恢复了，这张卡挪回来`);
      writeAtomic(x.file, serializeCard({ ...x.fields, 线: lid, 更新: now() }, body, x.order));
      back.push(cid);
    }

    for (const uid of splitList(c.fields.删除上游于)) {
      const u = tryReadCard(p, uid); if (!u || u.type !== 'L') continue;
      const up = splitList(u.fields.上游); if (up.includes(lid)) continue;
      const body = appendToSection(u.body, '记录', `- ${now()} ${by} 上游 ${lid}（${hit.名称}）恢复了，关系接回来`);
      writeAtomic(u.file, serializeCard({ ...u.fields, 上游: [...up, lid], 更新: now() }, body, u.order));
    }
    const f = { ...c.fields, 更新: now() }; delete f.删除; delete f.删除挪到; delete f.删除挪走; delete f.删除上游于;
    const body = appendToSection(c.body, '记录', `- ${now()} ${by} 恢复这条线${back.length ? `；${back.length} 张卡挪回来` : ''}`);
    ensureDir(p.lines);
    fs.writeFileSync(cardPath(p, lid), serializeCard(f, body, c.order), { encoding: 'utf8', flag: 'wx' });
    fs.unlinkSync(hit.文件);
    return { id: lid, 名称: hit.名称, 卡: back };
  });
}
