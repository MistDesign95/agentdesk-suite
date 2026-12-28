import path from 'node:path';
import { readProjectCard, collabRoot } from './store.mjs';
import { isUser } from './schema.mjs';

export const HQ_STEPS = ['拆包', '专家', '派活', '返工', '收尾'];
const DEFAULT_STEPS = HQ_STEPS.filter(step => step !== '收尾');
export const HQ_STEP_NOTE = {
  拆包: '把需求拆成工作包、写合同（要做、完成标准、依赖）',
  专家: '选择专家，或为本项目建立必要的试用档案；不含修改共享档案、状态或工具权限',
  派活: '匹配普通子代理或专家，写明依据，把工作包交给执行会话',
  返工: '审核没过的项交回执行人再改',
  收尾: '一个包的项都过了，标完成、接着派后面的',
};
const A = v => Array.isArray(v) ? v : v ? [v] : [];
export function hqInfo(p) {
  let f = {}; try { f = readProjectCard(p).fields; } catch {}
  return { 中台: f.中台 || '', 开始: f.中台开始 || '', 默认执行: f.默认执行 || 'Codex', 专家: A(f.专家), 放权: f.中台 ? [...DEFAULT_STEPS] : [] };
}

export function assertReviewAuthor(p, who) {
  const hq = String(hqInfo(p).中台 || '').trim().toLowerCase();
  if (hq && String(who || '').trim().toLowerCase() === hq) {
    throw new Error('中台没有审核权：即使成果明显错误或不可用，也不能自行写检查结论。交给独立审核/复审专家；中台只能用 review-import 原文代录。');
  }
}
export function trialAuthority(p, by) {
  if (!p) throw new Error('登记中台建立本项目试用专家时须指定 -p 项目；其他情况请取得用户同意');
  const rel = path.relative(collabRoot(), p.root);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('试用建档的授权项目必须在当前协作根内');
  const card = readProjectCard(p);
  if (['已完成', '已归档'].includes(card.fields.状态)) throw new Error('授权项目已完成或已归档，不能自动新建专家');
  const info = hqInfo(p);
  if (!info.中台 || String(by).trim().toLowerCase() !== info.中台.trim().toLowerCase()) throw new Error('只有该项目登记的中台可直接建立本项目试用专家');
  return { 项目: p.root, 中台: info.中台, 权限: '专家', 范围: '本项目新建试用档案' };
}

export function guardHqClose(p, by, consent) {
  if (isUser(by) || String(consent || '').trim()) return;
  const hq = String(hqInfo(p).中台 || '').trim().toLowerCase();
  if (hq && hq === String(by).trim().toLowerCase())
    throw new Error('工作包收尾需用户明确同意，请运行 hub done 并带 --用户同意 "原话"');
}
