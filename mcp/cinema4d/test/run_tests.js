// 端到端测试：spawn 桥（stdio），模拟 Claude 客户端；mock C4D 按场景起停
'use strict';
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const ROOT = path.resolve(__dirname, '..');
const BRIDGE = path.join(ROOT, 'src', 'server', 'index.js');
const MOCK = path.join(__dirname, 'mock_c4d.js');
const PORT = 15556;
const { randomUUID } = require('node:crypto');
const mockAccess = randomUUID();

let failures = 0;
const ok = (cond, label, extra) => { console.log((cond ? 'PASS ' : 'FAIL ') + label + (extra ? '  ' + extra : '')); if (!cond) failures++; };
const sleep = ms => new Promise(r => setTimeout(r, ms));

function makeEnv(tmp, token) {
  const appdata = path.join(tmp, 'Roaming');
  const tdir = path.join(appdata, 'Maxon', 'Maxon Cinema 4D 2026_TEST1234', 'prefs', 'mcp');
  fs.mkdirSync(tdir, { recursive: true });
  fs.writeFileSync(path.join(tdir, 'token'), token + '\n');
  // 旧版本目录，没有 token，不该被选中
  fs.mkdirSync(path.join(appdata, 'Maxon', 'Maxon Cinema 4D 2025_OLD'), { recursive: true });
  return Object.assign({}, process.env, {
    USERPROFILE: tmp, HOME: tmp, APPDATA: appdata,
    LOCALAPPDATA: path.join(tmp, 'Local'),
    C4D_MCP_URL: `http://127.0.0.1:${PORT}/mcp`,
    C4D_MCP_TOKEN_FILE: '${user_config.token_file}',  // 模拟扩展没填
    NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost',
  });
}

function startMock(token = mockAccess, mode = 'sse') {
  const p = spawn(process.execPath, [MOCK, String(PORT), token, mode], { stdio: ['ignore', 'ignore', 'pipe'] });
  return new Promise((res,rej) => p.stderr.once('data', data => String(data).includes('mock c4d listening') ? res(p) : rej(new Error('Mock failed to start'))));
}
const stopMock = p => new Promise(res => { p.once('exit', res); p.kill(); });

class Client {
  constructor(env) {
    this.p = spawn(process.execPath, [BRIDGE], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    this.buf = ''; this.msgs = []; this.waiters = []; this.nextId = 1; this.stderr = '';
    this.p.stdout.setEncoding('utf8');
    this.p.stdout.on('data', d => {
      this.buf += d;
      let i;
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, i); this.buf = this.buf.slice(i + 1);
        if (!line.trim()) continue;
        const m = JSON.parse(line);
        this.msgs.push(m);
        this.waiters = this.waiters.filter(w => { if (w.pred(m)) { w.res(m); return false; } return true; });
      }
    });
    this.p.stderr.on('data', d => { this.stderr += d; });
  }
  write(m) { this.p.stdin.write(JSON.stringify(m) + '\n'); }
  wait(pred, ms = 5000) {
    const hit = this.msgs.find(pred);
    if (hit) return Promise.resolve(hit);
    return new Promise((res, rej) => {
      const w = { pred, res };
      this.waiters.push(w);
      setTimeout(() => { this.waiters = this.waiters.filter(x => x !== w); rej(new Error('wait timeout')); }, ms);
    });
  }
  async request(method, params, ms) {
    const id = this.nextId++;
    this.write({ jsonrpc: '2.0', id, method, params });
    return this.wait(m => m.id === id && m.method === undefined, ms);
  }
  async init() {
    const r = await this.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
    this.write({ jsonrpc: '2.0', method: 'notifications/initialized' });
    return r;
  }
  close() { this.p.stdin.end(); return new Promise(r => this.p.once('exit', r)); }
}

(async () => {
  // ---------- 场景 1：C4D 在线（SSE）
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'c4db-'));
    const mock = await startMock();
    const c = new Client(makeEnv(tmp, mockAccess));
    const init = await c.init();
    ok(init.result && init.result.serverInfo.name.includes('mock'), '在线握手透传 serverInfo');
    ok(init.result.capabilities.tools.listChanged === true, '握手声明 listChanged');
    const list = await c.request('tools/list', {});
    const names = list.result.tools.map(t => t.name);
    ok(names.includes('exec_python') && names.includes('c4d_bridge_status'), 'tools/list 含 C4D 工具和桥状态工具', names.join(','));
    ok(fs.existsSync(path.join(tmp, 'Local', 'local-c4d-bridge', 'tools-cache.json')), '工具列表写入缓存');
    const call = await c.request('tools/call', { name: 'exec_python', arguments: { code: 'print("你好，C4D")' } });
    ok(call.result && call.result.structuredContent.echo === 'print("你好，C4D")', '中文代码往返不乱码');
    ok(c.msgs.some(m => m.method === 'notifications/progress'), '进度通知被转发');
    // 并发：慢调用期间 ping 不被堵住
    const slowP = c.request('tools/call', { name: 'slow', arguments: {} });
    const t0 = Date.now();
    await c.request('ping', {});
    ok(Date.now() - t0 < 1000, '慢调用期间 ping 不被堵', (Date.now() - t0) + 'ms');
    const slow = await slowP;
    ok(slow.result.content[0].text === 'slow done', '慢调用正常返回');
    const st = await c.request('tools/call', { name: 'c4d_bridge_status', arguments: {} });
    ok(/现在能否连上：能/.test(st.result.content[0].text) && /已找到/.test(st.result.content[0].text) && !st.result.content[0].text.includes(tmp), '状态工具：连得上、找到了 2026 的 token');

    // ---------- 场景 2：C4D 重启（旧会话失效）→ 自动重握手
    await stopMock(mock);
    const mock2 = await startMock();
    const call2 = await c.request('tools/call', { name: 'exec_python', arguments: { code: 'x=1' } });
    ok(call2.result && call2.result.structuredContent.echo === 'x=1', 'C4D 重启后自动重新握手并重试成功');

    // ---------- 场景 3：C4D 关掉 → 友好报错；再打开 → 自动恢复
    await stopMock(mock2);
    const call3 = await c.request('tools/call', { name: 'exec_python', arguments: { code: 'y=2' } });
    ok(call3.error && /连不上 Cinema 4D/.test(call3.error.message), 'C4D 关着时返回中文提示', call3.error && call3.error.message.slice(0, 40));
    const ping3 = await c.request('ping', {});
    ok(ping3.result !== undefined, 'C4D 关着时 ping 仍回应（服务不被判坏）');
    const mock3 = await startMock();
    await sleep(6000);
    const call4 = await c.request('tools/call', { name: 'exec_python', arguments: { code: 'z=3' } });
    ok(call4.result && call4.result.structuredContent.echo === 'z=3', 'C4D 再打开后恢复');
    await c.close();
    await stopMock(mock3);
  }

  // ---------- 场景 4：Claude 启动时 C4D 没开 → 离线握手 + 缓存工具；C4D 上线发 list_changed
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'c4db-'));
    const env = makeEnv(tmp, mockAccess);
    // 先放一份缓存
    fs.mkdirSync(path.join(tmp, 'Local', 'local-c4d-bridge'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'Local', 'local-c4d-bridge', 'tools-cache.json'), JSON.stringify({ savedAt: 'x', result: { tools: [{ name: 'exec_python', description: 'cached', inputSchema: { type: 'object' } }] } }));
    const c = new Client(env);
    const init = await c.init();
    ok(init.result && init.result.serverInfo.name === 'cinema4d-bridge', 'C4D 未开：离线握手成功');
    const list = await c.request('tools/list', {});
    ok(list.result.tools.some(t => t.description === 'cached') && list.result.tools.some(t => t.name === 'c4d_bridge_status'), 'C4D 未开：返回缓存工具 + 状态工具');
    const st = await c.request('tools/call', { name: 'c4d_bridge_status', arguments: {} });
    ok(/现在能否连上：不能/.test(st.result.content[0].text), '状态工具报告连不上');
    const mock = await startMock();
    const changed = await c.wait(m => m.method === 'notifications/tools/list_changed', 8000).catch(() => null);
    ok(!!changed, 'C4D 上线后发出 tools/list_changed');
    const call = await c.request('tools/call', { name: 'exec_python', arguments: { code: 'a=1' } });
    ok(call.result && call.result.structuredContent.echo === 'a=1', '上线后调用成功');
    await c.close();
    await stopMock(mock);
  }

  // ---------- 场景 5：token 不对 → 明确提示；JSON 回包模式
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'c4db-'));
    const mock = await startMock(mockAccess, 'json');
    const c = new Client(makeEnv(tmp, randomUUID()));
    await c.init();
    const st = await c.request('tools/call', { name: 'c4d_bridge_status', arguments: {} });
    ok(/token 被 C4D 拒绝/.test(st.result.content[0].text), 'token 错：状态工具给出提示');
    await c.close();
    // 换成正确 token，JSON 模式
    const c2 = new Client(makeEnv(fs.mkdtempSync(path.join(os.tmpdir(), 'c4db-')), mockAccess));
    await c2.init();
    const call = await c2.request('tools/call', { name: 'exec_python', arguments: { code: '中文=1' } });
    ok(call.result && call.result.structuredContent.echo === '中文=1', 'JSON 回包模式也能用');
    await c2.close();
    await stopMock(mock);
  }

  console.log(failures ? `\n${failures} 项失败` : '\n全部通过');
  process.exit(failures ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
