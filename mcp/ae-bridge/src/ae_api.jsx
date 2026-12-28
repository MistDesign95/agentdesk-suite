var AEB_API_VER = "0.1.3";

if (!$.global.AEB || $.global.AEB.__ver !== AEB_API_VER) {
    $.global.AEB = (function () {

        var API = {};
        API.__ver = AEB_API_VER;

        function indexOfStr(arr, v) {
            for (var i = 0; i < arr.length; i++) { if (arr[i] === v) { return i; } }
            return -1;
        }

        function esc(s) {
            s = String(s);
            var o = "";
            for (var i = 0; i < s.length; i++) {
                var c = s.charCodeAt(i);
                if (c === 34) { o += "\\\""; }
                else if (c === 92) { o += "\\\\"; }
                else if (c === 10) { o += "\\n"; }
                else if (c === 13) {   }
                else if (c < 32 || c > 126) { o += "\\u" + ("000" + c.toString(16)).slice(-4); }
                else { o += s.charAt(i); }
            }
            return o;
        }
        API.esc = esc;

        API.J = function (v, depth) {
            depth = depth || 0;
            if (depth > 8) { return "\"<max-depth>\""; }
            if (v === null || v === undefined) { return "null"; }
            var t = typeof v;
            if (t === "number") { return isFinite(v) ? String(Math.round(v * 10000) / 10000) : "null"; }
            if (t === "boolean") { return v ? "true" : "false"; }
            if (t === "string") { return "\"" + esc(v) + "\""; }
            if (v instanceof Array) {
                var a = [];
                for (var i = 0; i < v.length; i++) { a.push(API.J(v[i], depth + 1)); }
                return "[" + a.join(",") + "]";
            }
            if (t === "object") {

                var parts = [];
                for (var k in v) {
                    if (v.hasOwnProperty(k)) {
                        parts.push("\"" + esc(k) + "\":" + API.J(v[k], depth + 1));
                    }
                }
                return "{" + parts.join(",") + "}";
            }
            return "\"" + esc(v) + "\"";
        };

        API.round = function (x, places) {
            var p = Math.pow(10, (places === undefined ? 2 : places));
            return Math.round(x * p) / p;
        };

        API.ease = function (prop, mode, influence) {
            if (!prop) { return { ok: false, reason: "no property" }; }
            if (influence === undefined) { influence = 72; }
            var nk = 0;
            try { nk = prop.numKeys; } catch (e0) { return { ok: false, reason: "numKeys threw" }; }
            var applied = 0, tried = [], failed = 0;
            for (var k = 1; k <= nk; k++) {
                if (mode === "LINEAR") {
                    try {
                        prop.setInterpolationTypeAtKey(k, KeyframeInterpolationType.LINEAR,
                                                          KeyframeInterpolationType.LINEAR);
                        applied++;
                    } catch (e1) { failed++; }
                    continue;
                }
                try {
                    prop.setInterpolationTypeAtKey(k, KeyframeInterpolationType.BEZIER,
                                                      KeyframeInterpolationType.BEZIER);
                } catch (e2) {   }
                var done = false;
                for (var n = 1; n <= 3 && !done; n++) {
                    var arr = [];
                    for (var d = 0; d < n; d++) { arr.push(new KeyframeEase(0, influence)); }
                    try {
                        prop.setTemporalEaseAtKey(k, arr, arr);
                        done = true;
                        applied++;
                        if (indexOfStr(tried, n) < 0) { tried.push(n); }
                    } catch (e3) {   }
                }
                if (!done) { failed++; }
            }
            return { ok: (applied === nk), keys: nk, applied: applied,
                     failed: failed, arrayLengths: tried };
        };

        var POSQ = [];
        API.animPos = function (layer, keys, influence) {
            POSQ.push([layer, keys, (influence === undefined) ? 74 : influence]);
            return keys.length;
        };
        API.pendingPos = function () { return POSQ.length; };
        API.dropPos = function () { POSQ = []; return true; };
        API.applyPos = function () {
            var total = 0, underfilled = 0, layers = 0, detail = [];
            for (var i = 0; i < POSQ.length; i++) {
                var L = POSQ[i][0], keys = POSQ[i][1], inf = POSQ[i][2], p = null;
                try { p = L.property("Transform").property("Position"); } catch (e0) { continue; }
                if (!p) { continue; }
                for (var k = 0; k < keys.length; k++) {
                    try { p.setValueAtTime(keys[k][0], keys[k][1]); } catch (e1) {}
                }
                if (inf > 0) { API.ease(p, "BEZIER", inf); } else { API.ease(p, "LINEAR"); }
                var nk = 0;
                try { nk = p.numKeys; } catch (e2) { nk = 0; }
                total += nk;
                layers++;
                var nm = "?";
                try { nm = L.name; } catch (e3) {}
                detail.push(nm + ":" + nk + "/" + keys.length);
                if (nk < keys.length) { underfilled++; }
            }
            POSQ = [];
            return { layers: layers, keys: total, underfilled: underfilled, detail: detail.join(" ") };
        };

        API.safe = function (fn, fallback) {
            try { return fn(); }
            catch (e) {
                return (fallback === undefined)
                    ? "<err " + e.toString() + " line=" + (e.line || "?") + ">"
                    : fallback;
            }
        };

        API.keyCount = function (prop) {
            try { return prop ? prop.numKeys : -1; } catch (e) { return -1; }
        };

        API.prop = function (layer, pathSpec) {
            try {
                var p = layer;
                var parts = String(pathSpec).split(">");
                for (var i = 0; i < parts.length; i++) { p = p.property(parts[i]); }
                return p || null;
            } catch (e) { return null; }
        };

        API.BLEND = {
            NORMAL: 5212, DARKEN: 5215, MULTIPLY: 5216, LINEAR_BURN: 5217,
            COLOR_BURN: 5218, ADD: 5220, LIGHTEN: 5221, SCREEN: 5222,
            LINEAR_DODGE: 5223, COLOR_DODGE: 5224, CLASSIC_COLOR_DODGE: 5225,
            OVERLAY: 5226, SOFT_LIGHT: 5227, HARD_LIGHT: 5228,
            DIFFERENCE: 5233, EXCLUSION: 5235, LUMINOSITY: 5239,
            LIGHTER_COLOR: 5246
        };
        API.blend = function (layer, name) {
            if (!layer) { return false; }
            var v = API.BLEND[String(name).toUpperCase()];
            if (v === undefined) { return false; }
            try { layer.blendingMode = v; return true; } catch (e) { return false; }
        };
        API.blendName = function (layer) {
            var v = -1;
            try { v = layer.blendingMode; } catch (e) { return null; }
            for (var k in API.BLEND) {
                if (API.BLEND.hasOwnProperty(k) && API.BLEND[k] === v) { return k; }
            }
            return "UNKNOWN(" + v + ")";
        };

        API.cancelled = function () {
            try {
                var p = $.global.AEB_CANCEL_FILE;
                if (!p || String(p).length === 0) { return false; }
                return (new File(String(p))).exists;
            } catch (e) { return false; }
        };

        API.progress = function (pct, note) {
            try {
                var p = $.global.AEB_PROGRESS_FILE;
                if (!p || String(p).length === 0) { return false; }
                var f = new File(String(p));
                f.encoding = "UTF-8";
                if (!f.open("w")) { return false; }
                f.write(String(pct) + (note ? "\t" + String(note) : ""));
                f.close();
                return true;
            } catch (e) { return false; }
        };

        API.guard = function () {
            if (API.cancelled()) { throw new Error("cancelled by caller"); }
        };

        API.setExpr = function (prop, expr, opts) {
            if (typeof $.global.aebSetExpr === "function") {
                return $.global.aebSetExpr(prop, expr, opts);
            }
            var res = { ok: false, error: "", rolledBack: false, expression: "", enabled: false };
            if (!prop) { res.error = "no property provided"; return res; }
            var canSet = false;
            try { canSet = !!prop.canSetExpression; } catch (e0) { canSet = false; }
            if (!canSet) { res.error = "property does not support expressions"; return res; }

            var prevExpr = "";
            var prevEnabled = false;
            try { prevExpr = String(prop.expression || ""); } catch (e1) { prevExpr = ""; }
            try { prevEnabled = !!prop.expressionEnabled; } catch (e2) { prevEnabled = false; }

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
                        var _v = prop.value;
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
                    throw new Error("AEB.setExpr failed (rolledBack=" + rolled + "): " + errMsg);
                }
                return res;
            }

            res.ok = true;
            res.error = "";
            res.rolledBack = false;
            try { res.expression = String(prop.expression || ""); } catch (eG1) { res.expression = nextExpr; }
            try { res.enabled = !!prop.expressionEnabled; } catch (eG2) { res.enabled = (nextExpr.length > 0); }
            return res;
        };

        return API;
    })();
}
