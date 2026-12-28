import fs from 'node:fs';

import path from 'node:path';

import { TOOL_DIR, tryReadCard } from './store.mjs';

import { readJSON, parseTime } from './util.mjs';

const norm = p => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

const list = (dir, re) => { try { return fs.readdirSync(dir).filter(x => re.test(x)).sort(); } catch { return []; } };

const stamp = t => typeof t === 'number' ? t : parseTime(t) || 0;

export function sessionLinks(p, sessions = []) {

  const links = new Map();

  const put = (sid, task) => {

    if (typeof sid !== 'string' || !sid.trim()) return;

    const tasks = links.get(sid) || [];

    const prev = tasks.find(x => x.类型 === task.类型 && x.关联 === task.关联);

    if (prev) { const names = [...new Set([...(prev.身份 || []), ...(task.身份 || [])])], verdicts = [...new Set([...prev.结论, ...task.结论])]; if (task.时间 >= prev.时间) Object.assign(prev, task); prev.身份 = names; prev.结论 = verdicts; }

    else tasks.push(task);

    links.set(sid, tasks);

  };

  const coordinator = readJSON(path.join(p.hub, '速审', '会话.json'), {});

  if (norm(coordinator.项目根) === norm(p.root) && coordinator.会话) put(coordinator.会话, { 类型: '项目速审', 身份: ['项目速审调度员'], 关联: '项目速审', 工作包: '', 常驻: true, 状态: coordinator.状态, 完成: false, 时间: stamp(coordinator.更新), 结论: [], 依据: '_hub/速审/会话.json', 说明: '常驻派发、收回原文；具体审核由独立子代理完成' });

  const checks = path.join(p.hub, '检查');

  for (const name of list(checks, /^V\d+\.json$/)) {

    const vid = name.slice(0, -5), version = tryReadCard(p, vid);

    for (const x of readJSON(path.join(checks, name), {}).items || []) {

      if (x.方式 !== '审核' || !['通过', '不通过', '无法判定'].includes(x.结论) || !x.导入?.会话 || !x.导入?.原文) continue;

      put(x.导入.会话, { 父会话: x.导入.调度会话 || '', 类型: '版本审核', 身份: [x.by].filter(Boolean), 关联: vid, 工作包: version?.fields.工作包 || x.工作包 || '', 完成: true, 时间: stamp(x.时间), 结论: [x.结论].filter(Boolean), 依据: `_hub/检查/${name}`, 说明: '审核结果已交回；不代表用户验收' });

    }

  }

  const intake = path.join(p.hub, '到货');

  for (const name of list(intake, /^J\d+-自动\.json$/)) {

    const x = readJSON(path.join(intake, name), {});

    put(x.审核会话, { 父会话: x.调度会话 || '', 类型: '到货整理', 身份: ['素材整理规划'], 关联: name.split('-')[0], 工作包: '', 完成: !!x.调度任务 || x.状态 === '已入库', 时间: stamp(x.更新), 结论: [x.状态].filter(Boolean), 依据: `_hub/到货/${name}`, 说明: x.状态 === '等用户回答' ? '用途问题交中台转问' : x.状态 || '' });

  }

  const addCoordinator = (dir, type, role, identity, projectScoped) => {
    const state = readJSON(path.join(dir, '会话.json'), {});
    const jobs = list(dir, /^T[\w-]+\.json$/).map(name => ({ name, job: readJSON(path.join(dir, name), {}) })).filter(x => norm(x.job.项目根) === norm(p.root));
    if (state.会话 && (projectScoped || jobs.length)) put(state.会话, { 类型: type, 角色: role, 身份: [identity], 关联: type, 工作包: '', 常驻: true, 状态: state.状态, 完成: false, 时间: stamp(state.更新), 结论: [], 依据: path.join(dir, '会话.json'), 说明: '常驻派发，结果由子代理原文交回' });
    for (const { name, job } of jobs) put(job.子会话, { 父会话: job.父会话, 类型: job.类型, 身份: [job.子角色], 关联: job.关联 || job.id, 工作包: '', 完成: job.状态 === '已交回', 时间: stamp(job.结束 || job.开始), 结论: [job.状态], 依据: path.join(dir, name), 说明: job.状态 === '已交回' ? '本轮子代理已交回；用户用途回答与痛点处理另行跟踪' : job.错误 || job.状态 });
  };
  addCoordinator(path.join(intake, '调度'), '工程到货', '到货调度', '工程到货调度员', true);

  const aliases = new Map();

  for (const c of sessions) if (c.会话路径) { const ids = aliases.get(c.会话路径) || new Set(); ids.add(c.id); aliases.set(c.会话路径, ids); }

  for (const [alias, ids] of aliases) if (ids.size === 1 && links.has(alias)) {

    const id = [...ids][0]; for (const task of links.get(alias)) put(id, { ...task, 身份: [...(task.身份 || [])], 结论: [...task.结论] });

  }

  return links;

}

export const registeredCoordinator = (links, sid) => (links.get(sid) || []).some(x => x.常驻);

export const receiptCurrent = (c, tasks, running = false) => !running && tasks.some(x => x.时间 > 0 && c.最后 <= x.时间 + 90_000);

export function linkSession(c, links, p, { running = false } = {}) {

  let tasks = links.get(c.id) || [];

  if (!tasks.length) {

    const taskVersion = /review|recheck|precheck|independent_specialist/.test(c.任务名 || '') ? String(c.任务名).match(/^(v\d{3,})_/i)?.[1]?.toUpperCase() : '';

    const vid = String(c.角色 || '').match(/^审核\s*(V\d+)/)?.[1] || taskVersion;

    if (vid) tasks = [{ 类型: '版本审核', 关联: vid, 工作包: tryReadCard(p, vid)?.fields.工作包 || c.工作包 || '', 完成: false, 时间: 0, 结论: [], 依据: taskVersion ? `会话任务名：${c.任务名}` : '会话中的审核任务', 说明: '尚未找到导入回执' }];

  }

  const permanent = tasks.find(x => x.常驻);

  if (permanent) return { ...c, 身份: permanent.身份?.[0] || '项目速审调度员', 身份来源: '常驻调度登记', 角色: permanent.角色 || '速审调度', 工作包: '', 状态: running ? '在干活' : permanent.状态 === '待处理' || permanent.状态 === '初始化待核对' ? '待中台接续' : '待命', 关联任务: tasks, 一次性: false, 任务完成: false };

  const namedWork = String(c.任务名 || '').match(/^(w\d{3,})_/i)?.[1]?.toUpperCase();

  const taskWork = namedWork && tryReadCard(p, namedWork) ? namedWork : '';

  const current = receiptCurrent(c, tasks, running);

  const work = [...new Set(tasks.map(x => x.工作包).filter(Boolean))];

  const task = [...tasks].sort((a, b) => b.时间 - a.时间)[0];

  const done = current && tasks.every(x => x.完成);

  const role = c.角色 === '中台' ? c.角色 : task && (current || !c.角色) ? task.类型 === '版本审核' ? `审核 ${task.关联}` : task.类型 : c.角色;

  const status = done ? '已完成' : c.状态 === '等你回话' ? (c.子 || /^审核|台账自检|到货整理/.test(role || '') || tasks.length ? '待中台接续' : '本轮结束') : c.状态;

  const names = [...new Set((current ? tasks : !c.身份 && task ? [task] : []).flatMap(x => x.身份 || []))];

  const identity = c.角色 === '中台' ? '' : names.join(' / ') || c.身份;

  return { ...c, 父: c.父 || tasks.find(x => x.父会话)?.父会话 || '', 身份: identity, 身份来源: names.length && c.角色 !== '中台' ? '审核回执作者' : c.身份来源, 角色: role, 工作包: work.length === 1 && (current || !c.工作包) ? work[0] : c.工作包 || taskWork, 状态: status, 关联任务: tasks, 一次性: tasks.length > 0, 任务完成: done };

}
