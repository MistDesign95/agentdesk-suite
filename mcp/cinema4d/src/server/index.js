#!/usr/bin/env node
/*
 * cinema4d-bridge —— 把本机 Cinema 4D 2026 原生 MCP（Streamable HTTP, 默认 http://127.0.0.1:5556/mcp）
 * 转成 stdio MCP，给 Claude 桌面端当「本地 MCP 服务器 / 扩展」用。零依赖，只用 Node 自带模块。
 *
 *
 * 做的事：
 *   - stdin 每行一条 JSON-RPC → POST 给 C4D；C4D 回的 JSON 或 SSE 逐条写回 stdout
 *   - 自动读 Maxon 的 token（%APPDATA%\Maxon\<版本>\prefs\mcp\token，取最新的），每次请求都重读（C4D 重启换 token 也不怕）
 *   - 处理会话：记住 Mcp-Session-Id；C4D 重启后会话失效（400/404）自动重新握手再重试一次
 *   - C4D 没开：握手照样成功（不让 Claude 把这个服务判成坏的），工具列表先用上次缓存；
 *     后台每 5 秒探一次，C4D 一上线就发 tools/list_changed
 *   - 多一个本地工具 c4d_bridge_status：查 token 找到没有、C4D 通不通
 *
 * 环境变量（扩展设置会填）：C4D_MCP_URL、C4D_MCP_TOKEN_FILE、C4D_MCP_CALL_TIMEOUT_MS
 * 日志：%LOCALAPPDATA%\local-c4d-bridge\bridge.log（不记 token）
 */
'use strict';

const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const BRIDGE_VERSION = '1.0.0';
const STATUS_TOOL = 'c4d_bridge_status';

function envValue(name) {
  const v = (process.env[name] || '').trim();
  // 扩展没填的设置项可能原样传进来成 "${user_config.x}"，当作没填
  if (!v || v.includes('${')) return '';
  return v;
}

const URL_STR = envValue('C4D_MCP_URL') || 'http://127.0.0.1:5556/mcp';
if (!/^http:\/\/127\.0\.0\.1:\d{1,5}\/mcp$/.test(URL_STR) || !new URL(URL_STR).port) {
  throw new Error('Use a loopback endpoint with an explicit port and /mcp.');
}
const TOKEN_FILE_OVERRIDE = envValue('C4D_MCP_TOKEN_FILE');
const CALL_TIMEOUT_MS = Number(envValue('C4D_MCP_CALL_TIMEOUT_MS')) || 30 * 60 * 1000;
const SHORT_TIMEOUT_MS = 60 * 1000;
const POLL_MS = 5000;

const STATE_DIR = path.join(
  process.env.LOCALAPPDATA || path.join(os.homedir(), '.local', 'share'),
  'local-c4d-bridge'
);
const CACHE_FILE = path.join(STATE_DIR, 'tools-cache.json');
const LOG_FILE = path.join(STATE_DIR, 'bridge.log');

// ---------------------------------------------------------------- 日志
function log(...parts) {
  const line = `[${new Date().toISOString()}] ${parts.map(p => (typeof p === 'string' ? p : JSON.stringify(p))).join(' ')}`;
  try { process.stderr.write(line + '\n'); } catch {}
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    try { if (fs.statSync(LOG_FILE).size > 1024 * 1024) fs.writeFileSync(LOG_FILE, ''); } catch {}
    fs.appendFileSync(LOG_FILE, line + '\n', 'utf8');
  } catch {}
}

// ---------------------------------------------------------------- token
function findTokenFile() {
  if (TOKEN_FILE_OVERRIDE) return fs.existsSync(TOKEN_FILE_OVERRIDE) ? TOKEN_FILE_OVERRIDE : null;
  const roots = [];
  if (process.env.APPDATA) roots.push(path.join(process.env.APPDATA, 'Maxon'));
  if (!process.env.APPDATA) roots.push(path.join(os.homedir(), 'AppData', 'Roaming', 'Maxon'));
  if (!process.env.APPDATA) roots.push(path.join(os.homedir(), 'Library', 'Preferences', 'Maxon'));
  let best = null;
  for (const root of [...new Set(roots)]) {
    let entries = [];
    try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const f = path.join(root, e.name, 'prefs', 'mcp', 'token');
      try {
        const st = fs.statSync(f);
        if (st.isFile() && (!best || st.mtimeMs > best.mtimeMs)) best = { file: f, mtimeMs: st.mtimeMs };
      } catch {}
    }
  }
  return best ? best.file : null;
}

function readToken() {
  const f = findTokenFile();
  if (!f) return null;
  try { return fs.readFileSync(f, 'utf8').trim() || null; } catch { return null; }
}

// ---------------------------------------------------------------- stdout
function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}
function sendError(id, code, message) {
  if (id === undefined || id === null) return;
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

// ---------------------------------------------------------------- 上游状态
const upstream = {
  sessionId: null,
  protocolVersion: null,
  ready: false,        // 和 C4D 握手成功
  lastError: null,
  lastOkAt: null,
};
let clientInitParams = null;
let clientProtocolVersion = null;
let servedFakeTools = false;   // 给过缓存/空列表，C4D 上线后要通知刷新
let pollTimer = null;
let internalId = 0;

const OFFLINE_MSG =
  '连不上 Cinema 4D 的 MCP 服务（' + URL_STR + '）。请确认：1) C4D 2026 已经打开；' +
  '2) C4D 设置里的 MCP 服务开关已打开。打开后不用重启 Claude，直接再试一次。';

function isOffline(err) {
  const c = err && (err.code || (err.cause && err.cause.code));
  return ['ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENOTFOUND', 'EPIPE', 'ETIMEDOUT_CONNECT'].includes(c);
}

// ---------------------------------------------------------------- HTTP POST（支持 JSON 和 SSE）
function post(msg, { timeoutMs = SHORT_TIMEOUT_MS, onMessage = () => {} } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(URL_STR);
    const body = Buffer.from(JSON.stringify(msg), 'utf8');
    const headers = {
      'Content-Type': 'application/json',
      'Accept': 'application/json, text/event-stream',
      'Content-Length': body.length,
    };
    const token = readToken();
    if (token) headers['Authorization'] = 'Bearer ' + token;
    if (upstream.sessionId) headers['Mcp-Session-Id'] = upstream.sessionId;
    if (upstream.protocolVersion) headers['MCP-Protocol-Version'] = upstream.protocolVersion;

    const lib = u.protocol === 'https:' ? https : http;
    let settled = false;
    const done = (fn, v) => { if (!settled) { settled = true; clearTimeout(timer); fn(v); } };

    const req = lib.request(
      { hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80), path: u.pathname + u.search, method: 'POST', headers, agent: false },
      res => {
        const status = res.statusCode;
        const sid = res.headers['mcp-session-id'];
        const ct = String(res.headers['content-type'] || '');
        const info = { status, sessionId: sid || null, contentType: ct };

        if (status === 202 || status === 204) { res.resume(); return res.on('end', () => done(resolve, info)); }

        if (status >= 400) {
          const chunks = [];
          res.on('data', c => chunks.push(c));
          res.on('end', () => { info.errorText = String(status); done(resolve, info); });
          res.on('error', e => done(reject, e));
          return;
        }

        if (ct.includes('text/event-stream')) {
          let buf = '';
          const flushEvents = final => {
            const parts = buf.split(/\r?\n\r?\n/);
            buf = final ? '' : parts.pop();
            for (const evt of parts) {
              const data = evt.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).replace(/^ /, '')).join('\n');
              if (!data.trim()) continue;
              try { const m = JSON.parse(data); (Array.isArray(m) ? m : [m]).forEach(onMessage); }
              catch (e) { log('SSE 数据不是 JSON:'); }
            }
          };
          res.setEncoding('utf8');
          res.on('data', c => { buf += c; flushEvents(false); });
          res.on('end', () => { flushEvents(true); done(resolve, info); });
          res.on('error', e => done(reject, e));
          return;
        }

        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8').trim();
          if (text) {
            try { const m = JSON.parse(text); (Array.isArray(m) ? m : [m]).forEach(onMessage); }
            catch (e) { info.errorText = '回包不是 JSON: '; }
          }
          done(resolve, info);
        });
        res.on('error', e => done(reject, e));
      }
    );
    const timer = setTimeout(() => {
      const e = new Error('timeout'); e.code = 'BRIDGE_TIMEOUT';
      req.destroy(e); done(reject, e);
    }, timeoutMs);
    req.on('error', e => done(reject, e));
    req.end(body);
  });
}

// ---------------------------------------------------------------- 握手
function defaultInitParams() {
  return {
    protocolVersion: clientProtocolVersion || '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'local-c4d-bridge', version: BRIDGE_VERSION },
  };
}

// 自己跟 C4D 握手（不转发给 Claude）。成功返回 initialize 的 result。
async function upstreamInit() {
  upstream.sessionId = null;
  upstream.protocolVersion = null;
  const id = 'bridge-init-' + (++internalId);
  let result = null, error = null;
  const info = await post(
    { jsonrpc: '2.0', id, method: 'initialize', params: clientInitParams || defaultInitParams() },
    { onMessage: m => { if (m.id === id) { result = m.result || null; error = m.error || null; } } }
  );
  if (info.status >= 400) throw Object.assign(new Error(`C4D 握手失败 HTTP ${info.status}`), { code: 'HTTP_' + info.status });
  if (!result) throw new Error('C4D 握手没有结果: ' + JSON.stringify(error || {}).slice(0, 300));
  if (info.sessionId) upstream.sessionId = info.sessionId;
  upstream.protocolVersion = result.protocolVersion || null;
  try { await post({ jsonrpc: '2.0', method: 'notifications/initialized' }); } catch {}
  upstream.ready = true;
  upstream.lastOkAt = new Date().toISOString();
  upstream.lastError = null;
  stopPolling();
  log('已连上 C4D', { session: upstream.sessionId ? '有' : '无', protocol: upstream.protocolVersion });
  return result;
}

function markOffline(err) {
  upstream.ready = false;
  upstream.lastError = (err && (err.code || err.message)) || 'offline';
  startPolling();
}

function startPolling() {
  if (pollTimer) return;
  pollTimer = setInterval(async () => {
    try {
      await upstreamInit();
      if (servedFakeTools) {
        servedFakeTools = false;
        send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
        log('C4D 上线了，已通知刷新工具列表');
      }
    } catch (e) {
      upstream.lastError = e.code || e.message;
    }
  }, POLL_MS);
  if (pollTimer.unref) pollTimer.unref();
}
function stopPolling() { if (pollTimer) { clearInterval(pollTimer); pollTimer = null; } }

// ---------------------------------------------------------------- 工具列表缓存 + 本地状态工具
const statusToolDef = {
  name: STATUS_TOOL,
  description: '（桥自带，不经过 C4D）查看 Cinema 4D MCP 桥的连接状态：C4D 地址、token 文件找到没有、现在通不通、上次成功时间。连不上 C4D 时先调这个。',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  annotations: { title: 'C4D 桥状态', readOnlyHint: true, openWorldHint: false },
};

function withStatusTool(result) {
  const r = Object.assign({}, result || {});
  const tools = Array.isArray(r.tools) ? r.tools.filter(t => t && t.name !== STATUS_TOOL) : [];
  r.tools = [...tools, statusToolDef];
  return r;
}
function saveCache(result) {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.writeFileSync(CACHE_FILE, JSON.stringify({ savedAt: new Date().toISOString(), url: URL_STR, result }, null, 1), 'utf8');
  } catch (e) { log('写工具缓存失败', e.message); }
}
function loadCache() {
  try { return JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')); } catch { return null; }
}

async function statusText() {
  const tokenFile = findTokenFile();
  let reachable = false, detail = '';
  try {
    if (!upstream.ready) await upstreamInit();
    reachable = true;
  } catch (e) {
    detail = e.code || e.message;
  }
  const cache = loadCache();
  return [
    `C4D MCP 地址：${URL_STR}`,
    `token 文件：${tokenFile ? '已找到' : '没找到（C4D 设置里开过 MCP 才会生成；或在扩展设置里手动指定）'}`,
    `现在能否连上：${reachable ? '能' : '不能' + (detail ? '（' + detail + '）' : '')}`,
    /HTTP_401|HTTP_403/.test(detail) ? 'token 被 C4D 拒绝：C4D 可能重新生成过 token，或扩展设置里指定了旧的 token 文件。' : '',
    `会话：${upstream.sessionId ? '有会话号' : '无会话号（服务端可能是无状态的，正常）'}；协议版本：${upstream.protocolVersion || '—'}`,
    `上次连通：${upstream.lastOkAt || '—'}`,
    `工具列表缓存：${cache ? cache.savedAt + '，' + ((cache.result && cache.result.tools) || []).length + ' 个工具' : '还没有'}`,
    `桥版本：${BRIDGE_VERSION}`,
    reachable ? '' : OFFLINE_MSG,
  ].filter(Boolean).join('\n');
}

// ---------------------------------------------------------------- 转发
let initDone = null;   // Claude 的 initialize 处理完之前，别的消息先等着

async function handleInitialize(msg) {
  clientInitParams = msg.params || null;
  clientProtocolVersion = (msg.params && msg.params.protocolVersion) || null;
  try {
    let result = null, error = null;
    upstream.sessionId = null;
    upstream.protocolVersion = null;
    const info = await post(msg, { onMessage: m => { if (m.id === msg.id) { result = m.result; error = m.error; } } });
    if (info.status >= 400 || (!result && !error)) throw Object.assign(new Error(`HTTP ${info.status}`), { code: 'HTTP_' + info.status });
    if (error) { send({ jsonrpc: '2.0', id: msg.id, error }); return; }
    if (info.sessionId) upstream.sessionId = info.sessionId;
    upstream.protocolVersion = result.protocolVersion || null;
    upstream.ready = true;
    upstream.lastOkAt = new Date().toISOString();
    const caps = Object.assign({}, result.capabilities || {});
    caps.tools = Object.assign({}, caps.tools || {}, { listChanged: true });
    send({ jsonrpc: '2.0', id: msg.id, result: Object.assign({}, result, { capabilities: caps }) });
    log('握手成功（直连 C4D）', { protocol: upstream.protocolVersion });
  } catch (e) {
    log('握手时 C4D 不在线，先用离线模式应答：', e.code || e.message);
    markOffline(e);
    send({
      jsonrpc: '2.0', id: msg.id,
      result: {
        protocolVersion: clientProtocolVersion || '2025-06-18',
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: 'cinema4d-bridge', version: BRIDGE_VERSION },
        instructions: 'Cinema 4D 现在没连上（C4D 没开或没开 MCP 服务）。C4D 打开后桥会自动连上；可先调 ' + STATUS_TOOL + ' 查看状态。',
      },
    });
  }
}

async function forward(msg) {
  const isRequest = msg.method !== undefined && msg.id !== undefined && msg.id !== null;
  const isNotification = msg.method !== undefined && (msg.id === undefined || msg.id === null);

  // 本地工具
  if (isRequest && msg.method === 'tools/call' && msg.params && msg.params.name === STATUS_TOOL) {
    const text = await statusText();
    return send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text }] } });
  }

  if (!upstream.ready) {
    try { await upstreamInit(); }
    catch (e) {
      markOffline(e);
      if (isNotification || !isRequest) return;
      if (msg.method === 'ping') return send({ jsonrpc: '2.0', id: msg.id, result: {} });
      if (msg.method === 'tools/list') {
        const cache = loadCache();
        servedFakeTools = true;
        return send({ jsonrpc: '2.0', id: msg.id, result: withStatusTool(cache ? cache.result : { tools: [] }) });
      }
      return sendError(msg.id, -32000, OFFLINE_MSG);
    }
  }

  const timeoutMs = msg.method === 'tools/call' ? CALL_TIMEOUT_MS : SHORT_TIMEOUT_MS;
  for (let attempt = 0; attempt < 2; attempt++) {
    let answered = false;
    try {
      const info = await post(msg, {
        timeoutMs,
        onMessage: m => {
          if (isRequest && m.id === msg.id && m.method === undefined) {
            answered = true;
            if (msg.method === 'tools/list' && m.result) {
              saveCache(m.result);
              servedFakeTools = false;
              m = Object.assign({}, m, { result: withStatusTool(m.result) });
            }
          }
          send(m);
        },
      });
      if ([400, 401, 404].includes(info.status) && attempt === 0 && !answered) {
        log(`C4D 返回 HTTP ${info.status}，重新握手后重试`);
        try { await upstreamInit(); } catch (e) { markOffline(e); }
        continue;
      }
      if (info.status >= 400 && !answered) {
        const hint = [401, 403].includes(info.status) ? '（token 被拒绝：检查 C4D 的 MCP token，或调 ' + STATUS_TOOL + '）' : '';
        return sendError(msg.id, -32000, `C4D MCP 返回 HTTP ${info.status}${hint}`);
      }
      if (isRequest && !answered) {
        return sendError(msg.id, -32000, 'C4D MCP 没有返回结果（连接提前断开）');
      }
      upstream.lastOkAt = new Date().toISOString();
      return;
    } catch (e) {
      if (e.code === 'BRIDGE_TIMEOUT') {
        return sendError(msg.id, -32001, `等 C4D 回复超时（${Math.round(timeoutMs / 1000)} 秒）。C4D 可能还在算，先别重复发同一个操作；可用 ${STATUS_TOOL} 看连接。`);
      }
      if (isOffline(e)) {
        markOffline(e);
        if (msg.method === 'tools/list') {
          const cache = loadCache();
          servedFakeTools = true;
          return send({ jsonrpc: '2.0', id: msg.id, result: withStatusTool(cache ? cache.result : { tools: [] }) });
        }
        if (msg.method === 'ping') return send({ jsonrpc: '2.0', id: msg.id, result: {} });
        return sendError(msg.id, -32000, OFFLINE_MSG);
      }
      log('转发出错', msg.method, e.code || e.message);
      return sendError(msg.id, -32603, '桥内部错误：' + (e.code || e.message));
    }
  }
}

function onClientMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  if (msg.method === 'initialize') {
    initDone = handleInitialize(msg).catch(e => log('initialize 异常', e.message));
    return;
  }
  const run = async () => {
    if (initDone) await initDone;
    if (msg.method === 'notifications/initialized') {
      if (upstream.ready) { try { await post(msg); } catch {} }
      return;
    }
    await forward(msg);
  };
  run().catch(e => { log('处理消息异常', e.message); sendError(msg.id, -32603, '桥内部错误：' + e.message); });
}

// ---------------------------------------------------------------- stdin
let inBuf = Buffer.alloc(0);
process.stdin.on('data', chunk => {
  inBuf = Buffer.concat([inBuf, chunk]);
  let i;
  while ((i = inBuf.indexOf(10)) >= 0) {
    const line = inBuf.subarray(0, i).toString('utf8').replace(/\r$/, '').trim();
    inBuf = inBuf.subarray(i + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { log('收到的不是 JSON:'); continue; }
    (Array.isArray(msg) ? msg : [msg]).forEach(onClientMessage);
  }
});
process.stdin.on('end', () => { log('stdin 关闭，退出'); process.exit(0); });
process.on('uncaughtException', e => log('未捕获异常', e && e.stack || String(e)));
process.on('unhandledRejection', e => log('未处理的 Promise 拒绝', e && e.stack || String(e)));

log(`桥启动 v${BRIDGE_VERSION}，目标 ${URL_STR}`);
