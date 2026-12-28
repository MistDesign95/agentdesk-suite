export function parseCard(text) {
  text = String(text || '').replace(/^﻿/, '').replace(/\r\n/g, '\n');
  const fields = {};
  const order = [];
  let body = text;
  const errors = [];
  if (text.startsWith('---\n')) {
    const end = text.indexOf('\n---', 4);
    if (end > 0) {
      const head = text.slice(4, end);
      body = text.slice(end + 4).replace(/^[^\n]*\n?/, '');
      let curKey = null;
      for (const raw of head.split('\n')) {
        const line = raw.replace(/\s+$/, '');
        if (!line.trim() || line.trim().startsWith('#')) continue;
        const li = line.match(/^\s+-\s*(.*)$/);
        if (li && curKey) {
          if (!Array.isArray(fields[curKey])) fields[curKey] = [];
          fields[curKey].push(unq(li[1]));
          continue;
        }
        const m = line.match(/^([^:：\s][^:：]*?)\s*[:：]\s?(.*)$/);
        if (!m) { errors.push(`看不懂的行：${line}`); continue; }
        const k = m[1].trim();
        const v = m[2].trim();
        curKey = k;
        if (!order.includes(k)) order.push(k);
        if (v === '') fields[k] = '';
        else if (v.startsWith('[') && v.endsWith(']')) fields[k] = splitInline(v.slice(1, -1));
        else fields[k] = unq(v);
      }
    } else errors.push('头部缺少结束的 ---');
  }
  return { fields, order, body, errors };
}

function splitInline(s) {
  const out = []; let cur = ''; let q = null;
  for (const c of s) {
    if (q) { if (c === q) q = null; else cur += c; continue; }
    if (c === '"' || c === "'") { q = c; continue; }
    if (c === ',' || c === '，') { if (cur.trim()) out.push(cur.trim()); cur = ''; continue; }
    cur += c;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}
function unq(v) {
  v = String(v).trim();
  if (v.length >= 2 && ((v[0] === '"' && v.endsWith('"')) || (v[0] === "'" && v.endsWith("'")))) {
    return v.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
  return v;
}
function q(v) {
  const s = String(v ?? '');
  if (s === '') return '';
  if (/^[\s\[\]{}#&*!|>'"%@`-]|[:：]\s|\s$|^\s|,|，/.test(s) || /\n/.test(s)) {
    return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, ' ')}"`;
  }
  return s;
}

export function serializeCard(fields, body, order = []) {
  const keys = [...order.filter(k => k in fields), ...Object.keys(fields).filter(k => !order.includes(k))];
  const lines = ['---'];
  for (const k of keys) {
    const v = fields[k];
    if (v === undefined || v === null) continue;
    if (Array.isArray(v)) {
      const items = v.map(String).filter(x => x !== '');
      const inline = items.length <= 6 && items.every(x => x.length <= 24 && !/[\/\\,，"]/.test(x));
      if (!items.length) lines.push(`${k}: []`);
      else if (inline) lines.push(`${k}: [${items.join(', ')}]`);
      else { lines.push(`${k}:`); for (const it of items) lines.push(`  - ${q(it)}`); }
    } else lines.push(`${k}: ${q(v)}`);
  }
  lines.push('---');
  let b = String(body || '').replace(/^\n+/, '');
  return lines.join('\n') + '\n' + b.replace(/\s*$/, '') + '\n';
}

export const AUTO_START = '<!-- hub:auto:start 以下由工具生成，手改会被覆盖 -->';
export const AUTO_END = '<!-- hub:auto:end -->';

export function sections(body) {
  const out = [];
  const lines = String(body || '').split('\n');
  let cur = { name: '', lines: [] };
  for (const l of lines) {
    const m = l.match(/^##\s+(.+?)\s*$/);
    if (m) { out.push(cur); cur = { name: m[1], lines: [] }; } else cur.lines.push(l);
  }
  out.push(cur);
  return out.map(s => ({ name: s.name, text: s.lines.join('\n').replace(/^\n+|\s+$/g, '') }));
}
export function getSection(body, name) {
  const s = sections(body).find(x => x.name === name);
  return s ? s.text : '';
}
export function setSection(body, name, text, { before = '记录' } = {}) {
  const secs = sections(body);
  const i = secs.findIndex(x => x.name === name);
  const val = String(text ?? '').replace(/\s+$/, '');
  if (i >= 0) secs[i].text = val;
  else {
    const j = before ? secs.findIndex(x => x.name === before) : -1;
    const s = { name, text: val };
    if (j >= 0) secs.splice(j, 0, s); else secs.push(s);
  }
  return joinSections(secs);
}
export function appendToSection(body, name, line) {
  const cur = getSection(body, name);
  return setSection(body, name, cur ? `${cur}\n${line}` : line, { before: null });
}
export function joinSections(secs) {
  const parts = [];
  for (const s of secs) {
    if (!s.name) { if (s.text) parts.push(s.text); continue; }
    parts.push(`## ${s.name}\n${s.text ? s.text + '\n' : ''}`);
  }
  return parts.join('\n').replace(/\n{3,}/g, '\n\n');
}
export function stripSection(body, name) {
  return joinSections(sections(body).filter(s => s.name !== name));
}

export function setAuto(body, text) {
  const block = `${AUTO_START}\n${String(text).replace(/\s+$/, '')}\n${AUTO_END}`;
  const a = body.indexOf('<!-- hub:auto:start');
  const b = body.indexOf(AUTO_END);
  if (a >= 0 && b > a) return body.slice(0, a) + block + body.slice(b + AUTO_END.length);

  return setSection(body, '现状', block, { before: sections(body).some(s => s.name === '备注') ? '备注' : '记录' });
}
export function getAuto(body) {
  const a = body.indexOf('<!-- hub:auto:start');
  const b = body.indexOf(AUTO_END);
  if (a < 0 || b < a) return '';
  return body.slice(body.indexOf('\n', a) + 1, b).replace(/\s+$/, '');
}
