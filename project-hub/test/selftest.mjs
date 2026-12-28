import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-test-'));
let server;
try {
  for (const key of Object.keys(process.env)) {
    if (/^(HUB_|AGENT_DESK_|CODEX_THREAD_ID)/i.test(key)) delete process.env[key];
  }
  Object.assign(process.env, {
    HUB_ROOT: path.join(dir, 'projects'),
    HUB_LOCAL_FILE: path.join(dir, 'settings.json'),
    HUB_LOCAL_NOTE: path.join(dir, 'notes.md'),
    HUB_AUDIT_DIR: path.join(dir, 'audits'),
    HUB_ISSUES_DIR: path.join(dir, 'issues'),
    HUB_VERSIONS_DIR: path.join(dir, 'versions'),
    HUB_MAINT_FILE: path.join(dir, 'maint.json'),
    HUB_SKILL_USAGE: path.join(dir, 'usage.jsonl'),
    AGENT_DESK_DIR: path.join(dir, 'no-desk'),
    HUB_PORT: '0'
  });
  const script = fileURLToPath(new URL('../hub.mjs', import.meta.url));
  const run = (...args) => execFileSync(process.execPath, [script, ...args], {
    cwd: dir, encoding: 'utf8', windowsHide: true, timeout: 20000
  });
  const { createServer } = await import('../server.mjs');
  const { liveSources } = await import('../lib/live.mjs');
  const { auditSettings } = await import('../lib/audit.mjs');
  const { autoSettings } = await import('../lib/intake-auto.mjs');
  const { ensureLibrary, libraryTree } = await import('../lib/library.mjs');
  const { skillUsage } = await import('../lib/desk-link.mjs');
  const { projectAt } = await import('../lib/store.mjs');
  const { loadRules } = await import('../lib/intake.mjs');
  assert.deepEqual(liveSources(), []);
  assert.equal(auditSettings().自动, false);
  assert.equal(autoSettings().启用, false);
  assert.deepEqual(JSON.parse(run('list', '--json')).projects, []);
  ensureLibrary();
  assert.ok(libraryTree().length);
  const title = 'Demo';
  const root = path.join(process.env.HUB_ROOT, title);
  const args = ['-p', title, '--by', '用户'];
  const worker = ['-p', title, '--by', 'worker'];
  run('init', title, '--by', '用户');
  assert.ok(loadRules(projectAt(root)).length);
  run('line', 'Design', ...args);
  run('new', 'R', '--标题', '设计需求', '--线', 'Design', ...args);
  run('pack', 'Design', '--需求', 'R001', '--标题', '设计稿', '--要做', '出图', '--完成标准', '成图｜自查', ...args);
  run('claim', 'W001', ...worker);
  run('next', 'W001', '--做到', '构图', '--下一步', '出图', ...worker);
  assert.match(run('brief', 'W001', ...worker), /下一步：出图/);
  run('exp', '说明', '--类', '流程', '--卡', 'R001', ...worker);
  fs.writeFileSync(process.env.HUB_SKILL_USAGE, JSON.stringify({ project: title, skill: 'example', result: 'ok' }));
  assert.equal(skillUsage(projectAt(root)).rows.length, 1);
  run('retro', ...worker);
  assert.ok(fs.existsSync(path.join(root, '_hub', '收尾', '复盘素材.md')));
  run('doctor', ...args);
  server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  const rpc = (op, args = {}, origin = base) => fetch(base + '/api/rpc', {
    method: 'POST', body: JSON.stringify({ op, args }),
    headers: { Origin: origin, 'Content-Type': 'application/json' }
  });
  const index = await fetch(base);
  assert.equal(index.status, 200);
  assert.match(await index.text(), /board\.js/);
  assert.equal((await rpc('health', {}, 'http://localhost:1')).status, 403);
  const list = await (await rpc('projects')).json();
  assert.equal(list.data.projects.length, 1);
  const project = await (await rpc('project', { root })).json();
  assert.ok(project.ok, project.error);
  assert.ok(project.data.cards.some(c => c.id === 'W001'));
  const timeline = await (await fetch(base + '/api/timeline?project=Demo')).json();
  assert.ok(timeline.ok, timeline.error);
  console.log('PASS · 空配置、建项、交接、复盘、看板 RPC、时间线和跨域拒绝');
} finally {
  if (server) {
    server.closeAllConnections();
    server.close();
  }
  fs.rmSync(dir, { recursive: true, force: true });
}
