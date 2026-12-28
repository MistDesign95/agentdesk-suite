import fs from 'node:fs';
import path from 'node:path';
import { collabRoot, isConfigured, listProjects, projectAt, listCards, readCard, skillsRoot, TOOL_DIR } from './store.mjs';
import { trialAuthority } from './hq-policy.mjs';
import { parseCard, serializeCard, getSection } from './fm.mjs';
import { now, short, withLock, ensureDir, exists, readText, writeAtomic, splitList, parseTime } from './util.mjs';
import { isUser, ATTR_EXECUTOR } from './schema.mjs';
import { listChecks, criteriaOf, acceptance, itemLabel } from './check.mjs';
import { usageByPack, fmtTok } from './live.mjs';
import { listExp } from './exp.mjs';

export const EXPERT_DIR = '_专家';
export const EXPERT_STATUSES = ['试用', '在用', '停用'];
export const EXPERT_STATUS_NOTE = { 试用: '新建的专家先试用，用户看几单再定', 在用: '用户认可，常用', 停用: '不再派活（档案和数据留着）' };

export const EXPERT_MAX = 3000;
const FIELDS = ['名字', '状态', '执行端', '模型', '适合', '不做', '技能', '软件', '修订', '创建', '更新'];
const AGENT_NAMES = ['codex', 'claude', 'dsh', 'deepseek', 'gpt', '用户', '中台'];
const A = v => (Array.isArray(v) ? v : v ? [v] : []);
const cut = (s, n) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
const same = (a, b) => !!String(a || '').trim() && String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
const safe = s => String(s || '').trim().replace(/[\\/:*?"<>|]/g, '_').replace(/^\.+/, '').slice(0, 40);
const avg = xs => (xs.length ? Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 10) / 10 : null);

export function expertsRoot() {
  if (!isConfigured()) throw new Error('这台电脑还没设置项目文件夹（专家档案放在项目文件夹里的 _专家）');
  return path.join(collabRoot(), EXPERT_DIR);
}
const lockOf = () => path.join(expertsRoot(), '.state', 'lock');
const histDir = name => path.join(expertsRoot(), '.历史', safe(name));

function normLines(v) {
  return String(v ?? '').replace(/\\n/g, '\n').split(/\n+/).map(l => l.trim().replace(/^(?:[-*•·]|\d+[.、)）])\s*/, '').trim()).filter(Boolean);
}
const bullets = xs => xs.map(x => `- ${x}`).join('\n');

function readFile(file) {
  const c = parseCard(readText(file, ''));
  const f = c.fields;
  return {
    file, 名字: f.名字 || path.basename(file, '.md'), 状态: EXPERT_STATUSES.includes(f.状态) ? f.状态 : '试用',
    执行端: f.执行端 || '', 模型: f.模型 || '', 适合: f.适合 || '', 不做: f.不做 || '', 技能: A(f.技能), 软件: A(f.软件),
    修订: +f.修订 || 1, 创建: f.创建 || '', 更新: f.更新 || '',
    规矩: normLines(getSection(c.body, '规矩')), 验收清单: normLines(getSection(c.body, '验收清单')),
    记录: (getSection(c.body, '记录') || '').split('\n').map(l => l.trim()).filter(l => l.startsWith('-')),
    fields: f, body: c.body, order: c.order,
  };
}

export function listExperts() {
  let root; try { root = expertsRoot(); } catch { return []; }
  let ents = []; try { ents = fs.readdirSync(root, { withFileTypes: true }); } catch {}
  const out = [];
  for (const e of ents) {
    if (!e.isFile() || !e.name.endsWith('.md') || e.name.startsWith('.') || e.name.startsWith('_')) continue;
    try { out.push(readFile(path.join(root, e.name))); } catch {}
  }
  const rank = { 在用: 0, 试用: 1, 停用: 2 };
  return out.sort((a, b) => rank[a.状态] - rank[b.状态] || a.名字.localeCompare(b.名字, 'zh'));
}

export function archiveOf(name) {
  name = String(name || '').trim(); if (!name) return null;
  let root; try { root = expertsRoot(); } catch { return null; }
  const f = path.join(root, `${safe(name)}.md`);
  if (exists(f)) return readFile(f);
  return listExperts().find(x => same(x.名字, name)) || null;
}
function mustArchive(name) {
  const ex = archiveOf(name);
  if (!ex) { const all = listExperts(); throw new Error(`没有专家「${name}」的档案${all.length ? `。已有：${all.map(x => x.名字).join('、')}` : '。还没有专家：建档见 PROTOCOL-专家.md（按项目授权）'}`); }
  return ex;
}

export function guardArchive(who) {
  const ex = archiveOf(who);
  if (ex && ex.状态 === '停用') throw new Error(`专家「${ex.名字}」停用了（用户定的），不能派活。要再用先请用户在看板「专家」里改回试用或在用`);
  return ex;
}

export function revisions(ex) {
  const out = [];
  for (const l of ex.记录) { const m = l.match(/^-\s*r(\d+)\s+(\d{4}-\d\d-\d\d \d\d:\d\d)\s+(\S+)\s+(.*)$/); if (m) out.push({ 版: +m[1], 时间: m[2], by: m[3], 文: m[4] }); }
  return out.sort((a, b) => a.版 - b.版);
}

export function revisionAt(ex, t) {
  const rs = revisions(ex); const tt = parseTime(t);
  let r = rs.length ? rs[0].版 : 1;
  for (const x of rs) if (tt && parseTime(x.时间) <= tt) r = x.版;
  return r;
}

function skillCheck(names) {
  const root = skillsRoot();
  return names.map(n => {
    const f = root ? path.join(root, n, 'SKILL.md') : '';
    return { 名: n, 有: !!f && exists(f), path: f && exists(f) ? f : '' };
  });
}

function pick(o) {
  const v = {};
  const s = k => (o[k] === undefined || o[k] === true ? undefined : String(o[k]).trim());
  if (s('执行端') !== undefined) v.执行端 = s('执行端');
  if (s('模型') !== undefined) v.模型 = s('模型');
  if (s('适合') !== undefined) v.适合 = s('适合');
  if (s('不做') !== undefined) v.不做 = s('不做');
  if (o.技能 !== undefined) v.技能 = splitList(o.技能 === true ? '' : o.技能);
  if (o.软件 !== undefined) v.软件 = splitList(o.软件 === true ? '' : o.软件);
  const rules = o.规矩 ?? undefined; if (rules !== undefined && rules !== true) v.规矩 = normLines(rules);
  const chk = o.验收清单 ?? o.验收; if (chk !== undefined && chk !== true) v.验收清单 = normLines(chk);
  return v;
}
function validate(ex, warnings) {
  if (!ex.执行端) throw new Error('--执行端 写这个专家用哪个 agent 开会话（Codex / Claude / …）');
  if (!ex.适合) throw new Error('--适合 用一句话写它适合什么活');
  if (ex.适合.length > 120) throw new Error('「适合」写一句话（120 字以内），细节放规矩');
  if (ex.不做 && ex.不做.length > 120) throw new Error('「不做」写一句话（120 字以内）');
  const size = [...ex.规矩, ...ex.验收清单].join('\n').length;
  if (size > EXPERT_MAX) throw new Error(`规矩和验收清单合计 ${size} 字，超过 ${EXPERT_MAX}：档案会进每个执行会话的阅读包，要短。规矩写做法要点，细节放进技能`);
  if (!ex.规矩.length && !ex.技能.length) warnings.push('档案没写规矩也没写技能：和默认执行者的普通会话没区别');
  const miss = skillCheck(ex.技能).filter(x => !x.有).map(x => x.名);
  if (miss.length) warnings.push(`技能 ${miss.join('、')} 在技能位置${skillsRoot() ? `（${skillsRoot()}）` : '（还没设置）'}里没找到：名字写技能文件夹的名字；是执行端自带的技能就不用管`);
}
function needConsent(by, ok, what) {
  if (!by) throw new Error('要写明是谁（--by …）');
  if (isUser(by)) return '';
  const s = String(ok || '').trim();
  if (!s) throw new Error(`${what}要先问用户：把草稿几行给用户看，用户同意了再带上他的原话 --用户同意 "…"（见 PROTOCOL-专家.md）`);
  return s;
}
function write(ex) {
  const f = { ...ex.fields };
  for (const k of FIELDS) if (ex[k] !== undefined) f[k] = ex[k];
  f.修订 = String(ex.修订);
  if (!f.模型) delete f.模型; if (!f.不做) delete f.不做;

  const body = [['规矩', bullets(ex.规矩)], ['验收清单', bullets(ex.验收清单)], ['记录', ex.记录.join('\n')]].map(([n, t]) => `## ${n}\n${t}\n`).join('\n');
  writeAtomic(ex.file, serializeCard(f, body, FIELDS));
}

export function newExpert(name, o = {}, by, ok, p = null) {
  if (!by) throw new Error('要写明是谁（--by …）');
  const grant = !isUser(by) && !String(ok || '').trim() ? trialAuthority(p, by) : null;
  const 同意 = grant ? '' : needConsent(by, ok, '建专家');
  const detail = k => o[k] === true ? '' : String(o[k] || '').trim();
  let source = null;
  if (grant) {
    const id = detail('来源').toUpperCase();
    if (!/^[WR]\d+$/.test(id)) throw new Error('--来源 写本项目的需求或工作包编号（R… / W…）');
    source = readCard(p, id);
    if (!['R', 'W'].includes(source.type) || ['完成', '关闭', '作废'].includes(source.fields.状态)) throw new Error('建档来源必须是本项目尚未结束的需求或工作包');
    if (!detail('原因') || !detail('查重')) throw new Error('登记中台建档也要写 --原因 和 --查重（已有档案为何不适合，空库写已查无档案）');
    if (!detail('不做') || !detail('规矩') || !(detail('验收') || detail('验收清单'))) throw new Error('试用专家要有 --不做、--规矩、--验收；不能只建一个名字');
  }
  name = String(name || '').trim();
  if (!name) throw new Error('专家要有名字，说清做什么活：比如「示例建模师」「示例排版师」');
  if (name.length > 24) throw new Error('名字短一点（24 字以内），说清做什么活就行，细节写进「适合」');
  if (safe(name) !== name) throw new Error(`名字里别用 \\ / : * ? " < > | 这些符号，也别用 . 开头`);
  if (AGENT_NAMES.includes(name.toLowerCase())) throw new Error(`专家名字别和 agent 同名：起一个说清做什么活的名字（比如「示例建模师」），用哪个 agent 开会话写 --执行端 ${name}`);
  return withLock(lockOf(), () => {
    if (archiveOf(name)) throw new Error(`已经有专家「${name}」了：改档案用 hub expert edit "${name}" …（先问用户）`);
    const v = pick(o); const warnings = [];
    const ex = { file: path.join(expertsRoot(), `${name}.md`), fields: {}, body: '', 名字: name, 状态: '试用', 执行端: v.执行端 || 'Codex', 模型: v.模型 || '', 适合: v.适合 || '', 不做: v.不做 || '', 技能: v.技能 || [], 软件: v.软件 || [], 规矩: v.规矩 || [], 验收清单: v.验收清单 || [], 修订: 1, 创建: now(), 更新: now(), 记录: [] };
    if (isUser(by) && o.状态 && EXPERT_STATUSES.includes(o.状态)) ex.状态 = o.状态;
    validate(ex, warnings);
    if (grant && skillCheck(ex.技能).some(x => !x.有)) throw new Error('登记中台建档只能引用技能位置中已存在的技能；缺失技能先解决入口，不扩大工具权限');
    const why = String(o.原因 || '').trim();
    if (!why && !isUser(by)) warnings.push('没写 --原因：为什么要这个专家（哪类活、哪些包里出过什么问题），调教时要看');
    ex.记录.push(`- r1 ${now()} ${by} 建档${why ? `：${cut(why, 200)}` : ''}${同意 ? `（用户同意：${cut(同意, 160)}）` : ''}`);
    if (grant) ex.记录.push(`- ${now()} ${by} 建档授权：${JSON.stringify({ ...grant, 来源: source.id, 原因: detail('原因'), 查重: detail('查重'), 已有档案: listExperts().map(x => `${x.名字}@r${x.修订}`) })}`);
    ensureDir(expertsRoot()); write(ex);
    return { ex: readFile(ex.file), warnings };
  });
}

export function editExpert(name, o = {}, by, ok) {
  const 同意 = needConsent(by, ok, '改专家档案');
  const why = String(o.原因 || '').trim();
  if (!why && !isUser(by)) throw new Error('--原因 写改什么、依据是哪些包和版本（hub expert show 里「最近的问题」）');
  return revise(name, o, by, 同意, why);
}

export function applyReviewedRules(b) {
  if(b.范围 !== '专家自检' || b.初审?.结论 !== '建议调教' || b.二审?.结论 !== '通过' || !b.DSH子 || !b.Codex会话) throw new Error('缺少两级审核回执');
  const o = {};
  for (const [k,v] of Object.entries(b.初审.修改)) {
    if (!['规矩','验收清单'].includes(k) || !Array.isArray(v)) throw new Error('调教字段无效');
    o[k]=v.join('\n');
  }
  return revise(b.对象,o,'Codex二审','',b.id+' '+b.二审.理由,b).status;
}
function revise(name,o,by,同意,why,b=null) {
  return withLock(lockOf(), () => {
    const ex = mustArchive(name);
    if(b && ex.记录.some(x=>x.includes(b.id))) return {status:'已调教'};
    if(b && (ex.修订!==b.基线 || ex.状态==='停用')) return {status:'已过期'};
    const v = pick(o); const warnings = [];
    const changed = Object.keys(v).filter(k => JSON.stringify(v[k]) !== JSON.stringify(ex[k]));
    if (!changed.length) throw new Error('没有改动：给要改的字段（--规矩 / --验收 / --技能 / --软件 / --适合 / --不做 / --执行端 / --模型，整段替换）');
    const next = { ...ex, ...v };
    validate(next, warnings);
    ensureDir(histDir(ex.名字));
    fs.copyFileSync(ex.file, path.join(histDir(ex.名字), `r${ex.修订}.md`));
    next.修订 = ex.修订 + 1; next.更新 = now();
    next.记录 = [...ex.记录, `- r${next.修订} ${now()} ${by} 改${changed.join('、')}${why ? `：${cut(why, 200)}` : ''}${同意 ? `（用户同意：${cut(同意, 160)}）` : ''}`];
    write(next);
    return { ex: readFile(ex.file), changed, warnings, status: '已调教' };
  });
}

export function setExpertStatus(name, st, by) {
  st = String(st || '').trim();
  if (!EXPERT_STATUSES.includes(st)) throw new Error(`状态只能是：${EXPERT_STATUSES.join(' / ')}`);
  if (!isUser(by)) throw new Error('专家的状态（试用 / 在用 / 停用）只有用户能改（看板「专家」里）。觉得该转正或停用，跟用户说，附上 hub expert show 的数据');
  return withLock(lockOf(), () => {
    const ex = mustArchive(name);
    if (ex.状态 === st) return { ex, same: true };
    ex.记录 = [...ex.记录, `- ${now()} ${by} 状态：${ex.状态}→${st}`];
    ex.状态 = st; ex.更新 = now();
    write(ex);
    return { ex: readFile(ex.file) };
  });
}

export function oldRevision(name, r) {
  const ex = mustArchive(name);
  const f = path.join(histDir(ex.名字), `r${+r}.md`);
  if (+r === ex.修订) return readText(ex.file, '');
  if (!exists(f)) throw new Error(`没有「${ex.名字}」第 ${r} 版的存档`);
  return readText(f, '');
}

export function executionOf(w) {
  const lines = (getSection(w.body, '记录') || '').split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = lines[i].match(/；执行选择：(\{.*\})$/);
    if (m) { try { return JSON.parse(m[1]); } catch { throw new Error(`${w.id} 的执行选择记录损坏，先修复记录，不能默认为普通执行`); } }
  }
  return null;
}
export function revisionForPack(w, ex = archiveOf(w.fields.派给)) {
  const choice = executionOf(w);
  if (choice) return choice.方式 === '专家' ? +choice.档案修订 : 0;
  let r = 0;
  for (const line of (getSection(w.body, '记录') || '').split('\n')) {
    const m = line.match(/派活给 .*?［档案第 (\d+) 版］/); if (m) r = +m[1];
  }
  return r || (ex ? revisionAt(ex, w.fields.派出 || w.fields.创建) : 0);
}
export function archiveRevision(name, revision) {
  const current = mustArchive(name);
  if (!revision || +revision === current.修订) return current;
  const file = path.join(histDir(current.名字), `r${+revision}.md`);
  if (!exists(file)) throw new Error(`缺少专家「${name}」派活时的第 ${revision} 版，不能改读最新版`);
  return { ...readFile(file), 状态: current.状态 };
}

function noteLines(c) {
  return (getSection(c.body, '记录') || '').split('\n').map(l => { const m = l.match(/^-\s*(\d{4}-\d\d-\d\d \d\d:\d\d)\s+(\S+)\s+(.*)$/); return m ? { 时间: m[1], by: m[2], 文: m[3] } : null; }).filter(Boolean);
}

export function workIndex() {
  const idx = new Map();
  let ps = []; try { ps = listProjects({ includeSample: false }).projects; } catch {}
  for (const pr of ps) {
    let p, all; try { p = projectAt(pr.root); all = listCards(p); } catch { continue; }
    const W = all.filter(c => c.type === 'W' && String(c.fields.派给 || '').trim() && (!executionOf(c) || executionOf(c).方式 === '专家'));
    if (!W.length) continue;
    let tok = {}; try { tok = usageByPack(p); } catch {}
    let exps = []; try { exps = listExp(p); } catch {}
    for (const w of W) {
      const k = String(w.fields.派给).trim().toLowerCase();
      if (!idx.has(k)) idx.set(k, []);
      idx.get(k).push({ p, pr, w, all, tok, exps });
    }
  }
  return idx;
}
function packRow({ p, pr, w, all, tok, exps = [] }, ex) {
  const vs = all.filter(v => v.type === 'V' && String(v.fields.工作包 || '').toUpperCase() === w.id);
  const crit = criteriaOf(w);
  const ns = [w, ...vs].flatMap(c => noteLines(c).map(n => ({ ...n, 卡: c.id })));

  const 版 = revisionForPack(w, ex);
  const checks = vs.flatMap(v => listChecks(p, v.id).map(x => ({ ...x, v: v.id })));
  const rev = checks.filter(x => x.方式 === '审核');
  let acc = { rows: [] }; try { acc = acceptance(p, w, { cards: all }); } catch {}
  const where = (id, v) => `${pr.name}｜${id}${v ? ` ${v}` : ''}`;
  const 问题 = [];
  const reqOf = x => A(x.项).map(i => (i.n ? `第 ${i.n} 项「${cut((crit.find(c => c.n === i.n) || {}).要求 || '', 30)}」` : `「${i.要求}」`)).join('、') || itemLabel(x);
  for (const x of rev.filter(x => x.结论 === '不通过')) 问题.push({ 时间: x.时间, 类: '审核没过', 在: where(w.id, x.v), 文: `${reqOf(x)}：${cut(String(x.说明 || x.查了 || '').split(/；(?:证据[:：]|审核端自报|\S+ 代录)/)[0], 120)}（${x.by}${x.模型 ? '/' + x.模型 : ''}）` });
  for (const v of vs) {
    const mine = A(v.fields.归因).filter(a => ATTR_EXECUTOR.includes(a));
    if (mine.length || (+v.fields.质量 > 0 && +v.fields.质量 <= 2)) 问题.push({ 时间: v.fields.更新 || v.fields.创建, 类: '你不认', 在: where(w.id, v.id), 文: [mine.join('、'), +v.fields.质量 ? `质量 ${v.fields.质量}` : '', v.fields.归因说明 ? cut(v.fields.归因说明, 100) : ''].filter(Boolean).join('｜') });
    const xs = checks.filter(x => x.v === v.id);
    if (xs.some(x => x.方式 === '自查' && x.结论 === '通过') && !xs.some(x => x.方式 === '自查' && x.结论 === '不通过') && (mine.length || (+v.fields.质量 > 0 && +v.fields.质量 <= 2))) 问题.push({ 时间: v.fields.更新 || v.fields.创建, 类: '自查说过了', 在: where(w.id, v.id), 文: '执行人自查说过了，你不认' });
  }
  for (const n of ns) {
    if (/用户插手[:：]/.test(n.文)) 问题.push({ 时间: n.时间, 类: '你插手', 在: where(n.卡), 文: cut(n.文.replace(/^.*?用户插手[:：]\s*/, ''), 120) });
    else if (/^申诉[:：]/.test(n.文)) 问题.push({ 时间: n.时间, 类: '申诉', 在: where(n.卡), 文: cut(n.文.replace(/^申诉[:：]\s*/, ''), 120) });
    else if (/^专家档案[:：]/.test(n.文)) 问题.push({ 时间: n.时间, 类: '档案意见', 在: where(n.卡), 文: cut(n.文.replace(/^专家档案[:：]\s*/, ''), 120) });
  }
  const 归因 = vs.flatMap(v => A(v.fields.归因));
  return {
    项目: pr.name, root: p.root, 包: w.id, 标题: w.fields.标题 || '', 状态: w.fields.状态 || '', 派出: w.fields.派出 || '', 版,
    版数: vs.length, 返工: +w.fields.返工 || Math.max(0, vs.length - 1),
    过: acc.rows.filter(r => ['通过', '你认了'].includes(r.状态)).length, 共: acc.rows.length,
    审核: { 通过: rev.filter(x => x.结论 === '通过').length, 不通过: rev.filter(x => x.结论 === '不通过').length, 无法判定: rev.filter(x => x.结论 === '无法判定').length },
    质量: vs.map(v => +v.fields.质量).filter(x => x > 0), 贴合: vs.map(v => +v.fields.贴合).filter(x => x > 0),
    算它的: 归因.filter(a => ATTR_EXECUTOR.includes(a)).length, 不算它的: 归因.filter(a => !ATTR_EXECUTOR.includes(a)).length,
    插手: ns.filter(n => /用户插手[:：]/.test(n.文)).length, 申诉: ns.filter(n => /^申诉[:：]/.test(n.文)).length,
    token: tok[w.id] || 0, 问题,

    经验: exps.filter(e => e.卡.some(c => String(c).toUpperCase() === w.id || vs.some(v => v.id === String(c).toUpperCase()))).map(e => ({ id: e.id, 时间: e.时间, 类: e.类, by: e.by, 软件: e.软件, 内容: e.内容, 在: where(e.卡.join(',')) })),
  };
}
function sumRows(rows) {
  const s = { 包: rows.length, 完成: rows.filter(r => r.状态 === '完成').length, 返工: rows.reduce((n, r) => n + r.返工, 0), 审核不通过: rows.reduce((n, r) => n + r.审核.不通过, 0), 审核通过: rows.reduce((n, r) => n + r.审核.通过, 0),
    质量: avg(rows.flatMap(r => r.质量)), 贴合: avg(rows.flatMap(r => r.贴合)), 打分: rows.reduce((n, r) => n + Math.max(r.质量.length, r.贴合.length), 0),
    算它的: rows.reduce((n, r) => n + r.算它的, 0), 不算它的: rows.reduce((n, r) => n + r.不算它的, 0), 插手: rows.reduce((n, r) => n + r.插手, 0), 申诉: rows.reduce((n, r) => n + r.申诉, 0), token: rows.reduce((n, r) => n + r.token, 0),
    经验: rows.reduce((n, r) => n + r.经验.length, 0), 坑: rows.reduce((n, r) => n + r.经验.filter(e => e.类 === '坑').length, 0) };
  return s;
}
export function sumLine(s) {
  if (!s.包) return '还没派过活';
  return [`派了 ${s.包} 个包（完成 ${s.完成}）`, s.返工 ? `返工 ${s.返工} 轮` : '没返工', s.审核不通过 || s.审核通过 ? `审核项 过 ${s.审核通过}、没过 ${s.审核不通过}` : '',
    s.打分 ? `你打分 质量 ${s.质量 ?? '—'}、贴合 ${s.贴合 ?? '—'}（${s.打分} 版）` : '', s.算它的 ? `归因算它的 ${s.算它的} 次` : '', s.不算它的 ? `不算它的 ${s.不算它的} 次` : '',
    s.插手 ? `你插手 ${s.插手} 次` : '', s.申诉 ? `申诉 ${s.申诉} 次` : '', s.经验 ? `记了 ${s.经验} 条经验（坑 ${s.坑}）` : '', s.token ? `token ${fmtTok(s.token)}` : ''].filter(Boolean).join('，');
}

export function expertView(name, { idx = null } = {}) {
  const ex = mustArchive(name);
  const rows = ((idx || workIndex()).get(ex.名字.toLowerCase()) || []).map(o => packRow(o, ex)).sort((a, b) => String(b.派出).localeCompare(String(a.派出)));
  const revs = revisions(ex);
  const 按版 = [...new Set([...revs.map(r => r.版), ...rows.map(r => r.版)])].sort((a, b) => b - a)
    .map(v => ({ 版: v, 时间: (revs.find(r => r.版 === v) || {}).时间 || '', 文: (revs.find(r => r.版 === v) || {}).文 || '', ...sumRows(rows.filter(r => r.版 === v)) }));
  const 问题 = rows.flatMap(r => r.问题.map(q => ({ ...q, 版: r.版 }))).sort((a, b) => String(b.时间).localeCompare(String(a.时间)));
  const 经验 = rows.flatMap(r => r.经验.map(e => ({ ...e, 版: r.版 }))).sort((a, b) => String(b.时间).localeCompare(String(a.时间)));
  let 历史 = []; try { 历史 = fs.readdirSync(histDir(ex.名字)).map(f => +(f.match(/^r(\d+)\.md$/) || [])[1]).filter(Boolean).sort((a, b) => b - a); } catch {}
  const { fields, body, order, ...rest } = ex;
  return { ...rest, 技能查: skillCheck(ex.技能), 修订表: revs, 历史, 包: rows, 合计: sumRows(rows), 按版, 问题, 经验 };
}

export function expertList() {
  const idx = workIndex();
  let root = ''; try { root = expertsRoot(); } catch {}
  return { root, 专家: listExperts().map(ex => { const rows = (idx.get(ex.名字.toLowerCase()) || []).map(o => packRow(o, ex)); const { fields, body, order, ...rest } = ex; return { ...rest, 合计: sumRows(rows), 问题数: rows.reduce((n, r) => n + r.问题.length, 0) }; }) };
}

export function listText() {
  const r = expertList();
  if (!r.专家.length) return `还没有专家档案（${r.root || '项目文件夹还没设置'}）。先读 ${path.join(TOOL_DIR, 'PROTOCOL-专家.md')}：专业任务首次也可建试用档案；登记中台带 -p、来源、原因和查重建档，否则先给用户看草稿。`;
  const out = [`专家档案（${r.root}，${r.专家.length} 个）：`];
  for (const x of r.专家) out.push(`- ${x.名字}［${x.状态}，第 ${x.修订} 版］${x.执行端}${x.模型 ? `/${x.模型}` : ''}｜适合：${cut(x.适合, 40)}${x.技能.length ? `｜技能：${x.技能.join('、')}` : ''}｜${sumLine(x.合计)}`);
  out.push(`hub expert show <名字> 看档案、干活情况和最近的问题；优先匹配已有档案，缺口才建试用。本项目登记中台可建立试用档案；改共享档案仍先问用户（PROTOCOL-专家.md）`);
  return out.join('\n');
}
export function showText(name) {
  const v = expertView(name);
  const out = [`# 专家「${v.名字}」［${v.状态}，第 ${v.修订} 版］执行端 ${v.执行端}${v.模型 ? `（${v.模型}）` : ''}`, `档案：${v.file}（工具维护，别手改）`];
  out.push(`适合：${v.适合}`); if (v.不做) out.push(`不做：${v.不做}`);
  out.push(`技能：${v.技能查.length ? v.技能查.map(s => s.有 ? s.名 : `${s.名}（技能位置里没找到）`).join('、') : '（没写）'}｜软件：${v.软件.join('、') || '（没写）'}`);
  out.push('', '## 规矩', v.规矩.length ? bullets(v.规矩) : '（没写）', '', '## 验收清单', v.验收清单.length ? bullets(v.验收清单) : '（没写）');
  out.push('', '## 干活情况（从各项目台账汇总，不是它给自己记的成绩；按派活时的档案版本分开算）');
  if (!v.包.length) out.push('还没派过活');
  else for (const s of v.按版) out.push(`- 第 ${s.版} 版${s.时间 ? `（${short(s.时间)} 起${s.文 ? `，${cut(s.文, 60)}` : ''}）` : ''}：${sumLine(s)}`);
  if (v.包.length) { out.push('', '每个包：'); for (const r of v.包.slice(0, 15)) out.push(`- ${r.项目}｜${r.包}「${cut(r.标题, 20)}」［${r.状态}］第 ${r.版} 版档案｜${r.版数} 版${r.返工 ? `，返工 ${r.返工} 轮` : ''}${r.共 ? `，完成标准 ${r.过}/${r.共} 项过` : ''}${r.token ? `，${fmtTok(r.token)} token` : ''}`); if (v.包.length > 15) out.push(`  …还有 ${v.包.length - 15} 个`); }
  out.push('', `## 最近的问题（调教看这里；归因是「要求没说清 / 我改主意了 / 甲方推翻 / 技术限制」的不算它的，不在这里）`);
  if (!v.问题.length) out.push('（没有）');
  for (const q of v.问题.slice(0, 15)) out.push(`- ${short(q.时间)}［第 ${q.版} 版］${q.类}｜${q.在}｜${q.文}`);
  if (v.问题.length > 15) out.push(`  …还有 ${v.问题.length - 15} 条`);
  out.push('', '## 它记的经验（执行会话在派给它的包上 hub exp 记的：坑、好用的做法、流程。反复出现、这类活通用的，可以提炼成规矩一句；细节留给收尾提炼技能）');
  if (!v.经验.length) out.push('（没有）');
  for (const e of v.经验.slice(0, 15)) out.push(`- ${e.id} ${short(e.时间)}［第 ${e.版} 版］${e.类}｜${e.在}${e.软件.length ? `｜${e.软件.join(',')}` : ''}｜${e.内容}`);
  if (v.经验.length > 15) out.push(`  …还有 ${v.经验.length - 15} 条`);
  out.push('', '## 修订');
  for (const r of v.修订表) out.push(`- 第 ${r.版} 版 ${short(r.时间)} ${r.by}：${cut(r.文, 140)}`);
  for (const l of v.记录.filter(l => /状态：/.test(l))) out.push(l);
  if (v.历史.length) out.push(`旧版存档：${v.历史.map(r => `r${r}`).join('、')}（hub expert show "${v.名字}" --版 1 看原文）`);
  return out.join('\n');
}

export function expertBriefLines(name, wid, revision = 0) {
  if (!archiveOf(name) && !revision) return [];
  const ex = archiveRevision(name, revision);
  const out = ['', `## 专家档案：这个包派给「${ex.名字}」（第 ${ex.修订} 版，${ex.状态}）——你就是它，照档案干活`];
  out.push(`适合：${ex.适合}${ex.不做 ? `｜不做：${ex.不做}（包里要你做这些就先在交回时说明，别硬做）` : ''}`);
  if (ex.技能.length) {
    const sk = skillCheck(ex.技能);
    out.push(`技能（开工前读开头和目录，按要做的事读那一节）：${sk.map(s => s.有 ? `${s.名}（${s.path}）` : `${s.名}（技能位置里没有，可能是你这一端自带的）`).join('、')}`);
  }
  if (ex.软件.length) out.push(`软件：${ex.软件.join('、')}（动之前先确认这个会话能用它们的桥，用不了就停下说）`);
  if (ex.规矩.length) { out.push('规矩：'); out.push(bullets(ex.规矩)); }
  if (ex.验收清单.length) { out.push('交回前照这份清单自己过一遍（这是专家的习惯；工作包的完成标准照常逐项记检查）：'); out.push(bullets(ex.验收清单)); }
  out.push(`干活时踩了坑、试出好用的做法、以后照着走的步骤：照常 hub exp "一句话" --类 坑|好用|流程 --卡 ${wid || 'W..'} 记（挂上这个包或版本——调教这个专家、收尾提炼 skill 都从这里看）。`);
  out.push(`档案哪里不合适：hub note ${wid || 'W..'} "专家档案：…"（中台转给用户调教）。别自己改档案，也别不照做不说。`);
  return out;
}

export function hqExpertLine(info = {}) {
  const xs = listExperts().filter(x => x.状态 !== '停用');
  const permission = (info.放权 || []).includes('专家') ? '登记中台可选用，必要时为本项目建试用档案' : '项目可复用既有专家；登记中台后可按项目建试用档案';
  if (!xs.length) return `全局专家库：还没有（${permission}；先按 PROTOCOL-专家.md 评估专业边界与方法）`;
  const shown = xs.slice(0, 6).map(x => `${x.名字}［${x.状态}］${x.执行端}：${cut(x.适合, 28)}`);
  return `全局专家库（${permission}；hub expert show 名字 看档案）：${shown.join('；')}${xs.length > 6 ? `；…共 ${xs.length} 个（hub expert）` : ''}`;
}
