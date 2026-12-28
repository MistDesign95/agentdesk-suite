import {goalFile} from './goal-state.mjs';
import { scopes,batches,dispatchProfile } from './selfcheck-store.mjs';
import { startCycles,wake } from './selfcheck-cycle.mjs';

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import * as S from './store.mjs';
import { rollup, savePins } from './rollup.mjs';
import { scanProject, markRegistered, refreshIndex, sinceLastScan } from './scan.mjs';
import { brief, handoffLine, pointerLine } from './brief.mjs';
import { readShotView } from './shot-view.mjs';
import { shotIds } from './shot.mjs';
import { editLine, deleteLine, lineDeleteInfo } from './lines.mjs';
import { videoInfo } from './media.mjs';
import { archiveForVersion, restoreVersion, historySize, tidyPlan, tidyPlanFrom } from './history.mjs';
import { whoUses, occupy, release } from './occupy.mjs';
import { listIssues, newIssue } from './issues.mjs';
import { rollback, listVersions } from './versions.mjs';
import { doctor } from './doctor.mjs';
import { listAnnotations, addAnnotation, deleteAnnotation, annotationText } from './annotate.mjs';
import { listChecks, acceptance, reviewLine, reconcileProduction } from './check.mjs';
import { clientEvents, recordClientEvent } from './client-events.mjs';
import { liveView, liveImage, liveStream, setLiveSnapshots, hqSessionRounds } from './live.mjs';
import { hqRoundsWith } from './hq-rounds.mjs';
import { hqInfo, askStats, packStage, HQ_STEPS, HQ_STEP_NOTE } from './hq.mjs';

import { ensureLibrary, libraryOverview } from './library.mjs';
import { reindexLibrary } from './intake.mjs';
import { detectIntake, intakeStatus, batchView, applyPlan, undoPlan, ensureZone, zoneOf, checkPlan, sourceMatters, planFileOf } from './intake.mjs';
import { listExp, addExp, deleteExp } from './exp.mjs';
import { retroInfo, listCandidates, pickCandidate, retroFiles } from './retro.mjs';
import * as X from './cross.mjs';
import * as EX from './expert.mjs';
import * as AU from './audit.mjs';
import { startIntakeWatcher, autoState, answerIntake, autoSettings, setAutoSettings } from './intake-auto.mjs';
import * as LX from './libindex.mjs';
import { renameProject, deleteProject, listDeleted, restoreDeleted, deletedDir, hubSize, trashDir, showSample } from './manage.mjs';
import { listMigrations, migrationView, newMigration, applyMigration, undoMigration, migrationRefs, finishMigration, sealSource, checkMigration, OPEN_M, planOf, reportOf } from './migrate.mjs';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import * as FB from './feedback.mjs';
import { foldOnRegister, afterVersionStatus, statusInfo, foldPlan, foldApply } from './fold.mjs';
import { TYPES, PROJECT_EXT, MEDIA_EXT, USER } from './schema.mjs';
import { changeNote, entrySlots } from './entry.mjs';
import * as ROUTE from './routing.mjs';
import { readJSON, writeJSON, ensureDir, exists, fromRel, safeRel, insideDir, rel, now, walk, idCompare } from './util.mjs';
import { timelineData } from './timeline.mjs';
import { assetView, setAssetLock, restoreAsset } from './asset-history.mjs';

const APP = 'project-hub';
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.ico': 'image/x-icon', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.bmp': 'image/bmp', '.svg': 'image/svg+xml', '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.mkv': 'video/x-matroska', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.json': 'application/json; charset=utf-8', '.md': 'text/plain; charset=utf-8', '.txt': 'text/plain; charset=utf-8' };
const lastScan = new Map();

function codeVersion() {
  const h = crypto.createHash('md5');
  const files = ['server.mjs', 'hub.mjs', path.join('app', 'board.js')];
  try { for (const f of fs.readdirSync(path.join(S.TOOL_DIR, 'lib'))) files.push(path.join('lib', f)); } catch {}
  for (const f of files.sort()) { try { const st = fs.statSync(path.join(S.TOOL_DIR, f)); h.update(`${f}:${st.size}:${Math.round(st.mtimeMs)};`); } catch {} }
  return h.digest('hex').slice(0, 10);
}
const VER = codeVersion();

function allowedRoot(root) {
  const r = path.resolve(root);
  const bases = [...(S.isConfigured() ? [path.resolve(S.collabRoot())] : []), ...(S.libraryRoot() ? [path.resolve(S.libraryRoot())] : []), path.resolve(S.sampleRoot())];
  if (!S.isProject(r)) return false;
  return bases.some(b => {
    try { return insideDir(b, r, { self: true }) && insideDir(fs.realpathSync(b), fs.realpathSync(r), { self: true }); }
    catch { return false; }
  });
}
function P(root) { if (!root || !allowedRoot(root)) throw new Error('项目不在协作文件夹里'); return S.projectAt(root); }
const liveTarget = root => scopes.some(x=>'selfcheck/'+x===root) ? {scope:root.slice(10)} : P(root);
const isSample = p => path.resolve(p.root).startsWith(path.resolve(S.sampleRoot()) + path.sep);
const PW = root => { const p = P(root); if (isSample(p)) throw new Error('示例项目只能看，不能改'); return p; };

const tidyMemo = new Map();

const histMemo = new Map();
function historySizeMemo(p) {
  const m = histMemo.get(p.root); if (m && Date.now() - m.t < 120000) return m.v;
  const v = historySize(p); histMemo.set(p.root, { t: Date.now(), v }); return v;
}
function tidyCount(p) {
  const idxFile = path.join(p.state, '文件索引.json');
  let key = '', st = null; try { st = fs.statSync(idxFile); key = `i${st.mtimeMs}`; } catch { key = `w${Math.floor(Date.now() / 300000)}`; }
  const m = tidyMemo.get(p.root); if (m && m.key === key) return m.n;
  let n = 0;
  try {
    if (st) { const idx = readJSON(idxFile, {}) || {}; n = tidyPlanFrom(Object.entries(idx.文件 || {}).map(([r, v]) => ({ rel: r, size: v[0], mtime: v[1] }))).length; }
    else n = tidyPlan(p).length;
  } catch {}
  tidyMemo.set(p.root, { key, n }); return n;
}

function statKey(f) { try { const s = fs.statSync(f); return `${Math.round(s.mtimeMs)}.${s.size}`; } catch { return '-'; } }
function dirKey(d) {
  let n = 0, sum = 0, max = 0;
  try { for (const e of fs.readdirSync(d)) { try { const t = fs.statSync(path.join(d, e)).mtimeMs; n++; sum = (sum + Math.round(t)) % 1e12; if (t > max) max = t; } catch {} } } catch { return '-'; }
  return `${n}.${sum}.${Math.round(max)}`;
}
export function projectSig(p) {
  return [statKey(goalFile(p)),dirKey(p.cards), dirKey(p.lines), statKey(p.card), statKey(p.canvas), statKey(path.join(p.hub, '经验.md')), statKey(path.join(p.hub, '素材.json')),
    statKey(path.join(p.hub, '收尾', '候选.json')), dirKey(path.join(p.hub, '到货')), dirKey(path.join(p.hub, '迁移')), statKey(path.join(p.state, '文件索引.json')),
    statKey(path.join(S.globalStateDir(), '占用.json')), statKey(zoneOf(p)), dirKey(FB.fbDir(p)), VER].join('|');
}

export function projectData(p) {
  const ru = isSample(p) ? null : rollup(p);
  const pc = S.readProjectCard(p);
  const cards = (ru?.cards || S.listCards(p)).map(c => ({ id: c.id, type: c.type, fields: c.fields, body: c.body }));
  return {
    root: p.root, folder: p.name, sample: isSample(p), library: S.isLibrary(p),
    project: { fields: pc.fields, body: pc.body },

    状态记录: S.projectStatusLog(p, { limit: 6 }),
    cards,
    canvas: readJSON(p.canvas, null),
    occupancy: whoUses(),
    intake: intakeStatus(p),
    反馈: FB.fbOverview(p),
    经验: listExp(p),
    迁移: (() => { const m = listMigrations(p).filter(x => OPEN_M.includes(x.状态)).pop(); return m ? { id: m.id, 状态: m.状态, 干净: !!m.引用?.干净 } : null; })(),
    收尾: (() => { const cs = listCandidates(p); return { 候选: cs.length, 待勾选: cs.filter(c => c.状态 === '待勾选').length, 要: cs.filter(c => c.状态 === '要').length }; })(),
    history: historySizeMemo(p),
    tidy: tidyCount(p),
    collabRoot: S.collabRoot(),
    toolDir: S.TOOL_DIR,
    lastScan: lastScan.get(p.root) || 0,

    中台: (() => { try { return { ...hqInfo(p), 问过: askStats(p), 步骤: HQ_STEPS.map(k => ({ k, 说明: HQ_STEP_NOTE[k] })), 轮: hqInfo(p).中台 ? hqRoundsWith(p, hqSessionRounds) : null }; } catch { return null; } })(),
  };
}

const OPS = {
  entryCounts: () => Object.fromEntries(S.listProjects().projects.map(project => {
    const slots = entrySlots(S.listCards(S.projectAt(project.root), { type: 'V' }));
    return [project.root, slots.filter(s => s.state === '待你审阅').length];
  })),

  entryClose: ({ root, rows }) => {
    if (!Array.isArray(rows)) throw new Error('请先查看收束清单');
    return S.setProjectStatus(PW(root), '已完成', USER, '确认收束，采用版本见收束清单', rows);
  },
  entryReview: ({ root, id, identity, state, decision }) => {
    if (!identity || !['认可', '需修改'].includes(decision)) throw new Error('请选择一个成果和审阅结论');
    const p = PW(root);
    const fields = decision === '认可' ? { 状态: '当前' } : {};
    const note = decision === '需修改' ? changeNote : '成果审阅：认可';
    const result = S.updateCard(p, id, { fields, note, reviewSlot: { identity, state } }, USER);
    if (decision === '认可') reconcileProduction(p, id);
    const after = decision === '认可' ? afterVersionStatus(p, id, '待审', USER) : null;
    rollup(p);
    return { warnings: [...result.warnings, ...(after?.warns || [])], info: after ? statusInfo(after) : '' };
  },
  clientEvents: ({ root, id }) => clientEvents(S.readCard(P(root), id)),
  assetHistory: ({ root }) => assetView(P(root)),
  assetLock: ({ root, file, locked }) => setAssetLock(PW(root), file, !!locked, USER),
  assetRestore: ({ root, file, version }) => {
    const p = PW(root); const result = restoreAsset(p, file, version, USER);
    if (result) { markRegistered(p, [file]); refreshIndex(p, [file]); }
    return result;
  },
  clientEvent: ({ root, id, kind, ...input }) => {
    const p = PW(root); const result = recordClientEvent(p, id, kind, input, USER);
    rollup(p); return result;
  },
  routing: ({ root }) => ROUTE.routingView(P(root)),
  routingNote: ({ root, id, content, kind }) => ROUTE.routingNote(PW(root), id, content, USER, kind || '理由补充'),
  routingLesson: ({ root, id, 情境, 建议, 证据, 归因 }) => ROUTE.routingLesson(PW(root), id, { 情境, 建议, 证据, 归因 }, USER),
  routingLessonState: ({ root, id, state, reason }) => ROUTE.routingLessonState(PW(root), id, state, reason, USER),
  health: () => ({ app: APP, ver: VER, root: S.collabRoot(), tool: S.TOOL_DIR, pid: process.pid }),
  shots: ({ root, shot, unassigned, showUnassigned }) => readShotView(P(root), shotIds(shot)[0], undefined, undefined, { unassigned, showUnassigned }),
  annotations: ({ root, id }) => { const p = P(root); return listAnnotations(p, id).map(a => ({ ...a, 说明: annotationText(p, id, a) })); },
  annotate: ({ root, id, dataUrl, meta, makeReq }) => {
    const p = P(root); if (isSample(p)) throw new Error('示例项目只能看，不能批注');
    const a = addAnnotation(p, id, { dataUrl, meta, makeReq: makeReq !== false }, USER);
    rollup(p); return { ...a, 说明: annotationText(p, id, a) };
  },
  unannotate: ({ root, id, aid }) => { const p = P(root); if (isSample(p)) throw new Error('示例项目只能看，不能改'); const r = deleteAnnotation(p, id, aid, USER); rollup(p); return r; },
  projects: () => ({ root: S.collabRoot(), ...S.listProjects(), deleted: listDeleted(), 显示示例: S.config().显示样板 !== false, 更新建议:batches('台账自检').filter(b=>b.建议).length, 自检待看: (() => { try { return AU.auditOverview().待看; } catch { return 0; } })() }),

  projectRename: ({ root, 名称, 改文件夹 }) => renameProject(P(root), { 名称, 改文件夹: !!改文件夹 }, USER),
  deleteInfo: ({ root }) => { const p = P(root); return { ...hubSize(p), 去处: trashDir(p), 文件夹: p.name, 名称: S.readProjectCard(p).fields.名称 || p.name }; },
  projectDelete: ({ root }) => deleteProject(P(root), USER),
  deletedRestore: ({ id }) => restoreDeleted(id, USER),
  deletedOpen: () => { const d = deletedDir(); if (!d || !exists(d)) throw new Error('还没有删掉的台账'); osOpen(d, false); return {}; },
  sampleShow: ({ show }) => showSample(show),

  migrations: ({ root }) => { const p = P(root); const list = listMigrations(p); const cur = list.filter(x => OPEN_M.includes(x.状态)).pop() || list[list.length - 1]; return { list: list.map(m => ({ id: m.id, 状态: m.状态, 来源: m.来源, 创建: m.创建 })), cur: cur ? migrationView(p, cur.id) : null, win: process.platform === 'win32' }; },
  migrationGet: ({ root, id }) => migrationView(P(root), id),
  migrateNew: ({ root, sources, 说明 }) => { const p = P(root); if (isSample(p)) throw new Error('示例项目只能看，不能改'); return newMigration(p, sources, { 说明: 说明 || '', by: USER }); },
  migrateApply: ({ root, id, edits }) => { const p = P(root); if (isSample(p)) throw new Error('示例项目只能看，不能改'); const r = applyMigration(p, id, USER, edits || []); rollup(p); return r; },
  migrateUndo: ({ root, id }) => { const p = P(root); const r = undoMigration(p, id, USER); rollup(p); return r; },
  migrateRefs: ({ root, id }) => migrationRefs(P(root), id),
  migrateDone: ({ root, id }) => finishMigration(P(root), id, USER),
  migrateSeal: ({ root, id, i }) => sealSource(P(root), id, i, USER),
  migrateOpen: ({ root, id, which }) => { const p = P(root); osOpen(which === '盘点' ? reportOf(p, id) : planOf(p, id), false); return {}; },

  setupInfo: () => {
    const cands = [];
    const add = d => { if (d && !cands.includes(d)) cands.push(d); };
    if (S.collabRoot()) add(S.collabRoot());
    add(path.join(S.userConfigDir(), 'projects'));
    return { root: S.collabRoot(), 库: S.libraryRoot(), 库自定: !!S.config().通用素材库, 显示示例: S.config().显示样板 !== false, 技能位置: S.skillsRoot(), 技能规矩: S.skillsRules(), configured: S.isConfigured(), 候选: cands.map(d => ({ path: d, exists: exists(d) })), tool: S.TOOL_DIR, win: process.platform === 'win32' };
  },
  setup: ({ root, 库, 技能位置, 技能规矩, 显示示例 }) => { const r = S.setCollabRoot(root); if (库 !== undefined) S.setLibraryRoot(库); if (显示示例 !== undefined) showSample(显示示例); if (技能位置 !== undefined || 技能规矩 !== undefined) S.setSkillsRoot(技能位置, 技能规矩); try { ensureLibrary(); } catch {} return { root: r, 库: S.libraryRoot(), 技能位置: S.skillsRoot() }; },

  retro: ({ root }) => retroInfo(P(root)),
  expAdd: ({ root, 内容, 类, 卡, 软件 }) => { const p = P(root); if (isSample(p)) throw new Error('示例项目只能看，不能改'); return addExp(p, { 内容, 类, 卡, 软件 }, USER); },
  expDelete: ({ root, id }) => { const p = P(root); if (isSample(p)) throw new Error('示例项目只能看，不能改'); return deleteExp(p, id, USER); },
  skillPick: ({ root, id, pick, 伞 }) => { const p = P(root); if (isSample(p)) throw new Error('示例项目只能看，不能改'); return pickCandidate(p, id, pick, USER, { 伞: 伞 || '' }); },
  find: async ({ q, root }) => { const { findEverything } = await import('./find.mjs'); return findEverything(q, { project: root ? P(root) : null, limit: 30 }); },
  toolDoc: ({ name }) => {
    if (!['使用说明.md', '安装说明.md', 'PROTOCOL.md'].includes(name)) throw new Error('打不开这个文件');
    const f = path.join(S.TOOL_DIR, name); if (!exists(f)) throw new Error(`找不到 ${name}`); osOpen(f, false); return {};
  },
  fileOpen: ({ file }) => {

    const f = path.resolve(String(file || '')); const ok = [S.skillsRoot(), S.collabRoot()].filter(Boolean).some(r => f.toLowerCase().startsWith(path.resolve(r).toLowerCase() + path.sep));
    if (!ok || !/\.md$/i.test(f) || !exists(f)) throw new Error('打不开这个文件');
    osOpen(f, false); return {};
  },
  skillsSet: ({ path: d, rules }) => S.setSkillsRoot(d, rules),
  skillsOpen: () => { const d = S.skillsRoot(); if (!d) throw new Error('还没定 skill 放在哪'); ensureDir(d); osOpen(d, false); return {}; },
  retroOpen: ({ root, which }) => { const p = P(root); const f = retroFiles(p)[which === '素材' ? '素材' : '复盘']; osOpen(f, false); return {}; },

  crossList: () => X.listThemes(),
  crossInfo: ({ name }) => X.crossInfo(name),
  crossNew: ({ 名称, 项目 = [], 说明 = '' }) => { const t = X.newTheme(名称, { 项目, 说明 }, USER); return { name: t.name }; },
  crossEdit: ({ name, 加 = [], 减 = [], 说明 = null }) => { const r = X.editTheme(name, { 加, 减, 说明 }, USER); return { added: r.added, removed: r.removed }; },
  crossPick: ({ name, id, pick, 伞 }) => pickCandidate(X.themeAt(name), id, pick, USER, { 伞: 伞 || '' }),
  crossOpen: ({ name, which = '文件夹', id = '' }) => {
    const t = X.themeAt(name); const f = retroFiles(t);
    if (which === 'skill') { const c = listCandidates(t).find(x => x.id === id); if (!c || !c.路径) throw new Error('这个候选还没写'); osOpen(c.路径, false); return {}; }
    osOpen(which === '总结' ? f.复盘 : which === '素材' ? f.素材 : t.root, false); return {};
  },

  audits: () => AU.auditOverview(),
  auditInfo: ({ id }) => { const a = AU.readAudit(id); let 原文 = ''; try { 原文 = fs.readFileSync(path.join(AU.AUDIT_DIR(), a.原文), 'utf8').slice(0, 30000); } catch {} return { ...a, 原文文字: 原文 }; },
  auditMark: ({ pid, 状态 }) => { const r = AU.markPain(pid, String(状态 || ''), USER); return { 痛点状态: r.痛点状态 }; },
  auditDue: ({ root }) => { const p = P(root); const d = AU.auditDue(p); return { ...d, 文: AU.auditDueText(p, d) }; },
  auditOpen: () => { const d = AU.AUDIT_DIR(); ensureDir(d); osOpen(d, false); return {}; },
  auditSettings: (patch = {}) => AU.setAuditSettings(patch, USER),

  auditKick: ({ root }) => AU.auditKick(P(root), { spawnFn: spawnAudit }),

  hqRounds: ({ root }) => hqRoundsWith(P(root), hqSessionRounds),
  auditRunNow: ({ root }) => {
    const p = P(root); if (isSample(p)) throw new Error('示例项目不做台账自检');
    if (!AU.auditSettings().审核端) throw new Error('先填审核端入口');
    spawnAudit(process.execPath, [path.join(S.TOOL_DIR, 'hub.mjs'), 'audit', 'run', '-p', p.root, '--by', AU.AUTO_BY]); return { 已叫: true };
  },

  experts: () => EX.expertList(),
  expertInfo: ({ name }) => EX.expertView(name),
  expertOld: ({ name, 版 }) => ({ text: EX.oldRevision(name, 版) }),
  expertStatus: ({ name, 状态 }) => { const r = EX.setExpertStatus(name, 状态, USER); return { 状态: r.ex.状态, same: !!r.same }; },
  expertOpen: ({ name = '' }) => { const ex = name ? EX.archiveOf(name) : null; const d = EX.expertsRoot(); ensureDir(d); osOpen(ex ? ex.file : d, false); return {}; },
  skillOpen: ({ root, id }) => { const p = P(root); const c = listCandidates(p).find(x => x.id === id); if (!c || !c.路径) throw new Error('这个候选还没写'); osOpen(c.路径, false); return {}; },
  library: () => { ensureLibrary(); return { ...libraryOverview(), 索引: LX.libIndexInfo() }; },
  libIndex: () => { ensureLibrary(); LX.buildLibIndex({ by: USER }); return LX.libIndexInfo(); },
  libReindex: () => ({ 包数: reindexLibrary() }),
  openRel: ({ root, rel: r }) => { const p = P(root); const abs = safeRel(p.root, r); ensureDir(abs); osOpen(abs, false); return {}; },
  libOpen: () => { const d = S.libraryRoot(); if (!d) throw new Error('还没设置通用素材库'); ensureDir(d); osOpen(d, false); return {}; },
  pickFolder: ({ title } = {}) => {
    if (process.platform !== 'win32') throw new Error('只有 Windows 能弹出选文件夹的窗口，请直接输入路径');

    const desc = String(title || '选一个放协作项目的文件夹（可以新建）').slice(0, 80);
    const ps = `[Console]::OutputEncoding=[Text.Encoding]::UTF8; Add-Type -AssemblyName System.Windows.Forms; $f=New-Object System.Windows.Forms.Form; $f.TopMost=$true; $d=New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description=$env:HUB_PICK_TITLE; $d.ShowNewFolderButton=$true; if($d.ShowDialog($f) -eq 'OK'){ $d.SelectedPath }`;
    const r = spawnSync('powershell.exe', ['-NoProfile', '-STA', '-NonInteractive', '-Command', ps], { encoding: 'utf8', windowsHide: true, timeout: 5 * 60 * 1000, env: { ...process.env, HUB_PICK_TITLE: desc } });
    return { path: (r.stdout || '').trim() };
  },
  project: ({ root, since }) => {
    const p = P(root);
    if (since && since === projectSig(p)) return { same: true, sig: since };
    const d = projectData(p); d.sig = projectSig(p); return d;
  },
  intake: ({ root }) => {
    const p = P(root); const sample = isSample(p);
    if (!sample) detectIntake(p, { by: '工具' });
    const st = intakeStatus(p);
    const js = S.listCards(p, { type: 'J' }).sort((a, b) => idCompare(b.id, a.id));
    const open = js.filter(j => ['待整理', '待确认'].includes(j.fields.状态));
    const done = js.filter(j => !open.includes(j)).slice(0, 8);
    const view = id => { try { return { ...batchView(p, id), 自动整理: autoState(p, id) }; } catch (e) { return { id, error: e.message }; } };
    return { ...st, 自动到货: autoSettings(), sample, 库: S.libraryRoot(), 批: [...open.map(j => view(j.id)), ...done.map(j => view(j.id))] };
  },
  intakeAutoSettings: ({ on }) => setAutoSettings(!!on, USER),
  intakeAnswer: ({ root, id, answer }) => answerIntake(PW(root), id, answer, USER),
  intakeInfo: ({ root, id, 来源, 提供方, 说明 }) => {
    const p = P(root); if (isSample(p)) throw new Error('示例项目只能看，不能改');
    const fields = {}; if (来源 != null) fields.来源 = 来源; if (提供方 != null) fields.提供方 = 提供方;
    const before = S.readCard(p, id).fields;
    const r = S.updateCard(p, id, { fields, sections: 说明 != null ? { 说明 } : {} }, USER);

    const srcChanged = fields.来源 !== undefined && fields.来源 !== before.来源;
    if (srcChanged && ['待整理', '待确认'].includes(before.状态) && exists(planFileOf(p, id)) && sourceMatters(p, before.来源, fields.来源)) {

      if (before.状态 === '待确认') S.updateCard(p, id, { fields: { 状态: '待整理' }, note: `来源改成「${fields.来源 || '空'}」，存放规则不同，方案要重出` }, '工具');
      r.warnings.push(`来源改成「${fields.来源 || '空'}」后放的位置不一样了：点「复制整理指令」让 agent 重新出方案（hub intake plan ${id} --重来）`);
    } else if (before.状态 === '待确认' && (srcChanged || fields.提供方 !== undefined && fields.提供方 !== before.提供方)) {
      const c = checkPlan(p, id, '工具'); if (!c.ok) r.warnings.push(...c.问题);
    }
    return { warnings: r.warnings };
  },
  intakeApply: ({ root, id, edits }) => { const p = P(root); if (isSample(p)) throw new Error('示例项目只能看，不能改'); const r = applyPlan(p, id, USER, edits || []); rollup(p); return r; },
  intakeUndo: ({ root, id }) => { const p = P(root); if (isSample(p)) throw new Error('示例项目只能看，不能改'); const r = undoPlan(p, id, USER); rollup(p); return r; },
  intakeOpen: ({ root }) => { const p = P(root); if (isSample(p)) throw new Error('示例项目没有临时存储区'); ensureZone(p); osOpen(zoneOf(p), false); return {}; },
  projectStatus: ({ root, status, why = '' }) => { const p = P(root); if (isSample(p)) throw new Error('示例项目只能看，不能改'); return S.setProjectStatus(p, status, USER, why); },
  scan: ({ root, force }) => {
    const p = P(root);
    if (isSample(p)) return { skipped: true };

    const t = lastScan.get(p.root) || 0;
    if (!force && Math.min(Date.now() - t, sinceLastScan(p)) < 60000) return { skipped: true };
    lastScan.set(p.root, Date.now());
    const r = scanProject(p, { by: '扫描' });
    return { 基线: r.基线, 新增: r.新增?.length || 0, 改动: r.改动?.length || 0, 消失: r.消失?.length || 0, 卡: r.卡, 收件箱: r.收件箱, 提示: r.提示 };
  },
  init: ({ name, 规格, 一句话 }) => {
    if (!name || /[\\/:*?"<>|]/.test(name)) throw new Error('项目名不能为空，也不能有 \\ / : * ? " < > |');
    if (/^[._]|[. ]$/.test(name)) throw new Error('请用协作项目列表可显示的文件夹名，开头不能是点或下划线，结尾不能是点或空格');
    const root = path.join(S.collabRoot(), name);
    if (exists(root) && S.isProject(root)) throw new Error('已经有同名项目');
    ensureDir(root);
    const p = S.initProject(root, { 名称: name, 规格: 规格 || '', 一句话: 一句话 || '', by: USER });
    scanProject(p, { by: USER }); rollup(p);
    return { root: p.root };
  },
  adopt: ({ folder }) => {
    if (typeof folder !== 'string' || !folder || folder !== path.basename(folder) || /^[._]|[. ]$/.test(folder)) throw new Error('仅可接入协作根下的子目录');
    const root = path.join(S.collabRoot(), folder);
    if (!insideDir(fs.realpathSync(S.collabRoot()), fs.realpathSync(root))) throw new Error('目录超出协作根');
    if (!exists(root)) throw new Error('文件夹不存在');
    const p = S.initProject(root, { 名称: folder, by: USER });
    scanProject(p, { by: USER }); rollup(p);
    return { root: p.root, tidy: tidyPlan(p).length };
  },
  create: ({ root, letter, fields = {}, sections = {}, sources = [] }) => {
    const p = P(root); if (isSample(p)) throw new Error('示例项目只能看，不能改');
    if (fields.线 && fields.线 !== '全局') fields.线 = S.resolveLine(p, fields.线);
    let c = S.createCard(p, letter, { fields, sections, sources, by: USER });
    if (letter === 'V') {
      markRegistered(p, [...[].concat(c.fields.文件 || []), ...[].concat(c.fields.小样 || [])]);
      const a = archiveForVersion(p, c.id, [].concat(c.fields.文件 || []), USER);
      if (a.done.length) c = S.updateCard(p, c.id, { fields: { 存档: a.done } }, '工具').card;
      const fo = foldOnRegister(p, c, USER);
      rollup(p); return { id: c.id, info: fo.done.length ? `同一工程的旧版本 ${fo.done.join('、')} 收为历史（过版）` : '' };
    }
    rollup(p); return { id: c.id };
  },
  line: ({ root, 名称, 路径, 目标 }) => { const p = P(root); if (isSample(p)) throw new Error('示例项目只能看，不能改'); const l = S.createLine(p, { 名称, 路径, 目标, by: USER }); rollup(p); return { id: l.id }; },
  update: ({ root, id, fields = {}, sections = {}, note = '' }) => {
    const p = P(root); if (isSample(p)) throw new Error('示例项目只能看，不能改');
    if (fields.线 && fields.线 !== '全局') fields.线 = S.resolveLine(p, fields.线);
    const before = S.tryReadCard(p, id)?.fields.状态;
    const r = S.updateCard(p, id, { fields, sections, note }, USER);
    const after = afterVersionStatus(p, id, before, USER);
    rollup(p); return { warnings: [...r.warnings, ...after.warns], info: statusInfo(after) };
  },

  foldPlan: ({ root }) => foldPlan(P(root)),
  foldApply: ({ root, versions = [], reqs = [] }) => { const p = PW(root); const r = foldApply(p, { versions, reqs }, USER); rollup(p); return r; },

  fbOverview: ({ root }) => FB.fbOverview(P(root)),
  fbRound: ({ root, id }) => FB.fbRoundView(P(root), id),
  fbAdd: ({ root, 轮 = '', 文字 = '', 渠道 = '', 谁 = '', 链接 = [], 待传 = 0 }) => { const p = PW(root); return FB.addEntry(p, { 轮, 文字, 渠道, 谁, 链接, 待传, by: USER }); },
  fbNew: ({ root, 标题 = '' }) => { const r = FB.newRound(PW(root), { 标题, by: USER }); return { id: r.card.id, existed: r.existed }; },
  fbRoundEdit: ({ root, id, 标题, 说明 }) => { const p = PW(root); const f = {}; if (标题 != null) f.标题 = String(标题).trim() || S.readCard(p, id).fields.标题; S.updateCard(p, id, { fields: f, sections: 说明 != null ? { 说明: String(说明) } : {} }, USER); return {}; },
  fbMove: ({ root, id, n, to }) => FB.moveEntry(PW(root), id, n, to, USER),
  fbWithdraw: ({ root, id, n, back = false }) => { FB.withdrawEntry(PW(root), id, n, USER, { back }); return {}; },
  fbTodoAdd: ({ root, id, 文字, 出处 = '', 关系 = '' }) => ({ ids: FB.addTodos(PW(root), id, [{ 文字, 出处, 关系 }], USER) }),
  fbTodoEdit: ({ root, tid, patch = {} }) => ({ changed: FB.editTodo(PW(root), tid, patch, USER) }),
  fbTodoState: ({ root, tid, 状态, 说明 = '' }) => FB.setTodoState(PW(root), tid, 状态, USER, { 说明 }),
  fbTodoReq: ({ root, tid, 线 = '' }) => { const p = PW(root); const c = FB.todoToRequirement(p, tid, USER, { 线 }); rollup(p); return { id: c.id }; },
  fbPlanned: ({ root, id }) => { FB.markPlanned(PW(root), id, USER); return {}; },
  fbCopy: ({ root, kind, id }) => {
    const p = P(root);
    if (kind === 'todo') return { text: FB.todoHandoff(p, id) };
    if (kind === 'round') return { text: FB.roundHandoff(p, id) };
    if (kind === 'plan') return { text: FB.planInstruction(p, id, S.TOOL_DIR) };
    if (kind === 'add') return { text: FB.addInstruction(p, S.TOOL_DIR) };
    if (kind === 'summary') { const st = FB.fbStats(p); return { text: st.text }; }
    throw new Error(`没有这种复制：${kind}`);
  },

  captures: ({ root, ids = [], 状态 }) => {
    const p = P(root); if (isSample(p)) throw new Error('示例项目只能看，不能改');
    if (!['已确认', '忽略'].includes(状态)) throw new Error('只能设为「已确认」或「忽略」');
    const done = []; const skipped = []; const kept = [];
    for (const id of [...new Set([].concat(ids))]) {
      let c; try { c = S.readCard(p, id); } catch { skipped.push(id); continue; }
      if (c.type !== 'C' || c.fields.状态 !== '未确认') { skipped.push(id); continue; }
      if (c.fields.提醒 === '是') { kept.push(id); continue; }
      S.updateCard(p, id, { fields: { 状态 } }, USER); done.push(id);
    }
    if (done.length) rollup(p);
    return { done, skipped, kept };
  },
  pack: ({ root, line, reqs = [], 标题, 要做 = '', 完成标准 = '', 画面级别 = '文字' }) => {
    const p = P(root); if (isSample(p)) throw new Error('示例项目只能看，不能改');
    const c = S.createCard(p, 'W', { fields: { 标题, 线: S.resolveLine(p, line), 范围: reqs, 画面级别 }, sections: { 要做, 完成标准 }, by: USER });
    rollup(p); return { id: c.id, line: handoffLine(p, c.id) };
  },
  pins: ({ root, pins }) => { const p = P(root); if (isSample(p)) throw new Error('示例项目只能看，不能改'); savePins(p, pins); return {}; },
  brief: ({ root, id, full }) => ({ text: brief(P(root), id || '', { full: !!full }) }),
  handoff: ({ root, id }) => ({ text: handoffLine(P(root), id) }),
  pointer: ({ root, id }) => ({ text: pointerLine(P(root), id) }),

  checks: ({ root, id }) => listChecks(P(root), id),
  acceptance: ({ root, id }) => {
    const p = P(root); const w = S.readCard(p, id); let 调度 = null;
    if (w.fields.派出 || [].concat(w.fields.依赖 || []).length || hqInfo(p).中台) {
      调度 = packStage(p, w);
      const choice = EX.executionOf(w);
      const ar = w.fields.派给 && (!choice || choice.方式 === '专家') ? EX.archiveOf(w.fields.派给) : null;
      if (ar) 调度.档案 = { 名字: ar.名字, 修订: EX.revisionForPack(w, ar), 状态: ar.状态 };
    }
    return { ...acceptance(p, w), 调度 };
  },

  review: ({ root, id }) => ({ text: reviewLine(P(root), id) }),

  selfcheckNotice: () => ({最新:batches('台账自检').find(b=>b.建议)?.id||''}),
  selfcheckBatches: ({scope}) => ({ 批次:batches(scope).map(({证据,背景,档案,...b})=>({...b,条数:证据.length,来源:证据.map(e=>e.调度?e.项目+'/'+e.工作包+'/'+e.调度:e.key),调配结果:证据.filter(e=>e.调度).map(e=>({项目:e.项目,工作包:e.工作包,调度:e.调度,派给:e.派给,结果:e.结果}))})), 档案:scope==='调配专家'?dispatchProfile():null }),
  selfcheckPolicy: ({scope}) => AU.cyclePolicy(scope),
  selfcheckSavePolicy: ({scope,settings}) => AU.setCyclePolicy(scope,settings,USER),
  selfcheckAdvance: ({scope,id,action}) => {
    const required={送二审:'待送二审',应用:'待应用'}[action];
    if(!required || !batches(scope).some(b=>b.id===id&&b.状态===required)) throw new Error('批次已更新，请刷新');
    wake(scope,id,action);return {};
  },
  selfcheckRetry: ({scope,id}) => { if(!batches(scope).some(b=>b.id===id&&b.状态==='待重试')) throw new Error('请选择待重试批次'); wake(scope,id); return {}; },
  live: ({ root }) => liveView(liveTarget(root)),
  liveStream: ({ root, sid, after, also }) => liveStream(liveTarget(root), String(sid || ''), { after: +after || 0, also: Array.isArray(also) ? also : [] }),
  videoInfo: ({ root, rel: r }) => { const p = P(root); const abs = path.resolve(fromRel(p.root, r || '')); if (!abs.startsWith(path.resolve(p.root) + path.sep)) throw new Error('不能读项目外的文件'); return videoInfo(abs); },
  lineEdit: ({ root, id, 名称, 目标, 路径, 状态 }) => { const p = P(root); if (isSample(p)) throw new Error('示例项目只能看，不能改'); const r = editLine(p, id, { 名称, 目标, 路径, 状态 }, USER); rollup(p); return { id: r.card.id, warnings: r.warnings }; },
  lineDeleteInfo: ({ root, id }) => lineDeleteInfo(P(root), id),
  lineDelete: ({ root, id, 挪到 }) => { const p = P(root); if (isSample(p)) throw new Error('示例项目只能看，不能改'); const r = deleteLine(p, id, { 挪到: 挪到 || '' }, USER); rollup(p); return r; },
  preview: ({ root, id, dataUrl }) => {
    const p = P(root); if (isSample(p)) return {};
    const m = String(dataUrl || '').match(/^data:image\/(jpeg|png);base64,(.+)$/);
    if (!m) throw new Error('预览图格式不对');
    const f = path.join(p.previews, `${id}.jpg`);
    ensureDir(p.previews); fs.writeFileSync(f, Buffer.from(m[2], 'base64'));
    S.updateCard(p, id, { fields: { 预览: rel(p.root, f) } }, '看板');
    rollup(p); return { 预览: rel(p.root, f) };
  },
  drop: ({ root, name, size, line }) => {
    const p = P(root); if (isSample(p)) throw new Error('示例项目只能看，不能改');
    const hits = walk(p.root, { ignoreDir: (n, rp) => n === '_hub' || rp === '_临时存储' || n.startsWith('.') }).filter(f => path.posix.basename(f.rel) === name && f.size === size);
    if (hits.length !== 1) return { upload: true, ambiguous: hits.length > 1 };
    return { id: registerDropped(p, hits[0].rel, line) };
  },
  restore: ({ root, id }) => { const p = P(root); if (isSample(p)) throw new Error('示例项目只能看，不能改'); const r = restoreVersion(p, id, USER); refreshIndex(p, r.restored); rollup(p); return r; },
  reveal: ({ root, rel: r }) => { const p = P(root); const abs = safeRel(p.root, r); osOpen(abs, true); return {}; },
  open: ({ root, rel: r }) => { const p = P(root); const abs = safeRel(p.root, r); osOpen(abs, false); return {}; },
  openFolder: ({ root }) => { const p = P(root); osOpen(p.root, false); return {}; },
  openCollab: () => { if (!S.isConfigured()) throw new Error('还没设置项目文件夹'); ensureDir(S.collabRoot()); osOpen(S.collabRoot(), false); return {}; },
  occupy: ({ sw, action, root, file, id }) => {
    if (action === 'release') release(sw, USER, { id });
    else occupy(sw, USER, { project: root ? path.basename(root) : '', file });
    return whoUses();
  },

  releaseSpineTarget: ({ id }) => {
    if (!id) throw new Error('释放后台任务需要锁号');
    release('Spine', USER, { id });
    return whoUses();
  },
  issue: ({ text, root }) => ({ id: newIssue(text, USER, { project: root ? path.basename(root) : '' }) }),
  issues: () => listIssues().map(i => ({ id: i.id, ...i.fields })),
  doctor: ({ root }) => doctor(P(root)),
  versions: () => listVersions(),
  rollback: () => rollback(null, USER),
};

function registerDropped(p, r, line) {
  const ext = path.posix.extname(r).toLowerCase();
  const isProj = PROJECT_EXT.includes(ext);
  const fields = { 标题: path.posix.basename(r, ext), 线: line && line !== '_' && line !== '全局' ? line : '' };
  if (isProj) fields.文件 = [r]; else fields.小样 = [r];
  let c = S.createCard(p, 'V', { fields, sections: { 改动: '（拖进看板登记的，补一句改了什么）' }, by: USER });
  markRegistered(p, [r]);
  if (isProj) { const a = archiveForVersion(p, c.id, [r], USER); if (a.done.length) S.updateCard(p, c.id, { fields: { 存档: a.done } }, '工具'); foldOnRegister(p, c, USER); }
  rollup(p);
  return c.id;
}

function osOpen(abs, select) {
  if (!exists(abs)) throw new Error(`找不到：${abs}`);
  if (process.platform === 'win32') {

    spawn('explorer.exe', select ? [`/select,${abs}`] : [abs], { detached: true, stdio: 'ignore' }).unref();
  } else if (process.platform === 'darwin') spawn('open', select ? ['-R', abs] : [abs], { detached: true, stdio: 'ignore' }).unref();
  else spawn('xdg-open', [select ? path.dirname(abs) : abs], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
}

function sendJSON(res, code, obj) { const b = JSON.stringify(obj); res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(b); }

function serveFile(req, res, abs) {
  let st; try { st = fs.statSync(abs); } catch { res.writeHead(404); return res.end('not found'); }
  const type = MIME[path.extname(abs).toLowerCase()] || 'application/octet-stream';

  const etag = `W/"${st.size.toString(36)}-${Math.round(st.mtimeMs).toString(36)}"`;
  if (req.headers['if-none-match'] === etag && !req.headers.range) { res.writeHead(304, { etag, 'cache-control': 'no-cache' }); return res.end(); }
  const range = req.headers.range;
  if (range) {
    const m = range.match(/bytes=(\d*)-(\d*)/);
    let start = m && m[1] ? +m[1] : 0; let end = m && m[2] ? +m[2] : st.size - 1;
    if (start >= st.size) { res.writeHead(416, { 'content-range': `bytes */${st.size}` }); return res.end(); }
    end = Math.min(end, st.size - 1);
    res.writeHead(206, { 'content-type': type, 'content-length': end - start + 1, 'content-range': `bytes ${start}-${end}/${st.size}`, 'accept-ranges': 'bytes', 'cache-control': 'no-cache', etag });
    fs.createReadStream(abs, { start, end }).pipe(res);
  } else {
    res.writeHead(200, { 'content-type': type, 'content-length': st.size, 'accept-ranges': 'bytes', 'cache-control': 'no-cache', etag });
    fs.createReadStream(abs).pipe(res);
  }
}

function readBody(req, limit = 4 * 1024 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []; let n = 0;
    req.on('data', c => { n += c.length; if (n > limit) { reject(new Error('太大')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function spawnAudit(exe, args) { const c = spawn(exe, args, { detached: true, stdio: 'ignore', windowsHide: true, env: { ...process.env } }); c.unref(); }

function kickAfterWrite(root) { setImmediate(() => { try { const p = P(root); if (!isSample(p)) AU.auditKick(p, { spawnFn: spawnAudit }); } catch {} }); }
const KICK_OPS = new Set(['create', 'update', 'entryReview', 'fbAdd', 'intakeApply']);
export function createServer() {

  try { setLiveSnapshots(path.join(S.globalStateDir(), '现场图')); } catch {}
  return http.createServer(async (req, res) => {
    try {

      const authority = String(req.headers.host || '');
      const host = authority.split(':')[0];
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('X-Frame-Options', 'DENY');
      res.setHeader('Referrer-Policy', 'no-referrer');
      if (req.headers['sec-fetch-site'] === 'cross-site') { res.writeHead(403); return res.end('forbidden'); }
      if (!['127.0.0.1', 'localhost'].includes(host)) { res.writeHead(403); return res.end('forbidden'); }
      const origin = req.headers.origin;
      if (origin && origin !== 'http://' + authority) { res.writeHead(403); return res.end('forbidden'); }
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname === '/api/timeline') {
        if (req.method !== 'GET') return sendJSON(res, 405, { ok: false, error: '只支持 GET' });
        const name = u.searchParams.get('project');
        if (!name || /[\\/:*?"<>|\x00-\x1f]/.test(name) || name === '.' || name === '..' || !S.isConfigured()) {
          return sendJSON(res, 400, { ok: false, error: '请传协作根下的项目文件夹名' });
        }
        const root = fs.realpathSync(S.collabRoot());
        const project = path.join(root, name);
        if (!S.isProject(project) || !insideDir(root, fs.realpathSync(project)) || !insideDir(project, fs.realpathSync(path.join(project, '_hub', '项目.md')))) {
          return sendJSON(res, 404, { ok: false, error: '找不到项目' });
        }
        return sendJSON(res, 200, { ok: true, data: timelineData(S.projectAt(project)) });
      }
      if (u.pathname === '/api/rpc' && req.method === 'POST') {
        const body = JSON.parse((await readBody(req, 64 * 1024 * 1024)).toString('utf8') || '{}');
        const fn = Object.hasOwn(OPS, body.op) ? OPS[body.op] : null;
        if (!fn) return sendJSON(res, 400, { ok: false, error: `没有操作 ${body.op}` });
        try { const data = await fn(body.args || {}); if (KICK_OPS.has(body.op) && body.args && body.args.root) kickAfterWrite(body.args.root); return sendJSON(res, 200, { ok: true, data }); }
        catch (e) { return sendJSON(res, 200, { ok: false, error: e.message }); }
      }
      if (u.pathname === '/api/upload' && req.method === 'POST') {
        const p = P(u.searchParams.get('root'));
        if (isSample(p)) return sendJSON(res, 200, { ok: false, error: '示例项目只能看，不能改' });
        const name = path.basename(u.searchParams.get('name') || 'file').replace(/[\\/:*?"<>|]/g, '_');
        ensureDir(p.samples);
        let dst = path.join(p.samples, name);
        for (let i = 2; exists(dst) || exists(dst + '.part'); i++) dst = path.join(p.samples, name.replace(/(\.[^.]+)?$/, `_${i}$1`));

        const part = dst + '.part';
        try { await pipeline(req, fs.createWriteStream(part, { flags: 'wx' })); fs.renameSync(part, dst); }
        catch (e) { try { fs.rmSync(part, { force: true }); } catch {} return sendJSON(res, 200, { ok: false, error: `没传完：${e.message}` }); }
        const id = registerDropped(p, rel(p.root, dst), u.searchParams.get('line') || '');
        kickAfterWrite(p.root);
        return sendJSON(res, 200, { ok: true, data: { id } });
      }

      if (u.pathname === '/api/fbfile' && req.method === 'POST') {
        const p = P(u.searchParams.get('root'));
        if (isSample(p)) { req.resume(); return sendJSON(res, 200, { ok: false, error: '示例项目只能看，不能改' }); }
        const id = String(u.searchParams.get('id') || '').toUpperCase(); const n = +u.searchParams.get('n');
        if (!/^F\d{3,}$/.test(id) || !FB.readRound(p, id).原话.some(x => x.n === n)) { req.resume(); return sendJSON(res, 200, { ok: false, error: `${id} 没有原话 ${n}` }); }
        const dst = FB.reserveAttachment(p, id, n, u.searchParams.get('name') || 'file');
        const part = dst + '.part';
        try { await pipeline(req, fs.createWriteStream(part)); fs.renameSync(part, dst); }
        catch (e) { try { fs.rmSync(part, { force: true }); } catch {} return sendJSON(res, 200, { ok: false, error: `没传完：${e.message}` }); }
        const r = FB.commitAttachment(p, id, n, dst, USER);
        return sendJSON(res, 200, { ok: true, data: { rel: r } });
      }

      if (u.pathname === '/live/img') {
        const f = liveImage(liveTarget(u.searchParams.get('root')), String(u.searchParams.get('sid') || ''), String(u.searchParams.get('path') || ''), +u.searchParams.get('n') || 0);
        if (!f) { res.writeHead(404); return res.end(); }
        return serveFile(req, res, f);
      }
      if (u.pathname === '/file') {
        const p = P(u.searchParams.get('root'));
        const r = String(u.searchParams.get('rel') || '');
        const abs = path.resolve(fromRel(p.root, r));
        if (!insideDir(p.root, abs)) { res.writeHead(403); return res.end(); }
        if (!insideDir(fs.realpathSync(p.root), fs.realpathSync(abs))) { res.writeHead(403); return res.end(); }
        res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; style-src 'unsafe-inline'");
        return serveFile(req, res, abs);
      }

      let f = u.pathname === '/' ? '/index.html' : decodeURIComponent(u.pathname);
      const abs = path.resolve(path.join(S.TOOL_DIR, 'app', f));
      if (!insideDir(path.join(S.TOOL_DIR, 'app'), abs)) { res.writeHead(403); return res.end(); }
      return serveFile(req, res, abs);
    } catch (e) {
      try { sendJSON(res, 500, { ok: false, error: e.message }); } catch {}
    }
  });
}

async function probe(port) {
  return new Promise(resolve => {
    const r = http.request({ host: '127.0.0.1', port, path: '/api/rpc', method: 'POST', headers: { 'content-type': 'application/json' }, timeout: 1500 }, res => {
      let b = ''; res.on('data', c => b += c); res.on('end', () => { try { const d = JSON.parse(b).data; resolve(d && d.app === APP ? d : false); } catch { resolve(false); } });
    });
    r.on('error', () => resolve(null)); r.on('timeout', () => { r.destroy(); resolve(null); });
    r.end(JSON.stringify({ op: 'health' }));
  });
}

function openWindow(url) {
  const program = { win32: 'explorer.exe', darwin: 'open', linux: 'xdg-open' }[process.platform];
  if (program) spawn(program, [url], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
}

export async function startServer({ open = false } = {}) {
  const base = S.config().端口 || 17820;
  for (let port = base; port < base + 10; port++) {
    const st = await probe(port);
    if (st && st.ver === VER && st.tool === S.TOOL_DIR && st.root === S.collabRoot()) { const url = `http://127.0.0.1:${port}/`; if (open) openWindow(url); console.log(`看板已在运行：${url}`); return { server: null, url, reused: true }; }
    if (st !== null) continue;
    const server = createServer();
    const ok = await new Promise(resolve => { server.once('error', () => resolve(false)); server.listen(port, '127.0.0.1', () => resolve(true)); });
    if (!ok) continue;

    const stopCycles=startCycles();server.once('close',stopCycles);
    const stopIntake = startIntakeWatcher(); server.once('close', stopIntake);
    if (S.isConfigured()) { ensureDir(S.collabRoot()); try { ensureLibrary(); } catch (e) { console.error(`通用素材库：${e.message}`); } }
    console.log(`视觉工作室看板：http://127.0.0.1:${port}/（协作根 ${S.collabRoot() || '还没设置，看板里会让你选'}）`);
    if (open) { openWindow(`http://127.0.0.1:${port}/`); }
    return { server, url: `http://127.0.0.1:${port}/`, reused: false };
  }
  throw new Error('看板端口被占用，请检查 HUB_PORT');
}
