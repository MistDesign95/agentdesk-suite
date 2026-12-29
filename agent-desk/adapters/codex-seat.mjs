// 通用 Codex 席位适配器。常规提醒验证会话后仅入队。新会话先关闭临时写入进程，再入队并唤起桌面。
// Windows 自动发现只接受 OpenAI 签名的桌面 CLI。指定其他平台的二进制或本地测试脚本时必须提供可信绝对路径。
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const THIS_FILE = fileURLToPath(import.meta.url);
const DESK_CLI = fileURLToPath(new URL('../desk.mjs', import.meta.url));

export const UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
export const SEAT_RE = /^S[0-9]+\/[a-z][a-z0-9_-]{1,23}$/;
export const TASK_RE = /^T[0-9]+$/;

export class DispatchError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.exitCode = exitCode;
  }
}

// 失败原因会回写到 Desk，不能把子进程完整命令、请求数据或环境凭据写进记录。
function safeDetail(input) {
  let text = String(input || '').trim().split(/\r?\n/).find(line => line.trim() && !line.startsWith('WARNING:')) || '';
  for (const [name, value] of Object.entries(process.env)) {
    if (value && /(?:SECRET|TOKEN|API_KEY|PASSWORD|AUTHORIZATION)$/i.test(name))
      text = text.split(value).join('[REDACTED]');
  }
  return text.replace(/\bBearer\s+\S+/gi, 'Bearer [REDACTED]')
    .replace(/((?:token|authorization|password|api[_-]?key|secret)["']?\s*[:=]\s*)["']?[^\s"',}]+["']?/gi, '$1[REDACTED]')
    .trim().slice(0, 240);
}

function childEnv() {
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (/^ANTIGRAVITY_|^AGENT_DESK_TOKEN$/i.test(name)) delete env[name];
  }
  return env;
}

export function commandError(error) {
  if (error?.code === 'ENOENT') return '找不到 Codex CLI';
  if (error?.code === 'EACCES' || error?.code === 'EPERM') return '当前用户无法启动 Codex CLI';
  return safeDetail(error?.stderr) || 'Codex CLI 没有返回原因';
}

export function assertUuid(id, label = '会话 UUID') {
  const s = String(id || '').trim().toLowerCase();
  if (!UUID_RE.test(s)) throw new DispatchError(`${label}格式无效`, 2);
  return s;
}

// 缓存已验证签名的桌面版 codex.exe（5 分钟）
let cachedBin = { path: '', at: 0 };

function verifyOpenAiSignature(binary) {
  if (process.platform !== 'win32') return true;
  if (!process.env.SystemRoot) return false;
  const ps = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = "$env:PSModulePath=$PSHOME+'/Modules'; $s=Get-AuthenticodeSignature -LiteralPath $env:DESK_CODEX_CANDIDATE; if($s.Status -eq 'Valid' -and $s.SignerCertificate.Subject -match '^CN=.?OpenAI (OpCo|LLC)'){exit 0};exit 1";
  const r = spawnSync(ps, ['-NoProfile', '-NonInteractive', '-Command', script], {
    windowsHide: true, shell: false, encoding: 'utf8', timeout: 10000,
    env: { ...childEnv(), DESK_CODEX_CANDIDATE: binary },
  });
  return r.status === 0;
}

export function findCodexBinary({ overrideBin = '' } = {}) {
  const explicit = String(overrideBin || process.env.AGENT_DESK_CODEX_BIN || process.env.CODEX_APP_RUNTIME_CLI_PATH || '').trim();
  if (explicit) {
    if (!path.isAbsolute(explicit)) throw new DispatchError('请用绝对路径指定 Codex CLI');
    const abs = path.resolve(explicit);
    if (!fs.existsSync(abs) || !fs.lstatSync(abs).isFile()) {
      throw new DispatchError('指定的 Codex CLI 不存在：' + abs, 1);
    }
    // 仅对明确指定的本地模拟脚本使用 Node 解释器，自动发现不加载脚本。
    if (process.platform === 'win32' && !/\.(?:mjs|cjs|js)$/i.test(abs)) {
      if (cachedBin.path !== abs || Date.now() - cachedBin.at >= 300000) {
        if (!verifyOpenAiSignature(abs)) throw new DispatchError('指定的 Codex CLI 未通过 OpenAI 签名校验');
        cachedBin = { path: abs, at: Date.now() };
      }
    }
    return abs;
  }
  if (process.platform !== 'win32') throw new DispatchError('请设置 AGENT_DESK_CODEX_BIN 为本机可信 CLI 的绝对路径');
  if (cachedBin.path && Date.now() - cachedBin.at < 5 * 60000 && fs.existsSync(cachedBin.path)) {
    return cachedBin.path;
  }
  const base = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'OpenAI', 'Codex', 'bin');
  if (!fs.existsSync(base)) throw new DispatchError('找不到 Codex 桌面版二进制目录：' + base, 1);
  const candidates = [];
  for (const e of fs.readdirSync(base, { withFileTypes: true })) {
    if (!e.isDirectory() || !/^[0-9a-f]{16}$/i.test(e.name)) continue;
    const binary = path.join(base, e.name, 'codex.exe');
    try {
      if (!fs.lstatSync(binary).isFile()) continue;
      candidates.push({ binary, mtime: fs.statSync(binary).mtimeMs });
    } catch { /* 跳过不可读项 */ }
  }
  for (const { binary } of candidates.sort((a, b) => b.mtime - a.mtime)) {
    if (!verifyOpenAiSignature(binary)) continue;
    cachedBin = { path: binary, at: Date.now() };
    return binary;
  }
  throw new DispatchError('未找到通过 OpenAI 签名校验的桌面版 codex.exe', 1);
}

/** 构造启动 codexBin 的参数（支持 .mjs/.js mock CLI 供隔离自检，不经过 shell） */
function spawnSpec(codexBin, args) {
  if (/\.(?:mjs|cjs|js)$/i.test(codexBin)) return [process.execPath, [codexBin, ...args]];
  return [codexBin, args];
}

function killTreeSync(pid) {
  if (!pid) return;
  try {
    if (process.platform === 'win32') spawnSync(path.join(process.env.SystemRoot, 'System32', 'taskkill.exe'), ['/T', '/F', '/PID', String(pid)], { windowsHide: true, timeout: 4000 });
    else process.kill(pid, 'SIGKILL');
  } catch { /* 已退出 */ }
}

/**
 * 短生命周期 app-server 会话：保证退出前等待子进程完全结束，释放 SQLite/writer lock。
 */
export async function withAppServer(codexBin, fn, { timeoutMs = 20000, clientName = 'agent_desk_codex_seat' } = {}) {
  const [exe, argv] = spawnSpec(codexBin, ['app-server', '--listen', 'stdio://']);
  const proc = spawn(exe, argv, { env: childEnv(), shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const rl = readline.createInterface({ input: proc.stdout });
  let seq = 0;
  let stderr = '';
  const pending = new Map();
  let exited = false;
  let exitCode = null;
  let forcedKill = false;
  const exitPromise = new Promise(resolve => {
    proc.once('exit', code => { exited = true; exitCode = code; resolve(); });
    proc.once('error', () => { exited = true; resolve(); });
  });
  proc.stderr.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(0, 4000); });
  const rejectAll = err => {
    for (const { reject, timer } of pending.values()) { clearTimeout(timer); reject(err); }
    pending.clear();
  };
  proc.stdin.on('error', err => rejectAll(new DispatchError(commandError(err))));
  proc.once('error', err => rejectAll(new DispatchError(commandError(err))));
  proc.once('exit', code => {
    if (pending.size) rejectAll(new DispatchError('Codex app-server 提前退出（' + code + '）：' + commandError({ stderr })));
  });
  rl.on('line', line => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg.id === undefined || !pending.has(msg.id)) return;
    const { resolve, reject, timer } = pending.get(msg.id);
    pending.delete(msg.id);
    clearTimeout(timer);
    if (msg.error) {
      const e = new DispatchError(safeDetail(msg.error.message) || 'Codex RPC 失败');
      e.rpcCode = msg.error.code;
      reject(e);
    } else resolve(msg.result);
  });
  const send = obj => {
    if (exited || !proc.stdin.writable) throw new DispatchError('Codex app-server 已关闭');
    proc.stdin.write(JSON.stringify(obj) + '\n');
  };
  const req = (method, params = {}, ms = timeoutMs) => new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => { pending.delete(id); reject(new DispatchError(`Codex ${method} 超时（${Math.round(ms / 1000)} 秒）`)); }, ms);
    pending.set(id, { resolve, reject, timer });
    try { send({ id, method, params }); } catch (e) { clearTimeout(timer); pending.delete(id); reject(e); }
  });
  let fnResult;
  let fnThrew = false;
  try {
    await req('initialize', {
      clientInfo: { name: clientName, title: 'Agent Desk Codex Seat', version: '1.0.0' },
      capabilities: { experimentalApi: true },
    }, timeoutMs);
    send({ method: 'initialized' });
    fnResult = await fn({ req, send });
  } catch (e) {
    fnThrew = true;
    throw e;
  } finally {
    rl.close();
    try { proc.stdin.end(); } catch { /* 已关 */ }
    // 先等 stdin EOF 触发优雅退出（确保 SQLite 刷盘与 writer lock 正常释放），超时再强杀
    if (!exited) {
      await Promise.race([exitPromise, new Promise(r => setTimeout(r, 1500).unref())]);
    }
    if (!exited) {
      forcedKill = true;
      try { proc.kill(); } catch { /* 已退 */ }
      await Promise.race([exitPromise, new Promise(r => setTimeout(r, 1500).unref())]);
    }
    if (!exited) {
      forcedKill = true;
      killTreeSync(proc.pid);
      await Promise.race([exitPromise, new Promise(r => setTimeout(r, 1500).unref())]);
    }
  }
  if (!exited || forcedKill) throw new DispatchError('Codex app-server 未正常关闭，已停止后续操作，请核对会话。', 3);
  if (!fnThrew && !forcedKill && exitCode !== null && exitCode !== 0) {
    throw new DispatchError(`Codex app-server 关闭时异常退出（退出码 ${exitCode}）：${commandError({ stderr })}`);
  }
  return fnResult;
}

export async function readCodexThread(threadId, { codexBin, timeoutMs = 15000 } = {}) {
  const id = assertUuid(threadId);
  const bin = findCodexBinary({ overrideBin: codexBin });
  return withAppServer(bin, async ({ req }) => {
    try {
      const res = await req('thread/read', { threadId: id, includeTurns: false }, timeoutMs);
      const t = res?.thread;
      if (!t || String(t.id || '').toLowerCase() !== id) return { exists: false, reason: '返回会话编号不匹配' };
      return { exists: true, archived: !!t.archived, ephemeral: !!t.ephemeral, thread: t };
    } catch (e) {
      const msg = String(e.message || '');
      if (/not found|no thread|does not exist|no such/i.test(msg)) return { exists: false, reason: msg };
      throw e;
    }
  }, { timeoutMs });
}

export const CODEX_MODEL_PRESETS = [
  { id: 'gpt-6.3-astra', displayName: 'GPT-6.3-Astra', isDefault: true, defaultReasoningEffort: 'medium', supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'] },
  { id: 'gpt-6.2-astra', displayName: 'GPT-6.2-Astra', isDefault: false, defaultReasoningEffort: 'low', supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
  { id: 'gpt-6.2-sol', displayName: 'GPT-6.2-Sol', isDefault: false, defaultReasoningEffort: 'low', supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
  { id: 'gpt-6.1-terra', displayName: 'GPT-6.1 Terra', isDefault: false, defaultReasoningEffort: 'low', supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
  { id: 'gpt-6.1-sol', displayName: 'GPT-6.1-Sol', isDefault: false, defaultReasoningEffort: 'low', supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
  { id: 'gpt-6-astra', displayName: 'GPT-6-Astra', isDefault: false, defaultReasoningEffort: 'medium', supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
  { id: 'gpt-6-sol', displayName: 'GPT-6-Sol', isDefault: false, defaultReasoningEffort: 'medium', supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
  { id: 'gpt-6-luna', displayName: 'GPT-6-Luna', isDefault: false, defaultReasoningEffort: 'medium', supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { id: 'gpt-5.6-luna', displayName: 'GPT-5.6-Luna', isDefault: false, defaultReasoningEffort: 'medium', supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
];

let _modelsCache = { ts: 0, models: null, source: 'preset' };

/** 读取本机 Codex 可用模型及每个模型支持的思考强度（带 5 分钟缓存，隔离测试或无二进制时安全回退预设） */
export async function listCodexModels({ codexBin, timeoutMs = 10000, forceRefresh = false } = {}) {
  const nowTs = Date.now();
  if (!forceRefresh && _modelsCache.models && nowTs - _modelsCache.ts < 300000) {
    return { models: _modelsCache.models, source: _modelsCache.source };
  }
  if (!codexBin && !process.env.AGENT_DESK_CODEX_BIN && process.env.AGENT_DESK_CODEX_LIFECYCLE === '0') {
    return { models: CODEX_MODEL_PRESETS, source: 'preset' };
  }
  try {
    const bin = findCodexBinary({ overrideBin: codexBin });
    const data = await withAppServer(bin, async ({ req }) => {
      const res = await req('model/list', {}, timeoutMs);
      return Array.isArray(res?.data) ? res.data : [];
    }, { timeoutMs });
    const list = data.map(m => ({
      id: String(m.id || m.model || '').trim(),
      displayName: String(m.displayName || m.id || m.model || '').trim(),
      isDefault: !!m.isDefault,
      defaultReasoningEffort: String(m.defaultReasoningEffort || 'medium'),
      supportedReasoningEfforts: Array.isArray(m.supportedReasoningEfforts)
        ? m.supportedReasoningEfforts.map(x => String(typeof x === 'string' ? x : (x?.reasoningEffort || ''))).filter(Boolean)
        : ['low', 'medium', 'high', 'xhigh'],
    })).filter(m => m.id);
    if (list.length) {
      _modelsCache = { ts: nowTs, models: list, source: 'live' };
      return { models: list, source: 'live' };
    }
  } catch { /* 回退静态预设，不阻断拉人界面 */ }
  return { models: CODEX_MODEL_PRESETS, source: 'preset' };
}

/** 仅执行建窗 + 命名，并等待临时 app-server 完全退出释放写锁（供服务端先落库再入队拉起） */
export async function createCodexThreadOnly({ codexBin, cwd, title = '', developerInstructions = '', model = '', reasoningEffort = '', sandbox = 'workspace-write', timeoutMs = 30000 } = {}) {
  const bin = findCodexBinary({ overrideBin: codexBin });
  if (!['workspace-write', 'read-only'].includes(sandbox)) throw new DispatchError('请使用 workspace-write 或 read-only 沙箱', 2);
  const absCwd = path.resolve(String(cwd || process.cwd()));
  fs.mkdirSync(absCwd, { recursive: true });
  const cleanModel = String(model || '').trim();
  const cleanEffort = String(reasoningEffort || '').trim();
  return withAppServer(bin, async ({ req }) => {
    const started = await req('thread/start', {
      cwd: absCwd,
      sandbox,
      ...(developerInstructions ? { developerInstructions } : {}),
      ...(cleanModel ? { model: cleanModel } : {}),
      ...(cleanEffort ? { config: { model_reasoning_effort: cleanEffort } } : {}),
    }, timeoutMs);
    const thread = started?.thread;
    const threadId = assertUuid(thread?.id, '新会话 UUID');
    if (thread?.ephemeral) throw new DispatchError('新建的 Codex 会话为临时会话（ephemeral），无法持久绑定');
    if (title) {
      await req('thread/name/set', { threadId, name: String(title).trim() }, timeoutMs);
    }
    return {
      threadId,
      cwd: absCwd,
      title: String(title || '').trim(),
      openLink: `codex://threads/${threadId}`,
      model: String(started?.model || cleanModel || ''),
      reasoningEffort: String(started?.reasoningEffort || cleanEffort || ''),
    };
  }, { timeoutMs });
}

export async function queueCodexMessage(threadId, message, { codexBin, timeoutMs = 24000 } = {}) {
  const id = assertUuid(threadId);
  const bin = findCodexBinary({ overrideBin: codexBin });
  const [exe, argv] = spawnSpec(bin, ['queue', '--thread', id, '--message', String(message || '')]);
  let stdout;
  try {
    ({ stdout } = await run(exe, argv, { env: childEnv(), shell: false, windowsHide: true, timeout: timeoutMs, encoding: 'utf8' }));
  } catch (error) {
    if (error.killed || error.signal || error.code === 'ETIMEDOUT') {
      throw new DispatchError('Codex 投递结果未知，请查原单状态再尝试。', 3);
    }
    throw new DispatchError('Codex 拒绝投递：' + commandError(error));
  }
  const receipt = String(stdout || '').match(/(?:^|\n)Queued message ([a-z0-9_-]+) for thread ([a-f0-9-]+)\.\s*$/i);
  if (!receipt || receipt[2].toLowerCase() !== id) {
    throw new DispatchError('Codex 没有返回当前会话的入队回执，投递结果未知。', 3);
  }
  return { receiptId: receipt[1], threadId: id };
}

/** 严格校验纯 UUID 后触发 codex://threads/wake/<UUID>，仅用于 0 轮新会话首次桌面接管；禁用拉起时诚实返回 null */
export function launchCodexWakeUri(threadId, { launcher = null } = {}) {
  const id = assertUuid(threadId);
  const uri = `codex://threads/wake/${id}`;
  if (typeof launcher === 'function') { launcher(uri, id); return uri; }
  if (process.env.AGENT_DESK_NO_URI_LAUNCH === '1') return null;
  if (process.platform === 'win32') {
    if (!process.env.SystemRoot) return null;
    const cmdExe = path.join(process.env.SystemRoot, 'System32', 'cmd.exe');
    const result = spawnSync(cmdExe, ['/d', '/c', 'start', '', uri], { env: childEnv(), stdio: 'ignore', timeout: 5000, windowsHide: true, shell: false });
    if (result.status !== 0) return null;
    return uri;
  }
  return null;
}

/** 完整 4 步建新窗：app-server 建+命名 → 等退出 → queue → codex://threads/wake/<UUID> */
export async function createCodexThread({ codexBin, cwd, title = '', developerInstructions = '', model = '', reasoningEffort = '', sandbox = 'workspace-write', wakeMessage = '', launchUri = true, uriLauncher = null, timeoutMs = 30000 } = {}) {
  const created = await createCodexThreadOnly({ codexBin, cwd, title, developerInstructions, model, reasoningEffort, sandbox, timeoutMs });
  let queued = false, receiptId = null, uri = null;
  if (wakeMessage) {
    const q = await queueCodexMessage(created.threadId, wakeMessage, { codexBin, timeoutMs });
    queued = true; receiptId = q.receiptId;
    if (launchUri) uri = launchCodexWakeUri(created.threadId, { launcher: uriLauncher });
  }
  return { ...created, queued, receiptId, uriLaunched: !!uri, wakeUri: uri };
}

export async function renameCodexThread(threadId, name, { codexBin, timeoutMs = 15000 } = {}) {
  const id = assertUuid(threadId);
  const bin = findCodexBinary({ overrideBin: codexBin });
  const cleanName = String(name || '').trim();
  if (!cleanName) throw new DispatchError('会话标题不能为空', 2);
  await withAppServer(bin, async ({ req }) => {
    await req('thread/name/set', { threadId: id, name: cleanName }, timeoutMs);
  }, { timeoutMs });
  return { threadId: id, name: cleanName };
}

/** 尽力归档旧会话：桌面端正占锁时返回 { archived: false, locked: true }，不阻断接班 */
export async function archiveCodexThread(threadId, { codexBin, timeoutMs = 15000 } = {}) {
  const id = assertUuid(threadId);
  const bin = findCodexBinary({ overrideBin: codexBin });
  return withAppServer(bin, async ({ req }) => {
    try {
      await req('thread/archive', { threadId: id }, timeoutMs);
      return { threadId: id, archived: true, locked: false };
    } catch (e) {
      const msg = String(e.message || '');
      const locked = /active writer|locked|busy/i.test(msg);
      return { threadId: id, archived: false, locked, reason: msg };
    }
  }, { timeoutMs });
}

/**
 * 读取 rollout JSONL 最新单轮 last_token_usage.input_tokens（绝不误用 state_5.sqlite 累计 tokens_used）。
 * 返回 { found, inputTokens, totalTokens, contextWindow, rolloutPath, cwd }
 */
export function readLatestTurnInputTokens(threadId, { codexHome = '', stateDbPath = '' } = {}) {
  const id = assertUuid(threadId);
  const home = codexHome || process.env.AGENT_DESK_CODEX_HOME || process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const dbPath = stateDbPath || path.join(home, 'state_5.sqlite');
  let rolloutPath = '', cwd = '';
  if (fs.existsSync(dbPath)) {
    let db;
    try {
      const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
      db = new DatabaseSync(dbPath, { readOnly: true });
      db.exec('PRAGMA busy_timeout=1500');
      const row = db.prepare('SELECT rollout_path, cwd FROM threads WHERE lower(id)=?').get(id);
      if (row) {
        rolloutPath = String(row.rollout_path || '').replace(/^\\\\\?\\/, '');
        cwd = String(row.cwd || '').replace(/^\\\\\?\\/, '');
      }
    } catch { /* 只读失败不阻断 */ }
    finally { try { db?.close(); } catch { /* 已关 */ } }
  }
  // 兜底：若 state_5 未登记或未指向文件，在 sessions/ 目录查找 *<id>.jsonl
  if (rolloutPath && !path.basename(rolloutPath).toLowerCase().endsWith(id + '.jsonl')) rolloutPath = '';
  if (!rolloutPath || !fs.existsSync(rolloutPath)) {
    const sessRoot = path.join(home, 'sessions');
    const stack = fs.existsSync(sessRoot) ? [sessRoot] : [];
    const suffix = `${id}.jsonl`;
    while (stack.length) {
      const dir = stack.pop();
      let ents = []; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
      for (const e of ents) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) stack.push(p);
        else if (e.isFile() && e.name.toLowerCase().endsWith(suffix)) { rolloutPath = p; stack.length = 0; break; }
      }
    }
  }
  if (!rolloutPath || !fs.existsSync(rolloutPath)) return { found: false, inputTokens: null, totalTokens: null, contextWindow: null, rolloutPath: '', cwd };
  // 仅在对应客户端目录读取末尾数据。不把会话正文复制到 Desk。遇到超大记录宁可放弃本次判断。
  let text = '', fd;
  const unknown = { found: false, inputTokens: null, totalTokens: null, contextWindow: null, rolloutPath, cwd };
  try {
    const abs = fs.realpathSync(rolloutPath);
    const rel = path.relative(fs.realpathSync(home), abs);
    if (path.isAbsolute(rel) || rel.startsWith('..') || !path.basename(abs).toLowerCase().endsWith(id + '.jsonl')) return unknown;
    fd = fs.openSync(abs, 'r');
    const size = fs.fstatSync(fd).size;
    const length = Math.min(size, 4 * 1024 * 1024);
    const buffer = Buffer.alloc(length);
    const n = fs.readSync(fd, buffer, 0, length, size - length);
    if (n !== length) return unknown;
    const offset = length < size ? buffer.indexOf(10) + 1 : 0;
    if (!offset && length < size) return unknown;
    text = buffer.toString('utf8', offset);
  } catch { return unknown; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
  const lines = text.split(/\r?\n/);
  let seenComplete = false;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    const pType = obj?.payload?.type || '';
    // 严格限定在最新一轮内部：遇到本轮起点、本轮中止或上一轮结束标记即停，绝不越界取旧轮次的 token 数
    if (obj?.type === 'turn_context' || pType === 'task_started' || pType === 'turn_started' || pType === 'turn_aborted') {
      break;
    }
    if (pType === 'task_complete') {
      if (seenComplete) break;
      seenComplete = true;
      continue;
    }
    const info = obj?.payload?.info || obj?.info;
    const last = info?.last_token_usage;
    if (last && Number.isSafeInteger(last.input_tokens) && last.input_tokens >= 0) {
      return {
        found: true,
        inputTokens: last.input_tokens,
        totalTokens: typeof last.total_tokens === 'number' ? last.total_tokens : null,
        contextWindow: typeof info?.model_context_window === 'number' ? info.model_context_window : null,
        rolloutPath,
        cwd,
      };
    }
  }
  return { found: false, inputTokens: null, totalTokens: null, contextWindow: null, rolloutPath, cwd };
}

/** 常规唤醒：先 thread/read 验活，再纯 codex queue 静默投递（绝不触发 codex://） */
export async function wakeCodexSeat(seat, task, threadId, { codexBin, deskCli = DESK_CLI } = {}) {
  if (!SEAT_RE.test(seat || '') || !TASK_RE.test(task || '')) {
    throw new DispatchError('参数无效。需要席位、派活号和会话 UUID。', 2);
  }
  const id = assertUuid(threadId);
  const bin = findCodexBinary({ overrideBin: codexBin });
  const info = await readCodexThread(id, { codexBin: bin });
  if (!info.exists || info.ephemeral) throw new DispatchError('Codex 会话不存在或无法持久绑定' + (info.reason ? '：' + info.reason : ''));
  if (info.archived) throw new DispatchError('Codex 会话已归档，请先重建或接班新会话');
  const command = 'node "' + deskCli + '"';
  const message = 'Agent Desk 投递提醒。席位 ' + seat + '，派活 ' + task + '。请先运行 '
    + command + ' resume ' + seat + '。仅当这张单仍是 queued 或 delivered，才运行 '
    + command + ' task ' + task + ' --seat ' + seat + ' 领取原单，按派活原文处理并用 desk reply 回群。'
    + ' 处理完可结束回合，由 Agent Desk 派活唤起。';
  const q = await queueCodexMessage(id, message, { codexBin: bin });
  return { ...q, message: `Codex 已接受通知 ${q.receiptId}，等待 ${task} 领单。` };
}

// ---------- CLI 入口 ----------
async function cliMain(argv) {
  const getOpt = (flag) => { const i = argv.indexOf(flag); return i >= 0 ? argv[i + 1] : ''; };
  const binArg = getOpt('--codex-bin');
  if (argv[0] === '--check') {
    const bin = findCodexBinary({ overrideBin: binArg });
    const [exe, qArgs] = spawnSpec(bin, ['queue', '--help']);
    const help = execFileSync(exe, qArgs, { env: childEnv(), windowsHide: true, shell: false, encoding: 'utf8', timeout: 10000 });
    if (!help.includes('--thread') || !help.includes('--message')) throw new DispatchError('queue 命令缺少 --thread / --message');
    console.log('Codex queue 参数已核对。', bin);
    return;
  }
  const sub = argv[0];
  if (sub === 'models') {
    const res = await listCodexModels({ codexBin: binArg, forceRefresh: argv.includes('--refresh') });
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  if (sub === 'create') {
    const seat = getOpt('--seat');
    const cwd = getOpt('--cwd') || process.cwd();
    const title = getOpt('--title');
    const message = getOpt('--message');
    const model = getOpt('--model');
    const reasoningEffort = getOpt('--effort');
    const instructions = getOpt('--instructions') || (seat ? `你是 Agent Desk 席位 ${seat} 的专属 Codex 会话，仅处理该席位派活，严禁操作其他席位。` : '');
    const launchUri = !argv.includes('--no-uri');
    const res = await createCodexThread({ codexBin: binArg, cwd, title, developerInstructions: instructions, model, reasoningEffort, wakeMessage: message, launchUri });
    console.log(JSON.stringify(res));
    return;
  }
  if (sub === 'rename') {
    const res = await renameCodexThread(argv[1], getOpt('--title'), { codexBin: binArg });
    console.log(JSON.stringify(res));
    return;
  }
  if (sub === 'archive') {
    const res = await archiveCodexThread(argv[1], { codexBin: binArg });
    console.log(JSON.stringify(res));
    return;
  }
  if (sub === 'tokens') {
    const res = readLatestTurnInputTokens(argv[1]);
    console.log(JSON.stringify(res));
    return;
  }
  // 默认 / wake 子命令：兼容 <seat> <task> <uuid> [--codex-bin <abs>]
  const args = sub === 'wake' ? argv.slice(1) : argv;
  const [seat, task, session] = args;
  const res = await wakeCodexSeat(seat, task, session, { codexBin: binArg });
  console.log(res.message);
}

if (process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === path.resolve(THIS_FILE).toLowerCase()) {
  cliMain(process.argv.slice(2)).catch(err => {
    console.error(err instanceof DispatchError ? safeDetail(err.message) : commandError(err));
    process.exitCode = err.exitCode || 1;
  });
}
