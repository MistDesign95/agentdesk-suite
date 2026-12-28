import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildBoard } from './board.mjs';
import { buildFlow, pickFlow } from './flow.mjs';

const notifyType = /^[VF]\d+$/;
const cardName = /^([A-Z]\d+)\.md$/;
const imageFile = /\.(?:jpg|jpeg|png|webp|gif)$/i;

const RANK = { 待审: 0, 当前: 1, 定稿: 2, 过版: 3, 废弃: 3 };
export function keyTurn(id, before, after) {
  if (id.startsWith('F')) return false;
  if (after === '定稿' || after === '废弃') return before !== after;
  return !!before && before in RANK && (after === '待审' || after === '当前') && RANK[before] > RANK[after];
}
export function important(id, before, after) { return id.startsWith('F') || keyTurn(id, before, after); }
const flat = (value, limit = 120) => String([].concat(value || []).join('、')).replace(/\s+/g, ' ').trim().slice(0, limit);

function inside(root, candidate) {
  try {
    const resolved = fs.realpathSync(candidate);
    const rel = path.relative(root, resolved);
    return rel && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel) ? resolved : null;
  } catch { return null; }
}

export async function connectHub(store, toolDir) {
  const load = name => import(pathToFileURL(path.join(toolDir, 'lib', name + '.mjs')).href);
  let hub, hq, shots, fm, timelineMod, assets, unavailable;
  try {
    [hub, hq, fm] = await Promise.all([load('store'), load('hq'), load('fm')]);
    try { shots = await load('shot'); } catch {  }
    try { timelineMod = await load('timeline'); } catch {  }
    try { assets = await load('asset-history'); } catch {  }
  } catch (error) { unavailable = '台账接口未就绪：' + error.message; }
  const projects = new Map();

  function resolveProject(name) {
    if (unavailable) throw new Error(unavailable);
    if (!name || /[\\/:*?"<>|\x00-\x1f]/.test(name) || name === '.' || name === '..') throw new Error('请填写协作根目录下的项目文件夹名');
    if (!hub.isConfigured()) throw new Error('请先在项目台账设置协作根目录');
    const root = fs.realpathSync(hub.collabRoot());
    const dir = inside(root, path.join(root, name));
    if (!dir || !inside(dir, path.join(dir, '_hub', '项目.md'))) throw new Error('找不到绑定项目「' + name + '」，请检查文件夹名');
    return hub.projectAt(dir);
  }
  function groupView(group) {
    if (!group) return group;
    const name = group.project?.trim();
    if (!name) return { ...group, hubBound: false };
    try {
      resolveProject(name);
      return { ...group, hubBound: true };
    } catch (err) {

      return { ...group, hubBound: false, hubIssue: name === '无' ? '' : err.message };
    }
  }
  function read(p, id) {
    if (!/^[A-Z]\d+$/.test(id)) return null;
    try {
      if (!inside(p.root, hub.cardPath(p, id))) return null;
      return hub.tryReadCard(p, id);
    } catch { return null; }
  }
  function preview(p, card) {
    if (card.type !== 'V') return null;
    const candidates = [path.join(p.previews, card.id + '.jpg'), ...[].concat(card.fields.预览 || [], card.fields.小样 || [])];
    for (const field of candidates) {
      if (!imageFile.test(field)) continue;
      const file = inside(p.root, path.resolve(p.root, field));
      if (file && imageFile.test(file) && fs.statSync(file).isFile()) return file;
    }
    return null;
  }

  const REVIEW_FILE = /\.(?:jpg|jpeg|png|webp|gif|mp4|mov|m4v|mkv|webm|avi|pdf)$/i;
  function versionFiles(projectName, id) {
    const p = resolveProject(projectName);
    id = String(id || '').trim().toUpperCase();
    if (!/^V\d+$/.test(id)) throw new Error('--version 要写版本卡号，比如 V001');
    const card = read(p, id);
    if (!card) throw new Error(`台账项目「${projectName}」里没有 ${id}`);
    const pick = list => [].concat(list || []).map(x => inside(p.root, path.resolve(p.root, String(x)))).filter(f => f && fs.statSync(f).isFile());
    let files = [...pick(card.fields.小样), ...pick(card.fields.预览)];
    const pv = preview(p, card); if (pv) files.push(pv);
    if (!files.length) files = pick(card.fields.文件).filter(f => REVIEW_FILE.test(f));
    files = [...new Set(files)];
    if (!files.length) throw new Error(`${id} 卡里没有可审的小样、预览或图片视频文件`);
    return { id, title: flat(card.fields.标题 || id, 60), status: flat(card.fields.状态), files };
  }
  function shotLabels(p, card) {
    if (card.fields.镜头?.length) return flat(card.fields.镜头);
    const pending = card.type === 'V' ? [].concat(card.fields.解决 || []) : [card.fields.上级];
    const found = new Set();
    for (let id of pending) {
      const seen = new Set();
      while (/^R\d+$/.test(id) && !seen.has(id)) {
        seen.add(id);
        const req = read(p, id);
        if (!req) break;
        if (req.fields.镜头?.length) { for (const shot of [].concat(req.fields.镜头)) found.add(shot); break; }
        id = req.fields.上级;
      }
    }
    return flat([...found]);
  }
  function summary(p, card, before) {
    const f = card.fields;
    const last = (fm.getSection(card.body, '记录') || '').trim().split('\n').at(-1) || '';
    const actor = last.match(/^-\s*\d{4}-\d\d-\d\d \d\d:\d\d(?::\d\d)?\s+(\S+)\s/)?.[1];
    const state = flat(f.状态);
    const change = before === null ? '新建' + (state ? ' · ' + state : '') : (before && state && before !== state ? before + ' → ' + state : before && before === state ? state + ' · 内容更新' : state || '更新');
    return [card.id + ' ' + flat(f.类型 || '执行线') + '「' + flat(f.标题 || f.名称 || card.id) + '」', change, flat(f.线), shotLabels(p, card),
      f.解决?.length ? '解决 ' + flat(f.解决) : '', actor ? '记录人 ' + flat(actor, 30) : ''].filter(Boolean).join(' ｜ ');
  }
  function ids(p) {
    const result = [];
    for (const dir of [p.cards, p.lines]) {
      if (!inside(p.root, dir)) continue;
      for (const file of fs.readdirSync(dir)) {
        const id = cardName.exec(file)?.[1];
        if (id && (dir === p.lines) === id.startsWith('L')) result.push(id);
      }
    }
    return result;
  }
  function start(name, p) {
    const state = { handles: [], pending: new Map(), seen: new Map(), groups: [], root: p.root, dirty: false, assetStamp: null };

    state.assetUpdates = () => {
      if (!assets) return;
      const file = assets.assetHistoryFile(p);
      if (!inside(p.root, file)) { state.assetStamp = null; return; }
      let stat;
      try { stat = fs.statSync(file); }
      catch (error) {

        if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
        state.assetStamp = null;
        return;
      }
      const stamp = JSON.stringify([stat.mtimeMs, stat.size, state.groups.map(g => [g.id, g.hub_feed, g.created])]);
      if (state.assetStamp === stamp) return;
      for (const event of assets.assetEvents(p)) {
        if (!event.id || !event.文本 || !event.stamp) continue;
        for (const g of state.groups) {

          if (g.hub_feed && Number.isFinite(g.created) && g.created > 0 && event.stamp >= g.created) {
            store.publishAssetEvent(g.id, name, event, Number(g.hub_feed) === 2);
          }
        }
      }
      state.assetStamp = stamp;
    };
    const remember = card => ({ state: flat(card.fields.状态), time: card.mtime });
    function changed(id) {
      const card = read(p, id);
      const old = state.seen.get(id);
      if (!card) { state.seen.delete(id); return; }
      if (old?.time === card.mtime) return;
      state.seen.set(id, remember(card));

      const now = flat(card.fields.状态);

      const worth = notifyType.test(id) && (!old || old.state !== now || id.startsWith('F'));
      const loud = worth && important(id, old?.state, now), key = worth && keyTurn(id, old?.state, now);
      const contentOnly = !!old && old.state === now;
      for (const g of state.groups) {
        if (g.hub_feed && worth && !(contentOnly && Number(g.hub_feed) !== 2)) store.publishHub(g.id, name, id, old?.state ?? null, !!preview(p, card), before => summary(p, card, before), Number(g.hub_feed) === 2 && !loud, key && Number(g.hub_feed) === 2);
        if (worth) try { store.hubUpdated?.(g.id); } catch (e) { console.error('[recur hub]', e.message); }
        store.ev.emit('event', { type: 'hub', gid: g.id });
      }
    }
    function queue(id) {
      clearTimeout(state.pending.get(id));
      state.pending.set(id, setTimeout(() => {
        state.pending.delete(id);
        try { changed(id); } catch (e) { console.error('台账卡片读取失败', name, id, e.message); }
      }, 130));
    }
    state.close = () => {
      for (const watcher of state.handles) watcher.close();
      for (const timer of state.pending.values()) clearTimeout(timer);
    };
    try {
      for (const dir of [p.cards, p.lines, ...(assets && inside(p.root, path.dirname(assets.assetHistoryFile(p))) ? [path.dirname(assets.assetHistoryFile(p))] : [])]) {
        if (!inside(p.root, dir)) throw new Error('找不到卡片或执行线目录');
        const watcher = fs.watch(dir, (_event, filename) => {
          if (assets && dir === path.dirname(assets.assetHistoryFile(p))) { try { state.assetUpdates(); } catch {  } return; }
          if (!filename) { for (const id of ids(p)) queue(id); return; }
          const id = cardName.exec(String(filename))?.[1];
          if (id) queue(id);
        });
        watcher.on('error', () => { state.dirty = true; });
        state.handles.push(watcher);
      }
      for (const id of ids(p)) {
        const card = read(p, id);
        if (card) state.seen.set(id, remember(card));
      }
    } catch (error) { state.close(); throw error; }
    return state;
  }
  function sync() {
    const bindings = new Map();
    for (const group of store.hubBindings()) {
      if (!bindings.has(group.project)) bindings.set(group.project, []);
      bindings.get(group.project).push(group);
    }
    for (const [name, state] of projects) {
      if (!bindings.has(name) || state.dirty) { state.close(); projects.delete(name); }
    }
    for (const [name, groups] of bindings) {
      try {
        if (!projects.has(name)) projects.set(name, start(name, resolveProject(name)));
        projects.get(name).groups = groups;
        projects.get(name).assetUpdates();
      } catch {  }
    }
  }
  sync();
  const listener = e => { if (e.type === 'groups') sync(); };
  store.ev.on('event', listener);
  const retry = setInterval(sync, 30000);
  retry.unref();

  function panel(p) {
    const cards = ids(p).map(id => read(p, id)).filter(Boolean);
    const info = hq.hqInfo(p);
    const stages = cards.filter(c => c.type === 'W' && c.fields.状态 !== '关闭').map(w => hq.packStage(p, w, cards, info));
    const row = s => ({ id: s.id, title: s.标题, status: s.阶段 });
    return {
      waiting: stages.filter(s => s.谁 === '你' || (s.谁 === '中台' && s.步 !== '送审' && !info.放权.includes(s.步))).map(row),
      running: stages.filter(s => s.状态 === '进行中').map(row),

      notes: cards.filter(c => c.type === 'C' && flat(c.fields.状态) === '未确认' && /^desk /.test(flat(c.fields.来源)))
        .sort((a, b) => b.mtime - a.mtime).slice(0, 30).map(c => ({ id: c.id, title: flat(c.fields.标题) + (c.fields.镜头 ? ' · ' + flat(c.fields.镜头) : ''), status: flat(c.fields.来源).replace(/^desk /, '') })),
      shots: shots ? shots.shotSummaries(shots.indexShots(cards)) : null,
      recent: cards.sort((a, b) => b.mtime - a.mtime || b.id.localeCompare(a.id)).slice(0, 20)
        .map(c => ({ id: c.id, title: flat(c.fields.标题 || c.fields.名称), status: flat(c.fields.状态), time: c.mtime })),
      watching: !!projects.get(p.name) && !projects.get(p.name).dirty
    };
  }

  function timeline(p) { return typeof timelineMod?.timelineData === 'function' ? timelineMod.timelineData(p) : null; }

  function board(p) {
    if (checkMod === undefined) load('check').then(m => { checkMod = m; }, () => { checkMod = null; });
    const live = liveVersions(p);
    const b = buildBoard(ids(p).map(id => read(p, id)).filter(Boolean), { indexShots: shots?.indexShots, live, reviewOf: checkMod?.lastUserReview });
    return { ...b, liveKnown: !!live };
  }
  function setTimelineComp(p, pick) { if (typeof timelineMod?.setTimelineComp !== 'function') throw new Error('台账还没有选时间线合成的接口'); return timelineMod.setTimelineComp(p, pick); }

  let checkMod;
  const shotNum = s => Number(String(s).match(/(\d+)\s*$/)?.[1] ?? NaN);
  function matchShot(want, all) {
    const w = String(want || '').trim().toLowerCase();
    if (all.includes(w)) return w;
    const n = shotNum(w);
    const hit = Number.isFinite(n) ? all.filter(s => shotNum(s) === n) : [];
    if (hit.length === 1) return hit[0];
    throw new Error(hit.length ? `「${want}」对得上多个镜头：${hit.join('、')}，写全名` : `没有镜头「${want}」。本项目的镜头：${all.join('、') || '（还没有）'}`);
  }

  function liveVersions(p) {
    try {
      const d = timeline(p); if (!d || !d.tracks) return null;
      const out = new Set(); const walk = clips => { for (const c of clips || []) { if (c.current) out.add(c.current); walk(c.children); } };
      for (const t of d.tracks) walk(t.clips);
      return out;
    } catch { return null; }
  }
  async function shotData(name, want) {
    const p = resolveProject(name);
    if (!shots) throw new Error('台账版本太老，没有镜头接口');
    if (checkMod === undefined) { try { checkMod = await load('check'); } catch { checkMod = null; } }
    const cards = ids(p).map(id => read(p, id)).filter(Boolean);
    const index = shots.indexShots(cards);
    const list = shots.shotSummaries(index);
    if (!want) return { project: p.name, list };
    const shot = matchShot(want, index.allShots);
    const view = shots.shotDetail(index, shot);
    const byId = new Map(cards.map(c => [c.id, c]));
    const sec = (c, name) => (fm.getSection(c.body || '', name) || '').trim();
    const reqOut = id => { const c = byId.get(id); if (!c) return null;
      return { id, title: flat(c.fields.标题, 200), status: flat(c.fields.状态), line: flat(c.fields.线), source: flat(c.fields.来源, 200), parent: flat(c.fields.上级), object: flat(c.fields.对象),
        shots: flat(c.fields.镜头), note: sec(c, '说明'), progress: sec(c, '进度') }; };
    const live = liveVersions(p);
    const verOut = id => { const c = byId.get(id); if (!c) return null;
      const review = checkMod?.lastUserReview ? checkMod.lastUserReview(c) : '';
      return { id, title: flat(c.fields.标题, 200), status: flat(c.fields.状态), line: flat(c.fields.线), part: flat(c.fields.部件), worker: flat(c.fields.执行人),
        time: flat(c.fields.创建), files: [].concat(c.fields.文件 || []), change: sec(c, '改动'), left: sec(c, '遗留'),
        approved: c.fields.状态 === '定稿' || review === '认可', review, live: live ? live.has(id) : null }; };
    const lines = view.执行线.map(l => ({ id: l.id, name: l.名称,
      reqs: l.需求.map(r => reqOut(r.id)).filter(Boolean),
      versions: [...new Set([...l.关联版本, ...l.现行版本].map(v => v.id))].map(verOut).filter(Boolean)
        .sort((a, b) => shotNum(b.id) - shotNum(a.id)) }));
    const feedback = cards.filter(c => c.type === 'F' && !['空', '全部完成'].includes(flat(c.fields.状态)))
      .map(c => ({ id: c.id, title: flat(c.fields.标题, 120), status: flat(c.fields.状态), todo: sec(c, '待办') }));
    return { project: p.name, shot, roots: view.主需求.map(r => reqOut(r.id)).filter(Boolean), lines, feedback, liveKnown: !!live, list };
  }

  function flowData(name, { shot, file } = {}) {
    const p = resolveProject(name);
    const cards = ids(p).map(id => read(p, id)).filter(Boolean);
    const shotMap = new Map();
    let allShots = [];
    if (shots) {
      const index = shots.indexShots(cards);
      allShots = index.allShots;
      for (const s of allShots) {
        let view; try { view = shots.shotDetail(index, s); } catch { continue; }
        for (const l of view.执行线 || []) for (const v of [...(l.关联版本 || []), ...(l.现行版本 || [])]) {
          if (!shotMap.has(v.id)) shotMap.set(v.id, new Set());
          shotMap.get(v.id).add(s);
        }
      }
    }

    const byNum = new Map(allShots.map(s => [shotNum(s), s]));
    const own = c => {
      const out = new Set([].concat(c.fields.镜头 || []).map(String));
      for (const s of String(shotLabels(p, c) || '').split('、')) if (s) out.add(s);
      for (const m of flat(c.fields.标题, 400).matchAll(/(?<![A-Za-z0-9])(?:[Ss][Cc]?|镜头\s*)0*(\d{1,3})(?![0-9])/g)) { const s = byNum.get(Number(m[1])); if (s) out.add(s); }
      return [...out];
    };
    const ownMap = new Map(cards.filter(c => c.type === 'V').map(c => [c.id, own(c)]));
    const flow = buildFlow(cards, { root: p.root, live: liveVersions(p), shotsOf: id => ({ own: ownMap.get(id) || [], wide: [...(shotMap.get(id) || [])] }) });
    const want = shot ? matchShot(shot, allShots.length ? allShots : Object.keys(flow.byShot)) : null;
    return { project: p.name, shot: want, nodes: pickFlow(flow, { shot: want, file }), total: flow.nodes.length, shots: Object.keys(flow.byShot) };
  }

  let briefMod;
  async function pointer(name, id) {
    const p = resolveProject(name);
    if (briefMod === undefined) { try { briefMod = await load('brief'); } catch { briefMod = null; } }
    if (typeof briefMod?.pointerLine !== 'function') throw new Error('台账版本太老，没有复制指令接口');
    return briefMod.pointerLine(p, id);
  }
  function cardText(name, id) {
    const p = resolveProject(name);
    const c = read(p, String(id || '').trim().toUpperCase());
    if (!c) throw new Error(`台账项目「${name}」里没有 ${id}`);
    return fs.readFileSync(hub.cardPath(p, c.id), 'utf8');
  }

  const REVIEW_MEDIA = /\.(?:mp4|m4v|mov|webm|mkv|jpg|jpeg|png|webp|gif)$/i;
  const REVIEW_VIDEO = /\.(?:mp4|m4v|mov|webm|mkv)$/i;
  let reviewMods;
  async function reviewLib() {
    if (reviewMods) return reviewMods;
    const [annotate, media, rollupMod, schema] = await Promise.all([load('annotate'), load('media'), load('rollup'), load('schema')]);
    return (reviewMods = { annotate, media, rollup: rollupMod.rollup, USER: schema.USER || '用户' });
  }
  const relOf = (p, abs) => path.relative(p.root, abs).split(path.sep).join('/');
  function reviewCard(p, id) {
    const card = read(p, String(id || '').toUpperCase());
    if (!card || card.type !== 'V') throw new Error('台账里没有这张版本卡');
    return card;
  }

  function reviewMedia(p, card) {
    const out = [];
    for (const x of [].concat(card.fields.小样 || [], card.fields.文件 || [])) {
      if (!REVIEW_MEDIA.test(String(x))) continue;
      const abs = inside(p.root, path.resolve(p.root, String(x)));
      if (!abs) continue;
      let st; try { st = fs.statSync(abs); } catch { continue; }
      if (!st.isFile()) continue;
      const rel = relOf(p, abs);
      if (!out.some(m => m.rel === rel)) out.push({ rel, name: path.basename(abs), video: REVIEW_VIDEO.test(abs), size: st.size });
    }
    return out;
  }
  async function review(name, id) {
    const p = resolveProject(name);
    const card = reviewCard(p, id);
    const { annotate } = await reviewLib();
    const annotations = annotate.listAnnotations(p, card.id).map(a => ({ ...a, 说明: annotate.annotationText(p, card.id, a) }));
    let spec = ''; try { spec = flat(hub.readProjectCard(p).fields.规格); } catch { }
    return { id: card.id, title: flat(card.fields.标题 || card.id, 200), status: flat(card.fields.状态), line: flat(card.fields.线), shots: shotLabels(p, card), spec, media: reviewMedia(p, card), annotations };
  }

  async function reviewFile(name, id, rel) {
    const p = resolveProject(name);
    const card = reviewCard(p, id);
    rel = String(rel || '').replace(/\\/g, '/');
    if (reviewMedia(p, card).some(m => m.rel === rel)) return path.resolve(p.root, rel);
    const { annotate } = await reviewLib();
    if (annotate.listAnnotations(p, card.id).some(a => a.图 === rel)) { const abs = inside(p.root, path.resolve(p.root, rel)); if (abs) return abs; }
    throw new Error('这个文件不属于这张版本卡');
  }

  async function videoInfoFile(abs) {
    if (!REVIEW_VIDEO.test(String(abs || ''))) return null;
    try { const { media } = await reviewLib(); return media.videoInfo(abs); } catch { return null; }
  }
  async function reviewVideoInfo(name, id, rel) {
    const abs = await reviewFile(name, id, rel);
    const { media } = await reviewLib();
    return media.videoInfo(abs);
  }
  async function annotateVersion(name, id, { dataUrl, meta, makeReq } = {}) {
    const p = resolveProject(name);
    const card = reviewCard(p, id);
    const { annotate, rollup, USER } = await reviewLib();
    const a = annotate.addAnnotation(p, card.id, { dataUrl, meta, makeReq: makeReq !== false }, USER);
    try { rollup(p); } catch {  }
    return { ...a, 说明: annotate.annotationText(p, card.id, a) };
  }
  async function unannotateVersion(name, id, aid) {
    const p = resolveProject(name);
    const card = reviewCard(p, id);
    const { annotate, rollup, USER } = await reviewLib();
    const r = annotate.deleteAnnotation(p, card.id, String(aid || ''), USER);
    try { rollup(p); } catch { }
    return r;
  }

  function expertFor(role) {
    const name = String(role || '').trim();
    if (!name || unavailable || /[\\/:*?"<>|]/.test(name)) return null;
    try {
      const file = path.join(fs.realpathSync(hub.collabRoot()), '_专家', name + '.md');
      if (!fs.existsSync(file)) return null;
      const status = /^状态:\s*(\S+)/m.exec(fs.readFileSync(file, 'utf8'))?.[1] || '';
      return status === '停用' ? null : { name, status };
    } catch { return null; }
  }
  function expertNames() {
    if (unavailable) return [];
    try { const dir = path.join(fs.realpathSync(hub.collabRoot()), '_专家'); return fs.readdirSync(dir).filter(n => n.endsWith('.md') && !/^[._]/.test(n)).map(n => n.slice(0, -3)).filter(n => expertFor(n)); } catch { return []; }
  }

  let lifeMods;
  async function lifeLib() {
    if (unavailable) throw new Error(unavailable);
    if (!hub.isConfigured()) throw new Error('请先在项目台账设置协作根目录');
    if (lifeMods) return lifeMods;
    const [scan, roll, entry, schema] = await Promise.all([load('scan'), load('rollup'), load('entry'), load('schema')]);
    return (lifeMods = { scan, roll, entry, USER: schema.USER || '用户', STATUSES: schema.PROJECT_STATUSES || ['进行中', '已完成', '已归档'] });
  }
  const badFolder = name => !name || /[\\/:*?"<>|\x00-\x1f]/.test(name) || /^[._]|[. ]$/.test(name);
  async function projectList() {
    const { STATUSES } = await lifeLib();
    const r = hub.listProjects({ includeSample: false });
    const log = p => { try { return hub.projectStatusLog(hub.projectAt(p.root), { limit: 3 }); } catch { return []; } };
    return { statuses: STATUSES, root: hub.collabRoot(),
      projects: r.projects.filter(p => !p.sample).map(p => ({ folder: p.folder, name: p.name, status: p.status, 建议: p.建议 || '', updated: p.updated || '', 记录: log(p) })),
      others: r.others.map(o => o.name).filter(n => !badFolder(n)) };
  }
  async function projectCreate({ name, 规格 = '', 一句话 = '', adopt = false } = {}) {
    const { scan, roll, USER } = await lifeLib();
    name = String(name || '').trim();
    if (badFolder(name)) throw new Error('项目名不能为空，不能有 \\ / : * ? " < > |，开头不能是点或下划线，结尾不能是点或空格');
    const initialRoot = path.resolve(toolDir, '.local', 'projects');
    if (!adopt && hub.collabRoot() && path.resolve(hub.collabRoot()) === initialRoot) fs.mkdirSync(initialRoot, { recursive: true });
    const root = path.join(fs.realpathSync(hub.collabRoot()), name);
    if (hub.isProject(root)) throw new Error('已经有同名项目');
    if (adopt && !fs.existsSync(root)) throw new Error('文件夹不存在：' + root);
    if (!adopt && fs.existsSync(root)) throw new Error('协作根下已经有这个文件夹，要接入它请点「接入」');
    fs.mkdirSync(root, { recursive: true });
    const p = hub.initProject(root, adopt ? { 名称: name, by: USER } : { 名称: name, 规格: String(规格).trim(), 一句话: String(一句话).trim(), by: USER });
    const r = scan.scanProject(p, { by: USER }); roll.rollup(p);
    return { folder: p.name, root: p.root, 文件: r?.数量 || 0, adopt: !!adopt };
  }

  async function projectCloseout(name) {
    const { entry } = await lifeLib();
    const p = resolveProject(name);
    return { folder: name, status: hub.readProjectCard(p).fields.状态 || '进行中', rows: entry.closeoutRows(entry.entrySlots(hub.listCards(p, { type: 'V' }))) };
  }
  async function projectStatus(name, { status, why = '', rows = null } = {}) {
    const { USER } = await lifeLib();
    const p = resolveProject(name);
    const old = hub.readProjectCard(p).fields.状态 || '进行中';
    if (status === '已完成' && old === '进行中') {
      if (!Array.isArray(rows)) throw new Error('请先查看收束清单');
      return hub.setProjectStatus(p, '已完成', USER, why || '确认收束，采用版本见收束清单', rows);
    }
    return hub.setProjectStatus(p, status, USER, why);
  }

  async function manageLib() {
    await lifeLib();
    const [manage, fmMod, util, fb] = await Promise.all([load('manage'), load('fm'), load('util'), load('feedback')]);
    return { manage, fmMod, util, fb, USER: lifeMods.USER };
  }
  async function projectSettings(name) {
    const { fmMod } = await manageLib();
    const p = resolveProject(name); const c = hub.readProjectCard(p);
    const 一句话 = String(fmMod.getSection(c.body, '一句话') || '').trim();
    return { folder: p.name, 名称: c.fields.名称 || p.name, 规格: c.fields.规格 || '', 一句话: 一句话.startsWith('（') ? '' : 一句话, 状态: c.fields.状态 || '进行中', root: p.root };
  }
  async function projectSave(name, { 名称, 改文件夹 = false, 规格, 一句话 } = {}) {
    const { manage, fmMod, util, USER } = await manageLib();
    let p = resolveProject(name); const before = await projectSettings(name); const warnings = [];
    const newName = String(名称 ?? before.名称).replace(/\s+/g, ' ').trim();
    if (newName !== before.名称 || (改文件夹 && newName !== p.name)) {

      const watching = 改文件夹 && projects.get(name);
      if (watching) { watching.close(); projects.delete(name); }
      try { const r = manage.renameProject(p, { 名称: newName, 改文件夹: !!改文件夹 }, USER); warnings.push(...r.warnings); p = hub.projectAt(r.root); }
      finally { if (watching) setTimeout(sync, 0); }
    }
    const spec = 规格 == null ? before.规格 : String(规格).replace(/\s+/g, ' ').trim();
    const line = 一句话 == null ? before.一句话 : String(一句话).trim();
    if (spec !== before.规格 || line !== before.一句话) util.withLock(p.lock, () => {
      const c = hub.readProjectCard(p); const changes = [];
      if (spec !== before.规格) changes.push(`规格：${before.规格 || '（空）'} → ${spec || '（空）'}`);
      if (line !== before.一句话) changes.push('一句话');
      let body = fmMod.setSection(c.body, '一句话', line || '（这个项目要做成什么，一两句）');
      body = fmMod.appendToSection(body, '记录', `- ${util.now()} ${USER} 改项目设置：${changes.join('；')}`);
      hub.writeProjectCard(p, { ...c.fields, 规格: spec, 更新: util.now() }, body, c.order);
    });
    return { from: name, folder: p.name, warnings };
  }
  async function projectDelete(name) {
    const { manage, USER } = await manageLib(); const p = resolveProject(name);
    const watching = projects.get(name);
    if (watching) { watching.close(); projects.delete(name); }
    try { return manage.deleteProject(p, USER); } finally { if (watching) setTimeout(sync, 0); }
  }
  async function deletedList() { const { manage } = await manageLib(); return manage.listDeleted(); }
  async function deletedRestore(id) { const { manage, USER } = await manageLib(); return manage.restoreDeleted(String(id || ''), USER); }
  async function feedback(name) { const { fb } = await manageLib(); return fb.fbOverview(resolveProject(name)); }
  async function feedbackRound(name, id) { const { fb } = await manageLib(); return fb.fbRoundView(resolveProject(name), id); }
  async function feedbackFile(name, id, rel) {
    const { fb } = await manageLib(); const p = resolveProject(name);
    const r = fb.fbRoundView(p, id); rel = String(rel || '');
    if (!r.原话.some(e => e.附件.some(a => a.rel === rel))) throw new Error('这个附件不属于这一轮反馈');
    const abs = inside(p.root, path.join(p.root, ...rel.split(/[\\/]+/).filter(Boolean)));
    if (!abs) throw new Error('附件不在项目里');
    return abs;
  }

  let retroMods;
  async function retroLib() {
    if (retroMods) return retroMods;
    const [retro, cross, schema] = await Promise.all([load('retro'), load('cross'), load('schema')]);
    return (retroMods = { retro, cross, USER: schema.USER || '用户' });
  }
  const candOut = c => ({ id: c.id, 名称: c.名称, 标题: c.标题, 说明: c.说明, 范围: c.范围 || '', 去向: c.去向 || '', 伞: c.伞 || '', 改进: c.改进 || '',
    状态: c.状态, 提出: c.提出 || '', 时间: c.时间 || '', 来源: [].concat(c.来源 || []), 复用: c.复用 || null, 路径: c.路径 || c.文件 || '', 记录: [].concat(c.记录 || []).slice(-4) });
  async function candidates(name) {
    const p = resolveProject(name);
    const { retro } = await retroLib();
    let info = {}; try { info = retro.retroInfo(p) || {}; } catch {  }
    return { project: name, candidates: retro.listCandidates(p).map(candOut), 复盘: !!info.复盘 || fs.existsSync(path.join(p.hub, '收尾', '复盘.md')) };
  }
  async function pickCandidate(name, id, pick, 伞 = '') {
    const p = resolveProject(name);
    const { retro, USER } = await retroLib();
    return candOut(retro.pickCandidate(p, String(id || '').toUpperCase(), pick, USER, { 伞 }));
  }
  async function crossList() {
    if (unavailable) throw new Error(unavailable);
    const { cross } = await retroLib();
    let all = []; try { const root = fs.realpathSync(hub.collabRoot()); all = fs.readdirSync(root, { withFileTypes: true }).filter(d => d.isDirectory() && !/^[_.]/.test(d.name) && fs.existsSync(path.join(root, d.name, '_hub', '项目.md'))).map(d => d.name); } catch { }
    return { themes: cross.listThemes(), projects: all };
  }
  async function crossShow(theme) {
    const { cross } = await retroLib();
    const i = cross.crossInfo(theme);
    return { ...i, 候选: (i.候选 || []).map(candOut), 依据: undefined };
  }
  async function crossNew({ 名称, 项目 = [], 说明 = '' } = {}) {
    const { cross, USER } = await retroLib();
    return { name: cross.newTheme(String(名称 || '').trim(), { 项目: [].concat(项目), 说明 }, USER).name };
  }
  async function crossEdit(theme, { 加 = [], 减 = [], 说明 = null } = {}) {
    const { cross, USER } = await retroLib();
    const r = cross.editTheme(theme, { 加: [].concat(加), 减: [].concat(减), 说明 }, USER);
    return { added: r.added, removed: r.removed };
  }
  async function crossPick(theme, id, pick, 伞 = '') {
    const { cross, retro, USER } = await retroLib();
    return candOut(retro.pickCandidate(cross.themeAt(theme), String(id || '').toUpperCase(), pick, USER, { 伞 }));
  }
  return { resolveProject, read, preview, versionFiles, panel, groupView, timeline, board, setTimelineComp, shotData, flowData, pointer, cardText,
    expertFor, expertNames, projectList, projectCreate, projectCloseout, projectStatus, projectSettings, projectSave, projectDelete, deletedList, deletedRestore, feedback, feedbackRound, feedbackFile, candidates, pickCandidate, crossList, crossShow, crossNew, crossEdit, crossPick,
    review, reviewFile, reviewVideoInfo, videoInfoFile, annotateVersion, unannotateVersion, close() {
    clearInterval(retry); store.ev.off('event', listener);
    for (const state of projects.values()) state.close();
  } };
}
