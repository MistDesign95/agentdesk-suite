import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const HOST = os.hostname();
export const LEGACY_MS = 30000;
const GUARD_MS = 10000;
const WAIT_MAX_AGE = 10 * 60e3;

function sleepSync(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }
export function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}
const newOwner = () => ({ pid: process.pid, host: HOST, nonce: crypto.randomUUID(), 时间: Date.now() });
function readOwner(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } }
function ageOf(p) { try { return Date.now() - fs.statSync(p).mtimeMs; } catch { return 0; } }

export function lockState(rec, age, { maxAge = Infinity } = {}) {
  if (!rec || !Number.isSafeInteger(rec.pid) || rec.pid <= 0) return age > LEGACY_MS ? 'stale' : 'incomplete';
  if (age > maxAge) return 'stale';
  if (rec.host && rec.host !== HOST) return 'busy';
  return pidAlive(rec.pid) ? 'busy' : 'stale';
}

function steal(target, ownerFile, seen) {
  const guard = target + '.steal';
  try { fs.mkdirSync(guard); }
  catch (e) { if (e.code !== 'EEXIST') throw e; if (ageOf(guard) > GUARD_MS) { try { fs.rmdirSync(guard); } catch {} } return false; }
  try {
    if (!fs.existsSync(target)) return false;
    const rec = readOwner(ownerFile);
    if ((rec?.nonce ?? null) !== (seen?.nonce ?? null)) return false;
    if (!seen?.nonce && ageOf(target) <= LEGACY_MS) return false;
    fs.rmSync(target, { recursive: true, force: true });
    return true;
  } finally { try { fs.rmdirSync(guard); } catch {} }
}

export function withLock(lockPath, fn, waitMs = 8000, { maxAge = WAIT_MAX_AGE } = {}) {
  const start = Date.now();
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const me = newOwner(); const of = path.join(lockPath, 'owner.json');
  for (;;) {
    try { fs.mkdirSync(lockPath); try { fs.writeFileSync(of, JSON.stringify(me)); } catch {} break; }
    catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const rec = readOwner(of);
      if (lockState(rec, ageOf(rec ? of : lockPath), { maxAge }) === 'stale' && steal(lockPath, of, rec)) continue;
      if (Date.now() - start > waitMs) throw new Error(`等不到锁：${lockPath}（可能有别的 agent 正在写，稍后重试）`);
      sleepSync(60);
    }
  }
  try { return fn(); }
  finally { if (readOwner(of)?.nonce === me.nonce) { try { fs.rmSync(lockPath, { recursive: true, force: true }); } catch {} } }
}

export function tryFileLock(file, extra = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const me = { ...extra, ...newOwner() };
  for (let i = 0; i < 3; i++) {
    try {
      fs.writeFileSync(file, JSON.stringify(me), { flag: 'wx' });
      return { release: () => { if (readOwner(file)?.nonce === me.nonce) { try { fs.unlinkSync(file); } catch {} } } };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const rec = readOwner(file); const st = lockState(rec, ageOf(file));
      if (st !== 'stale') return { busy: true, incomplete: st === 'incomplete', owner: rec };
      steal(file, file, rec);
    }
  }
  return { busy: true, incomplete: false, owner: readOwner(file) };
}
