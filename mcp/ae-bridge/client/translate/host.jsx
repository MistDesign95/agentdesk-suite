(function (q) {
    function need(ok, msg) { if (!ok) { throw new Error(msg); } }
    need(q.session && q.session === $.global.AEB_SESSION, "Session changed");
    need(typeof aebEsc === "function", "Missing AE Bridge string encoder");
    var p = app.project;
    function state() {
        return {file:p.file ? p.file.fsName : "", dirty:!!p.dirty, revision:p.revision,
            count:p.numItems, renders:p.renderQueue.numItems, rendering:p.renderQueue.rendering};
    }
    function guard() {
        var s = state(), g = q.guard;
        need(g && !s.rendering && s.file === g.file && s.dirty === g.dirty &&
            s.revision === g.revision && s.count === g.count && s.renders === g.renders,
            "Project changed or rendering. Stop and inspect.");
    }

    function json(x) {
        if (x === null || x === undefined) { return "null"; }
        if (typeof x === "number") { need(isFinite(x),"Nonfinite number"); return String(x); }
        if (typeof x === "boolean") { return String(x); }
        if (typeof x === "string") { return aebEsc(x); }
        var a = [], i;
        if (x instanceof Array) {
            for (i = 0; i < x.length; i++) { a.push(json(x[i])); }
            return "[" + a.join(",") + "]";
        }
        for (i in x) { if (x.hasOwnProperty(i)) { a.push(aebEsc(i) + ":" + json(x[i])); } }
        return "{" + a.join(",") + "}";
    }
    function item(it) {
        var m = {id:it.id, name:it.name, folder:it.parentFolder.id, kind:"folder"};
        if (it instanceof CompItem) {
            m.kind = "comp";
            m.layers = it.numLayers; m.frameDuration = it.frameDuration;
            m.duration = it.duration; m.startFrame = it.displayStartFrame;
            m.width = it.width; m.height = it.height; m.aspect = it.pixelAspect;
            m.work = [it.workAreaStart, it.workAreaDuration];
        } else if (it instanceof FootageItem) {
            m.kind = "footage"; m.file = it.file ? it.file.fsName : "";
            m.missing = !!it.footageMissing; m.width = it.width; m.height = it.height;
            m.still=!!it.mainSource.isStill; m.proxy=!!it.proxySource; m.aspect=it.pixelAspect;
        }
        return m;
    }
    var table = [
        ["anchor","ADBE Anchor Point"], ["position","ADBE Position"],
        ["scale","ADBE Scale"], ["rotation","ADBE Rotate Z"], ["opacity","ADBE Opacity"],
        ["orientation","ADBE Orientation"], ["rotationX","ADBE Rotate X"], ["rotationY","ADBE Rotate Y"]
    ];
    function interpolation(v) {
        if (v === KeyframeInterpolationType.LINEAR) { return "linear"; }
        if (v === KeyframeInterpolationType.HOLD) { return "hold"; }
        if (v === KeyframeInterpolationType.BEZIER) { return "bezier"; }
        return "unknown";
    }
    function ease(arr) {
        var r = [], i;
        for (i = 0; i < arr.length; i++) { r.push([arr[i].speed,arr[i].influence]); }
        return r;
    }
    function vector(v, dim) {
        if (dim === 1) { return v; }
        var a = [], i;
        for (i = 0; i < dim; i++) { a.push(v[i]); }
        return a;
    }
    function track(prop, dim, fd) {
        var t = {match:prop.matchName, dim:dim, count:prop.numKeys,
            spatial:!!prop.isSpatial, expr:prop.canSetExpression ? prop.expression : "",
            active:!!prop.expressionEnabled}, k, a;
        if (t.expr) { t.error = prop.expressionError || ""; t.block = "expression"; }
        if (prop.isSeparationLeader && prop.dimensionsSeparated) {
            t.block = "separated"; return t;
        }
        if (t.count > 2000) { t.block = "dense-over-2000"; return t; }
        if (!t.count) { t.value = vector(prop.valueAtTime(0,true),dim); return t; }
        t.keys = [];
        for (k = 1; k <= t.count; k++) {
            a = {frame:prop.keyTime(k)/fd, value:vector(prop.keyValue(k),dim),
                type:[interpolation(prop.keyInInterpolationType(k)),interpolation(prop.keyOutInterpolationType(k))],
                label:prop.keyLabel(k)};
            if (a.type[0] === "bezier" || a.type[1] === "bezier") {
                a.ease = [ease(prop.keyInTemporalEase(k)),ease(prop.keyOutTemporalEase(k))];
                a.auto = prop.keyTemporalAutoBezier(k); a.cont = prop.keyTemporalContinuous(k);
            }
            if (t.spatial) {
                a.roving = prop.keyRoving(k);
                a.tan = [vector(prop.keyInSpatialTangent(k),dim),vector(prop.keyOutSpatialTangent(k),dim)];
                a.sAuto = prop.keySpatialAutoBezier(k); a.sCont = prop.keySpatialContinuous(k);
                if (a.roving) { t.block = "roving"; }
            }
            t.keys.push(a);
        }
        return t;
    }
    function layer(l, c) {
        var tr = l.property("ADBE Transform Group"), e = l.property("ADBE Effect Parade"),
            mask = l.property("ADBE Mask Parade"), txt = l.property("ADBE Text Properties"),
            optical = l.matchName === "ADBE Camera Layer" || l.matchName === "ADBE Light Layer",
            dim = l.threeDLayer || optical ? 3 : 2, i, v, x, d, name;
        var z = {id:l.id, index:l.index, name:l.name, kind:l.matchName, parent:l.parent ? l.parent.id : null,
            source:l.source ? l.source.id : null, locked:!!l.locked, enabled:!!l.enabled, solo:!!l.solo,
            threeD:dim === 3, isNull:!!l.nullLayer, stretch:l.stretch, start:l.startTime/c.frameDuration,
            range:[l.inPoint/c.frameDuration,l.outPoint/c.frameDuration], effects:[],
            masks:mask ? mask.numProperties : 0, tracks:{}};
        if (l.hasTrackMatte && l.trackMatteLayer) { z.matte = [l.trackMatteLayer.id,String(l.trackMatteType)]; }
        if (e) {
            for (i = 1; i <= e.numProperties; i++) {
                v = e.property(i); z.effects.push([v.matchName,v.name,!!v.enabled]);
            }
        }
        if (txt) {
            x = txt.property("ADBE Text Document"); d = x.valueAtTime(0,true);
            z.text = {value:d.text, keys:x.numKeys, expr:x.expression, active:!!x.expressionEnabled,
                font:d.font, size:d.fontSize};
        }
        collectMore(l,c,z);
        if (!tr) { return z; }
        for (i = 0; i < table.length; i++) {
            if (i >= 5 && dim === 2) { break; }
            if (optical && (i === 2 || i === 4)) { continue; }
            name = table[i][0]; v = tr.property(table[i][1]);
            if (!v) { continue; }
            if (optical && i === 0) { name = "pointOfInterest"; }
            x = (i < 3 || i === 5) ? dim : 1;
            z.tracks[name] = track(v,x,c.frameDuration);
            if (z.tracks[name].block === "separated" && name === "position") {
                for (d = 0; d < dim; d++) {
                    z.tracks["position" + "XYZ".charAt(d)] = track(v.getSeparationFollower(d),1,c.frameDuration);
                }
            }
        }
        if (z.locked) {
            for (name in z.tracks) {
                if (z.tracks.hasOwnProperty(name)) { z.tracks[name].block = "locked"; }
            }
        }
        return z;
    }
    function setKey(prop, k, style) {
        var h = KeyframeInterpolationType, t = style === "hold" ? h.HOLD : h.LINEAR, i, a = [];
        prop.setInterpolationTypeAtKey(k,t,t);
        if (prop.isSpatial) {
            var zero = prop.keyInSpatialTangent(k);
            for (i = 0; i < zero.length; i++) { zero[i] = 0; }
            prop.setSpatialAutoBezierAtKey(k,false); prop.setSpatialContinuousAtKey(k,false);
            prop.setSpatialTangentsAtKey(k,zero,zero);
        }
        if (style === "smooth") {
            for (i = 0; i < prop.keyInTemporalEase(k).length; i++) { a.push(new KeyframeEase(0,100/3)); }
            prop.setTemporalEaseAtKey(k,a,a);
        }
    }
    /*__ADVANCED__*/
    function apply(changes) {
        var i, x, c, l, v, k, t, targets = [], g;
        need(unmodified() && p.file && p.file.fsName === q.output, "Expected working copy");
        for (i = 0; i < changes.length; i++) {
            x = changes[i]; c = p.itemByID(x.comp); l = c.layer(x.index);
            need(l.id === x.layer && !l.locked, "Layer changed or locked");
            if (x.mode==="range" || x.mode==="source" || x.mode==="text" || x.mode==="precompose") { continue; }
            v=propertyAt(l,x);
            need(v && (x.mode==="expression" || (!v.expression && !v.expressionEnabled)), "Expression or missing property");
            need(!(v.isSeparationLeader && v.dimensionsSeparated), "Separated leader");
        }
        app.beginUndoGroup("AE Translate");
        try {
            for (i = 0; i < changes.length; i++) {
                x = changes[i]; c=p.itemByID(x.comp); l=c.layer(x.index); t = x.after;
                if (x.mode==="precompose") { c.layers.precompose(x.indices,t,true);continue; }
                v=x.match?propertyAt(l,x):null;
                if(advanced(l,c,x,v)) { continue; }
                if (x.replace) {
                    for (k = v.numKeys; k >= 1; k--) { v.removeKey(k); }
                    for (k = 0; k < t.length; k++) { v.setValueAtTime(t[k][0]*p.itemByID(x.comp).frameDuration,t[k][1]); }
                    need(v.numKeys === t.length,"Key collision");
                    for (k = 1; k <= t.length; k++) { setKey(v,k,x.style); }
                } else if (v.numKeys) {
                    need(v.numKeys === t.length,"Key count changed");
                    for (k = 1; k <= t.length; k++) { v.setValueAtKey(k,t[k-1][1]); }
                } else { v.setValue(t); }
            }
        } finally { app.endUndoGroup(); }
        need(p.file.fsName === q.output, "Working path changed");
        p.save();
        need(!p.dirty, "Save failed");
    }
    function unmodified() {
        return !p.dirty || (q.atOpen && q.atOpen.dirty && q.atOpen.file===q.guard.file &&
            q.atOpen.revision===p.revision && q.atOpen.count===p.numItems);
    }
    function run() {
        if (q.op === "state") { return state(); }
        guard();
        var i, arr = [], c, start = new Date().getTime();
        if (q.op === "open") {
            need(!p.file && !p.dirty && !p.numItems && !p.renderQueue.numItems, "Blank project required");
            var f = new File(q.file);
            need(f.exists && /\.aep$/i.test(f.name), "AEP file missing");
            app.open(f); p = app.project;
            need(p.file && p.file.fsName === f.fsName,"Check AE. Legacy projects may open as unsaved conversions. Save a new copy before translating.");
            return state();
        }
        if (q.op === "close") {
            need(p.file && p.file.fsName === q.file && unmodified(), "Will not close modified project");
            need(p.close(CloseOptions.DO_NOT_SAVE_CHANGES), "Close failed");
            return true;
        }
        if (q.op === "create" || q.op==="collect" || q.op==="frame" || q.op==="project") { return perform(); }
        if (q.op === "items") {
            for (i = q.start; i <= p.numItems && arr.length < 100; i++) { arr.push(item(p.item(i))); }
        } else if (q.op === "layers") {
            c = p.itemByID(q.comp);
            for (i = q.start; i <= c.numLayers && arr.length < 16; i++) {
                arr.push(layer(c.layer(i),c));
                if (new Date().getTime()-start > 220) { break; }
            }
        } else if (q.op === "apply") {
            try { apply(q.changes); return state(); }
            catch(applyError) {
                if (p.file && p.file.fsName===q.output && p.dirty) { p.close(CloseOptions.DO_NOT_SAVE_CHANGES); }
                throw applyError;
            }
        } else { throw new Error("Unknown operation"); }
        guard();
        return arr;
    }
    $.global.AEB_OUT = json(run());
}(__REQUEST__));
