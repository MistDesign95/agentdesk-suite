import path from 'node:path';
import { entrySlots } from './entry.mjs';
import { projOf } from './chain.mjs';
import { OPEN_R, PROJECT_EXT } from './schema.mjs';
import { idCompare, splitList } from './util.mjs';

export function shotIds(value) {
  return [...new Set(splitList(value).flatMap(part => part.split(/\s+/)).map(part => part.toLowerCase()).filter(Boolean))];
}

const cardId = value => String(value ?? '').trim().toUpperCase();

export function checkRequirementParent(id, parent, read) {
  const seen = new Set([id]);
  for (let current = cardId(parent); current;) {
    if (seen.has(current)) throw new Error(`不能把 ${id} 挂到 ${parent}：上级需求会形成循环（${current}）`);
    const card = /^R\d{3,}$/.test(current) ? read(current) : null;
    if (card?.type !== 'R') throw new Error(`找不到上级需求 ${current}，请使用本项目的 R 编号`);
    seen.add(current);
    current = cardId(card.fields.上级);
  }
}

export function checkVersionLine(root, fields, lines, versions, requirements) {
  const line = cardId(fields.线);
  if (!/^L\d+$/.test(line)) return;
  const key = file => {
    const normalized = path.resolve(root, file.replace(/[/\\]/g, path.sep));
    return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
  };
  const isProject = file => PROJECT_EXT.includes(path.extname(file).toLowerCase());
  const declarations = new Map();
  const history = new Map();
  const scopedLines = new Set(lines.filter(line => shotIds(line.fields.镜头).length).map(line => line.id));
  for (const req of requirements) {
    if (req.fields.线 && (req.fields.上级 || shotIds(req.fields.镜头).length)) scopedLines.add(cardId(req.fields.线));
  }
  function add(owners, id, files) {
    for (const file of splitList(files, { paths: true }).filter(isProject)) {
      const normalized = key(file);
      if (!owners.has(normalized)) owners.set(normalized, new Set());
      owners.get(normalized).add(id);
    }
  }
  for (const existing of lines) add(declarations, existing.id, existing.fields.路径);
  for (const existing of versions) {
    const owner = cardId(existing.fields.线);
    if (/^L\d+$/.test(owner)) add(history, owner, existing.fields.文件);
  }
  for (const file of splitList(fields.文件, { paths: true }).filter(isProject)) {
    const normalized = key(file);
    const declared = declarations.get(normalized);
    const recorded = history.get(normalized);
    const owners = declared || (recorded && (scopedLines.has(line) || [...recorded].some(owner => scopedLines.has(owner))) ? recorded : null);
    if (owners && !owners.has(line)) {
      throw new Error(`工程「${file}」已归 ${[...owners].join('、')}，不能登记到 ${line}。续接请用原执行线；新开请指定另一份工程文件。`);
    }
  }
}

const belongsTo = card => cardId(card.fields.线);
const label = (card, name = '标题') => ({ id: card.id, 标题: card.fields[name] || card.id, 状态: card.fields.状态 || '' });

export function indexShots(cards) {
  const requirements = cards.filter(card => card.type === 'R');
  const reqs = new Map(requirements.map(card => [card.id, card]));
  const lines = cards.filter(card => card.type === 'L');
  const versions = cards.filter(card => card.type === 'V');
  const requirementShots = new Map();
  for (const req of requirements) {
    let current = req;
    const seen = new Set();
    let shots = [];
    while (current && !seen.has(current.id)) {
      shots = shotIds(current.fields.镜头);
      if (shots.length) break;
      seen.add(current.id);
      current = reqs.get(cardId(current.fields.上级));
    }
    requirementShots.set(req.id, shots);
  }
  const versionShots = new Map(versions.map(version => [version.id, [...new Set(splitList(version.fields.解决)
    .flatMap(id => requirementShots.get(cardId(id)) || []))]]));
  const lineShots = new Map(lines.map(line => [line.id, new Set(shotIds(line.fields.镜头))]));
  for (const card of [...requirements, ...versions]) {
    const shots = lineShots.get(belongsTo(card));
    if (shots) for (const shot of (requirementShots.get(card.id) ?? versionShots.get(card.id))) shots.add(shot);
  }
  const allShots = [...new Set([...requirementShots.values(), ...lineShots.values()].flatMap(shots => [...shots]))]
    .sort((a, b) => Number(!/^sc\d/.test(a)) - Number(!/^sc\d/.test(b)) || a.localeCompare(b, 'zh-CN', { numeric: true }));
  return { requirements, lines, versions, requirementShots, versionShots, lineShots, allShots };
}

export function shotSummaries(index) {
  return index.allShots.map(镜头 => {
    const reqs = index.requirements.filter(req => index.requirementShots.get(req.id).includes(镜头));
    return { 镜头, 需求数: reqs.length, 未闭环: reqs.filter(req => OPEN_R.includes(req.fields.状态)).length,
      执行线: index.lines.filter(line => index.lineShots.get(line.id).has(镜头)).map(line => line.id) };
  });
}

function versionRow(index, version) {
  return { ...label(version), 镜头: index.versionShots.get(version.id), 文件: splitList(version.fields.文件, { paths: true }), 解决: splitList(version.fields.解决) };
}

export function shotLine(index, line) {
  const versions = index.versions.filter(v => belongsTo(v) === line.id).sort((a, b) => idCompare(b.id, a.id));
  return { ...label(line, '名称'), 镜头: [...index.lineShots.get(line.id)], 版本: versions.map(v => versionRow(index, v)) };
}

export function shotDetail(index, shot, { unassigned = false } = {}) {
  const matches = shots => unassigned ? (shots.size ?? shots.length) === 0 : [...shots].includes(shot);
  const allReqs = index.requirements.filter(req => matches(index.requirementShots.get(req.id)));
  const roots = unassigned ? [] : allReqs.filter(req => !req.fields.上级 && !belongsTo(req));
  const children = allReqs.filter(req => !roots.includes(req));
  const linkedVersions = index.versions.filter(version => matches(index.versionShots.get(version.id)));
  const lineIds = new Set([...index.lines.filter(line => matches(index.lineShots.get(line.id))).map(line => line.id),
    ...children.map(belongsTo), ...linkedVersions.map(belongsTo)]);
  const groups = [...lineIds].sort(idCompare).map(id => {
    const line = index.lines.find(item => item.id === id);
    const versions = index.versions.filter(version => belongsTo(version) === id);
    const present = versions.filter(v => linkedVersions.includes(v)).sort((a, b) => idCompare(b.id, a.id));
    const current = [...new Map(entrySlots(id ? versions : present).map(slot => [slot.current.id, slot.current])).values()];
    const engineering = new Set(projOf({ fields: { 文件: line?.fields.路径 } }));
    const handovers = current.length ? [] : index.versions.filter(v => ['当前', '定稿'].includes(v.fields.状态) &&
      belongsTo(v) !== id && projOf(v).some(file => engineering.has(file))).sort((a, b) => idCompare(b.id, a.id));
    return { id, 名称: line?.fields.名称 || id || '未归线',
      需求: children.filter(req => belongsTo(req) === id).map(req => ({ ...label(req), 上级: req.fields.上级 || '', 对象: req.fields.对象 || '', 来源: req.fields.来源 || '' })),
      现行版本: current.map(v => versionRow(index, v)), 关联版本: present.map(v => versionRow(index, v)), 交接参考: handovers.map(v => versionRow(index, v)) };
  });
  return { 镜头: shot, 主需求: roots.map(req => label(req)), 执行线: groups };
}

export function formatShot(view) {
  const fmtVersion = version => `${version.id} ${version.标题}（${version.状态}${version.镜头.length ? `｜解决 ${version.镜头.join('、')}` : ''}）${version.文件.length ? ` · ${version.文件.join('、')}` : ''}`;
  const out = [`# 镜头 ${view.镜头}`, `主需求：${view.主需求.map(req => `${req.id} ${req.标题}（${req.状态}）`).join('、') || '尚未登记'}`];
  for (const line of view.执行线) {
    out.push(`\n## ${[line.id, line.名称].filter(Boolean).join(' ')}`);
    for (const req of line.需求) out.push(`- ${req.id} ${req.标题}（${req.状态}）${req.对象 ? `｜对象 ${req.对象}` : ''}${req.上级 ? `｜上级 ${req.上级}` : ''}${req.来源 ? `｜来源 ${req.来源}` : ''}`);
    out.push(`现行版本（整条线）：${line.现行版本.map(fmtVersion).join('；') || '无'}`);
    if (line.交接参考.length) out.push(`同工程交接参考：${line.交接参考.map(fmtVersion).join('；')}`);
    out.push(`关联本镜头的版本：${line.关联版本.map(fmtVersion).join('；') || '无'}`);
  }
  out.push('\n## 等用户判', ...(view.等用户判.length ? view.等用户判.map(item => `- ${item.id} ${item.说明}`) : ['无']));
  return out.join('\n');
}
