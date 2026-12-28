import path from 'node:path';
import { readProjectCard, listCards, tryReadCard, TOOL_DIR, libraryRoot, isProject } from './store.mjs';
import { normProjectStatus, PROJECT_STATUS_NOTE } from './schema.mjs';
import { sections, getAuto } from './fm.mjs';
import { TYPES } from './schema.mjs';
import { listExp, startupExperience } from './exp.mjs';
import { fbBriefLines, feedbackForPack } from './feedback.mjs';
import { readLibIndex, INDEX_MD } from './libindex.mjs';
import { listMigrations, OPEN_M } from './migrate.mjs';
import { progressForBrief, parseProgress, latestVersion, PROGRESS } from './handoff.mjs';
import { parseTime, short } from './util.mjs';
import { acceptanceLines, criteriaOf, evidenceGuide } from './check.mjs';
import { expertBriefLines, revisionForPack, executionOf } from './expert.mjs';
import { indexShots, shotLine } from './shot.mjs';

const SKIP = new Set(['记录']);

function cardBlock(c, { full = false, root = '', p = null, only = null } = {}) {
  const f = c.fields;
  const T = TYPES[c.type];
  const kind = c.type === 'L' ? '执行线' : T ? T.name : '';
  const head = `### ${c.id} ${f.标题 || f.名称 || ''}（${kind}${f.状态 ? '｜' + f.状态 : ''}）`;
  const keys = only ? ['解决', '文件'] : ['线', '上级', '镜头', '对象', '执行人', '接手', '基于', '解决', '范围', '输入', '画面级别', '工作包', '软件', '工具', '文件', '存档', '小样', '预览', '在改文件', '路径', '上游', '建议'];
  const kv = [];
  for (const k of keys) {
    const v = f[k];
    if (v == null || v === '' || (Array.isArray(v) && !v.length)) continue;
    let s = Array.isArray(v) ? v.join('、') : v;
    if (full && root && ['文件', '存档', '小样', '预览'].includes(k)) s = [].concat(v).map(x => path.join(root, ...String(x).split('/'))).join('、');
    kv.push(`${k}：${s}`);
  }
  const body = [];
  const auto = getAuto(c.body);
  for (const s of sections(c.body)) {
    if (!s.name || SKIP.has(s.name) || !s.text) continue;
    if (only && !only.includes(s.name)) continue;
    if (s.text.includes('<!-- hub:auto:start')) continue;
    const text = s.name === PROGRESS && p ? progressForBrief(p, s.text) : s.text;
    body.push(`**${c.type==='L'&&s.name==='目标'?'线卡目标草稿':c.type==='L'&&s.name==='审阅规格'?'审阅规格（这条线每一版照它备齐给用户看的东西；只有用户能换）':s.name}**：${text.replace(/\n+/g, '\n')}`);
  }
  if (auto && !only) body.push(auto);
  return [head, kv.join('｜'), ...body].filter(Boolean).join('\n');
}

export function brief(p, target = '', { full = false } = {}) {
  const pc = readProjectCard(p);
  const all = listCards(p);
  const out = [];
  const f = pc.fields;
  out.push(`# 接班阅读包：${f.名称 || p.name}${target ? '｜' + target : ''}`);
  out.push(`项目文件夹：${p.root}`);
  out.push(`规则：${path.join(TOOL_DIR, 'PROTOCOL.md')}（第一次接这个项目必读；到货 / 迁入 / 收尾各有一页，碰上了再读）`);
  out.push('读多少：开工只读本包和 PROTOCOL.md，合计 30 KB 左右就够。技能先读开头和目录、按要做的事读那一节（别整份读、别反复读）；别人的脚本读开头的用法；续接文档只读最上面一段；大 JSON 用脚本查要的字段。');
  const pst = normProjectStatus(f.状态);
  if (pst !== '进行中') out.push(`⚠ 这个项目「${pst}」（${PROJECT_STATUS_NOTE[pst]}）。没有用户明确要求就只看不改；要改先问用户。`);
  out.push('只读下面这些；其他卡要用时按编号读 _hub/卡/编号.md；过版的不读。图片/视频按"画面级别"：文字＝只读画面描述，缩略图＝读 _hub/预览/，原图＝才打开原文件。');
  out.push('');
  out.push(`## 项目`);
  out.push(`规格：${f.规格 || '—'}｜状态：${normProjectStatus(f.状态)}`);
  const one = sections(pc.body).find(s => s.name === '一句话');
  if (one && one.text) out.push(`一句话：${one.text}`);
  const pa = getAuto(pc.body); if (pa) out.push(pa);

  const js = all.filter(x => x.type === 'J');
  const openJ = js.filter(x => ['待整理', '待确认'].includes(x.fields.状态));
  if (openJ.length) out.push(`临时存储区：${openJ.map(x => `${x.id} ${x.fields.状态}（${x.fields.标题}${x.fields.来源 ? '，' + x.fields.来源 : ''}）`).join('；')}。先读 PROTOCOL-到货.md，整理方案后用 hub intake check 自检并入库；有冲突就在交活时说明。`);
  const since = new Date(Date.now() - 14 * 86400000).toISOString().slice(0, 10);
  const recent = js.filter(x => x.fields.状态 === '已整理' && String(x.fields.更新 || '') >= since).slice(-3);
  for (const x of recent) {
    const res = (sections(x.body).find(s => s.name === '结果') || {}).text || '';
    const nv = res.split('\n').filter(l => /新版本|登记成|通用素材库/.test(l)).map(l => l.replace(/^- /, '')).slice(0, 3);
    out.push(`最近到货：${x.id} ${String(x.fields.到货 || '').slice(5, 10)} ${x.fields.来源 || ''}${x.fields.提供方 ? '（' + x.fields.提供方 + '）' : ''} ${x.fields.标题} → ${[].concat(x.fields.去向 || []).join('、') || '—'}${nv.length ? '；' + nv.join('；') : ''}`);
  }

  try {
    const li = readLibIndex();
    if (li && li.包) {
      const ps = Object.values(li.包).filter(x => x.rel && !x.散件);
      const mine = ps.filter(x => x.状态 === '待做' && x.新到 && x.新到.来自 === p.name);
      out.push(`通用素材库：${li.root}（${ps.length} 个包，总索引 ${INDEX_MD}）。找素材 hub lib find 关键词，先读包说明、看拼图，别逐个打开原图。${mine.length ? `这个项目送进库的 ${mine.map(x => x.名称).join('、')} 还没做说明和预览：hub lib prep "<包>" → 做预览、写说明 → hub lib done。` : ''}`);
    } else if (libraryRoot() && isProject(libraryRoot())) out.push(`通用素材库：${libraryRoot()}。找素材 hub lib find 关键词，先读包说明、看拼图，别逐个打开原图。`);
  } catch {}

  try {
    for (const m of listMigrations(p).filter(x => OPEN_M.includes(x.状态))) {
      out.push(m.状态 === '已搬动'
        ? `迁移 ${m.id} 已搬动：文件换了位置，工程里可能还写着旧路径。动工程前先 hub migrate refs ${m.id} 看哪些要在软件里重新链接${m.引用 ? (m.引用.干净 ? '（上次查过：干净）' : `（上次查：${m.引用.结果.filter(x => x.指向).length} 个工程还指向旧位置）`) : ''}。`
        : m.状态 === '待确认' ? `迁移 ${m.id} 待确认：方案等用户在看板上确认，别自己挪文件。`
        : `迁移 ${m.id} 待整理：方案初稿在 _hub/迁移/${m.id}-方案.md，先读 PROTOCOL-迁入.md 再改，改完 hub migrate check ${m.id}。`);
    }
  } catch {}

  try {
    const es = listExp(p); const pits = es.filter(e => e.类 === '坑').slice(-5);
    if (pits.length && !/^[WV]\d+$/i.test(target)) out.push(`记下的坑（最近 ${pits.length} 条，别再踩；共 ${es.length} 条经验，hub exp list 看全部）：${pits.map(e => `${e.id} ${e.内容.length > 60 ? e.内容.slice(0, 59) + '…' : e.内容}`).join('｜')}`);
  } catch {}

  try { out.push(...fbBriefLines(p)); } catch {}
  let line = null; let pack = null; let focus = null;
  if (target) {
    const c = tryReadCard(p, target) || all.find(x => x.type === 'L' && x.fields.名称 === target);
    if (!c) throw new Error(`没有 ${target}`);
    if (c.type === 'W') { pack = c; line = all.find(x => x.type === 'L' && x.id === c.fields.线) || null; }
    else if (c.type === 'L') line = c;
    else { focus = c; out.push(''); out.push(`## ${c.id}`); out.push(cardBlock(c, { full, root: p.root, p })); }
  }
  const work=pack || (focus?.type==='V' && all.find(c=>c.id===focus.fields.工作包));
  if(work) {
    const actions=startupExperience(p,work,focus);
    if(actions.length) out.push('','## 开工经验 · '+work.id,...actions.map(e=>'- '+e.id+' '+e.内容));
    const feedback=feedbackForPack(p,work.id);
    if(feedback.length) out.push('','## 用户插手出处',...feedback);
    if(work.fields.停改依据) out.push('用户已停改：'+work.fields.停改依据);
    if(work.fields.整体返工要求) out.push('用户整体返工要求（基于 '+work.fields.整体返工基线+'）：'+work.fields.整体返工要求);
    out.push(...evidenceGuide(criteriaOf(work)));
  }
  const B = c => cardBlock(c, { full, root: p.root, p });
  if (line) {
    out.push('', '## 执行线', B(line));
    const index = indexShots(all);
    const shots = index.lineShots.get(line.id);
    if (shots?.size) {
      out.push(`服务镜头：${[...shots].join('、')}。各版归属用 hub shot --线 ${line.id} 查看。`);
      for (const version of shotLine(index, line).版本.filter(v => v.镜头.length).slice(0, 3)) out.push(`${version.id} 解决的镜头：${version.镜头.join('、')}`);
    }
  }
  let scope = [];
  if (pack) {
    out.push(''); out.push('## 工作包'); out.push(B(pack));

    if (pack.fields.派出 && !['完成', '关闭'].includes(pack.fields.状态)) {
      let hq = ''; try { hq = readProjectCard(p).fields.中台 || ''; } catch {}
      out.push(`⚑ 这个包是中台${hq ? `（${hq}）` : ''}派的：做完、登记版本（--工作包 ${pack.id}）、跑完脚本项、记完自查项，就把版本号交回中台（说「交回 ${pack.id} V…」）。审核项别自己审，也别 hub done。返工照返工单执行；用户整体返工按点名的范围和判法处理；不同意审核结论就 hub note ${pack.id} "申诉：第 N 项 …"，别改结论。`);
    }

    if (pack.fields.派给 && !['完成', '关闭'].includes(pack.fields.状态)) {
      const choice = executionOf(pack);
      if (choice) out.push(`执行选择：${choice.方式}｜${choice.派给}｜执行端 ${choice.执行端}；依据：${choice.依据}`);
      if (!choice || choice.方式 === '专家') out.push(...expertBriefLines(pack.fields.派给, pack.id, revisionForPack(pack)));
    }

    try { const acc = acceptanceLines(p, pack, { cards: all }); if (acc.length) { out.push(''); out.push(...acc); } } catch {}
    scope = [].concat(pack.fields.范围 || []);
    const rs = scope.map(id => all.find(x => x.id === id)).filter(Boolean);
    if (rs.length) { out.push(''); out.push('## 范围内的需求'); for (const r of rs) out.push(B(r)); }
  } else if (line) {

    const doing = all.filter(x => x.fields.线 === line.id && ((x.type === 'W' && x.fields.状态 === '进行中') || (x.type === 'R' && x.fields.状态 === '在做')) && sections(x.body).some(s => s.name === PROGRESS && s.text));
    if (doing.length) { out.push(''); out.push('## 正在做的进度'); for (const x of doing) out.push(cardBlock(x, { full, root: p.root, p, only: [PROGRESS] })); }
  } else if (focus && focus.type === 'R') scope = [focus.id];

  const ctxLine = pack ? pack.fields.线 : line ? line.id : focus && focus.fields.线 !== '全局' ? focus.fields.线 || '' : '';
  const lv = (pack || line || (focus && ['R', 'V'].includes(focus.type))) ? latestVersion(all, { line: ctxLine, scope, by: pack ? pack.fields.接手 || '' : '' }) : null;
  if (lv && lv.id !== focus?.id && !(focus?.type === 'V' && String(lv.fields.创建) <= String(focus.fields.创建))) { out.push(''); out.push('## 最新版本'); out.push(cardBlock(lv, { full, root: p.root, p, only: ['遗留'] })); }

  const hs = all.filter(x => x.type === 'H' && (pack ? x.fields.工作包 === pack.id : ctxLine ? x.fields.线 === ctxLine : true))
    .sort((a, b) => String(b.fields.创建).localeCompare(String(a.fields.创建)));
  if (hs[0]) {
    const ht = parseTime(hs[0].fields.创建);
    const newer = [];
    const prog = [pack, ...scope.map(id => all.find(x => x.id === id))].filter(Boolean).map(x => ({ x, pr: parseProgress((sections(x.body).find(s => s.name === PROGRESS) || {}).text) })).filter(o => o.pr && parseTime(o.pr.时间) > ht);
    for (const o of prog) newer.push(`${o.x.id} 的进度（${short(o.pr.时间)}）`);
    if (lv && parseTime(lv.fields.创建) > ht) newer.push(`${lv.id}（${short(lv.fields.创建)}）`);
    out.push(''); out.push('## 最近交班');
    if (newer.length) out.push(`（这张交班卡写于 ${short(hs[0].fields.创建)}，之后还有 ${newer.join('、')}。做到哪、下一步以它们为准，这张主要看「坑」。）`);
    out.push(B(hs[0]));
  }
  const inputs = pack ? [].concat(pack.fields.输入 || []) : [];
  if (inputs.length) { out.push(''); out.push(`需要时再读：${inputs.join('、')}`); }
  out.push('');
  out.push('—— 干活时：改工程前 `hub checkpoint`；渲染前 `hub render <工程> --名 …`（输出只放工程旁的 render\\，用户没说也一样）；用新素材先 `hub intake add <路径>` 到货整理、放好再引用；有值得留的结果 `hub new V`（写上 --下一步）；踩了坑、试出好用的做法 `hub exp` 记一句。');
  out.push('—— 交班（轻的，默认）：一个交付单元做完（渲完并检查过、回接保存了、登记了版本）、发现上下文被压缩过（对话开头变成了摘要）、或 hub 输出里出现「⏰ 交班提醒」时，当场留下一步：有版本就在 hub new V 里写 --下一步，没有就 `hub next <工作包或需求> --做到 … --下一步 …`。有进程还在跑、改了没登记的东西、要换人 / 换软件接手、或有坑要明确留下，才写交班卡 `hub handoff`。没有命令行就按 格式.md 手写。');
  return out.join('\n');
}

export function handoffLine(p, w) {
  return `接班：${p.root} 工作包 ${w}（先读 ${path.join(TOOL_DIR, 'PROTOCOL.md')}）`;
}

export function pointerLine(p, id) {
  const c = tryReadCard(p, String(id || '').trim().toUpperCase());
  if (!c) throw new Error(`没有 ${id}`);
  let proj = ''; try { proj = readProjectCard(p).fields.名称 || ''; } catch {}
  const f = c.fields;
  const A = v => [].concat(v || []).filter(Boolean);
  let what;
  if (c.type === 'L') what = `执行线 ${c.id}「${f.名称}」`;
  else {
    const bits = [];
    if (f.状态) bits.push(f.状态);
    if (f.线 === '全局') bits.push('全局');
    else if (f.线) { const l = tryReadCard(p, f.线); bits.push(`执行线 ${f.线}${l ? ' ' + l.fields.名称 : ''}`); }
    if (c.type === 'V' && A(f.文件)[0]) bits.push(`工程 ${A(f.文件)[0]}${A(f.文件).length > 1 ? ` 等 ${A(f.文件).length} 个` : ''}`);
    if (c.type === 'W' && A(f.范围).length) bits.push(`范围 ${A(f.范围).join(' ')}`);
    what = `${TYPES[c.type]?.name || ''}卡 ${c.id}「${f.标题 || ''}」${bits.length ? `（${bits.join('，')}）` : ''}`;
  }
  return `视觉工作室「${proj}」（${p.root}）里的${what}。先读 ${path.join(TOOL_DIR, 'PROTOCOL.md')}，再运行 hub brief ${c.id} -p "${p.root}" 看它的完整内容。`;
}
