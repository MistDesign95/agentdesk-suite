var AEB_VER  = "0.2.3";
var AEB_TAG  = "AE_BRIDGE_TICK";    
var AEB_MS   = 60;                 

var AEB_HB   = 5000;                
var AEB_STARTUP_WATCH_MS = 35000;    
var AEB_STARTUP_GAP_MS = 15000;      
var AEB_MAXDEPTH = 5;               
var AEB_MAXITEMS = 100;             
var AEB_PER_TICK = 4;               
var AEB_TICK_BUDGET_MS = 250;       
var AEB_GC_MAX_DEL_DIR = 80;        

function aebHome() {
    try { if ($.global.AEB_HOME) { return String($.global.AEB_HOME); } } catch (e) {}
    throw new Error("Load ae_bridge_boot.jsx first.");
}

function aebP() {
    var h = aebHome();
    var q = h + "/queue";
    return {
        home: h, queue: q,
        inbox:   q + "/inbox",
        outbox:  q + "/outbox",
        done:    q + "/done",
        scripts: q + "/scripts",
        ctl:     q + "/ctl",           
        tasks:   q + "/tasks",
        cancel:  q + "/cancel",
        alive:   q + "/alive.json",
        cepAlive: q + "/cep-alive.json",
        log:     q + "/bridge.log"
    };
}

function aebTrim(s) {
    s = String(s);
    var a = 0, b = s.length;
    while (a < b && (s.charAt(a) === " " || s.charAt(a) === "\t")) { a++; }
    while (b > a && (s.charAt(b - 1) === " " || s.charAt(b - 1) === "\t")) { b--; }
    return s.substring(a, b);
}

function aebStamp() {
    var d = new Date();
    function p2(n) { return (n < 10 ? "0" : "") + n; }
    return d.getFullYear() + "-" + p2(d.getMonth() + 1) + "-" + p2(d.getDate()) +
           "T" + p2(d.getHours()) + ":" + p2(d.getMinutes()) + ":" + p2(d.getSeconds());
}

function aebSession() {
    var g = $.global;
    if (!g.AEB_SESSION) {
        g.AEB_SESSION = "s" + (new Date()).getTime().toString(36) +
                        "x" + Math.floor(Math.random() * 46656).toString(36);
    }
    return g.AEB_SESSION;
}

function aebEnsureDir(path) {
    try {
        var d = new Folder(path);
        if (!d.exists) { return d.create(); }
        return true;
    } catch (e) { return false; }
}

function aebRead(path) {

    if (!path || String(path).length === 0) { return null; }
    try {
        var f = new File(String(path));
        if (!f.exists) { return null; }
        f.encoding = "UTF-8";
        if (!f.open("r")) { return null; }         
        var s = f.read();
        f.close();
        return s;
    } catch (e) { return null; }
}

function aebWrite(path, text) {
    if (!path || String(path).length === 0) { return false; }
    try {
        var f = new File(String(path));
        f.encoding = "UTF-8";
        if (!f.open("w")) { return false; }         
        f.write(text);
        f.close();
        return true;
    } catch (e) { return false; }
}

function aebWriteAtomic(path, text) {

    if (!path || String(path).length === 0) { return false; }
    try {
        var tmpPath = String(path) + ".tmp";
        if (!aebWrite(tmpPath, text)) { return aebWrite(path, text); }
        var tgt = new File(String(path));
        try { if (tgt.exists) { tgt.remove(); } } catch (eD) {}
        var ok = false;
        try { ok = (new File(tmpPath)).copy(String(path)); } catch (eC) { ok = false; }
        try { (new File(tmpPath)).remove(); } catch (eR) {}
        if (ok && (new File(String(path)).exists)) { return true; }
        return aebWrite(path, text);
    } catch (e) {
        try { return aebWrite(path, text); } catch (e2) { return false; }
    }
}

function aebAppend(path, line) {
    if (!path) { return false; }
    try {
        var f = new File(String(path));
        f.encoding = "UTF-8";
        if (!f.open("a")) { return false; }
        f.write(line + "\n");
        f.close();
        return true;
    } catch (e) { return false; }
}

function aebLog(msg) {
    try {
        var P = aebP();
        aebEnsureDir(P.queue);
        aebAppend(P.log, "[" + aebStamp() + "] " + msg);
    } catch (e) {   }
}

function aebHex4(n) {
    var h = "0123456789abcdef";
    n = n & 0xFFFF;
    return h.charAt((n >> 12) & 15) + h.charAt((n >> 8) & 15) +
           h.charAt((n >> 4) & 15) + h.charAt(n & 15);
}

function aebEsc(s) {
    s = String(s);
    var out = "";
    for (var i = 0; i < s.length; i++) {
        var c = s.charAt(i);
        var n = s.charCodeAt(i);
        if (c === "\"") { out += "\\\""; }
        else if (c === "\\") { out += "\\\\"; }
        else if (c === "\n") { out += "\\n"; }
        else if (c === "\r") { out += "\\r"; }
        else if (c === "\t") { out += "\\t"; }
        else if (n < 32) { out += "\\u" + aebHex4(n); }
        else { out += c; }
    }
    return "\"" + out + "\"";
}

function aebEscJsPath(s) {
    s = String(s);
    var o = "";
    for (var i = 0; i < s.length; i++) {
        var c = s.charAt(i);
        if (c === "\\") { o += "\\\\"; }
        else if (c === "'") { o += "\\'"; }
        else if (c === "\n") { o += "\\n"; }
        else if (c === "\r") { o += "\\r"; }
        else { o += c; }
    }
    return o;
}

function aebJson(v, ind, depth, seen) {
    ind = ind || "";
    depth = depth || 0;
    if (depth > AEB_MAXDEPTH) { return "\"<max-depth>\""; }
    if (v === null || v === undefined) { return "null"; }

    var t = typeof v;
    if (t === "number") { return isFinite(v) ? String(v) : "null"; }
    if (t === "boolean") { return v ? "true" : "false"; }
    if (t === "string") { return aebEsc(v); }
    if (t === "function") { return "\"<function>\""; }

    if (!seen) { seen = []; }
    for (var c = 0; c < seen.length; c++) {
        if (seen[c] === v) { return "\"<circular>\""; }
    }
    seen.push(v);

    var out;

    if (v instanceof Array) {
        if (v.length === 0) {
            out = "[]";
        } else {
            var ni = ind + "  ";
            var a = [];
            var n = v.length < AEB_MAXITEMS ? v.length : AEB_MAXITEMS;
            for (var i = 0; i < n; i++) { a.push(ni + aebJson(v[i], ni, depth + 1, seen)); }
            if (v.length > AEB_MAXITEMS) {
                a.push(ni + "\"<... " + (v.length - AEB_MAXITEMS) + " more items>\"");
            }
            out = "[\n" + a.join(",\n") + "\n" + ind + "]";
        }
    } else if (t === "object") {
        var ks = [];
        var truncated = false;
        try {
            for (var k in v) {
                if (!v.hasOwnProperty(k)) { continue; }
                if (ks.length >= AEB_MAXITEMS) { truncated = true; break; }
                ks.push(k);
            }
        } catch (eK) {   }

        if (ks.length === 0) {

            try {
                var s = v.toString();
                out = (s && s.indexOf("[object") !== 0) ? aebEsc(s) : "{}";
            } catch (eS) { out = "{}"; }
        } else {
            var ni2 = ind + "  ";
            var o = [];
            for (var j = 0; j < ks.length; j++) {
                var val;
                try { val = v[ks[j]]; } catch (eV) { val = "<unreadable>"; }
                o.push(ni2 + aebEsc(ks[j]) + ": " + aebJson(val, ni2, depth + 1, seen));
            }
            if (truncated) { o.push(ni2 + "\"<... more properties>\": null"); }
            out = "{\n" + o.join(",\n") + "\n" + ind + "}";
        }
    } else {
        out = aebEsc(String(v));
    }

    seen.pop();
    return out;
}

function aebAlive(force) {
    try {
        var g = $.global;
        var now = (new Date()).getTime();
        if (!force && g.AEB_LAST_BEAT && (now - g.AEB_LAST_BEAT) < AEB_HB) { return; }
        var P = aebP();
        var o = {
            alive: !!g.AEB_READY,
            ready: !!g.AEB_READY,
            driver: g.AEB_DRIVER || "starting",
            lastTimerTickMs: g.AEB_TIMER_TICK_MS || null,
            tickErrors: g.AEB_TICK_ERRORS || 0,
            reason: null,
            ver: AEB_VER,
            session: aebSession(),
            generation: g.AEB_GENERATION,
            startedMs: g.AEB_STARTED_MS || null,
            startupWatch: g.AEB_STARTUP_WATCH || null,
            beats: (g.AEB_BEATS || 0) + 1,
            ts: aebStamp(),
            tsMs: now,
            ae: String(app.version),
            tickMs: AEB_MS,
            timerId: (g.AEB_TIMER_ID === undefined ? null : g.AEB_TIMER_ID),
            busy: g.AEB_BUSY ? true : false,
            currentReqId: g.AEB_CURRENT_REQ || null,
            currentStartedTsMs: (g.AEB_CURRENT_STARTED_MS === undefined ? null : g.AEB_CURRENT_STARTED_MS),
            processed: g.AEB_PROCESSED || 0,
            errors: g.AEB_ERRORS || 0,
            lastReq: g.AEB_LAST_REQ || null,
            lastMs: (g.AEB_LAST_MS === undefined ? null : g.AEB_LAST_MS),
            lastStatus: g.AEB_LAST_STATUS || null,

            ticks: g.AEB_TICKS || 0,
            libs: aebLibCount(),
            pending: aebCountPending()
        };
        aebEnsureDir(P.queue);
        if (aebWriteAtomic(P.alive, aebJson(o, "  ", 0))) {
            g.AEB_LAST_BEAT = now;
            g.AEB_BEATS = o.beats;
        }
    } catch (e) {   }
}

function aebCountPending() {
    try {
        var d = new Folder(aebP().inbox);
        if (!d.exists) { return 0; }
        var f = d.getFiles("*.req");
        return f ? f.length : 0;
    } catch (e) { return -1; }
}

function aebLibCount() {
    try {
        var n = 0, L = $.global.AEB_LIBS;
        if (!L) { return 0; }
        for (var k in L) { if (L.hasOwnProperty(k)) { n++; } }
        return n;
    } catch (e) { return -1; }
}

function aebGcDir(dirPath, now, retainMs, maxKeep, maxDel) {
    try {
        var d = new Folder(dirPath);
        if (!d.exists) { return 0; }
        var files = d.getFiles();
        if (!files || files.length <= maxKeep) { return 0; }    
        var arr = [];
        for (var i = 0; i < files.length; i++) {
            var fl = files[i];
            if (fl instanceof Folder) { continue; }
            var mt = 0;
            try { mt = fl.modified.getTime(); } catch (eM) { mt = 0; }
            arr.push([mt, fl]);
        }

        arr.sort(function (a, b) { return b[0] - a[0]; });
        var capDel = (maxDel && maxDel > 0) ? maxDel : AEB_GC_MAX_DEL_DIR;
        var removed = 0;
        for (var j = maxKeep; j < arr.length && removed < capDel; j++) {
            if ((now - arr[j][0]) > retainMs) {
                try { arr[j][1].remove(); removed++; } catch (eR) {}
            }
        }
        return removed;
    } catch (e) { return 0; }
}

function aebGc() {
    try {
        var P = aebP();
        var now = (new Date()).getTime();
        var RETAIN_MS = 6 * 3600 * 1000;      
        var KEEP = 300;
        var n = 0;
        if (!$.global.AEB_STOPPED) { aebAlive(false); }
        n += aebGcDir(P.tasks,   now, RETAIN_MS, KEEP, AEB_GC_MAX_DEL_DIR);      
        n += aebGcDir(P.outbox,  now, RETAIN_MS, KEEP, AEB_GC_MAX_DEL_DIR);      
        n += aebGcDir(P.done,    now, RETAIN_MS, KEEP * 2, AEB_GC_MAX_DEL_DIR);
        n += aebGcDir(P.scripts, now, RETAIN_MS, KEEP, AEB_GC_MAX_DEL_DIR);
        n += aebGcDir(P.cancel,  now, RETAIN_MS, KEEP, AEB_GC_MAX_DEL_DIR);
        if (!$.global.AEB_STOPPED) { aebAlive(false); }
        if (n > 0) { aebLog("gc removed " + n + " old file(s)"); }
        return n;
    } catch (e) { return -1; }
}

function aebRotateLog() {
    try {
        var P = aebP();
        var f = new File(P.log);
        if (!f.exists) { return false; }
        if (f.length <= 1048576) { return false; }    
        var bak = new File(P.log + ".1");
        if (bak.exists) { bak.remove(); }
        f.copy(bak);
        f.remove();
        aebLog("log rotated (exceeded 1 MB)");
        return true;
    } catch (e) { return false; }
}

function aebParseReq(text) {
    var o = {};
    if (!text) { return o; }
    var lines = String(text).split(/\r\n|\r|\n/);
    for (var i = 0; i < lines.length; i++) {
        var ln = aebTrim(lines[i]);
        if (!ln) { continue; }
        var c0 = ln.charAt(0);
        if (c0 === "#" || c0 === ";") { continue; }
        var eq = ln.indexOf("=");
        if (eq <= 0) { continue; }
        o[aebTrim(ln.substring(0, eq))] = aebTrim(ln.substring(eq + 1));
    }
    return o;
}

function aebArchive(reqPath) {
    try {
        var f = new File(reqPath);
        if (!f.exists) { return false; }
        var P = aebP();
        aebEnsureDir(P.done);
        var target = new File(P.done + "/" + String(f.name).replace(/\.running$/, ".req"));
        if (target.exists) { return false; }
        var okCopy = false;
        try { okCopy = f.copy(target); } catch (eC) { okCopy = false; }
        if (!okCopy) { return false; }      
        f.remove();
        return true;
    } catch (e) { return false; }
}

function aebFail(reqPath, err) {
    var P = aebP();
    try {
        var f = new File(reqPath);
        if (!f.exists) { return; }
        var id = String(f.name).replace(/\.running$/, "");
        aebWriteAtomic(P.outbox + "/" + id + ".res", aebJson({
            id: id, ok: false, ms: 0, result: null, logs: [],
            error: {
                msg: "bridge harness: " + String(err),
                name: "BridgeHarnessError",
                line: (err && err.line) ? err.line : null,
                file: (err && err.fileName) ? String(err.fileName) : null
            },
            ae: String(app.version), ver: AEB_VER, session: aebSession(), ts: aebStamp()
        }, "  ", 0));
        aebArchive(reqPath);
    } catch (e) {

        aebLog("Cannot publish failure for " + reqPath);
    }
}

function aebTaskWrite(id, obj) {
    try {
        var P = aebP();
        aebEnsureDir(P.tasks);
        return aebWriteAtomic(P.tasks + "/" + id + ".json", aebJson(obj, "  ", 0));
    } catch (e) { return false; }
}

function aebTaskRead(id) {
    try {
        var txt = aebRead(aebP().tasks + "/" + id + ".json");
        return txt ? eval("(" + txt + ")") : null;
    } catch (e) { return null; }
}

function aebCancelled() {
    try {
        var p = $.global.AEB_CANCEL_FILE;

        if (!p || String(p).length === 0) { return false; }
        return (new File(String(p))).exists;
    } catch (e) { return false; }
}

function aebProgress(pct, note) {
    try {
        var p = $.global.AEB_PROGRESS_FILE;
        if (!p || String(p).length === 0) { return false; }
        var v = (pct === null || pct === undefined) ? "" : String(pct);
        var ok = aebWriteAtomic(String(p), v + (note ? "\t" + String(note) : ""));
        try { if (!$.global.AEB_STOPPED) { aebAlive(false); } } catch (eHb) {}
        return ok;
    } catch (e) { return false; }
}

function aebSetExpr(prop, expr, opts) {
    var res = {
        ok: false,
        error: "",
        rolledBack: false,
        expression: "",
        enabled: false
    };
    if (!prop) { res.error = "no property provided"; return res; }
    var canSet = false;
    try { canSet = !!prop.canSetExpression; } catch (eCan) { canSet = false; }
    if (!canSet) { res.error = "property does not support expressions"; return res; }

    var prevExpr = "";
    var prevEnabled = false;
    try { prevExpr = String(prop.expression || ""); } catch (eP1) { prevExpr = ""; }
    try { prevEnabled = !!prop.expressionEnabled; } catch (eP2) { prevEnabled = false; }

    var nextExpr = (expr === null || expr === undefined) ? "" : String(expr);
    var skipProbe = !!(opts && opts.skipEvalProbe);
    var throwOnError = !!(opts && opts.throwOnError);

    var localSuppress = false;
    try { app.beginSuppressDialogs(); localSuppress = true; } catch (eS1) {}

    var errMsg = "";
    try {
        prop.expression = nextExpr;
        if (nextExpr.length > 0) {
            try { prop.expressionEnabled = true; } catch (eEn) {}
        }
        try { errMsg = String(prop.expressionError || ""); } catch (eErr) { errMsg = ""; }
        if (!errMsg && nextExpr.length > 0 && !skipProbe) {
            try {
                var _probeVal = prop.value;
            } catch (eVal) {
                errMsg = (eVal && eVal.message) ? String(eVal.message) : String(eVal);
            }
            try {
                var errAfter = String(prop.expressionError || "");
                if (errAfter) { errMsg = errAfter; }
            } catch (eErr2) {}
        }
    } catch (eSet) {
        errMsg = (eSet && eSet.message) ? String(eSet.message) : String(eSet);
    } finally {
        if (localSuppress) {
            try { app.endSuppressDialogs(false); } catch (eS2) {}
        }
    }

    if (errMsg && errMsg.length > 0) {
        var rolled = false;
        var supRb = false;
        try { app.beginSuppressDialogs(); supRb = true; } catch (eRbS1) {}
        try {
            prop.expression = prevExpr;
            prop.expressionEnabled = prevEnabled;
            rolled = true;
        } catch (eRb) {
            rolled = false;
        } finally {
            if (supRb) {
                try { app.endSuppressDialogs(false); } catch (eRbS2) {}
            }
        }
        res.ok = false;
        res.error = errMsg;
        res.rolledBack = rolled;
        res.prevExpression = prevExpr;
        res.expression = prevExpr;
        res.enabled = prevEnabled;
        if (throwOnError) {
            throw new Error("aebSetExpr failed (rolledBack=" + rolled + "): " + errMsg);
        }
        return res;
    }

    res.ok = true;
    res.error = "";
    res.rolledBack = false;
    try { res.expression = String(prop.expression || ""); } catch (eG1) { res.expression = nextExpr; }
    try { res.enabled = !!prop.expressionEnabled; } catch (eG2) { res.enabled = (nextExpr.length > 0); }
    return res;
}
$.global.aebSetExpr = aebSetExpr;

function aebLibRemember(libPath) {
    try {
        var g = $.global;
        if (!g.AEB_LIBS) { g.AEB_LIBS = {}; }
        g.AEB_LIBS[String(libPath)] = true;
        return true;
    } catch (e) { return false; }
}

function aebHandle(reqPath) {
    var f = new File(reqPath);
    if (!f.exists) { return; }
    var id = String(f.name).replace(/\.req$/, "");
    var P = aebP();
    var claimed = P.inbox + "/" + id + ".running";
    if ((new File(claimed)).exists || !f.rename(id + ".running")) { return; }
    try {
        if ((new File(P.done + "/" + id + ".req")).exists ||
            (new File(P.tasks + "/" + id + ".json")).exists ||
            (new File(P.outbox + "/" + id + ".res")).exists) {
            aebLog("Skipping previously claimed request " + id);
            aebArchive(claimed);
            return;
        }
        aebRunClaimed(claimed, id);
    } catch (err) {
        aebFail(claimed, err);
    }
}

function aebRunClaimed(reqPath, id) {
    var P = aebP();
    var g = $.global;
    var resPath = P.outbox + "/" + id + ".res";

    var text = aebRead(reqPath);
    if (text === null) {
        for (var rTry = 0; rTry < 2 && text === null; rTry++) {
            try { $.sleep(25); } catch (eSl) {}
            text = aebRead(reqPath);
        }
    }
    if (text === null) {

        aebWriteAtomic(resPath, aebJson({
            id: id, ok: false, ms: 0, result: null, logs: [],
            error: { msg: "bridge could not read the request file",
                     name: "BridgeReadError", line: null, file: reqPath },
            ae: String(app.version), ver: AEB_VER, session: aebSession(), ts: aebStamp()
        }, "  ", 0));
        aebArchive(reqPath);
        return;
    }

    var req = aebParseReq(text);
    var t0 = (new Date()).getTime();
    var reqTs = req.ts ? parseInt(String(req.ts), 10) : NaN;
    var queueWaitMs = (!isNaN(reqTs) && t0 >= reqTs) ? (t0 - reqTs) : null;
    var caller = req.caller ? String(req.caller) : null;

    var res = {
        id: id, ok: false, ms: 0, queueWaitMs: queueWaitMs,
        caller: caller, suppressedDialogs: false,
        result: null, logs: [], error: null,
        ae: String(app.version), ver: AEB_VER, session: aebSession(),
        ts: aebStamp()
    };

    var logs = [];
    var origW = null;
    var hadW = false;
    var isAsync = (String(req.async || "") === "1" || String(req.async || "") === "true");

    var taskInfo = {
        id: id, ok: null, status: "running",
        script: req.script || req.lib || null,
        fn: req.fn || null,
        caller: caller,
        async: isAsync,
        session: aebSession(), ae: String(app.version),
        queuedTsMs: isNaN(reqTs) ? null : reqTs,
        queueWaitMs: queueWaitMs,
        startedTs: aebStamp(), startedTsMs: t0,
        finishedTsMs: null, ms: null,
        progress: null,
        log: P.tasks + "/" + id + ".log"
    };
    aebEnsureDir(P.tasks);
    aebEnsureDir(P.cancel);
    aebTaskWrite(id, taskInfo);

    var logPath = P.tasks + "/" + id + ".log";
    try {
        var lfInit = new File(logPath);
        lfInit.encoding = "UTF-8";
        if (lfInit.open("w")) { lfInit.close(); }    
    } catch (eL) {   }

    g.AEB_CANCEL_FILE   = P.cancel + "/" + id;
    g.AEB_PROGRESS_FILE = P.tasks + "/" + id + ".pct";
    g.AEB_TASK_ID       = id;
    g.AEB_CURRENT_REQ   = id;
    g.AEB_CURRENT_STARTED_MS = t0;

    g.AEB_BUSY = true;
    if (!g.AEB_STOPPED) { aebAlive(true); }    
    var suppressed = false;
    try {

        try { origW = $.writeln; hadW = true; } catch (eW) { hadW = false; }
        try {
            $.writeln = function (s) {
                var str;
                try { str = String(s); } catch (e0) { str = "?"; }
                try { logs.push(str); } catch (e1) {}
                try {
                    var lf = new File(logPath);
                    lf.encoding = "UTF-8";
                    if (lf.open("a")) { lf.write(str + "\n"); lf.close(); }
                } catch (e2) {}
                try { if (!g.AEB_STOPPED) { aebAlive(false); } } catch (e3) {}
            };
        } catch (eW2) {   }

        if (req.expectedSession && String(req.expectedSession) !== aebSession()) {
            res.ok = false;
            res.error = { msg: "AE session changed before pickup; script not executed",
                          name: "SessionChangedError", line: null, file: null };
        } else if (aebCancelled()) {

            res.ok = false;
            res.error = {
                msg: "cancelled before execution",
                name: "CancelledError",
                line: null,
                file: null
            };
        } else {
            try {
                try { app.beginSuppressDialogs(); suppressed = true; } catch (eSup1) { suppressed = false; }
                res.suppressedDialogs = suppressed;

                g.AEB_OUT = undefined;
                g.AEB_CALL_RESULT = undefined;
                var mode = String(req.mode || "file").toLowerCase();
                var ret;

                if (mode === "code") {
                    var code = req.code || "";
                    if (!code) { throw new Error("mode=code but no code given"); }
                    ret = eval(code);
                } else if (mode === "noop") {
                    ret = "noop";
                } else if (mode === "call") {

                    var libPath = req.lib || "";
                    var fnName  = req.fn || "";
                    if (!libPath) { throw new Error("mode=call but no lib given"); }
                    if (!fnName)  { throw new Error("mode=call but no fn given"); }
                    if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(String(fnName))) {
                        throw new Error("mode=call: fn must be a plain identifier, got: " + fnName);
                    }
                    var libFile = new File(String(libPath));
                    if (!libFile.exists) { throw new Error("library not found: " + libPath); }

                    var argsLiteral = req.args ? String(req.args) : "{}";

                    var combined =
                        "$.evalFile(new File('" + aebEscJsPath(String(libPath)) + "'));\n" +
                        "$.global.AEB_CALL_RESULT = (" + String(fnName) + ")(" + argsLiteral + ");\n";
                    var cf = new File(P.scripts + "/" + id + ".combined.jsx");
                    cf.encoding = "UTF-8";
                    if (!cf.open("w")) { throw new Error("could not write combined script"); }
                    cf.write(combined);
                    cf.close();

                    $.evalFile(cf);
                    ret = g.AEB_CALL_RESULT;

                    res.lib = String(libPath);
                    res.fn = String(fnName);
                    res.libLoad = "combined";
                    aebLibRemember(String(libPath));
                } else {
                    var sp = req.script || "";
                    if (!sp) { throw new Error("mode=file but no script given"); }
                    var sf = new File(sp);
                    if (!sf.exists) { throw new Error("script not found: " + sp); }
                    ret = $.evalFile(sf);
                }

                res.ok = true;
                if (g.AEB_OUT !== undefined) { res.result = g.AEB_OUT; }
                else if (ret !== undefined) { res.result = ret; }
                else { res.result = null; }

            } catch (eRun) {

                try { app.endUndoGroup(); } catch (eUndo) {}
                res.ok = false;
                res.error = {
                    msg:  (eRun && eRun.message) ? String(eRun.message) : String(eRun),
                    name: (eRun && eRun.name) ? String(eRun.name) : null,
                    line: (eRun && eRun.line) ? eRun.line : null,
                    file: (eRun && eRun.fileName) ? String(eRun.fileName) : null
                };
                g.AEB_ERRORS = (g.AEB_ERRORS || 0) + 1;
            } finally {
                if (suppressed) {
                    try { app.endSuppressDialogs(false); } catch (eSup2) {}
                    suppressed = false;
                }
            }
        }

    } catch (eOuter) {

        res.ok = false;
        res.error = { msg: "bridge-harness: " + String(eOuter), name: null, line: null, file: null };
        g.AEB_ERRORS = (g.AEB_ERRORS || 0) + 1;
    } finally {
        if (suppressed) {
            try { app.endSuppressDialogs(false); } catch (eSup3) {}
            suppressed = false;
        }
        try { if (hadW) { $.writeln = origW; } } catch (eR) {}
        g.AEB_BUSY = false;
        g.AEB_CURRENT_REQ = null;
        g.AEB_CURRENT_STARTED_MS = null;
        try { g.AEB_OUT = undefined; } catch (eC) {}
        try { g.AEB_CALL_RESULT = undefined; } catch (eC2) {}
        try { g.AEB_CANCEL_FILE = null; } catch (eC3) {}
        try { g.AEB_PROGRESS_FILE = null; } catch (eC4) {}
        try { g.AEB_TASK_ID = null; } catch (eC5) {}
    }

    res.ms = (new Date()).getTime() - t0;
    res.logs = logs;

    var wasCancelled = false;
    try { wasCancelled = (new File(P.cancel + "/" + id)).exists; } catch (eCx) {}

    var payload = aebJson(res, "  ", 0);
    var wrote = aebWriteAtomic(resPath, payload);

    taskInfo.ok = res.ok;
    taskInfo.status = wasCancelled ? "cancelled" : (res.ok ? "done" : "error");
    taskInfo.finishedTsMs = (new Date()).getTime();
    taskInfo.ms = res.ms;
    taskInfo.result = res.error ? null : res.result;
    taskInfo.error = res.error;
    taskInfo.logLines = logs.length;
    taskInfo.libLoad = res.libLoad || null;
    try {
        var pctTxt = aebRead(P.tasks + "/" + id + ".pct");
        if (pctTxt !== null) { taskInfo.progress = pctTxt; }
    } catch (eP) {}
    aebTaskWrite(id, taskInfo);

    g.AEB_PROCESSED = (g.AEB_PROCESSED || 0) + 1;
    g.AEB_LAST_REQ = id;
    g.AEB_LAST_MS = res.ms;
    g.AEB_LAST_STATUS = taskInfo.status;
    if (!g.AEB_STOPPED) { aebAlive(true); }    

    if (!wrote) {
        aebLog("FAILED to write response for " + id + " (outbox not writable?)");
    }
    if (!aebArchive(reqPath)) { aebLog("Archive failed, claim retained: " + id); }
}

function aebReqSortKey(fsPath) {
    var base = String((new File(fsPath)).name || fsPath);
    var m = base.match(/^[a-z](\d{13,}.*)$/);
    if (m) { return m[1] + "|" + base; }
    return "~|" + base;
}

function aebDrain() {
    var g = $.global;
    if (g.AEB_BUSY || g.AEB_STOPPED) { return; }   

    var P = aebP();

    var folder = new Folder(P.inbox);
    if (!folder.exists) {
        aebEnsureDir(P.queue); aebEnsureDir(P.inbox);
        aebEnsureDir(P.outbox); aebEnsureDir(P.done);
        return;
    }
    var files = folder.getFiles("*.req");
    if (!files || files.length === 0) { return; }

    var items = [];
    for (var i = 0; i < files.length; i++) {
        var fp = files[i].fsName;
        items.push([aebReqSortKey(fp), fp]);
    }
    items.sort(function (a, b) {
        if (a[0] < b[0]) { return -1; }
        if (a[0] > b[0]) { return 1; }
        return 0;
    });

    var tickStart = (new Date()).getTime();
    var n = items.length < AEB_PER_TICK ? items.length : AEB_PER_TICK;
    for (var j = 0; j < n; j++) {
        if (g.AEB_STOPPED) { break; }
        if (j > 0 && ((new Date()).getTime() - tickStart) >= AEB_TICK_BUDGET_MS) {
            break;    
        }
        try {
            aebHandle(items[j][1]);
        } catch (eOne) {
            aebLog("Claim error: " + String(eOne));
        }
    }
}

function aebCtl() {
    try {
        var P = aebP();
        var d = new Folder(P.ctl);
        if (!d.exists) { return; }
        var files = d.getFiles("*.cmd");
        if (!files || files.length === 0) { return; }
        for (var i = 0; i < files.length; i++) {
            var f = files[i];
            var body = aebRead(f.fsName);
            if (body === null) { continue; }
            var cmd = String(body).replace(/^\s+|\s+$/g, "").toLowerCase();
            try { f.remove(); } catch (eR) {}
            if (cmd === "stop") { aebStop(); return; }
            if (cmd === "restart") { aebStart(); return; }
            if (cmd === "beat") { aebAlive(true); }
        }
    } catch (e) {   }
}

function aebTick(driver) {

    var g = $.global;
    if (g.AEB_IN_TICK || g.AEB_BUSY || g.AEB_STOPPED) { return; }
    g.AEB_IN_TICK = true;
    try {
        var now = (new Date()).getTime();
        if (driver === "timer") { g.AEB_TIMER_TICK_MS = now; }
        var gap = g.AEB_PREV_TICK_MS ? now - g.AEB_PREV_TICK_MS : 0;
        g.AEB_PREV_TICK_MS = now;
        if (!g.AEB_READY || g.AEB_DRIVER !== driver || gap >= 15000) {
            aebLog("tick driver=" + driver + " gapMs=" + gap + " timerId=" + g.AEB_TIMER_ID);
            g.AEB_LAST_BEAT = 0;
        }
        g.AEB_DRIVER = driver;
        g.AEB_READY = true;
        g.AEB_TICKS = (g.AEB_TICKS || 0) + 1;
        aebTickBody();
    } catch (e) {
        try { aebLog("TICK ERROR (contained): " + String(e)); } catch (e2) {}
        try { $.global.AEB_TICK_ERRORS = ($.global.AEB_TICK_ERRORS || 0) + 1; } catch (e3) {}
    } finally { g.AEB_IN_TICK = false; }
}

function aebEnsureCep() {
    var g = $.global;
    var P = aebP();
    var now = (new Date()).getTime();

    if (g.AEB_CEP_LAST && (now - g.AEB_CEP_LAST) < 20000) { return; }
    g.AEB_CEP_LAST = now;

    try {
        var txt = aebRead(P.cepAlive);
        if (txt) {

            var m = String(txt).match(/"tsMs"\s*:\s*(\d+)/);
            if (m) {
                var age = now - parseInt(m[1], 10);
                if (age >= 0 && age < 45000) { return; }    
            }
        }
        if (!app.findMenuCommandId) { return; }             
        var mid = app.findMenuCommandId("AE Bridge HTTP");
        if (mid && mid > 0) {
            app.executeCommand(mid);
            g.AEB_CEP_OPENS = (g.AEB_CEP_OPENS || 0) + 1;
            aebLog("CEP panel heartbeat missing/stale -> opened (menuId " + mid + ")");
        }
    } catch (e) {
        try { aebLog("aebEnsureCep failed: " + String(e)); } catch (e2) {}
    }
}

function aebTickBody() {
    aebCtl();
    if ($.global.AEB_STOPPED || !$.global.AEB_READY) { return; }
    aebAlive(false);
    aebDrain();
    if ($.global.AEB_STOPPED) { return; }

    var g = $.global;

    g.AEB_HOUSEKEEP = (g.AEB_HOUSEKEEP || 0) + 1;
    if (g.AEB_HOUSEKEEP >= 150) {           
        g.AEB_HOUSEKEEP = 0;
        aebEnsureCep();
    }

    g.AEB_MAINT = (g.AEB_MAINT || 0) + 1;
    if (g.AEB_MAINT >= 6000) {              
        if (!g.AEB_BUSY && aebCountPending() === 0) {
            g.AEB_MAINT = 0;
            aebGc();
            aebRotateLog();
        } else {
            g.AEB_MAINT = 5950;             
        }
    }
}

function aebSchedulePoll() {
    var g = $.global;
    var previous = g.AEB_TIMER_ID;
    var generation = (g.AEB_GENERATION || 0) + 1;
    var scheduled = "try { if ($.global.AEB_SESSION === '" + aebSession() +
        "' && $.global.AEB_GENERATION === " + generation +
        " && typeof $.global.AE_BRIDGE_TICK === 'function') {" +
        "$.global.AE_BRIDGE_TICK();} } catch (aebTimerErr) {}";
    var callback = function (driver) {
        if (g.AEB_GENERATION !== generation || g.AEB_STOPPED) { return; }
        aebTick(driver === "cep" ? "cep" : "timer");
    };
    var now = (new Date()).getTime();
    var id = app.scheduleTask(scheduled, AEB_MS, true);
    if (typeof id !== "number" || !isFinite(id) || id <= 0) { throw new Error("Invalid poll task ID"); }
    g.AEB_GENERATION = generation;
    g[AEB_TAG] = callback;
    g.AEB_TIMER_ID = id;
    g.AEB_READY = false;
    g.AEB_DRIVER = "starting";
    g.AEB_TIMER_TICK_MS = null;
    g.AEB_PREV_TICK_MS = now;
    if (!g.AEB_STARTED_MS) { g.AEB_STARTED_MS = now; }
    if (previous && previous !== id) {
        try { app.cancelTask(previous); }
        catch (eC) { aebLog("old timer cancel failed; generation guard active"); }
    }
}

function aebWatchOutcome(state, reason) {
    var w = $.global.AEB_STARTUP_WATCH;
    w.state = state;
    w.reason = reason;
    w.atMs = (new Date()).getTime();
    aebLog("startup watch " + state + " reason=" + reason + " firstTimerId=" +
        w.timerId + " timerId=" + $.global.AEB_TIMER_ID);
}

function aebWatchSkipReason(g, priorClaims) {
    if (g.AEB_BUSY || g.AEB_IN_TICK || g.AEB_CURRENT_REQ || g.AEB_CURRENT_STARTED_MS) { return "busy"; }
    if (g.AEB_PROCESSED || g.AEB_LAST_REQ) { return "already_worked"; }
    var last = g.AEB_TIMER_TICK_MS || g.AEB_STARTED_MS;
    if (!last || (new Date()).getTime() - last <= AEB_STARTUP_GAP_MS) { return "recent_tick"; }
    if (app.isRenderEngine || (app.project && app.project.renderQueue && app.project.renderQueue.rendering)) {
        return "rendering";
    }
    var P = aebP(), ctl = new Folder(P.ctl), inbox = new Folder(P.inbox);
    if (!ctl.exists || !inbox.exists) { return "queue_unavailable"; }
    var controls = ctl.getFiles(), files = inbox.getFiles();
    if (!controls || !files) { return "queue_unavailable"; }
    if (controls.length) { return "control_pending"; }
    for (var i = 0; i < files.length; i++) {

        if (priorClaims["_" + files[i].name] !== true) { return "queue_pending"; }
    }
    return null;
}

function aebArmStartupWatch() {
    var g = $.global;
    var first = g.AEB_TIMER_ID;
    var session = g.AEB_SESSION;
    var priorClaims = {};
    var w = { state: "armed", reason: "startup", timerId: first, atMs: (new Date()).getTime() };
    g.AEB_STARTUP_WATCH = w;
    try {
        var claims = (new Folder(aebP().inbox)).getFiles("*.running");
        for (var i = 0; claims && i < claims.length; i++) {
            var name = claims[i].name;
            if (/^[rc][0-9]{13}[A-Za-z0-9_-]*\.running$/.test(name)) { priorClaims["_" + name] = true; }
        }
        g.AE_BRIDGE_STARTUP_WATCH = function () {
            if (g.AEB_SESSION !== session || g.AEB_GENERATION !== 1 || g.AEB_TIMER_ID !== first ||
                g.AEB_STOPPED || g.AEB_STARTUP_WATCH !== w || w.state !== "armed") { return; }
            w.state = "checking";   
            var stage = "check_failed";
            try {
                var skip = aebWatchSkipReason(g, priorClaims);
                if (skip) {
                    aebWatchOutcome("skipped", skip);
                    return;   
                }
                stage = "rearm_failed";
                aebSchedulePoll();
                aebWatchOutcome("rearmed", "startup_gap");
                aebAlive(true);   
            } catch (eWatch) { aebWatchOutcome("error", stage); }
        };
        var code = "try { if ($.global.AEB_SESSION === '" + session +
            "' && $.global.AEB_GENERATION === 1 && $.global.AEB_TIMER_ID === " + first +
            " && typeof $.global.AE_BRIDGE_STARTUP_WATCH === 'function') {" +
            "$.global.AE_BRIDGE_STARTUP_WATCH();} } catch (aebWatchErr) {}";
        var task = app.scheduleTask(code, AEB_STARTUP_WATCH_MS, false);
        if (typeof task !== "number" || !isFinite(task) || task <= 0) { throw new Error("Invalid watch task ID"); }
        g.AEB_STARTUP_WATCH_ID = task;
    } catch (eArm) { aebWatchOutcome("error", "arm_failed"); }
}

function aebDisarmStartupWatch(reason) {
    var g = $.global, w = g.AEB_STARTUP_WATCH;
    if (!w || w.state !== "armed") { return; }
    aebWatchOutcome("skipped", reason);
    if (g.AEB_STARTUP_WATCH_ID && g.AEB_STARTUP_WATCH_ID !== g.AEB_TIMER_ID) {
        try { app.cancelTask(g.AEB_STARTUP_WATCH_ID); }
        catch (eC) { aebLog("startup watch cancel failed; identity guard active"); }
    }
}

function aebStart() {
    var g = $.global;
    try {
        if (app.isRenderEngine || g.AEB_BUSY) { return null; }
        aebSchedulePoll();
        $.global.aebSetExpr = aebSetExpr;

        g.AEB_BUSY = false;
        g.AEB_STOPPED = false;
        g.AEB_CURRENT_REQ = null;
        g.AEB_CURRENT_STARTED_MS = null;
        g.AEB_TICK_ERRORS = g.AEB_TICK_ERRORS || 0;

        var P = aebP();
        aebEnsureDir(P.queue); aebEnsureDir(P.inbox);
        aebEnsureDir(P.outbox); aebEnsureDir(P.done);
        aebEnsureDir(P.scripts); aebEnsureDir(P.ctl);
        aebEnsureDir(P.tasks); aebEnsureDir(P.cancel);

        if (g.AEB_GENERATION === 1) { aebArmStartupWatch(); }
        else { aebDisarmStartupWatch("replaced"); }
        aebAlive(true);
        aebLog("bridge v" + AEB_VER + " started (session " + aebSession() +
               ", timerId " + g.AEB_TIMER_ID + ", tick " + AEB_MS + "ms)");
        return g.AEB_TIMER_ID;
    } catch (e) {
        try { aebLog("START FAILED: " + String(e)); } catch (e2) {}
        return null;
    }
}

function aebStop() {
    var g = $.global;
    try {
        aebDisarmStartupWatch("stopped");
        if (g.AEB_TIMER_ID) {
            try { app.cancelTask(g.AEB_TIMER_ID); } catch (eC) {}
            g.AEB_TIMER_ID = null;
        }
        try { delete g[AEB_TAG]; } catch (eDel) { g[AEB_TAG] = undefined; }
        g.AEB_BUSY = false;
        g.AEB_STOPPED = true;
        g.AEB_READY = false;
        g.AEB_CURRENT_REQ = null;
        g.AEB_CURRENT_STARTED_MS = null;
        var P = aebP();
        var now = (new Date()).getTime();
        var stamp = aebStamp();
        aebEnsureDir(P.queue);
        aebWriteAtomic(P.alive, aebJson({
            alive: false,
            reason: "user_stop",
            ver: AEB_VER,
            session: aebSession(),
            generation: g.AEB_GENERATION,
            startedMs: g.AEB_STARTED_MS || null,
            startupWatch: g.AEB_STARTUP_WATCH || null,
            stopped: stamp,
            stoppedTsMs: now,
            ts: stamp,
            tsMs: now,
            ae: String(app.version),
            timerId: null,
            busy: false,
            currentReqId: null,
            currentStartedTsMs: null,
            beats: g.AEB_BEATS || 0
        }, "  ", 0));
        aebLog("bridge stopped by request");
        return true;
    } catch (e) {
        try { aebLog("STOP FAILED: " + String(e)); } catch (e2) {}
        return false;
    }
}

function aebBootReport(dir) {
    var o = {
        bootOk: ($.global.AEB_BOOT_OK === true),
        bootMsg: $.global.AEB_BOOT_MSG || "",
        timerId: ($.global.AEB_TIMER_ID === undefined ? null : $.global.AEB_TIMER_ID),
        ver: AEB_VER,
        session: aebSession(),
        ts: aebStamp(),
        status: aebStatus()
    };
    var p = String(dir) + "/boot-report.json";
    o.wrote = aebWriteAtomic(p, aebJson(o, "  ", 0));
    o.path = p;
    return o;
}

function aebStatus() {
    var g = $.global;
    return {
        ver: AEB_VER,
        running: !!g.AEB_TIMER_ID,
        timerId: (g.AEB_TIMER_ID === undefined ? null : g.AEB_TIMER_ID),
        beats: g.AEB_BEATS || 0,
        processed: g.AEB_PROCESSED || 0,
        errors: g.AEB_ERRORS || 0,
        tickErrors: g.AEB_TICK_ERRORS || 0,
        session: aebSession(),
        ae: String(app.version),
        pending: aebCountPending(),
        home: aebHome()
    };
}

try {
    if (!$.global.AEB_NO_AUTOSTART) { aebStart(); }
} catch (eBoot) {
    try { aebLog("autostart failed: " + String(eBoot)); } catch (e2) {}
}
