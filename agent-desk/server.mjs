import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openStore, parseS, parseF, mimeOf } from './lib/store.mjs';
import { agentTools } from './lib/tools.mjs';
import { shotTools } from './lib/shotflow.mjs';
import { connectHub } from './lib/hub.mjs';

import { createQueues } from './lib/queues.mjs';
import { screenClip, screenClipSupported } from './lib/screenclip.mjs';

const TOOL_DIR = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const cfg = JSON.parse(fs.readFileSync(path.join(TOOL_DIR, 'config.json'), 'utf8'));
if (process.env.AGENT_DESK_DISABLE_CLIENTS === '1') {
  Object.assign(cfg, { enableCodexWake: false, enableCodexSeats: false, enableAntigravitySeats: false, autoRotateEnabled: false });
}
const PORT = Number(arg('--port', process.env.AGENT_DESK_PORT || cfg.port));
const DATA = path.resolve(TOOL_DIR, arg('--data', process.env.AGENT_DESK_DATA || cfg.dataDir));
const VERSION = '0.2.0';
const BOOT = Date.now();

async function alreadyRunning() {
  try { const r = await fetch(`http://127.0.0.1:${PORT}/api/ping`, { signal: AbortSignal.timeout(800) }); const j = await r.json(); return j.app === 'agent-desk'; } catch { return false; }
}
if (await alreadyRunning()) {
  console.log(`agent desk 已在运行：http://127.0.0.1:${PORT}/`);
  if (argv.includes('--open')) openUrl(`http://127.0.0.1:${PORT}/`);
  process.exit(0);
}

fs.mkdirSync(DATA, { recursive: true, mode: 0o700 });
const tokenFile = path.join(DATA, 'token.txt');
if (!fs.existsSync(tokenFile)) fs.writeFileSync(tokenFile, crypto.randomBytes(24).toString('hex'), { flag: 'wx', mode: 0o600 });
const TOKEN = fs.readFileSync(tokenFile, 'utf8').trim();
if (!/^[0-9a-f]{48}$/.test(TOKEN)) throw new Error('凭据文件格式有误，请检查数据目录');
const webToken = crypto.randomBytes(24).toString('hex');
const cookieName = 'agent_desk_web_' + PORT;

const FILES = process.env.AGENT_DESK_FILES || (process.env.AGENT_DESK_DATA || arg('--data', '') ? '' : cfg.filesDir || '');
const store = await openStore({ dataDir: DATA, config: { ...cfg, filesDir: FILES, toolDir: TOOL_DIR } });
const TOOLS = agentTools(store);
const hub = await connectHub(store, process.env.AGENT_DESK_HUB_DIR || path.join(TOOL_DIR, '..', 'project-hub'));
store.setHubLookup((project, id) => hub.versionFiles(project, id));
store.setExpertLookup(role => hub.expertFor(role));
Object.assign(TOOLS, shotTools({ store, hub, hubDir: process.env.AGENT_DESK_HUB_DIR || path.join(TOOL_DIR, '..', 'project-hub') }));
const appClients = new Set(); let appSeen = false, appTimer = null;
const APP_GRACE_MS = Number(process.env.AGENT_DESK_APP_GRACE_MS) || 10000;
const queues = createQueues(process.env.AGENT_DESK_QUEUES_DIR || path.join(TOOL_DIR, 'queues.d'));

function loadTools() {
  const dir = path.join(TOOL_DIR, 'tools.d'); const out = [];
  for (const f of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    if (!f.endsWith('.json')) continue;
    try { const t = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); if (t.id && t.open?.type === 'url' && isLocalUrl(t.open.target)) out.push(t); } catch (e) { console.error('[tools.d]', f, e.message); }
  }
  return out;
}
const isLocalUrl = u => { try { const x = new URL(u); return ['127.0.0.1', 'localhost'].includes(x.hostname) && /^https?:$/.test(x.protocol); } catch { return false; } };
async function health(t) {
  if (!t.health?.url || !isLocalUrl(t.health.url)) return null;
  try { const r = await fetch(t.health.url, { redirect: 'error', signal: AbortSignal.timeout(1200) }); return r.status < 500; } catch { return false; }
}
async function widget(t) {
  if (!t.widget?.url || !isLocalUrl(t.widget.url)) return null;
  const r = await fetch(t.widget.url, { redirect: 'error', signal: AbortSignal.timeout(2500) }); const j = await r.json();
  if (t.widget.kind === 'quota-board') {
    return { rows: (j.providers || []).map(p => {
      const m = (p.meters || [])[0];
      let pct = m?.percent ?? null; if (pct != null && m.percentBasis === 'used') pct = 100 - pct;
      const val = m ? (m.value != null ? `${m.value}${m.unit || ''}` : m.remaining != null ? `剩 ${m.remaining}${m.unit || ''}` : '') : '';
      return { id: p.id, label: p.name, value: [pct != null ? Math.round(pct) + '%' : '', val].filter(Boolean).join(' · ') || (p.error ? '取数失败' : '—'),
        pct, level: p.error ? 'gray' : pct == null ? 'gray' : pct > 50 ? 'ok' : pct >= 20 ? 'warn' : 'bad', resetAt: m?.resetAt || null, status: p.status };
    }) };
  }
  return j;
}
async function toolsText() {
  const ts = loadTools(); if (!ts.length) return '没有挂任何工具';
  const hs = await Promise.all(ts.map(health));
  return ts.map((t, i) => `- ${t.id}「${t.label}」${hs[i] == null ? '' : hs[i] ? '（在线）' : '（未启动）'}：${t.description || ''}；打开：${t.open.type === 'url' ? t.open.target : '运行 ' + t.open.target}`).join('\n');
}

function openUrl(u) {
  const app = process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  spawn(app, [u], { detached: true, stdio: 'ignore', windowsHide: true }).on('error', () => console.log(u)).unref();
}
function explorer(args) {
  if (process.platform !== 'win32') throw new Error('此操作需要 Windows 资源管理器');
  spawn('explorer.exe', args, { detached: true, stdio: 'ignore' }).on('error', e => console.error(e.message)).unref();
}
const OPENABLE = new Set(['.pdf', '.docx', '.doc', '.xlsx', '.xls', '.pptx', '.ppt', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.mp4', '.mov', '.mkv', '.avi', '.webm', '.mp3', '.wav', '.flac', '.m4a', '.txt', '.md', '.csv', '.json', '.psd', '.svg']);

const rigSessions = new Map();
const rigStarting = new Map();
async function rigHealthy(url) {
  try { const r = await fetch(new URL('api/health', url), { signal: AbortSignal.timeout(1200) }); return r.ok; } catch { return false; }
}
function closeRigSessions() {
  for (const s of rigSessions.values()) { try { s.child.kill(); } catch { } }
  rigSessions.clear();
}
async function launchRigAlign(card) {
  if (!process.env.AGENT_DESK_RIG_LAUNCHER && !process.env.AGENT_DESK_RIG_DIR) throw new Error('尚未设置本地校准工具');
  const psd = path.resolve(String(card.psd || ''));
  const draft = path.resolve(String(card.draft || ''));
  const output = path.resolve(String(card.output || path.dirname(draft)));
  if (!fs.existsSync(draft) || !/\.json$/i.test(draft)) throw new Error('找不到 rig-spec 初稿：' + draft);
  if (!fs.existsSync(psd) || !/\.(psd|psb)$/i.test(psd)) throw new Error('找不到 PSD 文件：' + psd);
  fs.mkdirSync(output, { recursive: true });

  const key = [psd, draft, output].map(p => p.toLowerCase()).join('|');
  const existing = rigSessions.get(key);
  if (existing && existing.child.exitCode === null && !existing.child.killed) {
    if (await rigHealthy(existing.url)) return { url: existing.url, reused: true, role: card.role || '' };
    try { existing.child.kill(); } catch { }
    rigSessions.delete(key);
  }
  if (rigStarting.has(key)) {
    const r = await rigStarting.get(key);
    return { url: r.url, reused: true, role: card.role || '' };
  }

  const p = (async () => {
    const customLauncher = String(process.env.AGENT_DESK_RIG_LAUNCHER || '').trim();
    let cmd, args, cwd;
    if (customLauncher) {
      cmd = process.execPath;
      args = [customLauncher, '--psd', psd, '--parameters', draft, '--output', output, '--port', '0', '--no-browser'];
      cwd = path.dirname(customLauncher);
    } else {
      const rigDir = process.env.AGENT_DESK_RIG_DIR;
      const appPy = path.join(rigDir, 'app.py');
      if (!fs.existsSync(appPy)) throw new Error('找不到 spine-rig-align/app.py：' + appPy);
      const venvPy = path.join(rigDir, '.venv', 'Scripts', 'python.exe');
      cmd = fs.existsSync(venvPy) ? venvPy : 'python';
      args = [appPy, '--psd', psd, '--parameters', draft, '--output', output, '--port', '0', '--no-browser'];
      cwd = rigDir;
    }

    const child = spawn(cmd, args, {
      cwd,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', PYTHONUNBUFFERED: '1' },
    });
    let out = '', err = '';
    const url = await new Promise((resolve, reject) => {
      let settled = false;
      const done = (fn, val) => { if (settled) return; settled = true; clearTimeout(timer); fn(val); };
      const timer = setTimeout(() => {
        try { child.kill(); } catch { }
        const tail = (err || out).trim().split(/\r?\n/).slice(-5).join(' | ');
        done(reject, new Error('启动超时（300 秒）' + (tail ? '：' + tail : '')));
      }, 300000);
      const scan = chunk => {
        const m = /(?:编辑器：)?(http:\/\/127\.0\.0\.1:\d+\/)/.exec(out + '\n' + err);
        if (m) done(resolve, m[1]);
      };
      child.stdout.on('data', d => { out += d.toString('utf8'); scan(); });
      child.stderr.on('data', d => { err += d.toString('utf8'); scan(); });
      child.on('error', e => done(reject, new Error('无法拉起校准工具：' + e.message)));
      child.on('exit', (code, sig) => {
        const tail = (err || out).trim().split(/\r?\n/).filter(Boolean).slice(-4).join(' | ');
        done(reject, new Error(`校准工具提前退出（code=${code ?? sig ?? '?'}）` + (tail ? '：' + tail : '')));
      });
    });

    let healthy = false;
    for (let i = 0; i < 5; i++) {
      if (await rigHealthy(url)) { healthy = true; break; }
      await new Promise(r => setTimeout(r, 200));
    }
    if (!healthy) {
      try { child.kill(); } catch { }
      throw new Error('校准工具已输出地址但 /api/health 未响应：' + url);
    }
    rigSessions.set(key, { child, url });
    child.on('exit', () => { if (rigSessions.get(key)?.child === child) rigSessions.delete(key); });
    return { url, reused: false, role: card.role || '' };
  })();

  rigStarting.set(key, p);
  try { return await p; } finally { rigStarting.delete(key); }
}

const send = (res, code, body, headers = {}) => { const b = typeof body === 'string' ? body : JSON.stringify(body); res.writeHead(code, { 'Content-Type': typeof body === 'string' ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers }); res.end(b); };
const ok = (res, data = {}) => send(res, 200, { ok: true, ...data });
const fail = (res, code, msg) => send(res, code, { ok: false, error: msg });
async function body(req, limit = 2 * 1024 * 1024) {
  const chunks = []; let n = 0;
  for await (const c of req) { n += c.length; if (n > limit) throw new Error('请求太大'); chunks.push(c); }
  const s = Buffer.concat(chunks).toString('utf8'); return s ? JSON.parse(s) : {};
}
const cookieToken = req => (req.headers.cookie || '').split(';').map(t => t.trim()).find(t => t.startsWith(cookieName + '='))?.slice(cookieName.length + 1);
const bearer = req => (/^Bearer\s+(\S+)$/i.exec(req.headers.authorization || '') || [])[1];
const matches = (a,b) => /^[0-9a-f]{48}$/.test(a || '') && crypto.timingSafeEqual(Buffer.from(a),Buffer.from(b));
const authed = req => matches(bearer(req), TOKEN) || matches(cookieToken(req), webToken);

const fromWebPage = req => {
  const t = cookieToken(req);
  return matches(t, webToken) && req.headers['sec-fetch-site'] === 'same-origin';
};
const USER_ONLY = [
  ['POST', /^\/api\/groups\/S\d+\/members\/[a-z0-9_-]+\/rotate$/i],
  ['POST', /^\/api\/groups\/S\d+\/members\/[a-z0-9_-]+\/provision$/i],
  ['POST', /^\/api\/foreman$/],
  ['POST', /^\/api\/foreman\/audit$/],
  ['POST', /^\/api\/files\/F?\d+\/(open|reveal)$/i],
  ['POST', /^\/api\/tools\/[a-z0-9_-]+\/open$/i],
  ['POST', /^\/api\/screen\/clip$/],
  ['POST', /^\/api\/groups\/S\d+\/messages$/i],
  ['POST', /^\/api\/groups$/],
  ['PATCH', /^\/api\/groups\/S\d+$/i],
  ['POST', /^\/api\/groups\/S\d+\/members$/i],
  ['DELETE', /^\/api\/groups\/S\d+\/members\//i],
  ['POST', /^\/api\/agents\/[a-z0-9_-]+\/retire$/i],
  ['POST', /^\/api\/groups\/S\d+\/hub\/V\d+\/annotations$/i],
  ['DELETE', /^\/api\/groups\/S\d+\/hub\/V\d+\/annotations\//i],
  ['POST', /^\/api\/groups\/S\d+\/hub\/V\d+\/(open|reveal)$/i],
  ['POST', /^\/api\/groups\/S\d+\/hub\/candidates\/K\d+\/pick$/i],
  ['POST', /^\/api\/hub\/cross(?:\/|$)/],
  ['POST', /^\/api\/hub\/projects(?:\/|$)/],
  ['POST', /^\/api\/hub\/deleted\//],
  ['PATCH', /^\/api\/groups\/S\d+\/members\//i],
  ['POST', /^\/api\/inbox\//],
  ['POST', /^\/api\/chains\//],
  ['POST', /^\/api\/messages\/M\d+\/client$/i],
  ['PATCH', /^\/api\/messages\/M\d+$/i],
  ['POST', /^\/api\/messages\/M\d+\/recall$/i],
  ['POST', /^\/api\/groups\/S\d+\/timeline\/comp$/i],
  ['POST', /^\/api\/groups\/S\d+\/todos$/i],
  ['PATCH', /^\/api\/todos\/\d+$/],
  ['DELETE', /^\/api\/todos\/\d+$/],
  ['POST', /^\/api\/discussions\//],
  ['POST', /^\/api\/groups\/S\d+\/recurrings$/i],
  ['DELETE', /^\/api\/recurrings\/\d+$/],
  ['POST', /^\/api\/recurrings\/\d+\/run$/],
  ['POST', /^\/api\/tools\/spine-rig-align\/(launch|reveal)$/i],
];
const ALLOWED_HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);
const ALLOWED_ORIGINS = new Set([`http://127.0.0.1:${PORT}`, `http://localhost:${PORT}`]);

const clients = new Set();
store.ev.on('event', e => { const s = `data: ${JSON.stringify(e)}\n\n`; for (const c of clients) c.write(s); });
setInterval(() => { for (const c of clients) c.write(': ping\n\n'); }, 25000).unref();

const THREAD_GUARDED_TOOLS = new Set([
  'desk_read_task', 'desk_reply', 'desk_deliver', 'desk_handoff', 'desk_note',
  'desk_attach', 'desk_todo_add', 'desk_client_record', 'desk_test_say', 'desk_rotate',
]);
const reqThreadId = req => String(req.headers['x-desk-thread-id'] || '').trim();
const reqIsSubagent = req => req.headers['x-desk-subagent'] === '1';
function assertCallerNotSubagent(toolName, isSubagent) {
  if (isSubagent && (THREAD_GUARDED_TOOLS.has(toolName) || toolName === 'desk_join')) {
    throw Object.assign(new Error('子代理禁止直接以主席位身份写群或改绑席位，请交由主会话汇报'), { status: 403 });
  }
}

// ---------- MCP（Streamable HTTP，只用 JSON 应答） ----------
async function mcp(req, res) {
  if (req.method !== 'POST') return send(res, 405, { error: 'POST only' }, { Allow: 'POST' });
  let msg; try { msg = await body(req); } catch { return send(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }); }
  const ac = new AbortController(); res.on('close', () => { if (!res.writableEnded) ac.abort(); });
  const callerThreadId = reqThreadId(req);
  const callerSubagent = reqIsSubagent(req);
  const one = async m => {
    if (m.id === undefined) return null;
    const r = x => ({ jsonrpc: '2.0', id: m.id, result: x });
    const e = (code, message) => ({ jsonrpc: '2.0', id: m.id, error: { code, message } });
    switch (m.method) {
      case 'initialize': return r({ protocolVersion: m.params?.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'agent-desk', version: VERSION },
        instructions: `agent desk：本机多 agent 群聊。先读 ${path.join(TOOL_DIR, '接入说明.md')}。` });
      case 'ping': return r({});
      case 'tools/list': return r({ tools: Object.entries(TOOLS).map(([name, t]) => ({ name, description: t.description, inputSchema: t.inputSchema })) });
      case 'tools/call': {
        const name = m.params?.name;
        const t = Object.hasOwn(TOOLS, name) && TOOLS[name]; if (!t) return e(-32602, '没有这个工具：' + name);
        try {
          const args = m.params.arguments || {};
          assertCallerNotSubagent(name, callerSubagent);
          if (THREAD_GUARDED_TOOLS.has(name) && callerThreadId && args.seat) store.assertThreadBinding(args.seat, callerThreadId);
          const text = await t.run(args, { signal: ac.signal, toolsText, callerThreadId });
          return r({ content: [{ type: 'text', text: String(text) }] });
        }
        catch (err) { return r({ content: [{ type: 'text', text: '出错：' + err.message }], isError: true }); }
      }
      default: return e(-32601, '不支持的方法：' + m.method);
    }
  };
  if (Array.isArray(msg)) { const out = (await Promise.all(msg.map(one))).filter(Boolean); return out.length ? send(res, 200, out) : send(res, 202, ''); }
  const out = await one(msg); return out ? send(res, 200, out) : (res.writeHead(202), res.end());
}

function serveFile(req, res, f, filePath, mime, inline = true) {
  let st; try { st = fs.statSync(filePath); } catch { return fail(res, 404, '文件已不在原位置：' + filePath); }
  const headers = { 'Content-Type': mime, 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, max-age=3600', 'X-Content-Type-Options': 'nosniff',
    'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(f?.name || path.basename(filePath))}` };
  if (mime === 'image/svg+xml' || mime === 'text/html') headers['Content-Security-Policy'] = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
  const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
  if (m) {
    let start = m[1] ? Number(m[1]) : st.size - Number(m[2]); let end = m[1] && m[2] ? Number(m[2]) : st.size - 1;
    if (!m[1]) end = st.size - 1;
    if (start >= st.size || start < 0 || end < start) { res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }); return res.end(); }
    res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Content-Length': end - start + 1 });
    return fs.createReadStream(filePath, { start, end }).pipe(res);
  }
  res.writeHead(200, { ...headers, 'Content-Length': st.size });
  fs.createReadStream(filePath).pipe(res);
}

const PUB = path.join(TOOL_DIR, 'public');
const STATIC = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };

async function route(req, res) {
  const u = new URL(req.url, `http://${req.headers.host}`);
  const p = decodeURIComponent(u.pathname);
  if (!ALLOWED_HOSTS.has(req.headers.host)) return fail(res, 403, 'Host 不被允许');
  if (req.headers.origin && !ALLOWED_ORIGINS.has(req.headers.origin)) return fail(res, 403, 'Origin 不被允许');
  if (p === '/api/ping') return ok(res, { app: 'agent-desk', version: VERSION, boot: BOOT });

  if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
    const html = fs.readFileSync(path.join(PUB, 'index.html'));
    res.writeHead(200, { 'Content-Type': STATIC['.html'], 'Cache-Control': 'no-store', 'Set-Cookie': `${cookieName}=${webToken}; Path=/; HttpOnly; SameSite=Strict`,
      'Content-Security-Policy': "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; frame-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'" });
    return res.end(html);
  }
  if (req.method === 'GET' && p.startsWith('/static/')) {
    const f = path.join(PUB, path.normalize(p.slice('/static/'.length)));
    if (!f.startsWith(PUB + path.sep) || !fs.existsSync(f)) return fail(res, 404, 'not found');
    res.writeHead(200, { 'Content-Type': STATIC[path.extname(f)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    return fs.createReadStream(f).pipe(res);
  }

  if (!authed(req)) return fail(res, 401, '缺少令牌（data\\token.txt）');
  if (p === '/mcp' || p === '/api/agent/call') {
    if (!matches(bearer(req), TOKEN)) return fail(res, 401, '此接口需要本机 Bearer 令牌');
    if (p === '/mcp') return mcp(req, res);
  }

  if (USER_ONLY.some(([mth, re]) => req.method === mth && re.test(p)) && !fromWebPage(req))
    return fail(res, 403, '只有网页能以用户身份做这件事。agent 之间派活用 desk reply --to；要模拟用户测试，用测试口 desk test-say <席位> --text "…"（消息会标明是你代发）');

  let m;
  if (req.method === 'GET' && (m = /^\/f\/F?(\d+)$/.exec(p))) { const f = store.getFile(Number(m[1])); if (!f) return fail(res, 404, '没有这个文件'); return serveFile(req, res, f, f.path, f.mime, u.searchParams.get('dl') !== '1'); }

  if (p === '/api/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
    res.write('retry: 2000\n\n'); clients.add(res); req.on('close', () => clients.delete(res));
    if (u.searchParams.get('app') === '1') { appClients.add(res); appSeen = true; clearTimeout(appTimer); req.on('close', () => { appClients.delete(res); appCheck(); }); }
    return;
  }
  if (req.method === 'GET' && p === '/api/state') return ok(res, { agents: store.agents(), groups: store.listGroups().map(hub.groupView), config: { bigFileMB: store.C.bigFileMB, port: PORT, toolDir: TOOL_DIR, dataDir: DATA, filesDir: store.filesDir, teamPresets: store.teamPresets(), experts: hub.expertNames(), foreman: store.getForemanSeat(),
    codexSeats: cfg.enableCodexWake === true && cfg.enableCodexSeats === true,
    antigravitySeats: cfg.enableAntigravitySeats === true } });
  if (req.method === 'GET' && p === '/api/models') return ok(res, await store.getModelCatalog({ forceRefresh: u.searchParams.get('refresh') === '1' }));
  if (req.method === 'POST' && p === '/api/foreman') {
    const b = await body(req);
    if (typeof b.seat !== 'string') return fail(res, 400, '请指定席位，取消时传空字符串');
    return ok(res, store.setForemanSeat(b.seat));
  }
  if (req.method === 'POST' && p === '/api/foreman/audit') {
    const b = await body(req);
    return ok(res, store.requestSeatAudit({ cleanup: b.cleanup === true, reason: b.reason || '' }));
  }

  if (req.method === 'POST' && p === '/api/groups') {
    const input = await body(req);
    const binding = hub.groupView({ project: String(input.project || '').trim() });
    if (binding.hubIssue) throw new Error(binding.hubIssue);
    return ok(res, { group: hub.groupView(store.createGroup(input)) });
  }
  if ((m = /^\/api\/groups\/(S\d+)$/i.exec(p))) {
    const gid = parseS(m[1]);
    if (req.method === 'PATCH') {
      const input = await body(req);
      const project = String(input.project || '').trim();
      if (project && project !== store.getGroup(gid)?.project) {
        const binding = hub.groupView({ project });
        if (binding.hubIssue) throw new Error(binding.hubIssue);
      }
      return ok(res, { group: hub.groupView(store.updateGroup(gid, input)) });
    }
    if (req.method === 'GET') return ok(res, { group: hub.groupView(store.getGroup(gid)) });
  }
  if ((m = /^\/api\/groups\/(S\d+)\/members$/i.exec(p)) && req.method === 'POST') {
    const gid = parseS(m[1]); const b = await body(req);
    const r = store.addMember(gid, b.agent, { role: b.role || '', team: b.team || '', model: b.model || '', reasoningEffort: b.reasoningEffort || '' });
    return ok(res, { added: !!r?.added, joinText: store.joinText(gid, String(b.agent).toLowerCase(), TOOL_DIR), group: store.getGroup(gid) });
  }
  if ((m = /^\/api\/agents\/([a-z0-9_-]+)\/retire$/i.exec(p)) && req.method === 'POST') { const b = await body(req); return ok(res, { agent: store.retireAgent(m[1], b.retired !== false) }); }
  if ((m = /^\/api\/groups\/(S\d+)\/members\/([a-z0-9_-]+)$/i.exec(p)) && req.method === 'DELETE') { store.removeMember(parseS(m[1]), m[2].toLowerCase()); return ok(res); }
  if ((m = /^\/api\/groups\/(S\d+)\/join-text\/([a-z0-9_-]+)$/i.exec(p))) return ok(res, { text: store.joinText(parseS(m[1]), m[2].toLowerCase(), TOOL_DIR) });
  if ((m = /^\/api\/groups\/(S\d+)\/handoff-text\/([a-z0-9_-]+)$/i.exec(p))) return ok(res, { text: store.handoffText(parseS(m[1]), m[2].toLowerCase(), TOOL_DIR) });
  if (req.method === 'GET' && (m = /^\/api\/groups\/(S\d+)\/overview$/i.exec(p))) return ok(res, { overview: store.overview(parseS(m[1])) });
  if (req.method === 'PATCH' && (m = /^\/api\/groups\/(S\d+)\/members\/([a-z0-9_-]+)$/i.exec(p))) return ok(res, { member: store.setSeatRole(parseS(m[1]), m[2].toLowerCase(), await body(req)), presets: store.ROLE_PRESETS, teamPresets: store.teamPresets() });
  if (req.method === 'POST' && (m = /^\/api\/groups\/(S\d+)\/members\/([a-z0-9_-]+)\/rotate$/i.exec(p))) {
    const b = await body(req);
    return ok(res, { rotate: await store.rotateSeat(parseS(m[1]), m[2].toLowerCase(), { by: 'user', reason: b.reason || '用户网页触发自动接班', handoff: b.handoff || '', cwd: b.cwd || '', model: b.model, reasoningEffort: b.reasoningEffort, force: b.force === true }) });
  }
  if (req.method === 'POST' && (m = /^\/api\/groups\/(S\d+)\/members\/([a-z0-9_-]+)\/provision$/i.exec(p))) {
    const gid = parseS(m[1]), agent = m[2].toLowerCase();
    const b = await body(req);
    const mem = store.members(gid).find(x => x.agent === agent);
    if (!mem) return fail(res, 404, `${fmtS(gid)} 里没有成员 ${agent}`);
    if (b.mode != null && !['create', 'rotate'].includes(b.mode)) return fail(res, 400, '不支持的建窗模式');
    const reqMode = b.mode === 'create' ? 'create' : (b.mode === 'rotate' ? 'rotate' : (mem.session ? 'rotate' : 'create'));
    if (mem.clientKind === 'codex') {
      if (reqMode === 'create' && mem.session) {
        return ok(res, { provision: { existing: true, rotated: false, oldArchived: false, uriLaunched: false, seat: mem.seat, session: mem.session, openLink: mem.openLink, reason: '席位已绑定会话，create 模式不替换原绑定；如需换窗请使用接班（rotate）' } });
      }
      return ok(res, { provision: await store.rotateSeat(gid, agent, { by: 'user', reason: b.reason || (mem.session ? '用户网页触发自动接班' : '拉人后自动建窗'), handoff: b.handoff || '', cwd: b.cwd || '', model: b.model, reasoningEffort: b.reasoningEffort, force: b.force === true }) });
    }
    if (mem.clientKind === 'antigravity') {
      return ok(res, { provision: store.requestAntigravityProvision(gid, agent, { by: 'user', reason: b.reason || (mem.session ? '用户网页触发自动接班/自愈' : '拉人后自动建窗'), model: b.model, reasoningEffort: b.reasoningEffort, mode: reqMode }) });
    }
    return fail(res, 400, `${mem.seat}（${mem.client || '未知客户端'}）暂不支持自动建窗，请复制入群口令`);
  }
  if ((m = /^\/api\/groups\/(S\d+)\/messages$/i.exec(p))) {
    const gid = parseS(m[1]);
    if (req.method === 'GET') return ok(res, { messages: store.listMessages(gid, { before: Number(u.searchParams.get('before')) || null, limit: Math.min(200, Number(u.searchParams.get('limit')) || 80), quiet: u.searchParams.get('quiet') !== '0' }) });
    if (req.method === 'POST') { const b = await body(req); return ok(res, store.postMessage({ gid, sender: 'user', text: b.text, discuss: b.discuss ? { closer: String(b.discuss.closer || '') } : null })); }
  }
  if (req.method === 'POST' && (m = /^\/api\/discussions\/(D?\d+)\/end$/i.exec(p))) return ok(res, { discussion: store.endCollect(m[1]) });
  if (req.method === 'POST' && (m = /^\/api\/groups\/(S\d+)\/recurrings$/i.exec(p))) return ok(res, { recurrings: store.saveRecurring(parseS(m[1]), await body(req)) });
  if (req.method === 'DELETE' && (m = /^\/api\/recurrings\/(\d+)$/.exec(p))) { store.deleteRecurring(m[1]); return ok(res); }
  if (req.method === 'POST' && (m = /^\/api\/recurrings\/(\d+)\/run$/.exec(p))) return ok(res, store.runRecurring(m[1], (await body(req)).why || ''));
  if (req.method === 'GET' && (m = /^\/api\/messages\/M?(\d+)$/i.exec(p))) { const msg = store.getMessage(Number(m[1])); return msg ? ok(res, { message: msg }) : fail(res, 404, '没有这条消息'); }

  if (p === '/api/screen/clip') {
    if (req.method === 'GET') return ok(res, { supported: screenClipSupported() });
    if (req.method === 'POST') {
      try {
        const png = await screenClip();
        if (!png) { res.writeHead(204, { 'Cache-Control': 'no-store' }); return res.end(); }
        res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store', 'Content-Length': png.length });
        return res.end(png);
      } catch (e) { return fail(res, e.code === 'BUSY' ? 409 : e.code === 'UNSUPPORTED' ? 501 : 500, e.message); }
    }
  }

  if (req.method === 'GET' && p === '/api/files') { const g = u.searchParams.get('group'); return ok(res, { files: store.listFiles(g ? parseS(g) : null) }); }
  if (req.method === 'POST' && p === '/api/files') {
    const name = u.searchParams.get('name') || 'file'; const g = u.searchParams.get('group');
    try { return ok(res, { file: await store.ingest(req, { name, gid: g ? parseS(g) : null, uploader: 'user' }) }); }
    catch (e) { if (e.code === 'TOO_BIG') { req.resume(); return fail(res, 413, e.message); } throw e; }
  }

  if (req.method === 'GET' && (m = /^\/api\/files\/F?(\d+)\/videoinfo$/.exec(p))) {
    const f = store.getFile(Number(m[1])); if (!f) return fail(res, 404, '没有这个文件');
    return ok(res, { info: await hub.videoInfoFile(f.path) });
  }
  if (req.method === 'GET' && (m = /^\/api\/groups\/(S\d+)\/files\/F?(\d+)\/annotations$/i.exec(p))) return ok(res, { annotations: store.fileAnnotations(parseS(m[1]), Number(m[2])) });
  if (req.method === 'POST' && p === '/api/files/register') { const b = await body(req); return ok(res, { file: await store.registerPath(b.path, { gid: b.group ? parseS(b.group) : null }) }); }
  if (req.method === 'POST' && (m = /^\/api\/files\/F?(\d+)\/(reveal|open)$/.exec(p))) {
    const f = store.getFile(Number(m[1])); if (!f) return fail(res, 404, '没有这个文件');
    if (!fs.existsSync(f.path)) return fail(res, 404, '文件已不在原位置');
    if (m[2] === 'reveal') explorer(['/select,', f.path]);
    else { if (!OPENABLE.has(path.extname(f.path).toLowerCase())) return fail(res, 400, '这种类型不直接打开，请用「在资源管理器中定位」'); explorer([f.path]); }
    return ok(res);
  }

  if (req.method === 'POST' && (m = /^\/api\/messages\/(M\d+)\/client$/i.exec(p))) return ok(res, { message: store.setClientTag(m[1], (await body(req)).on !== false) });
  if (req.method === 'PATCH' && (m = /^\/api\/messages\/(M\d+)$/i.exec(p))) return ok(res, { message: store.editMessage(m[1], (await body(req)).text) });
  if (req.method === 'POST' && (m = /^\/api\/messages\/(M\d+)\/recall$/i.exec(p))) return ok(res, { message: store.recallMessage(m[1]) });

  if ((m = /^\/api\/groups\/(S\d+)\/todos$/i.exec(p))) {
    const gid = parseS(m[1]);
    if (req.method === 'GET') return ok(res, { todos: store.listTodos(gid) });
    if (req.method === 'POST') { const b = await body(req); return ok(res, { todo: store.addTodo(gid, { text: b.text, due: b.due, parent: b.parent }) }); }
  }
  if ((m = /^\/api\/todos\/(\d+)$/.exec(p))) {
    if (req.method === 'PATCH') return ok(res, { todo: store.updateTodo(m[1], await body(req)) });
    if (req.method === 'DELETE') { store.deleteTodo(m[1]); return ok(res); }
  }
  if (req.method === 'GET' && p === '/api/inbox') return ok(res, { items: store.inbox() });
  if (req.method === 'POST' && (m = /^\/api\/inbox\/([IUK]\d+)\/(resolve|accept|done|ignore)$/.exec(p))) {
    if (m[2] === 'accept' && m[1][0] !== 'I') return fail(res, 400, '这一项不能同意，只能已完成或忽略');
    return ok(res, { task: store.resolveInbox(m[1], { accept: m[2] === 'accept', outcome: { done: 'done', ignore: 'ignored' }[m[2]] || null }) });
  }

  if (req.method === 'GET' && p === '/api/wakes') { const gid = u.searchParams.get('group') ? parseS(u.searchParams.get('group')) : null; return ok(res, { wakes: store.listWakes(gid), stats: store.wakeStats(gid) }); }
  if (req.method === 'POST' && (m = /^\/api\/tasks\/T(\d+)\/wake$/i.exec(p))) return ok(res, store.retryWake(Number(m[1])));
  if (req.method === 'POST' && p === '/api/wakes/sweep') { store.wakeSweep(); return ok(res); }

  if (req.method === 'POST' && (m = /^\/api\/chains\/(C\d+)\/(stop|extend)$/i.exec(p))) {
    const b = await body(req).catch(() => ({}));
    return ok(res, { chain: m[2] === 'stop' ? store.stopChain(m[1]) : store.extendChain(m[1], Math.max(1, Math.min(5, Number(b?.by) || 1))) });
  }

  if (req.method === 'GET' && (m = /^\/api\/groups\/(S\d+)\/board$/i.exec(p))) {
    const group = store.getGroup(parseS(m[1]));
    if (!group?.project?.trim() || group.project === '无') return fail(res, 404, '这个群没绑定项目，没有需求时间线');
    return ok(res, { board: hub.board(hub.resolveProject(group.project)) });
  }

  if (req.method === 'GET' && (m = /^\/api\/groups\/(S\d+)\/pointer\/([A-Z]\d+)$/i.exec(p))) {
    const group = store.getGroup(parseS(m[1]));
    if (!group?.project?.trim() || group.project === '无') return fail(res, 404, '这个群没绑定项目');
    return ok(res, { text: await hub.pointer(group.project, m[2].toUpperCase()) });
  }

  if (req.method === 'GET' && (m = /^\/api\/groups\/(S\d+)\/flow$/i.exec(p))) {
    const group = store.getGroup(parseS(m[1]));
    if (!group?.project?.trim() || group.project === '无') return fail(res, 404, '这个群没绑定项目，没有工程流转');
    return ok(res, { flow: hub.flowData(group.project, { shot: u.searchParams.get('shot') || '', file: u.searchParams.get('file') || '' }) });
  }
  if ((m = /^\/api\/groups\/(S\d+)\/timeline(\/comp)?$/i.exec(p))) {
    const group = store.getGroup(parseS(m[1]));
    if (!group?.project?.trim() || group.project === '无') return fail(res, 404, '这个群没绑定项目，没有时间线');
    const project = hub.resolveProject(group.project);
    if (m[2] && req.method === 'POST') return ok(res, { timeline: hub.setTimelineComp(project, await body(req)) });
    if (req.method === 'GET') return ok(res, { timeline: hub.timeline(project) || { tracks: [], note: '暂无时间线' } });
  }

  if ((m = /^\/api\/groups\/(S\d+)\/hub\/candidates(?:\/(K\d+)\/pick)?$/i.exec(p))) {
    const group = store.getGroup(parseS(m[1]));
    if (!group?.project) return fail(res, 404, '这个群没绑定项目');
    if (req.method === 'GET' && !m[2]) return ok(res, await hub.candidates(group.project));
    if (req.method === 'POST' && m[2]) { const b = await body(req); return ok(res, { candidate: await hub.pickCandidate(group.project, m[2], b.pick, b.伞 || '') }); }
    return fail(res, 405, '不支持');
  }
  if ((m = /^\/api\/hub\/cross(?:\/([^/]+)(?:\/(edit|pick))?)?$/.exec(p))) {
    const theme = m[1] ? decodeURIComponent(m[1]) : '';
    if (req.method === 'GET' && !theme) return ok(res, await hub.crossList());
    if (req.method === 'GET' && theme && !m[2]) return ok(res, { theme: await hub.crossShow(theme) });
    if (req.method === 'POST' && !theme) return ok(res, await hub.crossNew(await body(req)));
    if (req.method === 'POST' && m[2] === 'edit') return ok(res, await hub.crossEdit(theme, await body(req)));
    if (req.method === 'POST' && m[2] === 'pick') { const b = await body(req); return ok(res, { candidate: await hub.crossPick(theme, b.id, b.pick, b.伞 || '') }); }
    return fail(res, 405, '不支持');
  }

  if ((m = /^\/api\/hub\/projects\/([^/]+)\/(settings|delete)$/.exec(p))) {
    const folder = decodeURIComponent(m[1]);
    if (m[2] === 'settings' && req.method === 'GET') return ok(res, { settings: await hub.projectSettings(folder) });
    if (m[2] === 'settings' && req.method === 'POST') {
      const r = await hub.projectSave(folder, await body(req));

      if (r.folder !== folder) for (const g of store.listGroups().filter(g => g.project?.trim() === folder)) store.updateGroup(parseS(g.id), { project: r.folder });
      return ok(res, r);
    }
    if (m[2] === 'delete' && req.method === 'POST') return ok(res, await hub.projectDelete(folder));
    return fail(res, 405, '不支持');
  }
  if ((m = /^\/api\/hub\/deleted(?:\/([^/]+)\/restore)?$/.exec(p))) {
    if (req.method === 'GET' && !m[1]) return ok(res, { deleted: await hub.deletedList() });
    if (req.method === 'POST' && m[1]) return ok(res, await hub.deletedRestore(decodeURIComponent(m[1])));
    return fail(res, 405, '不支持');
  }
  if ((m = /^\/api\/groups\/(S\d+)\/hub\/feedback(?:\/(F\d+)(?:\/(file))?)?$/i.exec(p)) && req.method === 'GET') {
    const group = store.getGroup(parseS(m[1]));
    if (!group?.project?.trim() || group.project === '无') return fail(res, 404, '这个群没绑定项目');
    if (!m[2]) return ok(res, { feedback: await hub.feedback(group.project) });
    if (!m[3]) return ok(res, { round: await hub.feedbackRound(group.project, m[2].toUpperCase()) });
    const f = await hub.feedbackFile(group.project, m[2].toUpperCase(), u.searchParams.get('rel'));
    return serveFile(req, res, null, f, mimeOf(f));
  }
  if ((m = /^\/api\/hub\/projects(?:\/([^/]+)\/(closeout|status))?$/.exec(p))) {
    const folder = m[1] ? decodeURIComponent(m[1]) : '';
    if (req.method === 'GET' && !folder) {
      const r = await hub.projectList(); const gs = store.listGroups();
      for (const x of r.projects) x.groups = gs.filter(g => g.project?.trim() === x.folder).map(g => ({ id: g.id, name: g.name, archived: !!g.archived }));
      return ok(res, r);
    }
    if (req.method === 'POST' && !folder) return ok(res, await hub.projectCreate(await body(req)));
    if (req.method === 'GET' && m[2] === 'closeout') return ok(res, await hub.projectCloseout(folder));
    if (req.method === 'POST' && m[2] === 'status') return ok(res, await hub.projectStatus(folder, await body(req)));
    return fail(res, 405, '不支持');
  }

  if ((m = /^\/api\/groups\/(S\d+)\/hub\/(V\d+)\/(review|file|videoinfo|annotations|open|reveal)(?:\/(A\d+))?$/.exec(p))) {
    const group = store.getGroup(parseS(m[1]));
    if (!group?.project || u.searchParams.get('project') !== group.project) return fail(res, 404, '群的项目绑定已变更');
    const [, , vid, what, aid] = m;
    if (what === 'review' && req.method === 'GET') return ok(res, { review: await hub.review(group.project, vid) });
    if (what === 'file' && req.method === 'GET') { const f = await hub.reviewFile(group.project, vid, u.searchParams.get('rel')); return serveFile(req, res, null, f, mimeOf(f)); }
    if (what === 'videoinfo' && req.method === 'GET') return ok(res, { info: await hub.reviewVideoInfo(group.project, vid, u.searchParams.get('rel')) });

    if ((what === 'open' || what === 'reveal') && req.method === 'POST' && !aid) {
      const f = await hub.reviewFile(group.project, vid, u.searchParams.get('rel'));
      if (!fs.existsSync(f)) return fail(res, 404, '文件已不在原位置');
      if (what === 'reveal') explorer(['/select,', f]);
      else { if (!OPENABLE.has(path.extname(f).toLowerCase())) return fail(res, 400, '这种类型不直接打开，请用「打开目录」'); explorer([f]); }
      return ok(res, { path: f });
    }
    if (what === 'annotations' && req.method === 'POST' && !aid) return ok(res, { annotation: await hub.annotateVersion(group.project, vid, await body(req, 24 * 1024 * 1024)) });
    if (what === 'annotations' && req.method === 'DELETE' && aid) return ok(res, { result: await hub.unannotateVersion(group.project, vid, aid) });
    return fail(res, 405, '不支持');
  }
  if (req.method === 'GET' && (m = /^\/api\/groups\/(S\d+)\/hub(?:\/([A-Z]\d+)(\/preview)?)?$/.exec(p))) {
    const group = store.getGroup(parseS(m[1]));
    if (!group?.project || u.searchParams.get('project') !== group.project) return fail(res, 404, '群的项目绑定已变更');
    const project = hub.resolveProject(group.project);
    if (!m[2]) return ok(res, { panel: hub.panel(project) });
    const card = hub.read(project, m[2]);
    if (!card) return fail(res, 404, '台账里没有这张卡');
    const preview = hub.preview(project, card);
    if (m[3]) return preview ? serveFile(req, res, null, preview, mimeOf(preview)) : fail(res, 404, '此版本没有图片预览');
    return ok(res, { card: { id: card.id, fields: card.fields, body: card.body, preview: !!preview, time: card.mtime } });
  }

  if (req.method === 'GET' && p === '/api/queues') return ok(res, { queues: queues.status() });
  if (req.method === 'GET' && p === '/api/vqa/selfcheck' && cfg.autoSheet !== true) return ok(res, { vqa: { ok: false, error: '未启用自动拼图' } });
  if (req.method === 'GET' && p === '/api/vqa/selfcheck') return ok(res, { vqa: await store.vqaSelfcheck() });
  if (req.method === 'GET' && p === '/api/tools') { const ts = loadTools(); const hs = await Promise.all(ts.map(health)); return ok(res, { tools: ts.map((t, i) => ({ ...t, online: hs[i] })) }); }
  if (req.method === 'POST' && (m = /^\/api\/tools\/spine-rig-align\/(launch|reveal)$/i.exec(p))) {
    const b = await body(req);
    const mid = /^M?(\d+)$/i.exec(String(b.msgId || '').trim());
    if (!mid) return fail(res, 400, '缺少消息编号 msgId');
    const msg = store.getMessage(Number(mid[1]));
    if (!msg?.card || msg.card.type !== 'spine-rig-align') return fail(res, 404, '这条消息没有 Spine 绑定校准卡片');
    if (m[1].toLowerCase() === 'reveal') {
      const target = msg.card.draft && fs.existsSync(msg.card.draft) ? ['/select,', msg.card.draft]
        : (msg.card.output && fs.existsSync(msg.card.output) ? [msg.card.output] : null);
      if (!target) return fail(res, 404, '初稿和目录都已不在原位置');
      explorer(target);
      return ok(res);
    }
    try { return ok(res, await launchRigAlign(msg.card)); }
    catch (e) { return fail(res, 500, '打开校准工具失败：' + e.message); }
  }
  if ((m = /^\/api\/tools\/([a-z0-9_-]+)\/(open|widget)$/i.exec(p))) {
    const t = loadTools().find(x => x.id === m[1]); if (!t) return fail(res, 404, '没有这个工具');
    if (m[2] === 'widget') { try { return ok(res, { widget: await widget(t) }); } catch (e) { return ok(res, { widget: null, error: '取不到：' + e.message }); } }
    if (req.method !== 'POST') return fail(res, 405, 'POST only');
    if (t.open.type === 'url' && isLocalUrl(t.open.target)) return ok(res, { url: t.open.target });

    return fail(res, 400, '不支持的打开方式：' + t.open.type);
  }

  if (req.method === 'POST' && p === '/api/agent/call') {
    const b = await body(req); const t = Object.hasOwn(TOOLS, b.tool) && TOOLS[b.tool]; if (!t) return fail(res, 404, '没有这个工具：' + b.tool);
    const ac = new AbortController(); res.on('close', () => { if (!res.writableEnded) ac.abort(); });
    const callerThreadId = reqThreadId(req);
    const callerSubagent = reqIsSubagent(req);
    const args = b.args || {};
    assertCallerNotSubagent(b.tool, callerSubagent);
    if (THREAD_GUARDED_TOOLS.has(b.tool) && callerThreadId && args.seat) store.assertThreadBinding(args.seat, callerThreadId);
    return ok(res, { text: String(await t.run(args, { signal: ac.signal, toolsText, callerThreadId })) });
  }
  return fail(res, 404, 'not found');
}

const server = http.createServer(async (req, res) => {
  try { await route(req, res); }
  catch (e) { if (!res.headersSent) fail(res, [400, 403, 404, 409, 429, 503].includes(e.status) ? e.status : 400, e.message); else res.end(); }
});
server.requestTimeout = 0;

function appCheck() {
  clearTimeout(appTimer);
  if (!appSeen || appClients.size) return;
  appTimer = setTimeout(() => {
    if (appClients.size) return;
    console.log('桌面窗口都关了，agent desk 服务退出');
    try { store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); store.db.close(); } catch (e) { console.error('[exit]', e.message); }
    process.exit(0);
  }, APP_GRACE_MS);
}
server.on('close', () => { closeRigSessions(); hub.close(); });
process.on('exit', () => closeRigSessions());
server.listen(PORT, '127.0.0.1', () => {
  console.log(`agent desk ${VERSION} 已启动：http://127.0.0.1:${PORT}/  数据：${DATA}`);
  if (argv.includes('--open')) openUrl(`http://127.0.0.1:${PORT}/`);
});
server.on('error', e => { console.error('启动失败：', e.message); process.exit(1); });

setTimeout(() => store.snapshot(), 60000).unref();

setInterval(() => store.snapshot(), 6 * 3600000).unref();
setInterval(() => { try { store.recurSweep(); } catch (e) { console.error('[recur]', e.message); } }, 10 * 60000).unref();
setTimeout(() => { try { store.recurSweep(); } catch (e) { console.error('[recur]', e.message); } }, 5000).unref();
