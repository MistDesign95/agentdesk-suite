export const identityText = x => typeof x === 'string' && !/^gAAAA/.test(x) ? x.replace(/\s+/g, ' ').trim().slice(0, 120) : '';
export const specificIdentity = x => { const s = identityText(x); return s && !/^(?:Codex|DSH|Claude(?: Code)?|agent|default|worker|子代理|子会话|执行人|执行代理)(?:执行|审核)?$/i.test(s) ? s : ''; };
export function taskIdentity(name) {
  const s = identityText(name), key = s.replace(/^(?:w|v)\d+_/i, '');
  const names = { visual_precheck: '视觉预检', independent_recheck: '独立复审', independent_specialist: '独立专业复审', method_rebuild: '方法对比与重建', reduce_cage: '控制笼精简', psd_reference: 'PSD参考对齐', executor: '工作包执行' };
  return names[key] || s;
}
export function liveIdentity(c) {
  return specificIdentity(c.身份) || (c.身份来源 === '审核回执作者' && /^(?:DSH|Codex|Claude(?: Code)?)审核$/.test(c.身份 || '') ? `${c.身份}（具体专业未记录）` : '') || (c.角色 === '中台' ? '项目调度中台' : '') || taskIdentity(c.任务名) || (c.角色 === '台账自检' ? '台账流程自检' : c.角色 === '到货整理' ? '素材整理规划' : /^审核/.test(c.角色 || '') ? '版本审核（具体身份未记录）' : c.子 ? '子代理（身份未记录）' : '会话（身份未记录）');
}
