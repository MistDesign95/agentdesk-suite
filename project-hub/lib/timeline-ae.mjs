import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { aepFromAbsolute, fileDigest, saveTimelineSnapshot, selectedTimelineComp, snapshotCandidates } from './timeline.mjs';

async function evaluate(jsx, timeout = 30000) {
  const port = Number(process.env.AEB_CEP_PORT || 28160);
  const access = process.env.AEB_ACCESS || '';
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('请检查 AEB_CEP_PORT');
  if (!/^[A-Za-z0-9_-]{40,128}$/.test(access)) throw new Error('需按 MCP 接入说明启用 CEP 面板，并向启动台账的进程提供相同的 AEB_ACCESS');
  const bridge = 'http://127.0.0.1:' + port + '/exec';
  let response;
  try {
    response = await fetch(bridge, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeout + 3000),
      headers: { 'Content-Type': 'application/json', 'x-bridge-auth': access }, body: JSON.stringify({ jsx, timeout_ms: timeout }) });
  } catch (error) { throw new Error('AE Bridge 未响应。请打开 AE 和 AE Bridge 面板。', { cause: error }); }
  const data = await response.json();
  if (!response.ok || !data.ok) throw new Error(data.error?.msg || data.msg || `AE Bridge HTTP ${response.status}`);
  return data.result;
}

export async function captureTimeline(p, { delivery } = {}) {
  const jsx = fs.readFileSync(new URL('../ae/ae-timeline.jsx', import.meta.url), 'utf8');
  const slot = JSON.stringify(`__HUB_TIMELINE_${randomUUID()}`);
  const state = `$.global[${slot}]`;
  const guarded = script => `(function(){var before=${state};if(!before||!app.project.file||app.project.file.fsName!==before.data.file||app.project.dirty)throw new Error("AE project changed during capture");${script}}());`;
  const first = await evaluate('$.global.AEB_OUT=app.project.file&&!app.project.dirty?app.project.file.fsName:null;', 7000);
  if (!first) throw new Error('请先保存当前 AE 工程');
  const file = aepFromAbsolute(p, first);
  const signature = `${file.stat.size}:${file.stat.mtimeMs}`;
  try {
    const meta = await evaluate(`var HUB_TIMELINE_SLOT=${slot};\n${jsx}`);
    if (meta.file !== first) throw new Error('AE 已切换到另一份工程，请重试');
    const comps = await pages('before.data.comps', meta.comps);
    const rows = await pages('before.data.rows', meta.rows);
    const candidates = snapshotCandidates(meta, comps, rows, delivery, selectedTimelineComp(p, file.path));
    const projections = {};
    const compIndex = new Map(comps.map(comp => [comp.id, comp]));
    for (const { compId } of candidates) {
      const comp = compIndex.get(compId);
      const frames = Math.round(comp.fps * comp.duration);
      const stride = 240;
      for (let start = 0; start < frames; start += stride) {
        const count = await evaluate(guarded(`before.projected=before.projectFrames(${compId},${start},${start + stride});$.global.AEB_OUT=before.projected?before.projected.length:null;`), 30000);
        if (count === null) break;
        const ranges = projections[compId] ||= {};
        for (const [branch, batch] of await pages('before.projected', count)) {
          const previous = ranges[branch] ||= [];
          const last = previous.at(-1);
          if (last && last[1] === batch[0][0]) last[1] = batch.shift()[1];
          previous.push(...batch);
        }
      }
    }
    const hash = fileDigest(file.abs, file.stat);
    saveTimelineSnapshot(p, file.path, { signature, size: file.stat.size, hash, comps, rows, candidates, projections, renders: meta.renders });
    return { aep: file.path, candidates, compositions: comps.length, layers: rows.length };
  } finally {
    await evaluate(`delete ${state};$.global.AEB_OUT=true;`, 4500).catch(() => {});
  }

  async function pages(key, count) {
    if (!Number.isSafeInteger(count) || count < 0) throw new Error('AE 返回的时间线摘要不完整');
    const items = [];
    const pageSize = 48;
    for (let offset = 0; offset < count; offset += pageSize) {
      const page = await evaluate(guarded(`$.global.AEB_OUT=${key}.slice(${offset},${offset + pageSize});`), 7000);
      if (!Array.isArray(page) || page.length !== Math.min(pageSize, count - offset)) throw new Error('AE 返回的时间线数据页不完整');
      items.push(...page);
    }
    return items;
  }
}
