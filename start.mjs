import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.dirname(fileURLToPath(import.meta.url));
const opts = new Set(process.argv.slice(2));
if (Number(process.versions.node.split('.')[0]) < 24) {
  console.error('请使用 Node.js 24 或更高版本。');
  process.exit(1);
}
if ([...opts].some(option => !['--board','--quota'].includes(option))) {
  console.error('node start.mjs [--board] [--quota]');
  process.exit(2);
}
const startBoard = opts.has('--board');
if (startBoard && !['board.js','board.css'].every(x => existsSync(path.join(root, 'project-hub', 'app', x)))) {
  console.error('请先运行 npm --prefix project-hub ci 和 npm --prefix project-hub run build');
  process.exit(1);
}
const services = ['agent-desk'];
if (startBoard) services.push('project-hub');
if (opts.has('--quota')) services.push('quota-board');
const children = new Set();
let stopping = false;
function stop(code) {
  if (stopping) return;
  stopping = true;
  process.exitCode = code;
  for (const child of children) if (child.exitCode === null) child.kill('SIGTERM');
}
for (const signal of ['SIGINT','SIGTERM']) process.on(signal, () => stop(0));
for (const name of services) {
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: path.join(root, name), stdio: 'inherit', windowsHide: true
  });
  children.add(child);
  child.on('error', error => { console.error(name, error.message); stop(1); });
  child.on('exit', (code, signal) => {
    children.delete(child);
    if (signal === 'SIGINT' || signal === 'SIGTERM') return stop(0);
    if (!stopping) console.log(name + ' 已退出');
    stop(code ?? 1);
  });
}
