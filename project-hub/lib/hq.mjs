import { dispatchGuidance } from './selfcheck-store.mjs';

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { readCard, tryReadCard, listCards, updateCard, readProjectCard, writeProjectCard, TOOL_DIR } from './store.mjs';
import { isUser } from './schema.mjs';
import { getSection, appendToSection } from './fm.mjs';
import { now, withLock, ensureDir, parseTime, short } from './util.mjs';
import { criteriaOf, acceptance, listChecks, addCheck, reviewBrief, CHECK_DIR, userTook, lastUserReview, reconcileProduction } from './check.mjs';
import { handoffLine } from './brief.mjs';
import { guardArchive, hqExpertLine, executionOf, revisionForPack, archiveRevision } from './expert.mjs';
import { intakeQueueText } from './intake-auto.mjs';
import { decisionSnapshot, routingBrief } from './routing.mjs';
import { hqInfo, HQ_STEPS, HQ_STEP_NOTE, assertReviewAuthor } from './hq-policy.mjs';
export { hqInfo, HQ_STEPS, HQ_STEP_NOTE } from './hq-policy.mjs';
import { auditDue, auditDueText, auditSettings } from './audit.mjs';

const A = v => (Array.isArray(v) ? v : v ? [v] : []);
const cut = (s, n) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
const same = (a, b) => !!String(a || '').trim() && String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();

export function expertOf(info, who) {
  who = String(who || '').trim();
  if (!who || same(who, info.默认执行)) return { 是专家: false, 认过: true };
  return { 是专家: true, 认过: info.专家.some(x => same(x, who)) };
}

export function guardExpert(p, who, ok, by) {
  guardArchive(who);
  const info = hqInfo(p); const e = expertOf(info, who);
  if (!e.是专家 || e.认过) return false;
  if (!isUser(by) && !same(by, info.中台) && !String(ok || '').trim()) throw new Error(`「${who}」不是默认执行者（${info.默认执行}）：把包交给专家前先问用户，用户同意了再带上他的原话 --用户同意 "…"`);
  editProject(p, (f, log) => { f.专家 = [...new Set([...A(f.专家), String(who).trim()])]; log(`${by} 用专家：${who}${String(ok || '').trim() ? `（用户同意（专家）：${cut(ok, 120)}）` : ''}`); });
  return true;
}
export function editProject(p, fn) {
  return withLock(p.lock, () => {
    const c = readProjectCard(p); const f = { ...c.fields }; let body = c.body;
    const log = line => { body = appendToSection(body, '记录', `- ${now()} ${line}`); };
    const r = fn(f, log);
    f.更新 = now(); writeProjectCard(p, f, body, c.order);
    return r;
  });
}

export function hqOn(p, by, name = '', exec = '') {
  if (!by) throw new Error('要写明是谁（--by …）');
  const who = String(name || by).trim();
  return editProject(p, (f, log) => {
    const old = f.中台 || '';
    f.中台 = who; f.中台开始 = now(); delete f.中台交班;
    if (String(exec || '').trim()) f.默认执行 = String(exec).trim(); else if (!f.默认执行) f.默认执行 = 'Codex';
    log(`${by} 中台：${old ? `${old} → ` : ''}${who}`);
    return { old, who };
  });
}
export function hqOff(p, by) {
  if (!by) throw new Error('要写明是谁（--by …）');
  return editProject(p, (f, log) => { const old = f.中台 || ''; delete f.中台; delete f.中台开始; if (old) log(`${by} 中台 ${old} 下线`); return { old }; });
}

export function guardPackExpert(p, who, by, ok) {
  guardArchive(who);
  const info = hqInfo(p); const e = expertOf(info, who);
  if (!e.是专家 || e.认过) return false;
  if (isUser(by)) { editProject(p, (f, log) => { f.专家 = [...new Set([...A(f.专家), String(who).trim()])]; log(`${by} 用专家：${who}`); }); return false; }
  if (!info.中台 || !same(by, info.中台)) return false;
  return guardExpert(p, who, ok, by);
}

function notes(c) {
  return (getSection(c.body, '记录') || '').split('\n').map(l => { const m = l.match(/^-\s*(\d{4}-\d\d-\d\d \d\d:\d\d(?::\d\d)?)\s+(\S+)\s+(.*)$/); return m ? { t: parseTime(m[1]) || 0, by: m[2], 文: m[3] } : null; }).filter(Boolean);
}
const CLOSED = ['完成', '关闭', '制作完成'];

export function packStage(p, w, all = listCards(p), info = hqInfo(p)) {
  const f = w.fields;
  const deps = A(f.依赖).map(x => String(x).toUpperCase());
  const depOpen = deps.filter(d => { const c = all.find(x => x.id === d); return !c || !CLOSED.includes(c.fields.状态); });
  const base = { id: w.id, 标题: f.标题 || '', 状态: f.状态, 派给: f.派给 || '', 派出: f.派出 || '', 接手: f.接手 || '', 依赖: deps, 依赖没完: depOpen, 返工: +f.返工 || 0, 项: [], 版本: '' };
  if (f.停改依据) return { ...base, 阶段:'用户停改：'+f.停改依据, 谁:'' };
  if (CLOSED.includes(f.状态)) return { ...base, 阶段: f.状态, 谁: '' };
  const crit = criteriaOf(w);
  if (!crit.length) return { ...base, 阶段: '没写完成标准', 谁: '中台', 步: '拆包' };
  if (f.状态 === '待接' && !f.派出) return depOpen.length ? { ...base, 阶段: `等 ${depOpen.join('、')} 做完`, 谁: '' } : { ...base, 阶段: '待匹配执行方式，再派活', 谁: '中台', 步: '派活' };
  if (f.状态 === '待接') return { ...base, 阶段: '派出了，等执行人接手', 谁: '执行人' };
  const a = acceptance(p, w, { cards: all });
  if (!a.版本) return { ...base, 阶段: '在做，还没登记版本', 谁: '执行人' };
  const rows = a.rows; const v = a.版本;

  const vc = all.find(c => c.id === v);
  if (vc && vc.fields.阶段 === '方向稿') {
    const said = lastUserReview(vc);
    if (userTook(vc) || said === '认可') return { ...base, 版本: v, 阶段: `方向稿 ${v} 用户认可了，等执行人按这个方向出整版`, 谁: '执行人' };
    if (said === '需修改') return { ...base, 版本: v, 阶段: `方向稿 ${v} 用户要改，等执行人照用户原话改方向稿`, 谁: '执行人' };
    return { ...base, 版本: v, 阶段: `方向稿 ${v} 等用户定方向（给用户看；用户在聊天里说了就 hub verdict ${v} 认可|需修改 --原话 "…"）`, 谁: '你' };
  }
  const lastRev = Math.max(0, ...listChecks(p, v).filter(x => x.方式 === '审核').map(x => parseTime(x.时间) || 0));
  const lastV = parseTime((all.find(c => c.id === v) || { fields: {} }).fields.创建) || 0;

  const ns = notes(w);
  let last = -1; ns.forEach((n, i) => { if (/用户同意（|用户插手[:：]|^返工第 \d+ 轮|^导入 /.test(n.文)) last = i; });
  const appeal = ns.filter((n, i) => i > last && /申诉[:：]/.test(n.文) && n.t >= Math.max(lastRev, lastV));
  const nums = rs => rs.map(r => r.n);
  const selfTodo = rows.filter(r => ['自查', '脚本'].includes(r.判) && ['没查', '还不算'].includes(r.状态));
  const revTodo = rows.filter(r => (r.判 === '审核' || !r.判) && ['没查', '还不算'].includes(r.状态));
  const bad = rows.filter(r => !['你', '甲方'].includes(r.判) && ['不通过', '无法判定'].includes(r.状态));
  const yours = rows.filter(r => r.判 === '你' && r.状态 === '等你看');
  const B = { ...base, 版本: v };
  if (f.整体返工基线 === v) return { ...B, 阶段:'整体返工，等执行人交新版本', 谁:'执行人' };
  if (f.甲方返工版本 === v) return { ...B, 阶段: `甲方反馈需修改，等执行人交新版本（${v}）`, 谁: '执行人' };
  if (appeal.length) return { ...B, 阶段: `执行人不同意审核结论（${cut(appeal[appeal.length - 1].文.replace(/^.*?申诉[:：]\s*/, ''), 60)}），等你定`, 谁: '你', 申诉: appeal.map(n => n.文) };
  if (selfTodo.length) return { ...B, 阶段: `执行人还没查完第 ${nums(selfTodo).join('、')} 项（${[...new Set(selfTodo.map(r => r.判))].join('、')}）`, 谁: '执行人', 项: nums(selfTodo) };
  if (revTodo.length) return { ...B, 阶段: `要送审：第 ${nums(revTodo).join('、')} 项`, 谁: '中台', 步: '送审', 项: nums(revTodo) };

  const lastRw = notes(w).filter(n => /^返工第 \d+ 轮/.test(n.文)).pop();
  if (bad.length && lastRw && lastRw.t >= lastV) return { ...B, 阶段: `返工第 ${base.返工} 轮，等执行人交新版本`, 谁: '执行人', 项: nums(bad) };
  if (bad.length) {
    return { ...B, 阶段: `要返工：第 ${nums(bad).join('、')} 项没过`, 谁: '中台', 步: '返工', 项: nums(bad) };
  }
  if (yours.length) return { ...B, 阶段: `等你看：第 ${nums(yours).join('、')} 项（只有你能判）`, 谁: '你', 项: nums(yours) };
  return { ...B, 阶段: '项都过了，可以收尾', 谁: '中台', 步: '收尾' };
}

const stat = (p, w, v) => {
  if (!v) return '';
  const a = acceptance(p, w); const g = {};
  for (const r of a.rows) { const k = r.判 || '没写谁判'; g[k] ||= [0, 0]; g[k][1]++; if (['通过', '你认了'].includes(r.状态)) g[k][0]++; }
  return Object.entries(g).map(([k, [ok, n]]) => `${k} ${ok}/${n}`).join(' ');
};

export function askStats(p, all = listCards(p)) {
  const ops = {}; const qs = {}; for (const s of HQ_STEPS) { ops[s] = 0; qs[s] = new Set(); }
  let hands = 0;
  for (const c of all.filter(x => x.type === 'W')) for (const n of notes(c)) {
    for (const m of n.文.matchAll(/用户同意（(拆包|专家|派活|返工|收尾)）[:：]?\s*([^；]*)/g)) { ops[m[1]]++; qs[m[1]].add(m[2].trim().replace(/…$/, '').slice(0, 60) || `(${c.id})`); }
    if (/用户插手[:：]/.test(n.文)) hands++;
  }
  return { 同意: ops, 原话: Object.fromEntries(HQ_STEPS.map(s => [s, qs[s].size])), 插手: hands };
}
export function hqBrief(p, { max = 6000 } = {}) {
  const info = hqInfo(p); const all = listCards(p);
  let proj = {}; try { proj = readProjectCard(p).fields; } catch {}
  const W = all.filter(c => c.type === 'W' && c.fields.状态 !== '关闭');
  const stages = W.map(w => packStage(p, w, all, info));
  const out = [];
  out.push(`# 中台状态：项目「${proj.名称 || p.name}」｜${now()}`);
  out.push(`项目文件夹：${p.root}`);
  out.push(`中台：${info.中台 || '（没登记：hub hq on -p … --by 你）'}${info.开始 ? `（${short(info.开始)} 起）` : ''}｜拆包、专家、派活、返工可直接做；收尾需要用户同意`);
  out.push(`执行：默认 ${info.默认执行}（每个包另开一个会话）｜本项目已用专家：${info.专家.join('、') || '尚无'}（全局档案见下一行）`);
  try { out.push(hqExpertLine(info)); } catch {}
  out.push('派活前先匹配：普通子代理 / 已有专家 / 缺口新建试用专家；hub expert 查档案，dispatch --依据 记录选择理由。专业任务首次即可评估，别等反复失败。');
  out.push('中台定位：调度专家。积累任务拆分、选人、依赖/资源安排和交接能力；以用户介入、漏传需求、角色失配、返工及等待成本复盘，专业质量引用审核/用户原话。');
  out.push('用户在聊天里对某一版说了「可以 / 不对」：当场 hub verdict V.. 认可|需修改 --原话 "原话"（代记用户结论）；用户要换某条线每版给他看的东西：hub line-spec L.. "新规格" --原话 "原话"。');
  out.push('职责边界：中台没有审核权，即使成果明显错误或不可用也不能判断通过/否决、不能亲自写方法反馈。按用户原话、独立审核结论和既定流程调度；需复审就交独立美术总监/技术总监等专家，结果原文回中台。');
  try { out.push(dispatchGuidance(), '', routingBrief(p)); } catch (e) { out.push('调度记录读取异常：' + e.message); }
  out.push('', intakeQueueText(p));
  const yours = stages.filter(s => s.谁 === '你');
  const ask = stages.filter(s => s.谁 === '中台' && s.步 === '收尾');
  const doNow = stages.filter(s => s.谁 === '中台' && s.步 !== '收尾');
  const L = (s, how) => `- ${s.id}「${cut(s.标题, 24)}」：${s.阶段}${how ? `\n  ${how}` : ''}`;
  const cmd = s => {
    const r = `-p "${p.root}" --by <你的名字>`;
    if (s.步 === '派活') return `先 hub expert，按任务匹配（缺口建档见 PROTOCOL-专家.md）；hub dispatch ${s.id} --给 <默认执行者或专家档案名> --依据 "选择理由与技能适配" ${r}`;
    if (s.步 === '送审') return `hub review-run ${s.版本} ${r}（复用本项目 DSH 速审调度会话，每次新建独立审核子代理，原文自动入账；失败不另开父会话）`;
    if (s.步 === '返工') return `hub rework ${s.id} ${r}`;
    if (s.步 === '收尾') return `hub done ${s.id} ${r} --用户同意 "用户原话"`;
    if (s.步 === '拆包') return `hub set ${s.id} 完成标准="要求｜判法\\n…" ${r}（见 PROTOCOL-检查.md）`;
    return '';
  };
  out.push('', `## 等你（${yours.length + ask.length}）`);
  if (!yours.length && !ask.length) out.push('（没有）');
  for (const s of yours) out.push(L(s));
  for (const s of ask) out.push(L(s, `先问用户要不要${s.步}（${HQ_STEP_NOTE[s.步]}），用户同意后：${cmd(s)}`));

  let ad = null; try { const st = auditSettings(); if (!(st.自动 && st.审核端)) ad = auditDue(p, { all }); } catch {}
  const audit = ad && ad.due;
  out.push('', `## 直接做（${doNow.length + (audit ? 1 : 0)}）`);
  if (!doNow.length && !audit) out.push('（没有）');
  for (const s of doNow) out.push(L(s, cmd(s)));
  if (audit) out.push(`- ${auditDueText(p, ad)}`);
  out.push('', `## 工作包（${W.length}）`);
  for (const s of stages) {
    const w = W.find(x => x.id === s.id);
    out.push(`- ${s.id}「${cut(s.标题, 24)}」［${s.状态}］${s.阶段}${s.派给 ? `｜派给 ${s.派给}${s.派出 ? `（${short(s.派出)}）` : ''}` : ''}${s.接手 ? `｜${s.接手} 在做` : ''}${s.版本 ? `｜${s.版本}：${stat(p, w, s.版本)}` : ''}${s.返工 ? `｜返工 ${s.返工} 轮` : ''}${s.依赖.length ? `｜依赖 ${s.依赖.map(d => d + (s.依赖没完.includes(d) ? '（没完）' : '✓')).join(' ')}` : ''}`);
  }
  const packed = new Set(all.filter(c => c.type === 'W' && c.fields.状态 !== '关闭').flatMap(c => A(c.fields.范围).map(x => String(x).toUpperCase())));
  const loose = all.filter(c => c.type === 'R' && ['待做', '在做'].includes(c.fields.状态) && !packed.has(c.id));
  out.push('', `## 还没拆进工作包的需求（${loose.length}）`);
  for (const r of loose.slice(-12)) out.push(`- ${r.id}「${cut(r.fields.标题, 30)}」${r.fields.线 ? `（${r.fields.线}）` : ''}`);
  if (loose.length > 12) out.push(`  …还有 ${loose.length - 12} 条`);
  out.push('', `规矩：${path.join(TOOL_DIR, 'PROTOCOL-中台.md')}。工作包细节：hub brief W.. -p "${p.root}"。不读聊天记录、工程和日志。`);
  let text = out.join('\n');
  if (text.length > max) text = text.slice(0, max - 40) + '\n…（太长截断了：工作包很多时先处理「等你」和「直接做」）';
  return text;
}

export function dispatch(p, wid, { 给 = '', 同意 = '', 依据 = '', 资源 = '', 模型 = '', 思考 = '', 临时执行 = false, by } = {}) {
  if (!by) throw new Error('要写明是谁（--by …）');
  wid = String(wid || '').trim().toUpperCase();
  const w = readCard(p, wid); if (w.type !== 'W') throw new Error(`${wid} 不是工作包：派的是工作包`);
  const info = hqInfo(p); const all = listCards(p);
  const warnings = [];
  if (w.fields.停改依据) throw new Error('用户已叫停此包：'+w.fields.停改依据);
  if (CLOSED.includes(w.fields.状态)) throw new Error(`${wid} 已经${w.fields.状态}了`);
  if (!criteriaOf(w).length) throw new Error(`${wid} 没写完成标准：中台派的活要先写清做到什么算完（hub set ${wid} 完成标准="要求｜判法\\n…"，见 PROTOCOL-检查.md）`);
  const s = packStage(p, w, all, info);
  if (s.依赖没完.length) throw new Error(`${wid} 要等 ${s.依赖没完.join('、')} 做完才能派`);
  if (!info.中台) warnings.push('这个项目还没登记中台（hub hq on）：照常派了');
  if (w.fields.派出 && w.fields.状态 === '待接') warnings.push(`${wid} ${short(w.fields.派出)} 派过一次还没人接：这次重新派`);
  if (w.fields.状态 === '进行中') warnings.push(`${wid} 已经有人在做（${w.fields.接手 || '?'}）：确定要换人再派`);
  const who = String(给 || w.fields.派给 || info.默认执行 || '').trim();
  if (!who) throw new Error('--给 写派给谁（现在是 Codex；以后是专家的名字）');
  let ar = guardArchive(who);
  const why = 依据 === true ? '' : String(依据 || '').trim();
  if (info.中台 && !isUser(by) && !why) throw new Error('派活前先匹配执行方式：hub expert 查已有档案，--依据 写为何用普通子代理或这个专家；缺口按 PROTOCOL-专家.md 建试用档案');
  if (why.length > 1000) throw new Error('--依据 用 1000 字以内写清选择理由');
  if (!ar && !same(who, info.默认执行) && !临时执行) throw new Error(`「${who}」没有专家档案：先匹配已有专家或新建试用档案；确实一次性执行才加 --临时执行，并写 --依据`);
  if (临时执行 && (!why || ar)) throw new Error('--临时执行 只用于没有档案的一次性执行者，且必须写 --依据');
  if (A(w.fields.用户改过).includes('派给') && !same(w.fields.派给, who) && !isUser(by)) throw new Error('派给字段用户改过，不能覆盖；先请用户调整');
  const previous = executionOf(w);
  const delivered = all.some(c => c.type === 'V' && same(c.fields.工作包, wid));
  if (delivered && !same(w.fields.派给, who)) throw new Error('这个包已有成果，不能改写执行归属；新角色请开后续工作包');
  if (w.fields.派出 && same(w.fields.派给, who)) {
    if (previous && previous.方式 !== '专家') ar = null;
    else if (ar) ar = archiveRevision(who, revisionForPack(w, ar));
  } else if (delivered && ar) throw new Error('这个包已有成果但未绑定专家；新专家从后续工作包开始记录');
  guardExpert(p, who, 同意, by);
  if (expertOf(info, who).是专家 && !ar) warnings.push(`「${who}」按临时执行记录，不计作有档案的专家；长期复用应建试用档案`);
  const ok = String(同意 || '').trim();
  const choice = decisionSnapshot(p, w, { 计划模型: String(模型 || ar?.模型 || '').slice(0, 120), 计划思考: String(思考 || '').slice(0, 40), 方式: ar ? '专家' : same(who, info.默认执行) ? '普通子代理' : '临时执行', 派给: who, 执行端: ar ? ar.执行端 : who, 档案修订: ar ? ar.修订 : 0, 依据: why || (isUser(by) ? '用户直接指定' : '未登记中台的直接派活（未提供匹配依据）'), 选择人: by, 时间: now() }, 资源);
  const saved = updateCard(p, wid, { fields: { 派给: who, 派出: now() }, note: `派活给 ${who}${ar ? `［档案第 ${ar.修订} 版］` : ''}${ok ? `；用户同意（派活）：${cut(ok, 120)}` : ''}；执行选择：${JSON.stringify(choice)}` }, by);
  warnings.push(...(saved.warnings || []));
  const text = [
    `${wid} 派给 ${who}。${ar ? `专家档案第 ${ar.修订} 版（${ar.状态}），执行端 ${ar.执行端}${ar.模型 ? `（${ar.模型}）` : ''}：在 ${ar.执行端} 里新开会话（你开不了这一端的会话就请用户开），它读接班阅读包时会看到档案。` : ''}把下面这段交给新开的执行会话：`,
    '',
    handoffLine(p, wid),
    `调度已记 ${choice.决策编号}；补充理由或资源安排：hub route note ${choice.决策编号} --内容 \"一句话\" -p \"${p.root}\" --by \"${by}\"。`,
    `这个包是中台（${info.中台 || by}）派的：做完、登记版本（--工作包 ${wid}）、跑完脚本项、记完自查项，就把版本号交回中台（说「交回 ${wid} V…」）。审核项别自己审，也别 hub done。`,
  ].join('\n');
  return { text, warnings };
}

export function reviewItems(p, vid) {
  const v = readCard(p, vid); const wid = String(v.fields.工作包 || '').toUpperCase();
  const w = wid ? tryReadCard(p, wid) : null;
  return { v, w, items: criteriaOf(w).filter(c => c.判 === '审核' || !c.判) };
}
export function reviewTask(p, vid, { recipient = '' } = {}) {
  recipient = String(recipient || '').trim();
  if (recipient) assertReviewAuthor(p, recipient);
  vid = String(vid || '').trim().toUpperCase();
  const { v, w, items } = reviewItems(p, vid);
  if (v.type !== 'V') throw new Error(`${vid} 不是版本卡：审核的是版本`);
  if (!w) throw new Error(`${vid} 没挂在工作包上：送审要有完成标准（登记版本时写 --工作包）`);
  if (!items.length) throw new Error(`${w.id} 的完成标准里没有要审核的项（写「审核」的项才送审）`);
  const sheet = reviewBrief(p, vid, { forImport: true });

  const out = [
    sheet, '',
    ...(recipient ? [`委派审核角色：${recipient}。这是独立审核会话，中台不能兼任。角色名不等于已加载专家档案，按交接的档案和能力范围检查；超出范围或缺依据的项写无法判定。`, '专业复审也只查不改，不沿用中台或执行人的自评；结论原文交回中台，不要求用户与本会话对话。', ''] : []),
    '## 输出格式（调用方按行导入台账，严格遵守）',
    '```',
    'VERDICT: 通过 | 不通过 | 无法判定',
    `ITEM <项号> | <结论> | 查了: … | 没查: … | 证据: … | 命令: … | 说明: …`,
    'SUMMARY: 一句话',
    '```',
    `- 这一版要你判的是第 ${items.map(c => c.n).join('、')} 项：每项一行 ITEM，项号只写数字（ITEM ${items[0].n}），一项都不能漏，别写块名，也别给别的项下结论。`,
    '- 结论只用：通过 / 不通过 / 无法判定。打不开、看不到、标准含糊就写「无法判定」，说明里写缺什么，别为了给结论去猜。',
    '- 没查：写清没查的是什么（"成品画面没查：没给成品"），都查了才写「无」。',
    '- 命令：照实写你跑过的命令；没跑写「—」。',
  ];
  return out.join('\n');
}

const VERD = { 通过: '通过', pass: '通过', 不通过: '不通过', fail: '不通过', 无法判定: '无法判定', 'need-info': '无法判定', needinfo: '无法判定' };
const verd = x => VERD[String(x || '').trim().toLowerCase()] || VERD[String(x || '').trim()] || '';

export function parseReview(text) {
  const lines = String(text || '').replace(/\r/g, '').split('\n');
  const r = { verdict: '', items: {}, bad: [], issues: [], summary: '' };
  const fields = (it, parts) => {
    for (const part of parts) {
      const q = part.match(/^(查了|没查|证据|命令|说明|依据)\s*[:：]\s*(.*)$/);
      if (q) it[q[1] === '依据' ? '证据' : q[1]] = q[2].trim();
      else if (part.trim()) it.说明 = [it.说明, part.trim()].filter(Boolean).join('；');
    }
    return it;
  };
  for (const raw of lines) {
    const l = raw.trim().replace(/^`+|`+$/g, ''); if (!l) continue;
    let m;
    if ((m = l.match(/^VERDICT\s*[:：]\s*(\S+)/i))) { r.verdict = verd(m[1]) || m[1]; continue; }
    if ((m = l.match(/^SUMMARY\s*[:：]\s*(.*)$/i))) { r.summary = m[1]; continue; }
    if ((m = l.match(/^ITEM\s+(.+?)\s*\|\s*(.*)$/i))) {
      const parts = m[2].split(/\s+\|\s+|\s*｜\s*/); const v = verd(parts[0]);
      const key = String(m[1]).trim().replace(/^第\s*/, '').replace(/\s*项$/, '');
      if (!/^\d+$/.test(key) || !v) { r.bad.push(l); continue; }
      if (r.items[+key]) { r.bad.push(`重复：${l}`); continue; }
      r.items[+key] = fields({ 结论: v, 查了: '', 没查: '', 证据: '', 命令: '', 说明: '' }, parts.slice(1)); continue;
    }
    if ((m = l.match(/^[-*]?\s*第\s*(\d+)\s*项\s*[:：]\s*(\S+?)\s*(?:[|｜]\s*(.*))?$/))) {
      const v = verd(m[2]); if (!v) { r.bad.push(l); continue; }
      r.items[+m[1]] = fields({ 结论: v, 查了: '', 没查: '', 证据: '', 命令: '', 说明: '' }, String(m[3] || '').split(/\s*[|｜]\s*/)); continue;
    }
    if (/^\[(高|中|低)\]/.test(l)) r.issues.push(l);
  }
  return r;
}

export function reviewImport(p, vid, { text = '', 审核人 = '', 模型 = '', 会话 = '', 调度会话 = '', 速审任务 = '', 缺项记无法判定 = false, by } = {}) {
  if (!by) throw new Error('要写明是谁导入的（--by 中台的名字）');
  vid = String(vid || '').trim().toUpperCase();
  const { v, w, items } = reviewItems(p, vid);
  if (!w || !items.length) throw new Error(`${vid} 没有要审核的项（挂在工作包上、完成标准里写「审核」的项）`);
  const who = String(审核人 || '').trim();
  if (!who) throw new Error('--审核人 写审核会话那边的名字（比如 DSH审核），别写成执行人或中台');
  assertReviewAuthor(p, who);
  if (same(who, v.fields.执行人)) throw new Error(`审核人和 ${vid} 的执行人（${v.fields.执行人}）同名：审核要另一个会话做`);
  if (same(who, by)) throw new Error('审核人和导入的人同名：审核结论要是审核会话的原文，中台只负责导入');
  if (!String(text).trim()) throw new Error('审核输出是空的');
  const hash = crypto.createHash('sha256').update(String(text), 'utf8').digest('hex').slice(0, 16);

  const dup = listChecks(p, vid).filter(x => x.导入 && x.导入.哈希 === hash && same(x.by, who) && (!速审任务 || x.导入.速审任务 === 速审任务));
  if (dup.length) return { 重复: true, items: dup, verdict: '', summary: '', 原文: dup[0].导入.原文, 哈希: hash, warnings: [`这份原文 ${who} 的审核已经导入过（${dup.map(x => x.id).join('、')}），没再记：一次审核只算一次`], stage: packStage(p, readCard(p, w.id)) };

  ensureDir(path.join(p.hub, CHECK_DIR));
  const stamp = now().replace(/[-: ]/g, '').slice(0, 12);
  let relf = `_hub/${CHECK_DIR}/${vid}-审核-${stamp}.txt`; let k = 2;
  while (fs.existsSync(path.join(p.root, ...relf.split('/')))) relf = `_hub/${CHECK_DIR}/${vid}-审核-${stamp}-${k++}.txt`;
  fs.writeFileSync(path.join(p.root, ...relf.split('/')), String(text), 'utf8');
  const r = parseReview(text);
  const missing = items.filter(c => !r.items[c.n]).map(c => c.n);
  const extra = Object.keys(r.items).map(Number).filter(n => !items.some(c => c.n === n));

  const blank = x => !String(x || '').trim() || /^[—\-–]+$/.test(String(x).trim());
  const thin = items.filter(c => r.items[c.n]).map(c => { const it = r.items[c.n];
    const miss = it.结论 === '无法判定' ? (blank(it.说明) && blank(it.没查) && blank(it.查了) ? ['缺什么（说明）'] : []) : ['查了', '没查', '证据'].filter(k => blank(it[k]));
    return miss.length ? { n: c.n, 结论: it.结论, miss } : null; }).filter(Boolean);
  const problems = [
    !r.verdict && '没有 VERDICT 行',
    r.verdict && !['通过', '不通过', '无法判定'].includes(r.verdict) && `VERDICT 只能是 通过 / 不通过 / 无法判定（写的是「${cut(r.verdict, 20)}」）`,
    thin.length && thin.map(x => `第 ${x.n} 项「${x.结论}」没写${x.miss.join('、')}`).join('；'),
    missing.length && `缺第 ${missing.join('、')} 项的 ITEM`,
    r.bad.length && `看不懂的 ITEM 行 ${r.bad.length} 条（项号要是数字、结论只能是 通过 / 不通过 / 无法判定）：${cut(r.bad.join(' ／ '), 200)}`,
  ].filter(Boolean);
  if (!Object.keys(r.items).length || (problems.length && !缺项记无法判定)) {
    const e = new Error(`审核输出格式不合格，没导入：${problems.join('；') || '看不出是审核输出'}。原文已存 ${relf}。拿同一个审核会话续问补齐（DSH：-Session <它的会话编号>），别替审核补结论；用户说不用再问了，才加 --缺项记无法判定（缺的项、没写清的项都记成无法判定）`);
    e.原文 = relf; throw e;
  }
  const warnings = [];
  if (!模型) warnings.push('没写 --模型：审核人背后的模型要记上（评价审核用）');
  if (!String(会话 || '').trim()) warnings.push('没写 --会话：审核会话的编号记上，返工后续问、查来源都靠它');
  if (extra.length) warnings.push(`审核还给了第 ${extra.join('、')} 项的结论：不是要它判的项，没导入（原文里有）`);
  const 导入 = { 导入人: by, 会话: String(会话 || '').trim(), 原文: relf, 哈希: hash, ...(调度会话 ? { 调度会话: String(调度会话) } : {}), ...(速审任务 ? { 速审任务: String(速审任务) } : {}) };
  const tail = `${by} 代录（审核原文 ${relf}，sha256 ${hash}${导入.会话 ? `，审核会话 ${导入.会话}` : ''}）`;
  const res = [];
  for (const c of items) {
    const it = r.items[c.n];
    if (!it) { res.push(addCheck(p, vid, { 项: String(c.n), 结论: '无法判定', 方式: '审核', 没查: `第 ${c.n} 项（审核没给结论）`, 证据: relf, 模型, 说明: `审核输出里没有第 ${c.n} 项的结论，用户同意不再续问；${tail}`, 导入 }, who).item); continue; }
    const th = thin.find(x => x.n === c.n);
    if (th) { res.push(addCheck(p, vid, { 项: String(c.n), 结论: '无法判定', 方式: '审核', 没查: it.没查 || `第 ${c.n} 项`, 查了: it.查了 || '', 证据: relf, 模型, 说明: `审核给了「${it.结论}」但没写${th.miss.join('、')}，用户同意不再续问，记成无法判定；${[it.说明, tail].filter(Boolean).join('；')}`, 导入 }, who).item); continue; }
    if (it.结论 === '无法判定' && /^无$/.test(it.没查)) warnings.push(`第 ${c.n} 项「无法判定」却写「没查：无」：统计时会被当成都查了，下次让审核写清没查的是什么`);
    const 查了 = it.查了 || (it.结论 !== '无法判定' ? `（审核没写查了什么）${it.证据 ? '；证据：' + it.证据 : ''}` : '');
    const issues = r.issues.filter(x => new RegExp(`第\\s*${c.n}\\s*项|ITEM\\s*${c.n}\\b`).test(x));

    res.push(addCheck(p, vid, { 项: String(c.n), 结论: it.结论, 方式: '审核', 查了, 没查: it.没查 || '（审核没写）', 证据: relf, 模型, 说明: [it.说明, it.证据 && `证据：${it.证据}`, it.命令 && it.命令 !== '—' && `审核端自报的命令（概述）：${it.命令}`, ...issues, tail].filter(Boolean).join('；'), 导入 }, who).item);
  }

  if (r.verdict === '不通过' && !res.some(x => x.结论 === '不通过')) {
    res.push(addCheck(p, vid, { 结论: '不通过', 方式: '审核', 查了: '整版', 没查: '（审核没写）', 证据: relf, 模型, 说明: [...r.issues.slice(0, 6), r.summary && `SUMMARY: ${r.summary}`, tail].filter(Boolean).join('；'), 导入 }, who).item);
  }
  updateCard(p, w.id, { note: `导入 ${who} 对 ${vid} 的审核（${res.map(x => `${x.项.map(i => i.n).join(',') || '整版'} ${x.结论}`).join('、')}）` }, by);
  reconcileProduction(p, vid);
  return { items: res, verdict: r.verdict, summary: r.summary, 原文: relf, 哈希: hash, warnings, stage: packStage(p, readCard(p, w.id)) };
}

export function rework(p, wid, { 同意 = '', 整体 = false, 范围 = '', 判法 = '', 停改 = false, 依据 = '', by } = {}) {
  if (!by) throw new Error('要写明是谁（--by …）');
  wid = String(wid || '').trim().toUpperCase();
  const w = readCard(p, wid); if (w.type !== 'W') throw new Error(`${wid} 不是工作包`);
  const info = hqInfo(p); const all = listCards(p);
  const a = acceptance(p, w, { cards: all });
  const quote=String(同意||'').trim();
  if (整体 && 停改) throw new Error('整体返工与停改须择一');
  if (停改) {
    const reason = String(依据 || quote || '').trim();
    if (!reason) throw new Error('停改请写 --依据，说明暂停的理由');
    const result=updateCard(p,wid,{fields:{停改依据:reason},note:'暂停返工：'+reason},by);
    if (result.card.fields.停改依据!==reason) throw new Error(result.warnings.join('；'));
    return {text:wid+' 已停改。'+reason,warnings:result.warnings};
  }
  if (w.fields.停改依据 && !整体) throw new Error('已暂停；重新开始须明确整体返工范围和判法');
  if (整体 && (!String(范围).trim() || !String(判法).trim())) throw new Error('整体返工须写 --范围 和 --判法');
  if (!a.版本) throw new Error(`${wid} 还没有版本，谈不上返工`);
  const bad = a.rows.filter(r => r.判 !== '你' && ['不通过', '无法判定', '没查', '还不算'].includes(r.状态));
  if (!bad.length && !整体) throw new Error(`${wid} 最新一版 ${a.版本} 没有要返工的项`);
  const reopen=整体 && CLOSED.includes(w.fields.状态);
  if(reopen && !isUser(by) && A(w.fields.用户改过).includes('状态')) throw new Error('该包的关闭状态由用户设置，请先在看板重新打开');
  const n = +w.fields.返工 || 0;
  const ok = String(同意 || '').trim();
  const checks = listChecks(p, a.版本);
  const lines = [`# 返工单：${wid}「${w.fields.标题 || ''}」第 ${n + 1} 轮｜在 ${a.版本} 基础上改`, `项目文件夹：${p.root}`, ''];
  const instruction=整体 ? [quote && '用户原话：'+quote, '范围：'+范围, '下一轮判法：'+判法].filter(Boolean).join('｜') : '';
  if (整体) lines.push('## 整体返工',instruction,'');
  if (bad.length) lines.push('## 没过的项（审核原话，中台没改过）');
  for (const r of bad) {
    const last = checks.find(x=>r.依据.startsWith(x.id+' '));
    lines.push(`- 第 ${r.n} 项「${r.要求}」｜${r.判 || '没写谁判'}：${r.状态}${last ? `（${last.id} ${last.方式} ${last.by}${last.模型 ? '/' + last.模型 : ''}）` : ''}`);
    if (last && last.查了) lines.push(`  查了：${last.查了}`);
    if (last && last.说明) lines.push(`  说明：${cut(last.说明, 600)}`);
    if (last && A(last.证据).length) lines.push(`  证据：${A(last.证据).map(e => path.join(p.root, ...String(e).split('/'))).join('、')}`);
  }
  lines.push('', '## 怎么做');
  lines.push(`1. ${整体?'按用户点名的范围及判法复核整体效果。':'只改没过的项，别动已经过了的。'}改完登记新版本：hub new V … --基于 ${a.版本} --工作包 ${wid}`);
  lines.push('2. 脚本项重跑、自查项重查（旧版的检查不会带到新版）；审核项交回中台送审，别自己审。');
  lines.push(`3. 不同意某项审核结论：别改结论，写 hub note ${wid} "申诉：第 N 项 为什么（证据路径）" -p "${p.root}" --by 你，然后交回中台。中台会转给用户定。`);
  lines.push(`4. 做完把新版本号交回中台（说「交回 ${wid} V…」），别 hub done。`);
  lines.push('', handoffLine(p, wid));
  updateCard(p, wid, { fields: { 返工: String(n + 1), ...(reopen?{状态:'进行中'}:{}), ...(整体?{整体返工基线:a.版本,整体返工要求:instruction,停改依据:''}:{}) }, note: `返工第 ${n + 1} 轮（${a.版本} ${整体?instruction:'第 '+bad.map(r => r.n).join('、')+' 项'}）${ok ? `；用户同意（返工）：${cut(ok, 120)}` : ''}` }, by);
  return { text: lines.join('\n'), 轮: n + 1, warnings: [] };
}
