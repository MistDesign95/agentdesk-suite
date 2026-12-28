import fs from 'node:fs';
import { clientEvents } from './client-events.mjs';
import { assetEvents } from './asset-history.mjs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { listCards } from './store.mjs';
import { getSection } from './fm.mjs';
import { altOf, keysOf } from './chain.mjs';
import { listAnnotations } from './annotate.mjs';
import { insideDir, rel, readJSON, withLock, writeJSON } from './util.mjs';
import { projectFile, sequenceAt, sourceKey, sourceMatcher } from './timeline-source.mjs';

const slot = p => path.join(p.state, '时间线');
const pickFile = p => path.join(slot(p), '选定.json');
const fold = value => process.platform === 'win32' ? value.toLowerCase() : value;
const normal = value => fold(value.replaceAll('\\', '/'));
const snapshotFile = (p, aep) => path.join(slot(p), createHash('sha256').update(normal(aep)).digest('hex') + '.json');
const sig = stat => `${stat.size}:${stat.mtimeMs}`;
const arr = value => [].concat(value || []);
const audioExt = /\.(?:wav|aif|aiff|mp3|m4a|aac|flac|ogg)$/i;
const epsilon = 1e-8;

export function selectedTimelineComp(p, aep) {
  const selection = readJSON(pickFile(p));
  return selection?.byAep?.[normal(aep)]?.compId ?? (selection?.aep && normal(selection.aep) === normal(aep) ? selection.compId : null);
}

const hashes = new Map();
export function fileDigest(file, stat = fs.statSync(file)) {
  const old = hashes.get(file);
  const signature = sig(stat);
  if (old?.signature === signature) return old.hash;
  const fd = fs.openSync(file, 'r');
  const buffer = Buffer.alloc(1024 * 1024);
  const h = createHash('sha256');
  try {
    let length;
    while ((length = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) h.update(buffer.subarray(0, length));
  } finally { fs.closeSync(fd); }
  if (sig(fs.statSync(file)) !== signature) throw new Error('工程在读取期间发生变化，请重试');
  const hash = h.digest('hex');
  if (hashes.size >= 128) hashes.clear();
  hashes.set(file, { signature, hash });
  return hash;
}

export function aepFromAbsolute(p, file) {
  if (!path.isAbsolute(file) || !insideDir(p.root, file) || !/\.aepx?$/i.test(file)) throw new Error('当前 AE 文件不属于所选项目');
  return projectFile(p, rel(p.root, file));
}

export function saveTimelineSnapshot(p, aep, data) {
  return withLock(p.lock, () => {
    const file = projectFile(p, aep);
    if (!/\.aepx?$/i.test(file.path) || sig(file.stat) !== data.signature) throw new Error('AEP 已变化，请重新读取时间线');
    writeJSON(snapshotFile(p, file.path), { format: 1, ...data, aep: file.path });
  });
}

export function snapshotCandidates(meta, comps, rows, delivery, selected) {
  const byId = new Map(comps.map(c => [c.id, c]));
  const found = new Map();
  function suggest(id, reason) {
    const comp = byId.get(id);
    if (!comp) return;
    const existing = found.get(id);
    if (existing) existing.reason += `、${reason}`;
    else found.set(id, { compId: id, name: comp.name, reason });
  }
  if (delivery != null) {
    const matches = comps.filter(c => c.name === delivery || String(c.id) === String(delivery));
    if (matches.length !== 1) throw new Error('交付合成无法唯一识别，请使用 AE 合成 ID');
    suggest(matches[0].id, '交付记录');
  }
  for (const id of new Set(meta.renders.map(render => render.comp))) suggest(id, '渲染队列');
  suggest(meta.active, '当前合成');
  if (selected && !found.has(selected)) suggest(selected, '已选合成');
  if (!found.size) {
    const nested = new Set(rows.filter(row => row.kind === 'precomp').map(row => row.sourceId));
    for (const comp of comps.filter(c => !nested.has(c.id))) suggest(comp.id, '顶层合成');
  }
  for (const id of [...found.keys()]) {
    const top = rows.filter(row => row.comp === id);
    if (top.length === 1 && top[0].kind === 'precomp' && !top[0].useProxy) suggest(top[0].sourceId, '输出合成的唯一预合成');
  }
  return [...found.values()];
}

function savedSnapshots(p) {
  let names;
  try { names = fs.readdirSync(slot(p)); } catch { return []; }
  return names.filter(name => /^[a-f0-9]{64}\.json$/.test(name)).map(name => {
    const data = readJSON(path.join(slot(p), name));
    if (data?.format !== 1 || !Array.isArray(data.candidates) || !Array.isArray(data.rows) || !Array.isArray(data.comps)) return null;
    try {
      const file = projectFile(p, data.aep);
      if (sig(file.stat) !== data.signature || snapshotFile(p, file.path) !== path.join(slot(p), name)) return null;
      return data;
    } catch { return null; }
  }).filter(Boolean).sort((a, b) => a.aep.localeCompare(b.aep));
}

function projectVersion(p, versions, snapshot) {
  const found = [];
  for (const card of versions) {
    if (!arr(card.fields.文件).some(file => normal(file) === normal(snapshot.aep))) continue;
    for (const archive of arr(card.fields.存档).filter(file => /\.aepx?$/i.test(file))) {
      try {
        const info = projectFile(p, archive);
        if (info.stat.size === snapshot.size && fileDigest(info.abs, info.stat) === snapshot.hash) {
          found.push(card.id);
          break;
        }
      } catch {   }
    }
  }
  return found.length === 1 ? found[0] : null;
}

function localPath(p, abs) {
  if (!abs) return null;
  return insideDir(p.root, abs) ? rel(p.root, abs) : abs.replaceAll('\\', '/');
}

const group = kind => ({ precomp: 'shot', audio: 'audio', text: 'fx', solid: 'fx' })[kind] || 'pack';
const state = card => {
  if (!card) return 'unmatched';
  const event = clientEvents(card).findLast(e => e.scope.includes('整版'));
  return event?.kind === '甲方过了' ? 'approved' : event?.kind === '已发甲方' ? 'sent' : 'current';
};

function clipTree(p, snapshot, main, versions) {
  const found = new Map(versions.map(card => [card.id, card]));
  const matchSource = sourceMatcher(p, versions);
  const comps = new Map(snapshot.comps.map(comp => [comp.id, comp]));
  const rows = new Map();
  for (const row of snapshot.rows) {
    if (!rows.has(row.comp)) rows.set(row.comp, []);
    rows.get(row.comp).push(row);
  }
  const tree = [];
  const usages = new Map();
  const related = new Set();
  const projected = snapshot.projections?.[main.id];
  const round = value => Math.round(value * 1e9) / 1e9;
  const fps = main.fps;

  function frameSpan(a, b, offset, scale) {
    if (scale > 0) return [Math.ceil((offset + scale * a) * fps - epsilon) / fps,
      Math.ceil((offset + scale * b) * fps - epsilon) / fps];

    return [(Math.floor((offset + scale * b) * fps + epsilon) + 1) / fps,
      (Math.floor((offset + scale * a) * fps + epsilon) + 1) / fps];
  }

  function visit(comp, parents, ancestry, offset, scale, visibleIn, visibleOut, remapped, prefix) {
    if (parents.includes(comp.id)) return [];
    const clips = [];
    for (const row of rows.get(comp.id) || []) {
      const [a, b] = [Math.max(0, row.inPoint), Math.min(comp.duration, row.outPoint)];
      if (b - a <= epsilon) continue;
      const branch = `${prefix}/${row.id}`;
      let spans;
      if (remapped) spans = (projected?.[branch] || []).map(([start, end]) => [start / main.fps, end / main.fps]);
      else {
        const [left, right] = frameSpan(a, b, offset, scale);
        spans = [[Math.max(visibleIn, left), Math.min(visibleOut, right)]];
      }
      spans = spans.filter(([start, end]) => end - start > epsilon);
      if (!spans.length) continue;
      const lo = spans[0][0], hi = spans.at(-1)[1];
      const input = localPath(p, row.file), proxy = localPath(p, row.proxy), file = row.useProxy ? proxy : input;
      const sequence = file && (row.useProxy ? row.proxyStill : row.isStill) === false && sequenceAt(file);
      const kind = row.kind === 'precomp' ? 'precomp' : row.hasAudio && !row.hasVideo || audioExt.test(file || '') ? 'audio'
        : sequence ? 'sequence' : file ? 'file' : row.kind === 'text' ? 'text' : 'solid';
      const match = matchSource(file, !!sequence, row.name);
      const card = found.get(match.current);
      const next = row.kind === 'precomp' && !row.useProxy ? comps.get(row.sourceId) : null;
      const id = `${main.id}${branch}`;
      const source = { path: file, kind, layer: row.name, precompPath: ancestry, originalPath: input, proxyPath: proxy,
        useProxy: !!row.useProxy, missing: !!row.missing, type: row.kind, compId: next?.id || null };
      const st = state(card);
      const children = next ? visit(next, [...parents, comp.id], [...ancestry, row.name], offset + scale * row.startTime,
        scale * row.stretch / 100, lo, hi, remapped || row.remap, branch) : [];
      const clip = { id, title: row.name, in: round(lo), out: round(hi), chain: match.chain, current: match.current,
        alts: [], state: !file && !match.current ? 'placeholder' : st, worker: card?.fields.执行人 || null, sameSource: [], source,
        match: { status: match.status, reason: match.reason, candidates: match.candidates }, children,
        spans: spans.map(([start, end]) => ({ in: round(start), out: round(end) })), timing: { in: row.inPoint, out: row.outPoint,
          start: row.startTime, stretch: row.stretch, timeRemap: !!row.remap }, enabled: row.enabled };
      clips.push(clip);
      tree.push(clip);
      if (clip.chain) related.add(clip.chain);
      const key = file ? sourceKey(sequence || { kind: 'file', path: file }) : next ? `precomp:${next.id}` : null;
      if (key) {
        if (!usages.has(key)) usages.set(key, []);
        usages.get(key).push(clip);
      }
    }
    return clips;
  }

  const top = visit(main, [], [], 0, 1, 0, main.duration, false, '');
  const assetUpdates = assetEvents(p).filter(event => event.类型 === '素材更新' && event.路径);
  for (const clip of tree) {
    if (!clip.source.path) continue;
    const projectPath = localPath(p, clip.source.path);
    const updates = assetUpdates.filter(event => normal(event.原路径 || event.路径) === normal(projectPath));
    if (updates.length) clip.assetHistory = updates.map(event => ({ kind: 'asset', time: event.时间, text: event.文本, ref: event.来源?.到货 || null }));
  }
  for (const repeat of usages.values()) for (const clip of repeat) clip.sameSource = repeat.filter(other => other !== clip).map(other => other.id);
  const history = {};
  const chainCards = new Map();
  for (const card of [...versions].reverse()) for (const key of keysOf(card)) {
    const chain = `${card.fields.线 || ''}|${key}`;
    if (!related.has(chain)) continue;
    if (!history[chain]) { history[chain] = []; chainCards.set(chain, []); }
    chainCards.get(chain).push(card);
    history[chain].push({ v: card.id, time: card.fields.创建 || null, note: getSection(card.body, '改动') || getSection(card.body, '画面'),
      thumb: card.fields.预览 || null, events: clientEvents(card).map(event => ({ ...event, kind: 'client', type: event.kind })) });
  }
  for (const clip of tree) {
    const current = found.get(clip.current);
    const g = current && altOf(current);
    if (!g) continue;
    clip.alts = (chainCards.get(clip.chain) || []).filter(card => altOf(card) === g && (card.id === current.id || ['当前', '待审', '定稿'].includes(card.fields.状态)))
      .map(card => ({ key: card.id, label: card.fields.标题, version: card.id, current: card.id === current.id }));
  }
  const tracks = top.map(clip => ({ name: clip.title, kind: group(clip.source.kind), clips: [clip] }));
  const sources = [...usages.entries()].flatMap(([, repeats]) => {
    const onTop = repeats.filter(clip => !clip.source.precompPath.length);
    return onTop.length > 1 ? [{ title: onTop[0].source.path || onTop[0].title, clips: onTop.map(clip => clip.id) }] : [];
  });
  return { tracks, sources, history, top };
}

function timelinePins(p, version, main, top, renders) {
  if (!version) return [];
  const outputs = new Set(renders.filter(render => render.comp === main.id && Math.abs(render.start) < epsilon && Math.abs(render.duration - main.duration) < epsilon)
    .flatMap(render => (render.outputs || []).map(file => normal(localPath(p, file)))));
  return listAnnotations(p, version).flatMap(annotation => {
    if (!annotation.媒体 || !outputs.has(normal(annotation.媒体))) return [];
    if (annotation.帧 === '' || annotation.帧 == null || !(Number(annotation.fps) > 0)) return [];
    const at = Number(annotation.帧) / Number(annotation.fps);
    if (!Number.isFinite(at) || at < 0 || at >= main.duration) return [];
    const active = top.filter(clip => clip.spans.some(span => span.in <= at && at < span.out) && clip.source.kind === 'precomp');
    return [{ at, feedback: annotation.需求 || `${version} ${annotation.id}`, text: annotation.文字 || '', clip: active.length === 1 ? active[0].id : null }];
  });
}

export function timelineData(p) {
  const snapshots = savedSnapshots(p);
  const pick = readJSON(pickFile(p));
  const candidates = snapshots.flatMap(snapshot => snapshot.candidates.map(row => ({ aep: snapshot.aep, ...row })));
  const snapshot = pick && snapshots.find(item => normal(item.aep) === normal(pick.aep));
  const main = snapshot?.comps.find(comp => comp.id === pick.compId && snapshot.candidates.some(candidate => candidate.compId === comp.id));
  const empty = { project: p.name, needComp: true, candidates };
  if (!main) {
    const reason = !candidates.length || (pick && !snapshot) ? '工程尚未读取或已变化。请在 AE 打开并保存该工程，再运行 hub timeline capture。'
      : pick ? '已选合成在新工程中找不到，请重新选择。' : '请选择要在群里显示的时间线合成。';
    return { ...empty, reason };
  }
  const versions = listCards(p, { type: 'V' });
  const renderedAt = snapshot.renders.filter(render => render.comp === main.id && Number.isFinite(render.renderedAt)).reduce((latest, render) => Math.max(latest, render.renderedAt), 0) || null;
  const version = projectVersion(p, versions, snapshot);
  const { top, ...content } = clipTree(p, snapshot, main, versions);
  return { project: p.name, needComp: false, candidates, comp: { aep: snapshot.aep, compId: main.id, name: main.name,
    version, duration: main.duration, fps: main.fps, displayStartTime: main.displayStartTime, renderedAt },
    ...content, pins: timelinePins(p, version, main, top, snapshot.renders) };
}

export function setTimelineComp(p, pick) {
  if (typeof pick?.aep !== 'string' || !Number.isSafeInteger(pick?.compId) || pick.compId < 1) throw new Error('请选择有效的工程和合成');
  withLock(p.lock, () => {
    const snapshots = savedSnapshots(p);
    const snapshot = snapshots.find(item => normal(item.aep) === normal(pick.aep));
    if (!snapshot?.candidates.some(candidate => candidate.compId === pick.compId)) throw new Error('该候选合成已失效，请刷新后重选');
    const previous = readJSON(pickFile(p));
    const choice = { aep: snapshot.aep, compId: pick.compId };
    const byAep = { ...previous?.byAep, [normal(choice.aep)]: choice };
    writeJSON(pickFile(p), { ...choice, byAep });
  });
  return timelineData(p);
}
