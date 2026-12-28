/**
 * quota-board · 内核（无第三方依赖）
 * 职责：配置装载 · 探针调度 · 按服务分类落盘 · 日志追加 · 按需懒刷新
 * 落盘纪律：每个服务一个目录，日志绝不合并。
 *   logs/<服务id>/YYYY-MM-DD.jsonl     取数日志（每次探针一行）
 *   data/<服务id>/latest.json          最新快照（面板直接读它）
 *   data/manual/<服务id>.json          手动条目（手填服务的值 + 手动覆盖）
 *   logs/system/YYYY-MM-DD.jsonl       本工具自身的操作审计（与外部调用分开）
 *   logs/http/YYYY-MM-DD.jsonl         HTTP 访问日志（谁来过）
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const ROOT = path.dirname(fileURLToPath(import.meta.url));
export const CONFIG_PATH = path.join(ROOT, 'config.json');
export const SCHEMA_VERSION = 1;

const ADAPTERS = ['manual'];

export function loadConfig() {
  const cfg = JSON.parse(fs.readFileSync(fs.existsSync(CONFIG_PATH) ? CONFIG_PATH : path.join(ROOT, 'config.example.json'), 'utf8'));
  if (cfg.schemaVersion !== SCHEMA_VERSION) {
    throw new Error(`config.json schemaVersion=${cfg.schemaVersion}，本内核只认 ${SCHEMA_VERSION}`);
  }
  if (cfg.providers.some(p=>!(/^[a-z][a-z0-9_-]*$/.test(p.id)) || ['http','system'].includes(p.id) || !ADAPTERS.includes(p.adapter))) throw Error('检查服务 ID 与适配器');
  return cfg;
}

export function dataDir(cfg) { return path.resolve(ROOT, cfg.paths?.dataDir || 'data'); }
export function logDir(cfg) { return path.resolve(ROOT, cfg.paths?.logDir || 'logs'); }

export function ensureDir(dir) { fs.mkdirSync(dir, { recursive: true }); return dir; }

export function nowIso() { return new Date().toISOString(); }

/** 本机时区的 YYYY-MM-DD（日志按本机日期切分，人读友好） */
export function localDay(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function appendJsonl(file, obj) {
  ensureDir(path.dirname(file));
  const line = JSON.stringify(obj);
  // Windows 上 appendFileSync 对 <4KB 的单次写在实践中原子；条目刻意保持小
  fs.appendFileSync(file, line + '\n', 'utf8');
}

export function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

export function writeJson(file, obj) {
  ensureDir(path.dirname(file));
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

// ── 日志：两个通道，物理分开 ────────────────────────────────
export function logProvider(cfg, providerId, record) {
  const file = path.join(logDir(cfg), providerId, `${localDay()}.jsonl`);
  appendJsonl(file, { ts: nowIso(), ...record });
}

export function logSystem(cfg, record) {
  const file = path.join(logDir(cfg), 'system', `${localDay()}.jsonl`);
  appendJsonl(file, { ts: nowIso(), channel: 'system', ...record });
}

export function logHttp(cfg, record) {
  if (cfg.app?.requestLog === false) return;
  const file = path.join(logDir(cfg), 'http', `${localDay()}.jsonl`);
  appendJsonl(file, { ts: nowIso(), channel: 'http', ...record });
}

export function readLog(cfg, providerId, { day, limit = 100 } = {}) {
  const dir = path.join(logDir(cfg), providerId);
  if (!fs.existsSync(dir)) return { providerId, days: [], day: day || null, lines: [] };
  const days = fs.readdirSync(dir).filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f))
    .map((f) => f.replace('.jsonl', '')).sort().reverse();
  const useDay = day && days.includes(day) ? day : days[0];
  if (!useDay) return { providerId, days, day: null, lines: [] };
  const raw = fs.readFileSync(path.join(dir, `${useDay}.jsonl`), 'utf8').split('\n').filter(Boolean);
  const lines = raw.slice(-limit).map((l) => { try { return JSON.parse(l); } catch { return { raw: l }; } }).reverse();
  return { providerId, days, day: useDay, count: raw.length, lines };
}

/** 每服务「最后一行」的汇总（一眼看全部服务最近发生了什么） */
export function logHeadlines(cfg, providers, n = 3) {
  const out = [];
  for (const p of providers) {
    const l = readLog(cfg, p.id, { limit: n });
    out.push({ providerId: p.id, day: l.day, count: l.count ?? 0, lines: l.lines });
  }
  return out;
}

// ── 变化判定 ＋ 日志清理（无变化的每小时日志自动清，**产生变化的必须留档**）──
/**
 * 一次探针结果的「指纹」：只有数值/状态/错误/明细变了才算变化。
 * 时间戳四舍五入到分钟 —— 否则每次取数的毫秒差会fake成"变化"。
 */
export function signatureOf(o) {
  const m = (o.meters || []).map((x) => {
    const reset = x.resetAt ? String(x.resetAt).slice(0, 16) : '';
    return `${x.key}=${x.percent ?? ''}|${x.value ?? ''}|${x.remaining ?? ''}|${reset}|${x.detail ?? ''}`;
  }).join(';');
  const w = Object.entries(o.watched || {}).sort().map(([k, v]) => `${k}=${v}`).join(';');
  return [o.status || '', o.account || '', o.plan || '', o.error ? String(o.error).slice(0, 200) : '', m, w].join('||');
}

/** 上一次探针的指纹（只看最近 N 行，够用且便宜） */
function lastProbeSignature(cfg, providerId, scan = 40) {
  const l = readLog(cfg, providerId, { limit: scan });
  for (const x of l.lines || []) if (x.event === 'probe') return x.sig ?? null;
  return null;
}

/**
 * 清理一个日志目录：
 *  · 删除整份过期文件 —— 无变化的行连文件一起删（默认 7 天）
 *  · 压缩（就地删掉无变化行）—— 文件超保留期时执行；**`changed:true` 与所有非 probe 行一律保留**
 *  · `--evolve` 模式：把非 probe 行（手填/外部事件）搬进 `<日期>-events.jsonl` 后再删原文件
 * 只读不改：返回统计，调用方决定怎么记。
 */
export function compactProviderLogs(cfg, providerId, opt = {}) {
  const dir = path.join(logDir(cfg), providerId);
  const dayRe = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;
  const res = { providerId, scanned: 0, kept: 0, dropped: 0, removedFiles: [], compactedFiles: [], eventsMoved: 0, skipped: [] };
  if (!fs.existsSync(dir)) return res;
  const now = Date.now();
  const keepDefault = Number(cfg.app?.logKeepDays ?? 90);
  const keepUnch = Number(cfg.app?.logKeepDaysUnchanged ?? 7);
  const maxBytes = Number(cfg.app?.maxCompactedBytes ?? 8 * 1024 * 1024);
  const evolve = Boolean(opt.evolve);

  for (const f of fs.readdirSync(dir)) {
    const m = dayRe.exec(f);
    if (!m) continue;
    res.scanned++;
    const day = m[1];
    const file = path.join(dir, f);
    const ageDays = (now - Date.parse(`${day}T23:59:59`)) / 86400000;
    let raw;
    try { raw = fs.readFileSync(file, 'utf8'); } catch { continue; }
    const lines = raw.split('\n').filter((s) => s.trim());
    const parsed = lines.map((s) => { try { return JSON.parse(s); } catch { return null; } });
    const probes = parsed.filter((x) => x && x.event === 'probe');
    const others = parsed.filter((x) => x && x.event !== 'probe');
    const changed = probes.filter((x) => x.changed === true);
    // 升级前写的 probe 行没有 changed 字段（无法判断是否变化）⇒ 一律按下"变化"留档，宁保守不误删
    const legacy = probes.filter((x) => !('changed' in x));
    const unchanged = probes.filter((x) => 'changed' in x && x.changed !== true);

    // ① 无变化占绝大多数 且 已过"无变化保留期" ⇒ 整份删掉（只有确认过"全是无变化"的文件才删）
    if (probes.length > 0 && changed.length === 0 && legacy.length === 0 && others.length === 0 && ageDays > keepUnch && !evolve) {
      fs.unlinkSync(file);
      res.removedFiles.push(f);
      res.dropped += probes.length;
      continue;
    }
    // ② 已过全量保留期 ⇒ 就地删掉"确认无变化"的行（变化行与老格式行永久保留）
    if (ageDays <= keepDefault) continue;
    if (fs.statSync(file).size > maxBytes && !opt.force) { res.skipped.push(`${f}(超 ${Math.round(maxBytes / 1048576)}MB，加 force 才压)`); continue; }
    const keep = parsed.filter((x) => x && (x.event !== 'probe' || x.changed === true || !('changed' in x)));
    if (keep.length === parsed.filter(Boolean).length) continue; // 没有可压的

    if (evolve) {
      // 把非 probe 行搬进 -events.jsonl（保留原内容），再删原文件
      if (others.length) {
        const evFile = path.join(dir, `${day}-events.jsonl`);
        const old = fs.existsSync(evFile) ? fs.readFileSync(evFile, 'utf8') : '';
        fs.writeFileSync(evFile, old + keep.map((x) => JSON.stringify(x)).join('\n') + '\n', 'utf8');
        res.eventsMoved += others.length;
      }
      fs.unlinkSync(file);
      res.removedFiles.push(`${f}→${day}-events.jsonl`);
      res.dropped += unchanged.length;
      continue;
    }
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, keep.map((x) => JSON.stringify(x)).join('\n') + '\n', 'utf8');
    fs.renameSync(tmp, file);
    res.compactedFiles.push(f);
    res.kept += keep.length;
    res.dropped += unchanged.length;
  }
  return res;
}

function otherCount(others) { return others.filter((x) => x.event !== 'probe').length; }
/** 每个服务的日志清理（system / http 用同一套规则，但 system 里的非 probe 行永远保留） */
export function cleanupLogs(cfg, providerIds, opt = {}) {
  const out = { at: nowIso(), providers: [], system: null, http: null, totalDropped: 0 };
  for (const id of providerIds) {
    const r = compactProviderLogs(cfg, id, opt);
    out.totalDropped += r.dropped;
    if (r.removedFiles.length || r.compactedFiles.length || r.skipped.length) out.providers.push(r);
  }
  out.system = compactProviderLogs(cfg, 'system', opt);
  out.http = compactProviderLogs(cfg, 'http', opt);
  out.totalDropped += out.system.dropped + out.http.dropped;
  logSystem(cfg, {
    event: 'log-cleanup', dropped: out.totalDropped,
    removed: out.providers.reduce((a, r) => a + r.removedFiles.length, 0) + out.system.removedFiles.length + out.http.removedFiles.length,
    compacted: out.providers.reduce((a, r) => a + r.compactedFiles.length, 0) + out.system.compactedFiles.length + out.http.compactedFiles.length,
    keepUnchangedDays: Number(cfg.app?.logKeepDaysUnchanged ?? 7), keepAllDays: Number(cfg.app?.logKeepDays ?? 90),
  });
  return out;
}

/** 日志清理策略（给面板 / API 自述用） */
export function logPolicy(cfg) {
  return {
    rule: '每小时刷新产生的**无变化**记录自动清理；**产生变化的一定留档**（永不删变化行）',
    unchangedKeepDays: Number(cfg.app?.logKeepDaysUnchanged ?? 7),
    allKeepDays: Number(cfg.app?.logKeepDays ?? 90),
    changeKeepDays: Number(cfg.app?.logKeepDaysChange ?? 180),
    compactEverySec: Number(cfg.app?.compactEverySec ?? 3600),
    alwaysKept: ['手填/外部事件（manual-entry、/api/log 写入）', 'status 变化', '数值/百分比/剩余量/重置时刻/明细变化', '错误信息出现或变化', 'watch 明细变化'],
  };
}

// ── 手动条目 ────────────────────────────────────────────────
export function manualPath(cfg, providerId) {
  return path.join(dataDir(cfg), 'manual', `${providerId}.json`);
}
export function readManual(cfg, providerId) { return readJson(manualPath(cfg, providerId), null); }
export function writeManual(cfg, providerId, patch) {
  const prev = readManual(cfg, providerId) || { providerId, meters: {}, watched: {} };
  const next = {
    ...prev, ...patch,
    providerId,
    meters: { ...(prev.meters || {}), ...(patch.meters || {}) },
    watched: { ...(prev.watched || {}), ...(patch.watched || {}) },
    updatedAt: nowIso(),
  };
  writeJson(manualPath(cfg, providerId), next);
  return next;
}

// ── 探针 ────────────────────────────────────────────────────
const probeCache = new Map(); // adapter -> fn

async function loadProbe(adapter) {
  if (!ADAPTERS.includes(adapter)) throw new Error(`未知 adapter: ${adapter}（可用：${ADAPTERS.join(', ')}）`);
  if (!probeCache.has(adapter)) {
    const file = path.join(ROOT, 'providers', `${adapter}.mjs`);
    const mod = await import(pathToFileURL(file).href);
    if (typeof mod.probe !== 'function') throw new Error(`providers/${adapter}.mjs 没有导出 async probe()`);
    probeCache.set(adapter, mod.probe);
  }
  return probeCache.get(adapter);
}

export function latestPath(cfg, providerId) { return path.join(dataDir(cfg), providerId, 'latest.json'); }
export function readLatest(cfg, providerId) { return readJson(latestPath(cfg, providerId), null); }

export function listProviders(cfg) {
  return cfg.providers.map((p) => { const { adapterOptions, ...rest } = p; return rest; });
}

export function getProvider(cfg, id) {
  const p = cfg.providers.find((x) => x.id === id);
  if (!p) {
    const e = new Error(`没有这个服务：${id}。已登记：${cfg.providers.map((x) => x.id).join(', ')}`);
    e.code = 'NO_PROVIDER';
    throw e;
  }
  return p;
}

/**
 * 跑一次探针并落盘。
 * @param {object} cfg
 * @param {string} id 服务 id
 * @param {{trigger?: string, actor?: string}} opt
 */
export async function probeProvider(cfg, id, opt = {}) {
  const p = getProvider(cfg, id);
  const trigger = opt.trigger || 'manual';
  const actor = opt.actor || 'local';
  const t0 = Date.now();
  let result;
  try {
    const probe = await loadProbe(p.adapter);
    result = await probe({ provider: { ...p, base: ROOT }, appCfg: cfg, root: ROOT });
    if (!result || typeof result !== 'object') throw new Error('探针没有返回对象');
  } catch (err) {
    result = {
      status: 'error',
      meters: [],
      watched: {},
      note: `探针异常：${err.message}`,
      error: { message: String(err.message || err), stack: String(err.stack || '').split('\n').slice(0, 3).join(' | ') },
    };
  }
  result = normalizeResult(result, p);
  const elapsedMs = Date.now() - t0;
  const prevSig = lastProbeSignature(cfg, p.id);          // 必须在写入本行之前读
  const sig = signatureOf({ ...result, ts: undefined });
  const changed = prevSig !== sig;                          // 首次（无历史）算"有变化"，留档
  const stamp = {
    providerId: p.id,
    name: p.name,
    category: p.category,
    kind: p.kind,
    adapter: p.adapter,
    trigger,
    actor,
    elapsedMs,
    ts: nowIso(),
    changed,
    ...result,
  };
  writeJson(latestPath(cfg, p.id), stamp);
  logProvider(cfg, p.id, {
    event: 'probe',
    ts: stamp.ts,               // 探针自己的时刻：自动刷新的到期判据看它，不看手填时间（见 server.mjs dueProviders）
    trigger,
    actor,
    status: stamp.status,
    elapsedMs,
    changed,                    // ★ 清理判据：changed:true 的行**永不删**
    sig,                        // 指纹：只有它变了才算"产生变化"
    meters: stamp.meters.map((m) => ({
      key: m.key,
      label: m.label,
      percent: m.percent ?? null,
      value: m.value ?? null,
      unit: m.unit ?? null,
      remaining: m.remaining ?? null,
      resetAt: m.resetAt ?? null,
    })),
    watched: stamp.watched,
    note: stamp.note ?? null,
    error: stamp.error ? stamp.error.message : null,
  });
  return stamp;
}

function normalizeResult(r, p) {
  const meters = Array.isArray(r.meters) ? r.meters : [];
  return {
    status: ['ok', 'warn', 'error', 'manual', 'mixed', 'stale'].includes(r.status) ? r.status : 'ok',
    meters: meters.map((m, i) => ({
      key: m.key || m.label || `meter${i}`,
      label: m.label || m.key || `指标${i + 1}`,
      percent: Number.isFinite(m.percent) ? Math.max(0, Math.min(100, m.percent)) : null,
      percentBasis: m.percentBasis || (m.percent != null ? 'used' : null),
      value: m.value ?? null,
      remaining: m.remaining ?? null,
      unit: m.unit ?? null,
      windowHours: m.windowHours ?? null,
      resetAt: m.resetAt ?? null,
      detail: m.detail ?? null,
    })),
    watched: r.watched && typeof r.watched === 'object' ? r.watched : {},
    account: r.account ?? p.account ?? '',
    plan: r.plan ?? '',
    note: r.note ?? '',
    error: r.error ?? null,
    source: r.source ?? '',
    fetchedAt: nowIso(),
  };
}

/** 组装面板要的一条记录（不触发探针） */
export function viewProvider(cfg, id) {
  const p = getProvider(cfg, id);
  const latest = readLatest(cfg, id);
  const manual = readManual(cfg, id);
  const staleHours = Number(cfg.app?.manualStaleHours ?? 24);
  let status = latest?.status || (p.kind === 'manual' ? 'manual' : 'unknown');
  let meters = latest?.meters || [];
  let ageHours = latest ? (Date.now() - Date.parse(latest.fetchedAt || latest.ts)) / 3.6e6 : null;
  const scanMs = latest?.ts ? Date.parse(latest.ts) : 0;
  const manualHasValues = Boolean(manual && Object.keys(manual.meters || {}).length);

  // ⚠️ 手填不做「时间竞赛」：只要手填里有值，就永远压住自动值
  //    手填没写到的 key 仍由自动快照补齐。
  if (manualHasValues) {
    const autoMeters = latest?.meters || [];
    meters = mergeMeters(autoMeters, manual.meters || {});
    ageHours = (Date.now() - Date.parse(manual.updatedAt || 0)) / 3.6e6;
    // 状态要诚实：整张卡都是手填 ⇒ manual；自动值还在、只被手填补了点 ⇒ mixed；超过过期线 ⇒ stale
    const allManual = meters.length > 0 && meters.every((m) => m.fromManual);
    status = allManual && p.kind === 'manual' ? 'manual' : 'mixed';
  }
  if ((status === 'ok' || status === 'mixed' || status === 'manual') && ageHours != null && ageHours > staleHours) status = 'stale';

  return {
    ...listProviders(cfg).find((x) => x.id === id),
    status,
    meters,
    watched: { ...(latest?.watched || {}), ...(manual?.watched || {}) },
    account: latest?.account || p.account || '',
    plan: latest?.plan || '',
    note: joinNotes(latest?.note, manual?.note, p.note),
    // source 说明"数从哪来"：有手填值就标 manual（并保留自动通道的名称为 manualSource）
    source: manualHasValues ? 'manual' : (latest?.source || (p.kind === 'manual' ? 'manual' : '')),
    manualSource: manualHasValues && latest?.source && latest.source !== 'manual' ? latest.source : null,
    fromManual: manualHasValues,
    fetchedAt: manualHasValues ? manual.updatedAt : (latest?.fetchedAt || null),
    scanAt: latest?.ts || null,          // 上次自动探针时刻（看"探针还活着吗"用这个）
    scanStatus: latest?.status || null,
    manualStaleHours: staleHours,
    ageHours: ageHours == null ? null : Math.round(ageHours * 10) / 10,
    stale: ageHours != null && ageHours > staleHours,
    elapsedMs: latest?.elapsedMs ?? null,
    error: latest?.error ? latest.error.message : null,
  };
}

/** 备注去重合并：完全重复、以及"原文包含在另一条里"的情况都只留最完整那条 */
function joinNotes(...notes) {
  const list = notes.map((n) => String(n ?? '').trim()).filter(Boolean);
  const uniq = [...new Set(list)];
  return uniq.filter((n) => !uniq.some((o) => o !== n && o.includes(n))).join(' ／ ');
}

function mergeMeters(autoMeters, manualMeters) {  const byKey = new Map(autoMeters.map((m) => [m.key, { ...m }]));
  for (const [key, mv] of Object.entries(manualMeters)) {
    const base = byKey.get(key) || { key, label: mv.label || key };
    byKey.set(key, {
      ...base,
      ...mv,
      key,
      label: mv.label || base.label || key,
      percent: mv.percent ?? (mv.used != null && mv.total ? Math.round((mv.used / mv.total) * 1000) / 10 : base.percent),
      fromManual: true,
      detail: mv.detail ?? base.detail ?? null,
    });
  }
  return [...byKey.values()];
}

/** 把最新快照 ×  全部服务一次性返回（含是否需要刷新） */
export function viewAll(cfg) {  const now = Date.now();
  return cfg.providers.map((p) => {
    const v = viewProvider(cfg, p.id);
    const dueInSec = p.kind === 'auto' && p.refreshSec > 0 && v.fetchedAt
      ? Math.max(0, Math.round((Date.parse(v.fetchedAt) + p.refreshSec * 1000 - now) / 1000))
      : null;
    return { ...v, dueInSec };
  });
}

/** 后台按各自 refreshSec 懒刷新（服务器启动时挂一次；不阻塞请求） */
export function startAutoRefresh(cfg, { onError = () => {} } = {}) {
  const timers = [];
  for (const p of cfg.providers) {
    if (p.kind !== 'auto' || !(p.refreshSec > 0)) continue;
    const tick = async () => {
      try { await probeProvider(cfg, p.id, { trigger: 'auto' }); }
      catch (e) { onError(p.id, e); }
    };
    const t = setInterval(tick, p.refreshSec * 1000);
    t.unref?.();
    timers.push(t);
  }
  return () => timers.forEach(clearInterval);
}
