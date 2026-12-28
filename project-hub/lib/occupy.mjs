import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { globalStateDir, openProject } from './store.mjs';
import { writeJSON, withLock, now, parseTime } from './util.mjs';
import { isUser, SOFTWARE } from './schema.mjs';

const file = () => path.join(globalStateDir(), '占用.json');
const lock = () => path.join(globalStateDir(), 'lock-占用');
export const STALE_MS = 2 * 3600 * 1000;
function norm(sw) {
  const hit = SOFTWARE.find(x => x.toLowerCase() === String(sw || '').trim().toLowerCase());
  if (!hit) throw new Error('软件名用：' + SOFTWARE.join(' / '));
  return hit;
}
function records() {
  try { return JSON.parse(fs.readFileSync(file(), 'utf8').replace(/^\uFEFF/, '')); }
  catch (e) { if (e.code === 'ENOENT') return {}; throw new Error('无法读取软件占用记录：' + e.message); }
}
export function whoUses() {
  const out = records();
  for (const row of Object.values(out)) row.stale = Date.now() - parseTime(row.since) > STALE_MS;
  return out;
}

export function withProjectIdle(p, change) {
  return withLock(lock(), () => {
    const name = p.name.toLowerCase();
    const root = path.resolve(p.root).toLowerCase();
    for (const [software, row] of Object.entries(whoUses())) {
      if (!row.project || row.project.toLowerCase() === name || path.resolve(row.project).toLowerCase() === root)
        throw blocked(software, row);
    }
    return change();
  });
}

function realTarget(full) {
  try { return fs.realpathSync.native(full); }
  catch (e) {
    if (e.code !== 'ENOENT' || path.dirname(full) === full) throw e;
    return path.join(realTarget(path.dirname(full)), path.basename(full));
  }
}
function targetFor(value, project, kind) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('请给出明确的写入路径');
  if (process.platform === 'win32' && (/^[a-z]:(?![\\/])/i.test(value) || /^(?:\\\\[.?]\\|[\\/](?![\\/]))/.test(value) ||
      value.replace(/^[a-z]:/i, '').split(/[\\/]/).some(s => s !== '.' && s !== '..' && (/[. ]$/.test(s) || /[<>:"|?*\x00-\x1f]/.test(s)))))
    throw new Error('请使用普通的绝对路径或项目相对路径');
  const full = path.isAbsolute(value) ? path.resolve(value) : path.resolve(project ? openProject(project).root : process.cwd(), value);
  const target = realTarget(full);
  if (kind === 'file' && path.extname(target).toLowerCase() !== '.spine') throw new Error('--文件 要填 .spine 工程；其他导出请用 --目录');
  let st;
  try { st = fs.statSync(target, { bigint: true }); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  if (st && !(kind === 'file' ? st.isFile() : st.isDirectory())) throw new Error('目标类型不符：' + target);
  return { target, targetKind: kind, ...(st?.isFile() && st.ino ? { fileId: String(st.dev) + ':' + String(st.ino) } : {}) };
}
function covers(scope, candidate) {
  const rel = path.relative(scope.target, candidate);
  return !rel || (scope.targetKind === 'dir' && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}
function blocked(label, row) {
  const e = new Error(label + ' 正被「' + row.by + '」使用（' + row.since + (row.project ? '，' + row.project : '') +
    (row.target ? '，' + row.target : '') + '）。' + (isUser(row.by) ? '用户在用：先问用户。' : '请等原占用释放。'));
  e.code = 'OCCUPIED';
  return e;
}

export const BRIDGE = ['AE'];
const BRIDGE_MODES = ['桥', '经桥', 'bridge'];
const bridgeKey = (sw, id) => sw + '/bridge/' + id;
const bridgeRows = (d, sw) => Object.entries(d).filter(([k, r]) => r.mode === 'bridge' && k.startsWith(sw + '/bridge/'));
function occupyBridge(sw, by, { project, note }) {
  const session = process.env.CODEX_THREAD_ID || '';
  return withLock(lock(), () => {
    const d = records(), cur = d[sw];
    if (cur && isUser(cur.by) && !isUser(by) && !(Date.now() - parseTime(cur.since) > STALE_MS)) throw blocked(sw, cur);

    const mine = bridgeRows(d, sw).find(([, r]) => r.by === by && (!r.session || !session || r.session === session));
    if (mine) return { ...mine[1], others: bridgeRows(d, sw).filter(([k]) => k !== mine[0]).map(([, r]) => r.by) };
    const id = randomUUID();
    const row = { by, since: now(), project, note, mode: 'bridge', id, ...(session ? { session } : {}) };
    d[bridgeKey(sw, id)] = row;
    writeJSON(file(), d);
    return { ...row, others: bridgeRows(d, sw).filter(([k]) => k !== bridgeKey(sw, id)).map(([, r]) => r.by) };
  });
}

export function occupy(sw, by, { project = '', note = '', force = false, mode, file: projectFile, directory } = {}) {
  sw = norm(sw);
  if (BRIDGE_MODES.includes(mode)) {
    if (!BRIDGE.includes(sw)) throw new Error('--方式 桥 只适用于经桥投递的软件：' + BRIDGE.join(' / '));
    if (projectFile || directory) throw new Error('经桥占用不登记写入目标');
    return occupyBridge(sw, by, { project, note });
  }
  const cli = ['命令行','后台命令行','cli'].includes(mode);
  if (mode && !cli && !['编辑器','editor'].includes(mode)) throw new Error('--方式 只支持 编辑器、命令行（Spine）或 桥（' + BRIDGE.join(' / ') + '）');
  if (sw !== 'Spine' && (mode || projectFile || directory)) throw new Error('按写入目标占用只适用于 Spine');
  if (projectFile && directory) throw new Error('一次占用只登记一个 --文件 或 --目录');
  if (cli && !projectFile && !directory) throw new Error('Spine 命令行需要 --文件 或 --目录');
  if (directory && !cli) throw new Error('--目录 需配 --方式 命令行');
  const session = process.env.CODEX_THREAD_ID || '';
  return withLock(lock(), () => {
    const d = records(), cur = d[sw];
    const otherSession = sw === 'Spine' && cur?.session && session && session !== cur.session;
    if (!cli && cur && (cur.by !== by || otherSession) && !force && !isUser(by) && !(Date.now() - parseTime(cur.since) > STALE_MS))
      throw blocked(sw, cur);
    let scope = {};
    if (projectFile || directory) scope = targetFor(projectFile || directory, project, projectFile ? 'file' : 'dir');
    else if (projectFile === undefined && sw === 'Spine' && cur?.target && cur.by === by && !otherSession)
      scope = { target: cur.target, targetKind: cur.targetKind, ...(cur.fileId && { fileId: cur.fileId }) };
    if (scope.target) for (const [key, row] of Object.entries(d)) {
      if (!row.target || (key === sw && !cli)) continue;
      if (covers(row, scope.target) || covers(scope, row.target) || (row.fileId && row.fileId === scope.fileId))
        throw blocked(row.mode === 'cli' ? 'Spine 后台命令行' : 'Spine 编辑器', row);
    }
    const id = cli ? randomUUID() : '';
    const row = { by, since: now(), project, note };
    if (sw === 'Spine') Object.assign(row, { mode: cli ? 'cli' : 'editor', ...scope }, cli ? { id } : {}, session ? { session } : {});
    d[cli ? 'Spine/cli/' + id : sw] = row;
    writeJSON(file(), d);

    return isUser(by) && BRIDGE.includes(sw) ? { ...row, others: bridgeRows(d, sw).map(([, r]) => r.by) } : row;
  });
}

export function release(sw, by, { id, force = false } = {}) {
  sw = norm(sw);
  if (id !== undefined && ((sw !== 'Spine' && !BRIDGE.includes(sw)) || typeof id !== 'string' || !/^[a-f\d-]{36}$/i.test(id)))
    throw new Error(sw === 'Spine' ? '无效的 Spine 命令行锁号' : '无效的锁号');
  return withLock(lock(), () => {
    const d = records();
    const mayRelease = row => isUser(by) || (force && Date.now() - parseTime(row.since) > STALE_MS) ||
      (row.by === by && !(row.session && process.env.CODEX_THREAD_ID && row.session !== process.env.CODEX_THREAD_ID));
    let keys;
    if (id) keys = [sw === 'Spine' && d['Spine/cli/' + id] ? 'Spine/cli/' + id : bridgeKey(sw, id)].filter(k => d[k]);
    else if (d[sw] && (d[sw].by === by || isUser(by) || force)) keys = [sw];

    else {
      keys = BRIDGE.includes(sw) ? bridgeRows(d, sw).filter(([, r]) => r.by === by).map(([k]) => k) : [];
      if (!keys.length && d[sw]) keys = [sw];
    }
    if (!keys.length) return false;
    for (const k of keys) if (!mayRelease(d[k]))
      throw new Error(sw + ' 由「' + d[k].by + '」的会话占用，请由原会话或用户释放' + (Date.now() - parseTime(d[k].since) > STALE_MS ? '（已超过 2 小时，确认没人在用可加 --force 清掉）' : ''));
    for (const k of keys) delete d[k];
    writeJSON(file(), d);
    return true;
  });
}
export function writerFor(occ, sw, full) {
  if (BRIDGE.includes(sw)) {
    if (occ[sw]) return occ[sw];

    const rows = Object.entries(occ).filter(([k, r]) => r.mode === 'bridge' && k.startsWith(sw + '/bridge/')).map(([, r]) => r);
    if (!rows.length) return undefined;
    const since = rows.map(r => r.since).sort((a, b) => parseTime(a) - parseTime(b))[0];
    return { by: rows.map(r => r.by).join('、') + '（经桥）', since, mode: 'bridge', stale: rows.every(r => r.stale) };
  }
  if (sw !== 'Spine') return occ[sw];
  if (!Object.values(occ).some(row => row.target)) return occ.Spine;
  const target = realTarget(path.resolve(full));
  return Object.values(occ).find(row => row.target && covers(row, target)) || (occ.Spine?.target ? null : occ.Spine);
}
