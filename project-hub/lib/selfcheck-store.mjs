import fs from 'node:fs';
import path from 'node:path';
import { TOOL_DIR } from './store.mjs';

export const scopes = ['台账自检', '专家自检', '调配专家'];
export const abilities = ['需求理解', '专家建立与管理', '专家调配'];
export const auditRoot = () => process.env.HUB_AUDIT_DIR || path.join(TOOL_DIR, '.local', '自检');
export function scopeDir(scope) {
  if (!scopes.includes(scope)) throw new Error('未知自检范围');
  return path.join(auditRoot(), scope);
}
export const coordinatorDir = scope => scope === '台账自检' ? path.join(auditRoot(), '调度') : path.join(scopeDir(scope), '调度');
export function readStrict(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return fallback; throw e; }
}
export function entries(dir, regex) {
  try { return fs.readdirSync(dir).filter(n => regex.test(n)).sort(); }
  catch (e) { if (e.code === 'ENOENT') return []; throw e; }
}
export function batches(scope) {
  const dir = scopeDir(scope);
  return entries(dir, /^B[\w-]+\.json$/).map(n => readStrict(path.join(dir,n))).reverse();
}
export function dispatchProfile() {
  return readStrict(path.join(scopeDir('调配专家'), '档案.json'), { 修订: 1, 能力: {
    需求理解: ['从用户原话确认交付物、边界与验收证据。'],
    专家建立与管理: ['核对已有专家、专业缺口、复用条件与建档授权。'],
    专家调配: ['按任务、依赖和权限选人，跟踪交回结果与后续反馈。'],
  }, 历史: [] });
}
export function dispatchGuidance() {
  const p = dispatchProfile();
  return ['台账归属：调配专家 r' + p.修订, ...abilities.map(k => k + '：' + p.能力[k].join('；'))].join('\n');
}
