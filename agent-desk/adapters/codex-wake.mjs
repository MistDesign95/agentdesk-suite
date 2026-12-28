import { execFile, spawn } from 'node:child_process';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const deskCli = fileURLToPath(new URL('../desk.mjs', import.meta.url));
const [seat, task, session, binaryFlag, binaryPath, ...rest] = process.argv.slice(2);
const executable = binaryPath || process.env.AGENT_DESK_CODEX_BIN || process.env.CODEX_APP_RUNTIME_CLI_PATH
  || (process.platform === 'win32' ? 'codex.exe' : 'codex');
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

class DispatchError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.exitCode = exitCode;
  }
}

function commandError(error) {
  if (error.code === 'ENOENT') return '找不到 Codex CLI';
  if (error.code === 'EACCES' || error.code === 'EPERM') return '当前用户无法启动 Codex CLI';
  return String(error.stderr || error.message || '').trim().split(/\r?\n/)
    .find(line => line.trim() && !line.startsWith('WARNING:'))?.trim().slice(0, 250) || 'Codex CLI 没有返回原因';
}

async function assertExistingSession(threadId) {
  const proc = spawn(executable, ['app-server', '--listen', 'stdio://'], {
    shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe']
  });
  const incoming = readline.createInterface({ input: proc.stdout });
  let stderr = '';
  proc.stderr.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(0, 4000); });
  const send = message => proc.stdin.write(JSON.stringify(message) + '\n');
  try {
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new DispatchError('无法在 15 秒内确认 Codex 会话')), 15000);
      proc.once('error', error => reject(new DispatchError(commandError(error))));
      proc.once('exit', () => reject(new DispatchError('Codex 会话检查失败：' + commandError({ stderr }))));
      proc.stdin.on('error', error => reject(new DispatchError(commandError(error))));
      incoming.on('line', line => {
        let event;
        try { event = JSON.parse(line); } catch { return; }
        if (event.id !== 1 && event.id !== 2) return;
        if (event.error) {
          const details = String(event.error.message || '无详细原因').split(/\r?\n/)[0].slice(0, 240);
          reject(new DispatchError('Codex 会话无法读取：' + details));
        } else if (event.id === 1) {
          send({ method: 'initialized' });
          send({ id: 2, method: 'thread/read', params: { threadId, includeTurns: false } });
        } else if (event.result?.thread?.id?.toLowerCase() === threadId && !event.result.thread.ephemeral) {
          resolve();
        } else {
          reject(new DispatchError('Codex 会话不存在或无法持久绑定'));
        }
      });
      proc.once('close', () => clearTimeout(timeout));
      send({ id: 1, method: 'initialize', params: {
        clientInfo: { name: 'agent_desk_codex_wake', title: 'Agent Desk Codex wake', version: '1.0.0' }
      } });
    });
  } finally {
    incoming.close();
    proc.stdin.end();
    if (proc.exitCode === null) proc.kill();
  }
}

try {
  if (!/^S[0-9]+\/[a-z0-9_-]+$/.test(seat || '') || !/^T[0-9]+$/.test(task || '')
      || !uuid.test(session || '') || rest.length
      || (binaryFlag && (binaryFlag !== '--codex-bin' || !path.isAbsolute(binaryPath || '')))) {
    throw new DispatchError('参数无效。需要席位、派活号和 Codex 会话 UUID，可用 --codex-bin 指定绝对路径。', 2);
  }
  const threadId = session.toLowerCase();
  await assertExistingSession(threadId);
  const command = 'node "' + deskCli + '"';
  const message = 'Agent Desk 投递提醒。席位 ' + seat + '，派活 ' + task + '。请先运行 '
    + command + ' resume ' + seat + '。仅当这张单仍是 queued 或 delivered，才运行 '
    + command + ' task ' + task + ' --seat ' + seat + ' 领取原单，按派活原文处理并用 desk reply 回群。'
    + ' 处理完可结束回合，由 Agent Desk 派活唤起。';
  let stdout;
  try {
    ({ stdout } = await run(executable, ['queue', '--thread', threadId, '--message', message], {
      shell: false, windowsHide: true, timeout: 24000, encoding: 'utf8'
    }));
  } catch (error) {
    if (error.killed || error.signal || error.code === 'ETIMEDOUT') {
      throw new DispatchError('Codex 投递结果未知，请查原单状态再尝试。', 3);
    }
    throw new DispatchError('Codex 拒绝投递：' + commandError(error));
  }
  const receipt = stdout.match(/(?:^|\n)Queued message ([a-z0-9_-]+) for thread ([a-f0-9-]+)\.\s*$/i);
  if (!receipt || receipt[2].toLowerCase() !== threadId) {
    throw new DispatchError('Codex 没有返回当前会话的入队回执，投递结果未知。', 3);
  }
  console.log('Codex 已接受通知 ' + receipt[1] + '，等待 ' + task + ' 领单。');
} catch (error) {
  console.error(error.message);
  process.exitCode = error.exitCode || 1;
}
