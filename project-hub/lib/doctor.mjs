import fs from 'node:fs';
import path from 'node:path';
import { listCards, readProjectCard, openProject, config } from './store.mjs';
import { parseCard, getAuto } from './fm.mjs';
import { readText, fromRel, rel, exists, parseTime, fmtSize, insideDir } from './util.mjs';
import { TYPES, LIVE_V, IMAGE_EXT, VIDEO_EXT } from './schema.mjs';
import { historySize } from './history.mjs';
import { whoUses } from './occupy.mjs';
import { keysOf, keyLabel, openAlt } from './chain.mjs';

const isAbsPath = r => path.isAbsolute(r) || /^[a-zA-Z]:[\\/]/.test(r) || /^\\\\/.test(r);
function checkCardPath(root, r) {
  const raw = String(r || '').trim();
  if (!raw) return 'ok';
  const abs = isAbsPath(raw) ? path.resolve(raw) : path.resolve(fromRel(root, raw));
  if (!insideDir(root, abs, { self: true })) return 'external';
  return exists(abs) ? 'ok' : 'missing';
}

export function doctor(p) {
  const out = [];
  const add = (lv, s) => out.push({ 级别: lv, 内容: s });
  const pc = readProjectCard(p);
  if (pc.errors.length) add('问题', `项目.md 头部有看不懂的行：${pc.errors.join('；')}`);

  for (const d of [p.cards, p.lines]) {
    let fsx = []; try { fsx = fs.readdirSync(d); } catch {}
    for (const f of fsx) {
      if (!f.endsWith('.md')) continue;
      const c = parseCard(readText(path.join(d, f), ''));
      if (c.errors.length) add('问题', `${f} 头部有看不懂的行：${c.errors.join('；')}`);
      if (c.fields.id && `${c.fields.id}.md` !== f) add('问题', `${f} 里写的编号是 ${c.fields.id}，和文件名不一致`);
      if (!/^([RVDWHCAJF]\d{3,}|L\d+)\.md$/.test(f)) add('提醒', `${path.basename(d)}/${f} 不是标准卡片文件名，工具会忽略它`);
    }
  }
  const cards = listCards(p);
  const ids = new Set(cards.map(c => c.id));
  const lines = new Set(cards.filter(c => c.type === 'L').map(c => c.id));
  for (const c of cards) {
    const f = c.fields;
    const T = TYPES[c.type];
    if (T && T.statuses.length && f.状态 && !T.statuses.includes(f.状态)) add('问题', `${c.id} 状态「${f.状态}」不在 ${T.statuses.join('/')} 里`);
    if (f.线 && f.线 !== '全局' && !lines.has(f.线) && c.type !== 'L') add('提醒', `${c.id} 写的线 ${f.线} 不存在`);
    if (c.type === 'V') {
      for (const k of ['文件', '存档', '小样']) for (const r of [].concat(f[k] || [])) {
        const st = checkCardPath(p.root, r);
        if (st === 'external') add('提醒', `${c.id} 的${k}指向项目外（未自动跟随）：${r}`);
        else if (st === 'missing') add(k === '存档' ? '问题' : '提醒', `${c.id} 的${k}找不到：${r}`);
      }
      if (f.基于 && !ids.has(f.基于)) add('提醒', `${c.id} 基于的 ${f.基于} 不存在`);
      const media = [].concat(f.小样 || [], f.文件 || []).some(r => [...IMAGE_EXT, ...VIDEO_EXT].includes(path.extname(r).toLowerCase()));
      if (LIVE_V.includes(f.状态) && !f.预览 && !media) add('提醒', `${c.id}（${f.状态}）没有预览也没有小样，审阅时只能读文字`);
      if (f.预览) {
        const st = checkCardPath(p.root, f.预览);
        if (st === 'external') add('提醒', `${c.id} 的预览图指向项目外（未自动跟随）：${f.预览}`);
        else if (st === 'missing') add('提醒', `${c.id} 的预览图不见了：${f.预览}`);
      }
    }
    if (c.type === 'W') {
      for (const r of [].concat(f.范围 || [])) if (!ids.has(r)) add('提醒', `${c.id} 范围里的 ${r} 不存在`);
      if (f.状态 === '进行中') {
        const hs = cards.filter(h => h.type === 'H' && h.fields.工作包 === c.id);
        const last = Math.max(parseTime(f.更新), ...hs.map(h => parseTime(h.fields.创建)));
        if (Date.now() - last > 3 * 86400000) add('提醒', `${c.id} 进行中但 3 天没有交班/更新，可能已经没人在做`);
      }
    }
    if (c.type === 'L') {
      const n = getAuto(c.body).split('\n').length;
      if (n > 30) add('提醒', `${c.id} 线卡自动区有 ${n} 行，超过 30 行：考虑把完成的需求、过版的版本收一收`);
    }
  }

  const toProjRel = r => {
    const raw = String(r || '').trim();
    if (!raw || !isAbsPath(raw)) return raw;
    const abs = path.resolve(raw);
    return insideDir(p.root, abs, { self: false }) ? rel(p.root, abs) : raw;
  };
  const normCard = v => ({
    ...v,
    fields: {
      ...v.fields,
      文件: [].concat(v.fields.文件 || []).map(toProjRel),
      小样: [].concat(v.fields.小样 || []).map(toProjRel),
    },
  });
  const alt = openAlt(cards);
  const byKey = new Map();
  const noKey = {};
  for (const v of cards.filter(c => c.type === 'V' && c.fields.状态 === '当前' && !alt.has(c.id))) {
    const l = v.fields.线 || '未归线';
    const nv = normCard(v);
    const ks = keysOf(nv);
    if (ks.length) {
      for (const k of ks) {
        const gk = `${l}\0${k}`;
        if (!byKey.has(gk)) byKey.set(gk, { l, label: keyLabel(nv, k), ids: [] });
        byKey.get(gk).ids.push(v.id);
      }
    } else {
      (noKey[l] ||= []).push(v.id);
    }
  }
  for (const { l, label, ids: vs } of byKey.values()) {
    if (vs.length >= 2) add('提醒', `线 ${l} 的「${label}」同时有 ${vs.length} 个"当前"版本（${vs.join('、')}），是不是有的已经过版了`);
  }
  for (const [l, vs] of Object.entries(noKey)) {
    if (vs.length > 2) add('提醒', `线 ${l} 同时有 ${vs.length} 个未归工程的"当前"版本（${vs.join('、')}），是不是有的已经过版了`);
  }

  const hs = historySize(p);
  const cap = (config().快照.项目总上限MB || 6000) * 1024 * 1024;
  if (hs.total > cap * 0.8) add('提醒', `_hub/历史 已用 ${fmtSize(hs.total)}（版本存档 ${fmtSize(hs.versions)}），接近上限 ${fmtSize(cap)}`);

  const pRootResolved = path.resolve(p.root).toLowerCase();
  const projNames = new Set([p.name, path.basename(path.resolve(p.root)), pc.fields.名称].filter(Boolean).map(s => String(s).trim().toLowerCase()));
  const lockBelongs = v => {
    const lp = String(v.project || '').trim();
    if (lp) {
      if (projNames.has(lp.toLowerCase())) return true;
      if (isAbsPath(lp)) return insideDir(p.root, lp, { self: true });
      try {
        const target = openProject(lp);
        if (target && path.resolve(target.root).toLowerCase() === pRootResolved) return true;
      } catch {}
      return false;
    }
    const lt = String(v.target || '').trim();
    if (lt) return isAbsPath(lt) && insideDir(p.root, lt, { self: true });
    return true;
  };
  const seenLocks = new Set();
  for (const [sw, v] of Object.entries(whoUses())) {
    if (!v.stale || !lockBelongs(v)) continue;
    const lid = v.id || sw;
    if (seenLocks.has(lid)) continue;
    seenLocks.add(lid);
    const label = sw.includes('/') ? `${sw.split('/')[0]}（锁 ${v.id || sw}）` : sw;
    add('提醒', `${label} 被「${v.by}」占用超过 2 小时（${v.since}），可能忘了释放`);
  }
  return out;
}
