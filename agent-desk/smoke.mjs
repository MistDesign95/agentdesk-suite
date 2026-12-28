// Run from a disposable data directory with no connection to other services.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const cwd = path.dirname(fileURLToPath(import.meta.url));
const loopback = '127.0.0.1';
const probe = net.createServer().listen(0, loopback);
await once(probe, 'listening');
const port = probe.address().port;
const url = 'http://' + loopback + ':' + port;
await new Promise(resolve => probe.close(resolve));

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-smoke-'));
const env = { ...process.env };
for (const key of Object.keys(env)) {
  if (/^(AGENT_DESK_|HUB_)/i.test(key)) delete env[key];
}
Object.assign(env, {
  AGENT_DESK_PORT: String(port),
  AGENT_DESK_DATA: temp,
  AGENT_DESK_HUB_DIR: path.join(temp, 'disabled'),
  AGENT_DESK_QUEUES_DIR: path.join(temp, 'queues')
});
const cli = (...args) => execFileSync(process.execPath, ['desk.mjs', ...args], {
  cwd, env, encoding: 'utf8', timeout: 10000, windowsHide: true, stdio: 'pipe'
});
const request = (route, headers, body) => fetch(url + route, {
  headers, redirect: 'error', signal: AbortSignal.timeout(5000),
  ...(body ? { method: 'POST', body: JSON.stringify(body) } : {})
});
const server = spawn(process.execPath, ['server.mjs'], { cwd, env, windowsHide: true, stdio: ['ignore', 'ignore', 'inherit'] });
const stopped = once(server, 'exit');
try {
  const file = path.join(temp, 'token.txt');
  for (let i = 0; i < 100; i++) {
    assert.equal(server.exitCode, null, 'Server stopped before the test began');
    if (fs.existsSync(file) && await request('/api/ping').then(r => r.ok).catch(() => false)) break;
    await wait(100);
  }
  const token = fs.readFileSync(file, 'utf8').trim();
  const client = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  const page = await request('/');
  assert.ok(page.ok);
  const web = { Cookie: page.headers.get('set-cookie').split(';')[0], 'Sec-Fetch-Site': 'same-origin', Origin: url, 'Content-Type': 'application/json' };
  assert.ok(!web.Cookie.includes(token));
  const state = await (await request('/api/state', web)).json();
  assert.deepEqual(state.groups, []);
  assert.deepEqual(state.agents, {});
  const list = { jsonrpc: '2.0', method: 'tools/list', id: 1 };
  assert.equal((await request('/mcp', {}, list)).status, 401);
  assert.equal((await request('/mcp', web, list)).status, 401);
  const { result: { tools } } = await (await request('/mcp', client, list)).json();
  for (const name of ['desk_join', 'desk_read_task', 'desk_reply', 'desk_pits',
    'desk_shot', 'desk_flow', 'desk_card', 'desk_note', 'desk_deliver']) assert.ok(tools.some(t => t.name === name), name);
  assert.equal((await request('/api/groups', client, { name: 'test' })).status, 403);
  cli('register', '--name', 'writer', '--wake', 'D');
  const { group } = await (await request('/api/groups', web, { name: 'test', members: ['writer'] })).json();
  const seat = group.id + '/writer';
  cli('join', seat);
  assert.throws(() => cli('shot', seat, 's01'), /没有绑定台账项目/);
  const route = '/api/groups/' + group.id + '/messages';
  assert.ok((await request(route, web, { text: '@writer ping' })).ok);
  assert.match(cli('inbox', seat), /T1/);
  assert.match(cli('task', 'T1', '--seat', seat), /ping/);
  cli('reply', seat, '--task', 'T1', '--text', 'pong');
  assert.ok((await (await request(route, web)).json()).messages.some(m => m.text === 'pong'));
  cli('handoff', seat, '--text', 'resume-ok');
  assert.match(cli('join', seat, '--takeover'), /resume-ok/);
  console.log('Desk OK | MCP tools', tools.length, '| group, task, reply, handoff');
} finally {
  if (server.exitCode === null) server.kill();
  await stopped;
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
}
