import { listCards, readCard, updateCard } from './store.mjs';
import { entrySlots, changeNote } from './entry.mjs';
import { afterVersionStatus } from './fold.mjs';
import { rollup } from './rollup.mjs';
import { USER, isUser } from './schema.mjs';
import { reconcileProduction } from './check.mjs';

export const VERDICTS = ['认可', '需修改'];
export function recordVerdict(p, vid, decision, { 原话 = '' } = {}, by) {
  if (!by) throw new Error('要写明是谁（--by …）');
  const id = String(vid || '').trim().toUpperCase();
  if (!VERDICTS.includes(decision)) throw new Error(`结论只能是：${VERDICTS.join(' / ')}`);
  const quote = String(原话 || '').replace(/\s+/g, ' ').trim();
  if (!isUser(by) && quote.length < 2) throw new Error('代记要带用户原话：--原话 "用户在聊天里说的那句"（不是你的转述）');
  const v = readCard(p, id);
  if (v.type !== 'V') throw new Error(`${id} 不是版本`);
  if (!isUser(by) && String(v.fields.执行人 || '').trim() === String(by).trim()) throw new Error(`${id} 是 ${by} 做的：自己的版本不能代记用户结论，交给中台`);
  const slot = entrySlots(listCards(p, { type: 'V' })).find(s => s.current?.id === id);
  if (!slot) throw new Error(`${id} 不是哪个成果现在等审的那一版（可能已被新版替代）：用户说的是哪一版，先 hub show 核对`);
  if (!['待你审阅', '需修改', '制作完成'].includes(slot.state)) throw new Error(`${id} 现在是「${slot.state}」，不用再记；用户改主意了请他在看板上改`);
  if (decision === '需修改' && slot.state === '需修改') return { id, state: '需修改', warnings: [], info: '已经是需修改' };
  const before = v.fields.状态;
  const head = decision === '认可' ? '成果审阅：认可' : changeNote;
  const note = isUser(by) ? head : `${head}（${by} 代记用户原话：「${quote.slice(0, 400)}」）`;
  const r = updateCard(p, id, { fields: decision === '认可' ? { 状态: '当前' } : {}, note, reviewSlot: { identity: slot.identity, state: slot.state } }, USER);
  if (decision === '认可') reconcileProduction(p, id);
  const after = decision === '认可' ? afterVersionStatus(p, id, before, USER) : null;
  rollup(p);
  return { id, state: decision === '认可' ? '已认可' : '需修改', warnings: [...r.warnings, ...(after?.warns || [])], 收起: after?.folded || [], 验收: after?.closed || [] };
}
