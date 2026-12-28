import { LIVE_V, DEAD_V, OPEN_R, OPEN_W, USER, PRODUCTION_DONE } from './schema.mjs';
import { getSection } from './fm.mjs';
import { foldable } from './chain.mjs';

const arr = v => (Array.isArray(v) ? v : v ? [v] : []);
const t = (s, n = 26) => { s = String(s || ''); return s.length > n ? s.slice(0, n - 1) + '…' : s; };

export function compressIds(ids) {
  const nums = ids.map(id => ({ l: id[0], n: +id.slice(1), id })).sort((a, b) => a.n - b.n);
  const out = []; let i = 0;
  while (i < nums.length) {
    let j = i;
    while (j + 1 < nums.length && nums[j + 1].n === nums[j].n + 1) j++;
    out.push(j - i >= 2 ? `${nums[i].id}–${nums[j].id}` : nums.slice(i, j + 1).map(x => x.id).join('、'));
    i = j + 1;
  }
  return out.join('、');
}

export function derive(cards) {
  const lines = cards.filter(c => c.type === 'L');
  const of = type => cards.filter(c => c.type === type);
  const V = of('V'), R = of('R'), W = of('W'), D = of('D'), H = of('H'), C = of('C');
  const lineIds = new Set(lines.map(l => l.id));
  const lineKey = c => (c.fields.线 && (lineIds.has(c.fields.线) || c.fields.线 === '全局') ? c.fields.线 : '');

  const perLine = {};
  const keys = [...lines.map(l => l.id), ''];
  for (const k of keys) {
    const inL = c => lineKey(c) === k;
    const vs = V.filter(inL);
    const hs = H.filter(inL).sort((a, b) => String(b.fields.创建).localeCompare(String(a.fields.创建)));
    perLine[k] = {
      live: vs.filter(v => LIVE_V.includes(v.fields.状态)),
      finals: vs.filter(v => v.fields.状态 === '定稿'),
      dead: vs.filter(v => DEAD_V.includes(v.fields.状态)),
      openR: R.filter(inL).filter(r => OPEN_R.includes(r.fields.状态)),
      openW: W.filter(inL).filter(w => OPEN_W.includes(w.fields.状态)),
      decisions: D.filter(inL).filter(d => d.fields.状态 !== '撤销'),
      lastH: hs[0] || null,
      openC: C.filter(inL).filter(c => c.fields.状态 === '未确认'),
      count: vs.length + R.filter(inL).length + W.filter(inL).length,
    };
  }
  const globalD = D.filter(d => d.fields.线 === '全局' || !d.fields.线).filter(d => d.fields.状态 !== '撤销');

  const waiting = [];

  const folds = foldable(cards).fold; const foldIds = new Set(folds.map(x => x.id));
  for (const v of V) {
    if (foldIds.has(v.id)) continue;
    if (v.fields.状态 === '待审' && v.fields.制作状态 !== PRODUCTION_DONE) waiting.push({ id: v.id, why: '待审' });
    else if (v.fields.建议) waiting.push({ id: v.id, why: `建议${v.fields.建议}` });
  }
  const lineHasPendingV = new Set(V.filter(v => v.fields.状态 === '待审' && v.fields.制作状态 !== PRODUCTION_DONE).map(v => v.fields.线 || ''));
  for (const r of R) {
    if (r.fields.状态 === '待审') { if (!lineHasPendingV.has(r.fields.线 || '')) waiting.push({ id: r.id, why: '需求待审' }); }
    else if (r.fields.执行人 === USER && ['待做', '在做'].includes(r.fields.状态)) waiting.push({ id: r.id, why: '分给你的' });
  }
  for (const w of W) if (w.fields.接手 === USER && w.fields.状态 === '进行中') waiting.push({ id: w.id, why: '你在做的包' });
  for (const c of C) if (c.fields.提醒 === '是' && c.fields.状态 === '未确认') waiting.push({ id: c.id, why: '提醒' });
  for (const f of of('F')) if (f.fields.状态 === '待整理') waiting.push({ id: f.id, why: '项目反馈待整理（交给 agent）' });
  for (const j of of('J')) { if (j.fields.状态 === '待确认') waiting.push({ id: j.id, why: '到货方案待确认' }); else if (j.fields.状态 === '待整理') waiting.push({ id: j.id, why: '到货待整理（交给 agent）' }); }

  const doing = [];
  for (const w of W) if (w.fields.状态 === '进行中' && w.fields.接手 && w.fields.接手 !== USER) doing.push({ id: w.id, who: w.fields.接手 });
  for (const r of R) if (r.fields.状态 === '在做' && r.fields.执行人 && r.fields.执行人 !== USER) doing.push({ id: r.id, who: r.fields.执行人 });

  return { lines, perLine, globalD, waiting, doing, folds };
}

export function lineAutoText(lineId, d, lineNames) {
  const L = d.perLine[lineId] || d.perLine[''];
  const out = [];
  const vtxt = v => `${v.id} ${t(v.fields.标题)}（${v.fields.状态}${v.fields.执行人 ? '，' + v.fields.执行人 : ''}）${v.fields.基于 ? '← ' + v.fields.基于 : ''}`;
  const nonFinal = L.live.filter(v => v.fields.状态 !== '定稿');
  out.push(`现行：${nonFinal.length ? nonFinal.map(vtxt).join('｜') : '—'}`);
  out.push(`定稿：${L.finals.length ? L.finals.map(v => `${v.id} ${t(v.fields.标题)}`).join('｜') : '—'}`);
  const rs = L.openR;
  out.push(`待做（${rs.length}）：${rs.length ? rs.slice(0, 6).map(r => `${r.id} ${t(r.fields.标题, 20)}${r.fields.状态 !== '待做' ? '〔' + r.fields.状态 + '〕' : ''}`).join('｜') + (rs.length > 6 ? `｜等 ${rs.length - 6} 条` : '') : '—'}`);
  out.push(`在做：${L.openW.length ? L.openW.map(w => `${w.id} ${t(w.fields.标题, 20)}（${w.fields.状态}${w.fields.接手 ? '，' + w.fields.接手 : ''}）`).join('｜') : '—'}`);
  if (L.decisions.length) out.push(`本线决定：${L.decisions.map(x => `${x.id} ${t(x.fields.标题, 30)}`).join('｜')}`);
  const line = d.lines.find(l => l.id === lineId);
  const ups = line ? arr(line.fields.上游) : [];
  if (ups.length) out.push(`上游：${ups.map(u => { const U = d.perLine[u]; const nm = lineNames[u] || u; if (!U) return `${u} ${nm}`; const v = U.finals[0] || U.live[U.live.length - 1]; return `${u} ${nm} → ${v ? v.id + '（' + v.fields.状态 + '）' : '暂无现行'}`; }).join('｜')}`);
  const notes = L.live.map(v => ({ v, n: getSection(v.body || '', '批注').split('\n').filter(l => /^- A\d+/.test(l)) })).filter(x => x.n.length);
  if (notes.length) out.push(`用户批注：${notes.map(x => `${x.v.id} ${x.n.length} 条（读该版本卡「批注」，截图在 _hub/批注/）`).join('｜')}`);
  if (L.lastH) {
    const h = L.lastH;
    out.push(`最近交班：${h.id}（${shortT(h.fields.创建)} ${h.fields.执行人 || ''}${h.fields.工作包 ? '，' + h.fields.工作包 : ''}）`);
  }
  if (L.openC.length) out.push(`未确认补录（${L.openC.length}）：${L.openC.slice(0, 4).map(c => `${c.id} ${t(c.fields.标题, 18)}`).join('｜')}${L.openC.length > 4 ? '…' : ''}`);
  if (L.dead.length) out.push(`过版不读：${compressIds(L.dead.map(v => v.id))}（要引用时点名编号）`);
  return out.join('\n');
}

export function projectAutoText(d, lineNames) {
  const out = ['各线现行：'];
  for (const l of d.lines) {
    if (l.fields.状态 === '完成' && !(d.perLine[l.id]?.live.length)) { out.push(`- ${l.id} ${l.fields.名称}：已完成`); continue; }
    const L = d.perLine[l.id];
    const vs = L.finals.length ? L.finals : L.live;
    out.push(`- ${l.id} ${l.fields.名称}：${vs.length ? vs.map(v => `${v.id}（${v.fields.状态}）`).join('、') : '暂无版本'}${L.openR.length ? `；待做 ${L.openR.length}` : ''}${L.openW.length ? `；在做 ${L.openW.map(w => w.id).join('、')}` : ''}`);
  }
  const U = d.perLine[''];
  if (U && (U.live.length || U.openR.length || U.openC.length)) out.push(`- 未归线：${U.live.map(v => v.id).join('、') || '无版本'}${U.openR.length ? `；待做 ${U.openR.length}` : ''}${U.openC.length ? `；补录 ${U.openC.length}` : ''}`);
  if (!d.lines.length) out.push('- （还没有执行线）');
  out.push(`全局决定：${d.globalD.length ? d.globalD.map(x => `${x.id} ${t(x.fields.标题, 30)}`).join('｜') : '—'}`);
  out.push(`等你处理：${d.waiting.length ? d.waiting.length + ' 项（' + d.waiting.slice(0, 6).map(w => `${w.id}${w.why}`).join('、') + (d.waiting.length > 6 ? '…' : '') + '）' : '无'}${d.folds && d.folds.length ? `；另有 ${d.folds.length} 个同工程的旧版本可以收起（看板「等你处理 → 收起历史版本」）` : ''}`);
  out.push(`agent 在做：${d.doing.length ? d.doing.map(x => `${x.id}（${x.who}）`).join('、') : '无'}`);
  return out.join('\n');
}

function shortT(s) { const m = String(s || '').match(/\d{4}-(\d{2}-\d{2})(?: (\d{2}:\d{2}))?/); return m ? `${m[1]}${m[2] ? ' ' + m[2] : ''}` : ''; }
