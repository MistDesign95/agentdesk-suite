import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { execFileSync, spawn } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';

const root = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-suite-'));
const env = { ...process.env };
for (const name of Object.keys(env)) {
  if (/^(AGENT_DESK_|HUB_|VQA_|QUOTA_BOARD_|CODEX_THREAD_ID)/i.test(name)) delete env[name];
}
const run = (file, ...args) => execFileSync(process.execPath, [path.join(root, file), ...args],
  { cwd: tmp, env, encoding: 'utf8', timeout: 25000, windowsHide: true });
const processes = [];
async function boot(folder) {
  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const url = 'http://127.0.0.1:' + port;
  const proc = spawn(process.execPath, ['server.mjs', '--port', String(port)], {
    cwd: folder, env, windowsHide: true, stdio: ['ignore','ignore','inherit']
  });
  processes.push({ proc, exit: once(proc, 'exit') });
  for (let i=0; i<120; i++) {
    assert.equal(proc.exitCode,null);
    const page = await fetch(url, { signal: AbortSignal.timeout(1500) }).catch(() => null);
    if (page?.ok) return { url, page };
    await wait(100);
  }
  throw Error('service did not start');
}

try {
  Object.assign(env, {
    HUB_ROOT: path.join(tmp, 'project-hub/.local/projects'),
    HUB_LOCAL_FILE: path.join(tmp,'settings.json'), HUB_LOCAL_NOTE: path.join(tmp,'notes.md'),
    HUB_AUDIT_DIR: path.join(tmp,'audits'), HUB_ISSUES_DIR: path.join(tmp,'issues'),
    HUB_VERSIONS_DIR: path.join(tmp,'versions'), HUB_MAINT_FILE: path.join(tmp,'maint.json'),
    HUB_SKILL_USAGE: path.join(tmp, 'usage.jsonl'), AGENT_DESK_DIR: path.join(root,'agent-desk'),
    AGENT_DESK_DATA: path.join(tmp, 'desk'), AGENT_DESK_QUEUES_DIR: path.join(tmp, 'queues'),
    AGENT_DESK_HUB_DIR: path.join(root, 'project-hub'), AGENT_DESK_AUTOSHEET: '0'
  });
  const hub = (...args) => run('project-hub/hub.mjs', ...args);
  const cli = (...args) => run('agent-desk/desk.mjs', ...args);
  hub('init', 'Demo', '--by', '用户');
  const { url, page } = await boot(path.join(root, 'agent-desk'));
  env.AGENT_DESK_PORT = new URL(url).port;
  const web = { Cookie: page.headers.get('set-cookie').split(';')[0],
    'Sec-Fetch-Site': 'same-origin', Origin: url, 'Content-Type':'application/json' };
  async function post(route, body) {
    const r = await fetch(url + route, {method:'POST', headers:web, body:JSON.stringify(body)});
    const result = await r.json();
    assert.ok(r.ok, result.error);
    return result;
  }
  cli('register', '--name', 'writer', '--wake', 'D');
  const {group} = await post('/api/groups', {name:'Demo', members:['writer'], project:'Demo'});
  assert.equal(group.project, 'Demo');
  const seat = group.id + '/writer';
  cli('join', seat);
  await post('/api/groups/' + group.id + '/messages', {text:'@writer ping'});
  assert.match(cli('task', 'T1', '--seat', seat), /ping/);
  cli('reply', seat, '--task', 'T1', '--text', 'pong\n[软件坑] test-input → test-output');
  fs.writeFileSync(env.HUB_SKILL_USAGE, JSON.stringify({
    project:'Demo', skill:'test-module', agent:'writer', result:'test-result', evidence:'test'
  }) + '\n');
  hub('retro','-p','Demo','--by','writer');
  const report = fs.readFileSync(path.join(env.HUB_ROOT, 'Demo/_hub/收尾/复盘素材.md'), 'utf8');
  for (const word of ['test-input','test-output','test-module']) assert.ok(report.includes(word), word);
  console.log('OK  Desk → Hub → retro + usage');
  const probeServer = (await import('node:http')).createServer((req, res) => {
    const match = req.url === '/exec' && req.headers['x-bridge-auth'] === process.env.AEB_ACCESS;
    res.writeHead(match ? 200 : 403, {'Content-Type':'application/json'});
    res.end(JSON.stringify({ok:match,result:null}));
  });
  probeServer.listen(0,'127.0.0.1');
  await once(probeServer,'listening');
  try {
    process.env.AEB_ACCESS = (await import('node:crypto')).randomBytes(32).toString('hex');
    process.env.AEB_CEP_PORT = String(probeServer.address().port);
    const { captureTimeline } = await import('./project-hub/lib/timeline-ae.mjs');
    await assert.rejects(captureTimeline({}), /请先保存当前 AE 工程/);
    console.log('OK  timeline → simulated authenticated CEP');
  } finally {
    probeServer.close();
    delete process.env.AEB_ACCESS;
    delete process.env.AEB_CEP_PORT;
  }

  const cfg = path.join(root, 'retention/config.example.json');
  const collect = (...extra) => JSON.parse(run('retention/collect.mjs','--config',cfg,...extra));
  assert.ok(collect('--dry-run').counts.selected > 0);
  assert.ok(collect().counts.copied > 0);
  const second = collect();
  assert.ok(second.counts.reused > 0);
  run('retention/restore.mjs','--manifest',second.manifest,'--dest',path.join(tmp,'recovered'));
  const rel = 'Demo/_hub/项目.md';
  assert.deepEqual(fs.readFileSync(path.join(tmp,'recovered/knowledge/projects',rel)),fs.readFileSync(path.join(env.HUB_ROOT,rel)));
  console.log('OK  snapshot → reuse → restore');

  const quota = path.join(tmp,'quota-board');
  for (const file of ['server.mjs','core.mjs','providers/manual.mjs','config.example.json','public/app.js','public/index.html']) {
    const target = path.join(quota,file);
    fs.mkdirSync(path.dirname(target),{recursive:true});
    fs.copyFileSync(path.join(root,'quota-board',file), target);
  }
  const { url: addr } = await boot(quota);
  const set = origin => fetch(addr + '/api/set', {method:'POST', headers:{Origin:origin, 'Content-Type':'application/json'},
    body:JSON.stringify({id:'local',meters:{balance:{value:42}}})});
  assert.equal((await set('null')).status,403);
  assert.equal((await set(addr)).status,200);
  const view = await (await fetch(addr+'/api/providers')).json();
  assert.equal(view.providers[0].meters[0].value,42);
  console.log('OK  quota-board → manual entry → widget data');
} finally {
  for (const {proc,exit} of processes) { if (proc.exitCode === null) proc.kill(); await exit; }
  if (path.dirname(tmp) === path.resolve(os.tmpdir()) && path.basename(tmp).startsWith('desk-suite-'))
    fs.rmSync(tmp, {recursive:true,force:true,maxRetries:5});
}
