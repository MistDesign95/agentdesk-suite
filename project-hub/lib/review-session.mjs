import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { readCard, readProjectCard, config } from './store.mjs';
import { writeJSON, ensureDir, now } from './util.mjs';
import { tryFileLock } from './lock.mjs';
import { reviewTask, reviewImport } from './hq.mjs';
import { callReviewer, finalOf, auditSettings } from './audit.mjs';
import { readDshSession, reviewerEvents, childFromEvents, childAnswer } from './dsh-native.mjs';
export { readDshSession, reviewerEvents, childFromEvents, childAnswer } from './dsh-native.mjs';

const ROLE = 'DSH速审审核员';
const SID = /^(?:session-)?[a-zA-Z0-9][a-zA-Z0-9_-]{5,99}$/;
const digest = s => crypto.createHash('sha256').update(s).digest('hex');
const dirOf = p => path.join(p.hub, '速审');
const stateFile = p => path.join(dirOf(p), '会话.json');
const readStrict = (file, initial) => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return initial; throw new Error(`速审记录无法读取，未覆盖：${file}（${e.message}）`); }
};
export function reviewSession(p) {
  const d = readStrict(stateFile(p), { 格式: 1, 项目根: p.root, 会话: '', 状态: '未建立' });
  if (d.格式 !== 1 || path.resolve(d.项目根 || '') !== path.resolve(p.root) || (d.会话 && !SID.test(d.会话))) throw new Error('速审会话记录与本项目不符或已损坏，未创建新会话');
  return d;
}
const saveState = (p, d) => writeJSON(stateFile(p), { ...d, 更新: Date.now() });

export function acquireReviewLock(p) {
  const r = tryFileLock(path.join(dirOf(p), '运行锁.json'));
  if (r.release) return r.release;
  if (r.incomplete) throw new Error('速审运行锁还没写完（或不完整，30 秒后视为残留），请稍后再送审；未另开会话');
  throw new Error('本项目的速审正在运行，请等结果返回后再送审；未另开会话');
}

function inputFor(p, vid) {
  const sheet = reviewTask(p, vid, { recipient: ROLE });
  const v = readCard(p, vid), f = v.fields;
  const files = [...new Set([].concat(f.文件 || [], f.存档 || [], f.小样 || [], f.预览 || []).filter(Boolean))].map(name => {
    try { const s = fs.statSync(path.resolve(p.root, name)); return [name, s.size, s.mtimeMs, s.ctimeMs]; } catch { return [name, 'missing']; }
  });
  return { sheet, work: f.工作包 || '', hash: digest(JSON.stringify({ sheet, files })) };
}
function dispatchTask(p, job, taskFile, correction = '') {
  return `# 项目速审调度｜项目「${p.name}」\n项目文件夹：${p.root}\n身份：项目速审调度员\n本项目仅复用你这一个父会话。你只派发、等待并收回结果，没有审核权，不读工程或审核单、不判断、不改写子代理结论。\n` +
    `仅可调用 subagent、list_agents、send_message、wait_agent；不要创建目标、运行命令、写文件或联系其他现有会话。子代理完成会自动通知你；不要把用户拉进审核会话。\n` +
    (correction ? `本次任务 ${job.id} 的审核子代理 ${job.子代理名 || job.子会话} 输出格式不合格：${correction}\n只用 send_message 请这个子代理按它收到的原始审核单补齐完整格式，不改变判断、不再取证、不创建新代理。等它结束后再结束本轮。\n`
      : `本次 ${job.id}，版本 ${job.版本}，工作包 ${job.工作包}。必须用原生 subagent 新建一名独立子代理，description 写“${ROLE} ${job.版本}”。不可复用历史子代理，也不可让子代理继承你以往的结论。\n给它以下原样指令：\n委派审核角色：${ROLE}\n任务编号：${job.id}\n只读审核单：${taskFile}\n先只读上述审核单，按其中的原始要求与固定产物完成独立速审，不看已有检查、执行人自评或父会话历史结论。不改工程、不写台账、不再委派、不向用户提问；缺少依据写无法判定。最多25次只读取证，超过100MB的二进制不扫描；需要数值的项优先用只读脚本验证。最终只输出审核单规定的 VERDICT / ITEM / SUMMARY 行，并原文交回父会话。\n`)
    + '父会话最后仅告知实际子代理编号及已交回/失败。台账会从子代理原始记录读取结论，你不要重写审核结果。';
}

export function runReview(p, vid, { by, timeoutMs = 16 * 60e3, 重审 = false, invoke = callReviewer, readSession = readDshSession } = {}) {
  if (!by) throw new Error('要写明送审人（--by 中台的名字）');
  if (['已完成', '已归档'].includes(readProjectCard(p).fields.状态)) throw new Error('已完成或已归档项目不自动送审');
  vid = String(vid || '').toUpperCase(); const input = inputFor(p, vid);
  const cfg = config().速审 || {}, endpoint = cfg.审核端 || auditSettings().审核端;
  if (!endpoint) throw new Error('尚未配置 DSH 审核端入口（沿用台账自检的审核端）');
  const release = acquireReviewLock(p); let state, job, jobFile, startupBlocked;
  try {
    state = reviewSession(p);
    if (state.状态 === '初始化待核对' && !state.会话) throw new Error('上次首次调用结果不明，请先核对原始运行记录；未重复创建父会话');
    const jobs = fs.readdirSync(dirOf(p)).filter(x => /^Q[\w-]+\.json$/.test(x)).map(x => readStrict(path.join(dirOf(p), x), null));
    const previous = jobs.findLast(x => x?.版本 === vid && x.输入 === input.hash && x.状态 === '已导入');
    if (previous && !重审) return { 重复: true, 任务: previous, 会话: state.会话 };
    if (!state.会话 && state.最近任务) throw new Error('已有速审创建记录但缺父会话编号，须先核对；未另开会话');
    job = { id: `Q${Date.now()}-${crypto.randomUUID().slice(0, 8)}`, 项目根: p.root, 版本: vid, 工作包: input.work, 角色: ROLE, 输入: input.hash, 开始: Date.now(), 时间: now(), by, 状态: '送审中', 父会话: state.会话 || '' };
    jobFile = path.join(dirOf(p), job.id + '.json'); writeJSON(jobFile, job);
    state = { ...state, 最近任务: job.id, 状态: state.会话 ? '送审中' : '初始化待核对' }; saveState(p, state);
    const taskFile = path.join(dirOf(p), `${job.id}-审核单.md`); fs.writeFileSync(taskFile, input.sheet, 'utf8');
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-review-'));
    let correction = '', lastSeq = -1;
    for (let attempt = 0; attempt < 3; attempt++) {
      const request = path.join(temp, `request-${attempt}.md`);
      fs.writeFileSync(request, dispatchTask(p, job, taskFile, correction), 'utf8');
      const args = ['-File', request, '-NoCharter', '-Json', '-TimeoutSec', String(Math.max(1, Math.floor(timeoutMs / 1000) - 30)), ...(state.会话 ? ['-Session', state.会话] : [])];
      const result = invoke(endpoint, args, timeoutMs);
      const events = reviewerEvents(result.out), final = finalOf(result.out);
      startupBlocked = result.startupBlocked && !state.会话 && !events.length;
      const sid = events.find(e => e.type === 'session')?.sessionId || final?.会话;
      if (sid && SID.test(sid)) {
        if (state.会话 && state.会话 !== sid) throw new Error('审核端没有续用项目父会话，结果未导入');
        state.会话 = sid; job.父会话 = sid; saveState(p, state); writeJSON(jobFile, job);
      }
      fs.writeFileSync(path.join(dirOf(p), `${job.id}-调度-${attempt}.txt`), final?.text || result.err || '没有最终回答', 'utf8');
      if (result.code !== 0 || !final?.完成 || !state.会话) throw new Error(`DSH 速审调用未完成（${result.code}），不作为审核结论：${String(result.err || '').slice(-500)}`);
      const child = childFromEvents(events, { parent: state.会话, child: attempt ? job.子会话 : '', childName: job.子代理名, taskFile, jobId: job.id, readSession });
      job.子会话 = child.id; job.子代理名 = child.name; writeJSON(jobFile, job);
      const answer = childAnswer(readSession(job.子会话), { parent: state.会话, since: job.开始, afterSeq: lastSeq }); lastSeq = answer.seq;
      job.模型 = answer.model; job.原始记录 = answer.file; job.原文 = `_hub/速审/${job.id}-子代理-${attempt}.txt`; job.原文哈希 = digest(answer.text);
      fs.writeFileSync(path.join(p.root, job.原文), answer.text, 'utf8'); writeJSON(jobFile, job);
      if (inputFor(p, vid).hash !== input.hash) throw new Error('送审期间要求或产物已变化，本次结果保留但不入账，请重新送审');
      try {
        const imported = reviewImport(p, vid, { text: answer.text, 审核人: ROLE, 模型: answer.model, 会话: job.子会话, 调度会话: state.会话, 速审任务: job.id, by });
        job = { ...job, 状态: '已导入', 结束: Date.now(), 结论: imported.verdict, 检查: imported.items.map(x => x.id), 续问: attempt }; writeJSON(jobFile, job);
        saveState(p, { ...state, 状态: '待命', 最近错误: '' });
        return { 任务: job, 导入: imported, 会话: state.会话 };
      } catch (e) {
        if (!/审核输出格式不合格/.test(e.message) || attempt === 2) throw e;
        correction = e.message;
      }
    }
  } catch (e) {
    if (job) {
      job.状态 = '未导入'; job.错误 = e.message; job.结束 = Date.now(); writeJSON(jobFile, job);
      const next = startupBlocked ? { 状态: '未建立', 最近任务: '' } : { 状态: state.会话 ? '待处理' : '初始化待核对' };
      saveState(p, { ...state, ...next, 最近错误: e.message });
    }
    throw e;
  } finally { release(); }
}
