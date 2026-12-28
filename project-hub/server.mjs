import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const MAINT = process.env.HUB_MAINT_FILE || path.join(path.dirname(fileURLToPath(import.meta.url)), '.local', '维护状态.json');
const isMain = import.meta.url === pathToFileURL(process.argv[1] || '').href;

const si = process.argv.indexOf('--status');
const statusFile = isMain && si > 0 ? process.argv[si + 1] : '';
const writeStatus = s => { if (statusFile) { try { fs.writeFileSync(statusFile, s, 'utf8'); } catch {} } };
function updating() {
  try { const s = JSON.parse(fs.readFileSync(MAINT, 'utf8')); if (s.状态 === '维护中' && Date.now() - (+s.时间戳 || 0) < 15 * 60 * 1000) return s; } catch {}
  return null;
}
if (!process.env.HUB_MAINT_BYPASS) {
  let s = updating();
  if (s) {
    writeStatus(`wait 工具正在更新（${s.by || '有人'} 从 ${s.开始 || '?'} 开始），装完会自动打开看板`);
    const limit = +process.env.HUB_MAINT_WAIT_MS || 180000; const t0 = Date.now();
    while ((s = updating()) && Date.now() - t0 < limit) await new Promise(r => setTimeout(r, 1000));
  }
}
const M = await import('./lib/board-server.mjs');
export const createServer = M.createServer;
export const startServer = M.startServer;

if (isMain) {
  process.on('uncaughtException', e => { console.error(e && e.stack || e); writeStatus(`error ${e && e.message || e}`); });
  startServer({ open: process.argv.includes('--open') })
    .then(r => writeStatus(`ok ${r.url}`))
    .catch(e => { console.error(e.message); writeStatus(`error ${e.message}`); process.exitCode = 1; });
}
