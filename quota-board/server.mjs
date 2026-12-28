import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import {
  ROOT, loadConfig, dataDir, logDir, ensureDir, logSystem, logHttp,
  probeProvider, viewAll, viewProvider, getProvider, readLog, readManual,
  writeManual, logHeadlines, nowIso, localDay, readLatest, cleanupLogs, logPolicy,
} from './core.mjs';

const argv = process.argv.slice(2);
const flagVal = (name, dflt) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : dflt;
};
const has = (name) => argv.includes(`--${name}`);

const cfg = loadConfig();
const PORT = Number(flagVal('port', cfg.app?.port ?? 17799));
const HOST = '127.0.0.1';
const TOKEN = process.env.QUOTA_BOARD_TOKEN || '';
const NO_REFRESH = has('no-refresh');
const AUTO_TICK_MS = 60 * 1000;

const PUBLIC_DIR = path.join(ROOT, 'public');
const inflight = new Map();

ensureDir(dataDir(cfg));
ensureDir(logDir(cfg));

// ── 刷新调度：按各自 refreshSec 懒刷新，同一服务不并发 ────────
function refresh(id, trigger = 'auto', actor = 'scheduler') {
  if (inflight.has(id)) return inflight.get(id);
  const p = probeProvider(cfg, id, { trigger, actor })
    .catch((e) => { logSystem(cfg, { event: 'refresh-error', providerId: id, message: String(e.message || e) }); return null; })
    .finally(() => inflight.delete(id));
  inflight.set(id, p);
  return p;
}

/**
 * 判断某服务是否到点该自动刷新。
 * ⚠️ 判据必须用 **探针自己的时间戳**（`data/<id>/latest.json` 的 `ts`），**不能用面板的 `fetchedAt`**
 * —— 手填压住自动值后 `fetchedAt` 会变成手填时刻，用它判断会让探针**永远不再自动跑**。
 */
function lastScanMs(id) {
  const l = readLatest(cfg, id);
  const t = l?.ts ? Date.parse(l.ts) : 0;
  return Number.isFinite(t) ? t : 0;
}

function dueProviders() {
  const now = Date.now();
  const due = [];
  for (const p of cfg.providers) {
    if (p.kind !== 'auto' || !(p.refreshSec > 0)) continue;
    const last = lastScanMs(p.id);
    if (!last || now - last >= p.refreshSec * 1000) due.push(p.id);
  }
  return due;
}

if (!NO_REFRESH) {
  const t = setInterval(() => { for (const id of dueProviders()) refresh(id, 'auto'); }, AUTO_TICK_MS);
  t.unref?.();
}

// ── 日志清理调度：每小时一次；无变化行清掉，**变化行永久留档** ──
let lastCleanup = null;
function runCleanup(reason = 'timer', opts = {}) {
  try {
    const r = cleanupLogs(cfg, cfg.providers.map((p) => p.id), opts);
    lastCleanup = { ...r, reason };
    const removed = r.providers.reduce((a, x) => a + x.removedFiles.length, 0) + r.system.removedFiles.length + r.http.removedFiles.length;
    const compacted = r.providers.reduce((a, x) => a + x.compactedFiles.length, 0) + r.system.compactedFiles.length + r.http.compactedFiles.length;
    console.log(`  日志清理（${reason}）：删整份 ${removed} 个 ｜ 压缩 ${compacted} 个 ｜ 丢弃无变化行 ${r.totalDropped}`);
    return r;
  } catch (e) {
    logSystem(cfg, { event: 'log-cleanup-error', reason, message: String(e.message || e) });
    console.error(`  日志清理失败：${e.message}`);
    return null;
  }
}
if (!NO_REFRESH) {
  const t1 = setInterval(() => runCleanup('timer'), Number(cfg.app?.compactEverySec ?? 3600) * 1000);
  t1.unref?.();
  setTimeout(() => runCleanup('startup'), Number(cfg.app?.compactOnStartSec ?? 60) * 1000).unref?.();
}

// ── HTTP ────────────────────────────────────────────────────
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };

function send(res, code, body, type = 'application/json; charset=utf-8') {
  const payload = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body, null, 2);
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(payload);
}

function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('请求体过大（>1MB）')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) return resolve({});
      try { resolve(JSON.parse(raw)); } catch (e) { reject(new Error(`请求体不是合法 JSON：${e.message}`)); }
    });
    req.on('error', reject);
  });
}

function authorized(req) {
  if (!TOKEN) return true;
  const h = req.headers['authorization'] || '';
  const bearer = h.startsWith('Bearer ') ? h.slice(7).trim() : '';
  return bearer === TOKEN || req.headers['x-quota-token'] === TOKEN;
}

const server = http.createServer(async (req, res) => {
  const origin = 'http://' + HOST + ':' + PORT;
  if (req.headers.host !== HOST + ':' + PORT || (req.headers.origin && req.headers.origin !== origin) ||
      (req.method === 'POST' && !(req.headers['content-type'] || '').startsWith('application/json')))
    return send(res, 403, { ok: false, error: '仅支持本机同源请求，写入使用 JSON' });
  let url;
  try { url = new URL(req.url, origin); } catch { return send(res, 400, { ok: false }); }
  const seg = url.pathname.split('/').filter(Boolean);
  const t0 = Date.now();

  const logReq = (code) => logHttp(cfg, {
    method: req.method, path: url.pathname, query: url.search || '', status: code,
    ms: Date.now() - t0, ua: String(req.headers['user-agent'] || '').slice(0, 120),
    actor: req.headers['x-quota-actor'] ? String(req.headers['x-quota-actor']).slice(0, 60) : '',
  });

  try {
    // ── 元信息 ──
    if (url.pathname === '/api/meta') {
      logReq(200);
      return send(res, 200, {
        ok: true, app: cfg.app?.name || 'quota-board', schemaVersion: cfg.schemaVersion,
        today: localDay(), now: nowIso(),
        authRequired: Boolean(TOKEN), dataDir: 'data', logDir: 'logs',
        manualStaleHours: Number(cfg.app?.manualStaleHours ?? 24),
        autoRefresh: !NO_REFRESH,
        refreshPolicy: {
          onStartup: !NO_REFRESH,
          startupDelaySec: Number(cfg.app?.autoRefreshOnStartSec ?? 5),
          tickSec: AUTO_TICK_MS / 1000,
          perProvider: Object.fromEntries(cfg.providers.map((p) => [p.id, { kind: p.kind, refreshSec: p.refreshSec }])),
          manual: '手动刷新：面板「刷新」/「全部刷新」按钮，或 POST /api/snapshot',
        },
        providerIds: cfg.providers.map((p) => p.id),
        logPolicy: logPolicy(cfg),
        lastCleanup: lastCleanup ? { at: lastCleanup.at, reason: lastCleanup.reason, dropped: lastCleanup.totalDropped } : null,
      });
    }

    // ── 日志清理：状态 / 手动触发 ──
    if (url.pathname === '/api/cleanup' && req.method === 'GET') {
      logReq(200);
      return send(res, 200, { ok: true, policy: logPolicy(cfg), last: lastCleanup });
    }
    if (url.pathname === '/api/cleanup' && req.method === 'POST') {
      if (!authorized(req)) { logReq(401); return send(res, 401, { ok: false, error: '需要 token' }); }
      const body = await readBody(req);
      const r = runCleanup(String(body.actor || 'api'), body.force === true ? { force: true } : {});
      logSystem(cfg, { event: 'log-cleanup-manual', actor: body.actor || 'api', dropped: r?.totalDropped ?? null });
      logReq(200);
      return send(res, r ? 200 : 500, { ok: Boolean(r), policy: logPolicy(cfg), last: lastCleanup });
    }

    // ── 服务列表 ──
    if (url.pathname === '/api/providers' && req.method === 'GET') {
      const deep = url.searchParams.get('deep') === '1';
      const body = deep
        ? { ok: true, now: nowIso(), providers: viewAll(cfg).map((v) => ({ ...v, log: readLog(cfg, v.id, { limit: 20 }) })) }
        : { ok: true, now: nowIso(), providers: viewAll(cfg) };
      logReq(200);
      return send(res, 200, body);
    }

    // ── 单服务 ──
    if (seg[0] === 'api' && seg[1] === 'providers' && seg[2] && seg.length === 3 && req.method === 'GET') {
      const id = decodeURIComponent(seg[2]);
      logReq(200);
      return send(res, 200, { ok: true, now: nowIso(), provider: viewProvider(cfg, id), manual: readManual(cfg, id) });
    }

    // ── 主动探针 ──
    if (url.pathname === '/api/snapshot' && req.method === 'POST') {
      if (!authorized(req)) { logReq(401); return send(res, 401, { ok: false, error: '需要 token（Authorization: Bearer <token>）' }); }
      const body = await readBody(req);
      const actor = String(body.actor || req.headers['x-quota-actor'] || 'api').slice(0, 60);
      const ids = body.id ? [String(body.id)] : cfg.providers.filter((p) => body.all === true || p.kind === 'auto').map((p) => p.id);
      const results = [];
      for (const id of ids) {
        if (body.wait === false) { refresh(id, 'api', actor); results.push({ id, queued: true }); continue; }
        const r = await refresh(id, 'api', actor);
        results.push(r ? { id, status: r.status, meters: r.meters, note: r.note } : { id, status: 'error' });
      }
      logSystem(cfg, { event: 'snapshot', actor, ids: ids.join(','), via: 'http' });
      logReq(200);
      return send(res, 200, { ok: true, results });
    }

    // ── 手填 / 覆盖数值 ──
    if (url.pathname === '/api/set' && req.method === 'POST') {
      if (!authorized(req)) { logReq(401); return send(res, 401, { ok: false, error: '需要 token' }); }
      const body = await readBody(req);
      const id = String(body.id || '');
      getProvider(cfg, id); // 未登记即抛错
      const patch = {
        meters: body.meters || {},
        watched: body.watched || {},
        note: body.note ?? undefined,
        status: body.status ?? undefined,
      };
      for (const bad of ['note', 'status']) if (patch[bad] === undefined) delete patch[bad];
      const next = writeManual(cfg, id, { ...patch, actor: String(body.actor || 'api').slice(0, 60) });
      logSystem(cfg, { event: 'manual-set', providerId: id, actor: body.actor || 'api', meters: Object.keys(patch.meters) });
      // 手填也算一条「取数」记录，落到该服务自己的日志里
      const { logProvider } = await import('./core.mjs');
      logProvider(cfg, id, { event: 'manual-entry', actor: body.actor || 'api', status: 'manual', meters: Object.entries(patch.meters).map(([k, v]) => ({ key: k, label: v.label || k, value: v.value ?? null, percent: v.percent ?? null, unit: v.unit ?? null })), note: patch.note ?? null });
      logReq(200);
      return send(res, 200, { ok: true, provider: viewProvider(cfg, id), manual: next });
    }

    // ── 外部程序写日志（分类存到该服务目录） ──
    if (url.pathname === '/api/log' && req.method === 'POST') {
      if (!authorized(req)) { logReq(401); return send(res, 401, { ok: false, error: '需要 token' }); }
      const body = await readBody(req);
      const id = String(body.id || body.providerId || '');
      getProvider(cfg, id);
      const { logProvider } = await import('./core.mjs');
      logProvider(cfg, id, {
        event: String(body.event || 'note').slice(0, 60),
        actor: String(body.actor || req.headers['x-quota-actor'] || 'external').slice(0, 60),
        level: String(body.level || 'info').slice(0, 20),
        message: String(body.message ?? '').slice(0, 2000),
        data: body.data && typeof body.data === 'object' ? JSON.stringify(body.data).slice(0, 2000) : null,
      });
      logReq(200);
      return send(res, 200, { ok: true, id, day: localDay() });
    }

    // ── 某服务的日志 ──
    if (seg[0] === 'api' && seg[1] === 'logs' && seg[2] && req.method === 'GET') {
      const id = decodeURIComponent(seg[2]);
      const day = url.searchParams.get('day') || undefined;
      const limit = Math.min(1000, Number(url.searchParams.get('limit') || 100));
      const out = id === 'system' || id === 'http'
        ? readLog(cfg, id, { day, limit })
        : (getProvider(cfg, id), readLog(cfg, id, { day, limit }));
      logReq(200);
      return send(res, 200, { ok: true, ...out });
    }

    // ── 全部服务的最近日志 ──
    if (url.pathname === '/api/logs' && req.method === 'GET') {
      logReq(200);
      return send(res, 200, { ok: true, now: nowIso(), heads: logHeadlines(cfg, cfg.providers, Number(url.searchParams.get('n') || 3)) });
    }

    // ── 静态资源 ──
    if (req.method === 'GET' && !url.pathname.startsWith('/api/')) {
      const rel = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, '');
      const file = path.resolve(PUBLIC_DIR, rel);
      if (!['index.html','app.js'].includes(rel)) { logReq(403); return send(res, 403, { ok: false, error: '非法路径' }); }
      if (!fs.existsSync(file) || !fs.statSync(file).isFile()) { logReq(404); return send(res, 404, { ok: false, error: `没有这个资源：${url.pathname}` }); }
      logReq(200);
      return send(res, 200, fs.readFileSync(file), MIME[path.extname(file).toLowerCase()] || 'application/octet-stream');
    }

    logReq(404);
    return send(res, 404, { ok: false, error: `没有这个接口：${req.method} ${url.pathname}` });
  } catch (err) {
    const code = err.code === 'NO_PROVIDER' ? 404 : 500;
    logSystem(cfg, { event: 'http-error', path: url.pathname, message: String(err.message || err) });
    logReq(code);
    return send(res, code, { ok: false, error: String(err.message || err) });
  }
});

server.listen(PORT, HOST, () => {
  logSystem(cfg, { event: 'server-start', host: HOST, port: PORT, pid: process.pid, autoRefresh: !NO_REFRESH, authRequired: Boolean(TOKEN) });
  console.log(`quota-board 已启动：http://${HOST}:${PORT}/  （元信息 http://${HOST}:${PORT}/api/meta）`);
  console.log(`  服务：${cfg.providers.map((p) => p.id).join(', ')}`);
  console.log(`  数据：${dataDir(cfg)}   日志：${logDir(cfg)}（按服务分目录）`);
  if (NO_REFRESH) {
    console.log('  --no-refresh：已关闭自动刷新（启动刷新与每小时巡检都不跑），只能手动触发 /api/snapshot');
  } else {
    // ① 启动即刷一次（全部服务，含手动条目型 —— 让面板一开就是热数据）
    // ② 之后每 60 秒巡检一次：谁的 refreshSec 到点就刷谁（各服务间隔不同）
    const delaySec = Number(cfg.app?.autoRefreshOnStartSec ?? 5);
    console.log(`  启动 ${delaySec}s 后：先全部刷一轮；之后每 ${AUTO_TICK_MS / 1000}s 巡检，到点的按各自间隔刷（${cfg.providers.filter((p) => p.kind === 'auto' && p.refreshSec > 0).map((p) => `${p.id} ${Math.round(p.refreshSec / 60)}min`).join(' / ') || '无'}）`);
    setTimeout(() => {
      console.log('  ▶ 启动刷新开始…');
      Promise.all(cfg.providers.map((p) => refresh(p.id, 'startup', 'server')))
        .then((rs) => {
          const ok = rs.filter((r) => r && (r.status === 'ok' || r.status === 'warn' || r.status === 'manual')).length;
          console.log(`  ✓ 启动刷新完成：${ok}/${rs.length} 个服务有结果（失败的在面板上显示卡在哪一步）`);
        })
        .catch((e) => console.error(`  启动刷新出错：${e.message}`));
    }, delaySec * 1000).unref?.();
  }
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => { logSystem(cfg, { event: 'server-stop', signal: sig }); server.close(() => process.exit(0)); });
}
