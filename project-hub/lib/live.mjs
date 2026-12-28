import { scopeLinks, membership } from './selfcheck-links.mjs';

import fs from 'node:fs';
import { execShellCommands, shellStatements } from './live-commands.mjs';
import { identityText, specificIdentity } from './live-identity.mjs';
import { sessionLinks, linkSession, receiptCurrent, registeredCoordinator } from './live-links.mjs';
import path from 'node:path';
import os from 'node:os';
import zlib from 'node:zlib';
import { config, listProjects, readProjectCard } from './store.mjs';
import { readJSON, writeJSON, ensureDir, now as nowStr, globToRe } from './util.mjs';

const MIN = 60e3, HOUR = 60 * MIN;
export const LIVE = { 窗口: 24 * HOUR, 在干活: 3 * MIN, 轮中: 30 * MIN, 显示: 3 * HOUR, 大文件: 8 * 1024 * 1024, 尾巴: 4 * 1024 * 1024, 动作: 3000, 图: 24, 全文: 6000, 快照天: 3, 快照大小: 40 * 1024 * 1024 };
export const IMAGE_RE = /\.(png|jpe?g|webp|gif|bmp)$/i;
const HAS_ZSTD = typeof zlib.zstdDecompressSync === 'function';

const expand = p => String(p || '').replace(/^~(?=$|[\\/])/, os.homedir()).replace(/%USERPROFILE%/ig, os.homedir());

export function liveSources() {
  const c = config().会话记录;
  if (Array.isArray(c) && c.length) return c.map(x => ({ agent: x.agent || x.名字 || x.读法, 读法: x.读法 || x.reader || '', 位置: expand(x.位置 || x.path) })).filter(x => x.位置);
  return [];
}
const pad = n => String(n).padStart(2, '0');
const FILE_RE = { codex: /\.jsonl$/i, claude: /\.jsonl$/i, dsh: /^session\.v\d+\.jsonl(\.zstd?)?$/i };
function listFiles(dir, depth, since, out, re) {
  let es = []; try { es = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of es) {
    const f = path.join(dir, e.name);
    if (e.isDirectory()) { if (depth > 0 && !/^(node_modules|\.git|cache|logs?|tmp)$/i.test(e.name)) listFiles(f, depth - 1, since, out, re); continue; }
    if (!re.test(e.name)) continue;
    try { const st = fs.statSync(f); if (st.mtimeMs >= since) out.push({ file: f, mtime: st.mtimeMs, size: st.size }); } catch {}
  }
}

function recentFiles(src, since) {
  const out = []; const re = FILE_RE[src.读法] || /\.jsonl$/i;
  if (src.读法 === 'codex') {
    listFiles(src.位置, 0, since, out, re);

    for (let d = 0; d < 7; d++) { const t = new Date(Date.now() - d * 86400e3); listFiles(path.join(src.位置, String(t.getFullYear()), pad(t.getMonth() + 1), pad(t.getDate())), 1, since, out, re); }
  } else listFiles(src.位置, 4, since, out, re);
  return [...new Map(out.map(x => [x.file, x])).values()];
}

const norm = p => String(p || '').trim().replace(/^["']|["']$/g, '').replace(/\\/g, '/').replace(/(?!^)\/{2,}/g, '/').replace(/\/+$/, '').toLowerCase();

const unescape = x => String(x || '').replace(/\\\\/g, '\u0000').replace(/\\n/g, '\n').replace(/\\t/g, ' ').replace(/\\(["'`])/g, '$1').replace(/\u0000/g, '\\');
const cut = (s, n) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };

const full = (s, n = LIVE.全文) => { s = String(s || '').replace(/\r/g, '').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
function newSession(file, src) {
  return { file, agent: src.agent, 读法: src.读法, id: '', 开始: 0, 最后: 0, cwd: '', 模型: '', 子: false, 角色: '', 身份: '', 身份来源: '', 任务名: '', 会话路径: '', 工作包: '', 计划: [], 说: null, 等你: false, 轮中: false, 待: new Set(), 你时: [],
    ev: [], seq: 0, 图: [], 快照: new Map(), 提到: new Map(), 跳: [], 用: [], 总: 0, _cum: null, _seen: new Set(), calls: new Map(), off: 0, rest: Buffer.alloc(0), zrest: null, zstd: false, partial: false, size: 0 };
}
function addEv(s, t, 类, 文, extra = {}) {
  文 = String(文 || '').trim(); if (!文 && 类 !== '停') return null;
  const last = s.ev[s.ev.length - 1];
  if (last && last.类 === 类 && last.文 === 文 && Math.abs(t - last.t) < 30e3) return last;
  const e = { n: ++s.seq, t, 类, 文: 文.length > 600 ? 文.slice(0, 599) + '…' : 文, ...extra };
  s.ev.push(e); if (s.ev.length > LIVE.动作) s.ev.splice(0, s.ev.length - LIVE.动作);
  return e;
}

function mark(s, k, t) {
  s.提到.set(k, t);
  const l = s.跳[s.跳.length - 1]; if (!l || l.k !== k) { s.跳.push({ t, k }); if (s.跳.length > 4000) s.跳.splice(0, 1000); }
}
function mention(s, key, t) { if (!key) return; const k = norm(key); if (!k || k.length < 2) return; mark(s, k, t); }
function mentionName(s, name, t) { if (name) mark(s, 'name:' + norm(name), t); }
const HUB_RE = /^\s*(?:&\s+)?hub(?:\.mjs)?["']?\s+(takeover|接班|claim|brief|next|进度|handoff|done|pack|check|检查|review-import|导入审核|review|审核|new|set|note|exp|经验|propose|occupy|release|checkpoint|render|渲染|live|现场|hq|中台|dispatch|派活|rework|返工|audit-import|audit)\b([^\n|;&]*)/gi;
function pArg(rest) { const m = rest.match(/(?:^|\s)-p\s+(?:"([^"]+)"|'([^']+)'|(\S+))/); return m ? (m[1] || m[2] || m[3]) : ''; }

function scanHub(s, cmd, t) {
  for (const m of shellStatements(cmd).flatMap(stmt => [...stmt.matchAll(HUB_RE)])) {
    const verb = m[1].toLowerCase(); const rest = m[2] || '';
    const pa = pArg(rest); if (pa) { if (/[\\/:]/.test(pa)) mention(s, pa, t); else mentionName(s, pa, t); }
    const id = (rest.match(/^\s*["']?([WVR]\d{3,})\b/i) || [])[1]?.toUpperCase() || '';
    const wp = (rest.match(/--工作包[=\s]+["']?(W\d{3,})/i) || [])[1]?.toUpperCase() || '';
    if (/^W/.test(id) && ['claim', 'brief', 'next', '进度', 'handoff'].includes(verb) && !(s.角色 === '中台' && verb === 'brief')) { s.工作包 = id; if (s.角色.startsWith('审核')) s.角色 = ''; }
    if (/^W/.test(id) && verb === 'claim') {
      const by = rest.match(/--by\s+(?:"([^"]+)"|'([^']+)'|([^\s;]+))/);
      const who = specificIdentity(by && (by[1] || by[2] || by[3]));
      if (who) { s.身份 = who; s.身份来源 = `认领 ${id} 的执行人`; }
      s.角色 = '';
    }
    if (/^W/.test(id) && verb === 'done' && s.工作包 === id) s.工作包 = '';
    if (wp && s.角色 !== '中台') s.工作包 = wp;

    const hqVerb = ['hq', '中台', 'dispatch', '派活', 'rework', '返工', 'review-import', '导入审核'].includes(verb) || (['review', '审核'].includes(verb) && /--给(?:\s|=)/.test(rest));
    if (hqVerb) { s.角色 = '中台'; s.工作包 = ''; continue; }
    if (/^V/.test(id) && ['review', '审核'].includes(verb) && s.角色 !== '中台') s.角色 = `审核 ${id}`;
  }
}

export const APPROVAL_REVIEW = /^\s*The following is the Codex agent history (?:whose request action you are assessing|added since your last approval assessment)/;
function scanText(s, text, t) {
  const x = String(text || '');
  if (s.角色 === '审批复核') return;
  if (APPROVAL_REVIEW.test(x)) { s.角色 = '审批复核'; s.工作包 = ''; return; }
  const role = x.match(/^(?:审核角色|你的身份|你的角色)[:：]\s*([^\n]+)/m);
  if (role && specificIdentity(role[1])) { s.身份 = specificIdentity(role[1]); s.身份来源 = '任务书明确角色'; }
  const hand = x.match(/接班：\s*(.+?)\s+(?:工作包\s+(W\d{3,})|需求\s+(R\d{3,})|执行线\s+(L\d+))?（/);
  if (hand) { mention(s, hand[1], t); if (hand[2]) { s.工作包 = hand[2].toUpperCase(); s.角色 = ''; } }
  const rv = x.match(/审核：\s*(.+?)\s+版本\s+(V\d{3,})/);
  if (rv) { mention(s, rv[1], t); s.角色 = `审核 ${rv[2].toUpperCase()}`; }
  const ptr = x.match(/(?:视觉工作室|项目台账)「[^」]*」（(.+?)）/); if (ptr) mention(s, ptr[1], t);
  if (/你现在是项目中台/.test(x)) s.角色 = '中台';

  if (!s.角色 && /^\s*#*\s*审核端任务|你是本机「审核端」/.test(x)) s.角色 = '审核（对抗端）';

  if (/^\s*#*\s*台账自检单/.test(x) || /^你的角色：台账流程自检员$/m.test(x)) s.角色 = '台账自检';
  if (/^你的角色：周期审核调度员$/m.test(x)) s.角色 = '周期审核调度';
  const selfRole=x.match(/^你的角色：(台账更新建议员|(?:专家自检|调配专家)(?:调度员|二审员|审理员))$/m);
  if(selfRole) s.角色=selfRole[1];
  if (/^你的角色：素材整理规划员$/m.test(x)) s.角色 = '到货整理';
  if (/^你的角色：工程到货调度员$/m.test(x)) s.角色 = '到货调度';

  const rs = x.match(/^\s*#*\s*审核单[:：]\s*(V\d{3,})/); if (rs) s.角色 = `审核 ${rs[1].toUpperCase()}`;

  const pf = x.match(/项目文件夹[:：]\s*(\S[^\n（]*?)\s*(?:（|\n|$)/); if (pf) mention(s, pf[1], t);
  const cwd = x.match(/<cwd>([^<]+)<\/cwd>/); if (cwd) { s.cwd = cwd[1].trim(); mention(s, s.cwd, t); }
}

function scanPaths(s, text, t) {
  const x = String(text || ''); let n = 0;
  for (const m of x.matchAll(/["'`]([A-Za-z]:[\\/][^"'`\n]{1,300})["'`]|(?:^|[\s=(：])([A-Za-z]:[\\/][^\s"'`|;,)\n（]{1,300})/g)) { mention(s, m[1] || m[2], t); if (++n > 40) break; }
  if (path.sep === '/') for (const m of x.matchAll(/(?:^|[\s"'=(：])(\/(?:tmp|home|mnt|Users|Volumes)\/[^\s"'`|;,)\n（]{1,300})/g)) { mention(s, m[1], t); if (++n > 40) break; }
}
const injected = text => /^\s*(<environment_context>|<user_instructions>|<INSTRUCTIONS>|# AGENTS\.md|<permissions instructions>|<turn_aborted>|<system-reminder>|Current runtime context|\[AGENTSOUL)/.test(text);
function you(s, t, text) {
  if (injected(text)) { const cwd = String(text).match(/<cwd>([^<]+)<\/cwd>/); if (cwd) { s.cwd = cwd[1]; mention(s, s.cwd, t); } return; }
  scanText(s, text, t);
  scanPaths(s, text, t);
  const before = s.seq;
  s.等你 = false; addEv(s, t, '你', cut(text, 300), { 全: full(text) });

  const ts = s.你时 || (s.你时 = []);
  if (s.seq > before && !/^\s*<[a-z_]+[\s>]/i.test(String(text)) && !(ts.length && t - ts[ts.length - 1] < 5000)) { ts.push(t); if (ts.length > 2000) ts.splice(0, 1000); }
}
function say(s, t, text) {
  text = String(text || '').trim(); if (!text) return;
  if (s.说 && s.说.文 === text) return;
  s.说 = { t, 文: text.length > 800 ? text.slice(0, 799) + '…' : text };
  addEv(s, t, '说', cut(text, 300), { 全: full(text) });
}

function dshMsg(s, t, x) {
  if (!x) return;
  if (x.id) { if (s._seen.has('m' + x.id)) return; s._seen.add('m' + x.id); }
  const kind = (x.source || {}).kind || 'user'; const text = texts(x.content);
  if (kind === 'user') return you(s, t, text);
  if (kind === 'agent-message') { scanText(s, text, t); scanPaths(s, text, t); s.等你 = false; addEv(s, t, '你', cut(text, 300), { 全: full(text), 谁: '别的会话发来' }); return; }
  if (kind === 'subagent-settled') { const m = text.match(/subagent (\S+) finished/); addEv(s, t, '调用', `子会话${m ? ' ' + m[1].replace(/-/g, '').slice(-6) : ''} 交回结果`, { 全: full(text) }); }
}
function think(s, t, text) { const x = String(text || '').trim(); if (!x) return; const head = (x.match(/^\*\*(.+?)\*\*/) || [])[1] || x.split('\n')[0]; addEv(s, t, '想', cut(head, 160), x.length > head.length + 8 ? { 全: full(x, 1500) } : {}); }
const shellText = c => {
  const x = Array.isArray(c) ? (/^(powershell(\.exe)?|pwsh(\.exe)?|bash|sh|zsh|cmd(\.exe)?)$/i.test(String(c[0] || '').split(/[\\/]/).pop()) ? c.slice(-1)[0] : c.join(' ')) : String(c || '');
  return x.replace(/node(\.exe)?\s+"[^"]*[\\/]hub\.mjs"/gi, 'hub').replace(/node(\.exe)?\s+'[^']*[\\/]hub\.mjs'/gi, 'hub').replace(/node(\.exe)?\s+[^"'\s]*[\\/]hub\.mjs/gi, 'hub').replace(/node(\.exe)?\s+hub\.mjs/gi, 'hub').replace(/^\s*(powershell(\.exe)?|pwsh)\s+(-NoProfile\s+)?-Command\s+/i, '');
};
const parseArgs = a => { if (a && typeof a === 'object') return a; try { const j = JSON.parse(a); return j && typeof j === 'object' ? j : { _: String(a || '') }; } catch { return { _: String(a || '') }; } };

const MAKES_IMAGE = /render|capture|screenshot|snapshot|save|export|preview|viewport/i;

function addImage(s, t, p, how) {

  p = fileUri(String(p || '').trim()); if (!p || !IMAGE_RE.test(p)) return null;
  const dup = s.ev.slice(-6).find(e => e.类 === '看图' && e.图 && norm(e.图) === norm(p) && Math.abs(t - e.t) < 10e3);
  if (dup) return dup;
  s.图 = s.图.filter(x => x.path !== p); s.图.push({ t, path: p, how });
  if (s.图.length > LIVE.图) s.图.shift();
  if (path.isAbsolute(p)) mention(s, p, t);
  const e = addEv(s, t, '看图', p, { 图: p, how });
  if (e && !('快照' in e)) snap(s, e);
  return e;
}

function tool(s, t, name, args, id) {
  const n = String(name || '').toLowerCase(); const a = parseArgs(args);
  let e = null;
  if (/^(shell|shell_command|local_shell|exec_command|bash|ops_bash|powershell|pwsh|container\.exec|run_command)$/.test(n)) {
    const c = shellText(a.command ?? a.cmd ?? a._ ?? '');
    if (a.workdir || a.cwd) { s.cwd = a.workdir || a.cwd; mention(s, s.cwd, t); }
    scanHub(s, c, t); scanPaths(s, c, t);
    e = addEv(s, t, '命令', cut(c, 240), c.length > 240 ? { 全: full(c, 4000) } : {});
  } else if (n === 'update_plan' || n === 'todowrite' || n === 'todo_write') {
    const xs = Array.isArray(a.plan) ? a.plan.map(x => ({ 步: x.step || x.content || '', 状态: x.status || '' })) : Array.isArray(a.todos) ? a.todos.map(x => ({ 步: x.content || x.activeForm || '', 状态: x.status || '' })) : [];
    if (xs.length) {
      s.计划 = xs.map(x => ({ 步: cut(x.步, 120), 状态: /complete|done/i.test(x.状态) ? '完成' : /progress|doing/i.test(x.状态) ? '在做' : '没做' }));
      const doing = s.计划.find(x => x.状态 === '在做');
      e = addEv(s, t, '计划', `${s.计划.filter(x => x.状态 === '完成').length}/${s.计划.length}${doing ? `，在做：${doing.步}` : ''}${a.explanation ? `（${cut(a.explanation, 80)}）` : ''}`, { 计划: s.计划.map(x => ({ ...x })) });
    }
  } else if (n === 'view_image' || n === 'read_image' || ((n === 'read' || n === 'read_file') && IMAGE_RE.test(a.file_path || a.path || ''))) {

    const p = a.path || a.file_path || a.image_path || ''; e = addImage(s, t, p, '看');
  } else if (n === 'read' || n === 'read_file' || n === 'notebookread') {
    const p = a.file_path || a.path || ''; if (path.isAbsolute(p)) mention(s, p, t); e = addEv(s, t, '读', p);
  } else if (['apply_patch', 'edit', 'write', 'multiedit', 'notebookedit', 'str_replace_editor', 'create_file', 'write_file', 'edit_file'].includes(n)) {
    const body = String(a.input ?? a.patch ?? a._ ?? '');
    const ps = [...body.matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm)].map(m => m[1].trim());
    if (a.file_path || a.path) ps.push(a.file_path || a.path);
    for (const p of ps) if (path.isAbsolute(p)) mention(s, p, t);
    e = addEv(s, t, '改', ps.join('、') || n);
  } else if (n === 'web_fetch' || n === 'webfetch' || n === 'fetch') {
    e = addEv(s, t, '读', `网页 ${cut(a.url || a._ || '', 120)}`);
  } else if (n === 'web_search' || n === 'websearch') {
    e = addEv(s, t, '读', `搜网 ${cut(a.query || a.q || a._ || '', 100)}`);
  } else if (n === 'glob' || n === 'grep' || n === 'search') {
    e = addEv(s, t, '读', `搜 ${cut(a.pattern || a.query || '', 80)}${a.path ? ` 在 ${a.path}` : ''}`);
  } else if (['task', 'agent', 'spawn_agent', 'spawn_teammate', 'subagent', 'delegate'].includes(n)) {
    e = addEv(s, t, '调用', `派子会话${a.name ? ' ' + a.name : ''}：${cut(a.description || a.prompt || a.task || '', 120)}`);
  } else if (n === 'skill') {
    e = addEv(s, t, '读', `技能 ${a.name || a.skill || a._ || ''}`);
  } else if (n === 'exec' && typeof (a._ ?? a.input ?? a.code) === 'string') {

    const code = a._ ?? a.input ?? a.code;

    const steps = [];
    for (const m of code.matchAll(/view_image\(\s*\{[^}]*?path\s*:\s*(["'`])((?:\\.|(?!\1).)+)\1/g)) steps.push({ i: m.index, 看: unescape(m[2]) });
    for (const m of code.matchAll(/tools\.(mcp__[A-Za-z0-9_]+)\s*\(\s*(\{[^}]*\})?/g)) steps.push({ i: m.index, 调: m[1], 参: m[2] || '' });
    for (const x of steps.sort((p, q) => p.i - q.i)) {
      if (x.看) { e = addImage(s, t, x.看, '看'); continue; }
      e = addEv(s, t, '调用', x.调.replace(/^mcp__/, '').replace(/__/g, '·'));

      if (x.参 && MAKES_IMAGE.test(x.调)) for (const q of unescape(x.参).matchAll(/(["'`])((?:[A-Za-z]:[\\/]|\/)[^"'`\n]+?)\1/g)) if (IMAGE_RE.test(q[2])) addImage(s, t, q[2], '产出');
    }
    const plain = unescape(code); scanPaths(s, plain, t);

    for (const cmd of execShellCommands(code)) scanHub(s, shellText(unescape(cmd)), t);
  } else if (n) {
    const short = n.replace(/^mcp__/, '').replace(/__/g, '·');
    const lastCall = s.ev[s.ev.length - 1];
    if (lastCall && lastCall.类 === '调用' && lastCall.文.startsWith(short) && t - lastCall.t < 20e3) { if (id) s.calls.set(id, lastCall); return; }
    const keys = Object.entries(a).filter(([k, v]) => typeof v !== 'object' && String(v).length < 80).slice(0, 3).map(([k, v]) => `${k}=${v}`).join(' ');
    e = addEv(s, t, '调用', `${short}${keys ? ' ' + keys : ''}`);

    if (e && id) { s.calls.set(id, e); s.待.add(id); }
    if (MAKES_IMAGE.test(n)) for (const v of Object.values(a)) if (typeof v === 'string' && path.isAbsolute(v) && IMAGE_RE.test(v)) addImage(s, t, v, '产出');
    s.等你 = false; return;
  }
  if (e && id) { s.calls.set(id, e); s.待.add(id); if (s.待.size > 50) s.待.clear(); }
  if (s.calls.size > 400) s.calls.delete(s.calls.keys().next().value);
  s.等你 = false;
}
function result(s, id, out, isErr) {
  if (id) s.待.delete(id);
  const e = id && s.calls.get(id); if (!e) return;
  let bad = !!isErr;
  const txt = typeof out === 'string' ? out : JSON.stringify(out || '');
  try { const j = JSON.parse(txt); const code = j?.metadata?.exit_code ?? j?.exit_code; if (code != null && +code !== 0) bad = true; } catch {}
  if (/^Exit code: [1-9]/m.test(txt) || /"exit_code":\s*[1-9]/.test(txt)) bad = true;
  if (bad) e.坏 = true;
}

function usage(s, t, delta, w = s.工作包) {
  if (!(delta > 0)) return;
  s.总 += delta;
  const l = s.用[s.用.length - 1];
  if (l && l.w === w && Math.floor(l.t / MIN) === Math.floor(t / MIN)) l.n += delta;
  else { s.用.push({ t, n: delta, w }); if (s.用.length > 20000) s.用.splice(0, 5000); }
}

const fileUri = u => { const x = String(u || ''); if (!/^file:\/\//i.test(x)) return x; try { const d = decodeURIComponent(x.replace(/^file:\/\/\/?/i, '')); return /^[A-Za-z]:/.test(d) ? d.replace(/\//g, '\\') : '/' + d; } catch { return x; } };
const texts = c => (Array.isArray(c) ? c : []).map(x => x.text || '').filter(Boolean).join('\n');

function codexItem(s, t, it, started) {
  const k = it.type; const id = it.id;
  if (started) { if (k === 'CommandExecution') tool(s, t, 'exec_command', { command: it.command, cwd: fileUri(it.cwd) }, id); return; }
  if (k === 'UserMessage') { you(s, t, texts(it.content)); for (const c of it.content || []) if (/image/i.test(c.type || '') && (c.path || c.local_path)) addImage(s, t, c.path || c.local_path, '你发的'); }
  else if (k === 'AgentMessage') say(s, t, texts(it.content));
  else if (k === 'Reasoning') think(s, t, [].concat(it.summary_text || []).join('\n'));
  else if (k === 'CommandExecution') {
    if (!s.calls.has(id)) tool(s, t, 'exec_command', { command: it.command, cwd: fileUri(it.cwd) }, id);
    result(s, id, '', it.exit_code != null && +it.exit_code !== 0);
  } else if (k === 'FileChange') {
    const ps = Object.keys(it.changes || {}); for (const x of ps) if (path.isAbsolute(x)) mention(s, x, t);
    addEv(s, t, '改', ps.join('、'), it.status && it.status !== 'completed' ? { 坏: true } : {});
  } else if (k === 'McpToolCall' || k === 'McpCall') {
    tool(s, t, `${it.server || ''}__${it.tool || it.name || ''}`, it.arguments || {}, id);
    result(s, id, '', !!(it.error || it.status === 'failed'));
  } else if (k === 'ImageView' || k === 'ViewImage' || k === 'ImageViewed') addImage(s, t, it.path || '', '看');
  else if (k === 'WebSearch') addEv(s, t, '读', `搜网 ${cut(it.query || '', 100)}`);
  else if (k === 'TodoList' || k === 'PlanUpdate' || k === 'Plan') tool(s, t, 'update_plan', { plan: (it.items || it.plan || []).map(x => ({ step: x.text || x.step || '', status: x.completed ? 'completed' : x.status || '' })) }, id);
  else if (/agent/i.test(k) && k !== 'AgentMessage') addEv(s, t, '调用', `子会话：${cut(it.prompt || it.description || it.label || k, 120)}`);
}
export const READERS = {

  codex(s, o) {
    const t = Date.parse(o.timestamp) || s.最后 || Date.now(); const p = o.payload || {};
    if (o.type === 'session_meta') {
      s.id = p.id || s.id; s.开始 = Date.parse(p.timestamp) || t; if (p.cwd) { s.cwd = p.cwd; mention(s, p.cwd, t); }
      const src = p.source; if (src && typeof src === 'object' && (src.subagent || src.SubAgent)) s.子 = true;
      if (p.thread_source && p.thread_source !== 'user') s.子 = true;

      const sub = src && typeof src === 'object' ? (src.subagent || src.SubAgent) : null;
      const spawn = sub?.thread_spawn || sub?.ThreadSpawn || sub || {};
      s.会话路径 = identityText(p.agent_path || spawn.agent_path || s.会话路径);
      s.任务名 = identityText(p.task_name || p.agent_name || spawn.task_name || s.会话路径.split('/').filter(Boolean).pop() || s.任务名);
      const role = specificIdentity(p.agent_role || spawn.agent_role);
      if (role) { s.身份 = role; s.身份来源 = '会话元数据'; }
      s.父 = String(p.parent_thread_id || p.parent_session_id || p.parent_id || p.forked_from_id || (spawn && (spawn.parent_thread_id || spawn.parent_id)) || s.父 || '');
      if (p.model) s.模型 = p.model;
    } else if (o.type === 'turn_context') {
      if (p.model) s.模型 = p.model; if (p.cwd) { s.cwd = p.cwd; mention(s, p.cwd, t); }
    } else if (o.type === 'response_item') {
      if (p.type === 'message') {
        const text = (p.content || []).map(c => c.text || '').join('\n');
        if (p.role === 'user') you(s, t, text); else if (p.role === 'assistant') say(s, t, text);
      } else if (p.type === 'reasoning') think(s, t, (p.summary || []).map(z => z.text || '').join('\n'));
      else if (p.type === 'function_call' || p.type === 'custom_tool_call') tool(s, t, p.name, p.arguments ?? p.input, p.call_id);
      else if (p.type === 'local_shell_call') tool(s, t, 'local_shell', p.action || {}, p.call_id);
      else if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output') result(s, p.call_id, p.output);
    } else if (o.type === 'event_msg') {
      const k = p.type;
      if (k === 'token_count') {
        const u = p.info && p.info.total_token_usage; if (!u) return;
        const tot = +u.total_tokens || ((+u.input_tokens || 0) + (+u.output_tokens || 0));
        if (s._cum == null && s.partial) { s._cum = tot; usage(s, 0, tot, '（更早，没读）'); return; }
        usage(s, t, tot - (s._cum || 0)); s._cum = tot;
      } else if (k === 'agent_message') say(s, t, p.message);
      else if (k === 'user_message') you(s, t, p.message);
      else if (k === 'agent_reasoning') think(s, t, p.text);
      else if (k === 'task_complete' || k === 'turn_complete') { s.等你 = true; s.轮中 = false; s.待.clear(); addEv(s, t, '停', '这一轮已结束'); }
      else if (k === 'turn_aborted') { s.等你 = true; s.轮中 = false; s.待.clear(); addEv(s, t, '停', '这一轮被中断了'); }
      else if (k === 'task_started') { s.等你 = false; s.轮中 = true; }
      else if ((k === 'item_completed' || k === 'item_started') && p.item) codexItem(s, t, p.item, k === 'item_started');
      else if (k === 'view_image_tool_call') addImage(s, t, p.path, '看');
      else if (k === 'mcp_tool_call_begin' && p.invocation) tool(s, t, `${p.invocation.server}__${p.invocation.tool}`, p.invocation.arguments || {}, p.call_id);
    } else if (o.type === 'compacted') addEv(s, t, '想', '上下文压缩过（对话开头换成了摘要）');
    s.最后 = Math.max(s.最后, t);
  },

  dsh(s, o) {
    const t = +o.time || +o.createdAt || s.最后 || Date.now(); const d = o.data || {}; const k = o.type;
    if (k === 'session') { s.id = o.id || s.id; s.开始 = +o.createdAt || t; if (o.cwd) { s.cwd = o.cwd; mention(s, o.cwd, t); } if (o.origin === 'subagent' || o.parentSession || +o.delegationDepth > 0) s.子 = true; if (o.parentSession) s.父 = String(o.parentSession); }
    else if (k === 'subagent/descriptor') { if (d.agentModel) s.模型 = d.agentModel; if (d.label) s.任务名 = identityText(d.label); const role = specificIdentity(d.agentRole || d.role); if (role) { s.身份 = role; s.身份来源 = '会话元数据'; } }
    else if (k === 'request/header') { const m = d.header && d.header.config && d.header.config.model; if (m) s.模型 = m; }
    else if (k === 'request/context') { if (d.model) s.模型 = d.model; }
    else if (k === 'user/message') dshMsg(s, t, d);
    else if (k === 'agent/inbox/spliced') for (const x of d.inserted || []) dshMsg(s, t, x);
    else if (k === 'assistant/message') {
      const m = d.message || {};
      for (const c of m.content || []) { if (c.type === 'reasoning') think(s, t, c.text); else if (c.type === 'text') say(s, t, c.text); }
      const u = d.usage; if (u) usage(s, t, +u.totalTokens || ((+u.inputTokens || 0) + (+u.outputTokens || 0) + (+u.cacheReadTokens || 0) + (+u.cacheWriteTokens || 0)));
      s.等你 = false;
    } else if (k === 'tool/call') tool(s, t, d.name, d.arguments, d.callId);
    else if (k === 'tool/result') { const m = d.message || {}; result(s, m.toolCallId || (m.source || {}).callId, '', !!m.isError); }
    else if (k === 'turn/start' || k === 'step/start') { s.等你 = false; s.轮中 = true; }
    else if (k === 'turn/end') { s.等你 = true; s.轮中 = false; s.待.clear(); addEv(s, t, '停', (d.reason || {}).kind === 'completed' ? '这一轮已结束' : `这一轮停了（${(d.reason || {}).kind || '?'}）`); }
    s.最后 = Math.max(s.最后, t);
  },

  claude(s, o) {
    const t = Date.parse(o.timestamp) || s.最后 || Date.now();
    if (o.sessionId && !s.id) s.id = o.sessionId;
    if (o.cwd && o.cwd !== s.cwd) { s.cwd = o.cwd; mention(s, o.cwd, t); }
    if (o.isSidechain) s.子 = true;
    const m = o.message || {};
    if (o.type === 'user') {
      if (typeof m.content === 'string') you(s, t, m.content);
      else for (const c of m.content || []) { if (c.type === 'text') you(s, t, c.text); else if (c.type === 'tool_result') result(s, c.tool_use_id, typeof c.content === 'string' ? c.content : JSON.stringify(c.content || ''), c.is_error); }
    } else if (o.type === 'assistant') {
      if (m.model && !/synthetic/.test(m.model)) s.模型 = m.model;
      let tools = 0;
      for (const c of m.content || []) {
        if (c.type === 'text') say(s, t, c.text);
        else if (c.type === 'thinking') think(s, t, c.thinking);
        else if (c.type === 'tool_use') { tools++; tool(s, t, c.name, c.input || {}, c.id); }
      }
      const u = m.usage; const mid = m.id || o.uuid;
      if (u && mid && !s._seen.has(mid)) { s._seen.add(mid); usage(s, t, (+u.input_tokens || 0) + (+u.cache_creation_input_tokens || 0) + (+u.cache_read_input_tokens || 0) + (+u.output_tokens || 0)); if (s._seen.size > 5000) s._seen.clear(); }
      s.等你 = m.stop_reason === 'end_turn' && !tools;
    }
    s.最后 = Math.max(s.最后, t);
  },
};
export const READER_NOTE = HAS_ZSTD ? {} : { dsh: '这台电脑的 Node 太旧，读不了 DSH 的压缩记录（要 Node 22.15 以上）' };

let SNAP_DIR = ''; let lastPrune = 0;

export function setLiveSnapshots(dir) { SNAP_DIR = dir || ''; lastPrune = 0; pruneSnapshots(); }
function pruneSnapshots() {
  if (!SNAP_DIR || Date.now() - lastPrune < HOUR) return; lastPrune = Date.now();
  let ds = []; try { ds = fs.readdirSync(SNAP_DIR, { withFileTypes: true }); } catch { return; }
  for (const d of ds) { const f = path.join(SNAP_DIR, d.name); try { if (Date.now() - fs.statSync(f).mtimeMs > LIVE.快照天 * 24 * HOUR) fs.rmSync(f, { recursive: true, force: true }); } catch {} }
}
const safeName = x => String(x || '').replace(/[^\w.\-\u4e00-\u9fff]+/g, '_').slice(-80);
function snap(s, e) {
  const p = e.图; let st = null;
  try { st = fs.statSync(p); if (!st.isFile()) st = null; } catch {}

  if (e.how === '产出' && (!st || st.mtimeMs < e.t - 5e3) && Date.now() - e.t < 30 * 60e3) { e.晚拍 = true; s.晚拍 = (s.晚拍 || 0) + (e.晚拍等 ? 0 : 1); e.晚拍等 = true; return; }
  if (e.晚拍等) { delete e.晚拍; delete e.晚拍等; s.晚拍 = Math.max(0, (s.晚拍 || 1) - 1); }
  if (!st) { e.没了 = true; e.快照 = ''; return; }

  if (e.how === '产出') {
    const later = s.ev.find(x => x.n > e.n && x.图 === p);
    if ((later && st.mtimeMs > later.t + 5e3) || st.mtimeMs < e.t - 5e3) e.变过 = true;
  } else if (st.mtimeMs > e.t + 120e3) e.变过 = true;
  e.快照 = '';
  if (!SNAP_DIR || st.size > LIVE.快照大小) return;
  const key = `${p}|${st.size}|${Math.round(st.mtimeMs)}`;
  const had = s.快照.get(key); if (had) { e.快照 = had; return; }
  try {
    const dir = path.join(SNAP_DIR, safeName(s.id || path.basename(s.file))); fs.mkdirSync(dir, { recursive: true });
    const f = path.join(dir, `${e.n}-${safeName(path.basename(p))}`);
    fs.copyFileSync(p, f); e.快照 = f; s.快照.set(key, f);
    if (s.快照.size > 600) s.快照.delete(s.快照.keys().next().value);
  } catch {}
}

function settle(s) { if (s.晚拍) for (const e of s.ev) if (e.晚拍) snap(s, e); }

const SESS = new Map();
function feed(s, buf) {
  const all = s.rest.length ? Buffer.concat([s.rest, buf]) : buf;
  let start = 0;
  const R = READERS[s.读法];
  for (let i = 0; i < all.length; i++) {
    if (all[i] !== 10) continue;
    const line = all.subarray(start, i).toString('utf8').trim(); start = i + 1;
    if (!line || line[0] !== '{') continue;
    let o; try { o = JSON.parse(line); } catch { continue; }
    try { R(s, o); } catch {}
  }
  s.rest = Buffer.from(all.subarray(start));
  if (s.rest.length > 32 * 1024 * 1024) s.rest = Buffer.alloc(0);
}
function readRange(file, from, to) {
  const fd = fs.openSync(file, 'r');
  try { const len = Math.max(0, to - from); const b = Buffer.alloc(len); let got = 0; while (got < len) { const n = fs.readSync(fd, b, got, len - got, from + got); if (!n) break; got += n; } return b.subarray(0, got); }
  finally { fs.closeSync(fd); }
}

export function zstdFrames(b) {
  const out = []; let i = 0;
  while (i + 4 <= b.length) {
    const magic = b.readUInt32LE(i);
    if ((magic & 0xFFFFFFF0) === 0x184D2A50) { if (i + 8 > b.length) break; const n = b.readUInt32LE(i + 4); if (i + 8 + n > b.length) break; i += 8 + n; continue; }
    if (magic !== 0xFD2FB528) return { frames: out, used: b.length, bad: true };
    let j = i + 4; if (j >= b.length) break;
    const fhd = b[j++]; const fcs = fhd >> 6, single = (fhd >> 5) & 1, cks = (fhd >> 2) & 1, did = fhd & 3;
    if (!single) j++; j += [0, 1, 2, 4][did]; j += [single ? 1 : 0, 2, 4, 8][fcs];
    let done = false;
    while (j + 3 <= b.length) {
      const h = b[j] | (b[j + 1] << 8) | (b[j + 2] << 16); j += 3;
      j += ((h >> 1) & 3) === 1 ? 1 : h >>> 3;
      if (h & 1) { done = true; break; }
    }
    if (!done) break;
    if (cks) j += 4;
    if (j > b.length) break;
    out.push(b.subarray(i, j)); i = j;
  }
  return { frames: out, used: i };
}
function readNew(s, file, from, to) {
  const raw = readRange(file, from, to);
  if (!s.zstd) return raw;
  if (!HAS_ZSTD) return Buffer.alloc(0);
  const all = s.zrest && s.zrest.length ? Buffer.concat([s.zrest, raw]) : raw;
  const r = zstdFrames(all); s.zrest = Buffer.from(all.subarray(r.used));
  const outs = []; for (const fr of r.frames) { try { outs.push(zlib.zstdDecompressSync(fr)); } catch {} }
  return Buffer.concat(outs);
}
function pump(f, src) {
  let s = SESS.get(f.file);
  if (s && f.size < s.off) { SESS.delete(f.file); s = null; }
  if (!s) {
    s = newSession(f.file, src); SESS.set(f.file, s);
    s.zstd = /\.zstd?$/i.test(f.file);
    if (f.size > LIVE.大文件 && !s.zstd) {

      s.partial = true;
      const head = readRange(f.file, 0, Math.min(65536, f.size)); const nl = head.indexOf(10);
      if (nl > 0) feed(s, head.subarray(0, nl + 1));

      const probe = readRange(f.file, 0, Math.min((s.子 ? 16 * 1024 : 512) * 1024, f.size)).toString('utf8').split('\n'); probe.pop();
      for (const line of probe) { if (s.子 && !/claim\s+W\d+/.test(line)) continue; try {
        const row = JSON.parse(line), p = row.payload || {}, t = Date.parse(row.timestamp) || 0;
        if (row.type === 'response_item' && ['function_call', 'custom_tool_call'].includes(p.type)) {
          const a = parseArgs(p.arguments ?? p.input), raw = a._ ?? a.input ?? a.code;
          if (p.name === 'exec' && typeof raw === 'string') for (const cmd of execShellCommands(raw)) scanHub(s, shellText(unescape(cmd)), t);
          else if (/^(exec_command|shell|shell_command|powershell|pwsh|bash)$/.test(p.name)) scanHub(s, shellText(a.command ?? a.cmd ?? ''), t);
        } else if (p.item?.type === 'CommandExecution') scanHub(s, shellText(p.item.command), t);
      } catch {} }

      const tail = readRange(f.file, f.size - LIVE.尾巴, f.size); const k = tail.indexOf(10);
      s.rest = Buffer.alloc(0); feed(s, tail.subarray(k + 1)); s.off = f.size;
    }
  }
  if (f.size > s.off) { feed(s, readNew(s, f.file, s.off, f.size)); s.off = f.size; }
  s.size = f.size; s.最后 = Math.max(s.最后, f.mtime);
  if (!s.开始) s.开始 = s.ev[0]?.t || f.mtime;
  if (!s.id) s.id = (s.zstd || /^session\./.test(path.basename(f.file)) ? path.basename(path.dirname(f.file)) : path.basename(f.file).replace(/\.jsonl$/i, '')).slice(-36);
  return s;
}
let lastPump = 0; let lastList = 0; let listCache = [];

export function pumpAll({ force = false } = {}) {
  const t = Date.now();
  if (!force && t - lastPump < 1000) return;
  lastPump = t;
  const since = t - LIVE.窗口;
  if (force || t - lastList > 15000) {
    listCache = [];
    for (const src of liveSources()) if (READERS[src.读法]) for (const f of recentFiles(src, since)) listCache.push({ ...f, src });
    lastList = t;
    const keep = new Set(listCache.map(x => x.file)); for (const k of SESS.keys()) if (!keep.has(k)) SESS.delete(k);
  }
  for (const f of listCache) {
    try { const st = fs.statSync(f.file); f.size = st.size; f.mtime = st.mtimeMs; pump(f, f.src); } catch {}
  }
  for (const s of SESS.values()) if (s.晚拍) settle(s);
  pruneSnapshots();
}
export function resetLive() { SESS.clear(); lastPump = 0; lastList = 0; listCache = []; projCache = { t: 0, list: [] }; }

let projCache = { t: 0, list: [] };
function projects() {
  if (Date.now() - projCache.t < 30000) return projCache.list;
  let ps = [];
  try { const r = listProjects({ includeSample: false }); ps = [...(r.projects || []), ...(r.library ? [r.library] : [])]; } catch {}
  const list = [];
  for (const x of ps) if (x.root) list.push({ root: norm(x.root), names: [norm(x.folder || path.basename(x.root)), norm(x.name)].filter(Boolean) });
  projCache = { t: Date.now(), list: [...new Map(list.map(x => [x.root, x])).values()] };
  return projCache.list;
}
const keyHits = (k, pr) => k === pr.root || k.startsWith(pr.root + '/') || (k.startsWith('name:') && pr.names.includes(k.slice(5)));

function sessionProject(s, extra = [], depth = 0) {
  const base = projects(); const list = [...base, ...extra.filter(e => !base.some(x => x.root === e.root))];
  let best = null, bt = -1;
  for (const [k, t] of s.提到) for (const pr of list) if (keyHits(k, pr) && t > bt) { best = pr; bt = t; }
  if (best) return best.root;

  const up = parentOf(s); return up && depth < 4 ? sessionProject(up, extra, depth + 1) : '';
}
const parentOf = s => (s.父 ? [...SESS.values()].find(x => x.id === s.父 && x !== s) || null : null);

function attribute(s, list) {
  const hops = s.跳.map(h => ({ t: h.t, pr: list.find(pr => keyHits(h.k, pr)) })).filter(h => h.pr);

  const up = !hops.length ? parentOf(s) : null; const inh = up ? { root: sessionProject(up, list), w: up.工作包 } : null;
  const out = new Map(); let i = -1;
  for (const u of s.用) {
    while (i + 1 < hops.length && hops[i + 1].t <= u.t) i++;
    const root = u.w === '（更早，没读）' ? '?' : i >= 0 ? hops[i].pr.root : inh ? inh.root : '';
    const m = out.get(root) || {}; const w = u.w || (inh && inh.w) || '没挂工作包'; m[w] = (m[w] || 0) + u.n; out.set(root, m);
  }
  return out;
}

function status(s, t) {
  if (s.等你) return '等你回话';
  const idle = t - s.最后;
  if ((s.轮中 || s.待.size) && idle < LIVE.轮中) return '在干活';
  const last = s.ev[s.ev.length - 1];
  if (idle < LIVE.在干活) return last && last.类 === '说' && idle > 20000 ? '等你回话' : '在干活';
  return '没动静了';
}

function shortRoot(text, root, name) {
  if (!root) return text;
  const parts = root.split('/').filter(Boolean).map(x => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  try { return String(text).replace(new RegExp((root.startsWith('/') ? '[\\\\/]' : '') + parts.join('[\\\\/]+'), 'gi'), `‹${name}›`); } catch { return text; }
}
function card(s, pr, t, list) {
  const tok = {}; let mine = 0;
  for (const [root, m] of attribute(s, list)) for (const [w, v] of Object.entries(m)) {
    const here = !!pr.root && root === pr.root; const label = root === '?' ? '更早的（没读）' : here ? w : root ? '别的项目' : '不在项目里';
    tok[label] = (tok[label] || 0) + v; if (here) mine += v;
  }
  const name = pr.folder || (pr.root ? path.posix.basename(pr.root) : '');
  return {
    id: s.id, 短号: String(s.id).replace(/-/g, '').slice(-6), agent: s.agent, 模型: s.模型, 子: s.子, 父: s.父 || '', 角色: s.角色, 身份: s.身份, 身份来源: s.身份来源, 任务名: s.任务名, 会话路径: s.会话路径, 工作包: s.工作包, 最新: s.seq,
    状态: status(s, t), 开始: s.开始, 最后: s.最后, 计划: s.计划, 说: s.说,
    动作: s.ev.slice(-30).reverse().map(e => ({ t: e.t, 类: e.类, 文: pr.root ? shortRoot(e.文, pr.root, name) : e.文, 坏: !!e.坏, ...(e.图 ? { 图: e.图 } : {}) })),
    图: s.图.slice(-8).reverse().map(x => ({ t: x.t, path: x.path, how: x.how, 有: (() => { try { return fs.statSync(x.path).isFile(); } catch { return false; } })() })),
    用量: { 总: s.总, 本项目: mine, 分: tok }, 记录: s.file, 只读了最后一段: s.partial,
  };
}

export function liveView(p, { t = Date.now(), files = true } = {}) {
  pumpAll();
  if(p.scope) return scopedView(p,t);
  const pr = { root: norm(p.root), names: [norm(path.basename(p.root))], folder: path.basename(p.root) };
  try { const n = readProjectCard(p).fields.名称; if (n) pr.names.push(norm(n)); } catch {}
  const list = [...projects().filter(x => x.root !== pr.root), pr];
  const links = sessionLinks(p, [...SESS.values()]);
  const excluded=membership([...SESS.values()]);
  const mine = [...SESS.values()].filter(s => !excluded.has(s.id) && (s.最后 >= t - LIVE.窗口 || registeredCoordinator(links, s.id)) && (registeredCoordinator(links, s.id) || sessionProject(s, [pr]) === pr.root || receiptCurrent(s, links.get(s.id) || [], s.轮中 || s.待.size > 0)));
  saveUsage(p, mine, pr, list);
  const cards = mine.sort((a, b) => b.最后 - a.最后).map(s => linkSession(card(s, pr, t, list), links, p, { running: s.轮中 || s.待.size > 0 }));
  const live = c => t - c.最后 < LIVE.显示 || c.状态 !== '没动静了';
  const srcs = liveSources().map(x => ({ agent: x.agent, 位置: x.位置, 有: fs.existsSync(x.位置), 会读: !!READERS[x.读法] && !READER_NOTE[x.读法], 说明: READER_NOTE[x.读法] || '' }));
  return { 时间: t, 会话: cards.filter(c => !c.任务完成 && live(c)), 已完成: cards.filter(c => c.任务完成), 早些时候: cards.filter(c => !c.任务完成 && !live(c)).map(c => ({ id: c.id, 短号: c.短号, agent: c.agent, 工作包: c.工作包, 最后: c.最后, 说: c.说 })), 来源: srcs, 文件: files ? recentChanges(p, cards, t) : null };
}
function scopedView(p,t) {
  const links=scopeLinks(p.scope), ss=[...SESS.values()], owners=membership(ss), mapped=new Set();
  const cards=ss.filter(s=>owners.get(s.id)===p.scope).map(s=>{
    mapped.add(s.id);
    return linkSession(card(s,{root:'',names:[]},t,[]),links,p,{running:s.轮中||s.待.size>0});
  });
  for(const [id,tasks] of links) if(!mapped.has(id)){
    const x=tasks.at(-1);
    cards.push(linkSession({id,短号:id.slice(-6),父:x.父会话,子:!!x.父会话,模型:'',agent:x.身份[0]?.includes('二审')||x.身份[0]==='台账更新建议员'?'Codex':'DSH',角色:x.角色,身份:x.身份[0],最后:x.时间,状态:x.状态,动作:[],图:[],用量:{总:0,分:{}},记录:''},links,p));
  }
  cards.sort((a,b)=>b.最后-a.最后);
  return {时间:t,会话:cards.filter(c=>!c.任务完成),已完成:cards.filter(c=>c.任务完成),早些时候:[],来源:[],文件:null};
}
export function liveCount(p) { try { return liveView(p, { files: false }).会话.filter(c => ['在干活', '待中台接续'].includes(c.状态)).length; } catch { return 0; } }

function sessionOf(p, sid) {
  pumpAll();
  const ss=[...SESS.values()],owner=membership(ss).get(sid);
  if(p.scope || owner) return {pr:{root:'',folder:''},s:p.scope && owner===p.scope ? ss.find(x=>x.id===sid) : null};
  const pr = { root: norm(p.root), names: [norm(path.basename(p.root))], folder: path.basename(p.root) };
  try { const n = readProjectCard(p).fields.名称; if (n) pr.names.push(norm(n)); } catch {}
  const links = sessionLinks(p, [...SESS.values()]);
  return { pr, s: [...SESS.values()].find(x => x.id === sid && (registeredCoordinator(links, x.id) || sessionProject(x, [pr]) === pr.root || receiptCurrent(x, links.get(x.id) || [], x.轮中 || x.待.size > 0))) || null };
}
const isFile = f => { try { return fs.statSync(f).isFile(); } catch { return false; } };

export function liveImage(p, sid, file, n = 0) {
  const { s } = sessionOf(p, sid); if (!s) return '';
  if (n) {
    const e = s.ev.find(x => x.n === +n && x.图); if (!e || e.晚拍) return '';
    if (e.快照 && isFile(e.快照)) return e.快照;
    return IMAGE_RE.test(e.图) && path.isAbsolute(e.图) && isFile(e.图) ? e.图 : '';
  }
  if (!s.图.some(x => x.path === file) || !IMAGE_RE.test(file) || !path.isAbsolute(file)) return '';
  return isFile(file) ? file : '';
}

export function liveStream(p, sid, { after = 0, limit = 400, also = [] } = {}) {
  const { pr, s } = sessionOf(p, sid);
  if (!s && p.scope && scopeLinks(p.scope).has(sid)) return {id:sid,最新:0,事件:[],更新:[],状态:'仅有回执，暂无可读现场记录'};
  if (!s) throw new Error('这个会话不在这个项目上了（或者已经超过 24 小时）');
  settle(s);
  const name = pr.folder;
  const evs = s.ev.filter(e => e.n > +after);
  const out = evs.slice(0, +after ? limit : evs.length).slice(+after ? 0 : -limit);
  const sh = x => (x ? shortRoot(x, pr.root, name) : x);
  const fmt = e => ({ n: e.n, t: e.t, 类: e.类, 文: sh(e.文), ...(e.全 ? { 全: sh(e.全) } : {}), ...(e.坏 ? { 坏: true } : {}), ...(e.谁 ? { 谁: e.谁 } : {}),
    ...(e.图 ? { 图: e.图, how: e.how || '看', 有快照: !!(e.快照 && isFile(e.快照)), 变过: !!e.变过, 没了: !!e.没了, ...(e.晚拍 ? { 等图: true } : {}) } : {}), ...(e.计划 ? { 计划: e.计划 } : {}) });
  const linked = linkSession({ id: s.id, 子: s.子, 最后: s.最后, 状态: status(s, Date.now()), 工作包: s.工作包, 角色: s.角色 }, (p.scope?scopeLinks(p.scope):sessionLinks(p, [...SESS.values()])), p, { running: s.轮中 || s.待.size > 0 });
  const want = new Set((Array.isArray(also) ? also : []).slice(0, 100).map(Number));
  return {
    id: s.id, 最新: s.seq, 更多: +after > 0 && evs.length > out.length, 前面省略: !+after && evs.length > out.length ? evs.length - out.length : 0,
    状态: linked.状态, 工作包: linked.工作包, 角色: linked.角色, 模型: s.模型,
    事件: out.map(fmt), 更新: want.size ? s.ev.filter(e => want.has(e.n) && e.n <= +after && !e.晚拍).map(fmt) : [],
  };
}

const NOISE_ROLES = new Set(['审批复核', '台账自检', '周期审核调度', '台账更新建议员', '专家自检调度员', '专家自检二审员', '专家自检审理员', '调配专家调度员', '调配专家二审员', '调配专家审理员', '到货调度']);
export const isAuditNoise = s => NOISE_ROLES.has(s.角色) || s.模型 === 'codex-auto-review';

export const HUB_CMD = /(^|[\s;&|(`'"\\/])hub(?:\.mjs|\.cmd)?['"`]?\s/;

export function hqSessionRounds(p, since = 0) {
  pumpAll();
  const pr = { root: norm(p.root), names: [norm(path.basename(p.root))], folder: path.basename(p.root) };
  try { const n = readProjectCard(p).fields.名称; if (n) pr.names.push(norm(n)); } catch {}
  const hq = [...SESS.values()].filter(s => s.角色 === '中台' && s.最后 >= since && sessionProject(s, [pr]) === pr.root).sort((a, b) => b.最后 - a.最后)[0];
  if (!hq) return null;
  return { 轮: (hq.你时 || []).filter(t => t >= since).length, 会话: hq.id || path.basename(hq.file), agent: hq.agent, 最后: hq.最后, 部分: !!hq.partial };
}
export function auditTraces(p, { from = 0, to = Date.now(), max = 12 } = {}) {
  pumpAll();
  const pr = { root: norm(p.root), names: [norm(path.basename(p.root))], folder: path.basename(p.root) };
  try { const n = readProjectCard(p).fields.名称; if (n) pr.names.push(norm(n)); } catch {}
  const sh = x => shortRoot(x, pr.root, pr.folder);
  const excluded=membership([...SESS.values()]);
  const inWin = [...SESS.values()].filter(s => !excluded.has(s.id) && s.最后 >= from && (s.开始 || s.最后) <= to && sessionProject(s, [pr]) === pr.root);

  const mine = inWin.filter(s => !isAuditNoise(s)).sort((a, b) => (a.开始 || a.最后) - (b.开始 || b.最后));
  const isHub = e => e.类 === '命令' && HUB_CMD.test(e.文);
  return {
    读到: mine.length, 不计: inWin.length - mine.length,
    会话: mine.slice(-max).map(s => {
      const ev = s.ev.filter(e => e.t >= from && e.t <= to);
      const pick = (f, n, c = 140) => ev.filter(f).slice(-n).map(e => ({ t: e.t, 文: cut(sh(e.文), c), ...(e.坏 ? { 坏: true } : {}), ...(e.谁 ? { 谁: e.谁 } : {}) }));
      const 数 = {}; for (const e of ev) 数[e.类] = (数[e.类] || 0) + 1;
      return {
        id: s.id, 短号: String(s.id).replace(/-/g, '').slice(-6), agent: s.agent, 模型: s.模型, 角色: s.角色, 工作包: s.工作包, 子: s.子, 开始: s.开始, 最后: s.最后, 只读了最后一段: s.partial,
        数, 你: pick(e => e.类 === '你', 12, 200), hub: pick(isHub, 25), 坏: pick(e => e.坏 && !isHub(e), 8), 读台账: pick(e => e.类 === '读' && /[\\/]_hub[\\/]/.test(e.文), 10),
        改: pick(e => e.类 === '改', 12), 读: pick(e => e.类 === '读' && !/[\\/]_hub[\\/]/.test(e.文), 8), 调用: pick(e => e.类 === '调用', 10),
      };
    }),
  };
}

export function allSessions() {
  pumpAll();
  const t = Date.now(); const list = projects();
  return [...SESS.values()].map(s => ({ ...card(s, { root: sessionProject(s) || '', names: [] }, t, list), 项目: sessionProject(s), 提到: [...s.提到.keys()].slice(-12) }));
}

const usageFile = p => path.join(p.hub, '现场', '用量.json');
const savedAt = new Map();
function saveUsage(p, ss, pr, list) {
  if (!ss.length) return;
  const f = usageFile(p);
  const cur = readJSON(f, null) || { 说明: '各会话在这个项目上用的 token，按工作包分（现场面板读本机会话记录算的，工具维护）', 会话: {} };
  let changed = false;
  for (const s of ss) {
    const 按包 = { ...(attribute(s, list).get(pr.root) || {}) }; const 总 = Object.values(按包).reduce((a, b) => a + b, 0);
    if (!总) continue;
    const row = { agent: s.agent, 模型: s.模型, 开始: s.开始 ? nowStr(new Date(s.开始)) : '', 最后: nowStr(new Date(s.最后)), 总, 按包, ...(s.partial ? { 只读了最后一段: true } : {}) };
    if (JSON.stringify(cur.会话[s.id]) !== JSON.stringify(row)) { cur.会话[s.id] = row; changed = true; }
  }
  if (changed && Date.now() - (savedAt.get(p.root) || 0) > 30000) { try { ensureDir(path.dirname(f)); writeJSON(f, cur); savedAt.set(p.root, Date.now()); } catch {} }
}

export function usageByPack(p) {
  const d = readJSON(usageFile(p), null); const out = {};
  for (const r of Object.values((d && d.会话) || {})) for (const [w, v] of Object.entries(r.按包 || {})) out[w] = (out[w] || 0) + v;
  return out;
}
export const fmtTok = n => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}K` : String(n || 0));

const WATCH = new Map();
function ignorer() { const pats = (config().扫描忽略 || []).map(globToRe); return name => pats.some(re => re.test(name)); }
function watch(p) {
  let x = WATCH.get(p.root);
  if (x) { x.last = Date.now(); return x; }
  x = { ev: [], last: Date.now(), 起: Date.now(), w: null, 不行: '' };
  const ign = ignorer();
  try {
    x.w = fs.watch(p.root, { recursive: true }, (type, name) => {
      if (!name) return; const r = String(name).replace(/\\/g, '/');
      if (r.split('/').some(seg => ign(seg))) return;
      try { if (!fs.statSync(path.join(p.root, r)).isFile()) return; } catch {}
      x.ev = x.ev.filter(e => e.rel !== r); x.ev.push({ rel: r, t: Date.now() });
      if (x.ev.length > 200) x.ev.shift();
    });
    x.w.on('error', () => {}); if (x.w.unref) x.w.unref();
  } catch (e) { x.不行 = e.message; }
  WATCH.set(p.root, x);
  return x;
}

export function sweepWatchers(all = false) { for (const [k, x] of WATCH) if (all || Date.now() - x.last > 2 * MIN) { try { x.w && x.w.close(); } catch {} WATCH.delete(k); } }
function recentChanges(p, cards, t) {
  const x = watch(p); sweepWatchers();
  const evs = x.ev.filter(e => t - e.t < 10 * MIN).slice(-40).reverse();
  return { 起: x.起, 不行: x.不行, 列表: evs.map(e => {
    const base = path.posix.basename(e.rel).toLowerCase();
    const who = cards.filter(c => (c.动作 || []).some(a => Math.abs(a.t - e.t) < 2 * MIN && String(a.文).toLowerCase().includes(base))).map(c => `${c.agent}·${c.短号}`);
    return { rel: e.rel, t: e.t, 谁: who };
  }) };
}

const ago = (t, n) => { const s = Math.max(0, Math.round((n - t) / 1000)); return s < 60 ? `${s} 秒前` : s < 3600 ? `${Math.round(s / 60)} 分钟前` : `${(s / 3600).toFixed(1)} 小时前`; };
export function liveText(v) {
  const out = [];
  if (!v.会话.length) out.push('现在没有会话在这个项目上干活。');
  for (const c of v.会话) {
    out.push(`## ${c.agent}·${c.短号}${c.子 ? '（子会话）' : ''}｜${c.状态}｜${c.工作包 ? '工作包 ' + c.工作包 : '没挂工作包'}${c.角色 ? '｜' + c.角色 : ''}｜${c.模型 || '模型不明'}｜最后动静 ${ago(c.最后, v.时间)}`);
    if (c.计划.length) out.push(`计划：${c.计划.map(x => `${x.状态 === '完成' ? '✓' : x.状态 === '在做' ? '▶' : '·'}${x.步}`).join('｜')}`);
    if (c.说) out.push(`它说：${cut(c.说.文, 200)}`);
    if (c.图.length) out.push(`在看的图：${c.图.slice(0, 4).map(x => x.path).join('、')}`);
    for (const a of c.动作.slice(0, 8)) out.push(`- ${new Date(a.t).toTimeString().slice(0, 8)} ${a.类}${a.坏 ? '✗' : ''} ${cut(a.文, 160)}`);
    out.push(`用量：本项目 ${fmtTok(c.用量.本项目)} token（${Object.entries(c.用量.分).map(([k, n]) => `${k} ${fmtTok(n)}`).join('、')}）`);
  }
  if (v.已完成?.length) out.push(`已完成的一次性任务 ${v.已完成.length} 个（结果已交回，不需逐个回复）：${v.已完成.map(c => `${c.agent}·${c.短号} ${c.关联任务.map(t => `${t.类型} ${t.关联}${t.工作包 ? ' / ' + t.工作包 : ''}`).join('、')}`).join('；')}`);
  const cant = v.来源.filter(s => s.有 && !s.会读); if (cant.length) out.push(`（${cant.map(s => `${s.agent}：${s.说明 || '还不会读'}`).join('；')}）`);
  return out.join('\n');
}
