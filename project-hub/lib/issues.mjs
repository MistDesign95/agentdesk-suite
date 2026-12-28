import fs from 'node:fs';
import path from 'node:path';
import { TOOL_DIR } from './store.mjs';
import { parseCard, serializeCard, setSection, appendToSection } from './fm.mjs';
import { now, ensureDir, readText, writeAtomic, withLock, idCompare } from './util.mjs';

const DIR = () => process.env.HUB_ISSUES_DIR || path.join(TOOL_DIR, '.local', '问题');
const STATUSES = ['待修', '在修', '已修', '不修'];

export function listIssues() {
  let fsx = []; try { fsx = fs.readdirSync(DIR()).filter(f => /^P\d+\.md$/.test(f)); } catch {}
  return fsx.map(f => ({ id: f.slice(0, -3), ...parseCard(readText(path.join(DIR(), f), '')) }))
    .sort((a, b) => idCompare(a.id, b.id));
}

export function newIssue(text, by, { project = '', 截图 = '' } = {}) {
  if (!by) throw new Error('要写明是谁（--by …）');
  ensureDir(DIR());
  return withLock(path.join(DIR(), '.lock'), () => {
    let n = 1; for (const i of listIssues()) n = Math.max(n, +i.id.slice(1) + 1);
    const id = `P${String(n).padStart(3, '0')}`;
    const title = String(text).split(/\n/)[0].slice(0, 40);
    const f = { id, 标题: title, 状态: '待修', 报告人: by, 认领: '', 项目: project, 时间: now(), 验证: '' };
    let body = setSection('', '现象', String(text), { before: null });
    if (截图) body = setSection(body, '截图', 截图, { before: null });
    body = setSection(body, '修复记录', `- ${now()} ${by} 报告`, { before: null });
    fs.writeFileSync(path.join(DIR(), `${id}.md`), serializeCard(f, body, Object.keys(f)), { encoding: 'utf8', flag: 'wx' });
    return id;
  });
}

export function updateIssue(id, { 状态, 认领, 验证, note }, by) {
  const file = path.join(DIR(), `${id}.md`);
  const t = readText(file, null); if (t == null) throw new Error(`没有问题 ${id}`);
  const c = parseCard(t);
  if (状态 && !STATUSES.includes(状态)) throw new Error(`状态只能是：${STATUSES.join(' / ')}`);
  if (认领 && c.fields.认领 && c.fields.认领 !== 认领 && c.fields.状态 === '在修') throw new Error(`${id} 已被「${c.fields.认领}」认领在修。同一时间只允许一个 agent 改工具。`);
  if (状态 === '已修' && !(验证 || c.fields.验证)) throw new Error('标"已修"必须写明怎么验证的（--验证 "跑了 selftest 全过；在样板项目上复现不再出现"）');
  let body = c.body;
  if (状态) c.fields.状态 = 状态;
  if (认领 !== undefined) c.fields.认领 = 认领;
  if (验证) c.fields.验证 = 验证;
  body = appendToSection(body, '修复记录', `- ${now()} ${by} ${[状态 && '状态→' + 状态, 认领 && '认领', 验证 && '验证：' + 验证, note].filter(Boolean).join('；')}`);
  writeAtomic(file, serializeCard(c.fields, body, c.order));
  return c.fields;
}
