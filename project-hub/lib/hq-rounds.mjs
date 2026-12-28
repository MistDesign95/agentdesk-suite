import fs from 'node:fs';
import path from 'node:path';
import { readProjectCard, config, saveLocal, readLocal } from './store.mjs';
import { hqInfo } from './hq-policy.mjs';
import { readJSON, writeJSON, parseTime, now } from './util.mjs';
import { isUser } from './schema.mjs';

export const HQ_NEED = ['拆包', '专家', '派活'];
export const ROUND_DEFAULT = { 轮数: 10, 开始写: 8, 宽限: 2 };
const int = (x, d, min = 0) => Number.isFinite(+x) && x !== '' && x != null && Math.round(+x) >= min ? Math.round(+x) : d;
export function roundConfig() {
  const c = config().中台交班 || {};
  const 轮数 = int(c.轮数, ROUND_DEFAULT.轮数, 1);
  const 开始写 = Math.min(int(c.开始写, Math.max(1, 轮数 - (ROUND_DEFAULT.轮数 - ROUND_DEFAULT.开始写)), 1), 轮数);
  return { 轮数, 开始写, 宽限: int(c.宽限, ROUND_DEFAULT.宽限, 0) };
}

export function setRoundConfig(patch, { 原话 = '' } = {}, by) {
  if (!by) throw new Error('要写明是谁（--by …）');
  if (!isUser(by) && !String(原话 || '').trim()) throw new Error('交班轮数只有用户能定：用户说了要改，带上他的原话 --原话 "…"');
  const cur = { ...ROUND_DEFAULT, ...(readLocal().中台交班 || {}) };
  for (const k of ['轮数', '开始写', '宽限']) if (patch[k] != null && patch[k] !== '') {
    const v = Math.round(+patch[k]); if (!Number.isFinite(v) || v < (k === '宽限' ? 0 : 1)) throw new Error(`${k} 要写数字`); cur[k] = v;
  }
  if (cur.开始写 > cur.轮数) cur.开始写 = cur.轮数;
  saveLocal({ 中台交班: { ...cur, 说明: '中台和用户对话的轮数：到「开始写」起草交班卡，到「轮数」交班；过了「宽限」轮还没交班，拦下拆包和派活', 改: `${now()} ${by}${String(原话 || '').trim() ? `（用户原话：「${String(原话).trim().slice(0, 200)}」）` : ''}` } });
  return roundConfig();
}

export function canAutoHq(p) {
  return { ok: !!hqInfo(p).中台 };
}
const statePath = p => path.join(p.state || path.join(p.root, '_hub', '.state'), '中台轮.json');

export async function hqRounds(p, { count = null } = {}) {
  const fn = count || (await import('./live.mjs')).hqSessionRounds;
  return hqRoundsWith(p, fn);
}

export function hqRoundsWith(p, count) {
  let f = {}; try { f = readProjectCard(p).fields; } catch {}
  const 中台 = String(f.中台 || '').trim(); const 开始 = f.中台开始 || '';
  if (!中台) return null;
  const since = parseTime(开始) || 0;
  const 交班 = f.中台交班 && parseTime(f.中台交班) >= since ? f.中台交班 : '';
  let r = null;
  try { r = count(p, since); } catch {}
  const st = readJSON(statePath(p), {}) || {};
  const same = st.开始 === 开始 && st.中台 === 中台;
  let 轮 = r ? r.轮 : null;
  if (same && Number.isFinite(st.轮) && (轮 == null || st.轮 > 轮) && (!r || !st.会话 || st.会话 === r.会话)) 轮 = st.轮;
  if (r && (!same || 轮 !== st.轮 || st.会话 !== r.会话)) { try { writeJSON(statePath(p), { 中台, 开始, 轮, 会话: r.会话, agent: r.agent, 更新: now() }); } catch {} }
  return { 中台, 开始, 轮, 来源: r ? '会话记录' : (same && Number.isFinite(st.轮) ? '上次记下的' : '读不到'), 交班, ...roundConfig() };
}

export function roundNotice(p, r, { always = false } = {}) {
  if (!r) return '';
  const name = (() => { try { return readProjectCard(p).fields.名称 || p.name; } catch { return p.name; } })();
  if (r.交班) return `✅ 中台已经交班（${r.交班}）。告诉用户：开个新会话，说「接班 ${name}」。这个会话别再接新活。`;
  if (r.轮 == null) return always ? `中台轮数：读不到这个中台的会话记录（不在这台电脑上跑，或刚开始）。自己留意：和用户说到第 ${r.开始写} 轮起草交班卡，第 ${r.轮数} 轮交班。` : '';
  const head = `中台第 ${r.轮}/${r.轮数} 轮`;
  if (r.轮 >= r.轮数 + r.宽限) return `⛔ ${head}：早该交班了，拆包、派活已经拦下。现在写交班：hub handoff --做到 "…" --下一步 "…" -p … --by ${r.中台}；然后告诉用户：开个新会话，说「接班 ${name}」。`;
  if (r.轮 >= r.轮数) return `⛔ ${head}：到交班轮数了。做完手上这一步，不再接新活，写交班：hub handoff --做到 "…" --下一步 "…" [--坑 "…"] -p … --by ${r.中台}；然后告诉用户：开个新会话，说「接班 ${name}」。${r.宽限 ? `再拖 ${r.宽限} 轮，拆包、派活会被拦下。` : ''}`;
  if (r.轮 >= r.开始写) return `⏰ ${head}：开始起草交班——做到哪、下一步、要用户定的事、在跑的进程和会话；第 ${r.轮数} 轮交班。`;
  return always ? `${head}（第 ${r.开始写} 轮起草交班卡，第 ${r.轮数} 轮交班）` : '';
}

export function overLimit(r, by) {
  return !!(r && !r.交班 && r.轮 != null && r.轮 >= r.轮数 + r.宽限 && String(by || '').trim().toLowerCase() === String(r.中台 || '').trim().toLowerCase());
}
