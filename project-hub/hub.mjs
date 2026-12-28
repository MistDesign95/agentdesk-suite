#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MAINT = process.env.HUB_MAINT_FILE || path.join(path.dirname(fileURLToPath(import.meta.url)), '.local', '维护状态.json');
const BYPASS = new Set(['maint', 'selftest', 'save-version', 'versions', 'rollback', 'issue']);
function updating() {
  try { const s = JSON.parse(fs.readFileSync(MAINT, 'utf8')); if (s.状态 === '维护中' && Date.now() - (+s.时间戳 || 0) < 15 * 60 * 1000) return s; } catch {}
  return null;
}
if (!BYPASS.has(process.argv[2]) && !process.env.HUB_MAINT_BYPASS) {
  let s = updating();
  if (s) {
    const limit = +process.env.HUB_MAINT_WAIT_MS || 180000;
    process.stderr.write(`工具正在更新（${s.by || '有人'} 从 ${s.开始 || '?'} 开始${s.说明 ? '：' + s.说明 : ''}），等装完再运行……\n`);
    const t0 = Date.now();
    while ((s = updating()) && Date.now() - t0 < limit) await new Promise(r => setTimeout(r, 1000));
    if (s) process.stderr.write(`等了 ${Math.round(limit / 1000)} 秒还没装完，先照常运行；出错就过一会儿再试。\n`);
  }
}
await import('./lib/cli.mjs');
