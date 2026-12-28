import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PIT_LINE = /^\s*(?:[-*•]\s*)?\[软件坑\]\s*\S.*?(?:→|->)\s*\S/;
const stripQuoted = s => String(s).replace(/```[\s\S]*?```/g, ' ').replace(/`[^`\n]*`/g, ' ').replace(/「[^」\n]*」|“[^”\n]*”|"[^"\n]*"|『[^』\n]*』/g, ' ');
export const userLike = s => s === 'user' || String(s || '').startsWith('test:');

export const ANNOTATION_RE = /^(?:\[F\d+\]\s*)?批注\s+F\d+(?:\s+第\s*\d+\s*帧|\s*·\s*\d+\s*[×x]\s*\d+)/i;
export function isAnnotationText(text) {
  const s = String(text || '').replace(/(^|\s)>M\d+(?:[–-]M?\d+)?/g, ' ').replace(/\s+/g, ' ').trim();
  return ANNOTATION_RE.test(s);
}

export function pitLines(text) {
  const out = []; let inCode = false;
  for (const line of String(text || '').split('\n')) {
    if (/^\s*```/.test(line)) { inCode = !inCode; continue; }
    if (inCode || !PIT_LINE.test(stripQuoted(line))) continue;
    out.push(line.replace(/^\s*(?:[-*•]\s*)?\[软件坑\]\s*/, '').trim());
  }
  return out;
}

export function deskDataDir() {
  return process.env.AGENT_DESK_DATA || path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data');
}

export function projectRetro(project, { dataDir = deskDataDir(), clipLen = 110 } = {}) {
  const name = String(project || '').trim();
  const dbFile = path.join(dataDir, 'desk.db');
  const empty = note => ({ ok: false, groups: [], seats: [], followUps: [], note });
  if (!name) return empty('没给项目名');
  if (!fs.existsSync(dbFile)) return empty('找不到 agent desk 的数据（' + dbFile + '）');
  let db;
  try {
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
    db = new DatabaseSync(dbFile, { readOnly: true });
    db.exec('PRAGMA busy_timeout=3000');
    const groups = db.prepare('SELECT id FROM groups WHERE project=? ORDER BY id').all(name).map(g => g.id);
    if (!groups.length) return { ...empty('agent desk 里没有绑定这个项目的群'), ok: true };
    const IN = `(${groups.map(() => '?').join(',')})`;
    const has = (t, c) => db.prepare(`PRAGMA table_info(${t})`).all().some(x => x.name === c);
    const senderOf = db.prepare('SELECT sender FROM messages WHERE id=?');
    const followUps = [];
    for (const m of db.prepare(`SELECT id, gid, text, refs, ts, ${has('messages', 'client_tag') ? 'client_tag' : "'' client_tag"} FROM messages WHERE gid IN ${IN} AND sender='user' AND recalled IS NULL ORDER BY id`).all(...groups)) {
      let refs = []; try { refs = JSON.parse(m.refs || '[]'); } catch {  }

      const about = [...new Set(refs.map(r => senderOf.get(r)?.sender).filter(s => s && !userLike(s) && s !== 'system'))];
      if (!about.length) continue;
      const to = [...new Set([...String(m.text || '').matchAll(/@([\w.\-]+)/g)].map(x => x[1]))];
      const text = String(m.text || '').replace(/(^|\s)>M\d+(?:[–-]M?\d+)?/g, ' ').replace(/\s+/g, ' ').trim();
      followUps.push({ msg: 'M' + m.id, group: 'S' + String(m.gid).padStart(2, '0'), ts: m.ts, about, to, text: text.length > clipLen ? text.slice(0, clipLen) + '…' : text,
        annotation: isAnnotationText(text), client: !!m.client_tag });
    }
    const roles = db.prepare(`SELECT agent, MAX(role) role FROM members WHERE gid IN ${IN} GROUP BY agent`).all(...groups);
    const cnt = (sql, a) => db.prepare(sql).get(...groups, a).n;
    const delivered = has('deliveries', 'agent') ? a => cnt(`SELECT COUNT(*) n FROM deliveries WHERE gid IN ${IN} AND agent=?`, a) : () => 0;
    const seats = roles.map(r => ({ agent: r.agent, role: r.role || '',
      tasks: cnt(`SELECT COUNT(*) n FROM tasks WHERE gid IN ${IN} AND agent=? AND coalesce(kind,'user')='user'`, r.agent),
      asks: cnt(`SELECT COUNT(*) n FROM tasks WHERE gid IN ${IN} AND agent=? AND kind='ask'`, r.agent),
      delivered: delivered(r.agent), followUps: followUps.filter(f => f.about.includes(r.agent)).length }))
      .filter(s => s.tasks || s.asks || s.delivered).sort((a, b) => b.tasks - a.tasks);
    return { ok: true, groups: groups.map(g => 'S' + String(g).padStart(2, '0')), seats, followUps, note: '' };
  } catch (e) {
    return empty('读 agent desk 数据失败：' + e.message);
  } finally { try { db?.close(); } catch {  } }
}

export function projectPits(project, { days = 0, dataDir = deskDataDir() } = {}) {
  const name = String(project || '').trim();
  const dbFile = path.join(dataDir, 'desk.db');
  if (!name) return { ok: false, groups: [], pits: [], note: '没给项目名' };
  if (!fs.existsSync(dbFile)) return { ok: false, groups: [], pits: [], note: '找不到 agent desk 的数据（' + dbFile + '）' };
  let db;
  try {
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
    db = new DatabaseSync(dbFile, { readOnly: true });
    db.exec('PRAGMA busy_timeout=3000');
    const groups = db.prepare('SELECT id FROM groups WHERE project=? ORDER BY id').all(name).map(g => g.id);
    if (!groups.length) return { ok: true, groups: [], pits: [], note: 'agent desk 里没有绑定这个项目的群' };
    const since = days > 0 ? Date.now() - days * 86400000 : 0;
    const rows = db.prepare(`SELECT id, gid, sender, text, ts FROM messages WHERE gid IN (${groups.map(() => '?').join(',')}) AND ts>? AND kind IN ('chat','brief') AND recalled IS NULL ORDER BY id`).all(...groups, since);
    const pits = [];
    for (const r of rows) {
      if (userLike(r.sender)) continue;
      for (const text of pitLines(r.text)) pits.push({ msg: 'M' + r.id, group: 'S' + String(r.gid).padStart(2, '0'), sender: r.sender, ts: r.ts, text });
    }
    return { ok: true, groups: groups.map(g => 'S' + String(g).padStart(2, '0')), pits, note: '' };
  } catch (e) {
    return { ok: false, groups: [], pits: [], note: '读 agent desk 数据失败：' + e.message };
  } finally { try { db?.close(); } catch {  } }
}
