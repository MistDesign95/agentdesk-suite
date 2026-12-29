import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { pitLines, projectPits } from './pits.mjs';
import {
  UUID_RE, CODEX_MODEL_PRESETS, createCodexThreadOnly, queueCodexMessage, launchCodexWakeUri,
  renameCodexThread, archiveCodexThread, readLatestTurnInputTokens, listCodexModels,
} from '../adapters/codex-seat.mjs';
import {
  ANTIGRAVITY_MODEL_CATALOG, resolveAntigravityModel,
} from '../adapters/antigravity-seat.mjs';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { pipeline } from 'node:stream/promises';
import { spawn } from 'node:child_process';

const { DatabaseSync } = await import('node:sqlite');

export const fmtS = n => 'S' + String(n).padStart(2, '0');
export const fmtM = n => 'M' + n;
export const fmtT = n => 'T' + n;
export const fmtF = n => 'F' + n;
export const fmtC = n => 'C' + n;

const userLike = s => s === 'user' || String(s || '').startsWith('test:');
const whoLabel = s => s === 'user' ? '用户' : String(s || '').startsWith('test:') ? `测试口（${String(s).slice(5)} 代发，不是用户本人）` : s;
const num = (s, p) => { const m = new RegExp('^' + p + '0*(\\d+)$', 'i').exec(String(s ?? '').trim()); return m ? Number(m[1]) : NaN; };
export const parseS = s => num(s, 'S');
export const parseT = s => num(s, 'T');
export const parseF = s => num(s, 'F');
export const parseM = s => num(s, 'M');
const NAME_RE = /^[a-z][a-z0-9_-]{1,23}$/;
const now = () => Date.now();

const MIME = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', bmp: 'image/bmp', avif: 'image/avif',
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', m4v: 'video/mp4', mkv: 'video/x-matroska', avi: 'video/x-msvideo',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4', flac: 'audio/flac',
  pdf: 'application/pdf', md: 'text/markdown', txt: 'text/plain', log: 'text/plain', json: 'application/json', csv: 'text/csv',
  js: 'text/plain', mjs: 'text/plain', ts: 'text/plain', py: 'text/plain', ps1: 'text/plain', html: 'text/plain', css: 'text/plain', xml: 'text/plain', yaml: 'text/plain', yml: 'text/plain', toml: 'text/plain', jsx: 'text/plain', bat: 'text/plain',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  doc: 'application/msword', xls: 'application/vnd.ms-excel', ppt: 'application/vnd.ms-powerpoint',
};
export const mimeOf = name => MIME[path.extname(name).slice(1).toLowerCase()] || 'application/octet-stream';
const safeName = n => (String(n || 'file').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/^\.+/, '').slice(-120) || 'file');

export async function openStore({ dataDir, config }) {
  const C = { bigFileMB: 500, staleMin: 20, stuckMin: 10, undeliveredSec: 15, readSinceKB: 12, refKB: 1.5,
    autoBurstMax: 10, autoBurstWinMin: 10, autoFanoutMax: 6, ...config };

  // 已授权唤醒现有会话并不代表同意建窗、读用量、改名或归档。
  const codexSeats = C.enableCodexWake === true && C.enableCodexSeats === true;
  const antigravitySeats = C.enableAntigravitySeats === true;
  function requireAntigravitySeats() {
    if (!antigravitySeats) throw Object.assign(new Error('席位管家未启用，请先在配置中启用 enableAntigravitySeats'), { status: 403 });
  }
  const defaultFilesDir = path.join(dataDir, 'files');
  const filesDir = path.resolve(config.toolDir || dataDir, process.env.AGENT_DESK_FILES || C.filesDir || defaultFilesDir);
  fs.mkdirSync(filesDir, { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'agents'), { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'snapshots'), { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, 'desk.db'));
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
  CREATE TABLE IF NOT EXISTS groups(id INTEGER PRIMARY KEY, name TEXT NOT NULL, category TEXT DEFAULT '', project TEXT DEFAULT '', notice TEXT DEFAULT '',
    pinned INTEGER DEFAULT 0, archived INTEGER DEFAULT 0, created INTEGER, updated INTEGER);
  CREATE TABLE IF NOT EXISTS members(gid INTEGER, agent TEXT, added INTEGER, client TEXT DEFAULT '', title TEXT DEFAULT '', joined INTEGER, last_seen INTEGER,
    PRIMARY KEY(gid, agent));
  CREATE TABLE IF NOT EXISTS messages(id INTEGER PRIMARY KEY, gid INTEGER, sender TEXT, text TEXT, kind TEXT DEFAULT 'chat', refs TEXT DEFAULT '[]', files TEXT DEFAULT '[]',
    reply_to INTEGER, task INTEGER, ts INTEGER);
  CREATE INDEX IF NOT EXISTS messages_gid ON messages(gid, id);
  CREATE TABLE IF NOT EXISTS tasks(id INTEGER PRIMARY KEY, gid INTEGER, agent TEXT, msg INTEGER, by TEXT, status TEXT, read_all INTEGER DEFAULT 0,
    created INTEGER, updated INTEGER, reply INTEGER);
  CREATE TABLE IF NOT EXISTS files(id INTEGER PRIMARY KEY, name TEXT, path TEXT, sha TEXT, size INTEGER, mime TEXT, copied INTEGER, gid INTEGER, msg INTEGER, uploader TEXT, ts INTEGER);
  CREATE INDEX IF NOT EXISTS files_sha ON files(sha);
  CREATE TABLE IF NOT EXISTS cursors(gid INTEGER, agent TEXT, last INTEGER, PRIMARY KEY(gid, agent));
  CREATE TABLE IF NOT EXISTS inbox(id INTEGER PRIMARY KEY, kind TEXT, gid INTEGER, agent TEXT, task INTEGER, msg INTEGER, text TEXT, data TEXT DEFAULT '{}', ts INTEGER, done INTEGER DEFAULT 0);
  CREATE TABLE IF NOT EXISTS chains(id INTEGER PRIMARY KEY, gid INTEGER, root_task INTEGER, opener TEXT, cap INTEGER, rounds INTEGER DEFAULT 0,
    status TEXT DEFAULT 'open', created INTEGER, updated INTEGER);
  `);

  const addCol = (table, col, def) => { if (db.prepare(`PRAGMA table_info(${table})`).all().some(c => c.name === col)) return false; db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`); return true; };
  addCol('tasks', 'chain', 'INTEGER DEFAULT 0');
  addCol('files', 'mtime', 'INTEGER');
  addCol('tasks', 'kind', "TEXT DEFAULT 'user'");
  addCol('tasks', 'from_agent', 'TEXT');
  addCol('tasks', 'auto', 'INTEGER DEFAULT 0');
  addCol('tasks', 'ask_task', 'INTEGER');
  addCol('tasks', 'dedup', 'TEXT');
  addCol('tasks', 'claimed_at', 'INTEGER DEFAULT NULL'); // 首次被 readTask 领取的时间（迟到回执不以交单时间覆写领单时间）
  addCol('groups', 'auto_cap', 'INTEGER DEFAULT 0');
  addCol('groups', 'hub_feed', 'INTEGER DEFAULT 1');
  addCol('messages', 'hub_card', 'TEXT');
  addCol('messages', 'hub_project', 'TEXT');
  addCol('messages', 'hub_before', 'TEXT');
  addCol('messages', 'hub_preview', 'INTEGER DEFAULT 0');
  addCol('messages', 'hub_revision', 'INTEGER DEFAULT 0');
  addCol('messages', 'client_tag', "TEXT DEFAULT ''");
  addCol('messages', 'client_card', "TEXT DEFAULT ''");
  addCol('messages', 'edited', 'INTEGER DEFAULT NULL');
  addCol('messages', 'recalled', 'INTEGER DEFAULT NULL');
  addCol('messages', 'card', "TEXT DEFAULT ''");
  addCol('messages', 'hub_quiet', 'INTEGER DEFAULT 0');
  addCol('messages', 'hub_key', 'INTEGER DEFAULT 0');
  db.exec(`CREATE INDEX IF NOT EXISTS messages_hub ON messages(gid,hub_project,hub_card,id) WHERE kind='hub';
    CREATE TABLE IF NOT EXISTS hub_reads(gid INTEGER, agent TEXT, msg INTEGER, revision INTEGER, PRIMARY KEY(gid,agent,msg))`);

  addCol('inbox', 'outcome', 'TEXT');
  db.exec('CREATE TABLE IF NOT EXISTS inbox_ignored(key TEXT PRIMARY KEY, outcome TEXT, ts INTEGER)');

  db.exec(`CREATE TABLE IF NOT EXISTS todos(id INTEGER PRIMARY KEY, gid INTEGER NOT NULL, text TEXT NOT NULL, due TEXT DEFAULT '', done INTEGER DEFAULT 0,
    by TEXT DEFAULT 'user', created INTEGER, updated INTEGER, done_at INTEGER)`);
  addCol('todos', 'parent', 'INTEGER DEFAULT NULL');
  addCol('members', 'role', "TEXT DEFAULT ''");
  addCol('members', 'duty', "TEXT DEFAULT ''");
  addCol('members', 'model', "TEXT DEFAULT ''");
  addCol('members', 'reasoning_effort', "TEXT DEFAULT ''"); // 思考强度（Codex: low/medium/high/xhigh/max/ultra/persistent；Antigravity: low/medium/high/xhigh）
  addCol('members', 'perms', "TEXT DEFAULT '{}'");
  addCol('members', 'team', "TEXT DEFAULT ''");

  db.exec(`CREATE TABLE IF NOT EXISTS discussions(id INTEGER PRIMARY KEY, gid INTEGER, msg INTEGER, closer TEXT, seats TEXT DEFAULT '[]',
      status TEXT DEFAULT 'collecting', summary_task INTEGER, summary_msg INTEGER, stale INTEGER DEFAULT 0, created INTEGER, updated INTEGER);
    CREATE TABLE IF NOT EXISTS disc_conclusions(id INTEGER PRIMARY KEY, did INTEGER, agent TEXT, msg INTEGER, ts INTEGER);
    CREATE TABLE IF NOT EXISTS recurrings(id INTEGER PRIMARY KEY, gid INTEGER, name TEXT, text TEXT, runner TEXT, reviewer TEXT, every_days INTEGER DEFAULT 30,
      last_run INTEGER, reminded INTEGER DEFAULT 0, created INTEGER)`);
  addCol('tasks', 'disc', 'INTEGER DEFAULT 0');
  addCol('members', 'epoch', 'INTEGER DEFAULT 0');
  addCol('members', 'session', "TEXT DEFAULT ''");
  addCol('members', 'open_link', "TEXT DEFAULT ''");    // 席位级直达链接（如 codex://threads/<UUID>），不污染全局 agents/*.json
  addCol('members', 'last_rotate_ts', 'INTEGER DEFAULT 0'); // 最近一次自动/手动建窗接班时间（冷却期熔断用）
  addCol('members', 'last_rotate_fail_ts', 'INTEGER DEFAULT 0'); // 最近一次自动换班明确失败时间（退避防循环造孤儿会话）
  addCol('members', 'member_ver', 'INTEGER DEFAULT 0'); // 席位实例单调版本号（区分移出后再加同名成员）
  // 旧库允许重复绑定。保留原记录，禁止向冲突会话自动投递，改绑后下次启动再建唯一索引。
  const hasLegacyClashes = !!db.prepare("SELECT 1 FROM members WHERE COALESCE(session,'')<>'' GROUP BY lower(session) HAVING COUNT(*)>1 LIMIT 1").get();
  if (!hasLegacyClashes) db.exec("CREATE UNIQUE INDEX IF NOT EXISTS members_session_unique ON members(lower(session)) WHERE COALESCE(session,'')<>''");
  const sharedSession = session => !!session && hasLegacyClashes && db.prepare('SELECT 1 FROM members WHERE lower(session)=lower(?) LIMIT 1 OFFSET 1').get(session) != null;

  db.exec(`CREATE TABLE IF NOT EXISTS wakes(id INTEGER PRIMARY KEY, gid INTEGER, agent TEXT, task INTEGER, cmd TEXT, status TEXT,
    started INTEGER, sent INTEGER, ended INTEGER, code INTEGER, reason TEXT, log TEXT, tries INTEGER DEFAULT 1);
    CREATE INDEX IF NOT EXISTS wakes_seat ON wakes(gid, agent, status);`);
  addCol('wakes', 'cmd_status', 'TEXT');
  addCol('wakes', 'cmd_ended', 'INTEGER');
  addCol('wakes', 'claimed_at', 'INTEGER');
  addCol('members', 'handoff', 'TEXT');
  addCol('members', 'handoff_ts', 'INTEGER');
  if (addCol('members', 'title_stale', 'INTEGER DEFAULT 0'))
    db.exec(`UPDATE members SET title_stale=1 WHERE joined IS NOT NULL AND COALESCE(title,'')<>'' AND title <> 'desk·S' || printf('%02d', gid) || '·' || (SELECT name FROM groups WHERE groups.id=members.gid)`);
  db.exec(`CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT DEFAULT '');
    CREATE TABLE IF NOT EXISTS provisions(id INTEGER PRIMARY KEY, gid INTEGER NOT NULL, agent TEXT NOT NULL,
      member_ver INTEGER DEFAULT 0, expected_session TEXT DEFAULT '', expected_epoch INTEGER DEFAULT 0,
      mode TEXT NOT NULL, foreman_seat TEXT NOT NULL, task INTEGER, msg INTEGER, status TEXT DEFAULT 'open',
      resolved_model TEXT DEFAULT '', title TEXT DEFAULT '', created INTEGER, updated INTEGER);
    CREATE INDEX IF NOT EXISTS provisions_seat ON provisions(gid, agent, status)`);
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS tasks_dedup ON tasks(dedup) WHERE dedup IS NOT NULL');
  const q = sql => db.prepare(sql);
  const ev = new EventEmitter(); ev.setMaxListeners(200);
  const emit = (type, data) => ev.emit('event', { type, ...data });

  const agentsDir = path.join(dataDir, 'agents');
  function agents() {
    const out = {};
    for (const f of fs.readdirSync(agentsDir)) {
      if (!f.endsWith('.json')) continue;
      try { const a = JSON.parse(fs.readFileSync(path.join(agentsDir, f), 'utf8')); if (a?.name) out[a.name] = a; } catch {  }
    }
    return out;
  }
  function registerAgent(a, { update = false } = {}) {
    const name = String(a.name || '').toLowerCase();
    if (!NAME_RE.test(name)) throw new Error('名字只能用小写字母开头的 2–24 位字母、数字、- 或 _');
    if (['all', 'user', 'system', 'desk', 'both'].includes(name)) throw new Error(`「${name}」是保留名`);
    const file = path.join(agentsDir, name + '.json');
    const old = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
    if (old && !update) throw new Error(`「${name}」已被登记。是你自己就加 update；不是就换个名字`);
    const rec = {
      ...(old || {}),
      name, label: a.label || old?.label || name, client: a.client ?? old?.client ?? '', mode: a.mode || old?.mode || 'resident',
      wake: a.wake || old?.wake || 'D', openHint: a.openHint ?? old?.openHint ?? '', openLink: a.openLink ?? old?.openLink ?? null,
      quotaProvider: a.quotaProvider ?? old?.quotaProvider ?? null, color: a.color || old?.color || '#7a7a7a', fallback: a.fallback ?? old?.fallback ?? null,

      wakeCmd: '', wakeTimeoutSec: Number(a.wakeTimeoutSec ?? old?.wakeTimeoutSec ?? 0) || 0,
      registered: old?.registered || new Date().toISOString(), updated: new Date().toISOString(),
    };
    delete rec.retired; delete rec.retiredAt;
    if (!['resident', 'managed', 'api'].includes(rec.mode)) throw new Error('mode 只能是 resident / managed / api');
    if (!['A', 'B', 'C', 'D', 'E'].includes(rec.wake)) throw new Error('wake 只能是 A / B / C / D / E');
    if (a.wakeCmd) throw new Error('当前版本只支持固定的本地唤醒入口');
    if (rec.wake === 'E' && C.enableCodexWake !== true) throw new Error('方式 E 需在配置中明确启用，默认可用 A–D');
    if (rec.wake === 'E') rec.wakeCmd = 'codex-wake {seat} {task} {session}';
    if (/token\.txt|Bearer\s|api[_-]?key|password|secret/i.test(rec.wakeCmd)) throw new Error('唤起命令里不要放密钥或令牌');
    fs.writeFileSync(file + '.tmp', JSON.stringify(rec, null, 2)); fs.renameSync(file + '.tmp', file);
    emit('agents', {});
    return rec;
  }

  function retireAgent(name, retired = true) {
    name = String(name || '').toLowerCase();
    const file = path.join(agentsDir, name + '.json');
    if (!NAME_RE.test(name) || !fs.existsSync(file)) throw new Error(`没有登记过「${name}」`);
    if (retired) {
      const live = q(`SELECT g.id FROM members m JOIN groups g ON g.id=m.gid WHERE m.agent=? AND COALESCE(g.archived,0)=0`).all(name).map(r => fmtS(r.id));
      if (live.length) throw new Error(`「${name}」还在 ${live.join('、')} 里，先在群里移出它再移除`);
    }
    const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (retired) { rec.retired = true; rec.retiredAt = new Date().toISOString(); } else { delete rec.retired; delete rec.retiredAt; }
    fs.writeFileSync(file + '.tmp', JSON.stringify(rec, null, 2)); fs.renameSync(file + '.tmp', file);
    emit('agents', {});
    return rec;
  }

  const waiting = new Map();
  const seatKey = (gid, agent) => gid + '/' + agent;
  const W = k => { if (!waiting.has(k)) waiting.set(k, { count: 0, lastEnd: 0, waiters: new Set(), kickers: new Set() }); return waiting.get(k); };
  function parseSeat(seat) {
    const m = /^(S\d+)\/([a-z][a-z0-9_-]*)$/i.exec(String(seat || '').trim());
    if (!m) throw new Error(`席位格式应为 S01/名字，收到「${seat}」`);
    const gid = parseS(m[1]), agent = m[2].toLowerCase();
    const mem = q('SELECT * FROM members WHERE gid=? AND agent=?').get(gid, agent);
    if (!mem) throw new Error(`${fmtS(gid)} 里没有成员 ${agent}。请用户先在 agent desk 里把你拉进群`);
    return { gid, agent, mem };
  }
  function touch(gid, agent) { q('UPDATE members SET last_seen=? WHERE gid=? AND agent=?').run(now(), gid, agent); emit('seat', { gid }); }
  function seatStatus(m) {
    const w = waiting.get(seatKey(m.gid, m.agent));
    const t = now();
    const working = q(`SELECT id, status, updated FROM tasks WHERE gid=? AND agent=? AND status IN ('delivered','working') ORDER BY id`).all(m.gid, m.agent);
    const queued = q(`SELECT COUNT(*) n FROM tasks WHERE gid=? AND agent=? AND status='queued'`).get(m.gid, m.agent).n;
    const seen = m.last_seen || 0;
    let state, label;
    if (w && (w.count > 0 || t - w.lastEnd < 15000)) { state = 'waiting'; label = '守候中'; }
    else if (working.length) {
      if (t - seen < C.stuckMin * 60000) { state = 'working'; label = '在做'; } else { state = 'stuck'; label = '可能在等你'; }
    } else if (!m.joined) { state = 'unjoined'; label = '未入群'; }
    else if (t - seen < C.staleMin * 60000) { state = 'idle'; label = queued ? `刚忙完，${queued} 张排队中` : '空闲（没在守候）'; }
    else { state = 'offline'; label = '离线'; }
    if (state === 'working' && w && w.count > 0) { state = 'waiting'; }
    return { state, stateLabel: label, queued, working: working.map(x => fmtT(x.id)), lastSeen: seen || null };
  }
  const isCodexSeat = (m, ag) => /codex/i.test(m?.client || ag?.client || (ag?.wake === 'E' ? 'Codex' : ''));
  const isAntigravitySeat = (m, ag) => /antigravity/i.test(m?.client || ag?.client || '');
  const seatClientKind = (m, ag) => isCodexSeat(m, ag) ? 'codex' : (isAntigravitySeat(m, ag) ? 'antigravity' : 'other');
  const getMeta = k => q('SELECT v FROM meta WHERE k=?').get(k)?.v || '';
  const setMeta = (k, v) => q('INSERT INTO meta(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(k, String(v ?? ''));
  function getForemanSeat() {
    if (!antigravitySeats) return '';
    const s = getMeta('foreman_seat').trim();
    if (!s) return '';
    try {
      const { gid, agent, mem } = parseSeat(s);
      const g = q('SELECT archived FROM groups WHERE id=?').get(gid);
      if (!g || g.archived || !mem?.joined || !isAntigravitySeat(mem, agents()[agent])) return '';
      return `${fmtS(gid)}/${agent}`;
    } catch { return ''; }
  }
  function cancelProvisions({ gid = null, agent = null, foremanSeat = null, status = 'cancelled' } = {}) {
    const cond = ["status='open'"];
    const params = [];
    if (gid != null) { cond.push('gid=?'); params.push(gid); }
    if (agent != null) { cond.push('agent=?'); params.push(agent); }
    if (foremanSeat != null) { cond.push('lower(foreman_seat)=lower(?)'); params.push(foremanSeat); }
    const rows = q(`SELECT * FROM provisions WHERE ${cond.join(' AND ')}`).all(...params);
    if (!rows.length) return 0;
    const t = now();
    for (const p of rows) {
      q('UPDATE provisions SET status=?, updated=? WHERE id=?').run(status, t, p.id);
      if (p.task) {
        const tk = q('SELECT status FROM tasks WHERE id=?').get(p.task);
        if (tk && ['queued', 'delivered', 'working'].includes(tk.status)) {
          q("UPDATE tasks SET status='cancelled', updated=? WHERE id=?").run(t, p.task);
          cancelWakes(p.task);
        }
      }
    }
    emit('task', {});
    return rows.length;
  }
  function clearForemanAutoFields() {
    const raw = getMeta('foreman_auto');
    if (!raw) return;
    setMeta('foreman_auto', '');
    try {
      const rec = JSON.parse(raw);
      if (!rec?.seat) return;
      const { gid, agent, mem } = parseSeat(rec.seat);
      const patch = {};
      if (rec.roleFilled && mem.role === '管家') patch.role = '';
      if (rec.dutyFilled && mem.duty === FOREMAN_DUTY) patch.duty = '';
      if (Object.keys(patch).length) setSeatRole(gid, agent, patch);
    } catch { /* 旧管家可能已移出 */ }
  }
  const seatOpenLink = (m, ag) => {
    if (m?.open_link) return m.open_link;
    const sess = String(m?.session || '').trim();
    if (sess && UUID_RE.test(sess) && isCodexSeat(m, ag)) return `codex://threads/${sess.toLowerCase()}`;
    return ag?.openLink || null;
  };
  function members(gid) {
    const A = agents();
    const fm = getForemanSeat();
    return q('SELECT * FROM members WHERE gid=? ORDER BY added').all(gid).map(m => {
      const ag = A[m.agent];
      const seat = fmtS(gid) + '/' + m.agent;
      const kind = seatClientKind(m, ag);
      return {
        agent: m.agent, seat, label: ag?.label || m.agent, color: ag?.color || '#7a7a7a',
        registered: !!ag, client: m.client || ag?.client || '', clientKind: kind, title: m.title, openHint: ag?.openHint || '', openLink: seatOpenLink(m, ag),
        wake: ag?.wake || null, quotaProvider: ag?.quotaProvider || null, joined: m.joined, ...seatStatus(m),
        titleStale: !!m.title_stale, epoch: m.epoch || 0, session: m.session || '',
        canRotate: codexSeats && kind === 'codex',
        canAutoProvision: (codexSeats && kind === 'codex') || (antigravitySeats && kind === 'antigravity'), isForeman: fm === seat,
        lastRotateTs: m.last_rotate_ts || 0, lastRotateFailTs: m.last_rotate_fail_ts || 0, handoff: m.handoff || '', handoffTs: m.handoff_ts || null,
        role: m.role || '', duty: m.duty || '', model: m.model || '', reasoningEffort: m.reasoning_effort || '', perms: permsOf(m), team: m.team || '',
      };
    });
  }
  const codexSyncOn = () => codexSeats && process.env.AGENT_DESK_CODEX_LIFECYCLE !== '0';
  let memberSeq = q('SELECT COALESCE(MAX(member_ver),0) n FROM members').get().n;
  const archivingSessions = new Set(); // 正在执行 thread/archive 的旧会话 UUID（小写），防归档期间被并发重绑
  const lastSyncedDesktopTitle = new Map(); // lower(session) -> 最近一次向桌面端同步的标题，防 A→B→A 回退漏同步
  const titleSyncChains = new Map(); // 按席位串行化桌面标题同步，避免连续改名乱序覆盖或误清 title_stale
  function syncCodexTitleAsync(gid, agent) {
    if (!codexSyncOn()) return;
    const sk = seatKey(gid, agent);
    const prev = titleSyncChains.get(sk) || Promise.resolve();
    const next = prev.catch(() => {}).then(async () => {
      for (let step = 0; step < 6; step++) {
        const m = q('SELECT * FROM members WHERE gid=? AND agent=?').get(gid, agent);
        if (!m || q('SELECT archived FROM groups WHERE id=?').get(gid)?.archived) return;
        const ag = agents()[agent];
        const sess = String(m.session || '').trim();
        if (!sess || !UUID_RE.test(sess) || !isCodexSeat(m, ag) || sharedSession(sess)) return;
        const lowSess = sess.toLowerCase();
        const want = wantTitle(gid, agent);
        const deskKnows = lastSyncedDesktopTitle.get(lowSess);
        if (m.title === want && !m.title_stale && (deskKnows === undefined || deskKnows === want)) return;
        lastSyncedDesktopTitle.set(lowSess, want);
        await renameCodexThread(sess, want);
        // 仅当席位仍绑定该会话且目标标题仍等于刚才同步的值时，才清 title_stale=0；否则循环补同步最新目标
        if (wantTitle(gid, agent) === want) {
          q('UPDATE members SET title=?, title_stale=0 WHERE gid=? AND agent=? AND lower(session)=lower(?)').run(want, gid, agent, sess);
          emit('groups', {});
          return;
        }
      }
    }).catch(() => { /* 桌面改名失败不影响群/职位更新 */ })
      .finally(() => { if (titleSyncChains.get(sk) === next) titleSyncChains.delete(sk); });
    titleSyncChains.set(sk, next);
  }
  // ---------- 席位职位 ----------
  const ROLE_PRESETS = ['中台', '执行', '审核', '维护', '管家', '助手'];
  const FOREMAN_DUTY = '按用户指定为 Antigravity 席位建窗或接班，巡检各群的守候、唤醒和待办状态，汇报未领单、投递结果不明及频繁接班等问题。仅在用户明确要求清理时，核实并归档已无绑定的旧窗，保留历史记录。';

  const TEAM_BASE = ['AE', 'C4D', 'Spine', 'PS', 'Blender', 'UE', '通用'];
  function teamPresets() {
    const used = q("SELECT team, COUNT(*) n FROM members WHERE COALESCE(team,'')<>'' GROUP BY team ORDER BY n DESC").all().map(r => r.team);
    return [...new Set([...used, ...TEAM_BASE])];
  }
  const PERM_DEFAULT = { ask: true, all: true, hub: true, readonly: false };
  function permsOf(m) { let p = {}; try { p = JSON.parse(m?.perms || '{}'); } catch {  } return { ...PERM_DEFAULT, ...p }; }
  const PERM_LABEL = p => [p.readonly ? '只读（只能回复派给自己的单，不能点名）' : null, !p.readonly && !p.ask ? '不能直接提问别人（点名转提议卡）' : null,
    !p.all ? '不接收 @all' : null, !p.hub ? '增量里不读台账卡片' : null].filter(Boolean).join('；') || '默认（可提问、收 @all、读台账卡片）';
  function expertNote(m) {
    if (!m?.role || !expertLookup) return '';
    let ex = null; try { ex = expertLookup(m.role); } catch {  }
    return ex ? `\n你的职位「${m.role}」就是台账专家「${ex.name}」（${ex.status || '试用'}）：开工先读档案 hub expert show "${ex.name}"，按里面的规矩和验收清单做；做法被用户纠正了，复盘时会补进档案。` : '';
  }
  function roleLine(m) {
    const p = permsOf(m);
    const custom = Object.keys(PERM_DEFAULT).some(k => p[k] !== PERM_DEFAULT[k]);
    if (!m?.role && !m?.duty && !m?.model && !m?.reasoning_effort && !m?.team && !custom) return ''; // 什么都没设就不占一行
    const modelDesc = m.model ? `${m.model}${m.reasoning_effort ? `（思考强度：${m.reasoning_effort}）` : ''}` : (m.reasoning_effort ? `默认模型（思考强度：${m.reasoning_effort}）` : '');
    return [`你在本群的职位：${m.role || '（未设）'}`, m.team ? `软件分组：${m.team}` : null, m.duty ? `职责：${m.duty}` : null, modelDesc ? `期望模型：${modelDesc}（建窗时请求此配置，实际以客户端为准）` : null,
      `权限：${PERM_LABEL(p)}`].filter(Boolean).join('｜') + expertNote(m);
  }

  function wantTitle(gid, agent) {
    const g = q('SELECT name FROM groups WHERE id=?').get(gid);
    const role = q('SELECT role FROM members WHERE gid=? AND agent=?').get(gid, agent)?.role || '';
    return `desk·${fmtS(gid)}·${g?.name || ''}${role ? '·' + role : ''}`;
  }
  function markTitles(gid) {
    const fresh = [];
    for (const m of q("SELECT agent, title, title_stale FROM members WHERE gid=? AND joined IS NOT NULL AND COALESCE(title,'')<>''").all(gid)) {
      const stale = m.title === wantTitle(gid, m.agent) ? 0 : 1;
      if (stale && !m.title_stale) fresh.push(m.agent);
      q('UPDATE members SET title_stale=? WHERE gid=? AND agent=?').run(stale, gid, m.agent);
    }
    return fresh;
  }

  queueMicrotask(() => {
    try {
      for (const g of q('SELECT id FROM groups WHERE archived=0').all()) {
        const fresh = markTitles(g.id);
        if (fresh.length) sysMsg(g.id, `会话标题现在要带职位：${fresh.map(a => `${a} → ${wantTitle(g.id, a)}`).join('；')}。请各自改会话标题，并用这个标题重跑 join --title`);
      }
    } catch (e) { console.error('[titles]', e.message); }
  });
  function setSeatRole(gid, agent, patch = {}) {
    const m = q('SELECT * FROM members WHERE gid=? AND agent=?').get(gid, agent); if (!m) throw new Error(`${fmtS(gid)} 里没有成员 ${agent}`);
    const clean = (v, n) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
    const role = patch.role !== undefined ? clean(patch.role, 16) : m.role || '';
    if (role && /[@\s「」"`]/.test(role)) throw new Error('职位名不能含空格、@ 或引号');
    const duty = patch.duty !== undefined ? clean(patch.duty, 300) : m.duty || '';
    const model = patch.model !== undefined ? clean(patch.model, 80) : m.model || '';
    const reasoningEffort = patch.reasoningEffort !== undefined ? clean(patch.reasoningEffort, 32).toLowerCase() : (m.reasoning_effort || '');
    const team = patch.team !== undefined ? clean(patch.team, 16) : m.team || '';
    if (team && /[@\s「」"`]/.test(team)) throw new Error('软件分组名不能含空格、@ 或引号');
    const perms = { ...permsOf(m) };
    for (const k of Object.keys(PERM_DEFAULT)) if (patch.perms?.[k] !== undefined) perms[k] = !!patch.perms[k];
    q('UPDATE members SET role=?, duty=?, model=?, reasoning_effort=?, perms=?, team=? WHERE gid=? AND agent=?').run(role, duty, model, reasoningEffort, JSON.stringify(perms), team, gid, agent);
    const changed = [role !== (m.role || '') ? `职位「${role || '无'}」` : null, team !== (m.team || '') ? `软件分组「${team || '无'}」` : null, duty !== (m.duty || '') ? '职责' : null,
      (model !== (m.model || '') || reasoningEffort !== (m.reasoning_effort || '')) ? `模型「${model || '默认'}${reasoningEffort ? ' / ' + reasoningEffort : ''}」` : null,
      JSON.stringify(perms) !== JSON.stringify(permsOf(m)) ? `权限：${PERM_LABEL(perms)}` : null].filter(Boolean);
    if (role !== (m.role || '') && m.joined) { markTitles(gid); syncCodexTitleAsync(gid, agent); changed.push(`会话标题请改成 ${wantTitle(gid, agent)}（改完重跑 join --title）`); }
    if (changed.length) sysMsg(gid, `${agent} 的${changed.join('、')} 已更新`);
    emit('groups', {});
    return members(gid).find(x => x.agent === agent);
  }

  const HUB_FEED_LABEL = ['不进群', '全部进群', '分级'];
  const hubFeedMode = v => v === 'graded' || Number(v) === 2 ? 2 : (v === true || Number(v) === 1 ? 1 : 0);
  function groupOut(g) {
    if (!g) return null;
    const last = q('SELECT id, ts, sender, kind, recalled, substr(text, 1, 80) text FROM messages WHERE gid=? AND hub_quiet=0 ORDER BY id DESC LIMIT 1').get(g.id);
    const openTasks = q("SELECT COUNT(*) n FROM tasks WHERE gid=? AND status IN ('queued','delivered','working')").get(g.id).n;
    return { id: fmtS(g.id), gid: g.id, name: g.name, category: g.category, project: g.project, notice: g.notice, pinned: !!g.pinned, archived: !!g.archived,
      created: g.created, lastMsg: last?.id || 0, lastTs: last?.ts || g.created,
      lastPreview: last ? { sender: last.sender, kind: last.kind, text: last.recalled ? '（撤回了一条消息）' : String(last.text || '').replace(/\s+/g, ' ').slice(0, 40) } : null,
      members: members(g.id), autoCap: g.auto_cap || 0, hubFeed: hubFeedMode(g.hub_feed), openTasks,
      chains: q(`SELECT * FROM chains WHERE gid=? AND (status IN ('open','capped') OR updated>?) ORDER BY id DESC LIMIT 10`).all(g.id, now() - 3600000).map(chainOut),
      discussions: listDiscussions(g.id), recurrings: listRecurrings(g.id) };
  }
  const listGroups = () => q('SELECT * FROM groups ORDER BY pinned DESC, updated DESC').all().map(groupOut);
  const getGroup = gid => groupOut(q('SELECT * FROM groups WHERE id=?').get(gid));
  function createGroup({ name, category = '', project = '', members: mem = [], hubFeed = true }) {
    name = String(name || '').trim(); if (!name) throw new Error('群名不能为空');
    const t = now();
    const r = q('INSERT INTO groups(name, category, project, notice, created, updated, hub_feed) VALUES(?,?,?,?,?,?,?)').run(name, String(category).trim(), String(project).trim(), '', t, t, hubFeedMode(hubFeed));
    const gid = Number(r.lastInsertRowid);
    for (const a of mem) addMember(gid, a, { silent: true });
    sysMsg(gid, `群已创建${mem.length ? '，成员：' + mem.join('、') : ''}`);
    emit('groups', {});
    return getGroup(gid);
  }
  function updateGroup(gid, patch) {
    const g = q('SELECT * FROM groups WHERE id=?').get(gid); if (!g) throw new Error('没有这个群');
    const f = { name: g.name, category: g.category, project: g.project, notice: g.notice, pinned: g.pinned, archived: g.archived };
    for (const k of Object.keys(f)) if (patch[k] !== undefined) f[k] = typeof f[k] === 'number' ? (patch[k] ? 1 : 0) : String(patch[k]);
    if (!f.name.trim()) throw new Error('群名不能为空');
    let cap = g.auto_cap || 0;
    if (patch.autoCap !== undefined) { cap = Math.trunc(Number(patch.autoCap)); if (!(cap >= 0 && cap <= 20)) throw new Error('互相协作轮次要在 0–20 之间（0 = 关）'); }
    const feed = patch.hubFeed === undefined ? hubFeedMode(g.hub_feed) : hubFeedMode(patch.hubFeed);
    q('UPDATE groups SET name=?, category=?, project=?, notice=?, pinned=?, archived=?, auto_cap=?, hub_feed=?, updated=? WHERE id=?').run(f.name, f.category, f.project.trim(), f.notice, f.pinned, f.archived, cap, feed, now(), gid);
    if (patch.notice !== undefined && patch.notice !== g.notice) sysMsg(gid, '群公告已更新');
    if (feed !== hubFeedMode(g.hub_feed)) sysMsg(gid, `台账通知改成「${HUB_FEED_LABEL[feed]}」${feed === 2 ? '：普通版本动态只进台账面板；甲方反馈、定稿、废弃、版本状态倒退照旧进群' : ''}`);
    if (f.archived !== g.archived) {
      if (f.archived) {
        cancelProvisions({ gid, status: 'cancelled' });
        for (const rm of q('SELECT agent FROM members WHERE gid=?').all(gid)) {
          cancelProvisions({ foremanSeat: `${fmtS(gid)}/${rm.agent}`, status: 'cancelled' });
        }
      }
      sysMsg(gid, f.archived ? '群已归档（可在群列表「已归档」里撤销）' : '群已取消归档');
    }
    if (f.name !== g.name) {
      markTitles(gid);
      for (const rm of q("SELECT agent FROM members WHERE gid=? AND COALESCE(session,'')<>''").all(gid)) syncCodexTitleAsync(gid, rm.agent);
      sysMsg(gid, `群名改成「${f.name}」。各席位的会话标题已过期：请改成 desk·${fmtS(gid)}·${f.name}（有职位的再加 ·职位）并重跑 join`);
    }
    if (cap !== (g.auto_cap || 0)) sysMsg(gid, cap ? `互相协作已开：每张用户派活上 agent 之间最多 ${cap} 轮问答，不用你批` : '互相协作已关：agent 的 @ 回到提议卡');
    emit('groups', {});
    return getGroup(gid);
  }
  function addMember(gid, agent, { silent = false, role = '', team = '', model = '', reasoningEffort = '' } = {}) {
    agent = String(agent || '').toLowerCase();
    if (!NAME_RE.test(agent)) throw new Error(`成员名「${agent}」不合法`);
    if (!q('SELECT id FROM groups WHERE id=?').get(gid)) throw new Error('没有这个群');
    const added = q('INSERT OR IGNORE INTO members(gid, agent, added, member_ver) VALUES(?,?,?,?)').run(gid, agent, now(), ++memberSeq).changes;
    if (role || team || model || reasoningEffort) {
      setSeatRole(gid, agent, {
        ...(role ? { role } : {}),
        ...(team ? { team } : {}),
        ...(model ? { model } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
      });
    }
    if (!silent && added) { sysMsg(gid, `${agent} 被拉进群`); emit('groups', {}); } // 已在群里就不再提示
    return { added: added === 1 };
  }
  function removeMember(gid, agent) {
    const open = q(`SELECT id FROM tasks WHERE gid=? AND agent=? AND status IN ('queued','delivered','working')`).all(gid, agent);
    const targetCanonical = `${fmtS(gid)}/${agent}`.toLowerCase();
    if (getMeta('foreman_seat').trim().toLowerCase() === targetCanonical) {
      cancelProvisions({ foremanSeat: targetCanonical, status: 'cancelled' });
      setMeta('foreman_seat', '');
      setMeta('foreman_auto', '');
    }
    cancelProvisions({ gid, agent, status: 'cancelled' });
    q('DELETE FROM members WHERE gid=? AND agent=?').run(gid, agent);
    q(`UPDATE tasks SET status='cancelled', updated=? WHERE gid=? AND agent=? AND status IN ('queued','delivered','working')`).run(now(), gid, agent);
    for (const t of open) cancelWakes(t.id);
    const w = waiting.get(seatKey(gid, agent));
    if (w) { for (const k of [...w.kickers]) k(); }
    sysMsg(gid, `${agent} 已移出群，未完成的派活已取消`);
    emit('groups', {});
  }
  function joinText(gid, agent, toolDir) {
    const g = getGroup(gid); const A = agents();
    const desk = `node "${path.join(toolDir, 'desk.mjs')}"`;
    const seat = `${g.id}/${agent}`;
    const lines = [
      `agent desk 入群：${g.id}「${g.name}」，你的席位是 ${seat}。`,
      `先读 ${path.join(toolDir, '接入说明.md')}，照「入群」一节做：`,
    ];
    if (!A[agent]) lines.push(`0. 你还没登记：先照「登记」一节用名字 ${agent} 登记（${desk} register --name ${agent} …）。`);
    const wake = A[agent]?.wake;
    const how = {
      A: `后台运行 ${desk} watch ${seat}（它在有新派活时结束并打印通知；做完活再启动一次）`,
      B: `调 MCP 工具 desk_wait（seat=${seat}），或运行 ${desk} wait ${seat} --sec <不超过你的工具超时>；没活就再等`,
      C: `用你客户端的定时 / 循环功能，每隔几分钟调一次 desk_inbox（或 ${desk} inbox ${seat}）`,
      D: `不用守候；用户会把提醒粘给你，收到后运行 ${desk} inbox ${seat}`,
    }[wake] || `按你登记的唤醒方式开始守候（见接入说明「唤醒方式」）`;
    const title = wantTitle(gid, agent);
    lines.push(`1. 把本会话的标题改成 ${title}（改不了就跳过）。`,
      `2. 运行 ${desk} join ${seat} --client "<你的客户端名>" --title "${title}"`,
      `3. 守候：${how}。`);
    const rl = roleLine(q('SELECT * FROM members WHERE gid=? AND agent=?').get(gid, agent)); if (rl) lines.push(rl);
    return lines.join('\n');
  }

  function handoffText(gid, agent, toolDir) {
    const g = getGroup(gid); const A = agents();
    const m = q('SELECT * FROM members WHERE gid=? AND agent=?').get(gid, agent); if (!m) throw new Error(`${g.id} 里没有成员 ${agent}`);
    const desk = `node "${path.join(toolDir, 'desk.mjs')}"`;
    const seat = `${g.id}/${agent}`, title = wantTitle(gid, agent);
    const open = q(`SELECT id FROM tasks WHERE gid=? AND agent=? AND status IN ('queued','delivered','working') ORDER BY id`).all(gid, agent).map(t => fmtT(t.id));
    const watch = { A: `后台运行 ${desk} watch ${seat}`, B: `调 desk_wait（seat=${seat}）或 ${desk} wait ${seat}`, C: `定时调 desk_inbox（seat=${seat}）`, D: '不用守候' }[A[agent]?.wake] || '按你登记的唤醒方式守候';
    return [`agent desk 接班：你接手席位 ${seat}（${g.id}「${g.name}」）。旧会话不再用；派活编号、已读位置、对话链都沿用。`,
      `先读 ${path.join(toolDir, '接入说明.md')} 的「接班」一节，然后：`,
      `1. 把本会话标题改成 ${title}（改不了就跳过）。`,
      `2. 运行 ${desk} join ${seat} --takeover --client "<你的客户端名>" --title "${title}"（会结束旧窗口的守候，并打印恢复信息）`,
      `3. 照恢复信息逐张读没交的单${open.length ? '（现在有 ' + open.join('、') + '）' : ''}；需要时 ${desk} resume ${seat} 再看一遍。`,
      `4. 守候：${watch}。`, ...[roleLine(m)].filter(Boolean)].join('\n');
  }

  function sysMsg(gid, text) {
    const r = q('INSERT INTO messages(gid, sender, text, kind, ts) VALUES(?,?,?,?,?)').run(gid, 'system', text, 'system', now());
    const m = msgOut(q('SELECT * FROM messages WHERE id=?').get(Number(r.lastInsertRowid)));
    emit('message', { gid, msg: m });
    return m;
  }

  const todoOut = r => ({ id: r.id, gid: r.gid, parent: r.parent || null, text: r.text, due: r.due || '', done: !!r.done, by: r.by, created: r.created, updated: r.updated, doneAt: r.done_at || null });
  const cleanDue = v => {
    v = String(v ?? '').trim(); if (!v) return '';
    const m = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2}))?$/.exec(v);
    if (!m) throw new Error('截止时间写成 YYYY-MM-DD 或 YYYY-MM-DD 18:00');
    const p = n => String(n).padStart(2, '0');
    return `${m[1]}-${p(m[2])}-${p(m[3])}${m[4] ? ` ${p(m[4])}:${m[5]}` : ''}`;
  };
  function listTodos(gid) { return q('SELECT * FROM todos WHERE gid=? ORDER BY done, CASE WHEN due=\'\' THEN 1 ELSE 0 END, due, id').all(gid).map(todoOut); }
  function addTodo(gid, { text, due = '', by = 'user', parent = null }) {
    text = String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
    if (!text) throw new Error('待办内容不能为空');
    if (!q('SELECT 1 FROM groups WHERE id=?').get(gid)) throw new Error('没有这个群');
    if (parent !== null && parent !== undefined && parent !== '') {
      const p = q('SELECT * FROM todos WHERE id=?').get(Number(String(parent).replace(/^#/, '')));
      if (!p || p.gid !== gid) throw new Error('上级待办不在这个群里');
      if (p.parent) throw new Error('子项下面不能再加子项（只有一层）');
      parent = p.id;
    } else parent = null;
    const t = now();
    const id = Number(q('INSERT INTO todos(gid, text, due, by, created, updated, parent) VALUES(?,?,?,?,?,?,?)').run(gid, text, cleanDue(due), by, t, t, parent).lastInsertRowid);

    if (parent) q('UPDATE todos SET done=0, done_at=NULL, updated=? WHERE id=? AND done=1').run(t, parent);
    emit('todos', { gid });
    return todoOut(q('SELECT * FROM todos WHERE id=?').get(id));
  }
  function updateTodo(id, patch = {}) {
    const r = q('SELECT * FROM todos WHERE id=?').get(Number(id)); if (!r) throw new Error('没有这条待办');
    const text = patch.text !== undefined ? String(patch.text).replace(/\s+/g, ' ').trim().slice(0, 300) : r.text;
    if (!text) throw new Error('待办内容不能为空');
    const due = patch.due !== undefined ? cleanDue(patch.due) : r.due;
    const done = patch.done !== undefined ? Number(!!patch.done) : r.done;
    const t = now();
    q('UPDATE todos SET text=?, due=?, done=?, updated=?, done_at=? WHERE id=?').run(text, due, done, t, done ? (r.done_at || t) : null, r.id);

    if (done && !r.done && !r.parent) q('UPDATE todos SET done=1, done_at=?, updated=? WHERE parent=? AND done=0').run(t, t, r.id);
    emit('todos', { gid: r.gid });
    return todoOut(q('SELECT * FROM todos WHERE id=?').get(r.id));
  }
  function deleteTodo(id) {
    const r = q('SELECT * FROM todos WHERE id=?').get(Number(id)); if (!r) throw new Error('没有这条待办');
    q('DELETE FROM todos WHERE id=? OR parent=?').run(r.id, r.id);
    emit('todos', { gid: r.gid });
  }

  function agentAddTodo(seat, text, due, parent) {
    const { gid, agent } = parseSeat(seat);
    touch(gid, agent);
    const r = addTodo(gid, { text, due, by: agent, parent: parent || null });
    return `已在 ${fmtS(gid)} 的待办里记下 #${r.id}${r.parent ? `（#${r.parent} 的子项）` : ''}：${r.text}${r.due ? `（截止 ${r.due}）` : ''}。要拆子项用 --parent ${r.parent || r.id}。这张清单是用户自己看的，不用再读它`;
  }

  const CLIENT_HEAD = /^\s*(?:>\s*M\d+\s*)?甲方\s*[：:]/;
  function setClientTag(id, on) {
    const m = q('SELECT * FROM messages WHERE id=?').get(parseM(id));
    if (!m) throw new Error('没有这条消息');
    if (m.kind !== 'chat' || !userLike(m.sender)) throw new Error('只有你自己发的消息能标成甲方反馈');
    q('UPDATE messages SET client_tag=?, client_card=? WHERE id=?').run(on ? '甲方' : '', on ? m.client_card || '' : '', m.id);
    const msg = msgOut(q('SELECT * FROM messages WHERE id=?').get(m.id));
    emit('message', { gid: m.gid, msg, edited: true });
    return msg;
  }

  function ownUserMsg(id) {
    const m = q('SELECT * FROM messages WHERE id=?').get(parseM(id));
    if (!m) throw new Error('没有这条消息');
    if (m.kind !== 'chat' || !userLike(m.sender)) throw new Error('只能改或撤回你自己发的消息');
    if (m.recalled) throw new Error('这条已经撤回了');
    return m;
  }
  function editMessage(id, text) {
    const m = ownUserMsg(id);
    text = String(text ?? '').trim(); if (!text) throw new Error('消息不能为空；要删掉请用撤回');
    if (text === m.text) return msgOut(m);
    const { refs, files } = parseRefs(text);
    q('UPDATE messages SET text=?, refs=?, files=?, edited=? WHERE id=?').run(text, JSON.stringify(refs), JSON.stringify(files), now(), m.id);
    for (const f of files) q('UPDATE files SET msg=COALESCE(msg, ?), gid=COALESCE(gid, ?) WHERE id=?').run(m.id, m.gid, f);
    const busy = q(`SELECT id, agent FROM tasks WHERE msg=? AND status IN ('delivered','working')`).all(m.id);
    const msg = msgOut(q('SELECT * FROM messages WHERE id=?').get(m.id));
    emit('message', { gid: m.gid, msg, edited: true });
    if (busy.length) sysMsg(m.gid, `用户改了 ${fmtM(m.id)} 的原文：${busy.map(t => `${t.agent}（${fmtT(t.id)}）`).join('、')} 请重新读任务单（desk task ${busy.map(t => fmtT(t.id)).join(' / ')}）`);
    return msg;
  }
  function recallMessage(id) {
    const m = ownUserMsg(id);
    const open = q(`SELECT id, agent, status FROM tasks WHERE msg=? AND status IN ('queued','delivered','working')`).all(m.id);
    tx(() => {
      q('UPDATE messages SET recalled=?, text=?, refs=?, files=? WHERE id=?').run(now(), '（用户撤回了这条消息）', '[]', '[]', m.id);
      for (const t of open) {
        q("UPDATE tasks SET status='cancelled', updated=? WHERE id=?").run(now(), t.id);
        q("UPDATE wakes SET status='cancelled' WHERE task=? AND status IN ('running','sent','unknown','unclaimed','failed')").run(t.id);
        q("UPDATE inbox SET done=1, outcome='recalled' WHERE done=0 AND task=? AND kind IN ('wake_fail','wake_unclaimed','watch_lost','rotate_unknown')").run(t.id);
      }
      q("UPDATE inbox SET done=1, outcome='recalled' WHERE done=0 AND msg=?").run(m.id);
    });
    const msg = msgOut(q('SELECT * FROM messages WHERE id=?').get(m.id));
    emit('message', { gid: m.gid, msg, edited: true });
    if (open.length) { emit('task', { gid: m.gid }); emit('inbox', {}); }
    const started = open.filter(t => t.status !== 'queued');
    if (started.length) sysMsg(m.gid, `用户撤回了 ${fmtM(m.id)}：${started.map(t => `${t.agent}（${fmtT(t.id)}）`).join('、')} 这张单已取消，请停下`);
    return msg;
  }

  function softwarePits(seat, { days = 30, withUser = false } = {}) {
    const { gid } = parseSeat(seat);
    const since = now() - Math.max(1, Number(days) || 30) * 86400000;
    const rows = q("SELECT id, sender, text, ts FROM messages WHERE gid=? AND ts>? AND kind IN ('chat','brief') AND recalled IS NULL ORDER BY id").all(gid, since);
    const day = ts => new Date(ts).toLocaleString('sv-SE').slice(0, 16);
    const pits = [];
    for (const r of rows) {
      if (userLike(r.sender)) continue;

      for (const line of pitLines(r.text)) pits.push(`- ${fmtM(r.id)} · ${r.sender} · ${day(r.ts)}：${line}`);
    }
    const out = [`# ${fmtS(gid)} 软件坑收割（最近 ${days} 天）`, '', `## [软件坑]（${pits.length} 条）`, ...(pits.length ? pits : ['（没有）'])];
    if (withUser) {
      const agentMsgs = new Set(rows.filter(r => !userLike(r.sender)).map(r => r.id));
      const fixes = rows.filter(r => userLike(r.sender) && parseRefs(r.text).refs.some(id => agentMsgs.has(id)))
        .map(r => `- ${fmtM(r.id)} · ${day(r.ts)}：${r.text.replace(/\s+/g, ' ').slice(0, 300)}`);
      out.push('', `## 用户引用 agent 消息说的话（${fixes.length} 条，多半是纠正或微调）`, ...(fixes.length ? fixes : ['（没有）']));
    }
    out.push('', '收割时去重，再用 hub exp 写进项目经验；同一个坑只记一次。');
    return out.join('\n');
  }

  async function projectPitsOut(seat, { project, days = 0, json = false } = {}) {
    parseSeat(seat);
    const r = await projectPits(project, { days: Number(days) || 0, dataDir });
    if (json) return JSON.stringify(r, null, 2);
    if (!r.ok) throw new Error(r.note);
    const day = ts => new Date(ts).toLocaleString('sv-SE').slice(0, 16);
    return [`# 项目「${project}」的软件坑（${r.groups.join('、') || '没有绑定的群'}${days ? `，最近 ${days} 天` : '，全部'}）`, '',
      ...(r.pits.length ? r.pits.map(p => `- ${p.msg} · ${p.group} · ${p.sender} · ${day(p.ts)}：${p.text}`) : [r.note || '（没有）'])].join('\n');
  }
  let expertLookup = null;
const setExpertLookup = fn => { expertLookup = fn; };
let hubLookup = null;
  const setHubLookup = fn => { hubLookup = fn; };
  function clientRecord(seat, id, card) {
    const { gid, agent } = parseSeat(seat);
    if (!q('SELECT 1 FROM members WHERE gid=? AND agent=?').get(gid, agent)) throw new Error(`${agent} 不在 ${fmtS(gid)}`);
    card = String(card || '').trim().toUpperCase();
    if (!/^F\d{3,}(?:-\d+)?$/.test(card)) throw new Error('卡号要写成 F001 或 F001-2');
    const m = q('SELECT * FROM messages WHERE id=? AND gid=?').get(parseM(id), gid);
    if (!m) throw new Error(`${fmtS(gid)} 里没有 ${id}`);
    if (!m.client_tag) throw new Error(`${fmtM(m.id)} 没标成甲方反馈；要记的话请用户先在网页上标一下`);
    q('UPDATE messages SET client_card=? WHERE id=?').run(card, m.id);
    const msg = msgOut(q('SELECT * FROM messages WHERE id=?').get(m.id));
    emit('message', { gid, msg, edited: true });
    return `已把 ${fmtM(m.id)} 标为已记入 ${card}`;
  }
  function cardOut(raw) {
    if (!raw) return null;
    try {
      const c = JSON.parse(raw);
      if (!c || typeof c !== 'object') return null;
      if (c.type === 'spine-rig-align') {
        const outDir = c.output || (c.draft ? path.dirname(c.draft) : '');
        const confirmedPath = outDir ? path.join(outDir, 'rig-spec.confirmed.json') : '';
        return {
          ...c,
          output: outDir,
          draftExists: !!(c.draft && fs.existsSync(c.draft)),
          psdExists: !!(c.psd && fs.existsSync(c.psd)),
          confirmed: !!(confirmedPath && fs.existsSync(confirmedPath)),
          confirmedPath,
        };
      }
      return c;
    } catch { return null; }
  }
  function buildRigCard(gid, { rigSpec, psd = '' }) {
    let draftPath = path.resolve(String(rigSpec || '').replace(/^"|"$/g, '').trim());
    let st;
    try { st = fs.statSync(draftPath); } catch { throw new Error('找不到 rig-spec 初稿或角色目录：' + draftPath); }
    if (st.isDirectory()) {
      const cand = path.join(draftPath, 'rig-spec.draft.json');
      if (!fs.existsSync(cand)) throw new Error('该目录下找不到 rig-spec.draft.json：' + draftPath);
      draftPath = cand;
    } else if (!st.isFile()) {
      throw new Error('rig-spec 路径既不是文件也不是目录：' + draftPath);
    }
    if (!/\.json$/i.test(draftPath)) throw new Error('rig-spec 初稿必须是 .json 文件：' + draftPath);
    let spec;
    try { spec = JSON.parse(fs.readFileSync(draftPath, 'utf8')); }
    catch (e) { throw new Error('rig-spec 初稿 JSON 解析失败：' + e.message); }
    const outDir = path.dirname(draftPath);
    const group = q('SELECT project FROM groups WHERE id=?').get(gid);
    let psdPath = String(psd || '').replace(/^"|"$/g, '').trim();
    if (psdPath) {
      psdPath = path.resolve(psdPath);
      if (!fs.existsSync(psdPath) || !fs.statSync(psdPath).isFile()) throw new Error('找不到指定的 PSD 文件：' + psdPath);
      if (!/\.(psd|psb)$/i.test(psdPath)) throw new Error('PSD 文件扩展名应为 .psd 或 .psb：' + psdPath);
    } else {
      const srcPsd = String(spec?.source?.psdPath || '').trim();
      const cands = [];
      if (srcPsd) {
        if (path.isAbsolute(srcPsd)) cands.push(srcPsd);
        else {
          if (group?.project && group.project !== '无') cands.push(path.join(process.env.HUB_ROOT || path.join(config.toolDir, '..', 'project-hub', '.local', 'projects'), group.project, srcPsd));
          let cur = outDir;
          for (let i = 0; i < 5; i++) { cands.push(path.join(cur, srcPsd)); const up = path.dirname(cur); if (up === cur) break; cur = up; }
        }
      }
      const hit = cands.find(p => { try { return fs.existsSync(p) && fs.statSync(p).isFile() && /\.(psd|psb)$/i.test(p); } catch { return false; } });
      if (!hit) throw new Error(`自动找不到 PSD（source.psdPath="${srcPsd || ''}"），请同时传 --psd "<PSD完整路径>"`);
      psdPath = path.resolve(hit);
    }
    const bones = Array.isArray(spec?.bones) ? spec.bones : [];
    const layers = Array.isArray(spec?.layers) ? spec.layers : [];
    const lowConfidence = bones.filter(b => typeof b?.confidence === 'number' && b.confidence < 0.7).length
      + layers.filter(l => typeof l?.confidence === 'number' && l.confidence < 0.7).length;
    return {
      type: 'spine-rig-align',
      role: String(spec?.role || path.basename(outDir)),
      draft: draftPath,
      psd: psdPath,
      output: outDir,
      groupPath: String(spec?.source?.psdGroupPath || ''),
      bones: bones.length,
      layers: layers.length,
      lowConfidence,
    };
  }
  function msgOut(m) {
    if (!m) return null;
    const tasks = q('SELECT id, agent, status, kind, chain FROM tasks WHERE msg=?').all(m.id).map(t => ({ id: fmtT(t.id), agent: t.agent, status: t.status, kind: t.kind || 'user', chain: t.chain ? fmtC(t.chain) : null }));
    const card = cardOut(m.card);
    return { id: fmtM(m.id), n: m.id, gid: m.gid, group: fmtS(m.gid), sender: m.sender, text: m.text, kind: m.kind, refs: JSON.parse(m.refs), files: JSON.parse(m.files),
      ...(m.edited && { edited: m.edited }), ...(m.recalled && { recalled: m.recalled }),
      ...(m.kind === 'hub' && { hubCard: m.hub_card, hubProject: m.hub_project, hubRevision: m.hub_revision, hubPreview: !!m.hub_preview, ...(m.hub_quiet && { hubQuiet: true }) }),
      ...(m.client_tag && { clientTag: m.client_tag, clientCard: m.client_card || '' }),
      ...(card && { card }),
      replyTo: m.reply_to ? fmtM(m.reply_to) : null, task: m.task ? fmtT(m.task) : null, ts: m.ts, tasks };
  }

  const hubBindings = () => q("SELECT id, project, hub_feed, created FROM groups WHERE project<>'' AND archived=0").all();

  function publishAssetEvent(gid, project, event, quiet = false) {
    const key = `asset:${event.id}`;
    if (q("SELECT id FROM messages WHERE kind='hub' AND gid=? AND hub_project=? AND hub_card=? LIMIT 1").get(gid, project, key)) return;
    publishHub(gid, project, key, null, false, () => event.文本, quiet);
  }

  function publishHub(gid, project, card, before, preview, describe, quiet = false, key = false) {
    const time = now();
    let old = q("SELECT * FROM messages WHERE kind='hub' AND gid=? AND hub_project=? AND hub_card=? AND ts>? ORDER BY id DESC LIMIT 1")
      .get(gid, project, card, time - 60000);
    if (old && (old.hub_key || key || (old.hub_quiet && !quiet))) old = null;
    const text = describe(old ? old.hub_before : before);
    let id = old?.id;
    if (old) {
      if (text === old.text && old.hub_preview === Number(preview)) return;
      q('UPDATE messages SET text=?,hub_preview=?,hub_revision=hub_revision+1 WHERE id=?').run(text, Number(preview), id);
    } else {
      id = Number(q("INSERT INTO messages(gid,sender,text,kind,ts,hub_project,hub_card,hub_before,hub_preview,hub_revision,hub_quiet,hub_key) VALUES(?,'台账',?,'hub',?,?,?,?,?,1,?,?)")
        .run(gid, text, time, project, card, before, Number(preview), quiet ? 1 : 0, key ? 1 : 0).lastInsertRowid);
    }
    emit('message', { gid, msg: getMessage(id), edited: !!old });
  }
  function parseRefs(text) {
    const ids = new Set();
    for (const m of text.matchAll(/(?:^|[\s(（])>\s?M(\d+)(?:\s*[-–~]\s*M?(\d+))?/g)) {
      const a = Number(m[1]), b = m[2] ? Number(m[2]) : a;
      for (let i = Math.min(a, b); i <= Math.max(a, b) && i - Math.min(a, b) < 50; i++) ids.add(i);
    }
    const files = new Set([...text.matchAll(/\[F(\d+)\]/g)].map(m => Number(m[1])));
    return { refs: [...ids].filter(i => q('SELECT 1 FROM messages WHERE id=?').get(i)), files: [...files].filter(i => q('SELECT 1 FROM files WHERE id=?').get(i)) };
  }

  const stripQuoted = s => String(s).replace(/```[\s\S]*?```/g, ' ').replace(/`[^`\n]*`/g, ' ').replace(/「[^」\n]*」|“[^”\n]*”|"[^"\n]*"|『[^』\n]*』/g, ' ');
  function parseMentions(text, gid, sender = 'user') {
    const rows = q('SELECT agent, role, perms FROM members WHERE gid=?').all(gid);
    const mem = rows.map(r => r.agent);
    const names = new Set(), outside = new Set();
    const plainText = stripQuoted(text);

    for (const r of rows) if (r.role && new RegExp('@' + r.role.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![\\w\\u4e00-\\u9fa5])').test(plainText)) names.add(r.agent);
    for (const m of plainText.matchAll(/@([a-zA-Z][a-zA-Z0-9_-]*)/g)) {
      const n = m[1].toLowerCase();
      if (n === 'all') { if (userLike(sender)) rows.filter(r => permsOf(r).all).forEach(r => names.add(r.agent)); }
      else if (mem.includes(n)) names.add(n);
      else if (agents()[n]) outside.add(n);
    }
    return { names: [...names], outside: [...outside] };
  }
  function tx(fn) {
    db.exec('BEGIN IMMEDIATE');
    try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { try { db.exec('ROLLBACK'); } catch {  } throw e; }
  }

  function clearAnswered(gid, id, text, names, refs) {
    let n = 0;
    for (const a of q("SELECT id, agent, task, msg FROM inbox WHERE done=0 AND kind IN ('ask','error') AND gid=? AND (msg IS NULL OR msg<?)").all(gid, id)) {
      if (names.includes(a.agent) || (a.msg && refs.includes(a.msg)) || (a.task && new RegExp(`(^|[^\\d])${fmtT(a.task)}(?!\\d)`).test(text)))
        { q("UPDATE inbox SET done=1, outcome='replied' WHERE id=?").run(a.id); n++; }
    }
    return n;
  }

  function sweepAnswered() {
    for (const a of q("SELECT DISTINCT gid, msg FROM inbox WHERE done=0 AND kind IN ('ask','error') AND msg IS NOT NULL").all())
      for (const m of q("SELECT id, sender, text FROM messages WHERE gid=? AND id>? AND kind='chat' ORDER BY id").all(a.gid, a.msg)) {
        if (!userLike(m.sender)) continue;
        clearAnswered(a.gid, m.id, m.text, parseMentions(m.text, a.gid, m.sender).names, parseRefs(m.text).refs);
      }
  }
  function postMessage({ gid, sender, text, replyTo = null, task = null, progress = false, kind = 'chat', noRoute = false, discuss = null, card = null }, foremanTarget = '') {
    text = String(text ?? '').trim(); if (!text) throw new Error('消息不能为空');
    if (!q('SELECT id FROM groups WHERE id=?').get(gid)) throw new Error('没有这个群');
    const cardJson = card ? JSON.stringify(card) : '';
    const pending = [];
    const out = tx(() => {
      // 管家单只派给选定的席位。群名、路径、原因中的 @、卡号或附件标记都视为字面内容。
      const { refs, files } = foremanTarget ? { refs: [], files: [] } : parseRefs(text);
      const r = q('INSERT INTO messages(gid, sender, text, kind, refs, files, reply_to, task, ts, card) VALUES(?,?,?,?,?,?,?,?,?,?)')
        .run(gid, sender, text, kind, JSON.stringify(refs), JSON.stringify(files), replyTo, task, now(), cardJson);
      const id = Number(r.lastInsertRowid);
      if (kind === 'chat' && userLike(sender) && CLIENT_HEAD.test(text)) q("UPDATE messages SET client_tag='甲方' WHERE id=?").run(id);
      q('UPDATE groups SET updated=? WHERE id=?').run(now(), gid);
      for (const f of files) q('UPDATE files SET msg=COALESCE(msg, ?), gid=COALESCE(gid, ?) WHERE id=?').run(id, gid, f);
      const { names, outside } = foremanTarget ? { names: [foremanTarget], outside: [] } : noRoute ? { names: [], outside: [] } : parseMentions(text, gid, sender);
      let created = [], route = null;
      if (!foremanTarget && userLike(sender) && kind === 'chat' && clearAnswered(gid, id, text, names, refs)) pending.push(() => emit('inbox', {}));
      if (userLike(sender)) {

        const dOpt = discuss || (DISC_TAG.test(stripQuoted(text)) ? {} : null);
        const did = dOpt && names.length >= 2 && kind === 'chat' ? openDiscussion(gid, id, names, dOpt.closer || closerFromText(text)) : 0;
        for (const a of names) created.push(createTask(gid, a, id, sender, !foremanTarget && text.includes('读全部'), { disc: did }, pending));
      } else {
        const t = task ? q('SELECT * FROM tasks WHERE id=?').get(task) : null;
        route = routeAgent({ gid, sender, msgId: id, text, t, names: names.filter(a => a !== sender), progress, pending });
        created = route.created;
      }
      return { id, outside, created, route };
    });
    for (const fn of pending) fn();
    const msg = msgOut(q('SELECT * FROM messages WHERE id=?').get(out.id));
    emit('message', { gid, msg });
    if (out.outside.length) sysMsg(gid, `${out.outside.join('、')} 不是本群成员，没有投递。需要的话先把它拉进群。`);
    return { msg, tasks: out.created, route: out.route };
  }

  function chainOut(c) {
    if (!c) return null;
    return { id: fmtC(c.id), n: c.id, gid: c.gid, rootTask: fmtT(c.root_task), opener: c.opener, cap: c.cap, rounds: c.rounds, status: c.status, updated: c.updated };
  }
  const getChainRow = n => q('SELECT * FROM chains WHERE id=?').get(n);
  function capFromText(text) { const m = /轮次\s*[≤<]=?\s*(\d{1,2})/.exec(String(text || '')); return m ? Math.min(20, Number(m[1])) : null; }
  function openChain(gid, t, opener, groupCap) {
    const rootText = q('SELECT text FROM messages WHERE id=?').get(t.msg)?.text;
    const cap = capFromText(rootText) ?? groupCap;
    const r = q('INSERT INTO chains(gid, root_task, opener, cap, rounds, status, created, updated) VALUES(?,?,?,?,0,?,?,?)').run(gid, t.id, opener, cap, 'open', now(), now());
    const n = Number(r.lastInsertRowid);
    q('UPDATE tasks SET chain=? WHERE id=?').run(n, t.id);
    emit('groups', {});
    return getChainRow(n);
  }
  function setChain(n, patch) {
    const c = getChainRow(n);
    q('UPDATE chains SET cap=?, rounds=?, status=?, updated=? WHERE id=?').run(patch.cap ?? c.cap, patch.rounds ?? c.rounds, patch.status ?? c.status, now(), n);
    emit('groups', {});
    return getChainRow(n);
  }
  function propose(gid, sender, target, msgId, reason = '', chain = null) {
    const C_ = chain ? fmtC(chain.id) : '';
    const text = {
      '': `${sender} 想让 ${target} 接手 ${fmtM(msgId)}`,
      capped: `${C_} 已用满 ${chain?.cap} 轮，${sender} 想继续问 ${target}（${fmtM(msgId)}）`,
      offline: `${target} 没在守候，${sender} 在 ${C_} 里问它的 ${fmtM(msgId)} 转你批`,
      burst: `${C.autoBurstWinMin} 分钟内自动投递已满 ${C.autoBurstMax} 次，${sender} 问 ${target}（${fmtM(msgId)}）转你批`,
      halted: `${C_} 已被你停止，${sender} 想让 ${target} 接手 ${fmtM(msgId)}`,
      fanout: `一次最多直接问 ${C.autoFanoutMax} 人，${sender} 想让 ${target} 接手 ${fmtM(msgId)}`,
      side: `${sender} 在答复里又点了 ${target}（${fmtM(msgId)}）；答复里不起新问题，转你批`,
      noask: `${sender} 的职位权限不能直接提问，想让 ${target} 接手 ${fmtM(msgId)}`,
    }[reason];
    q('INSERT INTO inbox(kind, gid, agent, msg, text, data, ts) VALUES(?,?,?,?,?,?,?)').run('proposal', gid, sender, msgId, text,
      JSON.stringify({ target, reason, chain: chain?.id ?? null }), now());
    emit('inbox', {});
  }
  const REASON_NOTE = { '': '转成提议卡，等用户同意', capped: '轮次已用满，转成提议卡', offline: '对方没在守候，转成提议卡', burst: '自动投递太频繁，转成提议卡',
    halted: '对话链已被用户停止，转成提议卡', fanout: `一次最多直接问 ${C.autoFanoutMax} 人，多出的转成提议卡`, side: '答复里不起新问题，转成提议卡', noask: '你的职位权限不能直接提问，转成提议卡' };
  function openInChain(n, exceptTask) {
    return q(`SELECT COUNT(*) n FROM tasks WHERE chain=? AND kind IN ('ask','answer') AND status IN ('queued','delivered','working') AND id<>?`).get(n, exceptTask ?? 0).n;
  }
  function routeAgent({ gid, sender, msgId, text, t, names, progress, pending }) {
    const res = { created: [], notes: [], keepOpen: false };
    const note = (s) => res.notes.push(s);
    const proposeAll = (list, reason, chain) => { for (const a of list) propose(gid, sender, a, msgId, reason, chain); if (list.length) note(`@${list.join(' @')}：${REASON_NOTE[reason]}`); };
    let chain = t?.chain ? getChainRow(t.chain) : null;
    const sp = permsOf(q('SELECT perms FROM members WHERE gid=? AND agent=?').get(gid, sender));
    if (sp.readonly && names.length) { note(`只读席位不能点名，@${names.join(' @')} 已忽略`); names = []; }

    if (t?.kind === 'ask' && chain) {
      if (progress) { proposeAll(names.filter(a => a !== t.from_agent), 'side', chain); note('只是进度，答复还没送回'); return res; }
      if (chain.status === 'halted') note(`${fmtC(chain.id)} 已被用户停止，答复只留在群里`);
      else {
        const id = createTask(gid, t.from_agent, msgId, sender, false, { chain: chain.id, kind: 'answer', from: sender, auto: 1, askTask: t.id, dedup: `answer:${t.id}` }, pending);
        if (id) { res.created.push(id); note(`答复已自动送回 ${t.from_agent}（${id}）`); } else note('这张 ask 单已经答复过，没有重复送');
      }
      proposeAll(names.filter(a => a !== t.from_agent), 'side', chain);
      return res;
    }

    if (t?.kind === 'answer' && chain && !names.length) {
      note(`已确认 ${t.from_agent} 的答复（不再通知对方）`);
      const left = openInChain(chain.id, t.id);
      if (left && chain.status !== 'halted') note(`${fmtC(chain.id)} 里还有 ${left} 个问答没处理完，暂不收口`);
      if (chain.status === 'open' && !left) {
        setChain(chain.id, { status: 'closed' });
        const rd = getDisc(q('SELECT disc FROM tasks WHERE id=?').get(chain.root_task)?.disc);
        sysMsg(gid, `${fmtC(chain.id)} 已收口（${chain.rounds}/${chain.cap} 轮）。${chain.opener} 会在 ${fmtT(chain.root_task)} 上${rd ? `交结论，汇给 ${fmtD(rd.id)} 的收口人 ${rd.closer}` : '给你结论'}`);
        note(`${fmtC(chain.id)} 已收口；记得在根任务 ${fmtT(chain.root_task)} 上给用户交结论`);
      }
      return res;
    }
    if (!names.length) return res;
    if (!sp.ask) { proposeAll(names, 'noask', chain); return res; }

    const g = q('SELECT auto_cap FROM groups WHERE id=?').get(gid);
    const groupCap = g?.auto_cap || 0;
    if (!chain && groupCap > 0 && t && (t.kind || 'user') === 'user' && userLike(t.by)) chain = openChain(gid, t, sender, groupCap);
    if (!chain || groupCap <= 0) {
      proposeAll(names, '', null);
      if (groupCap > 0) note(t ? `${fmtT(t.id)} 不是用户派给你的单，点名只能转提议卡` : '这条没带 --task，点名只能转提议卡；要直接提问，请在用户派给你的单上 reply --task');
      return res;
    }
    if (chain.status === 'halted') { proposeAll(names, 'halted', chain); return res; }
    if (chain.status === 'closed') chain = setChain(chain.id, { status: 'open' });
    if (chain.rounds >= chain.cap) {
      if (chain.status !== 'capped') {
        chain = setChain(chain.id, { status: 'capped' });
        sysMsg(gid, `${fmtC(chain.id)} 已到 ${chain.cap} 轮上限，暂停自动投递。已发出的问题仍可答复`);
        q('INSERT INTO inbox(kind, gid, agent, task, msg, text, data, ts) VALUES(?,?,?,?,?,?,?,?)').run('chain_cap', gid, sender, chain.root_task, msgId,
          `${fmtC(chain.id)}（${fmtT(chain.root_task)}）已用满 ${chain.cap} 轮`, JSON.stringify({ chain: chain.id }), now());
        emit('inbox', {});
      }
      proposeAll(names, 'capped', chain);
      note(`请在根任务 ${fmtT(chain.root_task)} 上给用户交当前结论和待定点`);
      return res;
    }

    const recent = q(`SELECT COUNT(*) n FROM tasks WHERE gid=? AND auto=1 AND kind='ask' AND created>?`).get(gid, now() - C.autoBurstWinMin * 60000).n;
    if (recent >= C.autoBurstMax) { proposeAll(names, 'burst', chain); return res; }

    const direct = names.slice(0, C.autoFanoutMax);
    const away = direct.filter(a => { const m = q('SELECT * FROM members WHERE gid=? AND agent=?').get(gid, a); return !(m && ['waiting', 'working'].includes(seatStatus(m).state)); });
    proposeAll(names.slice(C.autoFanoutMax), 'fanout', chain);
    if (direct.length) {
      const h = crypto.createHash('sha1').update(text).digest('hex').slice(0, 12);
      const made = direct.map(a => [a, createTask(gid, a, msgId, sender, false, { chain: chain.id, kind: 'ask', from: sender, auto: 1, dedup: `ask:${t.id}:${a}:${h}` }, pending)]).filter(x => x[1]);
      if (made.length) {
        chain = setChain(chain.id, { rounds: chain.rounds + 1 });
        res.created.push(...made.map(x => x[1]));
        res.keepOpen = (t.kind || 'user') === 'user';
        note(`已直接问 ${made.map(([a, id]) => `${a}（${id}）`).join('、')}，${fmtC(chain.id)} 第 ${chain.rounds}/${chain.cap} 轮；答复会自动送回你`);
        const queued = away.filter(a => made.some(([b]) => b === a));
        if (queued.length) note(`@${queued.join(' @')} 现在没在守候，单子已排队，它开始守候就会领到`);
      } else note('同样的问题已经发过，没有重复投递');
    }
    return res;
  }
  function stopChain(id) {
    const n = Number(String(id).replace(/^C/i, '')); const c = getChainRow(n); if (!c) throw new Error('没有这条对话链');
    if (c.status === 'halted') return chainOut(c);
    const open = q(`SELECT id, agent FROM tasks WHERE chain=? AND kind IN ('ask','answer') AND status IN ('queued','delivered','working')`).all(n);
    for (const t of open) { setTask(t.id, 'cancelled'); cancelWakes(t.id); }
    const out = setChain(n, { status: 'halted' });
    q(`UPDATE inbox SET done=1 WHERE done=0 AND kind IN ('chain_cap','proposal') AND json_extract(data,'$.chain')=?`).run(n);
    sysMsg(c.gid, `用户停止了 ${fmtC(n)}（${fmtT(c.root_task)}）${open.length ? '，作废 ' + open.map(t => fmtT(t.id)).join('、') : ''}。${c.opener} 请在 ${fmtT(c.root_task)} 上交当前结论`);
    emit('inbox', {});
    return chainOut(out);
  }
  function extendChain(id, by = 1) {
    const n = Number(String(id).replace(/^C/i, '')); const c = getChainRow(n); if (!c) throw new Error('没有这条对话链');
    if (c.status === 'halted') throw new Error('这条链已停止');
    const out = setChain(n, { cap: c.cap + by, status: 'open' });
    q(`UPDATE inbox SET done=1 WHERE done=0 AND kind='chain_cap' AND json_extract(data,'$.chain')=?`).run(n);
    sysMsg(c.gid, `用户给 ${fmtC(n)} 加了 ${by} 轮（现在 ${out.rounds}/${out.cap}）`);
    emit('inbox', {});
    return chainOut(out);
  }

  const fmtD = n => 'D' + n;
  const DISC_TAG = /#讨论/;
  function closerFromText(text) { const m = /收口[:：]\s*@?([^\s，,。；;）)]+)/.exec(stripQuoted(String(text || ''))); return m ? m[1].toLowerCase() : ''; }
  function pickCloser(gid, names, want) {
    const rows = q('SELECT agent, role FROM members WHERE gid=?').all(gid);
    if (want) { const hit = rows.find(r => r.agent === want || (r.role && r.role.toLowerCase() === want)); if (hit) return hit.agent; }
    for (const role of ['收口', '中台']) { const hit = rows.find(r => r.role === role); if (hit) return hit.agent; }
    return names[0];
  }
  const getDisc = n => n ? q('SELECT * FROM discussions WHERE id=?').get(n) : null;
  function latestConclusions(did) {
    const out = new Map();
    for (const r of q('SELECT agent, msg FROM disc_conclusions WHERE did=? ORDER BY id').all(did)) out.set(r.agent, r.msg);
    return out;
  }
  function discOut(d) {
    if (!d) return null;
    const seats = JSON.parse(d.seats || '[]'), got = latestConclusions(d.id);
    const need = seats.filter(a => a !== d.closer);
    return { id: fmtD(d.id), n: d.id, gid: d.gid, msg: fmtM(d.msg), closer: d.closer, seats, status: d.status, stale: !!d.stale,
      submitted: seats.filter(a => got.has(a)), missing: need.filter(a => !got.has(a)),
      conclusions: Object.fromEntries([...got].map(([a, m]) => [a, fmtM(m)])),
      summaryTask: d.summary_task ? fmtT(d.summary_task) : null, summaryMsg: d.summary_msg ? fmtM(d.summary_msg) : null, updated: d.updated };
  }
  function openDiscussion(gid, msg, names, want) {
    const closer = pickCloser(gid, names, want);
    const r = q('INSERT INTO discussions(gid, msg, closer, seats, status, created, updated) VALUES(?,?,?,?,?,?,?)').run(gid, msg, closer, JSON.stringify(names), 'collecting', now(), now());
    const n = Number(r.lastInsertRowid);
    sysMsg(gid, `集体讨论 ${fmtD(n)}（${fmtM(msg)}）：${names.join('、')} 各自在自己的单上交结论，收口人 ${closer}。到齐后（或你点「结束征集」）只给 ${closer} 建一张汇总单`);
    emit('groups', {});
    return n;
  }
  function createSummary(d, why) {
    const o = discOut(d);
    const m = sysMsg(d.gid, `${fmtD(d.id)} 征集结束（${why}；已交 ${o.submitted.length}/${o.seats.length}${o.missing.length ? '，未交：' + o.missing.join('、') : ''}）。${d.closer} 请汇总`);
    const id = createTask(d.gid, d.closer, m.n, 'system', false, { kind: 'summary', disc: d.id, dedup: `disc:${d.id}` });
    q('UPDATE discussions SET status=?, summary_task=COALESCE(summary_task, ?), updated=? WHERE id=?').run('summarizing', id ? parseT(id) : null, now(), d.id);
    emit('groups', {});
    return id;
  }

  function discAfterReply(t, msgN) {
    const d = getDisc(t.disc); if (!d) return null;
    if (t.kind === 'summary') {
      q('UPDATE discussions SET status=?, summary_msg=?, stale=0, updated=? WHERE id=?').run('done', msgN, now(), d.id);
      sysMsg(d.gid, `${fmtD(d.id)} 汇总已交：${fmtM(msgN)}`);
      emit('groups', {});
      return `${fmtD(d.id)} 汇总已记下`;
    }
    q('INSERT INTO disc_conclusions(did, agent, msg, ts) VALUES(?,?,?,?)').run(d.id, t.agent, msgN, now());
    q('UPDATE discussions SET updated=? WHERE id=?').run(now(), d.id);
    emit('groups', {});
    if (d.status === 'done' && t.agent !== d.closer) {

      q('UPDATE discussions SET stale=1 WHERE id=?').run(d.id);
      const m = sysMsg(d.gid, `${fmtD(d.id)}：${t.agent} 更新了结论（${fmtM(msgN)}），汇总 ${d.summary_msg ? fmtM(d.summary_msg) : ''} 待更新。${d.closer} 请更新`);
      createTask(d.gid, d.closer, m.n, 'system', false, { kind: 'summary', disc: d.id, dedup: `disc:${d.id}:fix:${msgN}` });
      return `结论已记进 ${fmtD(d.id)}；汇总已交过，已提醒 ${d.closer} 更新`;
    }
    if (d.status === 'collecting') {
      const o = discOut(getDisc(d.id));
      if (!o.missing.length) { createSummary(getDisc(d.id), '都交了'); return `结论已记进 ${fmtD(d.id)}，全部到齐，已派汇总单给 ${d.closer}`; }
      return `结论已记进 ${fmtD(d.id)}（已交 ${o.submitted.length}/${o.seats.length}，还差 ${o.missing.join('、')}），收口人 ${d.closer} 会统一汇总`;
    }
    return `结论已记进 ${fmtD(d.id)}，${d.closer} 汇总时会看到`;
  }
  function endCollect(id) {
    const d = getDisc(Number(String(id).replace(/^D/i, ''))); if (!d) throw new Error('没有这次讨论');
    if (d.status !== 'collecting') return discOut(d);
    createSummary(d, '用户结束征集');
    return discOut(getDisc(d.id));
  }
  function discSection(d) {
    const o = discOut(d), got = latestConclusions(d.id);
    const lines = ['', `## ${o.id} 各方结论（最新一条为准）`];
    for (const a of o.seats) {
      const mid = got.get(a); const m = mid && q('SELECT text FROM messages WHERE id=?').get(mid);
      lines.push(mid ? `- ${a}（${fmtM(mid)}）：${clip(m?.text || '', C.refKB)}` : `- ${a}：${a === d.closer ? '（你自己）' : '还没交'}`);
    }
    const roots = q("SELECT id FROM tasks WHERE disc=? AND kind='user'").all(d.id).map(r => r.id);
    const open = roots.length ? q(`SELECT t.id, t.agent, t.from_agent FROM tasks t JOIN tasks r ON r.chain=t.chain AND r.id IN (${roots.join(',')})
      WHERE t.kind='ask' AND t.status IN ('queued','delivered','working')`).all() : [];
    if (open.length) lines.push('', '## 还没答的问答', ...open.map(x => `- ${fmtT(x.id)}：${x.from_agent} 问 ${x.agent}`));
    return lines;
  }
  const listDiscussions = gid => q('SELECT * FROM discussions WHERE gid=? AND (status<>? OR stale=1 OR updated>?) ORDER BY id DESC LIMIT 5').all(gid, 'done', now() - 3600000).map(discOut);

  const DAY = 86400000;

  addCol('recurrings', 'every_updates', 'INTEGER DEFAULT 0');
  addCol('recurrings', 'updates', 'INTEGER DEFAULT 0');
  addCol('recurrings', 'auto', 'INTEGER DEFAULT 0');
  addCol('recurrings', 'last_msg', 'INTEGER');
  function recurOut(r) {
    const next = r.every_days > 0 ? (r.last_run || r.created) + r.every_days * DAY : null;
    const dueDays = next != null && next <= now(), dueUpd = r.every_updates > 0 && r.updates >= r.every_updates;
    return { id: r.id, gid: r.gid, name: r.name, text: r.text, runner: r.runner, reviewer: r.reviewer, everyDays: r.every_days, everyUpdates: r.every_updates || 0,
      updates: r.updates || 0, auto: !!r.auto, lastRun: r.last_run || null, next, due: dueDays || dueUpd, dueBy: dueUpd ? 'updates' : dueDays ? 'days' : null };
  }
  const listRecurrings = gid => q('SELECT * FROM recurrings WHERE gid=? ORDER BY id').all(gid).map(recurOut);
  function saveRecurring(gid, b = {}) {
    const clean = (v, n) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
    const name = clean(b.name, 30), text = String(b.text ?? '').trim().slice(0, 2000), runner = clean(b.runner, 30).replace(/^@/, ''), reviewer = clean(b.reviewer, 30).replace(/^@/, '');

    const upd = Math.max(0, Math.min(1000, Math.floor(Number(b.everyUpdates) || 0)));
    const every = b.everyDays === '' || b.everyDays === 0 || b.everyDays === '0' ? 0 : Math.max(1, Math.min(365, Number(b.everyDays) || (upd ? 0 : 30)));
    const auto = b.auto ? 1 : 0;
    if (!name || !text || !runner) throw new Error('名称、内容、执行人都要填');
    if (!every && !upd) throw new Error('「每几天」和「台账更新满几次」至少填一个');
    if (reviewer && reviewer === runner) throw new Error('执行人和审核人不能是同一个（A 跑 B 审）');
    for (const who of [runner, reviewer].filter(Boolean)) if (!parseMentions('@' + who, gid).names.length) throw new Error(`${who} 不是本群成员或职位`);
    if (b.id) q('UPDATE recurrings SET name=?, text=?, runner=?, reviewer=?, every_days=?, every_updates=?, auto=? WHERE id=? AND gid=?').run(name, text, runner, reviewer, every, upd, auto, Number(b.id), gid);
    else q('INSERT INTO recurrings(gid, name, text, runner, reviewer, every_days, every_updates, auto, created) VALUES(?,?,?,?,?,?,?,?,?)').run(gid, name, text, runner, reviewer, every, upd, auto, now());
    emit('groups', {});
    return listRecurrings(gid);
  }
  function deleteRecurring(id) { q('DELETE FROM recurrings WHERE id=?').run(Number(id)); emit('groups', {}); }

  function runRecurring(id, why = '') {
    const r = q('SELECT * FROM recurrings WHERE id=?').get(Number(id)); if (!r) throw new Error('没有这个定期派活');
    const review = r.reviewer ? `\n\n做完后用 reply --task <本单> --to ${r.reviewer} --brief "请审：…" 交给 ${r.reviewer} 审（A 跑 B 审）；${r.reviewer} 审完答复，你再在本单上给用户交结论。` : '';
    const since = r.last_run ? `\n\n上次跑是 ${new Date(r.last_run).toLocaleString('zh-CN', { hour12: false })}${r.last_msg ? `（${fmtM(r.last_msg)}）` : ''}，只看那之后的。` : '';
    const out = postMessage({ gid: r.gid, sender: 'user', text: `@${r.runner} 【${r.name}${why ? '·' + why : ''}】${r.text}${since}${review}` });
    q('UPDATE recurrings SET last_run=?, reminded=0, updates=0, last_msg=? WHERE id=?').run(now(), Number(out?.msg?.n) || null, r.id);
    q("UPDATE inbox SET done=1, outcome='done' WHERE done=0 AND kind='recurring' AND json_extract(data,'$.id')=?").run(r.id);
    emit('groups', {}); emit('inbox', {});
    return out;
  }
  const recurRule = o => [o.everyDays ? `每 ${o.everyDays} 天` : '', o.everyUpdates ? `台账更新满 ${o.everyUpdates} 次` : ''].filter(Boolean).join(' 或 ');
  function recurSweep(onlyGid = null) {
    const rows = onlyGid ? q('SELECT * FROM recurrings WHERE gid=?').all(onlyGid) : q('SELECT * FROM recurrings').all();
    for (const r of rows) {
      const o = recurOut(r); if (!o.due) continue;
      if (r.auto) {

        if (r.last_msg && q("SELECT 1 FROM tasks WHERE msg=? AND status IN ('queued','delivered','working')").get(r.last_msg)) continue;
        try { runRecurring(r.id, o.dueBy === 'updates' ? `自动 · 台账更新满 ${r.every_updates} 次` : `自动 · 每 ${r.every_days} 天`); }
        catch (e) { console.error('[recur auto]', r.id, e.message); }
        continue;
      }
      if (r.reminded) continue;
      q('INSERT INTO inbox(kind, gid, agent, text, data, ts) VALUES(?,?,?,?,?,?)').run('recurring', r.gid, r.runner, `「${r.name}」到点了（${recurRule(o)}）：去 ${fmtS(r.gid)} 群头点「现在跑」`, JSON.stringify({ id: r.id }), now());
      q('UPDATE recurrings SET reminded=1 WHERE id=?').run(r.id);
      emit('inbox', {});
    }
  }

  function hubUpdated(gid) {
    const n = q('UPDATE recurrings SET updates=updates+1 WHERE gid=? AND every_updates>0').run(gid).changes;
    if (n) { emit('groups', {}); recurSweep(gid); }
  }

  const listMessages = (gid, { before = null, limit = 80, quiet = true } = {}) => {
    const qf = quiet ? '' : ' AND hub_quiet=0';
    return (before ? q(`SELECT * FROM messages WHERE gid=? AND id<?${qf} ORDER BY id DESC LIMIT ?`).all(gid, before, limit) : q(`SELECT * FROM messages WHERE gid=?${qf} ORDER BY id DESC LIMIT ?`).all(gid, limit))
      .reverse().map(msgOut);
  };
  const getMessage = id => msgOut(q('SELECT * FROM messages WHERE id=?').get(id));

  const fileAnnotations = (gid, n) => q("SELECT * FROM messages WHERE gid=? AND kind='chat' AND sender='user' AND recalled IS NULL AND text LIKE ? ORDER BY id")
    .all(gid, `%批注 ${fmtF(n)}%`).filter(r => new RegExp(`批注 ${fmtF(n)}(?!\\d)`).test(r.text)).map(msgOut);

  function shotMentions(gid, re, limit = 12) {
    const out = [];
    for (const r of q("SELECT * FROM messages WHERE gid=? AND kind='chat' AND recalled IS NULL AND sender IN ('user') ORDER BY id DESC LIMIT 3000").all(gid)) {
      if (!re.test(r.text)) continue;
      out.push({ id: fmtM(r.id), ts: r.ts, text: r.text, edited: !!r.edited, client: r.client_tag ? (r.client_card || '待记入') : '' });
      if (out.length >= limit) break;
    }
    return out;
  }

  db.exec('CREATE TABLE IF NOT EXISTS deliveries(key TEXT PRIMARY KEY, gid INTEGER, agent TEXT, shot TEXT, version TEXT, msg INTEGER, result TEXT, ts INTEGER)');
  const findDelivery = key => q('SELECT * FROM deliveries WHERE key=?').get(key);
  const saveDelivery = d => q('INSERT OR REPLACE INTO deliveries(key,gid,agent,shot,version,msg,result,ts) VALUES(?,?,?,?,?,?,?,?)').run(d.key, d.gid, d.agent, d.shot, d.version, d.msg || null, d.result, now());

  function createTask(gid, agent, msg, by, readAll, { chain = 0, kind = 'user', from = null, auto = 0, askTask = null, dedup = null, disc = 0 } = {}, pending = null) {
    const t = now();
    const r = q('INSERT OR IGNORE INTO tasks(gid, agent, msg, by, status, read_all, created, updated, chain, kind, from_agent, auto, ask_task, dedup, disc) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(gid, agent, msg, by, 'queued', readAll ? 1 : 0, t, t, chain, kind, from, auto, askTask, dedup, disc || 0);
    if (!r.changes) return null;
    const id = Number(r.lastInsertRowid);
    const wake = () => {
      emit('task', { gid });
      const sk = seatKey(gid, agent);
      const w = waiting.get(sk);
      if (!rotatingSeats.has(sk) && w && w.waiters.size) { const fn = w.waiters.values().next().value; w.waiters.delete(fn); fn(); }
      else setImmediate(() => { try { maybeWake(gid, agent, id); } catch (e) { console.error('[wake]', e.message); } }); // 没人守候或正在接班：按登记的唤起方式去叫
    };
    if (pending) pending.push(wake); else wake();
    return fmtT(id);
  }

  const wakeDir = path.join(dataDir, 'wake'); fs.mkdirSync(wakeDir, { recursive: true });
  const BOOT_AT = now();
  q("UPDATE wakes SET status='unknown' WHERE status='running'").run();
  const claimMs = agent => ((agents()[agent]?.wakeTimeoutSec || C.wakeClaimSec || 120) * 1000);

  const inflightWake = new Map();
  const rotatingSeats = new Set();
  const activeWake = (gid, agent) => inflightWake.get(seatKey(gid, agent)) || q("SELECT * FROM wakes WHERE gid=? AND agent=? AND status IN ('running','sent','unknown') ORDER BY id DESC LIMIT 1").get(gid, agent);
  const remindText = (gid, agent, taskN) => `agent desk：你在 ${fmtS(gid)} 有新派活 ${fmtT(taskN)}。请读取：desk_read_task（seat=${fmtS(gid)}/${agent}, task=${fmtT(taskN)}），或运行 node "${path.join(config.toolDir || '', 'desk.mjs')}" task ${fmtT(taskN)} --seat ${fmtS(gid)}/${agent}`;
  function seatBusy(gid, agent) {
    const m = q('SELECT * FROM members WHERE gid=? AND agent=?').get(gid, agent); if (!m) return true;

    return ['waiting', 'working', 'stuck'].includes(seatStatus(m).state);
  }

  function killTree(pid) {
    if (!pid) return;
    try { if (process.platform === 'win32') spawn('taskkill', ['/T', '/F', '/PID', String(pid)], { windowsHide: true }); else process.kill(-pid, 'SIGKILL'); }
    catch { try { process.kill(pid); } catch {  } }
  }
  function alertWake(w, kind, reason) {
    const T = fmtT(w.task), seat = `${fmtS(w.gid)}/${w.agent}`;
    const text = { wake_fail: `唤起 ${w.agent} 失败（${T}）：${reason}`, wake_unclaimed: `已唤起 ${w.agent}，但 ${reason}（${T}）`, watch_lost: w.busy ? `${seat} 手上的单还没交，${T} 在排队：${reason}` : `${seat} 没在守候：${reason}（${T}）` }[kind];
    if (q('SELECT 1 FROM inbox WHERE done=0 AND kind=? AND task=?').get(kind, w.task)) return;
    sysMsg(w.gid, text + (w.log ? `。日志：${w.log}` : ''));
    const msg = q('SELECT msg FROM tasks WHERE id=?').get(w.task)?.msg ?? null;
    q('INSERT INTO inbox(kind, gid, agent, task, msg, text, data, ts) VALUES(?,?,?,?,?,?,?,?)').run(kind, w.gid, w.agent, w.task, msg, text,
      JSON.stringify({ wake: w.id || null, reason, log: w.log || null, copy: remindText(w.gid, w.agent, w.task) }), now());
    emit('inbox', {});
  }
  function cancelWakes(taskN) {
    q("UPDATE wakes SET status='cancelled' WHERE task=? AND status IN ('running','sent','unknown','unclaimed','failed')").run(taskN);
    const r = q("UPDATE inbox SET done=1, outcome='recalled' WHERE done=0 AND task=? AND kind IN ('wake_fail','wake_unclaimed','watch_lost','rotate_unknown')").run(taskN);
    if (r.changes) emit('inbox', {});
  }
  function failWake(id, reason, code = null) {
    const t = now();
    const cur = q('SELECT status, task FROM wakes WHERE id=?').get(id);
    const task = cur ? q('SELECT status FROM tasks WHERE id=?').get(cur.task) : null;
    if (cur?.status === 'cancelled' || task?.status === 'cancelled') {
      q("UPDATE wakes SET status='cancelled', cmd_status='failed', cmd_ended=?, ended=COALESCE(ended, ?), code=?, reason=? WHERE id=?").run(t, t, code, reason, id);
      return;
    }
    if (cur?.status === 'claimed') {
      q("UPDATE wakes SET cmd_status='failed', cmd_ended=?, ended=COALESCE(ended, ?), code=?, reason=? WHERE id=?").run(t, t, code, reason, id);
      return;
    }
    q("UPDATE wakes SET status='failed', cmd_status='failed', cmd_ended=?, ended=?, code=?, reason=? WHERE id=?").run(t, t, code, reason, id);
    alertWake(q('SELECT * FROM wakes WHERE id=?').get(id), 'wake_fail', reason);
  }
  function drainQueuedWake(gid, agent) {
    if (agents()[agent]?.wake !== 'E') return;
    if (seatBusy(gid, agent) || activeWake(gid, agent)) return;
    const next = q(`SELECT t.id FROM tasks t WHERE t.gid=? AND t.agent=? AND t.status='queued'
      AND NOT EXISTS (SELECT 1 FROM wakes w WHERE w.task=t.id) ORDER BY t.id LIMIT 1`).get(gid, agent);
    if (next) maybeWake(gid, agent, next.id);
  }
  function maybeWake(gid, agent, taskN, { force = false, tries = 1, skipAutoRotate = false } = {}) {
    const A = agents()[agent];
    if (C.enableCodexWake !== true || A?.wake !== 'E' || !A.wakeCmd) return null;
    if (q('SELECT archived FROM groups WHERE id=?').get(gid)?.archived) return null;
    const t = q('SELECT status FROM tasks WHERE id=? AND gid=? AND agent=?').get(taskN, gid, agent);
    if (!t || !['queued', 'delivered'].includes(t.status)) return null;
    const sk = seatKey(gid, agent);
    if (inflightWake.has(sk) || rotatingSeats.has(sk)) return null; // 同席位已有在途命令或正在接班，等其结束后再处理排队单
    if (!force && seatBusy(gid, agent)) return null;
    if (activeWake(gid, agent)) return null;
    const m = q('SELECT * FROM members WHERE gid=? AND agent=?').get(gid, agent);
    const session = String(m?.session || '');
    // 仅在授权且空闲时检查上一轮输入用量，按阈值尝试自动接班。
    if (!force && !skipAutoRotate && tries === 1 && autoRotateEnabled && session && UUID_RE.test(session) && isCodexSeat(m, A) && !sharedSession(session)) {
      const busyTasks = q("SELECT COUNT(*) n FROM tasks WHERE gid=? AND agent=? AND status IN ('delivered','working')").get(gid, agent).n;
      if (busyTasks === 0) {
        const tok = readLatestTurnInputTokens(session);
        if (tok.found && tok.inputTokens >= autoRotateTokens) {
          rotateSeat(gid, agent, { by: 'auto', auto: true, reason: `单轮上下文 ${tok.inputTokens} >= ${autoRotateTokens}`, pendingTask: taskN })
            .then(res => {
              // 已切绑成功、投递结果未知、或已被后续操作取代（防重复派发）、任务/席位/绑定状态已变化、或失败未回滚时，绝不退回旧窗重唤
              if (res?.rotated || res?.unknown || res?.superseded) return;
              if (res?.skipped && ['task_state_changed', 'task_not_queued', 'member_removed', 'seat_state_changed', 'concurrent_change'].includes(res.skipped)) return;
              if (res?.failed && res?.rolledBack === false) return;
              maybeWake(gid, agent, taskN, { force, tries, skipAutoRotate: true });
            })
            .catch(() => {
              const curT = q('SELECT status FROM tasks WHERE id=?').get(taskN);
              const curM = q('SELECT session FROM members WHERE gid=? AND agent=?').get(gid, agent);
              if (curT?.status === 'queued' && String(curM?.session || '').toLowerCase() === session.toLowerCase()) {
                maybeWake(gid, agent, taskN, { force, tries, skipAutoRotate: true });
              }
            });
          return null;
        }
      }
    }
    const vars = { seat: `${fmtS(gid)}/${agent}`, task: fmtT(taskN), session, group: fmtS(gid) };
    const argv = [process.execPath, path.join(config.toolDir, 'adapters', 'codex-wake.mjs'), vars.seat, vars.task, vars.session];
    const cmd = argv.map(a => /[\s"]/.test(a) || !a ? JSON.stringify(a) : a).join(' ');
    const id = Number(q("INSERT INTO wakes(gid, agent, task, cmd, status, started, tries) VALUES(?,?,?,?,'running',?,?)").run(gid, agent, taskN, cmd, now(), tries).lastInsertRowid);
    const log = path.join(wakeDir, `${fmtT(taskN)}-W${id}.log`);
    q('UPDATE wakes SET log=? WHERE id=?').run(log, id);
    if (!session) { failWake(id, `席位没登记会话 ID，请用 desk join ${fmtS(gid)}/${agent} --session <会话ID>`); return id; }
    if (sharedSession(session)) { failWake(id, '旧库中多个席位绑定同一会话，请先用 join --takeover 分别绑定独立会话'); return id; }
    if (!UUID_RE.test(session) || !isCodexSeat(m, A)) { failWake(id, '方式 E 仅支持已绑定有效会话 UUID 的 Codex 席位'); return id; }
    let out = '', err = '', done = false, timer = null;
    const firstErr = () => (err.split(/\r?\n/).find(l => l.trim()) || '').trim().slice(0, 200);

    const unknownWake = (reason, code = null) => {
      const ts = now();
      const cur = q('SELECT status, task FROM wakes WHERE id=?').get(id);
      const task = cur ? q('SELECT status FROM tasks WHERE id=?').get(cur.task) : null;
      const cancelled = cur?.status === 'cancelled' || task?.status === 'cancelled';
      q("UPDATE wakes SET status=CASE WHEN ? THEN 'cancelled' WHEN status='running' THEN 'unknown' ELSE status END, cmd_status='unknown', sent=COALESCE(sent, ?), cmd_ended=?, ended=COALESCE(ended, ?), code=?, reason=? WHERE id=? AND status IN ('running','claimed','cancelled')").run(cancelled ? 1 : 0, ts, ts, ts, code, reason, id);
      emit('task', { gid });
    };
    const finish = (code, reason, unknown = false) => {
      if (done) return; done = true; clearTimeout(timer);
      if (inflightWake.get(sk)?.id === id) inflightWake.delete(sk);
      try { fs.writeFileSync(log, `$ ${cmd}\n# 退出码 ${code}\n--- stdout ---\n${out}\n--- stderr ---\n${err}\n`); } catch {  }
      if (unknown) unknownWake(reason, code);
      else if (reason) failWake(id, reason, code);
      else if (code === 0) {
        const ts = now();
        const cur = q('SELECT status, task FROM wakes WHERE id=?').get(id);
        const task = cur ? q('SELECT status FROM tasks WHERE id=?').get(cur.task) : null;
        const cancelled = cur?.status === 'cancelled' || task?.status === 'cancelled';
        q("UPDATE wakes SET status=CASE WHEN ? THEN 'cancelled' WHEN status='running' THEN 'sent' ELSE status END, cmd_status='sent', sent=COALESCE(sent, ?), cmd_ended=?, ended=COALESCE(ended, ?), code=0 WHERE id=? AND status IN ('running','claimed','cancelled')").run(cancelled ? 1 : 0, ts, ts, ts, id);
        emit('task', { gid });
      }
      else if (code === 3) unknownWake(firstErr() || '适配器报告投递结果未知', 3);
      else failWake(id, firstErr() || `退出码 ${code}`, code);
      drainQueuedWake(gid, agent);
    };
    inflightWake.set(sk, { id, task: taskN });
    let child;
    try {
      const env = { ...process.env, DESK_SEAT: vars.seat, DESK_TASK: vars.task, DESK_SESSION: vars.session, DESK_GROUP: vars.group };
      for (const k of Object.keys(env)) if (/^ANTIGRAVITY_|^AGENT_DESK_TOKEN$/i.test(k)) delete env[k];
      child = spawn(argv[0], argv.slice(1), { shell: false, windowsHide: true, cwd: config.toolDir || process.cwd(), env });
    } catch (e) { finish(null, '唤起命令起不来：' + e.message); return id; }
    timer = setTimeout(() => { killTree(child.pid); finish(null, `唤起命令 ${C.wakeRunSec || 60} 秒没返回，已强制结束整棵进程；结果未知，先看原单有没有被领`, true); }, (C.wakeRunSec || 60) * 1000);
    child.stdout?.on('data', d => { if (out.length < 65536) out += d; });
    child.stderr?.on('data', d => { if (err.length < 65536) err += d; });
    child.on('error', e => finish(null, '唤起命令起不来：' + e.message));
    child.on('close', code => finish(code, null));
    return id;
  }

  function markClaimed(taskN) {
    const task = q('SELECT status FROM tasks WHERE id=?').get(taskN);
    if (task?.status === 'cancelled') { cancelWakes(taskN); return; }
    const t = now();
    const latest = q('SELECT id, status FROM wakes WHERE task=? ORDER BY id DESC LIMIT 1').get(taskN);
    if (latest && ['running', 'sent', 'unknown', 'unclaimed', 'failed'].includes(latest.status)) {
      q("UPDATE wakes SET status='claimed', claimed_at=COALESCE(claimed_at, ?), ended=COALESCE(ended, ?) WHERE id=?").run(t, t, latest.id);
    }
    const r = q("UPDATE inbox SET done=1, outcome='claimed' WHERE done=0 AND task=? AND kind IN ('wake_fail','wake_unclaimed','watch_lost','rotate_unknown')").run(taskN);
    if (r.changes) emit('inbox', {});
  }
  function retryWake(taskN) {
    const t = q('SELECT * FROM tasks WHERE id=?').get(taskN); if (!t) throw new Error('没有这张单');
    if (!['queued', 'delivered'].includes(t.status)) throw new Error(`${fmtT(taskN)} 已经被领了（${t.status}），不用再唤起`);
    if (C.enableCodexWake !== true) throw new Error('方式 E 未启用');
    if (q('SELECT archived FROM groups WHERE id=?').get(t.gid)?.archived) throw new Error('群已归档，不能唤醒');
    if (agents()[t.agent]?.wake !== 'E') throw new Error(`${t.agent} 没登记唤起方式 E，只能复制提醒手动叫`);
    if (rotatingSeats.has(seatKey(t.gid, t.agent))) throw new Error(`${t.agent} 正在自动接班换窗，等完成后再试`);
    if (activeWake(t.gid, t.agent)) throw new Error(`${t.agent} 有一次唤起还在进行，等它出结果`);
    if (seatBusy(t.gid, t.agent)) throw new Error(`${t.agent} 当前正在守候或有在做的单，不能重试唤起`);
    q("UPDATE inbox SET done=1, outcome='retried' WHERE done=0 AND task=? AND kind IN ('wake_fail','wake_unclaimed','watch_lost','rotate_unknown')").run(taskN);
    const tries = (q('SELECT MAX(tries) n FROM wakes WHERE task=?').get(taskN)?.n || 0) + 1;
    const id = maybeWake(t.gid, t.agent, taskN, { force: false, tries });
    emit('inbox', {});
    return { wake: id, tries };
  }

  function wakeSweep() {
    const t = now();
    for (const w of q("SELECT * FROM wakes WHERE status IN ('sent','unknown')").all()) {
      const task = q('SELECT status FROM tasks WHERE id=?').get(w.task);
      if (!task || task.status === 'cancelled') { cancelWakes(w.task); continue; }
      if (!['queued', 'delivered'].includes(task.status)) { markClaimed(w.task); continue; }
      if (t - (w.sent || w.started) > claimMs(w.agent)) {
        q("UPDATE wakes SET status='unclaimed', ended=COALESCE(ended, ?) WHERE id=?").run(t, w.id);
        alertWake({ ...w }, 'wake_unclaimed', `${Math.round(claimMs(w.agent) / 1000)} 秒内没领单（可能是弹窗、登录过期或会话失效）`);
      }
    }

    const lostMs = watchLostSec * 1000;

    for (const r of q(`SELECT * FROM tasks WHERE status='queued' AND created<? AND created>?`).all(t - Math.min(30000, lostMs), BOOT_AT - 30 * 60000)) {
      const A = agents()[r.agent];
      if (seatBusy(r.gid, r.agent)) {

        const m = q('SELECT * FROM members WHERE gid=? AND agent=?').get(r.gid, r.agent);
        if (A?.wake === 'E' && m && seatStatus(m).state === 'stuck' && t - r.created > lostMs)
          alertWake({ gid: r.gid, agent: r.agent, task: r.id, busy: true }, 'watch_lost', `${fmtT(r.id)} 排队 ${Math.round((t - r.created) / 60000)} 分钟；它还有没交的单（可能在跑长任务），desk 没唤起它`);
        continue;
      }
      if (A?.wake === 'E') { if (!q('SELECT 1 FROM wakes WHERE task=?').get(r.id)) maybeWake(r.gid, r.agent, r.id); continue; }

      const m = q('SELECT last_seen FROM members WHERE gid=? AND agent=?').get(r.gid, r.agent);
      const quietMs = t - (m?.last_seen || 0), waited = t - r.created;
      if (waited > lostMs && (quietMs > graceMs || waited > hardMs))
        alertWake({ gid: r.gid, agent: r.agent, task: r.id }, 'watch_lost', `${fmtT(r.id)} 排队 ${Math.round(waited / 60000)} 分钟没人领，它已经 ${Math.round(quietMs / 60000)} 分钟没有动静`);
    }
  }

  const envNum = (k, d) => { const v = process.env[k]; return v === undefined || v === '' ? d : Number(v); };
  const sweepSec = envNum('AGENT_DESK_WAKE_SWEEP_SEC', C.wakeSweepSec ?? 15);
  const watchLostSec = envNum('AGENT_DESK_WATCH_LOST_SEC', C.watchLostSec ?? 120);
  const graceMs = envNum('AGENT_DESK_WATCH_GRACE_SEC', (C.watchGraceMin ?? 8) * 60) * 1000;
  const hardMs = envNum('AGENT_DESK_WATCH_HARD_SEC', (C.watchHardMin ?? 20) * 60) * 1000;
  const rotateCooldownMs = envNum('AGENT_DESK_ROTATE_COOLDOWN_SEC', (C.rotateCooldownMin ?? 10) * 60) * 1000;
  const rotateFailCooldownMs = envNum('AGENT_DESK_ROTATE_FAIL_COOLDOWN_SEC', Math.round(rotateCooldownMs / 1000)) * 1000;
  const autoRotateEnabled = codexSeats && (process.env.AGENT_DESK_AUTO_ROTATE != null ? process.env.AGENT_DESK_AUTO_ROTATE === '1' : C.autoRotateEnabled === true);
  const autoRotateTokens = envNum('AGENT_DESK_AUTO_ROTATE_TOKENS', C.autoRotateTokens ?? 180000);
  setTimeout(() => { try { sweepAnswered(); emit('inbox', {}); } catch (e) { console.error('[answered sweep]', e.message); } }, 0);
  if (sweepSec > 0) setInterval(() => { try { wakeSweep(); } catch (e) { console.error('[wake sweep]', e.message); } }, sweepSec * 1000).unref?.();
  const inferCmdStatus = w => {
    if (w.cmd_status) return w.cmd_status;
    if (w.code === 0) return 'sent';
    if (w.code === 3 || w.status === 'unknown') return 'unknown';
    if (w.code == null && w.sent != null) return 'unknown';
    if (w.code != null || w.reason) return 'failed';
    if (w.status === 'claimed' || w.status === 'cancelled') return 'unknown';
    return w.status;
  };
  const summarizeMs = arr => {
    if (!arr.length) return { count: 0, median: null, max: null };
    const s = [...arr].sort((a, b) => a - b);
    const mid = Math.floor(s.length / 2);
    const median = s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
    return { count: s.length, median, max: s[s.length - 1] };
  };
  const wakeOut = w => {
    if (!w) return w;
    const taskStatus = w.task_status !== undefined ? w.task_status : (q('SELECT status FROM tasks WHERE id=?').get(w.task)?.status || null);
    const cmdEnded = w.cmd_ended ?? (w.status !== 'claimed' && w.status !== 'cancelled' ? w.ended : (w.sent || null));
    const claimedAt = w.claimed_at ?? (w.status === 'claimed' && taskStatus !== 'cancelled' ? w.ended : null);
    return {
      id: 'W' + w.id, task: fmtT(w.task), agent: w.agent, group: fmtS(w.gid),
      status: w.status, cmdStatus: inferCmdStatus(w), taskStatus,
      tries: w.tries, started: w.started, sent: w.sent, ended: w.ended, cmdEnded, claimedAt,
      claimMs: claimedAt && w.started && claimedAt >= w.started ? claimedAt - w.started : null,
      code: w.code, reason: w.reason, log: w.log,
    };
  };
  const listWakes = (gid = null) => (gid
    ? q('SELECT w.*, t.status AS task_status FROM wakes w LEFT JOIN tasks t ON t.id=w.task WHERE w.gid=? ORDER BY w.id DESC LIMIT 50').all(gid)
    : q('SELECT w.*, t.status AS task_status FROM wakes w LEFT JOIN tasks t ON t.id=w.task ORDER BY w.id DESC LIMIT 50').all()).map(wakeOut);
  function wakeStats(gid = null) {
    const rows = gid
      ? q('SELECT w.*, t.status AS task_status FROM wakes w LEFT JOIN tasks t ON t.id=w.task WHERE w.gid=? ORDER BY w.id').all(gid)
      : q('SELECT w.*, t.status AS task_status FROM wakes w LEFT JOIN tasks t ON t.id=w.task ORDER BY w.id').all();
    const byTask = new Map();
    for (const w of rows) {
      let arr = byTask.get(w.task);
      if (!arr) { arr = []; byTask.set(w.task, arr); }
      arr.push(w);
    }
    const finalTaskStatus = {};
    const firstToClaim = [];
    const lastSentToClaim = [];
    let claimed = 0, claimedAfterFail = 0, cancelled = 0;
    let firstCodeZero = 0, firstCodeNonZero = 0, firstCodeUnknown = 0;
    for (const list of byTask.values()) {
      const first = list[0];
      const last = list[list.length - 1];
      const tStatus = last.task_status || 'unknown';
      finalTaskStatus[tStatus] = (finalTaskStatus[tStatus] || 0) + 1;
      const firstCs = inferCmdStatus(first);
      if (first.code === 0) firstCodeZero++;
      else if (firstCs === 'unknown' || first.code === 3 || first.code == null) firstCodeUnknown++;
      else firstCodeNonZero++;
      if (tStatus === 'cancelled' || list.every(w => w.status === 'cancelled')) {
        cancelled++;
        continue;
      }
      const claimRow = [...list].reverse().find(w => w.status === 'claimed');
      if (claimRow) {
        claimed++;
        const ca = claimRow.claimed_at ?? (claimRow.status === 'claimed' ? claimRow.ended : null);

        if (list.some(w => inferCmdStatus(w) === 'failed' && !(ca != null && w.cmd_ended != null && w.cmd_ended > ca))) claimedAfterFail++;
        if (ca != null && first.started != null && ca >= first.started) firstToClaim.push(ca - first.started);

        const sentRow = ca != null ? [...list].reverse().find(w => w.code === 0 && inferCmdStatus(w) === 'sent' && w.sent != null && w.sent <= ca) : null;
        if (sentRow) lastSentToClaim.push(ca - sentRow.sent);
      }
    }
    const firstToClaimMs = summarizeMs(firstToClaim);
    const lastSentToClaimMs = summarizeMs(lastSentToClaim);
    const unwokenQueued = gid
      ? q("SELECT COUNT(*) n FROM tasks t WHERE t.gid=? AND t.status='queued' AND NOT EXISTS (SELECT 1 FROM wakes w WHERE w.task=t.id)").get(gid).n
      : q("SELECT COUNT(*) n FROM tasks t WHERE t.status='queued' AND NOT EXISTS (SELECT 1 FROM wakes w WHERE w.task=t.id)").get().n;
    return {
      total: rows.length, attempts: rows.length, tasks: byTask.size,
      firstCodeZero, firstCodeNonZero, firstCodeUnknown,
      claimed, claimedAfterFail, cancelled,
      firstToClaimMs, lastSentToClaimMs, claimLatencyMs: firstToClaimMs,
      finalTaskStatus, unwokenQueued,
    };
  }
  function setTask(id, status) { q('UPDATE tasks SET status=?, updated=? WHERE id=?').run(status, now(), id); const t = q('SELECT gid FROM tasks WHERE id=?').get(id); emit('task', { gid: t?.gid }); }
  function takeQueued(gid, agent) {
    const rows = q(`SELECT * FROM tasks WHERE gid=? AND agent=? AND status='queued' ORDER BY id`).all(gid, agent);
    for (const r of rows) setTask(r.id, 'delivered');
    return rows;
  }
  function notice(gid, agent, rows) {
    const g = q('SELECT name FROM groups WHERE id=?').get(gid);
    return rows.map(r => {
      const m = q('SELECT refs, files FROM messages WHERE id=?').get(r.msg);
      const refs = [...JSON.parse(m.refs).map(fmtM), ...JSON.parse(m.files).map(fmtF)];
      const read = `desk_read_task / desk.mjs task ${fmtT(r.id)} --seat ${fmtS(gid)}/${agent}`;
      const refTxt = refs.length ? '引用：' + refs.join('、') + '。' : '';
      if (r.kind === 'ask') return `[agent desk] ${r.from_agent} 在 ${fmtS(gid)}「${g.name}」的对话链 ${fmtC(r.chain)} 里问你（${fmtM(r.msg)}，ask ${fmtT(r.id)}）。${refTxt}先读：${read}。答复时 reply --task ${fmtT(r.id)}，不要写 @，答复会自动送回 ${r.from_agent}`;
      if (r.kind === 'answer') return `[agent desk] ${r.from_agent} 答复了你在 ${fmtS(gid)} 对话链 ${fmtC(r.chain)} 里的问题（${fmtM(r.msg)}，answer ${fmtT(r.id)}）。先读：${read}。确认：reply --task ${fmtT(r.id)} 不写 @；追问：写 @${r.from_agent}`;
      return `[agent desk] 你在 ${fmtS(gid)}「${g.name}」被 @（${fmtM(r.msg)}，派活 ${fmtT(r.id)}）。${refTxt}先读任务：${read}`;
    }).join('\n');
  }
  function flushWaiting(gid, agent) {
    const sk = seatKey(gid, agent);
    if (rotatingSeats.has(sk)) return;
    const w = waiting.get(sk);
    if (!w || !w.waiters.size) return;
    if (!q("SELECT 1 FROM tasks WHERE gid=? AND agent=? AND status='queued' LIMIT 1").get(gid, agent)) return;
    const fn = w.waiters.values().next().value;
    w.waiters.delete(fn);
    fn();
  }
  function kickOldWaiters(gid, agent, maxEpoch = Infinity) {
    const w = waiting.get(seatKey(gid, agent));
    if (!w) return 0;
    let kicked = 0;
    for (const k of [...w.kickers]) {
      if ((k.epoch ?? 0) <= maxEpoch) { k(); kicked++; }
    }
    return kicked;
  }
  function wait(seat, timeoutMs, signal) {
    const { gid, agent, mem } = parseSeat(seat);
    const myEpoch = mem.epoch || 0;
    touch(gid, agent);
    const k = seatKey(gid, agent), w = W(k);
    if (!rotatingSeats.has(k)) {
      const first = takeQueued(gid, agent);
      if (first.length) return Promise.resolve(notice(gid, agent, first));
    }
    w.count++; emit('seat', { gid });
    return new Promise(resolve => {
      let done = false;
      const finish = (val) => {
        if (done) return; done = true; clearTimeout(timer); w.waiters.delete(fn); w.kickers.delete(kick); w.count--; w.lastEnd = now();
        touch(gid, agent); resolve(val);
      };
      const fn = () => { const rows = takeQueued(gid, agent); finish(rows.length ? notice(gid, agent, rows) : null); };

      const kick = () => finish(`[agent desk] 席位 ${fmtS(gid)}/${agent} 已被新会话接班，本窗口停止守候，不要再领活或回复。`);
      kick.epoch = myEpoch;
      w.waiters.add(fn); w.kickers.add(kick);
      const timer = setTimeout(() => finish(null), timeoutMs);
      signal?.addEventListener('abort', () => finish(null));
    });
  }
  function inboxFor(seat) {
    const { gid, agent } = parseSeat(seat);
    touch(gid, agent);
    const rows = takeQueued(gid, agent);
    const open = q(`SELECT id, status FROM tasks WHERE gid=? AND agent=? AND status IN ('delivered','working') ORDER BY id`).all(gid, agent);
    return (rows.length ? notice(gid, agent, rows) : '没有新派活。') + (open.length ? `\n还没回复的派活：${open.map(t => fmtT(t.id) + '（' + t.status + '）').join('、')}` : '');
  }
  const clip = (s, kb) => s.length > kb * 1024 ? s.slice(0, kb * 1024) + `\n…（截断，原文 ${s.length} 字）` : s;
  function fileLine(f) { return `${fmtF(f.id)} ${f.name}（${f.mime}，${fmtSize(f.size)}）路径：${f.path}${f.copied ? '' : '（原位登记，未复制）'}`; }
  function readTask(seat, task) {
    const { gid, agent } = parseSeat(seat);
    const t = q('SELECT * FROM tasks WHERE id=?').get(parseT(task));
    if (!t || t.gid !== gid || t.agent !== agent) throw new Error(`${task} 不是派给 ${fmtS(gid)}/${agent} 的`);
    if (['queued', 'delivered'].includes(t.status)) setTask(t.id, 'working');
    if (!t.claimed_at && t.status !== 'cancelled') q('UPDATE tasks SET claimed_at=COALESCE(claimed_at, ?) WHERE id=?').run(now(), t.id);
    markClaimed(t.id); // 唤起成功只认这一步：原单被读到
    touch(gid, agent);
    const g = q('SELECT * FROM groups WHERE id=?').get(gid);
    const m = q('SELECT * FROM messages WHERE id=?').get(t.msg);
    const refs = JSON.parse(m.refs).map(i => q('SELECT * FROM messages WHERE id=?').get(i)).filter(Boolean);

    const fileIds = [...new Set([...JSON.parse(m.files), ...refs.flatMap(r => JSON.parse(r.files || '[]'))])];
    const files = fileIds.map(i => q('SELECT * FROM files WHERE id=?').get(i)).filter(Boolean);
    const out = [
      `# 派活 ${fmtT(t.id)}（${fmtS(gid)}「${g.name}」${g.project ? '，项目：' + g.project : ''}）`,
      `派活人：${whoLabel(t.by)}｜状态：working｜允许读全部：${t.read_all ? '是' : '否'}`,
      ...[roleLine(q('SELECT * FROM members WHERE gid=? AND agent=?').get(gid, agent))].filter(Boolean),
      '', `## 群公告`, g.notice?.trim() ? clip(g.notice.trim(), 2) : '（暂无）',
      '', `## 任务原文 ${fmtM(m.id)}（${whoLabel(m.sender)}${m.edited ? '，用户改过原文，以这里为准' : ''}）`, m.text,
    ];
    if (refs.length) { out.push('', '## 引用的消息'); for (const r of refs) out.push(`- ${fmtM(r.id)}（${whoLabel(r.sender)}）：${clip(r.text, C.refKB)}`); }
    if (files.length) { out.push('', '## 引用的文件'); for (const f of files) out.push('- ' + fileLine(f)); }
    const ch = t.chain ? getChainRow(t.chain) : null;
    const replyCmd = `desk_reply / desk.mjs reply ${fmtS(gid)}/${agent} --task ${fmtT(t.id)}`;
    if (ch && t.kind === 'ask') {
      out.splice(2, 0, `对话链：${fmtC(ch.id)}（根任务 ${fmtT(ch.root_task)}）· 第 ${ch.rounds}/${ch.cap} 轮 · ${ch.status} · 提问人 ${t.from_agent}`);
      out.push('', `答复用 ${replyCmd}，**不要写 @**，答复会自动送回 ${t.from_agent}。只是进度加 progress，不会送回。需要用户拍板的事加 ask 交给用户，不要替用户定。`);
    } else if (ch && t.kind === 'answer') {
      const askT = q('SELECT msg FROM tasks WHERE id=?').get(t.ask_task); const askM = askT && q('SELECT * FROM messages WHERE id=?').get(askT.msg);
      out.splice(2, 0, `对话链：${fmtC(ch.id)}（根任务 ${fmtT(ch.root_task)}）· 第 ${ch.rounds}/${ch.cap} 轮 · ${ch.status} · 答复人 ${t.from_agent}`);
      if (askM) out.push('', `## 你的提问 ${fmtM(askM.id)}`, clip(askM.text, C.refKB));
      out.push('', `确认：${replyCmd}，不写 @，写一句你的理解（不会再通知对方）。追问：同样回复但写 @${t.from_agent}（占 1 轮）。链收口后，在根任务 ${fmtT(ch.root_task)} 上给用户交结论。`);
    } else if (t.kind === 'summary') {
      const d = getDisc(t.disc), o = discOut(d);
      out.splice(2, 0, `集体讨论：${o.id}（原派活 ${o.msg}）· 你是收口人 · 已交 ${o.submitted.length}/${o.seats.length}${o.missing.length ? ' · 未交 ' + o.missing.join('、') : ''}`);
      out.push(...discSection(d));
      out.push('', `把各方结论合成一份给用户：分工、仍有分歧的、要用户定的（要定就加 --ask）。写明谁中途改了立场。交在这张单上：${replyCmd}。需要原文用 read_msgs 读上面的消息号。`);
    } else {
      if (ch) out.splice(2, 0, `对话链：${fmtC(ch.id)} · 已用 ${ch.rounds}/${ch.cap} 轮 · ${ch.status}`);
      if (t.disc) {
        const o = discOut(getDisc(t.disc));
        if (o) out.splice(2, 0, `集体讨论：${o.id} · 收口人 ${o.closer}${o.closer === agent ? '（就是你，到齐后会另收一张汇总单）' : ''} · 已交 ${o.submitted.length}/${o.seats.length}。在这张单上回复（不加 --progress）就是交结论，自动汇给收口人，不用再另外 @ 它`);
      }
      else if (userLike(t.by) && (q('SELECT auto_cap FROM groups WHERE id=?').get(gid)?.auto_cap || 0) > 0)
        out.push('', `本群已开互相协作：在这张单上回复时写 @成员 提问会直接投递（每张用户派活最多 ${capFromText(m.text) ?? g.auto_cap} 轮），答复自动回到你。提问时这张单保持「在做」，最后在这里给用户交结论。`);
      out.push('', `做完用 ${replyCmd} 回复；需要更多上下文按顺序用 read_since → read_msgs，不要主动读全部。`);
    }
    return out.join('\n');
  }
  function fmtMsgLine(r) {
    if (r.kind === 'hub') return `${fmtM(r.id)} 台账：${r.text}`;
    if (r.kind === 'brief') return `${fmtM(r.id)} [${new Date(r.ts).toLocaleString('zh-CN', { hour12: false })}] ${r.sender} → 交接（给 agent，不是给用户）：${r.text}`;
    const tag = r.client_tag ? `【甲方反馈 · ${r.client_card ? '已记入 ' + r.client_card : '还没记进台账'}】` : '';
    const head = `${fmtM(r.id)} [${new Date(r.ts).toLocaleString('zh-CN', { hour12: false })}] ${whoLabel(r.sender)}：${tag}${r.text}`;
    const fs_ = JSON.parse(r.files || '[]').map(i => q('SELECT * FROM files WHERE id=?').get(i)).filter(Boolean);
    const lines = [head];
    const c = cardOut(r.card);
    if (c?.type === 'spine-rig-align') lines.push(`  ↳ [校准卡片] Spine 绑定校准 · ${c.role}（初稿：${c.draft}｜PSD：${c.psd}｜${c.confirmed ? '已保存确认版' : '待校准'}）`);
    for (const f of fs_) lines.push('  ↳ ' + fileLine(f));
    return lines.join('\n');
  }
  function fileInfoFor(seat, id) {
    const { gid, agent } = parseSeat(seat);
    touch(gid, agent);
    const f = q('SELECT * FROM files WHERE id=?').get(parseF(id));
    if (!f) throw new Error(`没有文件 ${id}`);
    if (f.gid && f.gid !== gid) throw new Error(`${fmtF(f.id)} 不属于 ${fmtS(gid)}`);
    const used = f.msg ? `，首次出现在 ${fmtM(f.msg)}` : '';
    return fileLine(f) + used + (fs.existsSync(f.path) ? '' : '\n（注意：文件已不在这个位置）');
  }
  function readSince(seat) {
    const { gid, agent, mem } = parseSeat(seat);
    touch(gid, agent);
    const cur = q('SELECT last FROM cursors WHERE gid=? AND agent=?').get(gid, agent)?.last || 0;
    const hubOn = permsOf(mem).hub;

    const visible = hubOn ? "NOT (m.kind='hub' AND m.hub_quiet=1)" : "m.kind<>'hub'";
    const PAGE = 200;
    const rows = q(`SELECT m.* FROM messages m LEFT JOIN hub_reads h ON h.gid=m.gid AND h.msg=m.id AND h.agent=?
      WHERE m.gid=? AND ${visible} AND (m.id>? OR (m.kind='hub' AND m.hub_revision>COALESCE(h.revision,0))) ORDER BY m.id LIMIT ${PAGE + 1}`).all(agent, gid, cur);
    let out = [], size = 0, last = cur, more = rows.length > PAGE;
    for (const r of rows.slice(0, PAGE)) {
      const line = fmtMsgLine(r);
      if (size + line.length > C.readSinceKB * 1024 && out.length) { more = true; break; }
      out.push(line); size += line.length; last = Math.max(last, r.id);
      if (r.kind === 'hub') q('INSERT OR REPLACE INTO hub_reads(gid,agent,msg,revision) VALUES(?,?,?,?)').run(gid, agent, r.id, r.hub_revision);
    }
    if (more) out.push(`…（还有更新的消息，再调一次 read_since）`);
    else last = Math.max(last, q('SELECT MAX(id) n FROM messages WHERE gid=?').get(gid).n || 0);
    const skipped = q("SELECT SUM(hub_quiet=1) quiet, SUM(hub_quiet=0) hub FROM messages WHERE gid=? AND kind='hub' AND id>? AND id<=?").get(gid, cur, last);
    q('INSERT INTO cursors(gid, agent, last) VALUES(?,?,?) ON CONFLICT(gid, agent) DO UPDATE SET last=excluded.last').run(gid, agent, last);
    if (!hubOn && skipped.hub) out.push(`（按你的职位权限略过 ${skipped.hub} 条台账卡片）`);
    if (skipped.quiet && out.length) out.push(`（略过 ${skipped.quiet} 条普通版本动态：本群台账通知是「分级」，要看去台账查卡）`);
    return out.length ? out.join('\n') : `（${fmtM(cur)} 之后没有新消息）`;
  }
  function readMsgs(seat, ids) {
    const { gid, agent } = parseSeat(seat);
    touch(gid, agent);
    const want = new Set();
    for (const part of String(ids).split(/[,，\s]+/).filter(Boolean)) {
      const m = /^M?(\d+)(?:[-–~]M?(\d+))?$/i.exec(part); if (!m) continue;
      const a = Number(m[1]), b = m[2] ? Number(m[2]) : a;
      for (let i = Math.min(a, b); i <= Math.max(a, b) && want.size < 100; i++) want.add(i);
    }
    const rows = [...want].sort((a, b) => a - b).map(i => q('SELECT * FROM messages WHERE id=? AND gid=?').get(i, gid)).filter(Boolean);
    return rows.length ? rows.map(fmtMsgLine).join('\n') : '（这些编号在本群里不存在）';
  }
  function readAll(seat, task) {
    const { gid, agent } = parseSeat(seat);
    const t = q('SELECT * FROM tasks WHERE id=?').get(parseT(task));
    if (!t || t.gid !== gid || t.agent !== agent) throw new Error(`${task} 不是派给你的`);
    if (!t.read_all) throw new Error('这次派活没有授权读全部（用户消息里没有「读全部」）。请用 read_since / read_msgs');
    touch(gid, agent);
    return q('SELECT * FROM messages WHERE gid=? ORDER BY id').all(gid).map(fmtMsgLine).join('\n');
  }

  function checkReply(seat, task) {
    const { gid, agent, mem } = parseSeat(seat);
    if (!task && permsOf(mem).readonly) throw new Error('你的席位是只读：只能回复派给你的单（带 --task）');
    let t = null;
    if (task) {
      t = q('SELECT * FROM tasks WHERE id=?').get(parseT(task));
      if (!t || t.gid !== gid || t.agent !== agent) throw new Error(`${task} 不是派给你的`);
      if (t.status === 'cancelled') throw new Error(task + ' 已取消，不能继续回复或交活');
    }
    return { gid, agent, t };
  }

  function reply(seat, { text, task, files = [], ask = false, progress = false, failed = false, to = '', brief = '', rigSpec = '', psd = '', version = '' }) {
    const { gid, agent, t } = checkReply(seat, task);
    const toList = (Array.isArray(to) ? to : String(to || '').split(/[,，、\s]+/)).map(s => String(s).replace(/^@/, '').trim()).filter(Boolean);
    brief = String(brief ?? '').trim();
    if (toList.length && !brief) throw new Error('--to 要配 --brief：写清交给对方做什么');
    if (brief && !toList.length) throw new Error('--brief 要配 --to：写清交给谁（成员名或职位）');
    let briefHead = '';
    if (toList.length) {
      briefHead = toList.map(x => '@' + x).join(' ');
      const hit = parseMentions(briefHead, gid, agent).names.filter(a => a !== agent);
      if (!hit.length) throw new Error(`--to ${toList.join(',')} 不是本群成员或职位`);
    }
    const card = String(rigSpec || '').trim() ? buildRigCard(gid, { rigSpec, psd }) : null;

    let verLine = '';
    if (String(version || '').trim()) {
      const g = q('SELECT project FROM groups WHERE id=?').get(gid);
      if (!g?.project?.trim()) throw new Error('本群没有绑定台账项目，不能用 --version；请直接 --file 附文件');
      if (!hubLookup) throw new Error('台账接口没接上，暂时不能用 --version');
      const v = hubLookup(g.project.trim(), version);
      files = [...v.files, ...files];
      verLine = `台账 ${g.project.trim()} · ${v.id}「${v.title}」${v.status ? `（${v.status}）` : ''}`;
    }
    const fileIds = [...new Set(files.map(p => attach(seat, p).n))];
    let body = String(text ?? '').trim();
    if (verLine) body = body ? `${body}\n\n${verLine}` : verLine;
    if (!body && card) body = `Spine 前置骨骼初稿已生成（${card.role}），请直接点击下方卡片打开校准。`;
    if (fileIds.length) body += (body ? '\n\n' : '') + fileIds.map(i => `[F${i}]`).join(' ');
    let msg, route, userMsg = null;
    if (toList.length) {
      if (body) userMsg = postMessage({ gid, sender: agent, text: body, replyTo: t?.msg ?? null, task: null, noRoute: true, card }).msg;

      const bText = `${briefHead} ${brief}${userMsg ? `\n\n（给用户的说明在 ${userMsg.id}，需要背景时再读）` : ''}`;
      ({ msg, route } = postMessage({ gid, sender: agent, text: bText, replyTo: t?.msg ?? null, task: t?.id ?? null, progress, kind: 'brief' }));
      if (userMsg) msg = userMsg;
    } else {
      ({ msg, route } = postMessage({ gid, sender: agent, text: body, replyTo: t?.msg ?? null, task: t?.id ?? null, progress, card }));

      if (route && parseMentions(body, gid, agent).names.some(a => a !== agent))
        route.notes.push('提示：给用户看的和交给 agent 的请分开写：reply --text "给用户的结论" --to 名字或职位 --brief "交给对方做什么"');
    }
    if (fileIds.length) autoSheet(gid, msg.n, fileIds);
    const keepOpen = !!route?.keepOpen && !failed;
    if (t) {
      if (failed) setTask(t.id, 'failed');
      else if (!progress && !keepOpen) {
        setTask(t.id, 'done'); q('UPDATE tasks SET reply=? WHERE id=?').run(msg.n, t.id);
        if (t.disc && ['user', 'summary'].includes(t.kind || 'user')) { const n = discAfterReply(t, msg.n); if (n) (route ||= { notes: [] }).notes = [...(route.notes || []), n]; }
      }
      else if (keepOpen && t.status !== 'working') setTask(t.id, 'working');
    }
    if (ask) { q('INSERT INTO inbox(kind, gid, agent, task, msg, text, ts) VALUES(?,?,?,?,?,?,?)').run('ask', gid, agent, t?.id ?? null, msg.n, `${agent} 在 ${fmtS(gid)} 问你`, now()); emit('inbox', {}); }
    if (failed) { q('INSERT INTO inbox(kind, gid, agent, task, msg, text, ts) VALUES(?,?,?,?,?,?,?)').run('error', gid, agent, t?.id ?? null, msg.n, `${agent} 报告 ${t ? fmtT(t.id) : ''} 失败`, now()); emit('inbox', {}); }
    touch(gid, agent);
    return `已发出 ${msg.id}${toList.length ? `（给用户）＋交接给 ${toList.join('、')}` : ''}${t ? `（${fmtT(t.id)} → ${failed ? 'failed' : progress ? '仍在做' : keepOpen ? '仍在做，等答复' : 'done'}）` : ''}${fileIds.length ? '，附件 ' + fileIds.map(fmtF).join('、') : ''}${card ? `，校准卡片（${card.role}）` : ''}`
      + (route?.notes?.length ? '\n' + route.notes.map(s => '· ' + s).join('\n') : '');
  }
  // 调用方声明会话身份时，核对席位绑定。这不能代替客户端鉴权。
  function assertThreadBinding(seat, callerThreadId) {
    const tid = String(callerThreadId || '').trim();
    if (!tid) return;
    const { gid, agent, mem } = parseSeat(seat);
    const bound = String(mem?.session || '').trim();
    if (sharedSession(bound)) throw Object.assign(new Error('多个席位绑定同一会话，请用 join --takeover 分别绑定独立会话'), { status: 409 });
    if (bound && bound.toLowerCase() !== tid.toLowerCase()) {
      throw Object.assign(
        new Error(`会话身份不匹配：当前会话与席位 ${fmtS(gid)}/${agent} 绑定的会话不一致，已拒绝操作`),
        { status: 403 }
      );
    }
  }
  function join(seat, { client = '', title = '', takeover = false, session = '', callerThreadId = '', provision = '' } = {}) {
    const { gid, agent, mem: old } = parseSeat(seat);
    const first = !old.joined;
    const effSession = String(session || callerThreadId || '').trim();
    if (callerThreadId && effSession.toLowerCase() !== String(callerThreadId).trim().toLowerCase()) {
      throw Object.assign(new Error('会话身份不匹配，--session 应与当前客户端会话一致'), { status: 403 });
    }
    const oldSession = String(old.session || '').trim();
    const provStr = String(provision || '').trim();
    let provId = null;
    if (provStr) {
      const pm = /^P0*(\d+)$/i.exec(provStr);
      requireAntigravitySeats();
      if (!effSession) throw Object.assign(new Error('凭代建单入群时须提供新会话 ID'), { status: 400 });
      if (!pm) throw Object.assign(new Error(`无效的代建单号：${provStr}`), { status: 400 });
      provId = Number(pm[1]);
    }
    if (effSession) {
      if (!/^[\w.:\-]{1,128}$/.test(effSession)) throw new Error('会话 ID 只能是字母、数字和 . : - _，最长 128 位');
      if (oldSession && oldSession.toLowerCase() !== effSession.toLowerCase() && !takeover) {
        throw Object.assign(
          new Error(`席位 ${fmtS(gid)}/${agent} 已绑定会话，当前会话不能静默覆盖；若是新会话接班请加 --takeover`),
          { status: 403 }
        );
      }
      if (archivingSessions.has(effSession.toLowerCase())) {
        throw Object.assign(
          new Error(`会话 ID ${effSession} 正在执行旧窗归档，请稍候重试`),
          { status: 409 }
        );
      }
      const clash = q("SELECT gid, agent FROM members WHERE lower(session)=lower(?) AND NOT (gid=? AND agent=?)").get(effSession, gid, agent);
      if (clash) {
        throw Object.assign(
          new Error(`会话 ID ${effSession} 已被 ${fmtS(clash.gid)}/${clash.agent} 绑定，同一会话不能跨群或跨席位复用`),
          { status: 409 }
        );
      }
    }
    const g = q('SELECT * FROM groups WHERE id=?').get(gid);
    const want = wantTitle(gid, agent);
    const stale = title ? (title !== want ? 1 : 0) : (old.title_stale || 0);
    const ag = agents()[agent];
    const nextClient = client || old.client || '';
    const nextOpenLink = effSession
      ? (UUID_RE.test(effSession) && isCodexSeat({ agent, client: nextClient }, ag) ? `codex://threads/${effSession.toLowerCase()}` : '')
      : (old.open_link || '');
    const oldEpoch = old.epoch || 0;
    const supersededTasks = [];
    tx(() => {
      const cur = q('SELECT * FROM members WHERE gid=? AND agent=?').get(gid, agent);
      if (!cur) throw Object.assign(new Error(`${fmtS(gid)} 里没有成员 ${agent}`), { status: 404 });
      if (provId != null) {
        const p = q('SELECT * FROM provisions WHERE id=?').get(provId);
        if (!p || g.archived || p.gid !== gid || p.agent !== agent || p.status !== 'open' || p.foreman_seat !== getForemanSeat()) {
          throw Object.assign(new Error(`代建单 P${provId} 已失效或不属于 ${fmtS(gid)}/${agent}，已拒绝覆盖当前绑定`), { status: 409 });
        }
        if (p.task) {
          const tk = q('SELECT status FROM tasks WHERE id=?').get(p.task);
          if (!tk || tk.status === 'cancelled' || tk.status === 'failed') {
            q("UPDATE provisions SET status='cancelled', updated=? WHERE id=?").run(now(), provId);
            throw Object.assign(new Error(`代建单 P${provId} 关联的管家任务已取消或失败，已拒绝接管`), { status: 409 });
          }
        }
        const curSess = String(cur.session || '').trim().toLowerCase();
        const expSess = String(p.expected_session || '').trim().toLowerCase();
        if ((cur.member_ver || 0) !== (p.member_ver || 0) || (cur.epoch || 0) !== (p.expected_epoch || 0) || curSess !== expSess) {
          q("UPDATE provisions SET status='superseded', updated=? WHERE id=?").run(now(), provId);
          throw Object.assign(new Error(`代建单 P${provId} 已过期（目标成员实例、原会话或 epoch 已变化），已拒绝覆盖当前绑定`), { status: 409 });
        }
      }
      const curVer = cur.member_ver || 0;
      const curEp = cur.epoch || 0;
      if (effSession) {
        const u = q('UPDATE members SET session=?, open_link=? WHERE gid=? AND agent=? AND COALESCE(member_ver,0)=? AND COALESCE(epoch,0)=?')
          .run(effSession, nextOpenLink, gid, agent, curVer, curEp);
        if (u.changes !== 1) throw Object.assign(new Error('席位状态并发变化，请重试'), { status: 409 });
      }
      q('UPDATE members SET joined=COALESCE(joined, ?), client=?, title=?, last_seen=?, title_stale=? WHERE gid=? AND agent=? AND COALESCE(member_ver,0)=?')
        .run(now(), nextClient, title || old.title || '', now(), stale, gid, agent, curVer);
      if (takeover && !first) {
        q('UPDATE members SET epoch=COALESCE(epoch,0)+1 WHERE gid=? AND agent=? AND COALESCE(member_ver,0)=?').run(gid, agent, curVer);
      }
      if (provId != null) {
        q("UPDATE provisions SET status='completed', updated=? WHERE id=?").run(now(), provId);
      } else if (effSession || takeover) {
        // 手动绑定/手动接班成功后，立刻作废本席位尚在途的所有旧代建单，防迟到代建窗口覆盖新绑定
        const openProvs = q("SELECT id, task FROM provisions WHERE gid=? AND agent=? AND status='open'").all(gid, agent);
        const tsNow = now();
        for (const op of openProvs) {
          q("UPDATE provisions SET status='superseded', updated=? WHERE id=?").run(tsNow, op.id);
          if (op.task) {
            const tk = q('SELECT status FROM tasks WHERE id=?').get(op.task);
            if (tk && ['queued', 'delivered', 'working'].includes(tk.status)) {
              q("UPDATE tasks SET status='cancelled', updated=? WHERE id=?").run(tsNow, op.task);
              supersededTasks.push(op.task);
            }
          }
        }
      }
    });
    for (const tid of supersededTasks) cancelWakes(tid);
    if (first) sysMsg(gid, `${agent} 已入群${client ? '（' + client + '）' : ''}`);
    let kicked = 0;
    if (takeover && !first) {
      kicked = kickOldWaiters(gid, agent, oldEpoch);
      sysMsg(gid, `${agent} 换了会话（接班）${client ? '：' + client : ''}${title ? '，窗口「' + title + '」' : ''}${kicked ? `，旧窗口的守候已结束` : ''}`);
    }
    emit('groups', {});
    const mem = q('SELECT agent FROM members WHERE gid=?').all(gid).map(r => r.agent);
    const lines = [`已入群 ${fmtS(gid)}「${g.name}」${g.project ? '，项目：' + g.project : ''}。成员：${mem.join('、')}`,
      `群公告：${g.notice?.trim() || '（暂无）'}`];
    if (stale) lines.push(`注意：会话标题应为 ${want}，请改标题后带 --title 重跑 join。`);
    const rl = roleLine(q('SELECT * FROM members WHERE gid=? AND agent=?').get(gid, agent)); if (rl) lines.push(rl);
    if (takeover && !first) lines.push('', resume(seat));
    else lines.push(`接下来按你的唤醒方式守候；有派活时先 read_task。${first ? '' : '换了新会话接手这个席位的话，用 join --takeover，再看 resume。'}`);
    return lines.join('\n');
  }
  /**
   * Codex 席位自动建新窗 / 优雅自接班（含冷却期熔断、先原子切绑再入队拉起、失败回滚、旧窗改名与尽力归档）
   */
  async function rotateSeat(seatOrGid, maybeAgentOrOpts = {}, maybeOpts = {}) {
    if (!codexSeats) throw Object.assign(new Error('Codex 建窗和接班未启用，请先在配置中启用 enableCodexWake 和 enableCodexSeats'), { status: 403 });
    let gid, agent, opts;
    if (typeof seatOrGid === 'number') { gid = seatOrGid; agent = String(maybeAgentOrOpts || '').toLowerCase(); opts = maybeOpts || {}; }
    else { ({ gid, agent } = parseSeat(seatOrGid)); opts = (maybeAgentOrOpts && typeof maybeAgentOrOpts === 'object') ? maybeAgentOrOpts : {}; }
    const seat = `${fmtS(gid)}/${agent}`;
    const sk = seatKey(gid, agent);
    const m = q('SELECT * FROM members WHERE gid=? AND agent=?').get(gid, agent);
    if (!m) throw new Error(`${fmtS(gid)} 里没有成员 ${agent}`);
    const g = q('SELECT * FROM groups WHERE id=?').get(gid);
    const ag = agents()[agent];
    if (g?.archived) throw Object.assign(new Error(`${fmtS(gid)} 已归档，不能发起自动建窗或接班`), { status: 400 });
    if (!isCodexSeat(m, ag)) {
      throw Object.assign(new Error(`${seat} 不是 Codex 席位，暂不支持自动建窗接班`), { status: 400 });
    }
    if (rotatingSeats.has(sk)) {
      if (opts.auto) return { rotated: false, skipped: 'rotating' };
      throw Object.assign(new Error(`${seat} 正在执行接班换窗，请稍候`), { status: 409 });
    }
    if (inflightWake.has(sk)) {
      if (opts.auto) return { rotated: false, skipped: 'inflight' };
      throw Object.assign(new Error(`${seat} 有唤起命令正在执行，结束后再接班`), { status: 409 });
    }
    if (opts.auto) {
      if (opts.pendingTask) {
        const pt = q('SELECT gid, agent, status FROM tasks WHERE id=?').get(opts.pendingTask);
        if (!pt || pt.gid !== gid || pt.agent !== agent || pt.status !== 'queued') {
          return { rotated: false, skipped: 'task_not_queued' };
        }
      }
      const busyTasks = q("SELECT COUNT(*) n FROM tasks WHERE gid=? AND agent=? AND status IN ('delivered','working')").get(gid, agent).n;
      const otherOpen = q("SELECT COUNT(*) n FROM tasks WHERE gid=? AND agent=? AND status IN ('queued','delivered','working') AND id<>?").get(gid, agent, opts.pendingTask || 0).n;
      if (seatBusy(gid, agent) || activeWake(gid, agent) || busyTasks > 0 || otherOpen > 0) return { rotated: false, skipped: 'busy' };
    }
    const sinceLast = now() - (m.last_rotate_ts || 0);
    if (m.last_rotate_ts && rotateCooldownMs > 0 && sinceLast < rotateCooldownMs) {
      const waitSec = Math.max(1, Math.ceil((rotateCooldownMs - sinceLast) / 1000));
      if (opts.auto) {
        if (!q("SELECT 1 FROM inbox WHERE done=0 AND kind='rotate_blocked' AND gid=? AND agent=?").get(gid, agent)) {
          const msg = `${seat} 触发自动换班但处于冷却期（还差 ${waitSec} 秒），已熔断拦截，按原会话继续或请人工处理`;
          sysMsg(gid, msg);
          q('INSERT INTO inbox(kind, gid, agent, text, data, ts) VALUES(?,?,?,?,?,?)').run('rotate_blocked', gid, agent, msg, JSON.stringify({ seat, waitSec, reason: opts.reason || '' }), now());
          emit('inbox', {});
        }
        return { rotated: false, blocked: 'cooldown', waitSec };
      }
      if (!opts.force) {
        throw Object.assign(new Error(`${seat} 刚在 ${Math.round(sinceLast / 1000)} 秒前接班过，冷却期还差 ${waitSec} 秒，已拦停防循环`), { status: 429 });
      }
    }
    // 失败退避：自动换班上次明确失败后进入退避期，防止连续派活重复建出孤儿会话
    const sinceFail = now() - (m.last_rotate_fail_ts || 0);
    if (opts.auto && m.last_rotate_fail_ts && rotateFailCooldownMs > 0 && sinceFail < rotateFailCooldownMs) {
      const waitSec = Math.max(1, Math.ceil((rotateFailCooldownMs - sinceFail) / 1000));
      if (!q("SELECT 1 FROM inbox WHERE done=0 AND kind='rotate_blocked' AND gid=? AND agent=?").get(gid, agent)) {
        const msg = `${seat} 上次自动换班失败，处于失败退避期（还差 ${waitSec} 秒），已拦截防重复建孤儿会话，按原会话继续`;
        sysMsg(gid, msg);
        q('INSERT INTO inbox(kind, gid, agent, text, data, ts) VALUES(?,?,?,?,?,?)').run('rotate_blocked', gid, agent, msg, JSON.stringify({ seat, waitSec, blocked: 'fail_backoff', reason: opts.reason || '' }), now());
        emit('inbox', {});
      }
      return { rotated: false, blocked: 'fail_backoff', waitSec };
    }
    rotatingSeats.add(sk);
    let stayedUnknown = false;
    try {
      if (String(opts.handoff || '').trim()) handoff(seat, opts.handoff);
      const oldSession = String(m.session || '').trim();
      const oldOpenLink = String(m.open_link || '');
      const oldTitle = String(m.title || '');
      const oldTitleStale = m.title_stale || 0;
      const oldEpoch = m.epoch || 0;
      const oldJoined = m.joined || null;
      const oldLastRotateTs = m.last_rotate_ts || 0;
      const oldMemberVer = m.member_ver || 0;
      const oldAdded = m.added || 0;
      const newTitle = wantTitle(gid, agent);
      let cwd = String(opts.cwd || '').trim();
      if (!cwd && oldSession && UUID_RE.test(oldSession) && !sharedSession(oldSession)) {
        const prevCwd = readLatestTurnInputTokens(oldSession).cwd;
        if (prevCwd && fs.existsSync(prevCwd)) cwd = prevCwd;
      }
      if (!cwd) cwd = config.toolDir || dataDir;
      const developerInstructions = [
        `你是 Agent Desk 席位 ${seat}（${fmtS(gid)}「${g.name}」${g.project ? `，项目：${g.project}` : ''}${m.role ? `，职位：${m.role}` : ''}）的专属持久会话。`,
        `严禁操作除 ${seat} 以外的任何席位；所有回复与交活必须通过 desk.mjs 对 ${seat} 执行。`,
      ].join('\n');
      const effModel = String(opts.model ?? m.model ?? '').trim();
      const effEffort = String(opts.reasoningEffort ?? m.reasoning_effort ?? '').trim();
      // 第 1-3 步：短生命周期 app-server 建新窗 + 命名（附带席位指定的模型与思考强度），并等待完全退出释放写锁
      let created;
      try {
        created = await createCodexThreadOnly({ cwd, title: newTitle, developerInstructions, model: effModel, reasoningEffort: effEffort, codexBin: opts.codexBin });
      } catch (e) {
        if (opts.auto) {
          q('UPDATE members SET last_rotate_fail_ts=? WHERE gid=? AND agent=? AND COALESCE(member_ver,0)=? AND COALESCE(added,0)=?').run(now(), gid, agent, oldMemberVer, oldAdded);
        }
        throw e;
      }
      const newSession = created.threadId;
      const newOpenLink = created.openLink;
      const ts = now();
      const newEpoch = oldJoined ? oldEpoch + 1 : oldEpoch;
      // 原子 CAS 切绑：二次核验成员实例（member_ver/added）、旧 session/epoch 未被并发接管或移出重加，且自动换班时待办与席位仍空闲
      let abortReason = null;
      let titleChangedDuringCreate = false;
      tx(() => {
        const cur = q('SELECT * FROM members WHERE gid=? AND agent=?').get(gid, agent);
        if (!cur) { abortReason = 'member_removed'; return; }
        if (q('SELECT archived FROM groups WHERE id=?').get(gid)?.archived) { abortReason = 'seat_state_changed'; return; }
        if ((cur.member_ver || 0) !== oldMemberVer || (cur.added || 0) !== oldAdded
          || String(cur.session || '').trim().toLowerCase() !== oldSession.toLowerCase()
          || (cur.epoch || 0) !== oldEpoch) {
          abortReason = 'concurrent_change';
          return;
        }
        if (opts.pendingTask) {
          const pt = q('SELECT gid, agent, status FROM tasks WHERE id=?').get(opts.pendingTask);
          if (!pt || pt.gid !== gid || pt.agent !== agent || pt.status !== 'queued') {
            abortReason = 'task_state_changed';
            return;
          }
        }
        if (opts.auto) {
          const busyTasks = q("SELECT COUNT(*) n FROM tasks WHERE gid=? AND agent=? AND status IN ('delivered','working')").get(gid, agent).n;
          const wNow = waiting.get(sk);
          if (busyTasks > 0 || (wNow && wNow.count > 0) || activeWake(gid, agent)) {
            abortReason = 'seat_state_changed';
            return;
          }
        }
        const clash = q("SELECT gid, agent FROM members WHERE lower(session)=lower(?) AND NOT (gid=? AND agent=?)").get(newSession, gid, agent);
        if (clash) throw Object.assign(new Error(`新会话 ${newSession} 与 ${fmtS(clash.gid)}/${clash.agent} 冲突`), { status: 409 });
        const curWantTitle = wantTitle(gid, agent);
        titleChangedDuringCreate = curWantTitle !== newTitle;
        const upd = q(`UPDATE members SET session=?, open_link=?, joined=COALESCE(joined, ?), title=?, title_stale=?, epoch=?, last_rotate_ts=?, last_seen=?
          WHERE gid=? AND agent=? AND COALESCE(member_ver,0)=? AND COALESCE(added,0)=? AND lower(COALESCE(session,''))=lower(?) AND COALESCE(epoch,0)=?`)
          .run(newSession, newOpenLink, ts, newTitle, titleChangedDuringCreate ? 1 : 0, newEpoch, ts, ts, gid, agent, oldMemberVer, oldAdded, oldSession, oldEpoch);
        if (upd.changes !== 1) { abortReason = 'concurrent_change'; }
      });
      if (abortReason) {
        if (opts.auto) return { rotated: false, skipped: abortReason, orphanedThread: newSession };
        const msgMap = {
          member_removed: `${seat} 在建窗期间已被移出群，已中止切绑（未入队新会话 ${newSession.slice(0, 8)}）`,
          concurrent_change: `${seat} 在建窗期间已被其他会话接管或席位已变更，已中止切绑以免覆盖新绑定（未入队新会话 ${newSession.slice(0, 8)}）`,
          task_state_changed: `${seat} 对应待办状态已变化，已中止切绑（未入队新会话 ${newSession.slice(0, 8)}）`,
        };
        throw Object.assign(new Error(msgMap[abortReason] || `${seat} 状态已变化，已中止切绑`), { status: 409, code: abortReason, orphanedThread: newSession });
      }
      lastSyncedDesktopTitle.set(newSession.toLowerCase(), newTitle);
      const stillOwns = () => {
        const cur = q('SELECT * FROM members WHERE gid=? AND agent=?').get(gid, agent);
        return !!cur && !q('SELECT archived FROM groups WHERE id=?').get(gid)?.archived && (cur.member_ver || 0) === oldMemberVer && (cur.added || 0) === oldAdded
          && String(cur.session || '').trim().toLowerCase() === newSession.toLowerCase()
          && (cur.epoch || 0) === newEpoch;
      };
      const deskCli = path.join(config.toolDir || '', 'desk.mjs');
      const wakeMode = ag?.wake || '';
      const idleHint = {
        A: `处理完或无待办时，请后台重启守候：node "${deskCli}" watch ${seat}。`,
        B: `处理完或无待办时，请调用 desk_wait（或运行 node "${deskCli}" wait ${seat}）继续守候。`,
        C: `处理完或无待办时，请保持定时调用 desk_inbox（或 node "${deskCli}" inbox ${seat}）。`,
        D: `处理完或无待办时，无需后台守候，等用户提醒后再查 desk inbox。`,
        E: `处理完或无待办时，可结束本回合等待 Agent Desk 派活唤起。`,
      }[wakeMode] || '处理完或无待办时，请按该席位登记的唤醒方式继续守候或等待唤起。';
      const taskHint = opts.pendingTask
        ? `随后领取并处理派活 ${fmtT(opts.pendingTask)}（node "${deskCli}" task ${fmtT(opts.pendingTask)} --seat ${seat}），完成后用 desk reply 回群。${idleHint}`
        : `随后按 resume 里的未交单继续处理；${idleHint}`;
      const wakeMsg = `Agent Desk ${oldSession ? '自动接班' : '新席位建窗'}通知。你的唯一席位是 ${seat}（${fmtS(gid)}「${g.name}」）。`
        + `请先运行 node "${deskCli}" resume ${seat} 查看群公告、交接留言与待办。${taskHint}`;
      // 第 4 步：入队；先不踢旧守候，按入队结果三分处理，并在返回后复核仍持有本席位
      let qRes;
      try {
        qRes = await queueCodexMessage(newSession, wakeMsg, { codexBin: opts.codexBin });
      } catch (e) {
        if (e?.exitCode === 3) {
          // 未知回执：先复核席位是否已被后续操作取代；未被取代时才按「保留新绑」记录与告警，绝不回滚或回投旧窗
          const ownedNow = stillOwns();
          const nowTs = now();
          if (!ownedNow) {
            return {
              rotated: false, unknown: true, superseded: true, queued: false, uriLaunched: false, claimConfirmed: false,
              seat, oldSession, newSession, epoch: newEpoch, reason: e.message || '投递结果未知（期间席位已被后续操作取代）',
            };
          }
          stayedUnknown = true;
          kickOldWaiters(gid, agent, oldEpoch);
          let wakeStatus = 'unknown';
          if (opts.pendingTask) {
            const pt = q('SELECT status, updated, claimed_at FROM tasks WHERE id=?').get(opts.pendingTask);
            wakeStatus = !pt || pt.status === 'cancelled' ? 'cancelled' : (['queued', 'delivered'].includes(pt.status) ? 'unknown' : 'claimed');
            const claimedAt = wakeStatus === 'claimed' ? (pt?.claimed_at || pt?.updated || nowTs) : null;
            q("INSERT INTO wakes(gid, agent, task, cmd, status, cmd_status, started, sent, cmd_ended, ended, claimed_at, code, reason, tries) VALUES(?,?,?,?,?,'unknown',?,?,?,?,?,3,?,1)")
              .run(gid, agent, opts.pendingTask, `codex-seat rotate -> ${newSession}`, wakeStatus, ts, nowTs, nowTs, nowTs, claimedAt, e.message || '投递结果未知');
          }
          if (titleChangedDuringCreate || wantTitle(gid, agent) !== newTitle) {
            syncCodexTitleAsync(gid, agent);
          }
          // 仅对仍需人工核对的未闭环任务（或无 pendingTask 的手动操作）写入 rotate_unknown 告警
          if (!opts.pendingTask || wakeStatus === 'unknown') {
            const alertText = `${seat} 接班切绑到 ${newSession.slice(0, 8)} 但入队结果未知：${e.message || '未收到回执'}。已保留新会话绑定并暂停归档旧窗，请先核查原单/新窗状态`;
            sysMsg(gid, alertText);
            const taskMsg = opts.pendingTask ? (q('SELECT msg FROM tasks WHERE id=?').get(opts.pendingTask)?.msg ?? null) : null;
            q('INSERT INTO inbox(kind, gid, agent, task, msg, text, data, ts) VALUES(?,?,?,?,?,?,?,?)')
              .run('rotate_unknown', gid, agent, opts.pendingTask || null, taskMsg, alertText,
                JSON.stringify({ seat, oldSession, newSession, epoch: newEpoch, reason: e.message || '', copy: opts.pendingTask ? remindText(gid, agent, opts.pendingTask) : null }), nowTs);
            emit('inbox', {});
          }
          emit('groups', {}); emit('task', { gid });
          return {
            rotated: false, unknown: true, superseded: false, queued: false, uriLaunched: false, claimConfirmed: false,
            seat, oldSession, newSession, openLink: newOpenLink, epoch: newEpoch, reason: e.message || '投递结果未知',
          };
        }
        // 明确拒绝：CAS 回滚（仅当成员实例 + newSession + newEpoch 仍归属本轮时才回滚），并按最新群名重算 title_stale、记失败退避；不踢旧守候！
        const failTs = now();
        let rolledBack = false;
        let rbNeedSync = false;
        tx(() => {
          const curWant = wantTitle(gid, agent);
          const rbStale = oldTitle ? (oldTitle !== curWant ? 1 : 0) : (oldTitleStale || (curWant !== newTitle ? 1 : 0));
          const rb = q(`UPDATE members
            SET session=?, open_link=?, joined=?, title=?, title_stale=?, epoch=?, last_rotate_ts=?, last_rotate_fail_ts=?
            WHERE gid=? AND agent=? AND COALESCE(member_ver,0)=? AND COALESCE(added,0)=? AND lower(COALESCE(session,''))=lower(?) AND COALESCE(epoch,0)=?`)
            .run(oldSession, oldOpenLink, oldJoined, oldTitle, rbStale, oldEpoch, oldLastRotateTs, failTs, gid, agent, oldMemberVer, oldAdded, newSession, newEpoch);
          rolledBack = rb.changes === 1;
          rbNeedSync = rolledBack && !!rbStale;
          if (!rolledBack) {
            q('UPDATE members SET last_rotate_fail_ts=? WHERE gid=? AND agent=? AND COALESCE(member_ver,0)=? AND COALESCE(added,0)=?').run(failTs, gid, agent, oldMemberVer, oldAdded);
          }
        });
        if (rbNeedSync) syncCodexTitleAsync(gid, agent);
        emit('groups', {});
        if (opts.auto) {
          return { rotated: false, failed: true, rolledBack, orphanedThread: newSession, reason: e.message || String(e) };
        }
        throw e;
      }
      // 入队返回后复核：若等待回执期间席位已被手动接班或移出，立刻停止 URI 拉起、旧窗处理与成功通知
      if (!stillOwns()) {
        return {
          rotated: false, superseded: true, queued: true, receiptId: qRes.receiptId, uriLaunched: false, claimConfirmed: false,
          seat, oldSession, newSession, epoch: newEpoch,
        };
      }
      // 入队明确成功且仍持有本席位：踢旧世代守候、按实触发桌面 URI（诚实反映 uriLaunched）
      kickOldWaiters(gid, agent, oldEpoch);
      let uriLaunched = false;
      try {
        uriLaunched = !!launchCodexWakeUri(newSession, { launcher: opts.uriLauncher });
      } catch { /* 桌面拉起失败不回滚已入队的切绑 */ }
      if (titleChangedDuringCreate || wantTitle(gid, agent) !== newTitle) {
        syncCodexTitleAsync(gid, agent);
      }
      if (opts.pendingTask) {
        const nowTs = now();
        const pt = q('SELECT status, updated, claimed_at FROM tasks WHERE id=?').get(opts.pendingTask);
        const wakeStatus = !pt || pt.status === 'cancelled' ? 'cancelled' : (['queued', 'delivered'].includes(pt.status) ? 'sent' : 'claimed');
        const claimedAt = wakeStatus === 'claimed' ? (pt?.claimed_at || pt?.updated || nowTs) : null;
        q("INSERT INTO wakes(gid, agent, task, cmd, status, cmd_status, started, sent, cmd_ended, ended, claimed_at, code, tries) VALUES(?,?,?,?,?,'sent',?,?,?,?,?,0,1)")
          .run(gid, agent, opts.pendingTask, `codex-seat rotate -> ${newSession}`, wakeStatus, ts, nowTs, nowTs, nowTs, claimedAt);
        emit('task', { gid });
      }
      // 旧窗尽力标记与归档：改名前、改名返回后归档前均复核旧会话未被重新绑定，且归档期间加 archivingSessions 互斥锁
      let oldRenamed = false, oldArchived = false, oldArchiveLocked = false, oldRebound = false;
      if (oldSession && UUID_RE.test(oldSession) && stillOwns() && !q("SELECT 1 FROM members WHERE lower(session)=lower(?)").get(oldSession)) {
        const lowOld = oldSession.toLowerCase();
        const markName = oldTitle.startsWith('[已接班]') ? oldTitle : `[已接班] ${oldTitle || newTitle}`;
        try {
          lastSyncedDesktopTitle.set(lowOld, markName);
          await renameCodexThread(oldSession, markName, { codexBin: opts.codexBin });
          oldRenamed = true;
        } catch { /* 不阻断 */ }
        // 改名返回后再次核对：若期间旧会话被重新接回任意席位，立刻跳过归档并恢复其正确标题！
        const rebound = q('SELECT gid, agent FROM members WHERE lower(session)=lower(?)').get(oldSession);
        if (rebound) {
          oldRebound = true;
          oldRenamed = false;
          syncCodexTitleAsync(rebound.gid, rebound.agent);
        } else if (stillOwns()) {
          archivingSessions.add(lowOld);
          try {
            const ar = await archiveCodexThread(oldSession, { codexBin: opts.codexBin });
            oldArchived = !!ar.archived; oldArchiveLocked = !!ar.locked;
          } catch { /* 不阻断 */ }
          finally { archivingSessions.delete(lowOld); }
        }
      }
      if (!stillOwns()) {
        return {
          rotated: false, superseded: true, queued: true, receiptId: qRes.receiptId, uriLaunched, claimConfirmed: false,
          seat, oldSession, newSession, epoch: newEpoch, oldRenamed, oldArchived, oldArchiveLocked, oldRebound,
        };
      }
      const shortNew = newSession.slice(0, 8);
      const shortOld = oldSession ? oldSession.slice(0, 8) : '';
      const modeLabel = oldSession ? `自动接班（epoch ${newEpoch}，${shortOld} → ${shortNew}）` : `自动建窗（${shortNew}）`;
      const reasonTxt = opts.reason ? `，原因：${opts.reason}` : '';
      const oldTxt = oldSession ? `；旧窗${oldRebound ? '已重新接回（跳过归档并恢复标题）' : (oldRenamed ? '已标 [已接班]' : '改名失败')}${oldArchived ? '并归档' : oldArchiveLocked ? '（桌面占锁未归档）' : ''}` : '';
      sysMsg(gid, `${agent} 完成${modeLabel}${reasonTxt}${oldTxt}`);
      emit('groups', {});
      return {
        rotated: true, queued: true, receiptId: qRes.receiptId, uriLaunched, claimConfirmed: false,
        seat, oldSession, newSession, openLink: newOpenLink, epoch: newEpoch,
        model: created.model || effModel, reasoningEffort: created.reasoningEffort || effEffort,
        oldRenamed, oldArchived, oldArchiveLocked, oldRebound,
      };
    } finally {
      rotatingSeats.delete(sk);
      flushWaiting(gid, agent);
      if (!opts.pendingTask && !stayedUnknown) drainQueuedWake(gid, agent);
    }
  }
  // 用户指定一个已入群的 Antigravity 席位处理代建和巡检。
  function setForemanSeat(seat = '') {
    const clean = String(seat || '').trim();
    if (clean) requireAntigravitySeats();
    const prevFm = getMeta('foreman_seat').trim();
    if (!clean) {
      if (prevFm) cancelProvisions({ foremanSeat: prevFm, status: 'cancelled' });
      clearForemanAutoFields();
      setMeta('foreman_seat', '');
      emit('groups', {});
      return { foreman: '' };
    }
    const { gid, agent, mem } = parseSeat(clean);
    const g = q('SELECT archived FROM groups WHERE id=?').get(gid);
    if (!g || g.archived) {
      throw Object.assign(new Error(`${fmtS(gid)} 已归档，不能将已归档群里的席位设为席位管家`), { status: 400 });
    }
    const ag = agents()[agent];
    if (!isAntigravitySeat(mem, ag)) {
      throw Object.assign(new Error(`${fmtS(gid)}/${agent} 不是 Antigravity 席位，只有 Antigravity 席位持有本地 ConversationService 接口，能担任席位管家`), { status: 400 });
    }
    if (!mem.joined) {
      throw Object.assign(new Error(`${fmtS(gid)}/${agent} 尚未入群，不能设为席位管家；请先让它入群并开启守候`), { status: 400 });
    }
    const canonical = `${fmtS(gid)}/${agent}`;
    if (prevFm && prevFm.toLowerCase() !== canonical.toLowerCase()) {
      // 改派管家时作废旧管家上所有未完成的代建/接班单，保证同一目标至多只有 1 张有效单
      cancelProvisions({ foremanSeat: prevFm, status: 'superseded' });
      clearForemanAutoFields();
    }
    setMeta('foreman_seat', canonical);
    const roleFilled = !mem.role;
    const dutyFilled = !mem.duty;
    if (roleFilled || dutyFilled) {
      setSeatRole(gid, agent, {
        ...(roleFilled ? { role: '管家' } : {}),
        ...(dutyFilled ? { duty: FOREMAN_DUTY } : {}),
      });
      setMeta('foreman_auto', JSON.stringify({ seat: canonical, roleFilled, dutyFilled }));
    }
    sysMsg(gid, `${agent} 已设为全站 Antigravity 席位管家（负责代建新窗、巡检席位、清理残留与记录问题）`);
    emit('groups', {});
    return { foreman: canonical };
  }
  // 管家在自己的终端运行指令。PowerShell 和 POSIX shell 对单引号的转义约定不同。
  const quoteArg = value => {
    // PowerShell 也把弯引号当作字符串界定符。
    const text = String(value).replace(/[\r\n\0]/g, ' ').replace(/[\u2018-\u201B]/g, "'");
    return "'" + text.replace(/'/g, process.platform === 'win32' ? "''" : "'\"'\"'") + "'";
  };
  // 代建单按席位实例去重，接管时再次核对绑定。
  function requestAntigravityProvision(gid, agent, { reason = '', model = '', reasoningEffort = '', mode = 'create', pendingTask = null } = {}) {
    requireAntigravitySeats();
    const g = q('SELECT archived FROM groups WHERE id=?').get(gid);
    if (!g) throw Object.assign(new Error(`没有群 ${fmtS(gid)}`), { status: 404 });
    if (g.archived) throw Object.assign(new Error(`${fmtS(gid)} 已归档，不能发起自动建窗或接班`), { status: 400 });
    const m = q('SELECT * FROM members WHERE gid=? AND agent=?').get(gid, agent);
    if (!m) throw Object.assign(new Error(`${fmtS(gid)} 里没有成员 ${agent}`), { status: 404 });
    const ag = agents()[agent];
    if (!isAntigravitySeat(m, ag)) throw Object.assign(new Error(`${fmtS(gid)}/${agent} 不是 Antigravity 席位`), { status: 400 });
    const targetSeat = `${fmtS(gid)}/${agent}`;
    const effMode = mode === 'rotate' ? 'rotate' : 'create';
    const curSess = String(m.session || '').trim();
    if (effMode === 'create' && curSess) {
      return {
        existing: true, delegated: false, mode: effMode, targetSeat,
        session: curSess, openLink: seatOpenLink(m, ag),
        reason: '席位已绑定会话，create 模式不替换原绑定；如需换窗请使用接班（rotate）',
      };
    }
    const fmSeat = getForemanSeat();
    if (!fmSeat) {
      throw Object.assign(new Error('请先在活跃群的 Antigravity 成员菜单中指定已入群的席位管家'), { status: 400 });
    }
    const { gid: fgid, agent: fagent, mem: fmem } = parseSeat(fmSeat);
    const fg = q('SELECT archived FROM groups WHERE id=?').get(fgid);
    if (!fg || fg.archived || !fmem?.joined) {
      throw Object.assign(new Error(`席位管家 ${fmSeat} 当前不可用（未入群或所在群已归档），请重新指定席位管家`), { status: 400 });
    }
    const targetTitle = wantTitle(gid, agent);
    const effModel = String(model || m.model || '').trim();
    const effEffort = String(reasoningEffort || m.reasoning_effort || '').trim();
    const resolvedModel = resolveAntigravityModel(effModel, effEffort);
    const curVer = m.member_ver || 0;
    const curEpoch = m.epoch || 0;
    // 检查本目标现有 open 代建单：同实例/同世代/同模式/同管家且任务仍在途 → 直接复用去重；否则先作废旧单确保至多 1 张有效单
    const openRows = q("SELECT * FROM provisions WHERE gid=? AND agent=? AND status='open' ORDER BY id DESC").all(gid, agent);
    for (const prev of openRows) {
      const sameSnap = (prev.member_ver || 0) === curVer
        && (prev.expected_epoch || 0) === curEpoch
        && String(prev.expected_session || '').trim().toLowerCase() === curSess.toLowerCase()
        && prev.mode === effMode
        && prev.foreman_seat.toLowerCase() === fmSeat.toLowerCase();
      const aliveTask = prev.task ? q("SELECT id, msg, status FROM tasks WHERE id=? AND status IN ('queued','delivered','working')").get(prev.task) : null;
      if (sameSnap && aliveTask) {
        return {
          delegated: true, deduplicated: true, provisionId: 'P' + prev.id, mode: effMode, targetSeat, foremanSeat: fmSeat,
          task: fmtT(aliveTask.id), msg: aliveTask.msg ? fmtM(aliveTask.msg) : null,
          title: prev.title || targetTitle, model: effModel, reasoningEffort: effEffort, resolvedModel: prev.resolved_model || resolvedModel,
        };
      }
      // 过期的旧 open 单（成员重加/换世代/换管家/旧单已结束）全部作废
      q("UPDATE provisions SET status='superseded', updated=? WHERE id=?").run(now(), prev.id);
      if (aliveTask) {
        q("UPDATE tasks SET status='cancelled', updated=? WHERE id=?").run(now(), aliveTask.id);
        cancelWakes(aliveTask.id);
      }
    }

    const ts = now();
    const ins = q(`INSERT INTO provisions(gid, agent, member_ver, expected_session, expected_epoch, mode, foreman_seat, status, resolved_model, title, created, updated)
      VALUES(?,?,?,?,?,?,?,'open',?,?,?,?)`).run(gid, agent, curVer, curSess, curEpoch, effMode, fmSeat, resolvedModel, targetTitle, ts, ts);
    const provId = Number(ins.lastInsertRowid);
    const provCode = 'P' + provId;

    const adapterPath = path.join(config.toolDir || '', 'adapters', 'antigravity-seat.mjs');
    const isSelfRotate = targetSeat.toLowerCase() === fmSeat.toLowerCase() && effMode === 'rotate';
    const cmdParts = isSelfRotate
      ? [
          `node ${quoteArg(adapterPath)} self-rotate`,
          `--seat ${targetSeat}`,
          `--title ${quoteArg(targetTitle)}`,
          `--model ${quoteArg(resolvedModel)}`,
          `--provision ${provCode}`,
          ...(effEffort ? [`--effort ${quoteArg(effEffort)}`] : []),
          ...(reason ? [`--reason ${quoteArg(reason)}`] : []),
        ]
      : [
          `node ${quoteArg(adapterPath)} create`,
          `--seat ${targetSeat}`,
          `--title ${quoteArg(targetTitle)}`,
          `--model ${quoteArg(resolvedModel)}`,
          `--provision ${provCode}`,
          ...(effEffort ? [`--effort ${quoteArg(effEffort)}`] : []),
          ...(effMode === 'create' ? ['--no-takeover'] : []),
          ...(reason ? [`--reason ${quoteArg(reason)}`] : []),
          ...(pendingTask ? [`--task ${fmtT(pendingTask)}`] : []),
        ];
    const act = isSelfRotate ? '管家自身接班' : (effMode === 'rotate' ? '自动接班 / 断线自愈' : '自动建窗入群');
    const guardNote = isSelfRotate
      ? '本单为席位管家自身接班：先写交接留言、创建独立顶层新会话并确认新会话已入群接管后再归档旧窗。'
      : (effMode === 'create'
        ? `代建单 ${provCode}（member_ver=${curVer}，--no-takeover）：最终入群将由服务端事务核验代建单有效性，若期间已有绑定或移出重加切勿覆写。`
        : `代建单 ${provCode}（member_ver=${curVer}，epoch=${curEpoch}）：最终入群将由服务端事务核验代建单与原绑定一致，若期间已被手动接班将自动拒绝覆写。`);
    const text = `@${fagent} 【席位管家任务 · ${act} · ${provCode}】请为席位 ${targetSeat} 创建顶层独立 Antigravity 会话（模型：${resolvedModel}${effEffort ? `，思考强度：${effEffort}` : ''}；标题：${targetTitle}）。${guardNote}\n`
      + `请核对目标再执行以下命令，参数中的文本仅供传值。\n\`\`\`\n${cmdParts.join(' ')}\n\`\`\`\n`
      + `完成后只回复代建单号和处理结果，不要粘贴会话 ID、凭据或本机路径。结束前请重启后台守候。`;
    const posted = postMessage({ gid: fgid, sender: 'user', text }, fagent);
    const taskId = posted.tasks[0] ? parseT(posted.tasks[0]) : null;
    q('UPDATE provisions SET task=?, msg=?, updated=? WHERE id=?').run(taskId, posted.msg?.n || null, now(), provId);
    if (fgid !== gid) {
      sysMsg(gid, `已派席位管家 ${fmSeat} 为 ${targetSeat} 执行「${act}」（${provCode}，模型：${resolvedModel}，派活 ${posted.tasks[0] || ''}）`);
    }
    emit('groups', {});
    return {
      delegated: true,
      deduplicated: false,
      provisionId: provCode,
      mode: effMode,
      selfRotate: isSelfRotate,
      targetSeat,
      foremanSeat: fmSeat,
      task: posted.tasks[0] || null,
      msg: posted.msg?.id || null,
      title: targetTitle,
      model: effModel,
      reasoningEffort: effEffort,
      resolvedModel,
    };
  }
  /** 派席位管家执行全站席位巡检、残留旧窗清理与异常问题记录 */
  function requestSeatAudit({ cleanup = false, reason = '' } = {}) {
    requireAntigravitySeats();
    const fmSeat = getForemanSeat();
    if (!fmSeat) {
      throw Object.assign(new Error('请先在活跃群的 Antigravity 成员菜单中指定已入群的席位管家'), { status: 400 });
    }
    const { gid: fgid, agent: fagent, mem: fmem } = parseSeat(fmSeat);
    const fg = q('SELECT archived FROM groups WHERE id=?').get(fgid);
    if (!fg || fg.archived || !fmem?.joined) {
      throw Object.assign(new Error(`席位管家 ${fmSeat} 当前不可用（未入群或所在群已归档），请重新指定席位管家`), { status: 400 });
    }
    const adapterPath = path.join(config.toolDir || '', 'adapters', 'antigravity-seat.mjs');
    cleanup = cleanup === true;
    const cmd = `node ${quoteArg(adapterPath)} audit${cleanup ? ' --cleanup' : ''}`;
    const text = `@${fagent} 【席位管家任务 · ${cleanup ? '巡检并清理残留' : '全站席位巡检'}】${reason ? reason + '。' : ''}`
      + `请检查其余会话席位状态、核对未处理告警（wake_fail/wake_unclaimed/watch_lost/rotate_unknown/rotate_blocked）${cleanup ? '，安全归档已无绑定的 desk·/[已接班] 残留旧窗（只归档不删除）' : ''}，并记录发现的问题。\n`
      + `请核对目标再执行以下命令，参数中的文本仅供传值。\n\`\`\`\n${cmd}\n\`\`\`\n`
      + `请只回复巡检摘要和待处理问题，不要贴出完整会话 ID、凭据或路径。完成后重启后台守候。`;
    const posted = postMessage({ gid: fgid, sender: 'user', text }, fagent);
    return { delegated: true, foremanSeat: fmSeat, cleanup: !!cleanup, task: posted.tasks[0] || null, msg: posted.msg?.id || null };
  }
  async function getModelCatalog({ forceRefresh = false } = {}) {
    const codex = codexSeats ? await listCodexModels({ forceRefresh }) : { models: CODEX_MODEL_PRESETS, source: 'preset' };
    return {
      codex,
      antigravity: { models: ANTIGRAVITY_MODEL_CATALOG, source: 'catalog' },
      foreman: getForemanSeat(),
      codexSeats, antigravitySeats,
    };
  }

  function testSay(seat, text) {
    const { gid, agent } = parseSeat(seat);
    if (!String(text || '').trim()) throw new Error('测试口消息不能为空');
    const { msg, tasks } = postMessage({ gid, sender: 'test:' + agent, text });
    touch(gid, agent);
    return `已从测试口发出 ${msg.id}（标明由 ${agent} 代发）${tasks.length ? '，派活 ' + tasks.join('、') : '，没有点名任何成员'}`;
  }
  function handoff(seat, text) {
    const { gid, agent } = parseSeat(seat);
    text = String(text ?? '').trim(); if (!text) throw new Error('接班留言不能为空');
    if (text.length > 4000) throw new Error('接班留言请控制在 4000 字以内；长内容写成文件再用 [F..] 引用');
    q('UPDATE members SET handoff=?, handoff_ts=?, last_seen=? WHERE gid=? AND agent=?').run(text, now(), now(), gid, agent);
    sysMsg(gid, `${agent} 留了接班留言（新会话用 resume 查看）`);
    emit('groups', {});
    return `已保存 ${fmtS(gid)}/${agent} 的接班留言（${text.length} 字）。新会话 join --takeover 或 resume 时会看到。`;
  }

  function resume(seat) {
    const { gid, agent } = parseSeat(seat);
    touch(gid, agent);
    const m = q('SELECT * FROM members WHERE gid=? AND agent=?').get(gid, agent);
    const g = q('SELECT * FROM groups WHERE id=?').get(gid);
    const want = wantTitle(gid, agent);
    const cur = q('SELECT last FROM cursors WHERE gid=? AND agent=?').get(gid, agent)?.last || 0;
    const lastMsg = q('SELECT MAX(id) n FROM messages WHERE gid=? AND hub_quiet=0').get(gid).n || 0;
    const open = q(`SELECT * FROM tasks WHERE gid=? AND agent=? AND status IN ('queued','delivered','working') ORDER BY id`).all(gid, agent);
    const chains = q(`SELECT * FROM chains WHERE gid=? AND status IN ('open','capped') AND (opener=? OR id IN (SELECT chain FROM tasks WHERE agent=? AND chain>0))`).all(gid, agent, agent);
    const KIND = { ask: '别人问你，待答复', answer: '别人答复了你，待确认/追问', user: '派活' };
    const out = [`# 恢复 ${fmtS(gid)}/${agent}（${g.name}${g.project ? '，项目：' + g.project : ''}）`,
      `会话标题应为：${want}${m.title === want ? '' : `（现在登记的是「${m.title || '空'}」，请改标题并 join --title "${want}"）`}`,
      ...[roleLine(m)].filter(Boolean),
      '', '## 群公告', g.notice?.trim() ? clip(g.notice.trim(), 2) : '（暂无）', '', `## 没交的单（${open.length}）`];
    if (!open.length) out.push('（没有）');
    for (const t of open) {
      const msg = q('SELECT sender, text FROM messages WHERE id=?').get(t.msg);
      const ch = t.chain ? getChainRow(t.chain) : null;
      out.push(`- ${fmtT(t.id)} · ${t.status} · ${KIND[t.kind || 'user'] || t.kind}${ch ? ` · ${fmtC(ch.id)} ${ch.rounds}/${ch.cap} 轮 ${ch.status}` : ''} · 来自 ${whoLabel(t.by)}（${fmtM(t.msg)}）：${clip((msg?.text || '').replace(/\s+/g, ' '), 0.15)}`);
    }
    if (open.some(t => t.status === 'queued')) out.push('（queued 的单还没被领：先 task 读它，或启动守候时会收到通知）');
    out.push('', `## 进行中的对话链（${chains.length}）`);
    if (!chains.length) out.push('（没有）');
    for (const c of chains) out.push(`- ${fmtC(c.id)} · 根任务 ${fmtT(c.root_task)} · ${c.rounds}/${c.cap} 轮 · ${c.status} · 发起 ${c.opener}`);
    out.push('', '## 接班留言', m.handoff ? `${new Date(m.handoff_ts).toLocaleString('zh-CN', { hour12: false })}：\n${m.handoff}` : '（没有留言：旧会话可能是崩溃退出，按上面的单和群消息接着做）');
    out.push('', '## 读取位置', `上次读到 ${fmtM(cur)}，群里最新 ${fmtM(lastMsg)}${lastMsg > cur ? `，有 ${q('SELECT COUNT(*) n FROM messages WHERE gid=? AND id>? AND hub_quiet=0').get(gid, cur).n} 条没读：用 since 补` : '，已读完'}。`);
    const desk = `node "${path.join(config.toolDir || '', 'desk.mjs')}"`;
    out.push('', '## 接下来', `1. 逐张 ${desk} task <T> --seat ${fmtS(gid)}/${agent} 读没交的单，接着做或回复`, `2. 需要上下文时 ${desk} since ${fmtS(gid)}/${agent}`,
      `3. 按唤醒方式重启守候（A：${desk} watch ${fmtS(gid)}/${agent}）`);
    return out.join('\n');
  }

  const bigBytes = () => C.bigFileMB * 1024 * 1024;

  const placeState = f => {
    if (f.copied) return {};
    let st; try { st = fs.statSync(f.path); } catch { return { gone: true }; }
    return f.mtime && (st.size !== f.size || Math.round(st.mtimeMs) !== f.mtime) ? { changed: true } : {};
  };
  const fileOut = f => f && ({ id: fmtF(f.id), n: f.id, name: f.name, size: f.size, mime: f.mime, copied: !!f.copied, gid: f.gid, group: f.gid ? fmtS(f.gid) : null,
    msg: f.msg ? fmtM(f.msg) : null, uploader: f.uploader, ts: f.ts, path: f.path, ...placeState(f) });
  async function ingest(stream, { name, gid = null, uploader = 'user', limit = bigBytes() }) {
    const tmp = path.join(filesDir, '.tmp-' + crypto.randomUUID());
    const hash = crypto.createHash('sha256'); let size = 0;
    try {
      await pipeline(stream, async function* (src) {
        for await (const c of src) { size += c.length; if (size > limit) throw Object.assign(new Error(`文件超过 ${C.bigFileMB} MB，大文件请用「登记路径」，不复制`), { code: 'TOO_BIG' }); hash.update(c); yield c; }
      }, fs.createWriteStream(tmp));
    } catch (e) { fs.rmSync(tmp, { force: true }); throw e; }
    const sha = hash.digest('hex');
    const dup = q('SELECT * FROM files WHERE sha=? AND copied=1').get(sha);
    if (dup && fs.existsSync(dup.path)) { fs.rmSync(tmp, { force: true }); return { ...fileOut(dup), duplicate: true }; }
    const r = q('INSERT INTO files(name, path, sha, size, mime, copied, gid, uploader, ts) VALUES(?,?,?,?,?,1,?,?,?)').run(safeName(name), '', sha, size, mimeOf(name), gid, uploader, now());
    const id = Number(r.lastInsertRowid);
    const d = new Date(); const sub = path.join(filesDir, `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`);
    fs.mkdirSync(sub, { recursive: true });
    const final = path.join(sub, `F${String(id).padStart(4, '0')}-${safeName(name)}`);
    fs.renameSync(tmp, final);
    q('UPDATE files SET path=? WHERE id=?').run(final, id);
    emit('files', { gid });
    return fileOut(q('SELECT * FROM files WHERE id=?').get(id));
  }
  async function registerPath(p, { gid = null, uploader = 'user' } = {}) {
    p = path.resolve(String(p || '').replace(/^"|"$/g, ''));
    let st; try { st = fs.statSync(p); } catch { throw new Error('找不到这个文件：' + p); }
    if (!st.isFile()) throw new Error('只能登记文件，不能登记文件夹');
    if (st.size <= bigBytes()) return ingest(fs.createReadStream(p), { name: path.basename(p), gid, uploader });
    const dup = q('SELECT * FROM files WHERE path=? AND size=? AND copied=0').get(p, st.size);
    if (dup) return { ...fileOut(dup), duplicate: true };
    const r = q('INSERT INTO files(name, path, sha, size, mime, copied, gid, uploader, ts, mtime) VALUES(?,?,?,?,?,0,?,?,?,?)').run(path.basename(p), p, null, st.size, mimeOf(p), gid, uploader, now(), Math.round(st.mtimeMs));
    emit('files', { gid });
    return fileOut(q('SELECT * FROM files WHERE id=?').get(Number(r.lastInsertRowid)));
  }

  function attach(seat, p) {
    const { gid, agent } = parseSeat(seat);
    return copyLocal(p, gid, agent);
  }

  const transientRoots = () => {
    const env = process.env.AGENT_DESK_TRANSIENT;
    const list = [dataDir, ...(env != null ? env.split(';') : [os.tmpdir(), process.env.TEMP, process.env.TMP])];
    return list.filter(Boolean).map(d => path.resolve(d).toLowerCase());
  };
  const TRANSIENT_SEG = /[\\/][._-]?(?:temp|tmp|scratchpad)[\\/]/i;
  function isTransient(p) {
    const lp = path.resolve(p).toLowerCase();
    if (transientRoots().some(r => lp === r || lp.startsWith(r.endsWith(path.sep) ? r : r + path.sep))) return true;
    return process.env.AGENT_DESK_TRANSIENT == null && TRANSIENT_SEG.test(lp);
  }
  function copyLocal(p, gid, agent, { copy = false } = {}) {
    p = path.resolve(String(p || '').replace(/^"|"$/g, ''));
    let st; try { st = fs.statSync(p); } catch { throw new Error('找不到这个文件：' + p); }
    if (!st.isFile()) throw new Error('只能附文件');
    if (st.size > bigBytes() || (!copy && !isTransient(p))) {
      const dup = q('SELECT * FROM files WHERE path=? AND size=? AND copied=0 AND mtime=?').get(p, st.size, Math.round(st.mtimeMs));
      if (dup) return fileOut(dup);
      const r = q('INSERT INTO files(name, path, sha, size, mime, copied, gid, uploader, ts, mtime) VALUES(?,?,?,?,?,0,?,?,?,?)').run(path.basename(p), p, null, st.size, mimeOf(p), gid, agent, now(), Math.round(st.mtimeMs));
      emit('files', { gid }); return fileOut(q('SELECT * FROM files WHERE id=?').get(Number(r.lastInsertRowid)));
    }
    const buf = fs.readFileSync(p); const sha = crypto.createHash('sha256').update(buf).digest('hex');
    const dup = q('SELECT * FROM files WHERE sha=? AND copied=1').get(sha);
    if (dup && fs.existsSync(dup.path)) return fileOut(dup);
    const r = q('INSERT INTO files(name, path, sha, size, mime, copied, gid, uploader, ts) VALUES(?,?,?,?,?,1,?,?,?)').run(safeName(path.basename(p)), '', sha, buf.length, mimeOf(p), gid, agent, now());
    const id = Number(r.lastInsertRowid); const d = new Date();
    const sub = path.join(filesDir, `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`); fs.mkdirSync(sub, { recursive: true });
    const final = path.join(sub, `F${String(id).padStart(4, '0')}-${safeName(path.basename(p))}`);
    fs.writeFileSync(final, buf); q('UPDATE files SET path=? WHERE id=?').run(final, id);
    emit('files', { gid });
    return fileOut(q('SELECT * FROM files WHERE id=?').get(id));
  }

  const VIDEO_EXT = /\.(mp4|mov|m4v|mkv|webm|avi)$/i;
  const vqaEntry = () => process.env.AGENT_DESK_VQA || config.vqaEntry || path.join(config.toolDir || '', '..', 'visual-qa', 'vqa.mjs');

  const vqaWorkArgs = () => process.env.AGENT_DESK_VQA_WORK ? ['--work-dir', process.env.AGENT_DESK_VQA_WORK] : [];
  function runVqa(args, timeoutMs) {
    return new Promise(resolve => {
      let out = '', err = '', done = false;
      const p = spawn(process.execPath, [vqaEntry(), ...args], { windowsHide: true });
      const timer = setTimeout(() => { if (!done) { try { killTree(p.pid); } catch {  } resolve({ code: -1, json: null, err: `超过 ${Math.round(timeoutMs / 1000)} 秒没出结果` }); done = true; } }, timeoutMs);
      p.stdout.on('data', d => out += d); p.stderr.on('data', d => err += d);
      p.on('error', e => { if (!done) { done = true; clearTimeout(timer); resolve({ code: -1, json: null, err: e.message }); } });
      p.on('close', code => { if (done) return; done = true; clearTimeout(timer); let json = null; try { json = JSON.parse(out); } catch {  } resolve({ code, json, err: err.trim() }); });
    });
  }
  function vqaSelfcheck() {
    if (!fs.existsSync(vqaEntry())) return Promise.resolve({ ok: false, error: '找不到 vqa：' + vqaEntry() });
    return runVqa(['selfcheck', ...vqaWorkArgs()], 60000).then(r => r.json || { ok: false, error: r.err || `退出码 ${r.code}` });
  }
  let vqaCheck = { at: 0, res: null };
  async function vqaWorkDir() {
    if (!vqaCheck.res || Date.now() - vqaCheck.at > 600000) vqaCheck = { at: Date.now(), res: await vqaSelfcheck() };
    const r = vqaCheck.res;
    if (r?.ok && r.temp_writable && r.work_dir?.path) return { dir: r.work_dir.path };
    vqaCheck.at = 0;
    return { error: r?.work_dir?.error || r?.error || 'vqa 自检没通过' };
  }
  function autoSheet(gid, msgN, fileIds) {
    if (process.env.AGENT_DESK_AUTOSHEET === '0' || C.autoSheet === false) return;
    const vids = fileIds.map(i => q('SELECT * FROM files WHERE id=?').get(i)).filter(f => f && VIDEO_EXT.test(f.name || f.path || ''));
    if (!vids.length || !fs.existsSync(vqaEntry())) return;
    for (const f of vids) {
      vqaWorkDir().then(w => {
        if (w.error) return { code: 3, json: { ok: false, error_code: 'WORK_DIR_UNWRITABLE', error: w.error } };
        const target = path.join(w.dir, `desk-F${String(f.id).padStart(4, '0')}-${Date.now()}-sheet.png`);
        return runVqa(['sheet', f.path, '--out', target, '--work-dir', w.dir, '--count', String(C.sheetCount || 12), '--mode', 'audit'], (C.sheetTimeoutSec || 300) * 1000);
      }).then(r => {
        const j = r.json;
        if (j?.ok && Array.isArray(j.sheets) && j.sheets.length) {

          const ids = j.sheets.map(s => { const n = copyLocal(s.path, gid, 'system', { copy: true }).n; try { fs.rmSync(s.path, { force: true }); } catch {  } return n; });
          const src = j.source || {};
          const head = [src.width && src.height ? `${src.width}×${src.height}` : '', src.duration_sec != null ? `${Number(src.duration_sec).toFixed(2)} 秒` : '',
            `抽 ${j.frames?.length ?? '?'} 帧`, `${j.sheets.length} 页`].filter(Boolean).join(' · ');
          postMessage({ gid, sender: 'vqa', noRoute: true, replyTo: msgN,
            text: `${fmtM(msgN)} 附的 ${f.name} 自动拼图（vqa）：${head}${j.warnings?.length ? '\n注意：' + j.warnings.join('；') : ''}\n${ids.map(i => `[F${i}]`).join(' ')}` });
        } else {
          const why = j ? `${j.error_code || '失败'}：${String(j.error || '').slice(0, 200)}` : r.err.slice(0, 200) || `退出码 ${r.code}`;
          sysMsg(gid, `${fmtM(msgN)} 附的 ${f.name} 没能自动出拼图（${why}）。不影响交活；审片需要时手动跑 vqa sheet`);
        }
      }).catch(e => console.error('[vqa]', e.message));
    }
  }
  const getFile = id => fileOut(q('SELECT * FROM files WHERE id=?').get(id));
  const listFiles = gid => (gid ? q('SELECT * FROM files WHERE gid=? ORDER BY id DESC LIMIT 300').all(gid) : q('SELECT * FROM files ORDER BY id DESC LIMIT 300').all()).map(fileOut);

  function inbox() {
    const items = q('SELECT * FROM inbox WHERE done=0 ORDER BY id DESC').all().map(r => ({ id: 'I' + r.id, kind: r.kind, group: fmtS(r.gid), gid: r.gid, agent: r.agent,
      task: r.task ? fmtT(r.task) : null, msg: r.msg ? fmtM(r.msg) : null, text: r.text, data: JSON.parse(r.data), ts: r.ts }));
    const t = now();
    for (const r of q(`SELECT * FROM tasks WHERE status IN ('queued','delivered','working')`).all()) {
      const m = q('SELECT * FROM members WHERE gid=? AND agent=?').get(r.gid, r.agent); if (!m) continue;
      const st = seatStatus(m);
      const seat = `${fmtS(r.gid)}/${r.agent}`;
      const alerted = q("SELECT 1 FROM inbox WHERE done=0 AND task=? AND kind IN ('wake_fail','wake_unclaimed','watch_lost','rotate_unknown')").get(r.id);
      const waking = q("SELECT 1 FROM wakes WHERE task=? AND status IN ('running','sent','unknown')").get(r.id);

      if (r.status === 'queued' && !alerted && !waking && t - r.created > C.undeliveredSec * 1000 && !['waiting', 'working', 'stuck'].includes(st.state)) {
        items.push({ id: 'U' + r.id, kind: 'undelivered', group: fmtS(r.gid), gid: r.gid, agent: r.agent, task: fmtT(r.id), msg: fmtM(r.msg), ts: r.created,
          text: `${seat} 有新派活 ${fmtT(r.id)}，但它没在守候`,
          copy: `agent desk：你在 ${fmtS(r.gid)} 有新派活 ${fmtT(r.id)}。请读取：desk_read_task（seat=${seat}, task=${fmtT(r.id)}），或运行 node "${path.join(config.toolDir, 'desk.mjs')}" task ${fmtT(r.id)} --seat ${seat}` });
      } else if (r.status !== 'queued' && st.state === 'stuck') {
        items.push({ id: 'K' + r.id, kind: 'stuck', group: fmtS(r.gid), gid: r.gid, agent: r.agent, task: fmtT(r.id), msg: fmtM(r.msg), ts: r.updated,
          text: `${seat} 做 ${fmtT(r.id)} 已经 ${Math.round((t - (m.last_seen || r.updated)) / 60000)} 分钟没动静，可能在等你批准或卡住了，去它的窗口看看` });
      }
    }
    const ignored = new Set(q('SELECT key FROM inbox_ignored').all().map(r => r.key));
    return items.filter(i => !ignored.has(i.id)).sort((a, b) => b.ts - a.ts);
  }

  function resolveInbox(id, { accept = false, outcome = null } = {}) {
    const key = String(id);
    if (/^[UK]\d+$/.test(key)) {
      q('INSERT OR REPLACE INTO inbox_ignored(key, outcome, ts) VALUES(?,?,?)').run(key, outcome || 'ignored', now());
      emit('inbox', {});
      return null;
    }
    const n = Number(key.replace(/^I/, ''));
    const r = q('SELECT * FROM inbox WHERE id=?').get(n); if (!r) throw new Error('没有这一项');
    q('UPDATE inbox SET done=1, outcome=? WHERE id=?').run(accept ? 'accepted' : (outcome || 'done'), n);
    let out = null;
    if (accept && r.kind === 'proposal') {
      const d = JSON.parse(r.data); const target = d.target;
      if (!q('SELECT 1 FROM members WHERE gid=? AND agent=?').get(r.gid, target)) throw new Error(`${target} 已不在群里`);
      const ch = d.chain ? getChainRow(d.chain) : null;
      if (ch && ch.status !== 'halted' && d.reason !== 'side') {

        out = createTask(r.gid, target, r.msg, r.agent, false, { chain: ch.id, kind: 'ask', from: r.agent, auto: 0 });
        const rounds = ch.rounds + 1;
        setChain(ch.id, { rounds, cap: Math.max(ch.cap, rounds), status: 'open' });
        sysMsg(r.gid, `用户同意了 ${r.agent} 的提问：${fmtM(r.msg)} 已投给 ${target}（${out}，${fmtC(ch.id)} 第 ${rounds} 轮）`);
      } else {
        out = createTask(r.gid, target, r.msg, r.agent, false);
        sysMsg(r.gid, `用户同意了 ${r.agent} 的提议：${fmtM(r.msg)} 已派给 ${target}（${out}）`);
      }
    }
    emit('inbox', {});
    return out;
  }

  function plain(text) {
    return String(text || '').replace(/\[F\d+\]/g, '').replace(/(^|[\s(（])>\s?M\d+(?:\s*[-–~]\s*M?\d+)?/g, '$1').replace(/@[a-zA-Z][\w-]*/g, '')
      .replace(/[*#`>|]/g, '').replace(/\s+/g, ' ').trim();
  }

  function gist(msgId, len = 60) {
    const m = q('SELECT text, refs FROM messages WHERE id=?').get(msgId); if (!m) return '';
    let s = plain(m.text);
    if (!s || s === '读全部') { const r = JSON.parse(m.refs || '[]')[0]; if (r) s = plain(q('SELECT text FROM messages WHERE id=?').get(r)?.text); }
    return s.length > len ? s.slice(0, len) + '…' : s;
  }
  function overview(gid) {
    const g = q('SELECT * FROM groups WHERE id=?').get(gid); if (!g) throw new Error('没有这个群');
    const t = now();
    const open = q(`SELECT * FROM tasks WHERE gid=? AND status IN ('queued','delivered','working') ORDER BY id`).all(gid);
    const roots = open.filter(x => (x.kind || 'user') === 'user');
    const roleOf = Object.fromEntries(q('SELECT agent, role FROM members WHERE gid=?').all(gid).map(r => [r.agent, r.role || '']));
    const doing = roots.map(x => ({ task: fmtT(x.id), agent: x.agent, role: roleOf[x.agent] || '', by: x.by, status: x.status, msg: fmtM(x.msg), what: gist(x.msg), since: x.created,
      waitingOn: open.filter(a => a.chain && a.chain === x.chain && a.kind === 'ask').map(a => a.agent) }));
    const asks = open.filter(x => x.kind !== 'user' && !roots.some(r => r.chain && r.chain === x.chain))
      .map(x => ({ task: fmtT(x.id), agent: x.agent, by: x.by, status: x.status, msg: fmtM(x.msg), what: gist(x.msg), since: x.created, kind: x.kind }));
    const WAKE_KINDS = ['wake_fail', 'wake_unclaimed', 'watch_lost', 'undelivered', 'stuck', 'rotate_unknown', 'rotate_blocked'];
    const needYou = inbox().filter(i => i.gid === gid).map(i => ({ id: i.id, kind: i.kind, agent: i.agent, msg: i.msg, task: i.task,
      what: WAKE_KINDS.includes(i.kind) ? i.text : i.msg ? gist(parseM(i.msg), 80) : i.text, text: i.text, ts: i.ts,
      copy: i.copy || i.data?.copy || null, log: i.data?.log || null }));
    const said = q(`SELECT id, text, ts FROM messages WHERE gid=? AND sender='user' ORDER BY id DESC LIMIT 8`).all(gid)
      .map(m => ({ msg: fmtM(m.id), what: gist(m.id, 80), ts: m.ts })).filter(m => m.what);
    const done = q(`SELECT * FROM tasks WHERE gid=? AND status IN ('done','failed') AND COALESCE(kind,'user')='user' AND by='user' AND updated>? ORDER BY updated DESC LIMIT 8`)
      .all(gid, t - 3 * 86400000).map(x => {
        const r = x.reply ? q('SELECT text FROM messages WHERE id=?').get(x.reply)?.text : '';
        const first = plain(String(r || '').split(/\n/).find(l => plain(l).length > 4) || '');
        return { task: fmtT(x.id), agent: x.agent, status: x.status, what: gist(x.msg), result: first.length > 90 ? first.slice(0, 90) + '…' : first, reply: x.reply ? fmtM(x.reply) : null, ts: x.updated };
      });
    const chains = q(`SELECT * FROM chains WHERE gid=? AND status IN ('open','capped')`).all(gid).map(chainOut);
    const busy = [...new Set(doing.map(d => d.agent))];
    const line = [doing.length ? `在做 ${doing.length} 件（${busy.join('、')}）` : '没有在做的活', needYou.length ? `等你 ${needYou.length} 项` : '没有等你的事'].join(' · ');
    return { group: fmtS(gid), name: g.name, project: g.project, line, doing, asks, needYou, said, done, chains, ts: t };
  }

  function statusText() {
    const A = agents();
    const lines = [`已登记 agent：${Object.values(A).map(a => `${a.name}（${a.mode}/${a.wake}）`).join('、') || '无'}`];
    for (const g of listGroups().filter(g => !g.archived)) lines.push(`${g.id}「${g.name}」：${g.members.map(m => `${m.agent}=${m.stateLabel}${m.titleStale ? '（会话标题过期）' : ''}`).join('、') || '无成员'}`);
    return lines.join('\n');
  }
  function snapshot() {
    const dir = path.join(dataDir, 'snapshots');
    const f = path.join(dir, `desk-${new Date().toISOString().slice(0, 10)}.db`);
    try { fs.rmSync(f, { force: true }); db.exec(`VACUUM INTO '${f.replace(/'/g, "''")}'`); } catch (e) { console.error('[snapshot]', e.message); }
    const all = fs.readdirSync(dir).filter(x => /^desk-\d{4}-\d{2}-\d{2}\.db$/.test(x)).sort();
    for (const x of all.slice(0, Math.max(0, all.length - 7))) fs.rmSync(path.join(dir, x), { force: true });
  }

  return { db, ev, C, overview, setSeatRole, ROLE_PRESETS, teamPresets, endCollect, vqaSelfcheck, saveRecurring, deleteRecurring, runRecurring, recurSweep, hubUpdated, fileAnnotations, agents, registerAgent, retireAgent, listGroups, getGroup, createGroup, updateGroup, addMember, removeMember, joinText, hubBindings, publishHub, publishAssetEvent,
    postMessage, listMessages, getMessage, wait, inboxFor, readTask, readSince, readMsgs, readAll, reply, join, handoff, resume, handoffText, fileInfoFor, assertThreadBinding, rotateSeat,
    getForemanSeat, setForemanSeat, requestAntigravityProvision, requestSeatAudit, getModelCatalog,
    ingest, registerPath, attach, filesDir, getFile, listFiles, inbox, resolveInbox, statusText, snapshot, members, stopChain, extendChain,
    retryWake, listWakes, wakeStats, wakeSweep, maybeWake, testSay, setClientTag, clientRecord, editMessage, recallMessage, softwarePits, projectPitsOut, setHubLookup, setExpertLookup, listTodos, addTodo, updateTodo, deleteTodo, agentAddTodo,
    parseSeat, touch, checkReply, shotMentions, findDelivery, saveDelivery };
}

export function fmtSize(n) { if (n == null) return '?'; const u = ['B', 'KB', 'MB', 'GB']; let i = 0; while (n >= 1024 && i < 3) { n /= 1024; i++; } return (i ? n.toFixed(1) : n) + ' ' + u[i]; }
