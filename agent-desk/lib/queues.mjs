import fs from 'node:fs';
import path from 'node:path';

const readJson = f => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };

const readReq = f => { try { return Object.fromEntries(fs.readFileSync(f, 'utf8').split(/\r?\n/).map(l => l.split(/=(.*)/s)).filter(x => x.length > 1).map(([k, v]) => [k.trim(), v.trim()])); } catch { return null; } };

const READERS = {

  'ae-bridge'(dir, now) {
    const alive = readJson(path.join(dir, 'alive.json'));
    if (!alive) return { ok: false, error: '读不到 alive.json' };
    const beatAge = now - (alive.tsMs || 0);
    const online = !!alive.alive && beatAge < 15000;
    let current = null;
    if (alive.busy && alive.currentReqId) {
      const id = alive.currentReqId;
      const req = readReq(path.join(dir, 'done', id + '.req')) || readReq(path.join(dir, 'inbox', id + '.req')) || {};
      current = { id, caller: req.caller || readJson(path.join(dir, 'tasks', id + '.json'))?.caller || '', since: alive.currentStartedTsMs || null };
    }
    let pending = [];
    try {
      pending = fs.readdirSync(path.join(dir, 'inbox')).filter(f => f.endsWith('.req'))
        .map(f => { const r = readReq(path.join(dir, 'inbox', f)) || {}; return { id: r.id || f.slice(0, -4), caller: r.caller || '', ts: Number(r.ts) || null }; })
        .sort((a, b) => (a.ts || 0) - (b.ts || 0));
    } catch {  }

    const recent = [];
    try {
      const tdir = path.join(dir, 'tasks');
      const files = fs.readdirSync(tdir).filter(f => f.endsWith('.json')).map(f => ({ f, t: fs.statSync(path.join(tdir, f)).mtimeMs }))
        .sort((a, b) => b.t - a.t).slice(0, 40);
      for (const { f } of files) {
        const j = readJson(path.join(tdir, f)); if (!j?.startedTsMs || !j?.finishedTsMs) continue;
        recent.push({ caller: j.caller || '', wait: j.queueWaitMs ?? Math.max(0, j.startedTsMs - (j.queuedTsMs || j.startedTsMs)), run: j.finishedTsMs - j.startedTsMs, ok: j.ok !== false, at: j.finishedTsMs });
      }
    } catch {  }
    const avg = a => a.length ? Math.round(a.reduce((s, x) => s + x, 0) / a.length) : null;
    return { ok: true, online, offlineReason: online ? null : (alive.alive ? `心跳停了 ${Math.round(beatAge / 1000)} 秒` : alive.reason || '桥报告不在线'),
      busy: !!alive.busy, current, pending, stats: { n: recent.length, waitAvg: avg(recent.map(r => r.wait)), runAvg: avg(recent.map(r => r.run)), lastAt: recent[0]?.at || null } };
  },
};

export function createQueues(dir) {
  let cache = { at: 0, list: [] };
  function load() {
    if (!fs.existsSync(dir)) return [];
    const out = [];
    for (const f of fs.readdirSync(dir).filter(f => f.endsWith('.json'))) {
      const q = readJson(path.join(dir, f));
      if (q?.id && q.team && q.dir && READERS[q.type]) out.push(q); else console.error('[queues.d]', f, '缺 id/team/dir 或 type 不认识');
    }
    return out;
  }

  function status() {
    const now = Date.now();
    if (now - cache.at < 2000) return cache.list;
    cache = { at: now, list: load().map(q => {
      let s; try { s = READERS[q.type](q.dir, now); } catch (e) { s = { ok: false, error: e.message }; }
      return { id: q.id, team: q.team, label: q.label || q.id, type: q.type, ...s };
    }) };
    return cache.list;
  }
  return { status };
}
