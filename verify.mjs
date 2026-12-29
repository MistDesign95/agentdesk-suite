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
// Windows 的临时目录可能使用短路径。让测试和归档采集器看到同一个真实目录。
const tmpRoot = fs.realpathSync.native(os.tmpdir());
const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(tmpRoot, 'desk-suite-')));
const env = { ...process.env };
for (const name of Object.keys(env)) {
  if (/^(AGENT_DESK_|HUB_|VQA_|QUOTA_BOARD_|CODEX_|ANTIGRAVITY_)/i.test(name)) delete env[name];
}
const run = (file, ...args) => execFileSync(process.execPath, [path.join(root, file), ...args],
  { cwd: tmp, env, encoding: 'utf8', timeout: 25000, windowsHide: true, stdio: 'pipe' });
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
    AGENT_DESK_HUB_DIR: path.join(root, 'project-hub'), AGENT_DESK_AUTOSHEET: '0', AGENT_DESK_DISABLE_CLIENTS: '1'
  });
  const hub = (...args) => run('project-hub/hub.mjs', ...args);
  const cli = (...args) => run('agent-desk/desk.mjs', ...args);
  hub('init', 'Demo', '--by', '用户');
  const { url, page } = await boot(path.join(root, 'agent-desk'));
  env.AGENT_DESK_PORT = new URL(url).port;
  const web = { Cookie: page.headers.get('set-cookie').split(';')[0],
    'Sec-Fetch-Site': 'same-origin', Origin: url, 'Content-Type':'application/json' };
  async function request(route, body, method = body ? 'POST' : 'GET') {
    const r = await fetch(url + route, {method, headers:web, body:JSON.stringify(body)});
    const result = await r.json();
    assert.ok(r.ok, result.error);
    return result;
  }
  cli('register', '--name', 'writer', '--wake', 'D');
  const {group} = await request('/api/groups', {name:'Demo', members:['writer'], project:'Demo'});
  assert.equal(group.project, 'Demo');
  const seat = group.id + '/writer';
  cli('join', seat);
  await request('/api/groups/' + group.id + '/messages', {text:'@writer ping'});
  assert.match(cli('task', 'T1', '--seat', seat), /ping/);
  cli('reply', seat, '--task', 'T1', '--text', 'pong\n[软件坑] test-input → test-output');
  fs.writeFileSync(env.HUB_SKILL_USAGE, JSON.stringify({
    project:'Demo', skill:'test-module', agent:'writer', result:'test-result', evidence:'test'
  }) + '\n');
  hub('retro','-p','Demo','--by','writer');
  const report = fs.readFileSync(path.join(env.HUB_ROOT, 'Demo/_hub/收尾/复盘素材.md'), 'utf8');
  for (const word of ['test-input','test-output','test-module']) assert.ok(report.includes(word), word);
  console.log('OK  Desk → Hub → retro + usage');

  await verifyShotWorkflow({hub, cli, request, group});

  // 模拟 Hub 写入后异常退出。无法确认结果时不能让已有版本指向被清理的文件。
  const { shotTools } = await import('./agent-desk/lib/shotflow.mjs');
  const hubDir = path.join(tmp, 'stub-hub');
  const isolated = path.join(tmp, 'partial');
  fs.mkdirSync(hubDir);
  fs.writeFileSync(path.join(hubDir, 'hub.mjs'), 'process.exitCode = 1;');
  const sample = path.join(tmp, 'sample.gif');
  const stub = shotTools({hubDir, hub: {
    resolveProject: () => ({root: isolated}), shotData: () => ({shot: 's01'})
  }, store: {
    parseSeat: () => ({gid: 1, agent: 'writer'}), touch() {}, agents: () => ({}),
    getGroup: () => ({project: 'partial', members: []}), findDelivery() {}, checkReply() {}
  }});
  await assert.rejects(stub.desk_deliver.run({seat, shot:'s01', files:[sample]}), /已保留复制件/);
  const folder = path.join(isolated, '交付', 's01');
  const retained = fs.readdirSync(folder);
  assert.equal(retained.length, 1);
  assert.deepEqual(fs.readFileSync(path.join(folder, retained[0])), fs.readFileSync(sample));
  console.log('OK  Desk → keep delivery on ambiguous Hub failure');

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
  if (path.dirname(tmp) === tmpRoot && path.basename(tmp).startsWith('desk-suite-'))
    fs.rmSync(tmp, {recursive:true,force:true,maxRetries:5});
}

async function verifyShotWorkflow({hub, cli, request, group}) {
  const base = '/api/groups/' + group.id;
  const seat = group.id + '/writer';
  // 这里不建工作包。由用户直接点名执行者，中台只查账、补录。
  const scribe = group.id + '/scribe';
  cli('register','--name','scribe','--wake','D');
  await request(base + '/members', {agent:'scribe'});
  await request(base + '/members/scribe', {role:'中台'}, 'PATCH');
  cli('join', scribe);
  function createShot(project, detail) {
    hub('line','Design','-p',project,'--by','用户');
    hub('new','R','示例画面','--镜头','s01','--线','L01','--说明',detail,'-p',project,'--by','用户');
  }
  createShot('Demo', '画面说明'.repeat(320) + '末尾标记');
  const {msg: withdrawn} = await request(base + '/messages', {text:'@writer s01 暂定需求'});
  await request('/api/messages/' + withdrawn.id + '/recall', {});
  const {msg} = await request(base + '/messages', {text:'@writer s01 请提交小样'});
  const task = msg.tasks[0].id;
  assert.match(cli('task',task,'--seat',seat), /请提交小样/);
  await request(base + '/members/writer', {role:'s01'}, 'PATCH');
  const shot = cli('shot',seat);
  assert.match(shot, /镜头 s01 · 项目 Demo/);
  assert.match(shot, /R001.*示例画面/);
  assert.match(shot, /请提交小样/);
  assert.doesNotMatch(shot, /末尾标记/);
  assert.match(cli('shot',seat,'1'), /镜头 s01/);

  // 交付项目外的一张 1×1 GIF，重复提交必须只生成一份文件、一张版本卡和一条回执。
  const sample = path.join(tmp,'sample.gif');
  const gif = Buffer.from([71,73,70,56,57,97,1,0,1,0,128,0,0,0,0,0,255,255,255,
    44,0,0,0,0,1,0,1,0,0,2,2,68,1,0,59]);
  fs.writeFileSync(sample, gif);
  const firstVersion = ['--shot','s01','--line','L01','--file',sample,
    '--part','主画面','--solve','R001','--note','调整亮度','--next','核对画面'];
  // 缺审阅规格或误用别人的派活单时不能登记，重试成功后仍应只有一个副本。
  assert.throws(() => cli('deliver',seat,...firstVersion,'--task',task), /还没有审阅规格/);
  const withSpec = [...firstVersion,'--spec','1×1 GIF 原图对照'];
  assert.throws(() => cli('deliver',scribe,...withSpec,'--task',task), /不是派给你的/);
  const deliver = ['deliver',seat,...withSpec];
  assert.throws(() => cli(...deliver,'--task',withdrawn.tasks[0].id), /已取消/);
  assert.match(cli(...deliver,'--task',task), /^V001 已登记/);
  assert.match(cli(...deliver,'--task',task), /已经交过.*V001/);
  const dest = path.join(env.HUB_ROOT,'Demo','交付','s01');
  const copies = fs.readdirSync(dest);
  assert.equal(copies.length, 1);
  assert.deepEqual(fs.readFileSync(path.join(dest,copies[0])), gif);
  assert.match(cli('card',scribe,'V001'), /R001/);
  assert.match(cli('card',scribe,'R001'), /待审/);
  assert.match(cli('shot',seat), /最新交付 V001.*实挂 未核实.*用户认可 还没有/);
  const flow = cli('flow',scribe,'--shot','s01');
  for (const word of ['V001','调整亮度','核对画面']) assert.ok(flow.includes(word), word);
  assert.match(cli('note',scribe,'--shot','s01','--text','已收到小样'), /C001 已记/);
  const note = cli('card',seat,'C001');
  for (const word of ['已收到小样','s01',scribe]) assert.ok(note.includes(word), word);
  const cards = fs.readdirSync(path.join(env.HUB_ROOT,'Demo','_hub','卡'));
  assert.deepEqual(cards.filter(f => /^[VW]\d+\.md$/.test(f)), ['V001.md']);
  const {messages} = await request(base + '/messages');
  const replies = messages.filter(m => m.task === task && m.sender === 'writer');
  assert.equal(replies.length, 1);
  assert.match(replies[0].text, /【交付】s01 · 主画面 → V001/);
  assert.equal(replies[0].files.length, 1);
  assert.equal(replies[0].replyTo, msg.id);
  const tasks = messages.filter(m => m.n >= msg.n).flatMap(m => m.tasks);
  assert.deepEqual(tasks.map(t => [t.id, t.agent, t.kind, t.status]), [[task, 'writer', 'user', 'done']]);
  console.log('OK  Desk → shot → deliver + retry → flow + note');

  // 同一个群换绑项目后，相同席位、镜号和文件也必须重新登记。自定义键同理。
  const overlay = ['deliver',seat,'--shot','s01','--line','L01','--file',sample,
    '--part','叠加层','--note','添加叠加层','--key','overlay-v1'];
  assert.match(cli(...overlay), /^V002 已登记/);
  assert.match(cli(...overlay), /已经交过.*V002/);
  hub('init','Demo2','--by','用户');
  createShot('Demo2','第二个项目');
  await request(base, {project:'Demo2'}, 'PATCH');
  assert.match(cli(...deliver), /^V001 已登记/);
  assert.match(cli(...overlay), /^V002 已登记/);
  assert.match(cli('card',seat,'V002'), /添加叠加层/);
  await request(base, {project:'Demo'}, 'PATCH');
  assert.match(cli(...deliver,'--task',task), /已经交过.*V001/);
  console.log('OK  Desk → delivery deduplication scoped to project');

  assert.match(cli('shot',seat,'sc01','--full'), /末尾标记/);
  for (const role of ['3D','C4D']) {
    await request(base + '/members/writer', {role}, 'PATCH');
    assert.match(cli('shot',seat), /Demo 的镜头（1）/);
  }
  const hq = hub('hq','-p','Demo');
  assert.match(hq, /中台只记账/);
  assert.doesNotMatch(hq, /hub dispatch|hub hq on/);
  console.log('OK  Desk → full shot text + non-shot roles');
}
