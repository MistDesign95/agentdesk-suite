import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { runDelegated, acquireProcessLock } from './dsh-coordinator.mjs';
import { spawn, spawnSync } from 'node:child_process';
import { TOOL_DIR, config, listCards, readProjectCard, readLocal, saveLocal, projectAt, isProject } from './store.mjs';
import { getSection } from './fm.mjs';
import { now, short, parseTime, withLock, ensureDir, exists, readText, readJSON, writeJSON, writeAtomic, idCompare } from './util.mjs';
import { isUser, PROJECT_EXT } from './schema.mjs';
import { listChecks, criteriaOf, userRejected } from './check.mjs';
import { listExp } from './exp.mjs';
import { parseProgress, PROGRESS } from './handoff.mjs';
import { tidyPlan } from './history.mjs';
import { auditTraces } from './live.mjs';

export const AUDIT_DIR = () => process.env.HUB_AUDIT_DIR || path.join(TOOL_DIR, '.local', '自检');
const DEFAULT_EVERY = { 版本: 5, 包: 2, 卡片: 0 };

export function auditEvery() {
  const c = (config() || {}).自检 || {}; const n = (k) => (c[k] === undefined || c[k] === '' ? DEFAULT_EVERY[k] : Math.max(0, Math.floor(+c[k] || 0)));
  return { 版本: n('版本'), 包: n('包'), 卡片: n('卡片') };
}

export function auditSettings() {
  const c = (config() || {}).自检 || {}; const ev = auditEvery();
  return { 自动: !!c.自动, ...ev, 痛点数: c.痛点数 || 0, 专家经验数: c.专家经验数 || 0, 调配结果数: c.调配结果数 || 0, Codex入口: c.Codex入口 || '', 审核端: c.审核端 || '', 审核人: c.审核人 || 'DSH审核', 模型: c.模型 || '' };
}
const tuningKeys = { 专家自检: '专家经验数', 调配专家: '调配结果数' };
export function cyclePolicy(scope) {
  if (!Object.hasOwn(tuningKeys,scope)) throw new Error('未知的自调教范围');
  const settings = readLocal().自检 || config().自检 || {};
  const legacy = Number(settings[tuningKeys[scope]]) || 0;
  const saved = settings.自调教?.[scope] || {};
  return { 条目数: legacy || 5, 自动唤起: saved.自动唤起 ?? (legacy > 0),
    唤起二审: saved.唤起二审 ?? false, 自动应用: saved.自动应用 ?? false };
}
export function setCyclePolicy(scope, patch, by) {
  if (!isUser(by)) throw new Error('自调教设置只有用户能改');
  cyclePolicy(scope);
  const count = Number(patch.条目数);
  if (!Number.isInteger(count) || count < 1 || count > 999) throw new Error('条目数须为 1–999 的整数');
  const switches = {};
  for (const k of ['自动唤起','唤起二审','自动应用']) {
    if (typeof patch[k] !== 'boolean') throw new Error('请设置'+k);
    switches[k] = patch[k];
  }
  const settings = readLocal().自检 || config().自检 || {};
  saveLocal({ 自检: { ...settings, [tuningKeys[scope]]: count, 自调教: { ...settings.自调教, [scope]: switches } } });
  return cyclePolicy(scope);
}
export function setAuditSettings(patch, by) {
  if (!isUser(by)) throw new Error('台账自检的开关和间隔只有用户能改（看板「台账自检」里）');
  const cur = { ...((readLocal() || {}).自检 || {}) }; const next = { ...cur };
  if ('自动' in patch) next.自动 = !!patch.自动;
  for (const k of ['版本', '包', '卡片','痛点数','专家经验数','调配结果数']) if (k in patch) { const v = Math.floor(+patch[k]); if (!(v >= 0 && v <= 999)) throw new Error(`「${k}」写 0–999 的整数（0 = 不按这个算）`); next[k] = v; }
  for (const k of ['审核端', '审核人', '模型','Codex入口']) if (k in patch) next[k] = String(patch[k] || '').trim();
  const eff = k => (next[k] === undefined ? DEFAULT_EVERY[k] : next[k]);

  if (!eff('版本') && !eff('包') && !eff('卡片') && next.自动) throw new Error('开着自动唤醒时，版本、包、卡片至少留一个不是 0，不然永远不会到点（不想按次数跑就先关自动）');
  if (next.自动 && !next.审核端) throw new Error('开自动之前先填审核端入口（比如 DSH 的 dsh-review.cmd 的完整路径）');
  saveLocal({ 自检: next });
  return auditSettings();
}
export const AUDIT_DO = ['守了', '没守', '看不出'];
export const AUDIT_EFFECT = ['有用', '没用', '看不出'];
export const AUDIT_OLD = ['还在', '没了', '变了', '看不出'];
export const AUDIT_VERDICTS = ['有痛点', '没发现', '看不出'];
export const PAIN_STATES = ['待看', '认', '不认'];
const ALIAS = { 遵守: '守了', 做了: '守了', 通过: '守了', 未遵守: '没守', 没遵守: '没守', 没做: '没守', 不通过: '没守', 无法判定: '看不出', 看不出来: '看不出', 有效: '有用', 无效: '没用', 无用: '没用', 仍在: '还在', 还有: '还在', 消失: '没了', 解决: '没了', 改变: '变了' };
const normV = (v, set) => { const x = String(v || '').trim().replace(/[。.]$/, ''); const y = ALIAS[x] || x; return set.includes(y) ? y : ''; };
const A = v => (Array.isArray(v) ? v : v ? [v] : []);
const cut = (s, n) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
const lower = p => path.resolve(String(p || '')).toLowerCase();
const DAY = 86400000;
const ENG_RE = new RegExp(`(${PROJECT_EXT.map(e => e.replace('.', '\\.')).join('|')})$`, 'i');

export const ALL_AUDIT_RULES = [
  { n: 1, 名: '开工只读一小包', 规矩: '开工 hub brief 读接班阅读包，不整个翻 _hub，不读过版和历史', 执行度: '开工的会话是不是先 hub brief；有没有直接去读 _hub 里一张张卡片、历史、过版的东西', 效果: '读完阅读包，是不是还要回头翻很多东西、或者问用户才知道做到哪' },
  { n: 2, 名: '改工程前备份，工程只留一个名字', 规矩: '改工程前 hub checkpoint；不另存 _v02、副本、日期后缀', 执行度: '改工程（改文件或通过软件桥改）之前有没有备份；有没有新出现的同名副本、没登记的改动（补录卡）', 效果: '出问题时能不能靠历史退回去；补录卡是不是越来越少' },
  { n: 3, 名: '渲染只出到 render\\', 规矩: '渲染前 hub render 拿路径，只出到工程旁的 render\\', 执行度: '版本的小样、渲染输出是不是都在 render\\ 或 _hub\\小样\\；有没有渲到桌面、默认位置', 效果: '登记版本、审阅时是不是一下就找得到渲染' },
  { n: 4, 名: '登记版本写清画面、下一步，挂上工作包', 规矩: 'hub new V 写「画面」、--下一步（进「遗留」）；挂在工作包上就写 --工作包', 执行度: '这段时间的版本里写了画面、下一步、工作包的比例', 效果: '后面的会话是不是靠「画面」就够、不用开图；是不是照「下一步」接着做' },
  { n: 5, 名: '交班留下一步', 规矩: '一个交付单元做完、上下文压缩、或出现交班提醒时，当场留下一步（版本的下一步或 hub next）', 执行度: '这段时间留了几次下一步、交班卡；接班的会话是不是一上来就有东西可接', 效果: '接班的会话有没有又回头问用户「做到哪了」、重复做已经做过的' },
  { n: 6, 名: '用户在对话里纠正、叫停，记成用户插手', 规矩: '用户在对话里纠正方向、叫停 → hub note 工作包 "用户插手：…"', 执行度: '用户在对话里说的话里，像是纠正、叫停的有几句，记成「用户插手」的有几条', 效果: '记下的插手后面有没有人照着做（同一件事用户有没有说第二遍）', 移交: '中台回顾（desk 定期派活：台账更新满几次自动派中台补录）' },
  { n: 7, 名: '经验当时记、挂上卡；记下的坑别再踩', 规矩: '踩了坑、试出好用的做法当时 hub exp，挂上卡', 执行度: '这段时间记了几条、挂卡的比例；会话里明显碰了壁、改了做法却没记的', 效果: '以前记过的坑这段时间有没有又踩一次' },
  { n: 8, 名: '完成标准逐项写判法，检查照判法记', 规矩: '工作包的完成标准一项一行写判法（脚本 / 自查 / 审核 / 你），版本照判法记检查', 执行度: '新包写了完成标准、每项写了判法的比例；检查是不是照判法记的（审核项不是执行人自己审）', 效果: '审核时「无法判定」多不多；有没有审核说过了、用户却不认的' },
  { n: 9, 名: '中台只调度', 规矩: '中台不读工程和日志、不替执行人做技术决定；没放权的步骤带用户同意的原话；送审照完成标准走', 执行度: '中台的会话有没有去读、改工程文件；派活、返工有没有带用户同意；该送审的有没有送', 效果: '用户插手、返工的次数有没有因为中台调度变少' },
  { n: 10, 名: '工具卡手', 规矩: 'hub 命令出错、被拦时，照提示改了再来，不绕开工具（手写台账文件、跳过步骤）', 执行度: 'hub 命令报错、被拦了几次；之后是照提示改对了，还是绕开工具', 效果: '拦住的是不是该拦的；提示有没有让它一次改对' },
];

export const AUDIT_RULES = ALL_AUDIT_RULES.filter(r => !r.移交);

const fileOf = id => path.join(AUDIT_DIR(), `${id}.json`);
export function listAudits({ root = '' } = {}) {
  let fs_ = []; try { fs_ = fs.readdirSync(AUDIT_DIR()).filter(f => /^A\d{3,}\.json$/.test(f)); } catch {}
  const out = fs_.map(f => readJSON(path.join(AUDIT_DIR(), f), null)).filter(Boolean).sort((a, b) => a.id.localeCompare(b.id, 'en', { numeric: true }));
  return root ? out.filter(a => lower(a.项目根) === lower(root)) : out;
}
export function readAudit(id) {
  id = String(id || '').trim().toUpperCase();
  const a = readJSON(fileOf(id), null); if (!a) throw new Error(`没有台账自检 ${id}`); return a;
}
function nextId() {
  let max = 0; try { for (const f of fs.readdirSync(AUDIT_DIR())) { const m = f.match(/^A(\d{3,})\.json$/); if (m) max = Math.max(max, +m[1]); } } catch {}
  return `A${String(max + 1).padStart(3, '0')}`;
}

export function auditWindow(p, t = Date.now()) {
  const last = listAudits({ root: p.root }).slice(-1)[0] || null;
  const from = (last && parseTime(last.窗口?.到)) || t - 14 * DAY;
  return { from, to: t, 上次: last ? last.id : '', 截至: last && last.截至 ? last.截至 : null };
}

function newWork(cards, w) {
  const after = s => parseTime(s) > w.from;
  const V = cards.filter(c => c.type === 'V' && (w.截至 ? !w.截至.V || idCompare(c.id, w.截至.V) > 0 : after(c.fields.创建)));
  const done = cards.filter(c => c.type === 'W' && c.fields.状态 === '完成' && (w.截至 ? !A(w.截至.收尾).includes(c.id) : after(c.fields.更新)));
  return { V, done };
}
function cutoff(cards) {
  const vs = cards.filter(c => c.type === 'V').map(c => c.id).sort(idCompare);
  return { V: vs[vs.length - 1] || '', 收尾: cards.filter(c => c.type === 'W' && c.fields.状态 === '完成').map(c => c.id), 卡: cards.length };
}
export function auditDue(p, { all = null } = {}) {
  const w = auditWindow(p); const cards = all || listCards(p); const ev = auditEvery();
  const nw = newWork(cards, w); const 版本 = nw.V.length; const 包 = nw.done.length;
  const 卡片 = w.截至 && typeof w.截至.卡 === 'number' ? Math.max(0, cards.length - w.截至.卡) : cards.filter(c => parseTime(c.fields.创建) > w.from).length;
  const due = (ev.版本 > 0 && 版本 >= ev.版本) || (ev.包 > 0 && 包 >= ev.包) || (ev.卡片 > 0 && 卡片 >= ev.卡片);
  return { due, 版本, 包, 卡片, 每: ev, 上次: w.上次, 从: now(new Date(w.from)) };
}

export function auditDueText(p, d = auditDue(p)) {
  return `台账自检到点（${d.上次 ? `上次 ${d.上次} 之后` : '还没自检过，最近这段时间'}登记了 ${d.版本} 个版本、收尾 ${d.包} 个包、新增 ${d.卡片} 张卡片）：查的是规矩守没守、有没有用，不看活，只收集证据、不改东西。`
    + `hub audit run -p "${p.root}" --by <你的名字>（固定周期审核父会话派发独立子代理，原文自动入账）`;
}

function notesIn(c, from, to) {
  return (getSection(c.body, '记录') || '').split('\n').map(l => { const m = l.match(/^-\s*(\d{4}-\d\d-\d\d \d\d:\d\d)\s+(\S+)\s+(.*)$/); return m ? { t: parseTime(m[1]), 时间: m[1], by: m[2], 文: m[3], 卡: c.id } : null; })
    .filter(x => x && x.t > from && x.t <= to);
}
function eventsIn(p, from, to) {
  const out = []; let fs_ = [];
  try { fs_ = fs.readdirSync(p.state).filter(f => /^流水-\d{4}-\d{2}\.jsonl$/.test(f)); } catch {}
  for (const f of fs_) for (const l of (readText(path.join(p.state, f), '') || '').split('\n')) { try { const e = JSON.parse(l); const t = parseTime(e.时间); if (t > from && t <= to) out.push(e); } catch {} }
  return out;
}
const ids = (xs, n = 8) => (xs.length ? `（${xs.slice(0, n).join('、')}${xs.length > n ? ` 等 ${xs.length} 个` : ''}）` : '');
const pct = (a, b) => (b ? `${a}/${b}` : '0');

export function auditStats(p, win, { all = null, traces = null } = {}) {
  const cards = all || listCards(p); const { from, to } = win;
  const inWin = s => { const t = parseTime(s); return t > from && t <= to; };
  const tr = traces || (() => { try { return auditTraces(p, { from, to }); } catch { return { 读到: 0, 会话: [] }; } })();
  const S = tr.会话; const noTrace = !S.length ? '（现场读不到这段时间的会话记录：只看台账）' : '';
  const V = newWork(cards, win).V;
  const W = cards.filter(c => c.type === 'W');
  const notes = cards.flatMap(c => notesIn(c, from, to));
  const evs = eventsIn(p, from, to);
  const out = {};

  { const brief = S.filter(s => s.hub.some(h => /(^|[\s;&|(`'"\\/])hub(?:\.mjs|\.cmd)?['"`]?\s+brief\b/.test(h.文))); const raw = S.filter(s => s.读台账.length);
    out[1] = { 数: { 会话: S.length, 先brief: brief.length, 直接读台账: raw.reduce((n, s) => n + s.读台账.length, 0) },
      文: S.length ? `读得到的会话 ${S.length} 个：跑了 hub brief 的 ${brief.length} 个；直接读 _hub 里文件 ${raw.reduce((n, s) => n + s.读台账.length, 0)} 次${ids(raw.map(s => s.短号))}` : noTrace }; }

  { const cp = evs.filter(e => e.动作 === '改前备份'); const C = cards.filter(c => c.type === 'C' && inWin(c.fields.创建));
    const engEdits = S.flatMap(s => s.改.filter(e => ENG_RE.test(e.文)).map(e => `${s.短号}:${path.basename(e.文)}`));
    const bridge = S.reduce((n, s) => n + s.调用.filter(e => /c4d|cinema|after.?effects|ae[-_]|aftereffects|photoshop|blender/i.test(e.文)).length, 0);
    let copies = []; try { copies = tidyPlan(p).flatMap(g => g.收走.filter(x => inWin(x.mtime)).map(x => x.rel)); } catch {}
    out[2] = { 数: { 备份: cp.length, 补录卡: C.length, 新副本: copies.length, 改工程文件: engEdits.length, 软件桥调用: bridge },
      文: `改前备份 ${cp.length} 次；补录卡（没登记的改动）${C.length} 张${ids(C.map(c => c.id))}；这段时间新出现的同名副本 ${copies.length} 个${ids(copies, 4)}；会话里直接改工程文件 ${engEdits.length} 次${ids(engEdits, 4)}、调软件桥 ${bridge} 次${noTrace}` }; }

  { const withPrev = V.filter(v => A(v.fields.小样).length);
    const off = withPrev.filter(v => A(v.fields.小样).some(x => !/(^|\/)render\//i.test(String(x).replace(/\\/g, '/')) && !/^_hub\/小样\//.test(String(x).replace(/\\/g, '/'))));
    out[3] = { 数: { 版本: V.length, 有小样: withPrev.length, 不在render: off.length }, 文: `这段时间 ${V.length} 个版本，带小样的 ${withPrev.length} 个，小样不在 render\\ 或 _hub\\小样\\ 的 ${off.length} 个${ids(off.map(v => v.id))}` }; }

  { const hasW = W.length > 0;
    const 画面 = V.filter(v => (getSection(v.body, '画面') || '').trim()); const 下一步 = V.filter(v => (getSection(v.body, '遗留') || '').trim()); const 挂包 = V.filter(v => v.fields.工作包);
    const miss = V.filter(v => !(getSection(v.body, '画面') || '').trim()).map(v => v.id);
    out[4] = { 数: { 版本: V.length, 画面: 画面.length, 下一步: 下一步.length, 挂包: 挂包.length },
      文: `这段时间 ${V.length} 个版本：写了画面 ${pct(画面.length, V.length)}${miss.length ? `（没写的：${miss.slice(0, 8).join('、')}${miss.length > 8 ? ` 等 ${miss.length} 个` : ''}）` : ''}，写了下一步（遗留）${pct(下一步.length, V.length)}${hasW ? `，挂了工作包 ${pct(挂包.length, V.length)}` : '（项目没有工作包）'}` }; }

  { const prog = cards.filter(c => ['W', 'R'].includes(c.type)).map(c => parseProgress(getSection(c.body, PROGRESS))).filter(x => x && inWin(x.时间));
    const H = cards.filter(c => c.type === 'H' && inWin(c.fields.创建));
    const hand = S.filter(s => s.你.length && /接班：/.test(s.你[0].文));
    const asked = hand.filter(s => s.你.slice(1).some(m => !m.谁));
    out[5] = { 数: { 下一步: V.filter(v => (getSection(v.body, '遗留') || '').trim()).length + prog.length, 交班卡: H.length, 接班会话: hand.length, 接班后用户又说话: asked.length },
      文: `留下一步：版本里 ${V.filter(v => (getSection(v.body, '遗留') || '').trim()).length} 次、hub next ${prog.length} 次；交班卡 ${H.length} 张；从接班口令开始的会话 ${hand.length} 个${ids(hand.map(s => s.短号))}，其中用户后来又在对话里说过话的 ${asked.length} 个（看说的是什么）${noTrace}` }; }

  { const said = S.flatMap(s => s.你.slice(1).filter(m => !m.谁).map(m => `${s.短号}「${cut(m.文, 50)}」`)); const ins = notes.filter(n => /用户插手[:：]/.test(n.文));
    out[6] = { 数: { 用户说话: said.length, 用户插手: ins.length },
      文: `会话里用户在开头之后说的话 ${said.length} 句${said.length ? `：${said.slice(0, 6).join('；')}` : ''}；记成「用户插手」的 ${ins.length} 条${ids(ins.map(n => `${n.卡} ${cut(n.文.replace(/^.*?用户插手[:：]\s*/, ''), 30)}`), 4)}${noTrace}` }; }

  { const es = listExp(p); const win_ = es.filter(e => inWin(e.时间)); const before = es.filter(e => parseTime(e.时间) <= from && e.类 === '坑');
    const k = t => win_.filter(e => e.类 === t).length;
    out[7] = { 数: { 经验: win_.length, 挂卡: win_.filter(e => e.卡.length).length, 坑: k('坑'), 好用: k('好用'), 流程: k('流程') },
      文: `这段时间记经验 ${win_.length} 条（坑 ${k('坑')}、好用 ${k('好用')}、流程 ${k('流程')}），挂了卡的 ${pct(win_.filter(e => e.卡.length).length, win_.length)}${win_.filter(e => e.类 === '坑').length ? `；这次的坑：${win_.filter(e => e.类 === '坑').slice(-6).map(e => `${e.id}「${cut(e.内容, 40)}」`).join('；')}` : ''}${before.length ? `；以前记过的坑（对照有没有又踩）：${before.slice(-10).map(e => `${e.id}「${cut(e.内容, 40)}」`).join('；')}` : ''}` }; }

  { const newW = W.filter(w => inWin(w.fields.创建)); const crit = newW.map(w => criteriaOf(w)); const withC = crit.filter(c => c.length).length; const noJudge = crit.flat().filter(c => !c.判).length;
    const xs = V.flatMap(v => listChecks(p, v.id).map(x => ({ ...x, v })));
    const by = (k, val) => xs.filter(x => x[k] === val).length;
    const rev = xs.filter(x => x.方式 === '审核'); const self = xs.filter(x => x.方式 === '审核' && x.by && x.by === x.v.fields.执行人);
    const missed = V.filter(v => { const r = listChecks(p, v.id).filter(x => x.方式 === '审核'); return r.length && r.some(x => x.结论 === '通过') && !r.some(x => x.结论 === '不通过') && userRejected(v); });
    out[8] = { 数: { 新包: newW.length, 写了标准: withC, 没写判法: noJudge, 检查: xs.length, 审核: rev.length, 审核无法判定: rev.filter(x => x.结论 === '无法判定').length, 放过你不认: missed.length },
      文: `这段时间新建工作包 ${newW.length} 个，写了完成标准的 ${pct(withC, newW.length)}，没写判法的项 ${noJudge} 个；检查 ${xs.length} 条（脚本 ${by('方式', '脚本')}、自查 ${by('方式', '自查')}、审核 ${rev.length}），审核里无法判定 ${rev.filter(x => x.结论 === '无法判定').length} 条${self.length ? `，执行人自己记成审核的 ${self.length} 条` : ''}；审核说过了、你不认的 ${missed.length} 版${ids(missed.map(v => v.id))}` }; }

  { let hq = ''; try { hq = readProjectCard(p).fields.中台 || ''; } catch {}
    if (!hq) out[9] = { 数: { 中台: 0 }, 文: '这个项目没登记中台：这条看不出' };
    else {
      const hs = S.filter(s => s.角色 === '中台'); const touch = hs.flatMap(s => [...s.读, ...s.改].filter(e => !/[\\/]_hub[\\/]/.test(e.文)).map(e => `${s.短号}:${cut(path.basename(e.文), 30)}`));
      const disp = notes.filter(n => /派活给 /.test(n.文)); const okd = disp.filter(n => /用户同意|已放权/.test(n.文)); const rw = notes.filter(n => /返工单|返工第/.test(n.文));
      const imp = V.flatMap(v => listChecks(p, v.id).filter(x => x.导入)).length;
      out[9] = { 数: { 中台会话: hs.length, 碰工程: touch.length, 派活: disp.length, 带同意: okd.length, 返工: rw.length, 代录审核: imp },
        文: `中台 ${hq}；读得到的中台会话 ${hs.length} 个，读 / 改了台账以外的文件 ${touch.length} 次${ids(touch, 4)}；派活 ${disp.length} 次（带用户同意或已放权的 ${okd.length}）；返工 ${rw.length} 次；按原文代录的审核 ${imp} 条${noTrace}` };
    }
  }

  { const bad = S.flatMap(s => s.hub.filter(h => h.坏).map(h => `${s.短号}「${cut(h.文, 60)}」`)); const total = S.reduce((n, s) => n + s.hub.length, 0);
    out[10] = { 数: { hub命令: total, 报错: bad.length, 别的命令失败: S.reduce((n, s) => n + s.坏.length, 0) },
      文: `读得到的 hub 命令 ${total} 条，报错或被拦 ${bad.length} 条${bad.length ? `：${bad.slice(0, 6).join('；')}` : ''}；别的命令失败 ${S.reduce((n, s) => n + s.坏.length, 0)} 次${noTrace}` }; }
  return { 规矩: out, 会话: S, 读到: tr.读到, 不计: tr.不计 || 0 };
}

export function openPains(p) {
  const as = listAudits({ root: p.root }); const byRule = new Map();
  for (const a of as) for (const r of A(a.规矩)) {
    if (!r.痛点 || r.痛点状态 === '不认') continue;
    if (!AUDIT_RULES.some(x => x.n === r.n)) continue;
    const pid = `${a.id}-${r.n}`;
    if (!byRule.has(r.n)) byRule.set(r.n, []);
    byRule.get(r.n).push({ pid, a, r });
  }
  const out = [];
  for (const [n, xs] of [...byRule].sort((x, y) => x[0] - y[0])) {
    const ids = new Set(xs.map(x => x.pid)); const last = xs[xs.length - 1];
    const reviews = as.flatMap(b => A(b.回顾).filter(o => ids.has(o.痛点)).map(o => ({ ...o, 自检: b.id })));
    const lastReview = reviews[reviews.length - 1];

    if (lastReview && lastReview.结论 === '没了' && lastReview.自检.localeCompare(last.a.id, 'en', { numeric: true }) > 0) continue;
    const handled = [...xs].reverse().find(x => x.r.处理);
    out.push({ id: last.pid, 时间: last.a.时间, n, 痛点: last.r.痛点, 状态: last.r.痛点状态 || '待看', 处理: handled ? handled.r.处理 : null,
      回顾: reviews.slice(-4).map(o => o.结论), 首次: xs[0].a.时间, 合并: xs.length > 1 ? xs.map(x => x.pid) : [] });
  }
  return out;
}
function changesSince(fromMs) {
  const t = readText(path.join(TOOL_DIR, 'CHANGES.md'), '') || ''; const d0 = now(new Date(fromMs)).slice(0, 10);
  return t.split(/\r?\n/).filter(l => /^\d{4}-\d\d-\d\d \|/.test(l) && l.slice(0, 10) >= d0).slice(-8).map(l => cut(l, 160));
}
const hm = ms => (ms ? short(now(new Date(ms))) : '?');

function auditInput(p, t = Date.now()) {
  const win = auditWindow(p, t), all = listCards(p);
  return { win, all, st: auditStats(p, win, { all }), prev: listAudits({ root: p.root }).slice(-1)[0] || null, pains: openPains(p), cutoff: cutoff(all) };
}
export function auditTask(p, { t = Date.now(), input = auditInput(p, t) } = {}) {
  const { win, all, st, prev, pains } = input;
  let proj = {}; try { proj = readProjectCard(p).fields; } catch {}
  const others = listAudits().filter(a => lower(a.项目根) !== lower(p.root) && parseTime(a.时间) > t - 30 * DAY)
    .flatMap(a => A(a.规矩).filter(r => r.痛点 && r.痛点状态 === '认').map(r => `- ${a.id}-${r.n}（${a.项目}，第 ${r.n} 条）${cut(r.痛点, 80)}`)).slice(-6);
  const out = [];
  out.push(`# 台账自检单：项目「${proj.名称 || p.name}」｜${hm(win.from)} → ${hm(win.to)}`);
  out.push(`项目文件夹：${p.root}（只读）`);
  out.push('', '你是本机的「审核端」，这次不审活儿：查的是台账和规矩本身——规矩执行度高不高、有没有效果。你的作用是收集证据，不是干活、不是提方案。');
  out.push('', '## 怎么判');
  out.push('- 每条规矩看两件事：执行度（该做的时候做了没）、效果（做了有没有起到它要的作用）。不评价画面、工程、活干得好不好。');
  out.push('- 证据只从这份单子、和单子里点到的台账文件来（项目文件夹的 _hub\\ 下）。不读会话记录原文、不读工程、不跑会改东西的命令。');
  out.push('- 判「守了」之前先找反例。样本少（比如只有一两个会话、没有该做的场合）就判「看不出」，别硬判。');
  out.push('- 先确认规则生效时间，只用生效后的适用任务判断现行规矩；旧版本可作背景，不倒推违规或效果没用。没有生效后的完整样本，执行度和效果判看不出；证据不足本身不是痛点。');
  out.push('- 第 1 条的到货整理不要求先建工作包：hub intake 看清单后 hub brief Jxxx；工具已给出的单批阅读包也算。按包点名读本批方案、必要素材属正常阅读，不等于遍历整个 _hub。');
  out.push('- 痛点只写一句可能的原因：规矩没说清 / 工具不好用 / 太费事 / 和别的规矩打架 / agent 没读到这条。不写改法、不写泛泛的建议；没有就写 无。');
  out.push('', `## 第一层：现状（每条规矩一行 ITEM）${prev ? `｜上次自检 ${prev.id}（${short(prev.时间)}）` : ''}`);
  for (const r of AUDIT_RULES) {
    const s = st.规矩[r.n] || { 文: '', 数: {} };
    out.push('', `### ${r.n}. ${r.名}`, `规矩：${r.规矩}`, `执行度看：${r.执行度}`, `效果看：${r.效果}`, `工具算的：${s.文 || '（没有）'}`);
    const pr = prev && A(prev.规矩).find(x => x.n === r.n);
    if (pr) out.push(`上次（${prev.id}）：${pr.执行度}｜效果 ${pr.效果}${prev.数字?.[r.n] ? `｜数：${Object.entries(prev.数字[r.n]).map(([k, v]) => `${k} ${v}`).join('、')}` : ''}${pr.痛点 ? `｜痛点：${cut(pr.痛点, 60)}` : ''}`);
  }
  out.push('', '## 第二层：回顾（每条线索一行 OLD：还在 / 没了 / 变了 / 看不出；同一条规矩的旧痛点已合成一条，判「没了」整条关掉）');
  if (!pains.length) out.push('（这个项目以前没记过要回顾的痛点）');
  for (const x of pains) out.push(`- ${x.id}（${short(x.时间)}，第 ${x.n} 条，认定：${x.状态}${x.合并?.length ? `，同一条线索从 ${short(x.首次)} 起记过 ${x.合并.length} 次` : ''}${x.回顾.length ? `，最近回顾：${x.回顾.join('→')}` : ''}）${cut(x.痛点, 120)}${x.处理 ? `｜人工处理 ${x.处理.状态}（${x.处理.处理人}）：${x.处理.说明}；待验证：${x.处理.验证}` : ''}`);
  if (others.length) { out.push('', '别的项目最近同类规矩上用户认过的痛点（只作参考，不用写 OLD）：'); out.push(...others); }
  const ch = changesSince(win.from);
  out.push('', `这段时间工具和规矩改过（CHANGES.md，对照前后执行度用）：${ch.length ? '' : '没有'}`); out.push(...ch.map(l => `- ${l}`));
  out.push('', `## 会话轨迹摘要（现场面板从本机会话记录读的；干活的会话读得到 ${st.读到} 个，下面最多列 12 个${st.不计 ? `；另有 ${st.不计} 个审批复核、自检或调度会话不计入` : ''}）`);
  if (!st.会话.length) out.push('（读不到：会话记录太早，或者 agent 不在这台电脑上跑。依赖轨迹的条目判「看不出」）');
  for (const s of st.会话) {
    out.push('', `### ${s.agent}·${s.短号}${s.子 ? '（子会话）' : ''}｜${s.角色 || '执行'}｜${s.工作包 || '没挂工作包'}｜${s.模型 || '模型不明'}｜${hm(s.开始)} → ${hm(s.最后)}${s.只读了最后一段 ? '｜只读到最后一段' : ''}`);
    out.push(`动作数：${Object.entries(s.数).map(([k, v]) => `${k} ${v}`).join('、') || '—'}`);
    const L = (label, xs) => { if (xs.length) out.push(`${label}：${xs.map(x => `${hm(x.t).slice(-5)} ${x.谁 ? `［${x.谁}］` : ''}${x.文}${x.坏 ? '（失败）' : ''}`).join(' ｜ ')}`); };
    L('用户 / 别的会话说', s.你); L('hub 命令', s.hub); L('失败的别的命令', s.坏); L('直接读台账文件', s.读台账); L('读', s.读); L('改', s.改); L('调用接口', s.调用);
  }
  out.push('', '## 输出格式（只输出这些行，别的不要）');
  out.push('VERDICT: 有痛点 | 没发现 | 看不出');
  out.push('ITEM <规矩号> | 守了 | 没守 | 看不出 | 效果: 有用 | 没用 | 看不出 | 证据: <卡号、会话短号、数字> | 痛点: <一句可能的原因；没有写 无>');
  out.push('OLD <痛点编号> | 还在 | 没了 | 变了 | 看不出 | 证据: …');
  out.push('SUMMARY: 一句话');
  out.push(`ITEM 每条规矩一行（${AUDIT_RULES.map(r => r.n).join('、')}），执行度和效果各写一个词${pains.length ? `；OLD 每个旧痛点一行（${pains.map(x => x.id).join('、')}）` : ''}。字段里别出现「 | 」。`);
  return out.join('\n');
}

export function parseAudit(text) {
  const out = { verdict: '', items: new Map(), olds: new Map(), summary: '', bad: [] };
  for (const raw of String(text || '').replace(/\r/g, '').split('\n')) {
    const l = raw.trim().replace(/^[-*>\s`]+/, '').replace(/`+$/, ''); if (!l) continue;
    let m = l.match(/^VERDICT\s*[:：]\s*(.+)$/i); if (m) { out.verdict = normV(m[1].split('|')[0], AUDIT_VERDICTS) || ''; if (!out.verdict) out.bad.push(l); continue; }
    m = l.match(/^SUMMARY\s*[:：]\s*(.*)$/i); if (m) { out.summary = m[1].trim(); continue; }
    const kv = parts => { const o = {}; for (const x of parts) { const mm = x.match(/^(效果|证据|痛点)\s*[:：]\s*(.*)$/); if (mm) o[mm[1]] = mm[2].trim(); } return o; };
    m = l.match(/^ITEM\s+(\S+)\s*\|(.*)$/i);
    if (m) {
      const n = +String(m[1]).replace(/^第|条$/g, ''); const parts = m[2].split('|').map(x => x.trim());
      const 执行度 = normV(String(parts[0] || '').replace(/^执行度\s*[:：]\s*/, ''), AUDIT_DO); const o = kv(parts.slice(1)); const 效果 = normV(o.效果, AUDIT_EFFECT);
      if (!Number.isInteger(n) || n < 1 || !执行度 || !效果) { out.bad.push(l); continue; }
      const pain = String(o.痛点 || '').trim(); out.items.set(n, { 执行度, 效果, 证据: o.证据 || '', 痛点: /^(无|没有|none|—|-)?$/i.test(pain) ? '' : pain });
      continue;
    }
    m = l.match(/^OLD\s+(A\d{3,}-\d+)\s*\|(.*)$/i);
    if (m) { const parts = m[2].split('|').map(x => x.trim()); const r = normV(String(parts[0] || '').replace(/^(结论|回顾)\s*[:：]\s*/, ''), AUDIT_OLD); if (!r) { out.bad.push(l); continue; } out.olds.set(m[1].toUpperCase(), { 结论: r, 证据: kv(parts.slice(1)).证据 || '' }); continue; }
    if (/^(ITEM|OLD)\b/i.test(l)) out.bad.push(l);
  }
  return out;
}

export function auditImport(p, { text = '', 审核人 = '', 模型 = '', 会话 = '', 调度会话 = '', 调度任务 = '', 快照 = null, 缺项记看不出 = false, by } = {}) {
  if (!by) throw new Error('要写明是谁（--by …）');
  if (!String(text).trim()) throw new Error('没有审核端的输出：--文件 <输出文件>，或从 stdin 传');
  审核人 = String(审核人 || '').trim();
  if (!审核人) throw new Error('--审核人 写审核端的名字（比如 DSH审核）');
  if (审核人.toLowerCase() === String(by).trim().toLowerCase()) throw new Error('审核人和代录人不能是同一个：台账自检要交给另一个会话（审核端）做');
  const win = 快照?.win || auditWindow(p);
  return withLock(path.join(AUDIT_DIR(), '.lock'), () => {
    ensureDir(AUDIT_DIR());
    if (快照 && auditWindow(p).上次 !== win.上次) throw new Error('自检期间已有新回执，当前原文保留但不覆盖新窗口');
    const id = nextId();
    const rawFile = path.join(AUDIT_DIR(), `${id}-原文.txt`);
    writeAtomic(rawFile, String(text));
    const hash = crypto.createHash('sha256').update(String(text)).digest('hex').slice(0, 16);
    const r = parseAudit(text);
    const pains = 快照?.pains || openPains(p);
    const missI = AUDIT_RULES.filter(x => !r.items.has(x.n)).map(x => x.n);
    const missO = pains.filter(x => !r.olds.has(x.id)).map(x => x.id);
    const probs = [...(r.verdict ? [] : ['没有 VERDICT 行']), ...(missI.length ? [`缺第 ${missI.join('、')} 条的 ITEM`] : []), ...(missO.length ? [`缺旧痛点 ${missO.join('、')} 的 OLD`] : []), ...(r.bad.length ? [`看不懂的行 ${r.bad.length} 条：${r.bad.slice(0, 3).map(x => cut(x, 60)).join('；')}`] : [])];
    if (probs.length && !缺项记看不出) {
      fs.renameSync(rawFile, path.join(AUDIT_DIR(), `${id}-原文（没导入）-${Date.now()}.txt`));
      throw new Error(`格式不合格，没导入：${probs.join('；')}。原文照存在自检文件夹里。用同一个审核会话续问补齐（别替它补）；用户同意不再问，再加 --缺项记看不出`);
    }
    const rec = {
      id, 项目: (() => { try { return readProjectCard(p).fields.名称 || p.name; } catch { return p.name; } })(), 项目根: p.root, 时间: now(),
      窗口: { 从: now(new Date(win.from)), 到: now(new Date(win.to)) }, 截至: 快照?.cutoff || cutoff(listCards(p)), 审核人, 模型: String(模型 || '').trim(), 会话: String(会话 || '').trim(), 代录人: by,
      ...(调度会话 ? { 调度会话, 调度任务 } : {}), 原文: path.basename(rawFile), 哈希: hash, 结论: r.verdict || '看不出', 总结: r.summary,
      规矩: AUDIT_RULES.map(x => { const it = r.items.get(x.n); if (!it) return { n: x.n, 名: x.名, 执行度: '看不出', 效果: '看不出', 证据: '', 痛点: '', 说明: '审核输出里没有这一条，用户同意不再续问' };
        return { n: x.n, 名: x.名, ...it, ...(it.痛点 ? { 痛点状态: '待看' } : {}) }; }),
      回顾: pains.map(x => { const o = r.olds.get(x.id); return { 痛点: x.id, ...(o || { 结论: '看不出', 证据: '', 说明: '审核输出里没有，用户同意不再续问' }) }; }),
      数字: (() => { try { const st = 快照?.st || auditStats(p, win); return Object.fromEntries(Object.entries(st.规矩).map(([k, v]) => [k, v.数])); } catch { return {}; } })(),
    };
    writeJSON(fileOf(id), rec);
    return rec;
  });
}

export function markPain(pid, state, by) {
  if (!isUser(by)) throw new Error('痛点认不认只有用户能定（看板「台账自检」里）');
  if (!PAIN_STATES.includes(state)) throw new Error(`只能是：${PAIN_STATES.join(' / ')}`);
  const m = String(pid || '').toUpperCase().match(/^(A\d{3,})-(\d+)$/); if (!m) throw new Error('痛点编号像 A003-4');
  return withLock(path.join(AUDIT_DIR(), '.lock'), () => {
    const a = readAudit(m[1]); const r = A(a.规矩).find(x => x.n === +m[2]);
    if (!r || !r.痛点) throw new Error(`${pid} 没有痛点`);
    r.痛点状态 = state; r.用户定 = now();
    if (r.处理) { (r.处理记录 ||= []).push({ 时间: now(), 处理人: by, 结论: state, 说明: '用户在看板重新标记', 状态: '重新标记' }); delete r.处理; } writeJSON(fileOf(a.id), a); return r;
  });
}

export function triagePain(pid, state, { by, 授权 = '', 说明 = '', 验证 = '', 问题 = '', 仅待看 = false } = {}) {
  if (!by || (!isUser(by) && !String(授权).trim())) throw new Error('人工清理需要用户明确授权原话，处理人写真实名字');
  if (!['认', '不认'].includes(state)) throw new Error('人工清理结论只能是认或不认');
  if (!String(说明).trim() || (state === '认' && !String(验证).trim())) throw new Error('要写处理依据；认了的问题还要写后续怎么验证');
  const m = String(pid || '').toUpperCase().match(/^(A\d{3,})-(\d+)$/); if (!m) throw new Error('痛点编号像 A003-4');
  return withLock(path.join(AUDIT_DIR(), '.lock'), () => {
    const a = readAudit(m[1]); const r = A(a.规矩).find(x => x.n === +m[2]);
    if (!r || !r.痛点) throw new Error(`${pid} 没有痛点`);
    if (仅待看 && (r.痛点状态 || '待看') !== '待看') return r;
    const row = { 时间: now(), 处理人: by, 授权: String(授权).trim(), 结论: state, 状态: state === '认' ? '待验证' : '已归档', 说明: String(说明).trim(), 验证: String(验证).trim(), 问题: String(问题).trim() };
    r.痛点状态 = state; r.处理 = row; (r.处理记录 ||= []).push(row);
    writeJSON(fileOf(a.id), a); return r;
  });
}

const MARK = { 守了: '✓', 没守: '✗', 看不出: '?' };
export function auditText(id) {
  const a = readAudit(id);
  const out = [`# 台账自检 ${a.id}｜${a.项目}｜${short(a.时间)}｜${a.结论}`, `看的时间：${short(a.窗口.从)} → ${short(a.窗口.到)}｜审核：${a.审核人}${a.模型 ? `（${a.模型}）` : ''}，${a.代录人} 代录${a.会话 ? `｜会话 ${a.会话}` : ''}｜原文 ${a.原文}（sha256 ${a.哈希}）`];
  if (a.总结) out.push(`总结：${a.总结}`);
  out.push('', '## 现状');
  for (const r of A(a.规矩)) out.push(`${MARK[r.执行度] || ''} ${r.n}. ${r.名}：${r.执行度}｜效果 ${r.效果}${r.证据 ? `｜证据：${r.证据}` : ''}${r.痛点 ? `｜痛点（${r.痛点状态 || '待看'}）：${r.痛点}` : ''}`);
  for (const r of A(a.规矩).filter(x => x.处理)) { const d = r.处理; out.push(`人工处理 ${a.id}-${r.n}：${d.状态}｜${d.处理人}｜${d.时间}｜${d.说明}${d.问题 ? `｜关联 ${d.问题}` : ''}${d.验证 ? `｜待验证：${d.验证}` : ''}`); }
  if (A(a.回顾).length) { out.push('', '## 回顾'); for (const o of a.回顾) out.push(`- ${o.痛点}：${o.结论}${o.证据 ? `｜${o.证据}` : ''}`); }
  return out.join('\n');
}
export function auditListText(p = null) {
  const as = listAudits({ root: p ? p.root : '' });
  if (!as.length) return p ? '这个项目还没做过台账自检' : '还没做过台账自检';
  return as.slice(-20).map(a => `${a.id}｜${short(a.时间)}｜${a.项目}｜${a.结论}｜没守 ${A(a.规矩).filter(r => r.执行度 === '没守').length}、痛点 ${A(a.规矩).filter(r => r.痛点).length}（待看 ${A(a.规矩).filter(r => r.痛点 && (r.痛点状态 || '待看') === '待看').length}）`).join('\n');
}

export function auditOverview() {
  const as = listAudits();
  const byProj = {};
  for (const a of as) (byProj[a.项目根] ||= { 项目: a.项目, root: a.项目根, 次: [] }).次.push({ id: a.id, 时间: a.时间, 执行度: Object.fromEntries(A(a.规矩).map(r => [r.n, r.执行度])) });
  const rev = {};
  for (const a of as) { const k = `${a.审核人}${a.模型 ? `（${a.模型}）` : ''}`; const o = (rev[k] ||= { 审核人: k, 认: 0, 不认: 0, 待看: 0 }); for (const r of A(a.规矩)) if (r.痛点) o[r.痛点状态 || '待看']++; }
  return { 待验证: as.reduce((n, a) => n + A(a.规矩).filter(r => r.处理?.状态 === '待验证').length, 0), 规矩: ALL_AUDIT_RULES.map(r => ({ n: r.n, 名: r.名, ...(r.移交 ? { 移交: r.移交 } : {}) })), 自检: [...as].reverse(), 项目: Object.values(byProj), 审核人: Object.values(rev), 待看: as.reduce((n, a) => n + A(a.规矩).filter(r => r.痛点 && (r.痛点状态 || '待看') === '待看').length, 0), 每: auditEvery(), 设置: auditSettings(), 正在查: runningAudits(), 运行: runHistory(12) };
}

const runDir = () => path.join(AUDIT_DIR(), '.运行中');
const keyOf = root => crypto.createHash('sha1').update(lower(root)).digest('hex').slice(0, 12);
const runLog = () => path.join(AUDIT_DIR(), '运行.jsonl');
export const AUTO_BY = '视觉工作室（自动）';
function logRun(row) { try { ensureDir(AUDIT_DIR()); fs.appendFileSync(runLog(), JSON.stringify({ 时间: now(), ...row }) + '\n', 'utf8'); } catch {} }
export function runHistory(n = 20) { try { return (readText(runLog(), '') || '').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean).slice(-n).reverse(); } catch { return []; } }

export function runningAudits() {
  let fs_ = []; try { fs_ = fs.readdirSync(runDir()); } catch {}
  return fs_.map(f => readJSON(path.join(runDir(), f), null)).filter(x => x && Date.now() - (x.ms || 0) < 30 * 60e3);
}
export const auditRunMarker = root => path.join(runDir(), `${keyOf(root)}.json`);
export const pendingFile = root => path.join(runDir(), `${keyOf(root)}.待补跑`);
function markPending(root) { try { ensureDir(runDir()); fs.writeFileSync(pendingFile(root), now(), 'utf8'); } catch {} }
function clearPending(root) { try { fs.unlinkSync(pendingFile(root)); return true; } catch { return false; } }
function isRunning(root) { const x = readJSON(path.join(runDir(), `${keyOf(root)}.json`), null); return !!(x && Date.now() - (x.ms || 0) < 30 * 60e3); }

function failedRecently(root) { const r = runHistory(50).find(x => lower(x.项目根) === lower(root)); return !!(r && r.结果 === '失败' && Date.now() - parseTime(r.时间) < 10 * 60e3); }

export function auditKick(p, { spawnFn = null } = {}) {
  const st = auditSettings(); if (!st.自动 || !st.审核端) return null;
  let d; try { d = auditDue(p); } catch { return null; }
  if (!d.due) return { 状态: '没到点', d };
  if (isRunning(p.root)) {

    markPending(p.root);
    if (isRunning(p.root)) return { 状态: '正在查', d };
    clearPending(p.root);
  }
  if (failedRecently(p.root)) return { 状态: '刚失败过', d };
  const args = [path.join(TOOL_DIR, 'hub.mjs'), 'audit', 'run', '-p', p.root, '--自动', '--by', AUTO_BY];
  try {
    if (spawnFn) spawnFn(process.execPath, args);
    else { const c = spawn(process.execPath, args, { detached: true, stdio: 'ignore', windowsHide: true, env: { ...process.env } }); c.unref(); }
    return { 状态: '已叫', d };
  } catch (e) { logRun({ 项目: p.name, 项目根: p.root, 结果: '失败', 原因: `起不了后台进程：${e.message}` }); return { 状态: '失败', d }; }
}

export function reviewerEnvironment(source = process.env, platform = process.platform) {
  const env = { ...source };
  if (platform !== 'win32') return { env, powershell: '' };
  const keys = Object.keys(env).filter(k => k.toLowerCase() === 'path').sort();
  const oldPath = String(env[keys[0]] || '');
  const dirs = [...oldPath.split(';').filter(Boolean).map(x => x.replace(/^"|"$/g, '')),
    ...[source.ProgramW6432, source.ProgramFiles, source['ProgramFiles(x86)']].filter(Boolean).map(x => path.join(x, 'PowerShell', '7'))];
  const powershell = dirs.map(d => path.join(d, 'pwsh.exe')).find(f => { try { return fs.statSync(f).isFile(); } catch { return false; } }) || '';
  for (const k of keys) delete env[k];
  env.PATH = powershell ? [path.dirname(powershell), oldPath].filter(Boolean).join(';') : oldPath;
  return { env, powershell };
}

export function decodeReviewerBytes(bytes) {
  const b = bytes || Buffer.alloc(0);

  try { return new TextDecoder('utf-8', { fatal: true }).decode(b); }
  catch { return new TextDecoder('gbk').decode(b); }
}
export function callReviewer(cmd, args, timeoutMs) {
  const opt = { encoding: 'buffer', timeout: timeoutMs, windowsHide: true, maxBuffer: 64 * 1024 * 1024 };
  let r, runtime;
  if (/\.(m?js)$/i.test(cmd)) r = spawnSync(process.execPath, [cmd, ...args], opt);
  else if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(cmd)) {

    runtime = reviewerEnvironment();
    const q = x => `"${String(x).replace(/"/g, '')}"`;
    r = spawnSync('cmd.exe', ['/d', '/s', '/c', `"chcp 65001>nul & ${q(cmd)} ${args.map(q).join(' ')}"`], { ...opt, env: runtime.env, windowsVerbatimArguments: true });
  } else r = spawnSync(cmd, args, opt);
  if (r.error) return { code: -1, out: decodeReviewerBytes(r.stdout), err: r.error.message };
  const out = decodeReviewerBytes(r.stdout);
  const stderr = decodeReviewerBytes(r.stderr);
  let err = stderr.slice(-2000);
  const startupBlocked = r.status === 1 && !out.trim() &&
    /\bEPERM: operation not permitted, open ['"][^'"\r\n]+[\\/]profiles[\\/]headless[\\/]cordis\.yml['"]/i.test(stderr);
  if (startupBlocked) {
    err = 'DSH 启动时无法写入 headless 配置（EPERM）。请从有权写入 DSH 配置和会话目录的本机进程重新运行。';
  }
  if (runtime && !runtime.powershell && /Missing.*(method call|terminator)|ParserError|MissingEndParenthesis/i.test(err))
    err = '审核端脚本解析失败；子进程未找到 PowerShell 7，请安装它或使用兼容系统 PowerShell 的审核端。 ' + err;
  return { code: r.status ?? -1, out, err, startupBlocked };
}

export function finalOf(out) {
  let fin = null, sid = '';
  for (const l of String(out || '').split(/\r?\n/)) { const t = l.trim(); if (!t.startsWith('{')) continue; try { const e = JSON.parse(t); if (e.sessionId && !sid) sid = e.sessionId; if (e.type === 'final') fin = e; } catch {} }
  if (fin) return { text: String(fin.text || ''), 会话: fin.sessionId || sid, 完成: !fin.reason || fin.reason.kind === 'completed' };
  const plain = String(out || '').trim(); return plain && !plain.startsWith('{') ? { text: plain, 会话: sid, 完成: true } : null;
}

export const auditCoordinatorDir = () => path.join(AUDIT_DIR(), '调度');
export async function runAudit(p, opt = {}) {
  const r = await runAuditOnce(p, opt);

  if (!r.跳过 && clearPending(p.root)) { try { r.补跑 = auditKick(p)?.状态 || ''; } catch {} }
  return r;
}
async function runAuditOnce(p, { by = AUTO_BY, auto = false, timeoutMs = 16 * 60e3, invoke = callReviewer, readSession, waitMs } = {}) {
  const st = auditSettings();
  if (!st.审核端) throw new Error('还没填审核端入口：看板「台账自检」里填（DSH 的 dsh-review.cmd）');
  if (['已完成', '已归档'].includes(readProjectCard(p).fields.状态)) return { 跳过: '项目已完成或已归档' };
  if (auto && !auditDue(p).due) return { 跳过: '没到点' };
  const marker = path.join(runDir(), `${keyOf(p.root)}.json`); let release;
  try { release = acquireProcessLock(marker, '这个项目的台账自检', { 项目: p.name, 项目根: p.root, ms: Date.now(), 开始: now(), by }); }
  catch (e) { if (e.code === 'HUB_BUSY') return { 跳过: '这个项目的台账自检正在跑' }; throw e; }
  const t0 = Date.now();
  try {
    const r = await runDelegated({ dir: auditCoordinatorDir(), scope: '台账周期审核', p, parentRole: '周期审核调度员', childRole: '台账流程自检员', kind: '台账自检',
      endpoint: st.审核端, invoke, readSession, timeoutMs, waitMs,
      prepare: () => {
        if (auto && !auditDue(p).due) return null;
        const input = auditInput(p); return { text: auditTask(p, { t: input.win.to, input }), input };
      },
      accept: (text, job, prepared) => auditImport(p, { text, 审核人: st.审核人, 模型: job.模型, 会话: job.子会话, 调度会话: job.父会话, 调度任务: job.id, 快照: prepared.input, by }),
      retryable: e => /格式不合格/.test(e.message),
    });
    if (r.跳过) return r;
    logRun({ 项目: p.name, 项目根: p.root, 结果: '导入', 自检: r.value.id, 结论: r.value.结论, 会话: r.job.子会话, 调度会话: r.job.父会话, 续问: r.job.续问, 用时: Math.round((Date.now() - t0) / 1000) });
    return { 导入: r.value, 任务: r.job };
  } catch (e) {
    logRun({ 项目: p.name, 项目根: p.root, 结果: '失败', 原因: cut(e.message, 300), 用时: Math.round((Date.now() - t0) / 1000) });
    return { 失败: e.message };
  } finally { release(); }
}
