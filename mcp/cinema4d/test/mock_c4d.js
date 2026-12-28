// 模拟 C4D 2026 原生 MCP：Streamable HTTP，Bearer 鉴权，会话号，SSE 回包（带进度通知）
'use strict';
const http = require('node:http');
const crypto = require('node:crypto');
const PORT = Number(process.argv[2] || 15556);
const TOKEN = process.argv[3];
if (!TOKEN) throw Error('Use the test runner.');
const MODE = process.argv[4] || 'sse'; // sse | json
const sessions = new Set();

const tools = [
  { name: 'ping', description: 'ping', inputSchema: { type: 'object' } },
  { name: 'exec_python', description: '执行 Python', inputSchema: { type: 'object', properties: { code: { type: 'string' } } } },
  { name: 'slow', description: 'slow', inputSchema: { type: 'object' } },
];

function reply(res, payloads, extraHeaders = {}) {
  if (MODE === 'json') {
    res.writeHead(200, Object.assign({ 'Content-Type': 'application/json' }, extraHeaders));
    return res.end(JSON.stringify(payloads[payloads.length - 1]));
  }
  res.writeHead(200, Object.assign({ 'Content-Type': 'text/event-stream' }, extraHeaders));
  let i = 0;
  const next = () => {
    if (i >= payloads.length) return res.end();
    res.write(`event: message\ndata: ${JSON.stringify(payloads[i++])}\n\n`);
    setTimeout(next, 20);
  };
  next();
}

http.createServer((req, res) => {
  if (req.url !== '/mcp') { res.writeHead(404); return res.end('no'); }
  if (req.headers.authorization !== 'Bearer ' + TOKEN) { res.writeHead(401); return res.end('bad token'); }
  if (req.method !== 'POST') { res.writeHead(405); return res.end(); }
  const chunks = [];
  req.on('data', c => chunks.push(c));
  req.on('end', () => {
    const msg = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const sid = req.headers['mcp-session-id'];
    if (msg.method === 'initialize') {
      const nsid = crypto.randomUUID();
      sessions.add(nsid);
      return reply(res, [{ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'Cinema 4D MCP (mock)', version: '2026.4' } } }], { 'Mcp-Session-Id': nsid });
    }
    if (!sid) { res.writeHead(400, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'Bad Request: No valid session ID provided' }, id: null })); }
    if (!sessions.has(sid)) { res.writeHead(404); return res.end('session not found'); }
    if (msg.id === undefined) { res.writeHead(202); return res.end(); }
    if (msg.method === 'tools/list') return reply(res, [{ jsonrpc: '2.0', id: msg.id, result: { tools } }]);
    if (msg.method === 'ping') return reply(res, [{ jsonrpc: '2.0', id: msg.id, result: {} }]);
    if (msg.method === 'tools/call') {
      const name = msg.params.name;
      if (name === 'exec_python') {
        const code = msg.params.arguments.code;
        return reply(res, [
          { jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: 1, progress: 50, total: 100, message: '进行中' } },
          { jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: '执行了：' + code }], structuredContent: { ok: true, echo: code } } },
        ]);
      }
      if (name === 'slow') { setTimeout(() => reply(res, [{ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'slow done' }] } }]), 1500); return; }
      return reply(res, [{ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'unknown tool ' + name } }]);
    }
    reply(res, [{ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'method not found' } }]);
  });
}).listen(PORT, '127.0.0.1', () => console.error('mock c4d listening ' + PORT + ' mode=' + MODE));
