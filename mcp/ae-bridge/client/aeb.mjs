#!/usr/bin/env node
import fs from 'node:fs';
import { beforeNewJob, earlyStall, resolveBridgeHome, authHeaders, startupAdvice } from './preflight.mjs';
import http from 'node:http';
import path from 'node:path';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const HOME = resolveBridgeHome();
const CEP_PORT = Number(process.env.AEB_CEP_PORT || 28160);
const Q = path.join(HOME, 'queue');
const INBOX = path.join(Q, 'inbox');
const OUTBOX = path.join(Q, 'outbox');
const SCRIPTS = path.join(Q, 'scripts');
const DONE = path.join(Q, 'done');
const CTL = path.join(Q, 'ctl');
const ALIVE = path.join(Q, 'alive.json');

const HEARTBEAT_THROTTLE_MS = 5000;   // must match AEB_HB in ae_bridge.jsx
const STALE_AFTER_MS = 15000;         // 3 missed beats => stale
const BUSY_QUEUE_MAX_IDLE_MS = 600000; // allow queuing behind an active long task up to 10 min

/* ------------------------------------------------------------------ utils */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const toAePath = (p) => String(p).replace(/\\/g, '/');
const nowMs = () => Date.now();
const escAsciiJs = (s) => String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r/g, '\\r').replace(/\n/g, '\\n').replace(/[^\x20-\x7E]/g, (ch) => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'));

function ensureDirs() {
  for (const d of [Q, INBOX, OUTBOX, SCRIPTS, DONE, CTL,
                   path.join(Q, 'tasks'), path.join(Q, 'cancel')]) {
    fs.mkdirSync(d, { recursive: true });
  }
}

function writeAtomic(file, text) {
  const rand = Math.random().toString(36).slice(2, 8);
  const tmp = `${file}.${process.pid}.${rand}.tmp`;
  fs.writeFileSync(tmp, text, 'utf8');
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (e) {
      lastErr = e;
      try {
        fs.rmSync(file, { force: true });
        fs.renameSync(tmp, file);
        return;
      } catch (e2) {
        lastErr = e2;
        if (attempt < 2) sleepSync(20 * (attempt + 1));
      }
    }
  }
  try { fs.rmSync(tmp, { force: true }); } catch {}
  throw lastErr;
}

function readJsonSafe(file) {
  try {
    if (!fs.existsSync(file)) return null;
    const t = fs.readFileSync(file, 'utf8');
    if (!t || !t.trim()) return null;
    return JSON.parse(t);
  } catch {
    return null;
  }
}

let seq = 0;
function nextId() {
  const ms = nowMs();
  const pid = process.pid % 100000;
  seq = (seq + 1) % 1000;
  const rand = Math.floor(Math.random() * 46656).toString(36).padStart(3, '0');
  return (
    'r' +
    String(ms).padStart(13, '0') +
    String(pid).padStart(5, '0') +
    String(seq).padStart(3, '0') +
    rand
  );
}

/* -------------------------------------------------------- ES3 trap scanner */

/* ExtendScript is ES3. Every ES6+ construct below fails inside AE - often as a
   syntax error that raises a MODAL dialog and blocks all later deliveries.
   This is a static pre-flight, not a proof; it only flags. */
const ES6_TRAPS = [
  [/=>/, 'arrow function (=>)'],
  [/\blet\s+[A-Za-z_$]/, 'let declaration'],
  [/\bconst\s+[A-Za-z_$]/, 'const declaration'],
  [/`/, 'template literal (`)'],
  [/\.\.\./, 'spread/rest (...)'],
  [/\bclass\s+[A-Za-z_$]/, 'class declaration'],
  [/\basync\s+[A-Za-z_$]/, 'async function'],
  [/\bawait\s/, 'await'],
  [/\bJSON\s*\.\s*(?:parse|stringify)\s*\(/, 'JSON object (ABSENT in ExtendScript)'],
  [/\bPromise\b/, 'Promise'],
  [/\bObject\s*\.\s*(?:assign|keys|entries)\s*\(/, 'ES6 Object.*'],
  [/\bArray\s*\.\s*(?:from|of|isArray)\s*\(/, 'ES6 Array.*'],
  [/\.\s*(?:includes|startsWith|endsWith|padStart|padEnd)\s*\(/, 'ES6 String/Array method'],
  [/\bfor\s*\(\s*(?:let|const)\b/, 'for(let|const ...)'],
];

function stripComments(code) {
  return String(code)
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1 ');
}

// Remove quoted text before checking syntax.
function stripStrings(code) {
  return String(code)
    .replace(/'(?:[^'\\]|\\.)*'/g, "''")
    .replace(/"(?:[^"\\]|\\.)*"/g, '""');
}

function scanEs3(code) {
  const bare = stripStrings(stripComments(code));
  const hits = [];
  for (const [re, label] of ES6_TRAPS) {
    const m = bare.match(re);
    if (m) {
      const idx = bare.indexOf(m[0]);
      const line = bare.slice(0, idx).split('\n').length;
      hits.push({ line, what: label, text: m[0] });
    }
  }
  return hits;
}

const SAFETY_WARNINGS = [
  [/\bendSuppressDialogs\s*\(\s*true\s*\)/, 'endSuppressDialogs(true) pops queued modal dialogs; bridge manages suppression automatically'],
  [/\b(?:alert|confirm|prompt)\s*\(/, 'modal UI call (alert/confirm/prompt) blocks AE main thread and bridge'],
  [/\bthisComp\s*\.\s*layer\s*\(\s*\d+\s*\)/, 'numeric layer index in expression breaks if layers reorder; use layer("name") instead'],
];

function scanWarnings(code) {
  const noComments = stripComments(code);
  const bare = stripStrings(noComments);
  const hits = [];
  for (let idxRule = 0; idxRule < SAFETY_WARNINGS.length; idxRule++) {
    const [re, label] = SAFETY_WARNINGS[idxRule];
    /* Layer index pattern often lives inside expression strings, so check noComments for rule 2 */
    const target = idxRule === 2 ? noComments : bare;
    const m = target.match(re);
    if (m) {
      const idx = target.indexOf(m[0]);
      const line = target.slice(0, idx).split('\n').length;
      hits.push({ line, what: label, text: m[0] });
    }
  }
  return hits;
}

function checkSyntax(code, name) {
  try {
    new vm.Script(code, { filename: name });
    return { ok: true, error: null };
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  }
}

/* ------------------------------------------------------------- bridge I/O */

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) { /* fallback */ }
  }
}

function readAlive() {
  /* ExtendScript aebWriteAtomic does remove() then copy(tmp -> alive.json),
     leaving a brief millisecond gap where alive.json may not exist. Fall back
     to alive.json.tmp and retry briefly before declaring absent. */
  for (let i = 0; i < 4; i++) {
    const a = readJsonSafe(ALIVE);
    if (a) return a;
    const tmp = readJsonSafe(`${ALIVE}.tmp`);
    if (tmp) return tmp;
    if (i < 3) sleepSync(40);
  }
  return null;
}

function isUserStopped(a) {
  return !!(a && a.alive === false && (a.reason === 'user_stop' || a.stopped));
}

function bridgeState() {
  const a = readAlive();
  if (!a) return { state: 'absent', ageMs: null, alive: null, reason: null };
  const ageMs = a.tsMs ? nowMs() - a.tsMs : null;
  if (isUserStopped(a)) {
    return { state: 'stopped', ageMs, alive: a, reason: a.reason || 'user_stop' };
  }
  const fresh = ageMs !== null && ageMs >= 0 && ageMs < STALE_AFTER_MS &&
    (!earlyStall(a) || a.busy || ageMs < HEARTBEAT_THROTTLE_MS + 1500);
  if (fresh && a.ready === false) {
    return { state: 'starting', ageMs, alive: a, reason: 'waiting_for_first_tick' };
  }
  return { state: fresh ? 'alive' : 'stale', ageMs, alive: a, reason: null };
}

function fileMtimeMs(file) {
  try { return fs.statSync(file).mtimeMs; } catch { return null; }
}

function probeHostDialogs() {
  const script = path.join(HOME, 'scripts', 'ae-probe-dialogs.ps1');
  if (!fs.existsSync(script)) {
    return { available: false, reason: 'probe script not found', script };
  }
  try {
    const r = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-File', script],
      { encoding: 'utf8', timeout: 4000, windowsHide: true }
    );
    if (r.error) return { available: false, reason: String(r.error.message || r.error) };
    const raw = String(r.stdout || '').trim();
    if (!raw) return { available: false, reason: (r.stderr || 'empty output').trim().slice(0, 200) };
    const parsed = JSON.parse(raw);
    return { available: true, ...parsed };
  } catch (e) {
    return { available: false, reason: String(e.message || e) };
  }
}

function cepHttpCall(method, urlPath, bodyObj, timeoutMs = 4000) {
  return new Promise((resolve) => {
    const data = bodyObj === undefined ? null : JSON.stringify(bodyObj);
    const headers = data
      ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }
      : {};
    try { Object.assign(headers, authHeaders()); }
    catch { return resolve({reachable:false,reason:'Optional CEP authentication not configured'}); }
    const req = http.request(
      { host: '127.0.0.1', port: CEP_PORT, path: urlPath, method, headers },
      (res) => {
        let buf = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { buf += c; });
        res.on('end', () => {
          let body = null;
          try { body = JSON.parse(buf); } catch { body = buf; }
          resolve({ reachable: true, status: res.statusCode, body });
        });
      }
    );
    req.on('error', (e) => resolve({ reachable: false, error: e.message }));
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`cep timeout after ${timeoutMs}ms`));
    });
    if (data) req.write(data);
    req.end();
  });
}

async function probeCepGateway(timeoutMs = 1500) {
  return await cepHttpCall('GET', '/health', undefined, timeoutMs);
}

function activeTaskDetail(a) {
  if (!a || !a.busy || !a.currentReqId) return null;
  const id = String(a.currentReqId);
  const tj = readJsonSafe(path.join(TASKS, `${id}.json`));
  const logMt = fileMtimeMs(path.join(TASKS, `${id}.log`));
  const pctMt = fileMtimeMs(path.join(TASKS, `${id}.pct`));
  let latestActivityMs = a.currentStartedTsMs || a.tsMs || 0;
  if (logMt && logMt > latestActivityMs) latestActivityMs = logMt;
  if (pctMt && pctMt > latestActivityMs) latestActivityMs = pctMt;
  const hasRes = fs.existsSync(path.join(OUTBOX, `${id}.res`));
  return {
    id,
    status: tj?.status || (hasRes ? 'done' : 'running'),
    startedTsMs: a.currentStartedTsMs || tj?.startedTsMs || null,
    progress: tj?.progress || null,
    latestActivityMs: latestActivityMs || null,
    idleMs: latestActivityMs ? nowMs() - latestActivityMs : null,
    hasRes,
  };
}

function requestDisposition(id) {
  const clean = String(id || '').trim();
  if (!clean || !/^[A-Za-z0-9_-]+$/.test(clean)) {
    return { id: clean, disposition: 'unknown', safeToResubmit: false, error: 'invalid request id' };
  }
  const reqFile = path.join(INBOX, `${clean}.req`);
  const doneFile = path.join(DONE, `${clean}.req`);
  const resFile = path.join(OUTBOX, `${clean}.res`);
  const taskFile = path.join(TASKS, `${clean}.json`);

  const hasRes = fs.existsSync(resFile);
  const hasReq = fs.existsSync(reqFile);
  const claimed = fs.existsSync(path.join(INBOX, clean + '.running'));
  const hasDone = fs.existsSync(doneFile);
  const task = readJsonSafe(taskFile);
  const st = bridgeState();

  if (hasRes) {
    const resObj = readJsonSafe(resFile);
    return {
      id: clean,
      disposition: 'done',
      safeToResubmit: false,
      ok: resObj?.ok ?? null,
      ms: resObj?.ms ?? null,
      status: task?.status || (resObj?.ok ? 'done' : 'error'),
      note: 'Completed; inspect outbox result via `aeb result <id>`.',
    };
  }
  if (task && task.status === 'running' && !hasDone) {
    const active = !!(st.alive && st.alive.busy && st.alive.currentReqId === clean);
    return {
      id: clean,
      disposition: active || (!task.session && st.state === 'alive') ? 'running' : 'uncertain',
      safeToResubmit: false,
      startedTsMs: task.startedTsMs || null,
      progress: task.progress || null,
      note: 'Task was picked up by AE and has not finished; do NOT auto-resubmit writes.',
    };
  }
  if (hasReq && !claimed && !hasDone && !task) {
    return {
      id: clean,
      disposition: 'queued',
      safeToResubmit: false,
      note: 'Still waiting in queue/inbox; do NOT re-enqueue.',
    };
  }
  if (hasDone || task || claimed) {
    return {
      id: clean,
      disposition: 'uncertain',
      safeToResubmit: false,
      note: 'Request left inbox without a final outbox response; inspect AE project state before any retry.',
    };
  }
  return {
    id: clean,
    disposition: 'unknown',
    safeToResubmit: false,
    note: 'No record for this request ID in queue (either never submitted or already pruned by GC); inspect AE project state before retrying.',
  };
}

async function diagnoseBridge(opts = {}) {
  const { probeHost = true, probeCep = true, dialogProbeOverride = null } = opts;
  const st = bridgeState();
  const pend = pendingCount();
  const activeTask = activeTaskDetail(st.alive);
  const dialogProbe = dialogProbeOverride !== null
    ? dialogProbeOverride
    : (probeHost ? probeHostDialogs() : { available: false, reason: 'probe skipped' });
  const cep = probeCep ? await probeCepGateway(1200) : { reachable: false, skipped: true };

  let diagnosis = st.state;
  let evidence = '';
  let nextAction = '';

  if (dialogProbe.available && dialogProbe.aeRunning === false) {
    diagnosis = 'ae_not_running';
    evidence = 'AfterFX process not found';
    nextAction = 'Start After Effects first; the Startup script will load ae-bridge automatically.';
  } else if (st.state === 'stopped') {
    diagnosis = 'stopped_by_user';
    evidence = `alive.json explicitly recorded reason=${st.reason || 'user_stop'}`;
    nextAction = 'Bridge was stopped intentionally. Re-arm with `node aeb.mjs recover --force` (if CEP panel is open) or `node aeb.mjs boot`.';
  } else if (dialogProbe.available && dialogProbe.modalBlocked === true) {
    diagnosis = 'modal_blocked';
    evidence = dialogProbe.evidence || 'modal dialog detected';
    nextAction = 'AE is blocked by a modal dialog. Inspect the listed dialog title/text and clear it manually before recovering or writing.';
  } else if (st.state === 'starting') {
    diagnosis = 'starting';
    evidence = 'Timer registered, waiting for the first queue poll.';
    nextAction = 'Check status again after AE finishes starting.';
  } else if (st.state === 'alive') {
    diagnosis = 'alive';
    evidence = `heartbeat fresh (${fmtAge(st.ageMs)} ago)`;
    nextAction = st.alive.driver === 'cep' ? 'CEP is servicing the queue while the timer is suspended.' : 'Ready.';
  } else if (st.state === 'absent') {
    diagnosis = 'absent';
    evidence = 'no alive.json in queue';
    nextAction = cep.reachable
      ? 'Try `node aeb.mjs recover` (CEP panel is listening) or `node aeb.mjs boot`.'
      : 'Deliver the bridge with `node aeb.mjs boot`.';
  } else if (activeTask && activeTask.status === 'running' && !activeTask.hasRes) {
    diagnosis = 'busy_long_task';
    evidence = `task ${activeTask.id} is running (idle ${fmtAge(activeTask.idleMs)})`;
    nextAction = `Wait for task ${activeTask.id} (\`node aeb.mjs log ${activeTask.id} --follow\` or \`aeb wait ${activeTask.id}\`). Do NOT re-enqueue writes.`;
  } else if (st.state === 'stale' && !st.alive?.busy && !st.alive?.currentReqId && earlyStall(st.alive)) {
    diagnosis = 'startup_stalled';
    evidence = `首次处理请求前心跳已停止 ${fmtAge(st.ageMs)}，timerId=${st.alive.timerId}，ticks=${st.alive.ticks}` +
      (cep.body?.recoveryPause ? '，CEP 暂停原因 ' + cep.body.recoveryPause : '');
    nextAction = startupAdvice;
  } else if (cep.body?.recoveryPause) {
    diagnosis = 'stale_unknown';
    evidence = 'CEP recovery paused: ' + cep.body.recoveryPause + ', last beat ' + fmtAge(st.ageMs) + ' ago';
    nextAction = 'Clear any AE dialog and wait for AE to become idle. Verify the window before one manual recover. Do not replay writes.';
  } else if (dialogProbe.available && dialogProbe.aeRunning === true && dialogProbe.probeState === 'window_invisible_or_isolated') {
    diagnosis = 'stale_unknown';
    evidence = `AfterFX (pid ${dialogProbe.pid}) running, but AE windows are not visible from this session (cannot rule out modal dialogs); heartbeat is ${fmtAge(st.ageMs)} old`;
    nextAction = 'Visually check AE on the desktop for modal dialogs first; once clear, run `node aeb.mjs recover`.';
  } else if (dialogProbe.available && dialogProbe.aeRunning === true && dialogProbe.modalBlocked === false && dialogProbe.mainWindowFound !== false) {
    diagnosis = 'stale_timer';
    evidence = `AfterFX (pid ${dialogProbe.pid}) running with main window enabled and no modal evidence, but heartbeat is ${fmtAge(st.ageMs)} old`;
    nextAction = cep.reachable
      ? 'Run `node aeb.mjs recover` to re-arm the AE timer in-place without restarting AE.'
      : 'Open Window > Extensions > AE Bridge HTTP then run `node aeb.mjs recover`, or run `node aeb.mjs boot`.';
  } else {
    diagnosis = 'stale_unknown';
    evidence = `heartbeat ${fmtAge(st.ageMs)} old (host dialog probe unavailable: ${dialogProbe.reason || 'n/a'})`;
    nextAction = cep.reachable
      ? 'Check AE for modal dialogs, then run `node aeb.mjs recover`.'
      : 'Check AE for modal dialogs and running state, then run `node aeb.mjs recover` or `node aeb.mjs boot`.';
  }

  return {
    state: st.state,
    diagnosis,
    evidence,
    nextAction,
    ageMs: st.ageMs,
    pending: pend,
    home: HOME,
    alive: st.alive,
    activeTask,
    dialogs: (dialogProbe.available && Array.isArray(dialogProbe.dialogs)) ? dialogProbe.dialogs : [],
    dialogProbe,
    cep: cep.reachable ? { reachable: true, ...(cep.body || {}) } : { reachable: false, error: cep.error || null },
  };
}

async function recoverViaCep({ force = false, timeoutMs = 15000 } = {}) {
  return await cepHttpCall('POST', '/recover', { force: !!force, timeout_ms: Math.min(timeoutMs, 10000) }, timeoutMs);
}

function pendingCount() {
  try {
    return fs.readdirSync(INBOX).filter((f) => f.endsWith('.req')).length;
  } catch {
    return -1;
  }
}

/* Split into "put a request on the queue" and "wait for its answer", because
   the async path needs the first half without the second. */
function enqueue(opts) {
  ensureDirs();
  const id = nextId();
  let effectiveMode = opts.mode;
  let sp = opts.scriptPath || null;

  if (opts.mode === 'file') {
    /* Always copy the payload into the queue's own scripts dir. Keeping every
       request body in one place means the AE side never has to chase paths
       that might move, and avoids line-based escaping entirely. */
    let body;
    try {
      body = fs.readFileSync(opts.scriptPath, 'utf8');
    } catch (e) {
      return { id, error: `cannot read ${opts.scriptPath}: ${e.message}`, stage: 'read' };
    }
    const syntax = checkSyntax(body, opts.scriptPath);
    if (!syntax.ok) {
      return { id, error: syntax.error, stage: 'preflight-syntax' };
    }
    const traps = scanEs3(body);
    sp = path.join(SCRIPTS, `${id}.jsx`);
    writeAtomic(sp, body);
    if (!opts.quiet && traps.length) {
      process.stderr.write(
        `[aeb] WARN ES3 traps in ${path.basename(opts.scriptPath)}:\n` +
          traps.map((t) => `        L${t.line}  ${t.what}  ->  ${t.text}`).join('\n') +
          '\n'
      );
    }
  } else if (opts.mode === 'code') {
    sp = path.join(SCRIPTS, `${id}.jsx`);
    writeAtomic(sp, opts.code);
    effectiveMode = 'file';   // never ship multi-line code over the line protocol
  }

  const lines = [`id=${id}`, `mode=${effectiveMode}`];
  if (opts.expectedSession) lines.push(`expectedSession=${opts.expectedSession}`);
  if (sp) lines.push(`script=${toAePath(sp)}`);
  if (opts.lib) lines.push(`lib=${toAePath(opts.lib)}`);
  if (opts.fn) lines.push(`fn=${opts.fn}`);
  if (opts.args) lines.push(`args=${opts.args}`);
  if (opts.reload) lines.push(`reload=1`);
  if (opts.async) lines.push(`async=1`);
  if (opts.timeoutMs) lines.push(`timeout=${opts.timeoutMs}`);
  const caller = String(opts.caller || process.env.AEB_CALLER || '').replace(/[\r\n]+/g, ' ').trim();
  if (caller) lines.push(`caller=${caller}`);
  lines.push(`ts=${nowMs()}`);

  writeAtomic(path.join(INBOX, `${id}.req`), lines.join('\n') + '\n');
  return { id, scriptPath: sp };
}

function tryCancelQueued(id) {
  const reqFile = path.join(INBOX, `${id}.req`);
  const taskFile = path.join(TASKS, `${id}.json`);
  const resFile = path.join(OUTBOX, `${id}.res`);
  if (!fs.existsSync(reqFile) || fs.existsSync(taskFile) || fs.existsSync(resFile)) {
    return false;
  }
  /* Raise cancel flag FIRST so even if AE picks up the req in the next ms,
     aebHandle() aborts before executing the script. */
  try { writeAtomic(path.join(CANCEL, id), new Date().toISOString() + '\n'); } catch {}
  try {
    fs.unlinkSync(reqFile);
  } catch {
    return false;
  }
  /* Re-verify AE had not already started or finished it */
  return !fs.existsSync(taskFile) && !fs.existsSync(resFile);
}

async function waitFor(id, timeoutMs) {
  const t0 = nowMs();
  const resFile = path.join(OUTBOX, `${id}.res`);
  const cap = timeoutMs || 30000;
  while (nowMs() - t0 < cap) {
    if (fs.existsSync(resFile)) {
      const parsed = readJsonSafe(resFile);
      if (parsed) { return { id, ok: true, ms: nowMs() - t0, res: parsed }; }
      /* present but not yet parseable -> still being published; retry */
    }
    await sleep(5);
  }
  const disp = requestDisposition(id);
  if (disp.disposition === 'queued' && tryCancelQueued(id)) {
    return {
      id,
      ok: false,
      stage: 'timeout',
      waitedMs: nowMs() - t0,
      disposition: 'cancelled_in_queue',
      safeToResubmit: true,
    };
  }
  return {
    id,
    ok: false,
    stage: 'timeout',
    waitedMs: nowMs() - t0,
    disposition: disp.disposition === 'done' ? 'done' : disp.disposition,
    safeToResubmit: false,
  };
}

async function submit(opts) {
  const e = enqueue(opts);
  if (e.error) { return { id: e.id, ok: false, stage: e.stage, error: e.error }; }
  if (opts.async) { return { id: e.id, ok: true, accepted: true }; }
  return await waitFor(e.id, opts.timeoutMs);
}

/* ------------------------------------------------------------ task helpers */

const TASKS  = path.join(Q, 'tasks');
const CANCEL = path.join(Q, 'cancel');

function taskState(id) {
  return readJsonSafe(path.join(TASKS, `${id}.json`));
}

function listTasks() {
  ensureDirs();
  let files = [];
  try { files = fs.readdirSync(TASKS).filter((f) => f.endsWith('.json')); } catch { /* none yet */ }
  return files.map((f) => readJsonSafe(path.join(TASKS, f))).filter(Boolean)
    .sort((a, b) => (b.startedTsMs || 0) - (a.startedTsMs || 0));
}

function fmtMs(ms) {
  if (ms === null || ms === undefined) return '-';
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

/* ------------------------------------------------------------------ output */

function emit(obj, asJson, human) {
  if (asJson) process.stdout.write(JSON.stringify(obj, null, 2) + '\n');
  else process.stdout.write(human + '\n');
}

function fmtAge(ms) {
  if (ms === null || ms === undefined) return 'n/a';
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

/* ----------------------------------------------------------------- commands */

async function cmdStatus(args) {
  const diag = await diagnoseBridge({ probeHost: !args.noProbe, probeCep: !args.noProbe });
  let human;
  if (diag.diagnosis === 'alive') {
    human =
      `BRIDGE: alive  (beat ${fmtAge(diag.ageMs)} ago)\n` +
      `  ver=${diag.alive.ver}  session=${diag.alive.session}  ae=${diag.alive.ae}  timerId=${diag.alive.timerId ?? '-'}\n` +
      `  beats=${diag.alive.beats}  processed=${diag.alive.processed}  errors=${diag.alive.errors}  driver=${diag.alive.driver || '-'}  tickErrors=${diag.alive.tickErrors ?? '-'}\n` +
      `  pending=${diag.pending}  busy=${diag.alive.busy}${diag.alive.currentReqId ? ` (${diag.alive.currentReqId})` : ''}\n` +
      `  last: ${diag.alive.lastReq || '-'} (${diag.alive.lastMs ?? '-'} ms)\n` +
      `  cep: ${diag.cep.reachable ? `online (port ${CEP_PORT}, evalScript=${!!diag.cep.evalScriptAvailable}, degraded=${!!diag.cep.degraded})` : 'unreachable'}`;
  } else {
    const headState = diag.state === 'stale' ? 'STALE' : diag.state;
    const lines = [
      `BRIDGE: ${headState}  [diagnosis=${diag.diagnosis}]`,
      `  evidence : ${diag.evidence}`,
    ];
    if (diag.alive) {
      lines.push(`  session=${diag.alive.session} beats=${diag.alive.beats} ver=${diag.alive.ver} lastBeat=${fmtAge(diag.ageMs)} ago`);
    }
    if (diag.activeTask) {
      lines.push(`  activeTask: ${diag.activeTask.id} status=${diag.activeTask.status} idle=${fmtAge(diag.activeTask.idleMs)}`);
    }
    if (diag.dialogs.length) {
      lines.push(`  dialogs (${diag.dialogs.length}):`);
      for (const d of diag.dialogs) {
        const snippet = d.texts?.length ? ` | text: ${d.texts.join(' / ').slice(0, 140)}` : '';
        lines.push(`    - [${d.className}] "${d.title}" (${d.size})${snippet}`);
      }
    }
    lines.push(`  cep      : ${diag.cep.reachable ? `online (port ${CEP_PORT}, evalScript=${!!diag.cep.evalScriptAvailable})` : 'unreachable'}`);
    lines.push(`  -> ${diag.nextAction}`);
    human = lines.join('\n');
  }
  emit(diag, args.json, human);
  return diag.diagnosis === 'alive' ? 0 : 2;
}

async function rejectUnavailable(args) {
  const diag = await diagnoseBridge({ probeHost: !args.noProbe, probeCep: !args.noProbe });
  const payload = {
    ok: false,
    id: null,
    disposition: 'not_enqueued',
    safeToResubmit: true,
    state: diag.state,
    diagnosis: diag.diagnosis,
    evidence: diag.evidence,
    dialogs: diag.dialogs,
    nextAction: diag.nextAction,
  };
  if (args.json) {
    emit(payload, true, '');
  } else {
    process.stderr.write(`[aeb] bridge ${diag.state} [${diag.diagnosis}] (not_enqueued; no request ID created)\n`);
    process.stderr.write(`  evidence: ${diag.evidence}\n`);
    for (const d of diag.dialogs) {
      const snippet = d.texts?.length ? ` | text: ${d.texts.join(' / ').slice(0, 140)}` : '';
      process.stderr.write(`  dialog  : [${d.className}] "${d.title}"${snippet}\n`);
    }
    process.stderr.write(`  -> ${diag.nextAction}\n`);
  }
  return 2;
}

async function ensureQueueable(args) {
  let st = bridgeState();
  if (st.state === 'stale' && !args.noProbe && !st.alive?.busy) {
    try {
      const ready = await beforeNewJob({alive:st.alive,home:HOME,port:CEP_PORT});
      if (ready) {
        st=bridgeState();
        if(st.alive?.session !== ready.alive.session)throw Error('AE 会话已更换，任务未提交。');
      }
    } catch (e) {
      const reason=e.code==='startup_stalled'?'startup_stalled':'recovery_unconfirmed';
      emit({ok:false,id:null,disposition:'not_enqueued',reason,msg:e.message},args.json,e.message);
      return {ok:false,code:2};
    }
  }
  if (st.state === 'alive') {
    return { ok: true, queuedBehind: null, session:st.alive.session };
  }
  if (st.state === 'stale') {
    const active = activeTaskDetail(st.alive);
    if (active && active.status === 'running' && !active.hasRes &&
        (active.idleMs === null || active.idleMs < BUSY_QUEUE_MAX_IDLE_MS)) {
      const diag = await diagnoseBridge({ probeHost: !args.noProbe, probeCep: false });
      if (diag.diagnosis === 'busy_long_task') {
        if (!args.json) {
          process.stderr.write(
            `[aeb] bridge busy with ${active.id} (${fmtAge(active.idleMs)} elapsed); queuing behind it...\n`
          );
        }
        return { ok: true, queuedBehind: active.id, session:st.alive.session };
      }
    }
  }
  const code = await rejectUnavailable(args);
  return { ok: false, code };
}

async function emitTimeoutReport(r, args) {
  const disp = r.disposition === 'cancelled_in_queue'
    ? { disposition: 'cancelled_in_queue', safeToResubmit: true }
    : requestDisposition(r.id);
  const safeResub = r.disposition === 'cancelled_in_queue' && r.safeToResubmit === true;
  const diag = await diagnoseBridge({ probeHost: !args.noProbe, probeCep: !args.noProbe });
  const payload = {
    id: r.id,
    ok: false,
    stage: 'timeout',
    waitedMs: r.waitedMs,
    disposition: disp.disposition,
    safeToResubmit: safeResub,
    diagnosis: diag.diagnosis,
    evidence: diag.evidence,
    dialogs: diag.dialogs,
    warning: safeResub
      ? 'Request timed out while waiting in queue and was cleanly withdrawn before AE picked it up. Safe to resubmit with a longer --timeout.'
      : 'AE may still be running this request or blocked by a modal; do NOT auto-resubmit writes. Check `aeb req ' + r.id + '` and project state first.',
  };
  if (args.json) {
    emit(payload, true, '');
  } else {
    process.stderr.write(`[aeb] TIMEOUT after ${r.waitedMs}ms  id=${r.id}  disposition=${disp.disposition}  safeToResubmit=${safeResub}\n`);
    process.stderr.write(`  diagnosis: ${diag.diagnosis} (${diag.evidence})\n`);
    for (const d of diag.dialogs) {
      const snippet = d.texts?.length ? ` | text: ${d.texts.join(' / ').slice(0, 140)}` : '';
      process.stderr.write(`  dialog   : [${d.className}] "${d.title}"${snippet}\n`);
    }
    process.stderr.write(`  warning  : ${payload.warning}\n`);
  }
}

async function cmdReq(args) {
  const id = args._[1];
  if (!id) {
    process.stderr.write('usage: aeb req <request-id> [--json]\n');
    return 4;
  }
  const d = requestDisposition(id);
  const human =
    `REQ ${d.id}: disposition=${d.disposition}  safeToResubmit=${d.safeToResubmit}` +
    (d.status ? `  status=${d.status}` : '') +
    (d.note ? `\n  ${d.note}` : '');
  emit(d, args.json, human);
  return d.disposition === 'done' && d.ok === false ? 1 : 0;
}

async function cmdRecover(args) {
  const diag = await diagnoseBridge({ probeHost: !args.noProbe, probeCep: true });
  if (diag.diagnosis === 'ae_not_running') {
    const out = { ok: false, reason: 'ae_not_running', msg: diag.nextAction, diagnosis: diag };
    emit(out, args.json, `[aeb] recover refused: AfterFX is not running.\n  -> ${diag.nextAction}`);
    return 2;
  }
  if (diag.diagnosis === 'modal_blocked') {
    const out = { ok: false, reason: 'modal_blocked', dialogs: diag.dialogs, msg: diag.nextAction };
    const dlines = diag.dialogs.map((d) => `  dialog: [${d.className}] "${d.title}"${d.texts?.length ? ' | ' + d.texts.join(' / ').slice(0, 140) : ''}`).join('\n');
    emit(out, args.json, `[aeb] recover refused: AE is blocked by a modal dialog.\n${dlines}\n  -> Clear the dialog in AE first, then re-run \`node aeb.mjs recover\`.`);
    return 2;
  }
  if (diag.diagnosis === 'stopped_by_user' && !args.force) {
    const out = { ok: false, reason: 'stopped_by_user', msg: 'Bridge was explicitly stopped by user. Pass --force to re-arm.' };
    emit(out, args.json, '[aeb] recover refused: bridge was explicitly stopped by user (alive:false).\n  -> Pass `--force` to re-arm.');
    return 2;
  }
  if (diag.diagnosis === 'busy_long_task' && !args.force) {
    const out = { ok: false, reason: 'busy_long_task', activeTask: diag.activeTask, msg: diag.nextAction };
    emit(out, args.json, `[aeb] recover refused: task ${diag.activeTask?.id} is still running.\n  -> ${diag.nextAction}`);
    return 2;
  }
  if (!diag.cep.reachable) {
    const out = { ok: false, reason: 'cep_unreachable', port: CEP_PORT, msg: 'CEP HTTP gateway is not listening; cannot recover in-place without it.' };
    emit(out, args.json, `[aeb] recover unavailable: CEP HTTP gateway (127.0.0.1:${CEP_PORT}) is unreachable.\n  -> Open Window > Extensions > AE Bridge HTTP in AE, or run \`node aeb.mjs boot\`.`);
    return 2;
  }

  const r = await recoverViaCep({ force: !!args.force, timeoutMs: args.timeout || 15000 });
  if (!r.reachable) {
    const out = { ok: false, reason: 'cep_error', error: r.error };
    emit(out, args.json, `[aeb] recover failed: ${r.error}`);
    return 2;
  }
  const ok = r.status === 200 && r.body?.ok === true;
  if (args.json) {
    emit({ httpStatus: r.status, ...(r.body || {}) }, true, '');
  } else if (ok) {
    process.stdout.write(
      `RECOVERED (${r.body.action}) in ${r.body.ms}ms  ` +
      `timerId: ${r.body.oldTimerId ?? '-'} -> ${r.body.newTimerId ?? r.body.timerId ?? '-'}  ` +
      `beats=${r.body.beats ?? '-'}  verifiedByQueue=${!!r.body.verifiedByQueue}  timerVerified=${r.body.timerVerified ?? '-'}\n`
    );
  } else {
    process.stderr.write(`[aeb] recover failed (HTTP ${r.status}): ${r.body?.msg || r.body?.reason || JSON.stringify(r.body)}\n`);
  }
  return ok ? 0 : 2;
}

async function cmdRun(args) {
  const file = args._[1];
  if (!file) {
    process.stderr.write('usage: aeb run <script.jsx> [--timeout ms] [--json]\n');
    return 4;
  }
  if (!fs.existsSync(file)) {
    process.stderr.write(`[aeb] not found: ${file}\n`);
    return 4;
  }
  const qOk = await ensureQueueable(args);
  if (!qOk.ok) {
    return qOk.code;
  }
  const r = await submit({ expectedSession:qOk.session,
    mode: 'file',
    scriptPath: path.resolve(file),
    timeoutMs: args.timeout,
    quiet: args.json,
    async: args.async,
    caller: args.caller,
  });

  if (r.accepted) {
    /* async: hand back the id immediately and leave the caller free */
    process.stdout.write(args.json ? JSON.stringify({ id: r.id, accepted: true }) + '\n' : r.id + '\n');
    return 0;
  }

  if (!r.ok && r.stage) {
    if (r.stage === 'timeout') {
      await emitTimeoutReport(r, args);
      return 3;
    }
    const msg =
      r.stage === 'preflight-syntax'
        ? `[aeb] SYNTAX ERROR (not delivered - would raise a modal in AE):\n  ${r.error}`
        : `[aeb] ${r.stage}: ${r.error}`;
    if (args.json) emit({ id: r.id, ok: false, stage: r.stage, disposition: 'not_enqueued', safeToResubmit: true, error: r.error }, true, '');
    else process.stderr.write(msg + '\n');
    return 1;
  }

  const res = r.res;
  const out = { id: r.id, ok: res.ok, ms: res.ms, result: res.result, error: res.error, logs: res.logs };
  if (args.json) {
    emit(out, true, '');
  } else {
    process.stdout.write(
      `${res.ok ? 'OK' : 'FAIL'}  ${r.id}  ${res.ms} ms  (queue round-trip ${r.ms} ms)\n`
    );
    if (res.logs && res.logs.length) {
      process.stdout.write('--- logs ---\n' + res.logs.join('\n') + '\n');
    }
    if (res.ok) {
      process.stdout.write('--- result ---\n' + JSON.stringify(res.result, null, 2) + '\n');
    } else {
      process.stdout.write(
        `--- error ---\n  ${res.error?.name || 'Error'}: ${res.error?.msg}\n` +
          `  line: ${res.error?.line ?? '?'}\n  file: ${res.error?.file ?? '?'}\n`
      );
    }
  }
  return res.ok ? 0 : 1;
}

/* ------------------------------------------------- call a library function */

/* Accepts an inline JSON object or a path to a .json file. Validated as real
   JSON here, then handed to AE already re-serialised to a single line - the
   wire format is line-based, so a stray newline would split the request. */
function normalizeCallArgs(raw) {
  if (!raw) return { json: null, error: null };
  let s = raw;
  if (typeof raw === 'string' && /\.json$/i.test(raw) && fs.existsSync(raw)) {
    try { s = fs.readFileSync(raw, 'utf8'); }
    catch (e) { return { json: null, error: `cannot read ${raw}: ${e.message}` }; }
  }
  try {
    const parsed = JSON.parse(s);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { json: null, error: 'args must be a JSON object, e.g. \'{"compName":"X"}\'' };
    }
    return { json: JSON.stringify(parsed), error: null };
  } catch (e) {
    return { json: null, error: `args is not valid JSON: ${e.message}` };
  }
}

async function cmdCall(args) {
  const lib = args._[1];
  const fn = args._[2];
  if (!lib || !fn) {
    process.stderr.write(
      'usage: aeb call <library.jsx> <function> [\'{"json":"args"}\' | args.json]\n' +
      '                    [--async] [--reload] [--timeout ms] [--json]\n');
    return 4;
  }
  if (!fs.existsSync(lib)) { process.stderr.write(`[aeb] library not found: ${lib}\n`); return 4; }
  const qOk = await ensureQueueable(args);
  if (!qOk.ok) {
    return qOk.code;
  }
  const a = normalizeCallArgs(args._[3]);
  if (a.error) { process.stderr.write(`[aeb] ${a.error}\n`); return 4; }

  const r = await submit({ expectedSession:qOk.session,
    mode: 'call',
    lib: path.resolve(lib),
    fn,
    args: a.json,
    /* library calls are the long ones in practice (renders ran 31-41 s) */
    timeoutMs: args.timeout || 600000,
    async: args.async,
    quiet: args.json,
    caller: args.caller,
  });

  if (r.accepted) {
    process.stdout.write(args.json ? JSON.stringify({ id: r.id, accepted: true }) + '\n' : r.id + '\n');
    return 0;
  }
  if (!r.ok && r.stage) {
    if (r.stage === 'timeout') {
      await emitTimeoutReport(r, args);
      return 3;
    }
    if (args.json) emit({ id: r.id, ok: false, stage: r.stage, disposition: 'not_enqueued', safeToResubmit: true, error: r.error }, true, '');
    else process.stderr.write(`[aeb] ${r.stage}: ${r.error}\n`);
    return 1;
  }
  const res = r.res;
  if (args.json) {
    emit({ id: r.id, ok: res.ok, ms: res.ms, lib: res.lib, libLoad: res.libLoad,
           fn: res.fn, result: res.result, error: res.error, logs: res.logs }, true, '');
  } else {
    process.stdout.write(
      `${res.ok ? 'OK' : 'FAIL'}  ${res.fn || fn}()  ${res.ms} ms  [lib ${res.libLoad || '?'}]\n`);
    if (res.logs && res.logs.length) process.stdout.write('--- logs ---\n' + res.logs.join('\n') + '\n');
    if (res.ok) process.stdout.write('--- result ---\n' + JSON.stringify(res.result, null, 2) + '\n');
    else process.stdout.write(
      `--- error ---\n  ${res.error?.name || 'Error'}: ${res.error?.msg}\n  line: ${res.error?.line ?? '?'}\n`);
  }
  return res.ok ? 0 : 1;
}

/* --------------------------------------------------------------- async ops */

async function cmdSubmit(args) {
  const file = args._[1];
  if (!file || !fs.existsSync(file)) {
    process.stderr.write('usage: aeb submit <script.jsx>   (async: prints a task id and exits)\n');
    return 4;
  }
  const qOk = await ensureQueueable(args);
  if (!qOk.ok) return qOk.code;
  const e = enqueue({ expectedSession:qOk.session, mode: 'file', scriptPath: path.resolve(file), async: true, quiet: true, caller: args.caller });
  if (e.error) { process.stderr.write(`[aeb] ${e.stage}: ${e.error}\n`); return 1; }
  process.stdout.write(e.id + '\n');
  return 0;
}

function cmdTasks(args) {
  let list = listTasks();
  if (list.length && !args.all) list = list.slice(0, 20);
  if (args.json) { emit({ count: list.length, tasks: list }, true, ''); return 0; }
  if (!list.length) { process.stdout.write('(no tasks yet)\n'); return 0; }
  process.stdout.write('STATUS     ID                        MS       START     TARGET\n');
  for (const t of list) {
    const target = t.fn ? `${t.fn}() <- ${path.basename(t.script || '')}` : path.basename(t.script || '-');
    process.stdout.write(
      `${String(t.status || '?').padEnd(10)} ` +
      `${String(t.id || '?').padEnd(25)} ` +
      `${fmtMs(t.ms).padEnd(8)} ` +
      `${String((t.startedTs || '').slice(11) || '-').padEnd(9)} ` +
      `${target}${t.progress ? `  [${t.progress}]` : ''}\n`);
  }
  return 0;
}

async function cmdLog(args) {
  const id = args._[1];
  if (!id) { process.stderr.write('usage: aeb log <task-id> [--follow]\n'); return 4; }
  const f = path.join(TASKS, `${id}.log`);
  if (!fs.existsSync(f)) { process.stderr.write(`[aeb] no log for ${id}\n`); return 1; }

  let offset = 0;
  const dump = () => {
    try {
      const size = fs.statSync(f).size;
      if (size <= offset) return;
      const fd = fs.openSync(f, 'r');
      const buf = Buffer.alloc(size - offset);
      fs.readSync(fd, buf, 0, buf.length, offset);
      fs.closeSync(fd);
      offset = size;
      process.stdout.write(buf.toString('utf8'));
    } catch { /* rotated away mid-read; not fatal */ }
  };

  dump();
  if (!args.follow) return 0;

  const cur = taskState(id);
  if (cur && cur.status !== 'running') return cur.status === 'done' ? 0 : 1;

  return await new Promise((resolve) => {
    const iv = setInterval(() => {
      dump();
      const s = taskState(id);
      if (s && s.status !== 'running') {
        dump();
        clearInterval(iv);
        process.stderr.write(`\n[aeb] task ${id} finished: ${s.status} (${fmtMs(s.ms)})\n`);
        resolve(s.status === 'done' ? 0 : 1);
      }
    }, 200);
  });
}

function cmdCancel(args) {
  const id = args._[1];
  if (!id) { process.stderr.write('usage: aeb cancel <task-id>\n'); return 4; }
  ensureDirs();
  const st = taskState(id);
  if (st && st.status !== 'running') {
    process.stdout.write(`[aeb] task ${id} is already ${st.status}; nothing to cancel\n`);
    return 0;
  }
  /* Raise the flag even when there is NO task record yet. A request can still be
     sitting in inbox/ waiting for a tick, and the bridge checks this flag before
     the script starts running. Refusing in that case (what this used to do) made
     the obvious "submit then cancel immediately" sequence a silent no-op: the
     job ran to completion instead. */
  writeAtomic(path.join(CANCEL, id), new Date().toISOString() + '\n');
  process.stdout.write(
    `[aeb] cancel flag raised for ${id}` + (st ? '' : '  (request not picked up yet)') + '\n' +
    '      Cooperative only - AE is single-threaded and cannot be force-stopped.\n' +
    '      The script stops only if it calls AEB.guard() / aebCancelled() at a safe point;\n' +
    '      a render already in flight cannot be interrupted.\n');
  return 0;
}

async function cmdWait(args) {
  const id = args._[1];
  if (!id) { process.stderr.write('usage: aeb wait <task-id> [--timeout ms]\n'); return 4; }
  const cap = args.timeout || 1800000;
  const t0 = nowMs();
  const reqFile = path.join(INBOX, `${id}.req`);
  const resFile = path.join(OUTBOX, `${id}.res`);
  while (nowMs() - t0 < cap) {
    const st = taskState(id);
    if (st && st.status !== 'running') {
      process.stdout.write(`${String(st.status).toUpperCase()}  ${id}  ${fmtMs(st.ms)}\n`);
      return st.status === 'done' ? 0 : 1;
    }
    if (fs.existsSync(resFile)) {
      const resObj = readJsonSafe(resFile);
      if (resObj) {
        const label = resObj.ok ? 'DONE' : 'ERROR';
        process.stdout.write(`${label}  ${id}  ${fmtMs(resObj.ms)}\n`);
        return resObj.ok ? 0 : 1;
      }
    }
    const stillQueued = fs.existsSync(reqFile);
    if (!st && !stillQueued && nowMs() - t0 > 5000) {
      process.stderr.write(`[aeb] no task record for ${id} - never picked up?\n`);
      return 1;
    }
    await sleep(200);
  }
  process.stderr.write(`[aeb] wait timed out after ${cap}ms; task may still be running\n`);
  return 3;
}

function cmdResult(args) {
  const id = args._[1];
  if (!id) { process.stderr.write('usage: aeb result <task-id> [--json]\n'); return 4; }
  const res = readJsonSafe(path.join(OUTBOX, `${id}.res`));
  if (!res) {
    const st = taskState(id);
    process.stderr.write(`[aeb] no result for ${id}` + (st ? ` (status: ${st.status})` : ' (unknown task)') + '\n');
    return 1;
  }
  if (args.json) { emit(res, true, ''); return res.ok ? 0 : 1; }
  process.stdout.write(`${res.ok ? 'OK' : 'FAIL'}  ${id}  ${res.ms} ms\n`);
  if (res.logs && res.logs.length) process.stdout.write('--- logs ---\n' + res.logs.join('\n') + '\n');
  if (res.ok) process.stdout.write('--- result ---\n' + JSON.stringify(res.result, null, 2) + '\n');
  else process.stdout.write(`--- error ---\n  ${res.error?.name}: ${res.error?.msg}\n`);
  return res.ok ? 0 : 1;
}

async function cmdExec(args) {
  const code = args._[1];
  if (!code) {
    process.stderr.write('usage: aeb exec "<jsx code>" [--timeout ms] [--json]\n');
    return 4;
  }
  const qOk = await ensureQueueable(args);
  if (!qOk.ok) {
    return qOk.code;
  }
  const r = await submit({ expectedSession:qOk.session, mode: 'code', code, timeoutMs: args.timeout, quiet: args.json, caller: args.caller });
  if (!r.ok && r.stage) {
    if (r.stage === 'timeout') {
      await emitTimeoutReport(r, args);
      return 3;
    }
    process.stderr.write(`[aeb] ${r.stage}: ${r.error || 'error'}\n`);
    return 1;
  }
  const res = r.res;
  if (args.json) emit({ id: r.id, ok: res.ok, ms: res.ms, result: res.result, error: res.error, logs: res.logs }, true, '');
  else {
    process.stdout.write(`${res.ok ? 'OK' : 'FAIL'}  ${r.id}  ${res.ms} ms\n`);
    if (res.logs?.length) process.stdout.write(res.logs.join('\n') + '\n');
    process.stdout.write(res.ok ? JSON.stringify(res.result, null, 2) + '\n' : `ERROR: ${res.error?.msg}\n`);
  }
  return res.ok ? 0 : 1;
}

/* Read-only expression health audit across active comp, named comp, or entire project.
   Writes full JSON directly to a temp file in queue/tasks to bypass AEB_MAXITEMS=100. */
function buildExprCheckJsx({ compName, scanAll, outFile }) {
  const compLit = compName ? `"${escAsciiJs(compName)}"` : 'null';
  const outLit = `"${escAsciiJs(toAePath(outFile))}"`;
  return [
    '(function () {',
    `  var targetComp = ${compLit};`,
    `  var scanAll = ${scanAll ? 'true' : 'false'};`,
    `  var outPath = ${outLit};`,
    '  function escS(s) {',
    '    s = String(s);',
    '    var o = "";',
    '    for (var i = 0; i < s.length; i++) {',
    '      var c = s.charCodeAt(i);',
    '      if (c === 34) { o += "\\\\\\""; }',
    '      else if (c === 92) { o += "\\\\\\\\"; }',
    '      else if (c === 10) { o += "\\\\n"; }',
    '      else if (c === 13) { o += "\\\\r"; }',
    '      else if (c === 9) { o += "\\\\t"; }',
    '      else if (c < 32) { o += "\\\\u" + ("000" + c.toString(16)).slice(-4); }',
    '      else { o += s.charAt(i); }',
    '    }',
    '    return "\\"" + o + "\\"";',
    '  }',
    '  function ser(v) {',
    '    if (v === null || v === undefined) { return "null"; }',
    '    var t = typeof v;',
    '    if (t === "number") { return isFinite(v) ? String(v) : "null"; }',
    '    if (t === "boolean") { return v ? "true" : "false"; }',
    '    if (t === "string") { return escS(v); }',
    '    if (v instanceof Array) {',
    '      var a = [];',
    '      for (var i = 0; i < v.length; i++) { a.push(ser(v[i])); }',
    '      return "[" + a.join(",") + "]";',
    '    }',
    '    var p = [];',
    '    for (var k in v) {',
    '      if (v.hasOwnProperty(k)) { p.push(escS(k) + ":" + ser(v[k])); }',
    '    }',
    '    return "{" + p.join(",") + "}";',
    '  }',
    '  var comps = [];',
    '  var scope = "active";',
    '  var proj = app.project;',
    '  if (!proj) { throw new Error("no project open"); }',
    '  if (targetComp) {',
    '    scope = "named";',
    '    for (var i = 1; i <= proj.numItems; i++) {',
    '      var it = proj.item(i);',
    '      if (it instanceof CompItem && it.name === targetComp) { comps.push(it); }',
    '    }',
    '  } else if (scanAll) {',
    '    scope = "all";',
    '    for (var j = 1; j <= proj.numItems; j++) {',
    '      var it2 = proj.item(j);',
    '      if (it2 instanceof CompItem) { comps.push(it2); }',
    '    }',
    '  } else if (proj.activeItem && (proj.activeItem instanceof CompItem)) {',
    '    scope = "active";',
    '    comps.push(proj.activeItem);',
    '  } else {',
    '    scope = "all";',
    '    for (var k = 1; k <= proj.numItems; k++) {',
    '      var it3 = proj.item(k);',
    '      if (it3 instanceof CompItem) { comps.push(it3); }',
    '    }',
    '  }',
    '  var errors = [];',
    '  var numericLayerRefs = [];',
    '  var totalExpr = 0;',
    '  var totalLayers = 0;',
    '  function walk(group, compName, layerIdx, layerName, namePrefix, mnPrefix) {',
    '    var cnt = 0;',
    '    try { cnt = group.numProperties; } catch (e0) { return; }',
    '    for (var pIdx = 1; pIdx <= cnt; pIdx++) {',
    '      var pr = null;',
    '      try { pr = group.property(pIdx); } catch (e1) { continue; }',
    '      if (!pr) { continue; }',
    '      var pName = "";',
    '      var pMn = "";',
    '      try { pName = String(pr.name || ""); } catch (e2) {}',
    '      try { pMn = String(pr.matchName || ""); } catch (e3) {}',
    '      var curPath = namePrefix ? (namePrefix + " > " + pName) : pName;',
    '      var curMn = mnPrefix ? (mnPrefix + " > " + pMn) : pMn;',
    '      var pt = null;',
    '      try { pt = pr.propertyType; } catch (e4) {}',
    '      if (pt === PropertyType.PROPERTY) {',
    '        var canE = false;',
    '        try { canE = !!pr.canSetExpression; } catch (e5) {}',
    '        if (canE) {',
    '          var ex = "";',
    '          try { ex = String(pr.expression || ""); } catch (e6) {}',
    '          if (ex.length > 0) {',
    '            totalExpr++;',
    '            var en = false;',
    '            try { en = !!pr.expressionEnabled; } catch (e7) {}',
    '            var err = "";',
    '            try { err = String(pr.expressionError || ""); } catch (e8) {}',
    '            if (!err && en) {',
    '              try { var _v = pr.value; } catch (eVal) { err = (eVal && eVal.message) ? String(eVal.message) : String(eVal); }',
    '              try { var err2 = String(pr.expressionError || ""); if (err2) { err = err2; } } catch (e9) {}',
    '            }',
    '            if (err && err.length > 0) {',
    '              errors.push({',
    '                comp: compName,',
    '                layerIndex: layerIdx,',
    '                layerName: layerName,',
    '                propPath: curPath,',
    '                matchNamePath: curMn,',
    '                enabled: en,',
    '                error: err,',
    '                expression: ex.length > 400 ? (ex.substring(0, 400) + "...") : ex',
    '              });',
    '            }',
    '            if (/thisComp\\s*\\.\\s*layer\\s*\\(\\s*\\d+\\s*\\)/.test(ex)) {',
    '              numericLayerRefs.push({',
    '                comp: compName,',
    '                layerIndex: layerIdx,',
    '                layerName: layerName,',
    '                propPath: curPath',
    '              });',
    '            }',
    '          }',
    '        }',
    '      } else {',
    '        walk(pr, compName, layerIdx, layerName, curPath, curMn);',
    '      }',
    '    }',
    '  }',
    '  for (var c = 0; c < comps.length; c++) {',
    '    var comp = comps[c];',
    '    var nl = 0;',
    '    try { nl = comp.numLayers; } catch (eC) { continue; }',
    '    for (var l = 1; l <= nl; l++) {',
    '      totalLayers++;',
    '      var ly = comp.layer(l);',
    '      walk(ly, String(comp.name), l, String(ly.name), "", "");',
    '    }',
    '  }',
    '  var report = {',
    '    scope: scope,',
    '    targetComp: targetComp,',
    '    compsScanned: comps.length,',
    '    layersScanned: totalLayers,',
    '    expressionsScanned: totalExpr,',
    '    errorCount: errors.length,',
    '    numericLayerRefCount: numericLayerRefs.length,',
    '    errors: errors,',
    '    numericLayerRefs: numericLayerRefs',
    '  };',
    '  var f = new File(outPath);',
    '  f.encoding = "UTF-8";',
    '  if (!f.open("w")) { throw new Error("cannot write exprcheck report: " + outPath); }',
    '  f.write(ser(report));',
    '  f.close();',
    '  $.global.AEB_OUT = {',
    '    reportFile: outPath,',
    '    scope: scope,',
    '    compsScanned: comps.length,',
    '    layersScanned: totalLayers,',
    '    expressionsScanned: totalExpr,',
    '    errorCount: errors.length,',
    '    numericLayerRefCount: numericLayerRefs.length',
    '  };',
    '}());',
  ].join('\n');
}

async function cmdExprCheck(args) {
  const compName = args._[1] || null;
  const qOk = await ensureQueueable(args);
  if (!qOk.ok) return qOk.code;

  ensureDirs();
  const reportFile = path.join(TASKS, `exprcheck-${process.pid}-${nowMs()}.json`);
  const code = buildExprCheckJsx({ compName, scanAll: !!args.all, outFile: reportFile });
  const r = await submit({ expectedSession:qOk.session,
    mode: 'code',
    code,
    timeoutMs: args.timeout || 60000,
    quiet: args.json,
    caller: args.caller,
  });

  if (!r.ok && r.stage) {
    try { fs.rmSync(reportFile, { force: true }); } catch {}
    if (r.stage === 'timeout') {
      await emitTimeoutReport(r, args);
      return 3;
    }
    if (args.json) emit({ id: r.id, ok: false, stage: r.stage, error: r.error }, true, '');
    else process.stderr.write(`[aeb] exprcheck ${r.stage}: ${r.error || 'error'}\n`);
    return 1;
  }

  const res = r.res;
  if (!res.ok) {
    try { fs.rmSync(reportFile, { force: true }); } catch {}
    if (args.json) emit({ id: r.id, ok: false, ms: res.ms, error: res.error }, true, '');
    else process.stderr.write(`[aeb] exprcheck FAIL: ${res.error?.msg || 'unknown error'}\n`);
    return 1;
  }

  const report = readJsonSafe(reportFile);
  try { fs.rmSync(reportFile, { force: true }); } catch {}
  if (!report) {
    const errObj = { id: r.id, ok: false, error: 'exprcheck report file missing or unreadable' };
    if (args.json) emit(errObj, true, '');
    else process.stderr.write(`[aeb] ${errObj.error}\n`);
    return 1;
  }

  const payload = { id: r.id, ok: report.errorCount === 0, ms: res.ms, ...report };
  if (args.json) {
    emit(payload, true, '');
  } else {
    process.stdout.write(
      `EXPRCHECK [${report.scope}]  comps=${report.compsScanned}  layers=${report.layersScanned}  ` +
      `expressions=${report.expressionsScanned}  errors=${report.errorCount}  ` +
      `numericLayerRefs=${report.numericLayerRefCount}  (${res.ms} ms)\n`
    );
    if (report.errorCount === 0) {
      process.stdout.write('  PASS: no broken expressions found.\n');
    } else {
      for (const e of report.errors) {
        process.stdout.write(
          `  - [${e.comp}] #${e.layerIndex} "${e.layerName}" :: ${e.propPath}` +
          `${e.enabled ? '' : ' (disabled)'}\n` +
          `      error: ${e.error}\n`
        );
      }
    }
    if (report.numericLayerRefCount > 0) {
      process.stdout.write(`  WARN: ${report.numericLayerRefCount} expression(s) use numeric thisComp.layer(N) index (fragile if layers reorder):\n`);
      for (const w of report.numericLayerRefs.slice(0, 20)) {
        process.stdout.write(`    - [${w.comp}] #${w.layerIndex} "${w.layerName}" :: ${w.propPath}\n`);
      }
      if (report.numericLayerRefCount > 20) {
        process.stdout.write(`    ... and ${report.numericLayerRefCount - 20} more\n`);
      }
    }
  }
  return report.errorCount === 0 ? 0 : 1;
}

function cmdStop() {
  ensureDirs();
  writeAtomic(path.join(CTL, `${nextId()}.cmd`), 'stop\n');
  process.stdout.write('[aeb] stop queued (bridge will cancel its timer on next tick)\n');
  return 0;
}

function cmdCheck(args) {
  const file = args._[1];
  if (!file || !fs.existsSync(file)) {
    process.stderr.write('usage: aeb check <script.jsx>\n');
    return 4;
  }
  const code = fs.readFileSync(file, 'utf8');
  const syntax = checkSyntax(code, file);
  const traps = scanEs3(code);
  const warnings = scanWarnings(code);
  const nonAscii = [];
  code.split('\n').forEach((ln, i) => {
    if (/[^\x00-\x7F]/.test(ln)) nonAscii.push(i + 1);
  });
  const ok = syntax.ok && traps.length === 0 && nonAscii.length === 0;
  if (args.json) {
    emit({ file, ok, syntax, traps, nonAsciiLines: nonAscii, warnings }, true, '');
  } else {
    process.stdout.write(`check ${file}\n`);
    process.stdout.write(`  syntax      : ${syntax.ok ? 'PASS' : 'FAIL - ' + syntax.error}\n`);
    process.stdout.write(`  ES3 traps   : ${traps.length ? 'FAIL' : 'PASS'}\n`);
    traps.forEach((t) => process.stdout.write(`      L${t.line}  ${t.what}\n`));
    process.stdout.write(
      `  pure ASCII  : ${nonAscii.length ? 'FAIL (ExtendScript reads ANSI; CJK becomes mojibake)' : 'PASS'}\n`
    );
    nonAscii.slice(0, 10).forEach((l) => process.stdout.write(`      line ${l}\n`));
    if (warnings.length) {
      process.stdout.write(`  safety warn : ${warnings.length} item(s)\n`);
      warnings.forEach((w) => process.stdout.write(`      L${w.line}  ${w.what}  ->  ${w.text}\n`));
    }
  }
  return ok ? 0 : 1;
}

function cmdDoctor(args) {
  const checks = [];
  const add = (name, status, detail) => checks.push({ name, status, detail });

  add('home exists', fs.existsSync(HOME) ? 'PASS' : 'FAIL', HOME);

  let qw = false;
  try {
    ensureDirs();
    const probe = path.join(Q, `.write-probe.${process.pid}.${nowMs()}`);
    const marker = String(nowMs());
    fs.writeFileSync(probe, marker, 'utf8');
    qw = fs.readFileSync(probe, 'utf8') === marker;
    fs.rmSync(probe, { force: true });
  } catch (e) {
    qw = false;
    add('queue writable', 'FAIL', String(e.message));
  }
  if (qw) add('queue writable', 'PASS', Q);

  const st = bridgeState();
  if (st.state === 'alive') {
    add('bridge alive', 'PASS', `session ${st.alive.session}, beat ${fmtAge(st.ageMs)} ago`);
    add('beat counter', st.alive.beats > 1 ? 'PASS' : 'FAIL',
        `beats=${st.alive.beats} (==1 means the timer never actually fired)`);
    add('tick errors', (st.alive.tickErrors || 0) === 0 ? 'PASS' : 'WARN',
        `tickErrors=${st.alive.tickErrors || 0} (dropped deltas from alive.json's window)`);
  } else if (st.state === 'stale') {
    add('bridge alive', 'FAIL', `stale: last beat ${fmtAge(st.ageMs)} ago - timer stopped`);
  } else {
    add('bridge alive', 'FAIL', 'absent - run: node aeb.mjs boot');
  }

  add('pending requests', pendingCount() === 0 ? 'PASS' : 'WARN', `pending=${pendingCount()}`);
  add('node', 'PASS', process.version);
  const failed = checks.filter((c) => c.status === 'FAIL').length;
  if (args.json) emit({ ok: failed === 0, checks }, true, '');
  else {
    for (const c of checks) {
      process.stdout.write(`CHECK|${c.name}|${c.status}|${c.detail}\n`);
    }
    process.stdout.write(failed === 0 ? '\nALL CHECKS PASSED\n' : `\n${failed} CHECK(S) FAILED\n`);
  }
  return failed === 0 ? 0 : 1;
}

function cmdBoot(args) {
  const bootJsx = path.join(HOME, 'src', 'ae_bridge_boot.jsx');
  if (!fs.existsSync(bootJsx)) {
    process.stderr.write(`[aeb] missing ${bootJsx}\n`);
    return 4;
  }
  process.stdout.write('Run this file with File > Scripts > Run Script File in After Effects:\n'+bootJsx+'\nThen run node aeb.mjs status\n');
  return 0;
}

function cmdLs(args) {
  const list = (d, pat) => {
    try {
      return fs.readdirSync(d).filter((f) => f.endsWith(pat));
    } catch {
      return [];
    }
  };
  const out = {
    inbox: list(INBOX, '.req'),
    outbox: list(OUTBOX, '.res').slice(-10),
    scripts: list(SCRIPTS, '.jsx').length,
    done: list(DONE, '.req').length,
  };
  emit(out, args.json, JSON.stringify(out, null, 2));
  return 0;
}

/* -------------------------------------------------------------------- main */

function parseArgs(argv) {
  const args = { _: [], json: false, timeout: undefined, async: false, follow: false, reload: false, all: false, force: false, noProbe: false, caller: undefined };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') args.json = true;
    else if (a === '--async') args.async = true;
    else if (a === '--follow' || a === '-f') args.follow = true;
    else if (a === '--reload') args.reload = true;
    else if (a === '--all') args.all = true;
    else if (a === '--force') args.force = true;
    else if (a === '--no-probe') args.noProbe = true;
    else if (a === '--timeout') args.timeout = parseInt(argv[++i], 10);
    else if (a === '--caller') args.caller = argv[++i];
    else args._.push(a);
  }
  return args;
}

async function main() {
  if (process.argv[2] === 'translate') {
    try {
      const { runTranslate } = await import('./translate/translate.mjs');
      await runTranslate(process.argv.slice(3));
      return 0;
    } catch (e) {
      console.error('AE Translate:', e.message, e.cause?.code || '');
      return 1;
    }
  }
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0];
  switch (cmd) {
    case 'diagnose':
    case 'status': return cmdStatus(args);
    case 'req': return cmdReq(args);
    case 'recover': return cmdRecover(args);
    case 'run': return cmdRun(args);
    case 'call': return cmdCall(args);
    case 'submit': return cmdSubmit(args);
    case 'tasks': return cmdTasks(args);
    case 'log': return cmdLog(args);
    case 'cancel': return cmdCancel(args);
    case 'wait': return cmdWait(args);
    case 'result': return cmdResult(args);
    case 'exec': return cmdExec(args);
    case 'exprcheck': return cmdExprCheck(args);
    case 'stop': return cmdStop();
    case 'check': return cmdCheck(args);
    case 'doctor': return cmdDoctor(args);
    case 'boot': return cmdBoot(args);
    case 'ls': return cmdLs(args);
    default:
      process.stdout.write(
        'aeb - AE Bridge client\n\n' +
          '  --- synchronous -------------------------------------------------------\n' +
          '  node aeb.mjs status [--json] [--no-probe] layered liveness + modal diagnosis\n' +
          '  node aeb.mjs req <id> [--json]            exact request disposition (防重查单)\n' +
          '  node aeb.mjs recover [--force] [--json]   in-place CEP recovery (免重启自愈)\n' +
          '  node aeb.mjs run <script.jsx> [--timeout ms] [--caller tag] [--json]\n' +
          '                                            execute a jsx file in AE\n' +
          '  node aeb.mjs call <lib.jsx> <fn> [\'{"json":"args"}\']\n' +
          '                                            call a function from a (cached) library\n' +
          '  node aeb.mjs exec "<code>" [--timeout ms] execute inline jsx\n' +
          '  node aeb.mjs translate --help              project read / show --batch / plan / build / deliver / stats\n' +
          '  node aeb.mjs exprcheck [compName] [--all] [--json]\n' +
          '                                            read-only audit of broken expressions\n' +
          '\n' +
          '  --- asynchronous (for the 30-40 s jobs) -------------------------------\n' +
          '  node aeb.mjs run <script.jsx> --async     submit and print a task id\n' +
          '  node aeb.mjs call <lib.jsx> <fn> --async  same, for library calls\n' +
          '  node aeb.mjs tasks [--all] [--json]       running + finished tasks\n' +
          '  node aeb.mjs log <id> [--follow]          live output of a running task\n' +
          '  node aeb.mjs cancel <id>                  raise the co-operative cancel flag\n' +
          '  node aeb.mjs wait <id> [--timeout ms]     block until the task settles\n' +
          '  node aeb.mjs result <id> [--json]         final JSON response\n' +
          '\n' +
          '  --- maintenance -------------------------------------------------------\n' +
          '  node aeb.mjs check <script.jsx>           static pre-flight (syntax/ES3/ASCII/safety)\n' +
          '  node aeb.mjs doctor [--json]              health report\n' +
          '  node aeb.mjs ls [--json]                  queue contents\n' +
          '  node aeb.mjs stop                         stop the resident timer\n' +
          '  node aeb.mjs boot                         how to deliver the bridge\n'
      );
      return cmd ? 4 : 0;
  }
}

/* Act as a CLI only when invoked directly. When imported (by the gate tests)
   the module just exposes its functions - spawning ourselves as a child
   process would hit the sandbox's piped-stdio boundary. */
function isMain(file) {
  if (!file) return false;
  if (pathToFileURL(file).href === import.meta.url) return true;
  // Node resolves import.meta.url through junctions but leaves argv[1] as typed.
  try { return pathToFileURL(fs.realpathSync.native(file)).href === import.meta.url; }
  catch { return false; }
}
const invokedDirectly = isMain(process.argv[1]);

if (invokedDirectly) {
  // Let Node flush stdout and close HTTP handles after a verified recovery.
  main().then((c) => { process.exitCode = c; }).catch((e) => {
    process.stderr.write(`[aeb] fatal: ${e?.stack || e}\n`);
    process.exitCode = 70;
  });
}

export {
  submit, enqueue, waitFor, tryCancelQueued, bridgeState, readAlive, pendingCount,
  diagnoseBridge, requestDisposition, probeHostDialogs, probeCepGateway, recoverViaCep,
  taskState, listTasks, fmtMs,
  scanEs3, scanWarnings, checkSyntax, stripComments, stripStrings, buildExprCheckJsx,
  writeAtomic, readJsonSafe, nextId, ensureDirs, sleep, toAePath, nowMs,
  HOME, CEP_PORT, Q, INBOX, OUTBOX, SCRIPTS, DONE, CTL, TASKS, CANCEL, ALIVE,
  HEARTBEAT_THROTTLE_MS, STALE_AFTER_MS, BUSY_QUEUE_MAX_IDLE_MS,
};
