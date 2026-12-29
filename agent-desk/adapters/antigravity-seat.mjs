// Antigravity 本机会话适配器。仅在获得授权的客户端会话中使用。
//   node adapters/antigravity-seat.mjs models
//   node adapters/antigravity-seat.mjs create --seat <席位> --title <标题> [--model ...] [--effort ...] [--provision ...] [--no-takeover]
//   node adapters/antigravity-seat.mjs self-rotate --seat <席位> [--handoff ...] [--provision ...]
//   node adapters/antigravity-seat.mjs audit [--json] [--cleanup]
//   node adapters/antigravity-seat.mjs rename <会话编号> --title <标题>
//   node adapters/antigravity-seat.mjs archive <会话编号>
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const THIS_FILE = fileURLToPath(import.meta.url);
const TOOL_DIR = path.resolve(path.dirname(THIS_FILE), '..');
const DESK_CLI = path.join(TOOL_DIR, 'desk.mjs');

function deskConfig() {
  return JSON.parse(fs.readFileSync(path.join(TOOL_DIR, 'config.json'), 'utf8'));
}

// 不向局域网、公网、带路径或用户信息的地址发送客户端凭据。请求不跟随跳转。
function localOrigin(value) {
  const m = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):([1-9][0-9]{0,4})\/?$/i.exec(String(value || '').trim());
  if (!m || Number(m[2]) > 65535) throw new Error('仅允许本机 HTTP 回环地址和明确端口');
  return 'http://' + (m[1] === '[::1]' ? m[1] : '127.0.0.1') + ':' + m[2];
}

function deskOrigin(deskUrl, env) {
  const port = env.AGENT_DESK_PORT || deskConfig().port;
  return localOrigin(deskUrl || env.AGENT_DESK_URL || 'http://127.0.0.1:' + port);
}

function deskData(env) {
  return path.resolve(TOOL_DIR, env.AGENT_DESK_DATA || deskConfig().dataDir);
}

function checkMainSession(env) {
  const session = String(env.ANTIGRAVITY_CONVERSATION_ID || '').trim();
  const root = String(env.ANTIGRAVITY_ROOT_CONVERSATION_ID || '').trim();
  if (root && session.toLowerCase() !== root.toLowerCase()) throw new Error('子代理禁止管理主席位，请在主会话中执行');
  return session;
}

export const SEAT_RE = /^S\d+\/[a-z][a-z0-9_-]{1,23}$/i;
export const CONV_ID_RE = /^[a-f0-9-]{8,64}$/i;

// 兼容不同客户端将模型与思考强度合成一个 ID 的配置。可用选项以客户端实际授权为准。
export const ANTIGRAVITY_MODEL_CATALOG = [
  { id: 'gemini-4-neon', displayName: 'Gemini Neon', isDefault: true, defaultReasoningEffort: 'high', supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'], prefix: 'gemini-4-neon-' },
  { id: 'gemini-4-carbon', displayName: 'Gemini Carbon', isDefault: false, defaultReasoningEffort: 'medium', supportedReasoningEfforts: ['low', 'medium', 'high'], prefix: 'gemini-4-carbon-' },
  { id: 'gemini-4-hydrogen', displayName: 'Gemini Hydrogen', isDefault: false, defaultReasoningEffort: 'high', supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'tiered-high', 'tiered-xhigh'], prefix: 'gemini-4-hydrogen-' },
  { id: 'gemini-helium', displayName: 'Gemini Helium', isDefault: false, defaultReasoningEffort: 'high', supportedReasoningEfforts: ['low', 'medium', 'high', 'tiered-high'], prefix: 'gemini-helium-' },
  { id: 'claude-opus-5-5', displayName: 'Claude Opus 5.5', isDefault: false, defaultReasoningEffort: 'high', supportedReasoningEfforts: ['low', 'medium', 'high'], prefix: 'claude-opus-5-5-' },
  { id: 'claude-sonnet-5-5', displayName: 'Claude Sonnet 5.5', isDefault: false, defaultReasoningEffort: 'medium', supportedReasoningEfforts: ['low', 'medium', 'high'], prefix: 'claude-sonnet-5-5-' },
  { id: 'gemini-3.8-flash-tiered', displayName: 'Gemini 3.8 Flash（轻量/管家推荐）', isDefault: false, defaultReasoningEffort: '', supportedReasoningEfforts: [], exact: true },
  { id: 'gemini-3.5-flash-lite', displayName: 'Gemini 3.5 Flash Lite（极轻）', isDefault: false, defaultReasoningEffort: '', supportedReasoningEfforts: [], exact: true },
  { id: 'pro', displayName: 'Pro（档位别名）', isDefault: false, defaultReasoningEffort: '', supportedReasoningEfforts: [], exact: true },
  { id: 'flash', displayName: 'Flash（档位别名）', isDefault: false, defaultReasoningEffort: '', supportedReasoningEfforts: [], exact: true },
  { id: 'flash_lite', displayName: 'Flash Lite（档位别名）', isDefault: false, defaultReasoningEffort: '', supportedReasoningEfforts: [], exact: true },
];

const DEFAULT_MODEL_ENTRY = ANTIGRAVITY_MODEL_CATALOG.find(x => x.isDefault) || ANTIGRAVITY_MODEL_CATALOG[0];

const EXACT_IDS = new Set([
  'pro', 'flash', 'flash_lite',
  'gemini-3.8-flash-tiered', 'gemini-3.5-flash-lite',
  ...ANTIGRAVITY_MODEL_CATALOG.flatMap(m => m.prefix ? m.supportedReasoningEfforts.map(e => m.prefix + e) : []),
]);

/** 清理错误文本中的任何敏感令牌与冗长内部详情，避免凭据或测试标记外泄 */
export function sanitizeErrorMessage(raw, env = process.env, extraSecrets = []) {
  let s = String(raw || '').replace(/[\r\n]+/g, ' ').trim();
  const secrets = [
    env?.ANTIGRAVITY_CSRF_TOKEN,
    env?.AGENT_DESK_TOKEN,
    ...extraSecrets,
  ].map(x => String(x || '').trim()).filter(Boolean);
  for (const sec of secrets) {
    s = s.split(sec).join('[REDACTED]');
  }
  s = s.replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]');
  s = s.replace(/(csrf[_-]?token|authorization|token)\s*[:=]\s*["']?[^\s"',}]+["']?/gi, '$1=[REDACTED]');
  return s.slice(0, 180) || '请求失败';
}

/** 将席位的 (model, effort) 解析为 CreateConversation 接受的真实 model 字符串（默认与目录标注保持一致） */
export function resolveAntigravityModel(model = '', effort = '') {
  const m = String(model || '').trim();
  const e = String(effort || '').trim().toLowerCase();
  if (!m) {
    if (DEFAULT_MODEL_ENTRY.exact) return DEFAULT_MODEL_ENTRY.id;
    const eff = e && DEFAULT_MODEL_ENTRY.supportedReasoningEfforts.includes(e) ? e : DEFAULT_MODEL_ENTRY.defaultReasoningEffort;
    return DEFAULT_MODEL_ENTRY.prefix + eff;
  }
  const lowM = m.toLowerCase();
  if (EXACT_IDS.has(lowM)) return lowM;
  const entry = ANTIGRAVITY_MODEL_CATALOG.find(x => x.id === lowM || x.displayName.toLowerCase() === lowM);
  if (entry) {
    if (entry.exact) return entry.id;
    const eff = e && entry.supportedReasoningEfforts.includes(e) ? e : entry.defaultReasoningEffort;
    return entry.prefix + eff;
  }
  return m;
}

export async function callConversationService(method, body = {}, { env = process.env, fetchImpl = globalThis.fetch, timeoutMs = 20000 } = {}) {
  const addr = String(env.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const token = String(env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  if (!addr || !token) {
    throw new Error('缺少 Antigravity 本地会话环境变量（ANTIGRAVITY_LS_ADDRESS / ANTIGRAVITY_CSRF_TOKEN），请在运行中的 Antigravity 会话内执行');
  }
  const origin = localOrigin('http://' + addr);
  if (!['CreateConversation','UpdateConversation','ListConversations','GetConversation'].includes(method)) throw new Error('不支持的本机操作');
  if (method === 'CreateConversation' || method === 'UpdateConversation') checkMainSession(env);
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`${origin}/product.v1.ConversationService/${method}`, {
      redirect: 'error',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': token,
      },
      body: JSON.stringify(body || {}),
      signal: ac.signal,
    });
    if (!res.ok) {
      // 失败正文可能包含客户端凭据或原始输入，保留方法和状态码即可。
      throw new Error(`Antigravity ConversationService/${method} 失败（HTTP ${Number(res.status)}）`);
    }
    const json = JSON.parse(await res.text());
    if (!json || typeof json !== 'object' || Array.isArray(json)) throw new Error();
    return json;
  } catch (error) {
    if (String(error.message || '').startsWith('Antigravity ConversationService/')) {
      throw new Error(sanitizeErrorMessage(error.message, env));
    }
    throw new Error(`Antigravity ConversationService/${method} ${ac.signal.aborted ? '超时' : '连接失败或响应格式错误'}，请核对客户端状态`);
  } finally {
    clearTimeout(timer);
  }
}

export function buildAntigravityBootPrompt({ seat, title, reason = '', pendingTask = '', provisionId = '', deskCli = DESK_CLI, takeover = true } = {}) {
  if (!SEAT_RE.test(String(seat || ''))) throw new Error('无效席位');
  if (pendingTask && !/^T\d+$/.test(String(pendingTask))) throw new Error('无效派活单号');
  if (provisionId && !/^P\d+$/.test(String(provisionId))) throw new Error('无效代建单号');
  const cli = `node "${deskCli}"`;
  const argTitle = String(title || seat).replace(/[\x00-\x1f"`$%&|<>!^\\]/g, ' ').trim() || seat;
  const joinFlag = takeover ? ' --takeover' : '';
  const provFlag = String(provisionId || '').trim() ? ` --provision ${String(provisionId).trim()}` : '';
  const steps = [
    `Agent Desk 席位启动指令：你的唯一席位是 ${seat}${reason ? `（${reason}）` : ''}。严禁操作其他席位，且绝不由子代理直接调用 desk 写命令。`,
    `1. 运行 ${cli} join ${seat}${joinFlag}${provFlag} --client "Antigravity" --title "${argTitle}" 绑定本会话（将自动绑定本会话的 ANTIGRAVITY_CONVERSATION_ID）。${provFlag ? '（带代建单号核验：若该代建单已过期或被手动接班取代返回 409，请立即停止不要覆写。）' : (takeover ? '' : '（注意：若该席位已有绑定会话被 403 拒绝，请立即停止不要覆写。）')}`,
    `2. 运行 ${cli} resume ${seat} 查看群公告、交接留言与未交单。`,
  ];
  if (pendingTask) {
    steps.push(`3. 优先领取并处理派活 ${pendingTask}（${cli} task ${pendingTask} --seat ${seat}），完成后用 desk reply 回群。`);
    steps.push(`4. 处理完后立刻在后台启动守候：${cli} watch ${seat}（WaitMsBeforeAsync 设为 1500、不要设 IsDaemon），随后结束本回合等待派活唤醒。`);
  } else {
    steps.push(`3. 若 resume 里有未交单先处理并回群；无待办则立刻在后台启动守候：${cli} watch ${seat}（WaitMsBeforeAsync 设为 1500、不要设 IsDaemon），随后结束本回合等待派活唤醒。`);
  }
  return steps.join('\n');
}

/** 一步创建顶层独立 Antigravity 会话并自动开跑首轮入群/接班与后台守候 */
export async function createAntigravitySeat({
  seat, title = '', model = '', effort = '', projectId = '', reason = '', pendingTask = '', provisionId = '',
  takeover = true, tags = [], deskCli = DESK_CLI, env = process.env, fetchImpl = globalThis.fetch,
} = {}) {
  if (!SEAT_RE.test(String(seat || ''))) throw new Error(`无效席位：${seat}`);
  const resolvedModel = resolveAntigravityModel(model, effort);
  const cleanTitle = String(title || seat).trim();
  const pid = String(projectId || env.ANTIGRAVITY_PROJECT_ID || '').trim();
  const promptText = buildAntigravityBootPrompt({ seat, title: cleanTitle, reason, pendingTask, provisionId, deskCli, takeover });
  const reqBody = {
    title: cleanTitle,
    model: resolvedModel,
    tags: [...new Set(['agent-desk', `seat:${seat.toLowerCase()}`, ...tags])],
    prompt: [{ text: promptText }],
    ...(pid && pid !== 'outside-of-project' ? { projectId: pid } : {}),
  };
  const data = await callConversationService('CreateConversation', reqBody, { env, fetchImpl });
  const conv = data?.conversation || data;
  const conversationId = String(conv?.id || '').trim();
  if (!CONV_ID_RE.test(conversationId)) throw new Error('CreateConversation 未返回有效会话 ID');
  return {
    conversationId,
    seat,
    title: cleanTitle,
    model: resolvedModel,
    projectId: pid && pid !== 'outside-of-project' ? pid : '',
    parentConversationId: String(conv?.metadata?.parentConversationId || '').trim(),
  };
}

export async function renameAntigravityConversation(conversationId, title, opts = {}) {
  const id = String(conversationId || '').trim();
  if (!CONV_ID_RE.test(id)) throw new Error('无效的 Antigravity 会话 ID');
  const cleanTitle = String(title || '').trim();
  if (!cleanTitle) throw new Error('标题不能为空');
  const res = await callConversationService('UpdateConversation', { conversationId: id, annotations: { title: cleanTitle } }, opts);
  const retId = String(res?.id || res?.conversation?.id || '').trim();
  if (retId && retId.toLowerCase() !== id.toLowerCase()) throw new Error('改名回执会话编号不匹配');
  return { conversationId: id, title: res?.annotations?.title || res?.conversation?.annotations?.title || cleanTitle };
}

/** 诚实返回服务端确认的归档状态：须服务端明确返回 annotations.archived === true 且回执 ID（若有）匹配请求目标 */
export async function archiveAntigravityConversation(conversationId, { title = '', ...opts } = {}) {
  const id = String(conversationId || '').trim();
  if (!CONV_ID_RE.test(id)) throw new Error('无效的 Antigravity 会话 ID');
  const annotations = { archived: true, ...(String(title || '').trim() ? { title: String(title).trim() } : {}) };
  const res = await callConversationService('UpdateConversation', { conversationId: id, annotations }, opts);
  const retId = String(res?.id || res?.conversation?.id || '').trim();
  const mismatchedId = retId && retId.toLowerCase() !== id.toLowerCase() ? retId : '';
  const ann = res?.annotations || res?.conversation?.annotations;
  const archived = !mismatchedId && ann?.archived === true;
  return { conversationId: id, archived, refused: !archived, ...(mismatchedId ? { mismatchedId } : {}), title: ann?.title || title };
}

function readDeskToken(dataDir) {
  try { return fs.readFileSync(path.join(dataDir, 'token.txt'), 'utf8').trim(); } catch { return ''; }
}

function collectAllBoundSessions(state) {
  const map = new Map(); // lower(session) -> { seat, groupId, archivedGroup }
  for (const g of (state?.groups || [])) {
    for (const m of (g.members || [])) {
      const sess = String(m.session || '').trim().toLowerCase();
      if (sess) map.set(sess, { seat: m.seat, groupId: g.id, archivedGroup: !!g.archived });
    }
  }
  return map;
}

async function fetchDeskState({ base, headers, fetchImpl, env, deskToken }) {
  const res = await fetchImpl(`${base}/api/state`, { headers, redirect: 'error', signal: AbortSignal.timeout(5000) });
  if (!res.ok) {
    throw new Error(sanitizeErrorMessage(`读取 agent-desk 状态失败（HTTP ${res.status}）`, env, [deskToken]));
  }
  return res.json();
}

/**
 * 当前 Antigravity 席位自接班：
 * 1) 拒绝子代理发起；
 * 2) 先写 handoff → CreateConversation 建新窗；
 * 3) 校验返回的是顶层独立会话（parentConversationId 为空）；
 * 4) 仅在明确确认目标席位已切绑到新会话且原会话已无任何绑定（通过 deskUrl 轮询 /api/state 或 verifyTakeover 回调）后，才归档旧窗并校验 archived===true；
 *    任何未确认、返回子会话、超时或被取代场景一律保留原窗不归档。
 */
export async function selfRotateAntigravitySeat({
  seat, title = '', model = '', effort = '', handoffText = '', provisionId = '', reason = 'Antigravity 主动自接班',
  projectId = '', deskCli = DESK_CLI, deskUrl = '', deskToken = '', confirmTimeoutMs = 30000, confirmPollMs = 500,
  verifyTakeover = null, env = process.env, fetchImpl = globalThis.fetch, runHandoff = null,
} = {}) {
  if (!SEAT_RE.test(String(seat || ''))) throw new Error(`无效席位：${seat}`);
  const curId = checkMainSession(env);
  if (!CONV_ID_RE.test(curId)) throw new Error('请在已绑定的 Antigravity 主会话中发起接班');
  const base = deskUrl ? deskOrigin(deskUrl, env) : '';
  const tok = base ? String(deskToken || env.AGENT_DESK_TOKEN || readDeskToken(deskData(env))).trim() : '';
  const headers = tok ? { Authorization: 'Bearer ' + tok } : {};
  if (base && typeof verifyTakeover !== 'function') {
    const before = await fetchDeskState({ base, headers, fetchImpl, env, deskToken: tok });
    const prior = collectAllBoundSessions(before).get(curId.toLowerCase());
    if (!prior || prior.archivedGroup || String(prior.seat).toLowerCase() !== seat.toLowerCase())
      throw new Error('当前会话未绑定目标席位或该群已归档，已停止接班');
  }
  if (String(handoffText || '').trim()) {
    if (typeof runHandoff === 'function') await runHandoff(seat, handoffText);
    else {
      const childEnv = { ...env };
      delete childEnv.ANTIGRAVITY_CSRF_TOKEN;
      delete childEnv.ANTIGRAVITY_LS_ADDRESS;
      try {
        execFileSync(process.execPath, [deskCli, 'handoff', seat, '--text', String(handoffText).trim()], {
          env: childEnv, windowsHide: true, encoding: 'utf8', stdio: 'pipe', timeout: 15000
        });
      } catch { throw new Error('交班留言写入失败，已停止创建接班会话'); }
    }
  }
  const created = await createAntigravitySeat({ seat, title, model, effort, projectId, reason, takeover: true, provisionId, deskCli, env, fetchImpl });

  if (created.parentConversationId) {
    return {
      ...created,
      isSubConversation: true,
      takeoverConfirmed: false,
      oldConversationId: curId,
      oldTitle: '',
      oldArchived: false,
      reason: 'CreateConversation 返回了带 parentConversationId 的子会话，已保留原窗不归档',
    };
  }

  let takeoverConfirmed = false;
  let confirmReason = '';
  const lowNew = created.conversationId.toLowerCase();
  const lowOld = curId.toLowerCase();

  if (typeof verifyTakeover === 'function') {
    takeoverConfirmed = !!(await verifyTakeover({ seat, newConversationId: created.conversationId, oldConversationId: curId }));
    if (!takeoverConfirmed) confirmReason = '接管核验未通过，已保留原窗';
  } else if (base) {
    const deadline = Date.now() + Math.max(0, Number(confirmTimeoutMs) || 0);
    for (;;) {
      try {
        const state = await fetchDeskState({ base, headers, fetchImpl, env, deskToken: tok });
        const allBound = collectAllBoundSessions(state);
        const boundNew = allBound.get(lowNew);
        const boundOld = lowOld ? allBound.get(lowOld) : null;
        if (boundNew && !boundNew.archivedGroup && boundNew.seat.toLowerCase() === seat.toLowerCase() && !boundOld) {
          takeoverConfirmed = true;
          break;
        }
        // 若席位已切换到另一第三会话（被并发操作取代），立即停止并保留原窗状态
        const [gStr, agStr] = seat.split('/');
        const mem = (state.groups || []).find(g => String(g.id).toLowerCase() === gStr.toLowerCase())?.members?.find(m => m.agent === agStr.toLowerCase());
        const curBound = String(mem?.session || '').trim().toLowerCase();
        if (curBound && curBound !== lowOld && curBound !== lowNew) {
          confirmReason = `席位已被另一会话 ${curBound.slice(0, 8)} 接管，已保留原窗`;
          break;
        }
      } catch (e) {
        confirmReason = sanitizeErrorMessage(e.message, env, [tok]);
      }
      if (Date.now() >= deadline) {
        if (!confirmReason) confirmReason = '等待新会话入群接管超时，已保留原窗';
        break;
      }
      await new Promise(r => setTimeout(r, Math.max(50, Number(confirmPollMs) || 500)));
    }
  } else {
    confirmReason = '未提供 desk 接管核验入口，已保留原窗（待新会话入群后再归档）';
  }

  let oldArchived = false, oldArchiveRefused = false, oldTitle = '';
  if (takeoverConfirmed && curId && lowOld !== lowNew) {
    const baseTitle = String(title || seat).trim();
    oldTitle = baseTitle.startsWith('[已接班]') ? baseTitle : `[已接班] ${baseTitle}`;
    try {
      const ar = await archiveAntigravityConversation(curId, { title: oldTitle, env, fetchImpl });
      oldArchived = ar.archived === true;
      oldArchiveRefused = !oldArchived;
    } catch (e) {
      confirmReason = sanitizeErrorMessage(e.message, env, [tok, deskToken]);
    }
  }
  return {
    ...created,
    isSubConversation: false,
    takeoverConfirmed,
    oldConversationId: curId,
    oldTitle,
    oldArchived,
    oldArchiveRefused,
    ...(confirmReason ? { reason: confirmReason } : {}),
  };
}

/**
 * 席位巡检与残留清理（供轻量常驻「管家」席位使用）：
 * 1) 收集所有群（含已归档群）的席位绑定用于保护；只对活跃群统计席位健康问题；
 * 2) 分页拉取全部未归档 Antigravity 会话；仅认明确 annotations.title 或 agent-desk 标签且 RUN_STATE_IDLE 的无绑定会话为可清理残留；
 *    仅摘要像 desk· 或 runState 缺失/运行中的仅记入 needsReview，绝不归档；
 * 3) cleanup=true 写入前重新读取 /api/state 二次核对绑定，仅服务端明确返回 archived===true 才计入 cleaned；
 *    拒绝与报错分别计入 refused / failed 并对错误信息严格脱敏。
 */
export async function auditAntigravitySeats({
  deskUrl = '', deskToken = '', cleanup = false, maxPages = 10, env = process.env, fetchImpl = globalThis.fetch,
} = {}) {
  const base = deskOrigin(deskUrl, env);
  const dataDir = deskData(env);
  const tok = String(deskToken || env.AGENT_DESK_TOKEN || readDeskToken(dataDir)).trim();
  const headers = tok ? { Authorization: 'Bearer ' + tok } : {};

  const warnings = [];
  let incomplete = false;
  let inboxOk = true;
  let truncated = false;

  const state = await fetchDeskState({ base, headers, fetchImpl, env, deskToken: tok });
  const hasGroupsList = Array.isArray(state?.groups) && state.groups.every(g => Array.isArray(g?.members));
  if (!hasGroupsList) {
    incomplete = true;
    warnings.push('agent-desk 状态响应缺少 groups 列表，已禁止自动归档清理');
  }

  let inbox = [];
  try {
    const inboxRes = await fetchImpl(`${base}/api/inbox`, { headers, redirect: 'error', signal: AbortSignal.timeout(5000) });
    if (inboxRes.ok) {
      const ij = await inboxRes.json();
      inbox = Array.isArray(ij?.items) ? ij.items : [];
    } else {
      inboxOk = false;
      incomplete = true;
      warnings.push(`读取 /api/inbox 失败（HTTP ${inboxRes.status}），告警清单不完整`);
    }
  } catch (e) {
    inboxOk = false;
    incomplete = true;
    warnings.push(`读取 /api/inbox 异常：${sanitizeErrorMessage(e.message, env, [tok])}`);
  }

  // 所有群（含已归档群）的 session 绑定全部进入保护集合
  const boundSessions = hasGroupsList ? collectAllBoundSessions(state) : new Map();
  const seatIssues = [];
  for (const g of (hasGroupsList ? state.groups : [])) {
    if (g.archived) continue;
    for (const m of (g.members || [])) {
      const sess = String(m.session || '').trim().toLowerCase();
      if (m.queued > 0 && ['offline', 'unjoined', 'stuck'].includes(m.state)) {
        seatIssues.push({ kind: 'seat_backlog', seat: m.seat, group: g.id, state: m.state, queued: m.queued, client: m.client });
      }
      if (m.titleStale && m.joined) {
        seatIssues.push({ kind: 'title_stale', seat: m.seat, group: g.id, title: m.title });
      }
      if (m.joined && !sess && ['codex', 'antigravity'].includes(m.clientKind)) {
        seatIssues.push({ kind: 'missing_session', seat: m.seat, group: g.id, client: m.client });
      }
    }
  }

  const alerts = inbox.filter(i => ['wake_fail', 'wake_unclaimed', 'watch_lost', 'rotate_unknown', 'rotate_blocked', 'stuck', 'undelivered'].includes(i.kind))
    .map(i => ({ id: i.id, kind: i.kind, group: i.group, agent: i.agent, task: i.task, text: i.text }));

  const classifyConv = (c) => {
    const explicitTitle = String(c?.annotations?.title || '').trim();
    const summary = String(c?.state?.summary || '').trim();
    const tags = [...(c?.metadata?.tags || []), ...(c?.annotations?.tags || [])].map(x => String(x || '').trim()).filter(Boolean);
    const hasDeskTitle = /^(\[已接班\]\s*|\[已清理\]\s*)?desk·S\d+·/i.test(explicitTitle);
    const hasDeskTag = tags.includes('agent-desk');
    const summaryLooksDesk = /^(\[已接班\]\s*)?desk·S\d+·/i.test(summary);
    const runState = String(c?.state?.runState || '').trim();
    const archived = c?.annotations?.archived === true;
    const sig = JSON.stringify({ t: explicitTitle, tags: [...new Set(tags)].sort(), rs: runState, a: archived });
    return { explicitTitle, summary, tags, hasDeskTitle, hasDeskTag, summaryLooksDesk, runState, archived, sig };
  };

  const conversations = [];
  const convById = new Map();
  const conflictedIds = new Set();
  let agyAvailable = false;
  if (env.ANTIGRAVITY_LS_ADDRESS && env.ANTIGRAVITY_CSRF_TOKEN) {
    agyAvailable = true;
    let pageToken = '';
    const seenTokens = new Set();
    for (let page = 0; page < Math.max(1, Number(maxPages) || 10); page++) {
      const body = { pageSize: 100, includeArchived: false, ...(pageToken ? { pageToken } : {}) };
      const listed = await callConversationService('ListConversations', body, { env, fetchImpl });
      for (const c of (Array.isArray(listed?.conversations) ? listed.conversations : [])) {
        const cid = String(c?.id || '').trim().toLowerCase();
        if (!cid) continue;
        const info = classifyConv(c);
        const prev = convById.get(cid);
        if (!prev) {
          convById.set(cid, { c, info });
          conversations.push(c);
        } else if (prev.info.sig !== info.sig) {
          // 同一 ID 跨页重复且状态/标题/标签发生变化 → 标记冲突，绝不自动归档
          conflictedIds.add(cid);
          incomplete = true;
        }
      }
      const nextTok = String(listed?.nextPageToken || '').trim();
      if (!nextTok) break;
      if (seenTokens.has(nextTok) || page === Math.max(1, Number(maxPages) || 10) - 1) {
        truncated = true;
        incomplete = true;
        warnings.push('Antigravity 会话列表存在未读完分页（nextPageToken 截断或重复），巡检不完整');
        break;
      }
      seenTokens.add(nextTok);
      pageToken = nextTok;
    }
  }

  const myConvId = String(env.ANTIGRAVITY_CONVERSATION_ID || '').trim().toLowerCase();
  if (cleanup && !CONV_ID_RE.test(checkMainSession(env))) throw new Error('请在已授权的主会话中执行归档巡检');
  const orphanConversations = [];
  const needsReview = [];
  const cleaned = [];
  const refused = [];
  const failed = [];
  const skipped = [];

  for (const c of conversations) {
    const id = String(c.id || '').trim();
    const lowId = id.toLowerCase();
    if (!id || lowId === myConvId) continue;
    const info = convById.get(lowId)?.info || classifyConv(c);

    if (!hasGroupsList) {
      if (info.hasDeskTitle || info.hasDeskTag || info.summaryLooksDesk) {
        needsReview.push({ id, title: info.explicitTitle, runState: info.runState, reason: 'missing_desk_groups_list' });
      }
      continue;
    }
    if (boundSessions.has(lowId)) continue;
    if (conflictedIds.has(lowId)) {
      needsReview.push({ id, title: info.explicitTitle, runState: info.runState, reason: 'duplicate_page_status_conflict' });
      continue;
    }
    if (!info.hasDeskTitle && !info.hasDeskTag) {
      if (info.summaryLooksDesk) {
        needsReview.push({ id, title: info.explicitTitle, summary: info.summary, runState: info.runState, reason: 'only_summary_matches_desk' });
      }
      continue;
    }
    if (info.runState !== 'RUN_STATE_IDLE') {
      needsReview.push({ id, title: info.explicitTitle, runState: info.runState, reason: info.runState ? `state_${info.runState}` : 'missing_run_state' });
      continue;
    }
    orphanConversations.push({ id, title: info.explicitTitle || `[agent-desk] ${id.slice(0, 8)}`, runState: info.runState, updateTime: c.state?.updateTime || '' });
  }

  if (cleanup && hasGroupsList && !truncated && orphanConversations.length) {
    // 逐窗提交归档前实时复核：1) 重查 /api/state 最新绑定（含已归档群）；2) 调 GetConversation 复核最新 Desk 归属与 RUN_STATE_IDLE
    for (const item of orphanConversations) {
      const lowId = item.id.toLowerCase();
      let freshState;
      try {
        freshState = await fetchDeskState({ base, headers, fetchImpl, env, deskToken: tok });
      } catch (e) {
        incomplete = true;
        warnings.push(`归档前复核 /api/state 失败：${sanitizeErrorMessage(e.message, env, [tok])}`);
        skipped.push({ id: item.id, title: item.title, reason: 'state_unavailable_before_archive' });
        break;
      }
      if (!Array.isArray(freshState?.groups) || !freshState.groups.every(g => Array.isArray(g?.members))) {
        incomplete = true;
        warnings.push('归档前复核 /api/state 缺少 groups 列表，已停止剩余清理');
        skipped.push({ id: item.id, title: item.title, reason: 'missing_desk_groups_before_archive' });
        break;
      }
      const freshBound = collectAllBoundSessions(freshState);
      if (freshBound.has(lowId) || lowId === myConvId) {
        skipped.push({ id: item.id, title: item.title, reason: 'bound_before_archive' });
        continue;
      }
      // 逐窗拉取最新桌面状态，防批内转运行中或改普通标题撤标签
      let latestConv;
      try {
        const gc = await callConversationService('GetConversation', { conversationId: item.id }, { env, fetchImpl });
        latestConv = gc?.conversation || gc;
      } catch (e) {
        incomplete = true;
        needsReview.push({ id: item.id, title: item.title, reason: `get_failed_before_archive:${sanitizeErrorMessage(e.message, env, [tok])}` });
        skipped.push({ id: item.id, title: item.title, reason: 'get_failed_before_archive' });
        continue;
      }
      const retGetId = String(latestConv?.id || '').trim();
      if (!retGetId || retGetId.toLowerCase() !== lowId) {
        skipped.push({ id: item.id, title: item.title, reason: 'mismatched_get_id' });
        continue;
      }
      const latestInfo = classifyConv(latestConv);
      if (latestInfo.archived) {
        skipped.push({ id: item.id, title: item.title, reason: 'already_archived' });
        continue;
      }
      if (!latestInfo.hasDeskTitle && !latestInfo.hasDeskTag) {
        skipped.push({ id: item.id, title: latestInfo.explicitTitle || item.title, reason: 'no_longer_desk_before_archive' });
        continue;
      }
      if (latestInfo.runState !== 'RUN_STATE_IDLE') {
        skipped.push({ id: item.id, title: latestInfo.explicitTitle || item.title, reason: latestInfo.runState ? `state_${latestInfo.runState}_before_archive` : 'missing_run_state_before_archive' });
        continue;
      }
      const curTitle = latestInfo.explicitTitle || item.title;
      const nextTitle = curTitle.startsWith('[已清理]') || curTitle.startsWith('[已接班]') ? curTitle : `[已清理] ${curTitle}`;
      try {
        const ar = await archiveAntigravityConversation(item.id, { title: nextTitle, env, fetchImpl });
        if (ar.archived === true) {
          cleaned.push({ id: item.id, title: nextTitle });
        } else {
          refused.push({ id: item.id, title: curTitle, reason: ar.mismatchedId ? `mismatched_archive_id:${ar.mismatchedId}` : 'service_returned_archived_false' });
        }
      } catch (e) {
        const safeErr = sanitizeErrorMessage(e.message, env, [tok]);
        item.cleanupError = safeErr;
        failed.push({ id: item.id, title: curTitle, reason: safeErr });
      }
    }
  }

  return {
    checkedAt: new Date().toISOString(),
    agyAvailable,
    incomplete,
    inboxOk,
    truncated,
    warnings,
    activeGroups: (hasGroupsList ? state.groups : []).filter(g => !g.archived).length,
    boundSessions: boundSessions.size,
    seatIssues,
    alerts,
    orphanConversations,
    needsReview,
    cleaned,
    refused,
    failed,
    skipped,
  };
}

// ---------- CLI 入口 ----------
async function cliMain(argv) {
  const getOpt = (flag) => { const i = argv.indexOf(flag); return i >= 0 ? argv[i + 1] : ''; };
  if (argv.includes('--desk-token')) throw new Error('请用私有环境变量或数据目录提供凭据，避免把令牌写进命令行');
  const sub = argv[0];
  if (sub === 'models') {
    console.log(JSON.stringify({ models: ANTIGRAVITY_MODEL_CATALOG }, null, 2));
    return;
  }
  if (sub === 'create') {
    const res = await createAntigravitySeat({
      seat: getOpt('--seat'),
      title: getOpt('--title'),
      model: getOpt('--model'),
      effort: getOpt('--effort'),
      projectId: getOpt('--project-id'),
      reason: getOpt('--reason'),
      pendingTask: getOpt('--task'),
      provisionId: getOpt('--provision'),
      takeover: !argv.includes('--no-takeover') && (!!getOpt('--provision') || argv.includes('--takeover')),
    });
    console.log(JSON.stringify(res));
    return;
  }
  if (sub === 'rename') {
    const res = await renameAntigravityConversation(argv[1], getOpt('--title'));
    console.log(JSON.stringify(res));
    return;
  }
  if (sub === 'archive') {
    const res = await archiveAntigravityConversation(argv[1], { title: getOpt('--title') });
    console.log(JSON.stringify(res));
    return;
  }
  if (sub === 'self-rotate') {
    const defaultDeskUrl = deskOrigin(getOpt('--desk-url'), process.env);
    const res = await selfRotateAntigravitySeat({
      seat: getOpt('--seat'),
      title: getOpt('--title'),
      model: getOpt('--model'),
      effort: getOpt('--effort'),
      handoffText: getOpt('--handoff'),
      provisionId: getOpt('--provision'),
      reason: getOpt('--reason') || 'Antigravity 主动自接班',
      projectId: getOpt('--project-id'),
      deskUrl: defaultDeskUrl,
    });
    console.log(JSON.stringify(res));
    return;
  }
  if (sub === 'audit') {
    const res = await auditAntigravitySeats({
      deskUrl: getOpt('--desk-url'),
      cleanup: argv.includes('--cleanup'),
    });
    if (argv.includes('--json')) { console.log(JSON.stringify(res, null, 2)); return; }
    const lines = [
      `# 席位巡检报告（${res.checkedAt}）${res.incomplete ? '【不完整】' : ''}`,
      `活跃群：${res.activeGroups}｜全部受保护绑定会话：${res.boundSessions}｜Antigravity 本地接口：${res.agyAvailable ? '可用' : '不可用'}`,
      ...(res.warnings.length ? [`巡检警告：${res.warnings.join('；')}`] : []),
      `席位异常（${res.seatIssues.length}）：${res.seatIssues.length ? res.seatIssues.map(x => `${x.seat}(${x.kind})`).join('、') : '无'}`,
      `未处理告警（${res.alerts.length}${res.inboxOk ? '' : '，inbox 读取失败'}）：${res.alerts.length ? res.alerts.map(x => `${x.id} ${x.kind}:${x.text}`).join('；') : '无'}`,
      `可清理桌面残留（${res.orphanConversations.length}）：${res.orphanConversations.length ? res.orphanConversations.map(x => `${x.id.slice(0, 8)}「${x.title}」`).join('、') : '无'}`,
      ...(res.needsReview.length ? [`待人工核查（未动，${res.needsReview.length}）：${res.needsReview.map(x => `${x.id.slice(0, 8)}(${x.reason})`).join('、')}`] : []),
    ];
    if (res.cleaned.length) lines.push(`已安全归档（${res.cleaned.length}）：${res.cleaned.map(x => `${x.id.slice(0, 8)}「${x.title}」`).join('、')}`);
    if (res.refused.length) lines.push(`归档被拒绝（${res.refused.length}）：${res.refused.map(x => `${x.id.slice(0, 8)}`).join('、')}`);
    if (res.failed.length) lines.push(`归档失败（${res.failed.length}）：${res.failed.map(x => `${x.id.slice(0, 8)}:${x.reason}`).join('；')}`);
    if (res.skipped.length) lines.push(`写入前复核跳过（${res.skipped.length}）：${res.skipped.map(x => `${x.id.slice(0, 8)}(${x.reason})`).join('、')}`);
    console.log(lines.join('\n'));
    return;
  }
  throw new Error('用法：node adapters/antigravity-seat.mjs <models|create|rename|archive|self-rotate|audit> ...');
}

if (process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === path.resolve(THIS_FILE).toLowerCase()) {
  cliMain(process.argv.slice(2)).catch(err => {
    console.error(sanitizeErrorMessage(err.message || String(err)));
    process.exitCode = 1;
  });
}
