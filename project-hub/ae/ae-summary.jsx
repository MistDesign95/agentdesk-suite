(function () {
    function hashStr(s) {
        var h = 0;
        for (var i = 0; i < s.length; i++) { h = ((h * 31) + s.charCodeAt(i)) % 2147483647; }
        return String(h);
    }
    function keysOf(layer, matchName) {
        try {
            var tr = layer.property("ADBE Transform Group");
            if (!tr) { return ""; }
            var p = tr.property(matchName);
            if (!p) { return ""; }
            var s = String(p.numKeys);
            for (var k = 1; k <= p.numKeys && k <= 50; k++) {
                s += "," + Math.round(p.keyTime(k) * 100);
                try { s += ":" + String(p.keyValue(k)); } catch (e1) {}
            }
            if (!p.numKeys) { try { s += "=" + String(p.value); } catch (e2) {} }
            return s;
        } catch (e) { return ""; }
    }
    var out = { tool: "project-hub ae-summary 1", ae: String(app.version), file: "", dirty: false, comps: [], footage: [] };
    var proj = app.project;
    if (!proj) { $.global.AEB_OUT = { error: "no project" }; return; }
    try { out.file = proj.file ? proj.file.fsName : ""; } catch (e0) {}
    try { out.dirty = proj.dirty ? true : false; } catch (e3) {}
    for (var i = 1; i <= proj.numItems; i++) {
        var it = proj.item(i);
        if (it instanceof CompItem) {
            var c = { name: it.name, duration: Math.round(it.duration * 100) / 100, fps: Math.round(it.frameRate * 100) / 100, width: it.width, height: it.height, numLayers: it.numLayers, layers: [], fingerprint: "" };
            var fp = "";
            var lim = it.numLayers > 300 ? 300 : it.numLayers;
            for (var j = 1; j <= lim; j++) {
                var L = it.layer(j);
                c.layers.push(L.name);
                fp += L.name + "|" + Math.round(L.inPoint * 100) + "|" + Math.round(L.outPoint * 100) + "|" + (L.enabled ? 1 : 0);
                fp += "|" + keysOf(L, "ADBE Position") + "|" + keysOf(L, "ADBE Scale") + "|" + keysOf(L, "ADBE Rotate Z") + "|" + keysOf(L, "ADBE Opacity") + ";";
                try { fp += "fx" + (L.property("ADBE Effect Parade") ? L.property("ADBE Effect Parade").numProperties : 0); } catch (e4) {}
            }
            c.fingerprint = hashStr(fp);
            out.comps.push(c);
        } else if (it instanceof FootageItem) {
            var f = { name: it.name, path: "", missing: false };
            try { if (it.file) { f.path = it.file.fsName; } } catch (e5) {}
            try { f.missing = it.footageMissing ? true : false; } catch (e6) {}
            if (f.path) { out.footage.push(f); }
        }
    }

    out.renders = [];
    try {
        var rq = proj.renderQueue;
        var nq = rq.numItems > 200 ? 200 : rq.numItems;
        for (var r = 1; r <= nq; r++) {
            var ri = rq.item(r);
            var st = "";
            try {
                var s = ri.status;
                if (s == RQItemStatus.QUEUED) { st = "QUEUED"; } else if (s == RQItemStatus.UNQUEUED) { st = "UNQUEUED"; }
                else if (s == RQItemStatus.NEEDS_OUTPUT) { st = "NEEDS_OUTPUT"; } else if (s == RQItemStatus.RENDERING) { st = "RENDERING"; }
                else if (s == RQItemStatus.DONE) { st = "DONE"; } else if (s == RQItemStatus.WILL_CONTINUE) { st = "WILL_CONTINUE"; }
                else if (s == RQItemStatus.USER_STOPPED) { st = "USER_STOPPED"; } else if (s == RQItemStatus.ERR_STOPPED) { st = "ERR_STOPPED"; }
            } catch (e7) {}
            var cn = "";
            try { cn = ri.comp.name; } catch (e8) {}
            var nm = 0;
            try { nm = ri.numOutputModules; } catch (e9) {}
            for (var m = 1; m <= nm; m++) {
                var op = "";
                try { var om = ri.outputModule(m); if (om.file) { op = om.file.fsName; } } catch (e10) {}
                out.renders.push({ comp: cn, status: st, path: op });
            }
        }
    } catch (e11) {}
    $.global.AEB_OUT = out;
})();
