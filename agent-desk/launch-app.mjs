import fs from 'node:fs';

import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const TOOL_DIR = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const arg = (k, d = null) => {
  const i = argv.indexOf(k);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : d;
};

function readConfig() {
  try {
    return JSON.parse(fs.readFileSync(path.join(TOOL_DIR, 'config.json'), 'utf8'));
  } catch {
    return {};
  }
}

const cfg = readConfig();
const PORT = Number(arg('--port', process.env.AGENT_DESK_PORT || cfg.port || 18400));
const URL = `http://127.0.0.1:${PORT}/`;
const NO_WINDOW = argv.includes('--no-window');

async function ping() {
  try {
    const r = await fetch(`${URL}api/ping`, { signal: AbortSignal.timeout(800) });
    if (!r.ok) return false;
    const j = await r.json();
    return j?.app === 'agent-desk';
  } catch {
    return false;
  }
}

function startServerDetached() {
  const dir = path.resolve(TOOL_DIR, process.env.AGENT_DESK_DATA || cfg.dataDir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const logPath = path.join(dir, 'server.log');
  const outFd = fs.openSync(logPath, 'a');
  const child = spawn(process.execPath, [path.join(TOOL_DIR, 'server.mjs'), '--port', String(PORT)], {
    cwd: TOOL_DIR,
    detached: true,
    stdio: ['ignore', outFd, outFd],
    windowsHide: true,
  });
  child.unref();
  fs.closeSync(outFd);
  return logPath;
}

async function ensureServer() {
  if (await ping()) return { started: false, url: URL };
  const logPath = startServerDetached();
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 300));
    if (await ping()) return { started: true, url: URL, logPath };
  }
  throw new Error(`15 秒内未能连上 agent desk（${URL}），请检查日志：${logPath}`);
}

function findEdge() {
  const cands = [
    process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  ];
  return cands.find(p => p && fs.existsSync(p)) || null;
}

function findChrome() {
  const cands = [
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Google', 'Chrome', 'Application', 'chrome.exe'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ];
  return cands.find(p => p && fs.existsSync(p)) || null;
}

function openAppWindow(url) {
  if (process.platform !== 'win32') {
    console.log(`请打开：${url}`);
    return 'url';
  }
  const baseData = path.resolve(TOOL_DIR, process.env.AGENT_DESK_DATA || cfg.dataDir);
  const edge = findEdge();
  if (edge) {
    const prof = path.join(baseData, 'agent-desk', 'edge');
    spawn(edge, [
      `--app=${url}`,
      '--window-size=1560,960',
      `--user-data-dir=${prof}`,
      '--no-first-run',
      '--disable-features=msEdgeMouseGestureSupported,msEdgeMouseGestureDefaultEnabled',
    ], { detached: true, stdio: 'ignore' }).unref();
    return 'edge-app';
  }
  const chrome = findChrome();
  if (chrome) {
    const prof = path.join(baseData, 'agent-desk', 'chrome');
    spawn(chrome, [
      `--app=${url}`,
      '--window-size=1560,960',
      `--user-data-dir=${prof}`,
      '--no-first-run',
    ], { detached: true, stdio: 'ignore' }).unref();
    return 'chrome-app';
  }
  spawn('explorer.exe', [url], { detached: true, stdio: 'ignore' }).unref();
  return 'browser';
}

try {
  const srv = await ensureServer();
  const mode = NO_WINDOW ? 'skipped' : openAppWindow(srv.url + '?app=1');
  console.log(`ok ${srv.url} (${srv.started ? 'started' : 'running'}, ${mode})`);
} catch (err) {
  console.error(err?.message || String(err));
  process.exit(1);
}
