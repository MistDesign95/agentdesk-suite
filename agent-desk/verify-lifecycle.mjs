// 从空库验证席位生命周期。Codex 由临时 Node 脚本模拟，Antigravity 由内存中的 HTTP 应答模拟。
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import os from 'node:os';
import { once } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { readLatestTurnInputTokens } from './adapters/codex-seat.mjs';
import { selfRotateAntigravitySeat, auditAntigravitySeats } from './adapters/antigravity-seat.mjs';

const parent = fs.realpathSync.native(os.tmpdir());
const tmp = fs.mkdtempSync(path.join(parent, 'desk-seats-'));
const home = path.join(tmp, 'client');
const mock = path.join(tmp, 'client.mjs');
const record = name => path.join(tmp, name);
const events = () => fs.existsSync(record('events')) ?
  fs.readFileSync(record('events'), 'utf8').trim().split('\n').map(s => JSON.parse(s)) : [];
const starts = () => events().filter(e => e.op === 'thread/start');
const cid = () => crypto.randomUUID();
const codex = id => ({ CODEX_THREAD_ID: id });
const ag = (id, root = id) => ({ ANTIGRAVITY_CONVERSATION_ID: id, ANTIGRAVITY_ROOT_CONVERSATION_ID: root });
const read = f => fs.readFileSync(f, 'utf8').trim();

// 临时客户端只认测试目录内的模拟会话。新建会话必须先退出 app-server 再入队。
async function mockClient() {
  const fs = await import('node:fs');
  const { randomUUID } = await import('node:crypto');
  const { createInterface } = await import('node:readline');
  const file = name => new URL('./' + name, import.meta.url);
  const log = e => fs.appendFileSync(file('events'), JSON.stringify(e) + '\n');
  const args = process.argv.slice(2);
  if (args[0] === 'queue') {
    const id = args[args.indexOf('--thread') + 1];
    if (fs.existsSync(file('app.lock')) || !fs.existsSync(file(id))) throw Error('not ready');
    const message = args[args.indexOf('--message') + 1];
    log({ op: 'queue', id, message });
    if (fs.existsSync(file('reject'))) throw Error('mock rejection');
    const receipt = fs.existsSync(file('wrong-receipt')) ? randomUUID() : id;
    console.log('Queued message demo for thread ' + receipt + '.');
    return;
  }
  if (args[0] !== 'app-server') throw Error('unexpected command');
  fs.writeFileSync(file('app.lock'), '', {flag: 'wx'});
  try {
    for await (const line of createInterface({input: process.stdin})) {
      const {id, method, params = {}} = JSON.parse(line);
      if (id === undefined) continue;
      let tid = params.threadId, result = {}, error;
      if (method === 'thread/start') {
        tid = randomUUID();
        fs.writeFileSync(file(tid), '', {flag:'wx'});
        if (fs.existsSync(file('pause'))) {
          fs.writeFileSync(file('waiting'), tid);
          const deadline = Date.now() + 12000;
          while (fs.existsSync(file('pause')) && Date.now() < deadline)
            await new Promise(resolve => setTimeout(resolve, 35));
        }
        result = {thread: {id: tid, ephemeral: false}};
      } else if (method === 'initialize') result.userAgent = 'fixture';
      else if (method === 'model/list') result.data = [{id:'demo', displayName:'Demo', isDefault:true}];
      else if (!tid || !fs.existsSync(file(tid))) error = {code:-32602, message:'thread not found'};
      else if (method === 'thread/read') result.thread = {id:tid, archived:false, ephemeral:false};
      else if (method === 'thread/archive') error = {code:-32600, message:'thread already has an active writer'};
      else if (method !== 'thread/name/set') throw Error('unexpected method');
      log({op:method, id:tid, title:params.name, sandbox:params.sandbox});
      console.log(JSON.stringify(error ? {id, error} : {id, result}));
    }
  } finally { fs.unlinkSync(file('app.lock')); }
}

async function until(probe, label) {
  const end = Date.now() + 15000;
  do {
    const value = await probe();
    if (value) return value;
    await sleep(60);
  } while (Date.now() < end);
  assert.fail('Timed out: ' + label);
}

async function desk(enabled, test) {
  const dir = path.join(tmp, enabled ? 'enabled' : 'disabled');
  const data = path.join(dir, 'data');
  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe,'listening');
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const base = 'http://127.0.0.1:' + port;
  const files = ['server.mjs', 'desk.mjs', 'public/index.html',
    'adapters/codex-seat.mjs', 'adapters/codex-wake.mjs', 'adapters/antigravity-seat.mjs',
    ...fs.readdirSync(path.join(import.meta.dirname,'lib')).filter(f => f.endsWith('.mjs')).map(f => 'lib/' + f)];
  for (const name of files) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), {recursive:true});
    fs.copyFileSync(path.join(import.meta.dirname, name), path.join(dir, name));
  }
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    dataDir: data, port, wakeClaimSec: 1, autoRotateTokens: 100000, autoRotateEnabled: enabled,
    enableCodexWake: enabled, enableCodexSeats: enabled, enableAntigravitySeats: enabled,
  }));
  const env = {
    HOME: dir, USERPROFILE: dir, LOCALAPPDATA: dir, APPDATA: dir, TMP: dir, TEMP: dir, TMPDIR: dir,
    AGENT_DESK_DATA: data, AGENT_DESK_PORT: String(port), AGENT_DESK_WAKE_SWEEP_SEC: '0',
    AGENT_DESK_ROTATE_COOLDOWN_SEC: '120', AGENT_DESK_CODEX_BIN: mock,
    AGENT_DESK_CODEX_HOME: home, AGENT_DESK_NO_URI_LAUNCH: '1',
  };
  for (const k of ['SystemRoot','WINDIR','ComSpec']) if (process.env[k]) env[k] = process.env[k];
  const srv = spawn(process.execPath, ['server.mjs'], {cwd:dir, env, windowsHide:true, stdio:['ignore','ignore','inherit']});
  const stopped = once(srv, 'exit');
  try {
    const page = await until(async () => {
      assert.equal(srv.exitCode, null, 'temporary desk server stopped');
      if (!fs.existsSync(path.join(data, 'token.txt'))) return;
      const result = await fetch(base, {redirect:'error', signal:AbortSignal.timeout(1500)}).catch(() => null);
      if (result?.ok) return result;
    }, 'local server');
    const token = read(path.join(data,'token.txt'));
    const agent = {Authorization:'Bearer ' + token};
    const web = {Cookie:page.headers.get('set-cookie').split(';')[0], 'Sec-Fetch-Site':'same-origin', Origin:base};
    async function request(route, body, headers = web, expected = 200) {
      const r = await fetch(base + '/api/' + route, {
        method: body ? 'POST' : 'GET', body: JSON.stringify(body), headers:{...headers, 'Content-Type':'application/json'},
        redirect:'error', signal:AbortSignal.timeout(30000)
      });
      const j = await r.json();
      assert.equal(r.status, expected, route + ' returned ' + r.status + ' ' + (j.error || ''));
      return j;
    }
    const cli = (args, identity = {}, failure) => {
      const result = spawnSync(process.execPath, ['desk.mjs', ...args],
        {cwd:dir, env:{...env, ...identity}, encoding:'utf8', windowsHide:true, timeout:30000});
      if (result.error) throw result.error;
      const out = result.stdout + result.stderr;
      if (failure) {
        assert.notEqual(result.status, 0, 'expected a denied ' + args[0]);
        assert.match(out, failure);
      } else assert.equal(result.status, 0, out);
      return out;
    };
    await test({request, cli, agent, base, token, data});
  } finally {
    if (srv.exitCode === null) srv.kill();
    await stopped;
  }
}

const register = name => ['register','--name',name,'--client','Codex Desktop','--mode','resident','--wake','E','--wake-timeout','1'];

async function lifecycle(ctx) {
  const {cli, request, agent, data} = ctx;
  cli(register('writer'));
  cli(register('reviewer'));
  for (const name of ['manager','helper']) cli(['register','--name',name,'--client','Antigravity','--wake','A']);
  const group = async (name, members) => (await request('groups', {name, members})).group.id;
  const first = await group('Demo', ['writer','reviewer','manager','helper']);
  const second = await group('Other', ['writer']);
  const base = 'groups/' + first;
  const target = name => base + '/members/' + name;
  const member = async (name = 'writer', gid = first) =>
    (await request('groups/' + gid)).group.members.find(m => m.agent === name);
  const post = async gid => (await request('groups/' + gid + '/messages', {text:'@writer sample'})).msg.tasks[0].id;
  const seat = first + '/writer', a = cid(), b = cid();
  for (const id of [a, b]) fs.writeFileSync(record(id), '');
  cli(['join',seat], codex(a));
  cli(['join',second + '/writer'], codex(b));
  assert.equal((await member()).openLink, 'codex://threads/' + a);
  assert.equal((await member('writer',second)).openLink, 'codex://threads/' + b);
  assert.ok(!read(path.join(data,'agents','writer.json')).includes(a));
  cli(['join',first + '/reviewer'], codex(a.toUpperCase()), /已被/);
  cli(['join',seat], codex(cid()), /takeover/);
  await request(target('writer') + '/rotate', {}, agent, 403);
  await request(target('writer') + '/provision', {}, agent, 403);

  const rollout = (id, count) => {
    const filename = path.join(home,'sessions','rollout-' + id + '.jsonl');
    const info = {last_token_usage:{input_tokens:count}, total_token_usage:{input_tokens:500000}};
    fs.writeFileSync(filename, JSON.stringify({type:'event_msg', payload:{type:'token_count', info}}) + '\n');
    return filename;
  };
  const firstLog = rollout(a, 1000);
  assert.equal(readLatestTurnInputTokens(a, {codexHome:home}).inputTokens, 1000);
  const task = await post(first);
  await until(async () => (await request('wakes')).wakes.find(w => w.task === task && w.cmdEnded), 'wake');
  const sent = events().filter(e => e.op === 'queue');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].id, a);
  assert.ok(sent[0].message.includes(task) && sent[0].message.includes(seat));
  assert.ok(events().some(e => e.op === 'thread/read' && e.id === a));
  assert.equal(starts().length, 0);
  await request('agent/call', {tool:'desk_read_task', args:{seat, task}}, {...agent,'X-Desk-Thread-Id':b}, 403);
  cli(['reply',seat,'--task',task,'--text','no'],codex(b), /会话身份不匹配/);
  cli(['task',task,'--seat',seat],codex(a));
  cli(['reply',seat,'--task',task,'--text','ok'],codex(a));
  fs.appendFileSync(firstLog, JSON.stringify({type:'turn_context'}) + '\n');
  assert.equal(readLatestTurnInputTokens(a, {codexHome:home}).found, false);
  console.log('OK  Codex wake, single-turn usage and session isolation');

  fs.writeFileSync(record('reject'), '');
  cli(['rotate',seat],codex(a),/mock rejection|拒绝投递/);
  fs.unlinkSync(record('reject'));
  const unchanged = await member();
  assert.equal(unchanged.session, a);
  assert.equal(unchanged.epoch, 0);
  cli(['rotate',seat,'--handoff','continue-demo'],codex(a));
  const current = await member();
  assert.notEqual(current.session, a);
  assert.equal(current.epoch, 1);
  assert.match(cli(['resume',seat],codex(current.session)), /continue-demo/);
  assert.ok(events().some(e => e.op === 'thread/archive' && e.id === a));
  cli(['handoff',seat,'--text','stale'],codex(a),/会话身份不匹配/);
  cli(['rotate',seat],codex(current.session),/冷却/);

  const prov = target('reviewer') + '/provision';
  const created = (await request(prov, {mode:'create'})).provision;
  assert.ok(created.rotated && created.queued && !created.uriLaunched);
  assert.equal((await member('reviewer')).session, created.newSession);
  assert.equal((await request(prov, {mode:'create'})).provision.existing, true);
  assert.equal((await member('reviewer')).session, created.newSession);
  assert.ok(starts().every(e => e.sandbox === 'workspace-write'));
  console.log('OK  Codex create, handoff, rollback, stale session and cooldown');

  // 回执属于另一个线程。可能已经入队，保留新绑定并告警，避免重复投递或归档旧会话。
  fs.writeFileSync(record('wrong-receipt'), '');
  const before = events().length;
  const uncertain = (await request(prov, {mode:'rotate',force:true})).provision;
  fs.unlinkSync(record('wrong-receipt'));
  assert.ok(uncertain.unknown && !uncertain.queued && !uncertain.uriLaunched);
  assert.notEqual(uncertain.newSession, created.newSession);
  assert.equal((await member('reviewer')).session, uncertain.newSession);
  assert.ok((await request('inbox')).items.some(i => i.kind === 'rotate_unknown'));
  assert.equal(events().slice(before).filter(e => e.op === 'queue').length, 1);
  assert.ok(!events().slice(before).some(e => e.op === 'thread/archive'));

  // 用文件信号控制时序，在建窗与提交切绑之间手动接管。
  const race = await group('Race', ['reviewer']);
  const manual = cid();
  fs.writeFileSync(record('pause'), '');
  const pending = request('groups/' + race + '/members/reviewer/provision', {mode:'create'}, undefined, 409);
  try {
    await Promise.race([until(() => fs.existsSync(record('waiting')), 'pause'), pending]);
    cli(['join',race + '/reviewer','--takeover'],codex(manual));
  } finally {
    fs.unlinkSync(record('pause'));
    await pending;
  }
  assert.equal((await member('reviewer',race)).session, manual);
  const orphan = read(record('waiting'));
  assert.ok(!events().some(e => e.op === 'queue' && e.id === orphan));
  console.log('OK  Codex uncertain receipt and concurrent manual takeover');

  rollout(b, 140000);
  const auto = await post(second);
  const delivered = await until(async () => (await request('wakes')).wakes.find(w => w.task === auto && w.sent), 'automatic rotation');
  const rotated = await member('writer',second);
  assert.equal(rotated.epoch, 1);
  assert.notEqual(rotated.session, b);
  assert.ok(events().some(e => e.op === 'queue' && e.id === rotated.session && e.message.includes(auto)));
  const n = starts().length;
  await sleep(Math.max(0, delivered.sent + 1100 - Date.now()));
  await request('wakes/sweep', {});
  assert.ok((await request('inbox')).items.some(i => i.kind === 'wake_unclaimed' && i.task === auto));
  assert.equal((await member('writer',second)).session, rotated.session);
  assert.equal(starts().length, n);
  console.log('OK  Codex automatic rotation and unclaimed wake circuit breaker');

  await foreman({...ctx, first, target, member});
}

async function foreman({cli, request, agent, base, token, first, target, member}) {
  const manager = first + '/manager', helper = first + '/helper';
  const old = cid(), root = ag(old);
  cli(['join',manager],root);
  cli(['join',helper],ag(cid(),old),/子代理/);
  await request('foreman',{seat:manager},agent,403);
  await request('foreman/audit',{cleanup:true},agent,403);
  await request('foreman',{seat:first + '/writer'},undefined,400);
  await request('foreman',{seat:helper},undefined,400);
  await request('foreman',{seat:manager});
  assert.equal((await member('manager')).isForeman, true);
  const make = (name, mode) => request(target(name) + '/provision', {mode}).then(r => r.provision);
  const one = await make('helper','create');
  const two = await make('helper','create');
  assert.ok(one.delegated && two.deduplicated && one.task === two.task);
  assert.match(one.provisionId,/^P\d+$/);
  const claim = ['join', helper, '--takeover', '--provision'];
  cli([...claim, one.provisionId],ag(cid()));
  const late = await make('helper','rotate');
  const manual = cid();
  cli(['join',helper,'--takeover'],ag(manual));
  cli([...claim,late.provisionId],ag(cid()),/失效|过期/);
  assert.equal((await member('helper')).session, manual);
  const audit = await request('foreman/audit', {cleanup:false});
  assert.ok(audit.delegated && !audit.cleanup);
  console.log('OK  Foreman permissions, deduplication and late takeover rejection');

  const handover = await make('manager','rotate');
  const replacement = cid();
  const csrf = crypto.randomBytes(16).toString('hex');
  const env = {...root, AGENT_DESK_DATA:path.join(tmp,'enabled','data'), AGENT_DESK_PORT:new URL(base).port,
    ANTIGRAVITY_LS_ADDRESS:'127.0.0.1:1', ANTIGRAVITY_CSRF_TOKEN:csrf};
  const outside = new URL(base);
  outside.hostname = 'example.invalid';
  await assert.rejects(auditAntigravitySeats({
    env, deskUrl:outside.href, deskToken:token, fetchImpl:async () => assert.fail('off-device request')
  }), /回环/);
  const actions = [];
  const opts = {
    seat:manager, env, deskUrl:base, deskToken:token, provisionId:handover.provisionId,
    handoffText:'handover-demo', confirmTimeoutMs:0,
    runHandoff: (seat,text) => { cli(['handoff',seat,'--text',text],root); actions.push('handoff'); },
    fetchImpl: async (url, init) => {
      assert.equal(init.redirect,'error');
      if (url === base + '/api/state') {
        assert.ok(!JSON.stringify(init.headers).includes(csrf));
        return fetch(url, {...init,redirect:'error'});
      }
      const method = new URL(url).pathname.split('/').pop();
      const body = JSON.parse(init.body);
      assert.ok(!JSON.stringify(init.headers).includes(token));
      if (method === 'CreateConversation') {
        assert.ok(body.prompt[0].text.includes('--provision ' + handover.provisionId));
        cli(['join',manager,'--takeover','--provision',handover.provisionId],ag(replacement));
        actions.push('join');
        return Response.json({conversation:{id:replacement,metadata:{}}});
      }
      assert.equal(method, 'UpdateConversation');
      assert.equal(body.conversationId, old);
      assert.equal((await member('manager')).session, replacement);
      actions.push('archive');
      return Response.json({id:old,annotations:{archived:true}});
    },
  };
  let deniedArchives = 0;
  const unconfirmed = await selfRotateAntigravitySeat({...opts, handoffText:'',
    fetchImpl: async (url, init) => {
      if (url === base + '/api/state') return opts.fetchImpl(url, init);
      if (url.endsWith('/UpdateConversation')) deniedArchives++;
      assert.ok(url.endsWith('/CreateConversation'));
      return Response.json({conversation:{id:cid(),metadata:{}}});
    }});
  assert.ok(!unconfirmed.takeoverConfirmed && !unconfirmed.oldArchived);
  const child = await selfRotateAntigravitySeat({...opts, handoffText:'',
    fetchImpl: async (url, init) => {
      if (url === base + '/api/state') return opts.fetchImpl(url, init);
      if (url.endsWith('/UpdateConversation')) deniedArchives++;
      assert.ok(url.endsWith('/CreateConversation'));
      return Response.json({conversation:{id:cid(),metadata:{parentConversationId:old}}});
    }});
  assert.ok(child.isSubConversation && !child.oldArchived && !child.takeoverConfirmed);
  assert.equal(deniedArchives, 0);
  const rotated = await selfRotateAntigravitySeat(opts);
  assert.deepEqual(actions, ['handoff','join','archive']);
  assert.ok(rotated.takeoverConfirmed && rotated.oldArchived);
  cli(['reply',manager,'--task',handover.task,'--text','ok'],ag(replacement));
  await request('foreman',{seat:''});
  assert.ok(!(await member('manager')).isForeman);
  console.log('OK  Foreman handoff, confirmed ownership before archive and original task reply');

  const item = (id, runState = 'RUN_STATE_IDLE') => ({
    id, annotations:{title:'desk·Demo'}, metadata:{tags:['agent-desk']}, state:{runState}
  });
  const bound = cid(), rebound = cid(), unused = cid(), wrong = cid(), failure = cid();
  const list = [item(bound),item(rebound),item(unused),item(wrong),item(failure),item(cid(),'RUN_STATE_RUNNING')];
  const requests = [];
  let reads = 0;
  const result = await auditAntigravitySeats({
    env, deskToken:token, deskUrl:base, cleanup:true,
    fetchImpl: async (url, init) => {
      if (url === base + '/api/state') {
        const members = [{seat:helper,session:bound}];
        if (++reads > 1) members.push({seat:manager,session:rebound});
        return Response.json({groups:[{id:first,archived:true,members}]});
      }
      if (url === base + '/api/inbox') return Response.json({items:[]});
      if (url.endsWith('/ListConversations')) return Response.json({conversations:list});
      const id = JSON.parse(init.body).conversationId;
      if (url.endsWith('/GetConversation')) return Response.json({conversation:list.find(c => c.id === id)});
      assert.ok(url.endsWith('/UpdateConversation'));
      requests.push(id);
      if (id === failure) return Response.json({message:'mock ' + csrf}, {status:500});
      return Response.json({id:id === wrong ? cid() : id, annotations:{archived:true}});
    }
  });
  assert.deepEqual(requests,[unused,wrong,failure]);
  assert.deepEqual(result.cleaned.map(x => x.id),[unused]);
  assert.deepEqual(result.refused.map(x => x.id),[wrong]);
  assert.deepEqual(result.failed.map(x => x.id),[failure]);
  assert.ok(!JSON.stringify(result).includes(csrf) && !JSON.stringify(result).includes(token));
  console.log('OK  Audit rechecks bindings, archive receipts and credential redaction');
}

try {
  fs.mkdirSync(path.join(home,'sessions'), {recursive:true});
  fs.writeFileSync(mock, '(' + mockClient.toString() + ')();');
  await desk(false, async ({cli, request}) => {
    cli(register('writer'), {}, /启用/);
    cli(['register','--name','writer','--client','Codex Desktop','--wake','D']);
    const {group} = await request('groups', {name:'Disabled', members:['writer']});
    await request('groups/' + group.id + '/members/writer/provision',{mode:'create'},undefined,403);
    await request('foreman/audit', {}, undefined, 403);
    assert.equal(events().length, 0);
    console.log('OK  Client operations disabled by default');
  });
  await desk(true, lifecycle);
} finally {
  if (path.dirname(tmp) === parent && path.basename(tmp).startsWith('desk-seats-'))
    fs.rmSync(tmp, {recursive:true,force:true,maxRetries:5});
}
