(function (root) {
  'use strict';

  function createGateway(opts) {
    opts = opts || {};
    var http = opts.http || require('http');
    var fs   = opts.fs   || require('fs');
    var path = opts.path || require('path');

    var PORT     = Number(opts.port || process.env.AEB_CEP_PORT || 28160);
    var HOME     = String(opts.home || process.env.AEB_HOME || '').replace(/\\/g, '/');
    var access=String(opts.access || process.env.AEB_ACCESS || '');
    if (!path.isAbsolute(HOME) || !fs.existsSync(path.join(HOME,'src','ae_bridge_boot.jsx')) ||
        !/^[a-zA-Z0-9_-]{40,128}$/.test(access)) throw new Error('Configure AEB_HOME and AEB_ACCESS.');
    var QUEUE    = HOME + '/queue';
    var INBOX    = QUEUE + '/inbox';
    var OUTBOX   = QUEUE + '/outbox';
    var SCRIPTS  = QUEUE + '/scripts';
    var DONE     = QUEUE + '/done';
    var TASKS    = QUEUE + '/tasks';
    var CANCEL   = QUEUE + '/cancel';
    var ALIVE    = QUEUE + '/alive.json';
    var CEPALIVE = QUEUE + '/cep-alive.json';
    var BOOT_JSX = HOME + '/src/ae_bridge_boot.jsx';

    var STALE_MS       = Number(opts.staleMs || 15000);
    var TIMER_BEAT_MS  = 5000; // src/ae_bridge.jsx AEB_HB, not the 60 ms poll interval
    var BUSY_QUEUE_MAX_IDLE_MS = Number(opts.busyQueueMaxIdleMs || 600000);
    var POLL_MS        = Number(opts.pollMs || 5);
    var AUTO_RECOVER   = opts.autoRecover !== undefined
      ? !!opts.autoRecover
      : (process.env.AEB_CEP_AUTO_RECOVER !== '0');
    var AUTO_STALE_MS  = Number(opts.autoStaleMs || 25000);
    var el             = opts.el || {};
    var logger         = opts.log || function () {};
    var setDot         = opts.setDot || function () {};

    var reqCount         = 0;
    var seq              = 0;
    var recoverInFlight  = null;
    var evalInFlight     = false;
    var lastRecover      = null;
    var autoBackoffMs    = 30000;
    var lastAutoTryMs    = 0;
    var failedRearms     = 0;
    var failedSession    = null;
    var checkingWindow   = false;
    var paused           = null;
    var closed           = false;
    var degraded         = false;
    var degradedReqId    = null;
    var degradedSinceMs  = null;
    var drainTimer       = null;
    var lastGoodAlive    = null;
    var lastGoodAliveAt  = 0;
    var ALIVE_GRACE_MS   = Number(opts.aliveGraceMs || 2000);

    function getEvalScriptFn() {
      if (typeof opts.evalScript === 'function') { return opts.evalScript; }
      if (typeof window !== 'undefined' && window.__adobe_cep__ &&
          typeof window.__adobe_cep__.evalScript === 'function') {
        return function (code, cb) { window.__adobe_cep__.evalScript(code, cb); };
      }
      return null;
    }

    function pendingWork(minAge) {
      try {
        return fs.readdirSync(INBOX).some(function (name) {
          if (!/^[A-Za-z0-9_-]+\.req$/.test(name) || fs.existsSync(CANCEL + '/' + name.slice(0, -4))) { return false; }
          if (!minAge) { return true; }
          var mt = fileMtimeMs(INBOX + '/' + name);
          return mt !== null && Date.now() - mt >= minAge;
        });
      } catch (e) { return false; }
    }

    function checkNativeWindow(done) {
      var exe = path.join(process.env.SystemRoot || '', 'System32/WindowsPowerShell/v1.0/powershell.exe');
      var args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', path.join(HOME, 'scripts/ae-probe-dialogs.ps1'), '-Gate'];
      require('child_process').execFile(exe, args,
        { windowsHide: true, timeout: 3500, encoding: 'utf8', maxBuffer: 8192 },
        function (err, stdout) { done(err ? 'window_unknown' : String(stdout).trim()); });
    }

    function pauseRecovery(reason) {
      var a = readAliveStable() || {};
      if (!paused || paused.reason !== reason) { logger('Recovery paused: ' + reason); }
      paused = { reason: reason, session: a.session, beat: a.tsMs, since: Date.now() };
    }

    function autoPaused(a) {
      if (!paused) { return false; }
      if (a && ((a.session !== paused.session && paused.reason !== 'eval_unconfirmed') ||
          (a.driver === 'timer' && a.ready && (a.lastTimerTickMs || a.tsMs) > (paused.beat || paused.since)))) {
        paused = null;
        return false;
      }

      return paused.reason === 'eval_unconfirmed' || Date.now() - paused.since < 5000;
    }

    function withWindow(cb) {
      if (closed || checkingWindow || evalInFlight) { return cb('probe_in_flight'); }
      checkingWindow = true;
      var settled = false;
      function finish(value) {
        if (settled) { return; }
        settled = true;
        checkingWindow = false;
        if (closed) { return; }
        if (value !== 'ready') {
          var reason = (value === 'modal_blocked' || value === 'host_unresponsive' || value === 'activate_ae') ? value : 'window_unknown';
          if (!paused || paused.reason !== 'eval_unconfirmed') { pauseRecovery(reason); }
          return cb(reason);
        }
        if (paused && paused.reason !== 'eval_unconfirmed') { paused = null; }
        cb(null);
      }
      try { (opts.checkWindow || checkNativeWindow)(finish); }
      catch (e) { if (settled) { throw e; } finish('window_unknown'); }
    }

    function evalScriptSafe(code, timeoutMs, cb) {
      var fn = getEvalScriptFn();
      if (!fn) {
        return cb({ ok: false, reason: 'no_evalscript', msg: 'window.__adobe_cep__.evalScript is not available' });
      }
      if (evalInFlight) {
        return cb({ ok: false, reason: 'probe_in_flight', msg: 'another evalScript probe is already in flight' });
      }
      evalInFlight = true;
      var settled = false;
      var tmo = setTimeout(function () {
        if (settled) { return; }
        settled = true;
        evalInFlight = false;
        pauseRecovery('eval_unconfirmed');
        cb({ ok: false, reason: 'eval_timeout', msg: 'evalScript timed out after ' + timeoutMs + 'ms (AE may be modal-blocked or busy)' });
      }, timeoutMs || 5000);

      try {
        fn(code, function (raw) {
          if (settled) { return; }
          settled = true;
          clearTimeout(tmo);
          evalInFlight = false;
          var s = (raw === undefined || raw === null) ? '' : String(raw);
          if (s === 'EvalScript error.') {
            pauseRecovery('eval_unconfirmed');
            return cb({ ok: false, reason: 'eval_error', msg: 'EvalScript error.', raw: s });
          }
          cb({ ok: true, raw: s });
        });
      } catch (e) {
        if (settled) { return; }
        settled = true;
        clearTimeout(tmo);
        evalInFlight = false;
        pauseRecovery('eval_unconfirmed');
        cb({ ok: false, reason: 'eval_throw', msg: String(e) });
      }
    }

    function ensureDir(d) {
      try { if (!fs.existsSync(d)) { fs.mkdirSync(d, { recursive: true }); } } catch (e) {}
    }
    function ensureAll() {
      ensureDir(QUEUE); ensureDir(INBOX); ensureDir(OUTBOX);
      ensureDir(SCRIPTS); ensureDir(DONE); ensureDir(TASKS); ensureDir(CANCEL);
    }

    function pad(n, w) {
      var s = String(n);
      while (s.length < w) { s = '0' + s; }
      return s;
    }
    function newId() {
      var ms = Date.now();
      var pid = (typeof process !== 'undefined' && process.pid ? process.pid : 0) % 100000;
      seq = (seq + 1) % 1000;
      var rand = pad(Math.floor(Math.random() * 46656).toString(36), 3);
      return 'c' + pad(ms, 13) + pad(pid, 5) + pad(seq, 3) + rand;
    }

    function writeAtomic(file, text) {
      var pid = (typeof process !== 'undefined' && process.pid) ? process.pid : 0;
      var rand = Math.random().toString(36).slice(2, 8);
      var tmp = file + '.' + pid + '.' + rand + '.tmp';
      fs.writeFileSync(tmp, text, 'utf8');
      try {
        fs.renameSync(tmp, file);
      } catch (e) {
        try { fs.unlinkSync(file); } catch (e2) {}
        try {
          fs.renameSync(tmp, file);
        } catch (e3) {
          try { fs.unlinkSync(tmp); } catch (e4) {}
          throw e3;
        }
      }
    }

    function readJson(file) {
      try {
        if (!fs.existsSync(file)) { return null; }
        var t = fs.readFileSync(file, 'utf8');
        if (!t || !t.replace(/\s/g, '')) { return null; }
        return JSON.parse(t);
      } catch (e) { return null; }
    }

    function fileMtimeMs(file) {
      try { return fs.statSync(file).mtimeMs; } catch (e) { return null; }
    }

    function isUserStopped(a) {
      if (!a) { return false; }
      return a.alive === false && (a.reason === 'user_stop' || !!a.stopped);
    }

    function activeTaskInfo(a) {
      if (!a || !a.busy || !a.currentReqId) { return null; }
      var id = String(a.currentReqId);
      var tj = readJson(TASKS + '/' + id + '.json');
      var logMt = fileMtimeMs(TASKS + '/' + id + '.log');
      var pctMt = fileMtimeMs(TASKS + '/' + id + '.pct');
      var latestActivity = a.currentStartedTsMs || a.tsMs || 0;
      if (logMt && logMt > latestActivity) { latestActivity = logMt; }
      if (pctMt && pctMt > latestActivity) { latestActivity = pctMt; }
      var running = !tj || tj.status === 'running';
      return {
        id: id,
        running: running,
        startedTsMs: a.currentStartedTsMs || (tj && tj.startedTsMs) || null,
        latestActivityMs: latestActivity,
        idleMs: latestActivity ? (Date.now() - latestActivity) : null
      };
    }

    function readAliveStable() {
      var a = readJson(ALIVE);
      if (a) {
        lastGoodAlive = a;
        lastGoodAliveAt = Date.now();
        return a;
      }

      var tmp = readJson(ALIVE + '.tmp');
      if (tmp) {
        lastGoodAlive = tmp;
        lastGoodAliveAt = Date.now();
        return tmp;
      }
      if (lastGoodAlive && (Date.now() - lastGoodAliveAt) < ALIVE_GRACE_MS) {
        return lastGoodAlive;
      }
      return null;
    }

    function earlyStall(a) {
      return !!a && a.processed === 0 && !a.lastReq &&
        (a.generation === 1 || (a.generation == null && a.timerId === 1) ||
         (a.generation === 2 && a.startupWatch && a.startupWatch.state === 'rearmed')) &&
        typeof a.ticks === 'number' && a.ticks >= 0 && a.ticks <= 1200;
    }

    var startupHelp = 'AE stopped polling during startup. Wait for the startup check. ' +
      'If still stalled, clear AE dialogs, click the Project panel and run aeb recover once. No user script sent.';

    function bridgeState() {
      var a = readAliveStable();
      if (!a) {
        return { state: 'absent', diagnosisHint: 'absent', alive: null, ageMs: null, activeTask: null };
      }
      if (paused) { autoPaused(a); }
      if (isUserStopped(a)) {
        return {
          state: 'stopped',
          diagnosisHint: 'stopped_by_user',
          alive: a,
          ageMs: a.tsMs ? (Date.now() - a.tsMs) : null,
          activeTask: null
        };
      }
      var age = a.tsMs ? (Date.now() - a.tsMs) : null;
      var fresh = (age !== null && age >= 0 && age < STALE_MS &&
        (!earlyStall(a) || a.busy || age < TIMER_BEAT_MS + 1500));
      if (fresh && a.ready === false) {
        return { state: 'starting', diagnosisHint: 'starting', alive: a, ageMs: age, activeTask: null };
      }
      var active = activeTaskInfo(a);
      var hint = 'alive';
      if (!fresh) {
        if (active && active.running && !fs.existsSync(OUTBOX + '/' + active.id + '.res')) {
          hint = 'busy_long_task';
        } else {
          hint = earlyStall(a) && !a.busy ? 'startup_stalled' : 'stale_timer';
        }
      }
      return {
        state: fresh ? 'alive' : 'stale',
        diagnosisHint: hint,
        alive: a,
        ageMs: age,
        activeTask: active
      };
    }

    function requestDisposition(id) {
      id = String(id || '').trim();
      if (!id || !/^[A-Za-z0-9_-]+$/.test(id)) {
        return { id: id, disposition: 'unknown', safeToResubmit: false, error: 'invalid request id' };
      }
      var reqFile  = INBOX + '/' + id + '.req';
      var doneFile = DONE + '/' + id + '.req';
      var resFile  = OUTBOX + '/' + id + '.res';
      var taskFile = TASKS + '/' + id + '.json';

      var hasRes  = fs.existsSync(resFile);
      var hasReq  = fs.existsSync(reqFile);
      var claimed = fs.existsSync(INBOX + '/' + id + '.running');
      var hasDone = fs.existsSync(doneFile);
      var task    = readJson(taskFile);
      var st      = bridgeState();

      if (hasRes) {
        var resObj = readJson(resFile);
        return {
          id: id,
          disposition: 'done',
          safeToResubmit: false,
          ok: resObj ? resObj.ok : null,
          ms: resObj ? resObj.ms : null,
          status: task ? task.status : (resObj && resObj.ok ? 'done' : 'error')
        };
      }
      if (task && task.status === 'running' && !hasDone) {
        var isCurrent = !!(st.alive && st.alive.busy && st.alive.currentReqId === id);
        return {
          id: id,
          disposition: (isCurrent || (!task.session && st.state === 'alive')) ? 'running' : 'uncertain',
          safeToResubmit: false,
          startedTsMs: task.startedTsMs || null,
          progress: task.progress || null
        };
      }
      if (hasReq && !claimed && !hasDone && !task) {
        return {
          id: id,
          disposition: 'queued',
          safeToResubmit: false,
          note: 'Request is still waiting in queue/inbox; do not re-enqueue.'
        };
      }
      if (hasDone || task || claimed) {
        return {
          id: id,
          disposition: 'uncertain',
          safeToResubmit: false,
          note: 'Request was picked up by AE but has no final outbox response yet; inspect AE project state before retrying.'
        };
      }
      return {
        id: id,
        disposition: 'unknown',
        safeToResubmit: false,
        note: 'No record for this request ID in queue (either never submitted or already pruned by GC); inspect AE project state before retrying.'
      };
    }

    function clearDegraded(reason) {
      if (!degraded) { return; }
      degraded = false;
      degradedReqId = null;
      degradedSinceMs = null;
      if (drainTimer) { clearTimeout(drainTimer); drainTimer = null; }
      logger('degraded cleared (' + reason + ')');
    }

    function checkDrain() {
      if (!degraded) { return; }
      if (degradedReqId && fs.existsSync(OUTBOX + '/' + degradedReqId + '.res')) {
        clearDegraded('timed-out request ' + degradedReqId + ' finished');
        return;
      }

      var st0 = bridgeState();
      var prefix = INBOX + '/' + degradedReqId;
      if (st0.state === 'alive' && !st0.alive.busy && st0.alive.tsMs > degradedSinceMs &&
          !fs.existsSync(prefix + '.req') && !fs.existsSync(prefix + '.running')) {
        clearDegraded('new idle heartbeat');
        return;
      }
      drainTimer = setTimeout(checkDrain, 2000);
    }

    function enterDegraded(reqId) {
      degraded = true;
      degradedReqId = reqId || null;
      degradedSinceMs = Date.now();
      logger('entered degraded gate after timeout on ' + (reqId || '?'));
      if (drainTimer) { clearTimeout(drainTimer); }
      drainTimer = setTimeout(checkDrain, 1500);
    }

    function send(res, code, obj) {
      var body = JSON.stringify(obj);
      res.writeHead(code, {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body)
      });
      res.end(body);
    }

    function tryCancelQueued(id) {
      var reqFile  = INBOX + '/' + id + '.req';
      var taskFile = TASKS + '/' + id + '.json';
      var resFile  = OUTBOX + '/' + id + '.res';
      if (!fs.existsSync(reqFile) || fs.existsSync(taskFile) || fs.existsSync(resFile)) {
        return false;
      }
      try { writeAtomic(CANCEL + '/' + id, new Date().toISOString() + '\n'); } catch (e0) {}
      try {
        fs.unlinkSync(reqFile);
      } catch (e1) {
        return false;
      }
      return !fs.existsSync(taskFile) && !fs.existsSync(resFile);
    }

    function submit(jsx, timeoutMs, cb, submitOpts) {
      ensureAll();
      var id = newId();
      var scriptPath = SCRIPTS + '/' + id + '.jsx';
      var reqFile    = INBOX + '/' + id + '.req';
      var resFile    = OUTBOX + '/' + id + '.res';
      var t0 = Date.now();
      var caller = submitOpts && submitOpts.caller
        ? String(submitOpts.caller).replace(/[\r\n]+/g, ' ').trim()
        : '';

      try {
        writeAtomic(scriptPath, jsx);
        writeAtomic(reqFile,
          'id=' + id + '\n' +
          'mode=file\n' +
          'script=' + scriptPath + '\n' +
          (submitOpts && submitOpts.session ? 'expectedSession=' + submitOpts.session + '\n' : '') +
          'timeout=' + timeoutMs + '\n' +
          (caller ? ('caller=' + caller + '\n') : '') +
          'ts=' + t0 + '\n');
      } catch (e) {
        return cb({
          ok: false, id: id, ms: Date.now() - t0,
          disposition: 'not_enqueued', safeToResubmit: true,
          error: { msg: 'gateway could not write the request: ' + String(e) }
        });
      }

      (function poll() {
        if (Date.now() - t0 > timeoutMs) {
          var disp = requestDisposition(id);
          if (disp.disposition === 'queued' && tryCancelQueued(id)) {

            return cb({
              ok: false, id: id, ms: Date.now() - t0,
              stage: 'timeout',
              disposition: 'cancelled_in_queue',
              safeToResubmit: true,
              error: {
                msg: 'queued timeout after ' + timeoutMs + 'ms (withdrawn from inbox before AE pickup; safe to resubmit with a longer timeout_ms)'
              }
            });
          }
          if (disp.disposition !== 'done') {
            enterDegraded(id);
          }
          return cb({
            ok: false, id: id, ms: Date.now() - t0,
            stage: 'timeout',
            disposition: disp.disposition === 'done' ? 'done' : 'uncertain',
            safeToResubmit: false,
            error: {
              msg: 'timeout after ' + timeoutMs + 'ms (disposition=' + disp.disposition +
                   '; AE may still be running it or blocked by a modal; do NOT auto-resubmit writes)'
            }
          });
        }
        if (fs.existsSync(resFile)) {
          var parsed = readJson(resFile);
          if (parsed) {
            if (degraded && degradedReqId === id) { clearDegraded('request completed'); }
            return cb(parsed);
          }
        }
        setTimeout(poll, POLL_MS);
      })();
    }

    function assistTick() {
      if (!AUTO_RECOVER || closed || degraded || checkingWindow || evalInFlight || !getEvalScriptFn()) { return; }
      if (recoverInFlight && !recoverInFlight.verifying) { return; }
      var st = bridgeState(), a = st.alive;
      if (!a || isUserStopped(a) || a.busy || earlyStall(a) || !a.driver || st.ageMs === null ||
          !/^[a-z0-9]+$/i.test(a.session) || !/^\d+$/.test(String(a.timerId))) { return; }
      if (a.driver !== 'cep' && st.ageMs < (a.driver === 'timer' ? TIMER_BEAT_MS : 2000)) { return; }

      if (autoPaused(a) || !pendingWork(600)) { return; }
      withWindow(function (reason) {
        if (reason) { return; }

        var current = readAliveStable();
        if (!current || degraded || autoPaused(current) || earlyStall(current) || isUserStopped(current) || current.busy || current.session !== a.session ||
            current.timerId !== a.timerId || current.tsMs !== a.tsMs || !pendingWork()) { return; }
        wakeQueue(current);
      });
    }

    function wakeQueue(a) {
      var code = "(function(){try{var g=$.global,t=(new Date()).getTime();" +
        "if(t>" + (Date.now() + 3500) + "||g.AEB_SESSION!=='" + a.session + "'||g.AEB_TIMER_ID!==" + a.timerId +
        "||g.AEB_STOPPED||g.AEB_IN_TICK||g.AEB_BUSY||app.isRenderEngine" +
        "||typeof g.AE_BRIDGE_TICK!=='function'||t-(g.AEB_TIMER_TICK_MS||0)<" +
        "(g.AEB_DRIVER==='timer'?" + TIMER_BEAT_MS + ":2000))return 'AEB_SKIP';" +
        "g.AE_BRIDGE_TICK('cep');return 'AEB_WAKE';}catch(e){return 'AEB_WAKE_ERROR';}}());";
      evalScriptSafe(code, 4000, function (r) {
        if (!r.ok || (r.raw !== 'AEB_WAKE' && r.raw !== 'AEB_SKIP')) {
          if (r.ok) { pauseRecovery('eval_unconfirmed'); }
          logger('Queue wake failed: ' + (r.reason || r.raw));
        }
      });
    }

    function waitForFreshAlive(minTsMs, timeoutMs, cb) {
      var deadline = Date.now() + (timeoutMs || 5000);
      (function poll() {
        var st = bridgeState();
        if ((st.state === 'alive' || st.state === 'starting') && st.alive && st.alive.tsMs && st.alive.tsMs >= minTsMs) {
          return cb({ ok: true, st: st });
        }
        if (Date.now() >= deadline) {
          return cb({ ok: false, st: st });
        }
        setTimeout(poll, 100);
      })();
    }

    function isUserStoppedOnDisk() {
      var raw = readJson(ALIVE) || readJson(ALIVE + '.tmp');
      return isUserStopped(raw);
    }

    function recoverBridge(recoverOpts, cb) {
      recoverOpts = recoverOpts || {};
      var force = !!recoverOpts.force;
      var probeTimeoutMs = Number(recoverOpts.timeoutMs || 6000);
      var verifyTimeoutMs = Number(recoverOpts.verifyTimeoutMs || Math.min(probeTimeoutMs, 5000));
      var t0 = Date.now();

      if (recoverInFlight || checkingWindow || evalInFlight) {
        return cb(409, {
          ok: false,
          reason: 'recover_in_flight',
          msg: 'recovery already in progress (single-flight guard)'
        });
      }

      var st0 = bridgeState();
      if (recoverOpts.auto && earlyStall(st0.alive)) {
        return cb(409, {ok: false, reason: 'startup_stalled', msg: startupHelp});
      }
      if (recoverOpts.auto && (degraded || !pendingWork() || autoPaused(st0.alive))) {
        return cb(409, {ok: false, reason: 'auto_recovery_idle'});
      }
      if ((st0.diagnosisHint === 'stopped_by_user' || isUserStoppedOnDisk()) && !force) {
        return cb(409, {
          ok: false,
          reason: 'stopped_by_user',
          msg: 'Bridge was explicitly stopped by user (alive:false). Pass {"force":true} to re-arm.'
        });
      }
      if (st0.alive && st0.alive.busy && !force) {
        return cb(409, {
          ok: false,
          reason: 'busy_long_task',
          currentReqId: st0.activeTask ? st0.activeTask.id : null,
          msg: 'AE is currently running a long task; refusing to interrupt. Pass {"force":true} to override.'
        });
      }
      var oldTimerId = (st0.alive && st0.alive.timerId !== undefined) ? st0.alive.timerId : null;
      var oldBeats   = (st0.alive && st0.alive.beats !== undefined) ? st0.alive.beats : 0;
      var priorPause = paused; // An explicit recovery may clear an older pause, never a new one.
      recoverInFlight = { startedMs: t0, auto: !!recoverOpts.auto };
      withWindow(function (reason) {
        if (reason) { return windowRefused(reason); }
        if ((st0.state === 'alive' || st0.state === 'starting') && !force) {
          var nowState = bridgeState();
          if (nowState.state === 'stopped' || isUserStoppedOnDisk()) {
            return finish(409, {ok: false, reason: 'stopped_by_user', msg: 'Stopped during window check.'});
          }
          if (nowState.alive && nowState.alive.busy) {
            return finish(409, {ok: false, reason: 'busy_long_task', msg: 'A task started during window check.'});
          }
          return verifyExisting();
        }
        probeAndBoot();
      });

      function windowRefused(reason) {
        finish(409, {ok: false, reason: reason, msg: reason === 'activate_ae'
          ? 'Activate the AE main window first. No recovery script sent.'
          : 'Cannot confirm an enabled AE window. No recovery script sent.'});
      }

      function unconfirmedEval() {
        return paused && paused.reason === 'eval_unconfirmed' && (recoverOpts.auto || paused !== priorPause);
      }

      function verified(vr) {
        if (unconfirmedEval()) { return false; }
        if (vr && vr.ok === true && vr.result && vr.result.recoverVerify === true) { return true; }

        if (!vr || vr.disposition !== 'cancelled_in_queue' || vr.safeToResubmit !== true) {
          pauseRecovery('eval_unconfirmed');
        }
        return false;
      }

      function verifyExisting() {
        recoverInFlight.verifying = true;
        return submit('$.global.AEB_OUT = { recoverVerify: true, alive: true, driver: $.global.AEB_DRIVER, timerId: $.global.AEB_TIMER_ID, beats: $.global.AEB_BEATS };', verifyTimeoutMs, function (vr) {
          recoverInFlight.verifying = false;
          if (verified(vr)) {
            clearDegraded('verified alive');
            return finish(200, {
              ok: true,
              action: 'already_alive',
              driver: vr.result.driver || null,
              timerVerified: vr.result.driver === 'timer',
              timerId: vr.result && vr.result.timerId !== undefined ? vr.result.timerId : (st0.alive ? st0.alive.timerId : null),
              beats: vr.result && vr.result.beats !== undefined ? vr.result.beats : (st0.alive ? st0.alive.beats : null),
              verifiedByQueue: true,
              ms: Date.now() - t0
            });
          }
          if (unconfirmedEval()) {
            return finish(503, { ok: false, reason: 'queue_verify_failed',
              disposition: vr && vr.disposition, msg: 'Queue verification unconfirmed. No further script sent.' });
          }
          withWindow(function (reason) {
            if (reason) { return windowRefused(reason); }
            probeAndBoot();
          });
        });
      }

      function finish(httpCode, payload) {
        recoverInFlight = null;
        lastRecover = {
          ts: new Date().toISOString(),
          tsMs: Date.now(),
          ok: !!payload.ok,
          action: payload.action || payload.reason || 'unknown',
          timerVerified: payload.timerVerified === true,
          oldTimerId: oldTimerId,
          newTimerId: payload.newTimerId !== undefined ? payload.newTimerId : null,
          ms: Date.now() - t0
        };
        if (payload.ok) {
          autoBackoffMs = 30000;
          failedRearms = 0;
          paused = null;
        } else if (recoverOpts.auto) {
          autoBackoffMs = Math.min(autoBackoffMs * 2, 120000);
          if (payload.reason === 'queue_verify_failed' || payload.reason === 'heartbeat_not_fresh') {
            failedRearms++;
            failedSession = (readAliveStable() || {}).session;
          }
        }
        logger('RECOVER -> ' + (payload.ok ? 'OK' : 'FAIL') + ' (' + lastRecover.action + ', ' + lastRecover.ms + 'ms)');
        cb(httpCode, payload);
      }

      function mayBoot() {
        if (recoverOpts.canContinue && !recoverOpts.canContinue()) {
          finish(409, {ok: false, reason: 'request_changed', msg: 'Caller left or queue changed.'});
          return false;
        }
        if (unconfirmedEval() || (recoverOpts.auto && degraded)) {
          finish(409, { ok: false, reason: 'recovery_paused', msg: 'Previous request unconfirmed.' });
          return false;
        }
        if (closed || (recoverOpts.auto && !pendingWork())) {
          finish(409, { ok: false, reason: 'queue_empty', msg: 'No queued work remains.' });
          return false;
        }
        if (force) { return true; }
        var current = bridgeState();
        if (current.state === 'stopped' || isUserStoppedOnDisk()) {
          finish(409, { ok: false, reason: 'stopped_by_user', msg: 'Stopped during recovery.' });
          return false;
        }
        if (current.alive && current.alive.busy) {
          finish(409, { ok: false, reason: 'busy_long_task', msg: 'A task started during recovery.' });
          return false;
        }
        if (current.alive && st0.alive && current.alive.session !== st0.alive.session) {
          finish(409, { ok: false, reason: 'session_changed', msg: 'AE session changed during recovery.' });
          return false;
        }
        if (current.state === 'alive' && current.alive.tsMs > ((st0.alive && st0.alive.tsMs) || 0)) {
          finish(409, { ok: false, reason: 'heartbeat_advanced', msg: 'Heartbeat advanced during recovery. Timer left unchanged.' });
          return false;
        }
        return true;
      }

      function probeAndBoot() {
        if (!mayBoot()) { return; }
        if (!getEvalScriptFn()) {
          return finish(501, { ok: false, reason: 'no_evalscript', msg: 'CEP evalScript is unavailable.' });
        }
        evalScriptSafe('(function(){ return "AEB_PROBE_OK|" + String(app.version); }());', probeTimeoutMs, afterProbe);
      }

      function afterProbe(pr) {
        if (!pr.ok || !/^AEB_PROBE_OK\|\d+(?:\.\d+)*(?:x\d+)?$/.test(pr.raw)) {
          if (pr.ok) { pauseRecovery('eval_unconfirmed'); }
          return finish(503, {
            ok: false,
            reason: 'host_unresponsive_or_modal',
            detail: pr.msg || pr.raw || 'probe failed',
            msg: 'AE ExtendScript engine did not respond to read-only probe (likely modal dialog or busy main thread). Close any modal dialog in AE, then retry recover.'
          });
        }

        if (!mayBoot()) { return; }
        withWindow(function (reason) {
          if (reason) { return windowRefused(reason); }
          if (mayBoot()) { bootOnce(); }
        });
      }

      function bootOnce() {

        var escapedBoot = BOOT_JSX.replace(/\\/g, '/').replace(/'/g, "\\'");
        var bootCode =
          "(function(){" +
          "try{" +
          "if((new Date()).getTime()>" + (Date.now() + 9500) + "||$.global.AEB_BUSY||$.global.AEB_IN_TICK||app.isRenderEngine" +
          (force ? "" : "||$.global.AEB_STOPPED") + ")return 'AEB_BOOT|0|null|expired, busy or stopped';" +
          "var prevGen=$.global.AEB_GENERATION||0;" +
          "$.evalFile(new File('" + escapedBoot + "'));" +
          "if($.global.AEB_GENERATION!==prevGen+1)return 'AEB_BOOT|0|null|timer was not replaced';" +
          "return 'AEB_BOOT|' + ($.global.AEB_BOOT_OK ? '1' : '0') + '|' + String($.global.AEB_TIMER_ID) + '|' + String($.global.AEB_BOOT_MSG || '');" +
          "}catch(e){return 'AEB_BOOT|0|null|' + String(e);}" +
          "}());";

        var markTs = Date.now() - 250;
        evalScriptSafe(bootCode, 10000, function (br) {
          if (!br.ok) {
            return finish(500, {
              ok: false,
              reason: 'boot_eval_failed',
              detail: br.msg || br.raw,
              msg: 'Failed to execute ae_bridge_boot.jsx via CEP evalScript.'
            });
          }
          var parts = String(br.raw || '').split('|');
          var bootOk = /^AEB_BOOT\|1\|(\d+)\|timerId=\1(?: .*)?$/.test(br.raw);
          if (!bootOk) {
            pauseRecovery('eval_unconfirmed');
            return finish(500, {
              ok: false,
              reason: 'boot_reported_false',
              detail: br.raw,
              msg: 'ae_bridge_boot.jsx reported failure: ' + (parts.slice(3).join('|') || br.raw)
            });
          }

          waitForFreshAlive(markTs, 6000, function (wr) {
            if (!wr.ok) {
              return finish(503, {
                ok: false,
                reason: 'heartbeat_not_fresh',
                oldTimerId: oldTimerId,
                msg: 'Boot succeeded via evalScript, but alive.json did not refresh within 6s.'
              });
            }
            recoverInFlight.verifying = true;
            submit('$.global.AEB_OUT = { recoverVerify: true, driver: $.global.AEB_DRIVER, timerId: $.global.AEB_TIMER_ID, beats: $.global.AEB_BEATS, ae: String(app.version) };', 6000, function (qr) {
              if (!verified(qr)) {
                return finish(503, {
                  ok: false,
                  reason: 'queue_verify_failed',
                  oldTimerId: oldTimerId,
                  detail: qr && qr.error ? qr.error.msg : 'queue verification failed',
                  msg: 'Timer re-armed, but read-only queue verification request failed.'
                });
              }
              clearDegraded('recovered via CEP evalScript');
              var newTimerId = qr.result.timerId !== undefined ? qr.result.timerId : (wr.st.alive ? wr.st.alive.timerId : null);
              var newBeats   = qr.result.beats !== undefined ? qr.result.beats : (wr.st.alive ? wr.st.alive.beats : null);
              finish(200, {
                ok: true,
                action: 'recovered',
                verificationId: qr.id,
                driver: qr.result.driver || null,
                timerVerified: qr.result.driver === 'timer',
                oldTimerId: oldTimerId,
                newTimerId: newTimerId,
                oldBeats: oldBeats,
                beats: newBeats,
                ae: qr.result.ae || (wr.st.alive ? wr.st.alive.ae : null),
                verifiedByQueue: true,
                ms: Date.now() - t0
              });
            });
          });
        });
      }
    }

    function idleForRequest(a) {
      if (!a || !a.session || !a.ready || !a.alive || a.busy !== false ||
          a.currentReqId || a.pending !== 0 || a.reason || a.stopped ||
          !(a.processed > 0 && a.lastReq) || !Number.isSafeInteger(a.timerId)) return false;
      try {
        if (fs.readdirSync(QUEUE + '/ctl').length) return false;
        return fs.readdirSync(INBOX).every(function (name) {
          if (!/\.(req|claim|running|tmp)$/i.test(name)) return true;
          if (!/^[rc][0-9]{13}[A-Za-z0-9_-]*\.running$/.test(name) ||
              !(a.startedMs > 0 && a.startedMs <= a.tsMs)) return false;
          var file = fs.lstatSync(INBOX + '/' + name);
          return file.isFile() && [file.ctimeMs,file.mtimeMs,file.birthtimeMs].every(function (ms) {
            return ms > 0 && ms + 1000 < a.startedMs;
          });
        });
      } catch (e) { return false; }
    }

    var server = http.createServer(function (req, res) {
      if (req.headers.host !== '127.0.0.1:'+PORT || req.headers.origin ||
          req.headers['x-bridge-auth'] !== access) {
        res.writeHead(403);
        return res.end('Forbidden');
      }
      var url = (req.url || '/').split('?')[0];

      if (req.method === 'GET' && url === '/health') {
        var st = bridgeState();
        return send(res, 200, {
          ok: true,
          gateway: 'cep',
          recoveryGuard: 'local-v1',
          port: PORT,
          bridge: st.state,
          bridgeAgeMs: st.ageMs,
          recoveryPause: paused && paused.reason,
          diagnosisHint: st.diagnosisHint,
          degraded: degraded,
          degradedReqId: degradedReqId,
          recoverInFlight: !!recoverInFlight,
          evalScriptAvailable: !!getEvalScriptFn()
        });
      }

      if (req.method === 'GET' && url === '/status') {
        var s2 = bridgeState();
        return send(res, 200, {
          gateway: 'cep',
          recoveryGuard: 'local-v1',
          port: PORT,
          state: s2.state,
          diagnosisHint: s2.diagnosisHint,
          ageMs: s2.ageMs,
          recoveryPause: paused && paused.reason,
          alive: s2.alive,
          activeTask: s2.activeTask,
          degraded: degraded,
          degradedReqId: degradedReqId,
          degradedSinceMs: degradedSinceMs,
          recoverInFlight: !!recoverInFlight,
          evalScriptAvailable: !!getEvalScriptFn(),
          lastRecover: lastRecover
        });
      }

      if (req.method === 'GET' && url.indexOf('/req/') === 0) {
        var rid = decodeURIComponent(url.slice('/req/'.length));
        var d = requestDisposition(rid);
        return send(res, 200, { ok: true, id: d.id, disposition: d.disposition, safeToResubmit: d.safeToResubmit, detail: d });
      }

      if (req.method === 'POST' && url === '/recover') {
        var rbody = '';
        req.setEncoding('utf8');
        req.on('data', function (c) { rbody += c; if (rbody.length > 65536) { req.destroy(); } });
        req.on('end', function () {
          var payload = {};
          if (rbody && rbody.replace(/\s/g, '')) {
            try { payload = JSON.parse(rbody); }
            catch (e) { return send(res, 400, { ok: false, error: { msg: 'body must be JSON' } }); }
          }
          recoverBridge({ force: !!payload.force, timeoutMs: payload.timeout_ms }, function (code, obj) {
            send(res, code, obj);
          });
        });
        return;
      }

      if (req.method === 'POST' && (url === '/exec' || url === '/')) {
        var body = '';
        req.setEncoding('utf8');
        req.on('data', function (c) {
          body += c;
          if (body.length > 32 * 1024 * 1024) { req.destroy(); }
        });
        req.on('end', function () {
          var payload;
          try { payload = JSON.parse(body); }
          catch (e) { return send(res, 400, { ok: false, error: { msg: 'body must be JSON' } }); }

          var jsx = payload && (payload.jsx || payload.code);
          if (typeof jsx !== 'string' || !jsx) { return send(res, 400, { ok: false, error: { msg: 'missing "jsx"' } }); }
          var timeout = Number(payload.timeout_ms) || 30000;
          var deadline = Date.now() + timeout;
          var recovering = null, verification = null;
          var gone = false;
          res.once('close', function () { gone = true; });
          function connected() {
            return !closed && !gone && !res.destroyed && !res.writableEnded && !!res.socket &&
              !res.socket.destroyed && Date.now() + 100 < deadline;
          }
          function notSent(reason) {
            if (gone || res.destroyed) return;
            send(res, 503, {ok:false, disposition:'not_dispatched', safeToResubmit:false,
              diagnosisHint:reason, error:{msg:'Recovery incomplete (' + reason + '). No user script sent.'}});
          }
          function unchanged() {
            if (!connected() || degraded || paused) return false;
            var now = readJson(ALIVE);
            return !!now && now.session === recovering.session && now.timerId === recovering.timerId &&
              now.tsMs === recovering.tsMs && idleForRequest(now);
          }

          if (degraded && degradedReqId && fs.existsSync(OUTBOX + '/' + degradedReqId + '.res')) {
            clearDegraded('previous timed-out request completed');
          }
          if (degraded) {
            return send(res, 503, {
              ok: false,
              disposition: 'not_dispatched',
              safeToResubmit: false,
              degradedReqId: degradedReqId,
              error: {
                msg: 'gateway is degraded waiting for timed-out request ' + (degradedReqId || '?') +
                     ' to drain. Inspect GET /req/' + (degradedReqId || '<id>') + ' or POST /recover first.'
              }
            });
          }

          function dispatchWhenReady(attempt) {
            var st3 = bridgeState();
            if (recovering) {
              var fresh = st3.alive;
              if (!connected() || degraded || paused || recoverInFlight || st3.state !== 'alive' ||
                  !fresh || fresh.session !== recovering.session || fresh.driver !== 'timer' ||
                  !verification || fresh.timerId !== verification.newTimerId ||
                  !(fresh.lastTimerTickMs > recovering.tsMs) ||
                  (fresh.busy && fresh.currentReqId !== verification.verificationId)) {
                return notSent('session_changed_or_busy');
              }

              if (fresh.lastReq !== verification.verificationId || !idleForRequest(fresh)) {
                if (attempt < 20 && (fresh.lastReq === verification.verificationId || fresh.lastReq === recovering.lastReq)) {
                  return setTimeout(function () { dispatchWhenReady(attempt + 1); }, 40);
                }
                return notSent('session_changed_or_busy');
              }
            }
            if (st3.state === 'absent' && attempt < 3) {
              return setTimeout(function () { dispatchWhenReady(attempt + 1); }, 80);
            }
            var allowBusyQueue = (
              st3.state === 'stale' &&
              st3.diagnosisHint === 'busy_long_task' &&
              st3.activeTask &&
              st3.activeTask.running &&
              (st3.activeTask.idleMs === null || st3.activeTask.idleMs < BUSY_QUEUE_MAX_IDLE_MS)
            );
            if (st3.state !== 'alive' && !allowBusyQueue) {
              if (st3.diagnosisHint === 'startup_stalled') {
                return send(res, 503, {ok:false, disposition:'not_dispatched', safeToResubmit:false,
                  diagnosisHint:st3.diagnosisHint, error:{msg:startupHelp}});
              }
              if (payload.recover_if_stale === true && AUTO_RECOVER && !recovering &&
                  st3.diagnosisHint === 'stale_timer' && !recoverInFlight && !degraded && !paused &&
                  !checkingWindow && !evalInFlight && Date.now() + 5000 < deadline &&
                  (!lastRecover || lastRecover.tsMs < st3.alive.tsMs) && idleForRequest(st3.alive)) {
                recovering = st3.alive;
                return setTimeout(function () {
                  if (!unchanged() || recoverInFlight || checkingWindow || evalInFlight) return notSent('request_changed');
                  recoverBridge({force:false, timeoutMs:4000, canContinue:unchanged}, function (status, result) {
                    if (status !== 200 || !result.verifiedByQueue || !result.timerVerified) {
                      return notSent(result.reason || 'timer_unconfirmed');
                    }
                    verification = result;
                    dispatchWhenReady(0);
                  });
                }, 450);
              }
              return send(res, 503, {
                ok: false,
                disposition: 'not_dispatched',
                safeToResubmit: false,
                diagnosisHint: st3.diagnosisHint,
                error: {
                  msg: 'the AE-side bridge is ' + st3.state + ' (' + st3.diagnosisHint + '). ' +
                       (st3.diagnosisHint === 'stopped_by_user'
                         ? 'It was explicitly stopped by user; call POST /recover with {"force":true} or re-boot.'
                         : 'Clear any AE modal dialog, then call POST /recover (or `node aeb.mjs recover`).')
                }
              });
            }

            var tmo = recovering ? deadline - Date.now() : timeout;
            reqCount++;
            if (el.count) { el.count.textContent = String(reqCount); }

            submit(jsx, tmo, function (r) {
              if (r.ok === true && r.error === null && r.result !== undefined) {
                send(res, 200, r);
              } else if (r.stage || (r.error && r.error.msg && /timeout/.test(r.error.msg))) {
                send(res, 504, r);
              } else {
                send(res, 200, r);
              }
              logger('POST /exec ' + (r.id || '?') + ' -> ' + (r.ok ? 'ok' : 'error') +
                     ' (' + (r.ms || 0) + 'ms)');
            }, { caller: payload.caller || '', session: st3.alive.session });
          }
          dispatchWhenReady(0);
        });
        return;
      }

      send(res, 404, { ok: false, error: { msg: 'unknown route ' + url } });
    });

    function beatCep() {
      try {
        ensureDir(QUEUE);
        writeAtomic(CEPALIVE, JSON.stringify({
          ts: new Date().toISOString(),
          tsMs: Date.now(),
          port: PORT,
          pid: (typeof process !== 'undefined' ? process.pid : 0),
          evalScriptAvailable: !!getEvalScriptFn(),
          degraded: degraded,
          lastRecover: lastRecover,
          recoveryPause: paused && paused.reason,
          failedRearms: failedRearms
        }));
      } catch (e) {   }
    }

    function autoWatchdogTick() {
      if (!AUTO_RECOVER || closed || degraded || recoverInFlight || checkingWindow || evalInFlight || !getEvalScriptFn()) { return; }
      var st = bridgeState();
      if (st.state === 'alive' || (st.alive && st.alive.session !== failedSession)) { failedRearms = 0; }
      if (failedRearms >= 2) { return; } // Keep the guarded wake path, stop the reload loop.
      if (st.diagnosisHint !== 'stale_timer') { return; }
      if (st.ageMs === null || st.ageMs < AUTO_STALE_MS) { return; }
      if (autoPaused(st.alive) || !pendingWork()) { return; }
      if (Date.now() - lastAutoTryMs < autoBackoffMs) { return; }
      lastAutoTryMs = Date.now();
      logger('watchdog detected stale_timer (' + st.ageMs + 'ms) -> attempting single-flight recover');
      recoverBridge({ auto: true, force: false, timeoutMs: 4000 }, function () {});
    }

    var timers = [];
    function start(cb) {
      server.on('error', function (e) {
        setDot('err');
        logger('SERVER ERROR: ' + (e && e.code ? e.code : '') + ' ' + String(e));
        if (e && e.code === 'EADDRINUSE') {
          logger('Port ' + PORT + ' is already taken - another AE panel or process holds it.');
        }
      });
      server.listen(PORT, '127.0.0.1', function () {
        setDot('on');
        if (el.port) { el.port.textContent = String(PORT); }
        logger('listening on http://127.0.0.1:' + PORT + ' (evalScript=' + (!!getEvalScriptFn()) + ')');
        var st = bridgeState();
        logger('bridge state: ' + st.state + ' (' + st.diagnosisHint + ')');
        if (el.bridge) { el.bridge.textContent = st.state; }
        beatCep();
        if (!opts.disableTimers) {
          timers.push(setInterval(beatCep, 10000));
          if (AUTO_RECOVER) { timers.push(setInterval(assistTick, 1000)); }
          timers.push(setInterval(function () {
            var s = bridgeState();
            if (el.bridge) {
              el.bridge.textContent = s.state + ' [' + s.diagnosisHint + ']' +
                (s.ageMs !== null ? ' (' + s.ageMs + 'ms)' : '') +
                (s.diagnosisHint === 'startup_stalled' ? ' · 启动时停跳，等待桥自检。仍未恢复时请检查弹窗，点项目面板后执行一次 aeb recover。' :
                  paused ? ' · ' + paused.reason : s.alive && s.alive.driver === 'cep' ? ' · CEP 临时代跑' : '');
            }
            setDot(s.state === 'alive' && !degraded ? 'on' : 'err');
          }, 5000));
          timers.push(setInterval(autoWatchdogTick, 20000));
        }
        if (cb) { cb(null, server); }
      });
    }

    function stop(cb) {
      closed = true;
      for (var i = 0; i < timers.length; i++) { clearInterval(timers[i]); }
      timers = [];
      if (drainTimer) { clearTimeout(drainTimer); drainTimer = null; }
      try { server.close(cb); } catch (e) { if (cb) { cb(); } }
    }

    return {
      server: server,
      start: start,
      stop: stop,
      bridgeState: bridgeState,
      assistTick: assistTick,
      autoWatchdogTick: autoWatchdogTick,
      requestDisposition: requestDisposition,
      recoverBridge: recoverBridge,
      enterDegraded: enterDegraded,
      clearDegraded: clearDegraded
    };
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { createGateway: createGateway };
  }

  if (typeof window !== 'undefined' && typeof document !== 'undefined' && !window.__AEB_CEP_NO_AUTOBOOT__) {
    var el = {
      dot:    document.getElementById('dot'),
      port:   document.getElementById('port'),
      bridge: document.getElementById('bridge'),
      count:  document.getElementById('count'),
      log:    document.getElementById('log')
    };
    function uiLog(m) {
      var t = new Date().toTimeString().slice(0, 8);
      if (el.log) {
        el.log.textContent = '[' + t + '] ' + m + '\n' + el.log.textContent;
        if (el.log.textContent.length > 8000) { el.log.textContent = el.log.textContent.slice(0, 8000); }
      }
    }
    function uiDot(cls) { if (el.dot) { el.dot.className = cls; } }

    if (typeof require === 'undefined') {
      uiDot('err');
      uiLog('FATAL: Node.js is not enabled for this panel.');
      uiLog('The manifest must carry --enable-nodejs in CEFCommandLine.');
      return;
    }

    var gw = createGateway({ el: el, log: uiLog, setDot: uiDot });
    gw.start();
    window.addEventListener('beforeunload', function () { gw.stop(); });
  }
})(this);
