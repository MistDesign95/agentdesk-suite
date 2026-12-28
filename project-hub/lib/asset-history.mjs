import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { logEvent } from './history.mjs';
import { withProjectIdle } from './occupy.mjs';
import { ensureDir, exists, insideDir, now, rel, safeRel, withLock, writeJSON } from './util.mjs';
import { isUser } from './schema.mjs';

export const assetHistoryFile = p => path.join(p.hub, '历史', '素材.json');
const index = assetHistoryFile;
export function readAssetHistory(p) {
  try { return JSON.parse(fs.readFileSync(index(p), 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return { 素材: {}, 更新: [] }; throw e; }
}

export function localAssetPath(p, name) {
  const base = fs.realpathSync(p.root);
  const file = safeRel(p.root, name, { self: false });
  for (let cursor = file; ; cursor = path.dirname(cursor)) {
    if (cursor === p.root) break;
    let meta;
    try { meta = fs.lstatSync(cursor); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (meta && (meta.isSymbolicLink() || !insideDir(base, fs.realpathSync(cursor)))) throw new Error(`路径包含链接或超出项目：${name}`);
  }
  return file;
}

export function assetFingerprint(file) {
  const h = createHash('sha256');
  const buffer = Buffer.alloc(1024 * 1024);
  const fd = fs.openSync(file, 'r');
  try { for (let n; (n = fs.readSync(fd, buffer, 0, buffer.length, null)); ) h.update(buffer.subarray(0, n)); }
  finally { fs.closeSync(fd); }
  return h.digest('hex');
}

const lockAssets = (p, change) => withLock(path.join(p.state, '素材更新.lock'), change);
const assetOf = (doc, name) => Object.entries(doc.素材).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1];
export const lockedAsset = (p, name) => !!assetOf(readAssetHistory(p), name)?.锁定;
const entry = (db, name) => assetOf(db, name) || (db.素材[name] = { 版本: [], 锁定: false });
const idFor = asset => asset.版本.reduce((max, row) => Math.max(max, row.版本), 1) + 1;
const historyName = (name, revision, suffix = '') => {
  const f = path.posix.parse(name);
  return `_hub/历史/素材/${f.dir}/${f.name}@素材${revision}${suffix}${f.ext}`;
};

export function setAssetLock(p, name, value, by) {
  if (!isUser(by)) throw new Error('锁定素材版本由用户设置');
  return lockAssets(p, () => {
    if (!fs.statSync(localAssetPath(p, name)).isFile()) throw new Error('请选择项目素材文件');
    if (name.startsWith('_hub/') || name.startsWith('_临时存储/')) throw new Error('请选择已入库的素材');
    const db = readAssetHistory(p); const asset = entry(db, name);
    asset.锁定 = value; writeJSON(index(p), db);
    return { 路径: name, 锁定: value };
  });
}

function preserve(p, target, name, version, expected) {
  const backup = historyName(name, version, `-${randomUUID().slice(0, 8)}`);
  const dest = localAssetPath(p, backup);
  ensureDir(path.dirname(dest));
  fs.copyFileSync(target, dest, fs.constants.COPYFILE_EXCL);
  if (assetFingerprint(dest) !== expected) throw new Error('旧版指纹核对失败，保留原素材');
  return backup;
}

function currentVersion(asset, targetDigest) {
  return asset.版本.find(row => row.版本 === asset.当前 && row.指纹 === targetDigest);
}

function assertAvailable(target) {
  if (process.platform !== 'win32') return;
  const script = 'try { $f = [IO.File]::Open($env:HUB_ASSET_CHECK_PATH, [IO.FileMode]::Open, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None); $f.Dispose() } catch { exit 1 }';
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    env: { ...process.env, HUB_ASSET_CHECK_PATH: target }, windowsHide: true, timeout: 6000,
  });
  if (r.error) throw new Error('无法核对素材占用，请在临时存储区确认');
  if (r.status !== 0) throw new Error(`${path.basename(target)} 正被占用或无法写入，请确认后再更新`);
}

export function replaceAsset(p, name, source, proof, by, { restore = false } = {}) {
  return lockAssets(p, () => withProjectIdle(p, () => {
    const db = readAssetHistory(p); const asset = entry(db, name);
    const target = localAssetPath(p, name);
    if (asset.锁定 && !restore) throw new Error(`${name} 已锁定，请把新版放在旁边`);
    if (asset.待核对) throw new Error(`${name} 有中断的更新，请核对历史与文件后再处理`);
    assertAvailable(target);
    const old = assetFingerprint(target);
    const fresh = assetFingerprint(source);
    if (fresh === old) return null;
    let previous = currentVersion(asset, old);
    if (!previous) {
      previous = { 版本: asset.版本.length ? idFor(asset) : 1, 指纹: old, 时间: now(), 来源: { 路径: name } };
      asset.版本.push(previous);
    }
    previous.历史 = preserve(p, target, name, previous.版本, old);
    const next = { 版本: idFor(asset), 指纹: fresh, 时间: now(), 来源: proof };
    asset.当前 = previous.版本;
    asset.待核对 = { ...next, 上版: previous.版本 };
    writeJSON(index(p), db);
    if (assetFingerprint(target) !== old || assetFingerprint(source) !== fresh) throw new Error(`${name} 的源文件或旧版发生变化，保留原位`);
    fs.renameSync(source, target);
    if (assetFingerprint(target) !== fresh) throw new Error(`${name} 更新后指纹不符，请核对已保存的旧版`);
    const row = { ...next, id: randomUUID(), stamp: Date.now(), 上版: previous.版本, 路径: name, 文本: `素材 ${path.basename(name)} 更新到第 ${next.版本} 版（旧版可恢复）`, 类型: '素材更新' };
    asset.版本.push(next); asset.当前 = next.版本; delete asset.待核对;
    db.更新.push(row); writeJSON(index(p), db);
    logEvent(p, { 动作: '素材更新', 素材: name, 版: next.版本, 来源: proof, by });
    return row;
  }));
}

export function restoreAsset(p, name, version, by) {
  if (!isUser(by)) throw new Error('恢复素材版本由用户操作');
  const db = readAssetHistory(p);
  const previous = assetOf(db, name)?.版本.find(row => row.版本 === Number(version));
  if (!previous?.历史) throw new Error(`找不到 ${name} 的第 ${version} 版存档`);
  const source = localAssetPath(p, previous.历史);
  if (assetFingerprint(source) !== previous.指纹) throw new Error('历史文件指纹与记录不符');
  const target = localAssetPath(p, name);
  const stage = path.join(path.dirname(target), `.${randomUUID()}.tmp`);
  fs.copyFileSync(source, stage, fs.constants.COPYFILE_EXCL);
  try { return replaceAsset(p, name, stage, { 恢复自: Number(version), 路径: previous.历史 }, by, { restore: true }); }
  finally { if (exists(stage)) fs.unlinkSync(stage); }
}

export function noteLockedUpdate(p, name, placed, proof) {
  return lockAssets(p, () => {
    const db = readAssetHistory(p); const asset = entry(db, name);
    const next = { 版本: idFor(asset), 路径: placed, 指纹: assetFingerprint(localAssetPath(p, placed)), 时间: now(), 来源: proof };
    asset.版本.push(next);
    const row = { ...next, id: randomUUID(), stamp: Date.now(), 原路径: name, 文本: `素材 ${path.basename(name)} 已锁定，新版放在 ${placed}`, 类型: '素材更新' };
    db.更新.push(row); writeJSON(index(p), db);
    return row;
  });
}

export function assetEvents(p) {
  return readAssetHistory(p).更新;
}

export function recordAssetQuestion(p, batch, reason) {
  return lockAssets(p, () => {
    const db = readAssetHistory(p);
    const prior = db.更新.find(e => e.类型 === '素材待处理' && e.到货 === batch && e.原因 === reason);
    if (prior) return prior;
    const row = { id: randomUUID(), stamp: Date.now(), 时间: now(), 类型: '素材待处理', 到货: batch, 原因: reason,
      文本: `到货 ${batch} 暂停：${reason}。执行席核对方案，无法归类时在交活回复说明。` };
    db.更新.push(row); writeJSON(index(p), db); return row;
  });
}

export function assetView(p) {
  return Object.entries(readAssetHistory(p).素材).map(([路径, asset]) => ({ 路径, ...asset }));
}
