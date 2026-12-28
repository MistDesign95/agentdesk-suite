import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { listCards, readProjectCard, listProjects, projectAt } from './store.mjs';
import { getSection } from './fm.mjs';
import { hqInfo } from './hq-policy.mjs';
import { isUser, parseCriteria } from './schema.mjs';
import { now, withLock, writeJSON, parseTime } from './util.mjs';

const arr = x => Array.isArray(x) ? x : x ? [x] : [];
const hash = x => crypto.createHash('sha256').update(String(x)).digest('hex').slice(0, 16);
const lines = c => getSection(c.body, '记录').split(/\r?\n/).filter(x => x.startsWith('- '));
const file = p => path.join(p.hub, '调度', '记一笔.json');
const text = (s, max, label) => { s = String(s || '').trim(); if (!s || s.length > max) throw new Error(`${label}要写 1–${max} 字`); return s; };
const author = (p, by) => { if (!by || (!isUser(by) && String(by).trim() !== hqInfo(p).中台)) throw new Error('调度补充和经验由登记中台或用户记录'); };
const read = p => {
  let s; try { s = fs.readFileSync(file(p), 'utf8'); } catch (e) { if (e.code === 'ENOENT') return { version: 1, notes: [], lessons: [] }; throw e; }
  const d = JSON.parse(s); if (d.version !== 1 || !Array.isArray(d.notes) || !Array.isArray(d.lessons)) throw new Error('调度记录格式不对，保留原文件，先检查再写'); return d;
};
const update = (p, fn) => withLock(p.lock, () => { const d = read(p); const out = fn(d); writeJSON(file(p), d); return out; });

export function decisionSnapshot(p, w, choice, resources = '') {
  const all = listCards(p);
  return { ...choice, 决策编号: `T${crypto.randomUUID().replaceAll('-', '').slice(0, 12).toUpperCase()}`,
    快照: { 格式: 1, 毫秒: Date.now(), 记录起点: lines(w).length, 原派给: w.fields.派给 || '',
      标题: w.fields.标题, 需求: arr(w.fields.范围), 依赖: arr(w.fields.依赖),
      要做: getSection(w.body, '要做'), 完成标准: getSection(w.body, '完成标准'),
      资源安排: String(resources || '').trim().slice(0, 1000),
      计划模型: choice.计划模型 || '', 计划思考: choice.计划思考 || '',
      已有版本: all.filter(c => c.type === 'V' && c.fields.工作包 === w.id).map(c => c.id) } };
}

function decisions(w) {
  const out = [], occurrences = new Map();
  lines(w).forEach((line, index) => {
    const k = line.indexOf('；执行选择：'); if (k < 0) return;
    let c; try { c = JSON.parse(line.slice(k + '；执行选择：'.length)); } catch { return; }
    if (!c.派给 || !c.选择人 || !c.时间) return;
    const occurrence = (occurrences.get(line) || 0) + 1; occurrences.set(line, occurrence);
    const id = c.决策编号 || `T${hash(w.id + line + occurrence).toUpperCase().slice(0, 12)}`;
    out.push({ id, 工作包: w.id, 标题: c.快照?.标题 || w.fields.标题, 时间: c.时间, by: c.选择人,
      派给: c.派给, 原派给: c.快照?.原派给 || '', 方式: c.方式, 档案修订: c.档案修订,
      依据: c.依据, 快照: c.快照 || null, 历史: !c.快照, _index: index,
      来源: `_hub/卡/${w.id}.md`, 原文: line });
  });
  return out;
}

function projectView(p, all, d) {
  const rows = [], errors = [];
  for (const w of all.filter(c => c.type === 'W')) {
    const ds = decisions(w), rec = lines(w), vs = all.filter(c => c.type === 'V' && c.fields.工作包 === w.id);
    ds.forEach((row, i) => {
      const next = ds[i + 1], before = new Set(row.快照?.已有版本 || []), upper = next?.快照 ? new Set(next.快照.已有版本) : null;

      const exact = !!row.快照 && (!next || !!next.快照);
      const versions = exact ? vs.filter(v => !before.has(v.id) && (!upper || upper.has(v.id))) : [];
      const events = [];
      const add = (type, key, raw, source, extra = {}) => events.push({ id: `${row.id}:${key}`, 类型: type, 原文: raw, 来源: source, ...extra });
      add('派活', 'dispatch', row.原文, row.来源, { 时间: row.时间, by: row.by });
      rec.slice(row._index + 1, next?._index ?? rec.length).forEach((line, j) => {
        const type = /用户插手[:：]|用户说[:：]/.test(line) ? '用户反馈' : /返工第 \d+ 轮/.test(line) ? '返工' : /状态[：:]?.*→完成/.test(line) ? '收尾' : /接手[：:]|接手人[：:]/.test(line) ? '接手' : /申诉[:：]/.test(line) ? '申诉' : '';
        if (type) add(type, `note-${row._index + j + 1}-${hash(line)}`, line, row.来源, { 时间: line.slice(2, 18) });
      });
      for (const v of versions) {
        add('版本', v.id, `${v.id} ${v.fields.标题}｜执行人：${v.fields.执行人 || '未记'}｜模型自报：${v.fields.模型 || '未记'}｜登记：${v.fields.创建}`, `_hub/卡/${v.id}.md`, { 版本: v.id, 时间: v.fields.创建 });
        const vf = path.join(p.hub, '检查', `${v.id}.json`);
        let checks = [];
        try { checks = JSON.parse(fs.readFileSync(vf, 'utf8')).items || []; }
        catch (e) { if (e.code !== 'ENOENT') errors.push(`${v.id} 检查记录读不到：${e.message}`); }
        const current = parseCriteria(getSection(w.body, '完成标准'));
        for (const q of checks) {
          const changed = arr(q.项).some(t => t.n && !current.some(c => c.n === t.n && c.要求 === t.要求 && c.判 === t.判));
          add(q.方式 === '审核' ? '审核' : '执行检查', `${v.id}-${q.id}`, `${q.方式} ${q.结论}｜${q.by}｜${arr(q.项).map(x => `${x.n}. ${x.要求}`).join('；')}｜${q.查了 || q.说明 || ''}`,
            `_hub/检查/${v.id}.json`, { 版本: v.id, 检查: q.id, by: q.by, 时间: q.时间, 结论: q.结论, 要求已变: changed, 证据: arr(q.证据), 原始检查: q });
        }
        for (const line of lines(v)) if (/用户插手[:：]|用户说[:：]|质量[：:]|归因[：:]|状态[：:]?.*→(?:定稿|废弃)/.test(line)) {
          add('用户评价', `${v.id}-${hash(line)}`, line, `_hub/卡/${v.id}.md`, { 版本: v.id, 时间: line.slice(2, 18) });
        }
      }
      for (const n of d.notes.filter(n => n.调度 === row.id)) add('补充', n.id, n.内容, '_hub/调度/记一笔.json', { 时间: n.时间, by: n.by, 补充类型: n.类型 });
      const claim = events.find(e => e.类型 === '接手');
      const start = parseTime(row.时间), end = claim && parseTime(claim.时间);
      const lessons = d.lessons.filter(x => x.调度 === row.id);
      rows.push({ ...row, 精确归属: exact, 版本: versions.map(v => v.id), 工作包版本: vs.map(v => v.id),
        当前包状态: w.fields.状态, 等待分钟: start && end ? Math.max(0, Math.round((end - start) / 60000)) : null,
        事件: events, 经验: lessons, 待复盘: events.some(e => ['用户反馈', '返工', '申诉'].includes(e.类型)) && !lessons.length });
    });
  }
  return { rows: rows.sort((a, b) => b.时间.localeCompare(a.时间) || b._index - a._index || a.id.localeCompare(b.id)), lessons: d.lessons, errors };
}
export function routingView(p) { return projectView(p, listCards(p), read(p)); }
function selected(p, id) {
  const v = routingView(p), row = v.rows.find(x => x.id === id || x.工作包 === id);
  if (!row) throw new Error(`没有调度 ${id}；先 hub route list，或派活后再记`); return row;
}
export function routingNote(p, id, content, by, kind = '理由补充') {
  author(p, by); content = text(content, 1000, '补充内容');
  if (!['理由补充', '资源安排', '补派专家', '交接调整', '更正'].includes(kind)) throw new Error('补充类型：理由补充/资源安排/补派专家/交接调整/更正');
  const row = selected(p, id);
  return update(p, d => {
    const last = d.notes.filter(n => n.调度 === row.id).at(-1);
    if (last && last.内容 === content && last.by === by && last.类型 === kind) return last;
    const n = { id: `N${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`, 调度: row.id, 类型: kind, 内容: content, by, 时间: now() };
    d.notes.push(n); return n;
  });
}
export function routingLesson(p, id, { 情境 = '', 建议 = '', 证据 = [], 归因 = '未定' } = {}, by) {
  author(p, by); 情境 = text(情境, 120, '适用情境'); 建议 = text(建议, 600, '下次建议');
  if (!['未定', '调度', '执行', '审核', '需求变更'].includes(归因)) throw new Error('归因：未定/调度/执行/审核/需求变更；仅候选归因，不是质量裁决');
  const row = selected(p, id), ids = [...new Set(arr(证据))];
  const evidence = ids.map(id => row.事件.find(e => e.id === id));
  if (!ids.length || evidence.some(x => !x)) throw new Error('经验要引用本笔调度里的真实事件编号，不能虚构证据');
  return update(p, d => {
    const dup = d.lessons.find(x => x.调度 === row.id && x.情境 === 情境 && x.建议 === 建议 && x.归因 === 归因 && JSON.stringify(x.证据.map(e => e.id).sort()) === JSON.stringify(ids.slice().sort()));
    if (dup) return dup;
    const n = Math.max(0, ...d.lessons.map(x => +x.id.slice(2) || 0)) + 1;
    const e = { id: `RL${String(n).padStart(3, '0')}`, 调度: row.id, 工作包: row.工作包, 情境, 建议, 归因, by, 时间: now(), 状态: '待验证',
      证据: evidence.map(e => ({ id: e.id, 类型: e.类型, 原文: e.原文, 来源: e.来源, 时间: e.时间 || row.时间, 哈希: hash(JSON.stringify(e)) })),
      历史: [{ 状态: '待验证', by, 时间: now(), 说明: '有证据的经验候选；未自动判为成熟规律' }] };
    d.lessons.push(e); return e;
  });
}
export function routingLessonState(p, id, state, reason, by) {
  if (!isUser(by)) throw new Error('经验可复用/搁置由用户确认；中台只能提待验证候选');
  if (!['可复用', '搁置', '待验证'].includes(state)) throw new Error('状态：可复用/搁置/待验证');
  reason = text(reason, 600, '验证说明');
  return update(p, d => { const e = d.lessons.find(x => x.id === id); if (!e) throw new Error('没有这条调度经验');
    if (e.状态 === state && e.历史.at(-1)?.说明 === reason) return e;
    e.状态 = state; e.历史.push({ 状态: state, by, 时间: now(), 说明: reason }); return e; });
}

export function routingHints(p, query = '', { max = 800 } = {}) {
  query = String(query).trim();
  if (!query) query = listCards(p).filter(c => c.type === 'W' && !['完成', '关闭'].includes(c.fields.状态)).map(c => `${c.fields.标题} ${c.fields.派给 || ''}`).join(' ');
  if (!query) return '';
  let ps = [{ root: p.root }]; try { ps = listProjects({ includeSample: false }).projects; } catch {}
  const hits = [];
  for (const pr of ps) {
    let pp, lessons; try { pp = projectAt(pr.root); lessons = read(pp).lessons; } catch { continue; }
    for (const e of lessons.filter(x => x.状态 !== '搁置')) {
      const words = e.情境.split(/[\s,，、;；/]+/).filter(s => s.length >= 2);
      const score = words.reduce((n, w) => n + (query.includes(w) ? w.length : 0), 0);
      if (score) hits.push({ e, score, project: pr.folder || path.basename(pr.root), own: pr.root === p.root });
    }
  }
  hits.sort((a, b) => (b.e.状态 === '可复用') - (a.e.状态 === '可复用') || b.score - a.score || b.e.时间.localeCompare(a.e.时间));
  let pending = 0;
  const picked = hits.filter(x => x.e.状态 !== '待验证' || pending++ < 1).slice(0, 3);
  if (!picked.length) return '';
  const out = ['相关调度经验（按情境匹配，最多3条；待验证只作线索）：'];
  for (const { e, project } of picked) {
    const line = `- ${project}/${e.id}［${e.状态}］${e.情境}：${e.建议.slice(0, 160)}（证据 ${e.工作包}/${e.调度}；归因${e.归因}为候选判断）`;
    if (out.join('\n').length + line.length + 1 > max) break; out.push(line);
  }
  return out.length > 1 ? out.join('\n') : '';
}
export function routingBrief(p) {
  const v = routingView(p); if (!v.rows.length && !v.lessons.length) return '调度记一笔：派活时自动留账；hub route list 看记录。';
  return [`调度记录共 ${v.rows.length} 笔。hub route list / show <T编号>。`, routingHints(p)].filter(Boolean).join('\n');
}
export function routingText(view, id = '') {
  const rows = id ? view.rows.filter(r => r.id === id || r.工作包 === id).slice(0, 1) : view.rows;
  if (id && !rows.length) throw new Error('没有这笔调度');
  const out = ['# 调度记一笔'];
  for (const r of rows.slice(0, id ? 1 : 30)) {
    out.push(`${r.id}｜${r.工作包} ${r.标题}｜${r.时间} ${r.by} → ${r.派给}${r.历史 ? '｜历史关联，结果未按单笔归属' : ''}`, `  依据：${r.依据 || '未记录'}｜版本：${r.版本.join(',') || '尚无'}｜待接手：${r.等待分钟 == null ? '未取得' : r.等待分钟 + '分钟（分钟级估算）'}`);
    if (id) {
      out.push(`  任务快照：${r.快照 ? JSON.stringify(r.快照) : '历史记录未保留；不以当前合同冒充当时合同'}`);
      for (const e of r.事件) out.push(`- ${e.id}［${e.类型}${e.要求已变 ? '；当前要求已变，不能沿用此通过' : ''}］${e.原文}\n  来源：${e.来源}`);
      for (const e of r.经验) out.push(`- ${e.id}［${e.状态}］${e.情境}：${e.建议}`);
    }
  }
  if (!rows.length) out.push('尚无结构化派活记录；下一次派活自动开始记。');
  if (view.errors.length) out.push('读取异常：' + view.errors.join('；'));
  return out.join('\n');
}
