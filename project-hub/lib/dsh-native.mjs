import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { liveSources, zstdFrames } from './live.mjs';
export const SID = /^(?:session-)?[a-zA-Z0-9][a-zA-Z0-9_-]{5,99}$/;

export function readDshSession(sid) {
  if (!SID.test(sid || '')) throw new Error('DSH 会话编号无效');
  const found = [];
  for (const src of liveSources().filter(x => x.读法 === 'dsh')) {
    let dirs; try { dirs = fs.readdirSync(src.位置, { withFileTypes: true }).filter(x => x.isDirectory()); } catch { continue; }
    for (const d of dirs) {
      const at = path.join(src.位置, d.name, sid);
      let names; try { names = fs.readdirSync(at).filter(x => /^session\.v\d+\.jsonl(?:\.zstd?)?$/.test(x)); } catch { continue; }
      if (names.length !== 1) throw new Error(`DSH 会话存在多个格式记录，须先核对：${sid}`);
      const file = path.join(at, names[0]);
      if (fs.statSync(file).size > 64 * 1024 * 1024) throw new Error('本次审核记录超过读取上限，未猜测结果');
      const bytes = fs.readFileSync(file); let text;
      if (/\.zstd?$/.test(file)) {
        const parts = zstdFrames(bytes);
        if (parts.bad || parts.used !== bytes.length) throw new Error('DSH 会话记录尚未完整落盘');
        text = parts.frames.map(b => zlib.zstdDecompressSync(b, { maxOutputLength: 64 * 1024 * 1024 }).toString('utf8')).join('');
      } else text = bytes.toString('utf8');
      const rows = text.split(/\r?\n/).filter(Boolean).map(x => JSON.parse(x));
      if (rows[0]?.type !== 'session' || rows[0].id !== sid) throw new Error('DSH 会话记录头不匹配');
      found.push({ file, rows, header: rows[0] });
    }
  }
  if (found.length !== 1) throw new Error(`找不到唯一的 DSH 原始会话记录：${sid}`);
  return found[0];
}

export function reviewerEvents(out) {
  return String(out || '').split(/\r?\n/).flatMap(l => { try { const x = JSON.parse(l); return x && typeof x === 'object' ? [x] : []; } catch { return []; } });
}
const PERSISTENT_CHILD_ID = /^(?:session-)?[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

function childIdFromCatalog(parent, callId, name, readSession) {
  const record = readSession(parent);
  const rows = record.rows;
  const call = rows.findIndex(r => r.type === 'tool/call' && r.data?.name === 'subagent' && r.data?.callId === callId);
  const result = rows.findIndex(r => r.type === 'tool/result' && r.data?.message?.toolCallId === callId);
  if (record.header.id !== parent || call < 0 || result <= call) throw new Error('找不到本次 DSH 子代理派发的原始调用记录');
  const catalogs = rows.slice(call + 1, result).filter(r => r.type === 'subagent/catalog' && r.data?.name === name);
  const resultData = rows[result].data;
  const id = catalogs[0]?.data.childId;
  if (catalogs.length !== 1 || resultData.meta?.kind !== 'activation' || resultData.meta.name !== name ||
      resultData.message.isError !== false || !PERSISTENT_CHILD_ID.test(id || '')) {
    throw new Error('无法从本次 DSH 原始派发记录确认子代理会话编号');
  }
  return id;
}

export function childFromEvents(events, { parent = '', child = '', childName = '', taskFile = '', jobId = '', readSession = readDshSession } = {}) {
  const calls = events.filter(e => e.type === 'tool_call');
  const forbidden = calls.filter(e => !['subagent', 'list_agents', 'send_message', 'wait_agent'].includes(e.tool));
  if (forbidden.length) throw new Error('速审调度会话越过派发职责调用了其他工具，结果未导入');
  const spawned = calls.filter(e => e.tool === 'subagent');
  if (child) {
    const messages = calls.filter(e => e.tool === 'send_message');
    const targets = childName ? [childName, child] : [child];
    if (spawned.length || !messages.length || messages.some(e => !targets.includes(e.input?.agent ?? e.input?.agent_id))) throw new Error('格式补齐必须续问本次审核子代理，不能换人或由父会话代写');
    return { id: child, name: childName };
  }
  if (spawned.length !== 1 || calls.some(e => e.tool === 'send_message')) throw new Error('每次速审必须新建且只新建一名独立子代理');
  const call = spawned[0];
  if (!String(call.input?.prompt || '').includes(taskFile) || !String(call.input?.prompt || '').includes(jobId)) throw new Error('审核子代理没有收到本次原始审核单');
  const result = events.find(e => e.type === 'tool_result' && e.callId === call.callId && e.status === 'completed');
  const reference = typeof result?.result === 'string' ? result.result.match(/^started subagent ([\w-]{1,100})$/)?.[1] : '';
  if (!reference) throw new Error('没有取得 DSH 原生子代理编号，不能用父会话结果冒充审核');
  if (PERSISTENT_CHILD_ID.test(reference) && call.input?.name !== reference) return { id: reference, name: '' };
  return { id: childIdFromCatalog(parent, call.callId, reference, readSession), name: reference };
}

export function childAnswer(record, { parent, since, afterSeq = -1 }) {
  if (record.header.parentSession !== parent || record.header.origin !== 'subagent' || record.header.isSeeded || Number(record.header.delegationDepth) !== 1 || record.header.createdAt < since) throw new Error('审核子代理并非本次创建的独立直属会话');
  const rows = record.rows;
  const end = rows.findLast(x => x.type === 'turn/end');
  const start = rows.findLast(x => x.type === 'turn/start');
  if (!end || end.data?.reason?.kind !== 'completed' || end.seq <= afterSeq || (start && start.seq > end.seq)) throw new Error('审核子代理本轮尚未完成，不能导入');
  const message = rows.findLast(x => x.type === 'assistant/message' && x.data?.turn === end.data.turn && x.seq < end.seq);
  const content = message?.data?.message?.content || [];
  if (content.some(x => x.type === 'tool-call')) throw new Error('审核子代理尚未给出最终回答');
  const text = content.filter(x => x.type === 'text').map(x => x.text).join('\n').trim();
  if (!text) throw new Error('审核子代理最终回答为空');
  const model = message.data.message.source?.model || rows.find(x => x.type === 'subagent/descriptor')?.data?.agentModel || '';
  return { text, model, seq: end.seq, file: record.file };
}
