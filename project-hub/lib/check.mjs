import fs from 'node:fs';
import path from 'node:path';
import { readCard, tryReadCard, listCards, updateCard, setToolSection, readProjectCard, TOOL_DIR } from './store.mjs';
import { parseCriteria, normJudge, CHECK_WAYS, VERDICTS, normVerdict, wayMeets, isUser, ATTR_EXECUTOR, FB_TID, PRODUCTION_DONE } from './schema.mjs';
import { readJSON, writeJSON, ensureDir, now, fromRel, rel, exists, splitList, parseTime, short, withLock } from './util.mjs';
import { getSection } from './fm.mjs';
import { assertReviewAuthor } from './hq-policy.mjs';
import { logEvent, versionFiles } from './history.mjs';
import { usageByPack, fmtTok } from './live.mjs';
import { approvedClientItems, changeRequirement, clientEvents, productionLock } from './client-events.mjs';
import { setProductionTodo } from './feedback.mjs';

export const CHECK_DIR = '检查';
const dirOf = p => path.join(p.hub, CHECK_DIR);
const jsonOf = (p, vid) => path.join(dirOf(p), `${vid}.json`);
const same = (a, b) => !!String(a || '').trim() && String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
const A = v => (Array.isArray(v) ? v : v ? [v] : []);
const cut = (s, n) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };

export function listChecks(p, vid) { return (readJSON(jsonOf(p, vid), { items: [] }) || { items: [] }).items || []; }

export function criteriaOf(w) { return w ? parseCriteria(getSection(w.body, '完成标准')) : []; }
function normWay(s) { const j = normJudge(s); return CHECK_WAYS.includes(j) ? j : ''; }

export function itemLabel(x) { return x.项 && x.项.length ? x.项.map(i => (i.n ? `第 ${i.n} 项` : `「${i.要求}」`)).join('、') : '整版'; }
export function checkLine(x) {
  return `- ${x.id} ${short(x.时间)} ${x.方式}｜${x.by}${x.模型 ? `（${x.模型}）` : ''}${x.导入 ? `，${x.导入.导入人} 代录` : ''}｜${itemLabel(x)} ${x.结论}`
    + `${x.查了 ? `｜查了：${x.查了}` : ''}${x.没查 ? `｜没查：${x.没查}` : ''}${A(x.证据).length ? `｜证据：${A(x.证据).join('、')}` : ''}${x.命令 ? `｜命令：${x.命令}` : ''}${x.说明 ? `｜说明：${x.说明}` : ''}`;
}
function syncSection(p, vid) { setToolSection(p, vid, '检查', listChecks(p, vid).map(checkLine).join('\n')); }

export function addCheck(p, vid, o = {}, by) {
  const result = withLock(path.join(p.state, '检查写入.lock'), () => writeCheck(p, vid, o, by));
  if (!o.导入) reconcileProduction(p, String(vid).trim().toUpperCase());
  return result;
}

function writeCheck(p, vid, o, by) {
  if (!by) throw new Error('要写明是谁（--by …）');
  if (isUser(by)) throw new Error('检查记录是 agent 记的。你对这一版的评价在看板上打分、标归因（只有你能打）');
  assertReviewAuthor(p, by);
  vid = String(vid || '').trim().toUpperCase();
  const v = readCard(p, vid);
  if (v.type !== 'V') throw new Error(`${vid} 不是版本卡：检查记在版本上`);
  const warnings = [];
  const 结论 = normVerdict(o.结论);
  if (!结论) throw new Error(`--结论 只能是：${VERDICTS.join(' / ')}`);
  const exec = v.fields.执行人 || '';
  let 方式 = o.方式 ? normWay(o.方式) : '';
  if (o.方式 && !方式) throw new Error(`--方式 只能是：${CHECK_WAYS.join(' / ')}（不写也行：你是执行人算自查，写了 --命令 算脚本，否则算审核）`);
  const 命令 = String(o.命令 || '').trim();
  if (!方式) 方式 = 命令 ? '脚本' : same(by, exec) ? '自查' : '审核';
  if (方式 === '审核' && same(by, exec)) { 方式 = '自查'; warnings.push(`你是 ${vid} 的执行人，自己查的记成「自查」。要独立审核，把这一行发给另一个会话：${reviewLine(p, vid)}`); }
  const 查了 = String(o.查了 || '').trim(), 没查 = String(o.没查 || '').trim(), 说明 = String(o.说明 || '').trim();
  if (结论 !== '无法判定' && !查了) throw new Error('要写 --查了：查了哪些对象、哪几帧、哪个镜头、跑了什么');
  if (结论 === '无法判定' && !查了 && !说明) throw new Error('无法判定也要写缺什么：--说明 "打不开 / 看不到 / 标准没说清 …"');
  if (!没查) warnings.push('没写 --没查：没查到的范围也写上（都查了就写 --没查 无）');
  if (方式 === '脚本' && !命令 && !o.证据) warnings.push('脚本检查写上 --命令（跑了什么）或 --证据（输出存成文件）');

  const wid = String(v.fields.工作包 || '').toUpperCase();
  const w = wid ? tryReadCard(p, wid) : null;
  const crit = criteriaOf(w);
  const 项 = [];
  for (const t of splitList(o.项 || '')) {
    const m = String(t).trim().match(/^第?\s*(\d+)\s*项?$/);
    if (m) {
      const n = +m[1]; const c = crit.find(x => x.n === n);
      if (!c) throw new Error(crit.length ? `${wid} 的完成标准没有第 ${n} 项（有 ${crit.map(x => x.n).join('、')}）` : `${vid} 没挂在有完成标准的工作包上：--项 写你查的是哪一块（比如 "贴图" "穿插"）`);
      项.push({ n, 要求: c.要求, 判: c.判, 怎么: c.怎么 || '' });
      if (c.判 === '你' || c.判 === '甲方') warnings.push(`第 ${n} 项由${c.判 === '你' ? '用户' : '甲方'}判：检查作为制作记录保留`);
      else if (c.判 && !wayMeets(方式, c.判)) warnings.push(`第 ${n} 项要${c.判 === '脚本' ? '跑脚本判' : '独立审核'}：这条「${方式}」照记，但不算这一项过没过`);
    } else 项.push({ n: 0, 要求: String(t).trim() });
  }
  if (!项.length && crit.length) warnings.push(`没写 --项：这条算整版的。${wid} 的完成标准有 ${crit.length} 项，逐项记（--项 1,2）才算得出每项过没过`);
  ensureDir(dirOf(p));
  const doc = readJSON(jsonOf(p, vid), null) || { version: vid, items: [] };
  let n = 1; for (const x of doc.items) n = Math.max(n, +String(x.id).slice(1) + 1);
  const id = `Q${String(n).padStart(2, '0')}`;

  const 证据 = [];
  for (const e of splitList(o.证据 || '', { paths: true })) {
    if (path.isAbsolute(e)) {
      if (!exists(e)) { warnings.push(`证据不存在：${e}`); continue; }
      const r = path.relative(p.root, e);
      if (r && !r.startsWith('..') && !path.isAbsolute(r)) { 证据.push(rel(p.root, e)); continue; }
      const to = `_hub/${CHECK_DIR}/${vid}-${id}-${path.basename(e)}`;
      fs.copyFileSync(e, fromRel(p.root, to)); 证据.push(to);
    } else {
      const r = String(e).replace(/\\/g, '/');
      if (!exists(fromRel(p.root, r))) warnings.push(`证据不存在：${r}（写相对项目文件夹的路径，或完整路径）`);
      证据.push(r);
    }
  }
  const item = { id, 时间: now(), by, 模型: String(o.模型 || '').trim(), 方式, 项, 结论, 查了, 没查, 证据, 命令, 说明, 工作包: wid, ...(o.导入 ? { 导入: o.导入 } : {}) };
  doc.items.push(item); writeJSON(jsonOf(p, vid), doc);
  syncSection(p, vid);
  const said = `检查 ${id}（${方式}）：${itemLabel(item)} ${结论}`;
  updateCard(p, vid, { note: said }, by);
  if (w && 结论 !== '通过') updateCard(p, wid, { note: `${vid} ${said}${查了 || 说明 ? `（${cut(结论 === '无法判定' ? 说明 || 查了 : 查了, 80)}）` : ''}` }, by);
  logEvent(p, { 动作: '检查', 版本: vid, 检查: id, 方式, 结论, by });
  return { item, warnings };
}

export function latestOfPack(cards, wid) {
  return cards.filter(c => c.type === 'V' && String(c.fields.工作包 || '').toUpperCase() === wid && c.fields.状态 !== '废弃')
    .sort((a, b) => String(b.fields.创建).localeCompare(String(a.fields.创建)) || b.id.localeCompare(a.id))[0] || null;
}

export const userTook = v => v.fields.状态 === '定稿' || (v.fields.状态 === '当前' && A(v.fields.用户改过).includes('状态'));

export const userRejected = v => A(v.fields.归因).some(a => ATTR_EXECUTOR.includes(a)) || (+v.fields.质量 > 0 && +v.fields.质量 <= 2) || lastUserReview(v) === '需修改';

export function lastUserReview(v) {
  const log = getSection(v.body || '', '记录').split('\n').reverse().find(s => / 用户 成果审阅：(认可|需修改)/.test(s));
  return log ? log.match(/成果审阅：(认可|需修改)/)[1] : '';
}

export function acceptance(p, w, { cards = null } = {}) {
  const all = cards || listCards(p);
  const crit = criteriaOf(w);
  const v = latestOfPack(all, w.id);
  const checks = v ? listChecks(p, v.id) : [];
  const clientApprovals = new Map();
  if (v) for (const event of clientEvents(v)) {
    if (event.kind !== '甲方过了') continue;
    for (const n of approvedClientItems(v, crit, event.scope)) clientApprovals.set(n, event);
  }
  const rows = crit.map(c => {
    if (!v) return { ...c, 状态: '还没有版本', 依据: '' };
    if (c.判 === '你') return { ...c, 状态: v.fields.状态 === '废弃' ? '你没认' : userTook(v) ? '你认了' : '等你看', 依据: '' };
    if (c.判 === '甲方') {
      const event = clientApprovals.get(c.n);
      return { ...c, 状态: event ? '甲方通过' : '等甲方', 依据: event ? `${v.id} ${event.id} ${event.ref}` : '' };
    }
    const hits = checks.filter(x => A(x.项).some(i => i.n === c.n && i.要求 === c.要求 && (i.判 || '') === (c.判 || '') && (i.怎么 || '') === (c.怎么 || '')));
    const good = hits.filter(x => !c.判 || wayMeets(x.方式, c.判));
    const last = good[good.length - 1];
    if (last) return { ...c, 状态: last.结论, 依据: `${last.id} ${last.方式} ${last.by}` };
    if (hits.length) { const l = hits[hits.length - 1]; return { ...c, 状态: '还不算', 依据: `只有 ${l.id} ${l.方式}，这项要${c.判 === '脚本' ? '跑脚本' : '独立审核'}` }; }
    return { ...c, 状态: '没查', 依据: '' };
  });
  return { 版本: v ? v.id : '', rows, 整版: checks.filter(x => !A(x.项).some(i => i.n)) };
}
export const ACC_MARK = { 通过: '✓', 不通过: '✗', 无法判定: '?', 没查: '—', 还不算: '—', 等你看: '…', 你认了: '✓', 你没认: '✗', 等甲方: '…', 甲方通过: '✓', 还没有版本: '—' };

export function reconcileProduction(p, vid) {
  return productionLock(p, () => {
    const v = readCard(p, vid);
    if (!['待审', '当前', '定稿'].includes(v.fields.状态) || v.fields.阶段 === '方向稿' || v.fields.备选) return false;
    const w = v.fields.工作包 ? tryReadCard(p, v.fields.工作包) : null;
    if (w?.fields.停改依据 || w?.fields.甲方返工版本 === vid || w?.fields.整体返工基线 === vid) return false;
    const linked = A(v.fields.解决).map(id => String(id).toUpperCase());
    if (!w && !linked.length) return false;
    const a = w ? acceptance(p, w) : { 版本: vid, rows: [], 整版: listChecks(p, vid) };
    if (a.版本 !== vid) return false;
    const internal = a.rows.filter(r => r.判 !== '甲方');
    const overall = new Map(a.整版.map(x => [x.方式, x.结论]));
    if ([...overall.values()].some(result => result !== '通过')) return false;
    if (!internal.length && !overall.size) return false;
    if (internal.some(r => !['通过', '你认了'].includes(r.状态))) return false;
    if (v.fields.制作状态 === PRODUCTION_DONE) return true;
    for (const id of linked) {
      if (FB_TID.test(id)) setProductionTodo(p, id, vid, true);
      else if (/^R\d{3,}$/.test(id) && tryReadCard(p, id)) changeRequirement(p, id, vid, true, '工具');
    }

    if (w && w.fields.状态 === '进行中' && A(w.fields.范围).every(id => {
      if (!/^R\d{3,}$/.test(id)) return linked.includes(id);
      const requirement = tryReadCard(p, id);
      return requirement && ['完成', '作废', PRODUCTION_DONE].includes(requirement.fields.状态);
    })) updateCard(p, w.id, { fields: { 状态: PRODUCTION_DONE, 制作版本: vid }, note: `${vid} 制作检查已通过` }, '工具');
    updateCard(p, v.id, { fields: { 制作状态: PRODUCTION_DONE }, note: '制作检查已通过，自动关单' }, '工具');
    logEvent(p, { 动作: '制作关单', 版本: vid, 工作包: w?.id || '', 交付范围: linked, by: '工具' });
    return true;
  });
}
export function acceptanceLines(p, w, opts) {
  const a = acceptance(p, w, opts); if (!a.rows.length) return [];
  const out = [`## 验收（${a.版本 ? `最新一版 ${a.版本}` : '还没有挂在这个包上的版本'}）`];
  for (const r of a.rows) out.push(`${ACC_MARK[r.状态] || ''} ${r.n}. ${r.要求}｜${r.判 || '没写谁判'}：${r.状态}${r.依据 ? `（${r.依据}）` : ''}`);
  for (const x of a.整版) out.push(`· 整版 ${x.id} ${x.方式} ${x.by}：${x.结论}${x.项.length ? `（${itemLabel(x)}）` : ''}`);
  return out;
}

export function openItems(p, w, opts) {
  const a = acceptance(p, w, opts);
  return { 版本: a.版本, rows: a.rows.filter(r => r.判 !== '甲方' && !['通过', '你认了', '等你看'].includes(r.状态)), 等你看: a.rows.filter(r => r.状态 === '等你看') };
}

export function reviewLine(p, vid) {
  vid = String(vid || '').trim().toUpperCase();
  const v = tryReadCard(p, vid); const exec = v ? v.fields.执行人 || '' : '';
  return `审核：${p.root} 版本 ${vid}（先读 ${path.join(TOOL_DIR, 'PROTOCOL-检查.md')}，再 hub review ${vid} -p "${p.root}"${exec ? `；你不是执行人，--by 别写成 ${exec}` : ''}）`;
}
const abs = (p, r) => path.join(p.root, ...String(r).split('/'));

function changedAfter(p, v) {
  const t = parseTime(v.fields.创建); const rec = versionFiles(p, v.id) || {};
  const out = [];
  for (const f of A(v.fields.文件)) {
    try {
      const st = fs.statSync(abs(p, f)); const r = rec[f];

      if (r ? st.size !== r.大小 || Math.round(st.mtimeMs) > r.保存 + 1 : t && st.mtimeMs > t + 60000) out.push({ f, m: st.mtimeMs });
    } catch {}
  }
  return out;
}

export function evidenceGuide(criteria) {
  const source=criteria.map(c=>c.要求+' '+c.怎么).join(' ');
  const lines=[];
  if (/选环|点间距|点距/.test(source)) lines.push('按本轮已列判项分别记录原生选环、点间距的观察位置及结果。后续新增的间距判据从纠正轮起算。');
  if (/粘边|压缝|接缝|闭环/.test(source)) lines.push('涉及接缝外观时，标出指定接缝在原尺寸图上的位置，分别给出闭合检查和外观结论。');
  if (/颗粒|占幅/.test(source)) lines.push('按本轮要求，首镜占幅对照分镜，材质颗粒对照材质参考，记录各自的部位、倍率和结论。');
  if (/实时|播放|闪感|闪噪|直切|闪帧|切点|动势|运动方向|动态|连续运动/.test(source))
    lines.push('动态项由执行方提供目标帧率、可连续播放的片段和帧段；审核方按目标速度实看并定位异常。帧差或静帧仅辅助定位。无法播放时记「无法判定」，列明缺少的片段或播放条件。');
  if (/原生.{0,16}(选环|选择|拆件|拆分)|选环|拆件/.test(source))
    lines.push('原生选环或拆件项由能操作 C4D 的一侧提供操作录屏或连续截图，注明工程版本、对象、操作及结果。审核人看不到对应操作时记「无法判定」并列出待补证据。');
  return lines;
}
export function reviewBrief(p, vid, { forImport = false } = {}) {
  vid = String(vid || '').trim().toUpperCase();
  const v = readCard(p, vid);
  if (v.type !== 'V') throw new Error(`${vid} 不是版本卡：审核的是版本`);
  const f = v.fields; let proj = ''; try { proj = readProjectCard(p).fields.名称 || ''; } catch {}
  const all = listCards(p);
  const wid = String(f.工作包 || '').toUpperCase(); const w = wid ? all.find(c => c.id === wid) : null;
  const crit = criteriaOf(w);
  const out = [];
  out.push(`# 审核单：${vid}「${f.标题 || ''}」｜项目「${proj || p.name}」`);
  out.push(`项目文件夹：${p.root}`);
  out.push('', '你的任务：**找出这一版不达标的地方**，不是确认它做好了。');
  if (forImport) {
    out.push('1. 只看下面的要求、标准和产物本身下结论。别读版本卡里执行人写的「画面」「改动」「遗留」，也别问执行人。');
    out.push('2. 每项给 通过 / 不通过 / 无法判定。打不开、看不到、标准写得含糊 → 无法判定，写缺什么。别为了给结论去猜。');
    out.push('3. 写清查了什么（哪些对象、哪几帧、哪个镜头、跑了什么）、没查什么，依据给到文件路径和行号 / 帧号。');
    out.push('4. 只查不改：别动工程、别渲染覆盖、别改台账。结论按最后「输出格式」写，调用方原文导入。');
  } else {
  out.push('1. 先只看下面的要求、标准和产物本身，自己下结论并记下来（hub check）。记下之前，别读版本卡里执行人写的「画面」「改动」「遗留」，别看已有的检查，也别问执行人。记完之后可以看；看完改了主意就再记一条，在 --说明 里写为什么改。');
  out.push('2. 每项给 通过 / 不通过 / 无法判定。打不开、看不到、标准写得含糊 → 无法判定，在 --说明 写缺什么。别为了给结论去猜。');
  out.push('3. 写清查了什么（哪些对象、哪几帧、哪个镜头）、没查什么。截图放 _hub/检查/。');
  out.push('4. 只查不改：别动工程、别渲染覆盖、别登记版本、别改卡。要开 AE / C4D 先 hub occupy，用完 hub release。');
  }
  const reqs = A(f.解决).map(x => String(x).toUpperCase());
  out.push('', '## 要求');
  if (!reqs.length) out.push('（这一版没写解决哪条需求：按工作包和完成标准查）');
  for (const id of reqs) {
    const r = all.find(c => c.id === id);
    if (!r) { out.push(`- ${id}${/^F\d+-\d+$/.test(id) ? '（项目反馈待办：hub fb show 看原话）' : '（找不到）'}`); continue; }
    out.push(`- ${id}「${r.fields.标题 || ''}」${r.fields.来源 && /批注/.test(r.fields.来源) ? `（来自用户批注 ${r.fields.来源}）` : ''}：${cut(getSection(r.body, '说明'), 400) || '（没写说明）'}`);
  }
  if (w) {
    out.push('', `## 工作包 ${w.id}「${w.fields.标题 || ''}」`);
    const yz = getSection(w.body, '要做'); const bp = getSection(w.body, '不许碰');
    if (yz) out.push(`要做：${cut(yz, 500)}`);
    if (bp) out.push(`不许碰：${cut(bp, 300)}`);
  }
  out.push(...evidenceGuide(crit));
  out.push('', '## 要你查的项');
  if (!crit.length) out.push(`（${w ? `${w.id} 没写完成标准` : '这一版没挂工作包'}：按上面的要求整体查，--项 写你查的是哪一块，比如 "贴图" "穿插"）`);
  for (const c of crit) {
    const tag = c.判 === '你' ? '——用户自己看，你不用查'
      : c.判 === '自查' ? (forImport ? '——执行人自查的项，你不用判' : '——执行人自查的项，有余力可以抽查')
      : c.判 === '脚本' ? (forImport ? '——执行人跑脚本判，你不用判' : `——跑命令判${c.怎么 ? `（${c.怎么}）` : ''}，记的时候写 --命令`)
      : c.判 === '审核' ? '——你来判' : '——没写谁判：你来判，拿不准就无法判定';
    out.push(`${c.n}. ${c.要求}｜${c.判 || '?'}${tag}`);
  }
  const ds = all.filter(c => c.type === 'D' && c.fields.状态 !== '撤销' && (c.fields.线 === '全局' || (f.线 && c.fields.线 === f.线)));
  if (ds.length) { out.push('', '## 定下来的事（不达标也算不通过）'); for (const d of ds.slice(-12)) out.push(`- ${d.id}「${d.fields.标题}」${getSection(d.body, '内容') ? '：' + cut(getSection(d.body, '内容'), 120) : ''}`); }

  const specLine = f.线 && all.find(c => c.type === 'L' && c.id === String(f.线).toUpperCase());
  const spec = specLine ? getSection(specLine.body, '审阅规格').trim() : '';
  if (spec) out.push('', `## 这条线的审阅规格（${specLine.id}，用户每一版要看的东西）`, spec, '产物没按这份规格备齐，或照规格看出来不对，相关项记不通过；判外观的项照规格里的对照方式看（并排、同帧、原尺寸）。');
  out.push('', '## 这一版的产物');
  const arch = A(f.存档);
  for (const x of A(f.文件)) out.push(`- 工程：${abs(p, x)}`);
  if (arch.length) out.push(`- 这一版的工程存档：${arch.map(x => abs(p, x)).join('、')}`);
  const ch = changedAfter(p, v);
  if (ch.length) out.push(`- ⚠ ${ch.map(x => x.f).join('、')} 在 ${vid} 登记之后又改过（${ch.map(x => short(now(new Date(x.m)))).join('、')}）：打开工作文件看到的不是这一版。要查 ${vid} 就打开上面的存档${arch.length ? '' : '（这一版没有存档：在 --说明 里写明你查的是哪个时间的工程）'}。`);
  for (const x of A(f.小样)) out.push(`- 小样：${abs(p, x)}`);
  if (f.预览) out.push(`- 预览图：${abs(p, f.预览)}`);
  if (w && w.fields.画面级别) out.push(`- 工作包的画面级别：${w.fields.画面级别}（审核按要判的项需要看多少就看多少）`);
  if (f.基于) { const b = all.find(c => c.id === String(f.基于).toUpperCase()); if (b) out.push(`- 基于 ${b.id}「${b.fields.标题 || ''}」${A(b.fields.小样).length ? `，要对比看它的小样：${A(b.fields.小样).map(x => abs(p, x)).join('、')}` : ''}`); }
  if (forImport) return out.join('\n');
  const n = listChecks(p, vid).length;
  out.push('', '## 记结论（每项一条，或几项一起）');
  out.push(`hub check ${vid} --项 ${crit.filter(c => c.判 === '审核' || !c.判).map(c => c.n).join(',') || (crit.length ? crit[0].n : '"贴图"')} --结论 通过|不通过|无法判定 --查了 "…" --没查 "…" [--证据 _hub/检查/…png] [--说明 "…"] --模型 <你背后的模型> -p "${p.root}" --by <你的名字${f.执行人 ? `，别写成 ${f.执行人}` : ''}>`);
  if (n) out.push(`（这一版已经有 ${n} 条检查。自己的记完再看：hub check ${vid} -p "${p.root}"）`);
  return out.join('\n');
}

export function checkStatLines(p, cards) {
  const V = cards.filter(c => c.type === 'V'); const W = cards.filter(c => c.type === 'W');
  const per = V.map(v => ({ v, xs: listChecks(p, v.id) })).filter(o => o.xs.length);
  let tok = {}; try { tok = usageByPack(p); } catch {}
  const packs = W.filter(w => criteriaOf(w).length || V.some(v => String(v.fields.工作包 || '').toUpperCase() === w.id) || tok[w.id]);
  if (!per.length && !packs.length && !Object.keys(tok).length) return [];
  const out = [];
  const all = per.flatMap(o => o.xs);
  const cnt = (xs, k, val) => xs.filter(x => x[k] === val).length;
  if (all.length) out.push(`- 检查 ${all.length} 条（${CHECK_WAYS.map(w => `${w} ${cnt(all, '方式', w)}`).join('、')}）：通过 ${cnt(all, '结论', '通过')}、不通过 ${cnt(all, '结论', '不通过')}、无法判定 ${cnt(all, '结论', '无法判定')}`);
  const rev = o => o.xs.filter(x => x.方式 === '审核');
  const passed = o => rev(o).length && !rev(o).some(x => x.结论 === '不通过') && rev(o).some(x => x.结论 === '通过');
  const missed = per.filter(o => passed(o) && userRejected(o.v));
  const over = per.filter(o => rev(o).some(x => x.结论 === '不通过') && userTook(o.v) && !userRejected(o.v));
  const why = v => [...A(v.fields.归因), +v.fields.质量 ? `质量 ${v.fields.质量}` : ''].filter(Boolean).join('、');
  if (missed.length) out.push(`- 审核放过、你不认的 ${missed.length} 版：${missed.slice(-8).map(o => `${o.v.id}（审核 ${[...new Set(rev(o).map(x => x.by + (x.模型 ? '/' + x.模型 : '')))].join('、')} 说通过；你：${why(o.v)}）`).join('；')}`);
  if (over.length) out.push(`- 审核没过、你却认了的 ${over.length} 版：${over.slice(-8).map(o => `${o.v.id}（${rev(o).filter(x => x.结论 === '不通过').map(x => `${x.id} ${x.by}：${itemLabel(x)}`).join('、')}）`).join('；')}`);
  const selfMiss = per.filter(o => o.xs.some(x => x.方式 === '自查' && x.结论 === '通过') && !o.xs.some(x => x.方式 === '自查' && x.结论 === '不通过') && userRejected(o.v));
  if (selfMiss.length) out.push(`- 执行人自查说过了、你不认的 ${selfMiss.length} 版：${selfMiss.slice(-8).map(o => `${o.v.id}（${o.v.fields.执行人 || '?'}${o.v.fields.模型 ? '/' + o.v.fields.模型 : ''}）`).join('、')}`);

  const g = {};
  for (const o of per) for (const k of new Set(rev(o).map(x => x.by + (x.模型 ? `（${x.模型}）` : '')))) (g[k] ||= []).push(o);
  const rows = Object.entries(g).sort((a, b) => b[1].length - a[1].length).slice(0, 10);
  if (rows.length) out.push(`- 按审核人：${rows.map(([k, os]) => `${k} 审了 ${os.length} 版${os.filter(o => missed.includes(o)).length ? `，放过你不认的 ${os.filter(o => missed.includes(o)).length}` : ''}${os.filter(o => over.includes(o)).length ? `，没过你却认的 ${os.filter(o => over.includes(o)).length}` : ''}${os.reduce((n, o) => n + rev(o).filter(x => x.结论 === '无法判定').length, 0) ? `，无法判定 ${os.reduce((n, o) => n + rev(o).filter(x => x.结论 === '无法判定').length, 0)} 条` : ''}`).join('；')}`);

  const prow = [];
  for (const w of packs.slice(-15)) {
    const vs = V.filter(v => String(v.fields.工作包 || '').toUpperCase() === w.id);
    const hands = [w, ...vs].reduce((n, c) => n + (getSection(c.body, '记录') || '').split('\n').filter(l => /用户插手/.test(l)).length, 0);
    const a = acceptance(p, w, { cards });
    const ok = a.rows.filter(r => ['通过', '你认了'].includes(r.状态)).length;
    prow.push(`${w.id}［${w.fields.状态}］${cut(w.fields.标题, 20)}：${vs.length} 版${vs.length > 1 ? `（返工 ${vs.length - 1} 轮）` : ''}${hands ? `，你插手 ${hands} 次` : ''}${a.rows.length ? `，完成标准 ${ok}/${a.rows.length} 项过` : '，没写完成标准'}${tok[w.id] ? `，用了 ${fmtTok(tok[w.id])} token` : ''}`);
  }
  if (prow.length) { out.push('- 工作包：'); for (const r of prow) out.push(`  - ${r}`); }
  const tw = Object.entries(tok).filter(([k]) => !/^W\d+$/.test(k));
  if (Object.keys(tok).length) out.push(`- token 用量（现场面板读本机会话记录算的：看板打开时补算最近 24 小时，含读缓存）：工作包合计 ${fmtTok(Object.entries(tok).filter(([k]) => /^W\d+$/.test(k)).reduce((n, [, v]) => n + v, 0))}${tw.length ? `；${tw.map(([k, v]) => `${k} ${fmtTok(v)}`).join('、')}` : ''}`);
  const noJudge = W.filter(w => criteriaOf(w).some(c => !c.判)).map(w => w.id);
  if (noJudge.length) out.push(`- 完成标准里有项没写谁判的包：${noJudge.slice(-10).join('、')}`);
  return out;
}
