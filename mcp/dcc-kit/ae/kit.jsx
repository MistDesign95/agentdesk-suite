function kitJ(v, d) {
    d = d || 0;
    if (d > 40) { return '"<deep>"'; }
    if (v === null || v === undefined) { return 'null'; }
    var t = typeof v;
    if (t === 'number') { return isFinite(v) ? String(Math.round(v * 1000000) / 1000000) : 'null'; }
    if (t === 'boolean') { return v ? 'true' : 'false'; }
    if (t === 'string') {
        var s = '', i, c, h;
        for (i = 0; i < v.length; i++) {
            c = v.charCodeAt(i);
            if (c === 34) { s += '\\"'; } else if (c === 92) { s += '\\\\'; }
            else if (c < 32 || c > 126) { h = c.toString(16); while (h.length < 4) { h = '0' + h; } s += '\\u' + h; }
            else { s += v.charAt(i); }
        }
        return '"' + s + '"';
    }
    if (v instanceof Array) {
        var a = [];
        for (var k = 0; k < v.length; k++) { a.push(kitJ(v[k], d + 1)); }
        return '[' + a.join(',') + ']';
    }
    var o = [];
    for (var key in v) { if (v.hasOwnProperty(key)) { o.push(kitJ(String(key)) + ':' + kitJ(v[key], d + 1)); } }
    return '{' + o.join(',') + '}';
}

function kitOut(a, res) {
    if (!a || !a.out) { return res; }
    var f = new File(a.out);
    if (f.parent && !f.parent.exists) { f.parent.create(); }
    f.encoding = 'UTF-8';
    if (!f.open('w')) { throw new Error('cannot write ' + a.out); }
    f.write(kitJ(res));
    f.close();
    var brief = { ok: true, out: f.fsName };
    for (var k in res) { if (res.hasOwnProperty(k) && !(res[k] instanceof Array) && typeof res[k] !== 'object') { brief[k] = res[k]; } }
    return brief;
}

function kitType(it) {
    if (it instanceof CompItem) { return 'comp'; }
    if (it instanceof FolderItem) { return 'folder'; }
    if (it instanceof FootageItem) {
        if (it.mainSource instanceof SolidSource) { return 'solid'; }
        if (it.mainSource instanceof PlaceholderSource) { return 'placeholder'; }
        return 'footage';
    }
    return 'item';
}

function kitFindComp(spec) {
    var p = app.project, i, it;
    if (spec === undefined || spec === null || spec === '') {
        if (p.activeItem && p.activeItem instanceof CompItem) { return p.activeItem; }
        throw new Error('no comp given and no active comp');
    }
    for (i = 1; i <= p.numItems; i++) {
        it = p.item(i);
        if (it instanceof CompItem && (it.name === spec || it.id === spec)) { return it; }
    }
    throw new Error('comp not found: ' + spec);
}

function kitVal(v) {
    if (v === null || v === undefined) { return null; }
    if (typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean') { return v; }
    if (v instanceof Array) { var a = []; for (var i = 0; i < v.length; i++) { a.push(kitVal(v[i])); } return a; }
    if (v.text !== undefined) { return String(v.text); }
    return String(v);
}

function kitInfo(a) {
    var p = app.project, n = { comp: 0, footage: 0, folder: 0, solid: 0, missing: 0 };
    for (var i = 1; i <= p.numItems; i++) {
        var it = p.item(i), t = kitType(it);
        if (n[t] !== undefined) { n[t]++; }
        if (it instanceof FootageItem && it.footageMissing) { n.missing++; }
    }
    return kitOut(a, {
        ok: true, ae: String(app.version), file: p.file ? p.file.fsName : null, dirty: p.dirty,
        items: p.numItems, comps: n.comp, footage: n.footage, solids: n.solid, folders: n.folder,
        missingFootage: n.missing, activeComp: (p.activeItem instanceof CompItem) ? p.activeItem.name : null,
        queue: p.renderQueue.numItems, bpc: p.bitsPerChannel
    });
}

function kitInventory(a) {
    a = a || {};
    var p = app.project, items = [], comps = [], i, it;
    function folderPath(x) { var s = [], f = x.parentFolder; while (f && f !== p.rootFolder) { s.unshift(f.name); f = f.parentFolder; } return s.join('/'); }
    for (i = 1; i <= p.numItems; i++) {
        it = p.item(i);
        var row = { id: it.id, name: it.name, type: kitType(it), folder: folderPath(it) };
        if (it instanceof AVItem) { row.w = it.width; row.h = it.height; row.duration = it.duration; row.fps = it.frameRate; }
        if (it instanceof FootageItem) {
            row.missing = it.footageMissing;
            if (it.file) { row.file = it.file.fsName; }
        }
        if (a.missingOnly && !row.missing) { continue; }
        items.push(row);
        if (it instanceof CompItem && a.layers !== false) {
            var ls = [];
            for (var j = 1; j <= it.numLayers; j++) {
                var L = it.layer(j);
                ls.push({ i: j, name: L.name, src: (L.source ? L.source.name : null), enabled: L.enabled,
                          inPoint: L.inPoint, outPoint: L.outPoint, parent: (L.parent ? L.parent.name : null),
                          threeD: (L.threeDLayer === true), adj: (L.adjustmentLayer === true) });
            }
            comps.push({ name: it.name, layers: ls });
        }
    }
    return kitOut(a, { ok: true, file: p.file ? p.file.fsName : null, items: items, comps: comps, count: items.length });
}

function kitComp(a) {
    a = a || {};
    var c = kitFindComp(a.comp), maxKeys = a.maxKeys || 200, layers = [];
    function readProp(pr, path, out) {
        if (pr.propertyType === PropertyType.PROPERTY) {
            if (pr.propertyValueType === PropertyValueType.NO_VALUE || pr.propertyValueType === PropertyValueType.CUSTOM_VALUE) { return; }
            var r = { path: path, value: null };
            try { r.value = kitVal(pr.value); } catch (e0) {}
            if (pr.expressionEnabled && pr.expression) { r.expr = pr.expression; if (pr.expressionError) { r.exprError = pr.expressionError; } }
            if (a.keys !== false && pr.numKeys > 0) {
                r.keys = [];
                for (var k = 1; k <= Math.min(pr.numKeys, maxKeys); k++) { r.keys.push([pr.keyTime(k), kitVal(pr.keyValue(k))]); }
                r.numKeys = pr.numKeys;
            }
            if (r.keys || r.expr || pr.isModified) { out.push(r); }
            return;
        }
        for (var i = 1; i <= pr.numProperties; i++) {
            var ch = pr.property(i);
            readProp(ch, path + '/' + ch.matchName, out);
        }
    }
    for (var j = 1; j <= c.numLayers; j++) {
        var L = c.layer(j), props = [], groups = a.props || ['ADBE Transform Group'];
        for (var g = 0; g < groups.length; g++) {
            var grp = L.property(groups[g]);
            if (grp) { readProp(grp, groups[g], props); }
        }
        var fx = [];
        if (a.effects !== false && L.property('ADBE Effect Parade')) {
            var ep = L.property('ADBE Effect Parade');
            for (var e = 1; e <= ep.numProperties; e++) { fx.push({ name: ep.property(e).name, match: ep.property(e).matchName, enabled: ep.property(e).enabled }); }
        }
        layers.push({ i: j, name: L.name, src: (L.source ? L.source.name : null), enabled: L.enabled, inPoint: L.inPoint,
                      outPoint: L.outPoint, parent: (L.parent ? L.parent.name : null), props: props, effects: fx });
    }
    return kitOut(a, { ok: true, comp: c.name, w: c.width, h: c.height, fps: c.frameRate, duration: c.duration,
                       workStart: c.workAreaStart, workDuration: c.workAreaDuration, layers: layers, numLayers: c.numLayers });
}

function kitQueue(a) {
    var rq = app.project.renderQueue, rows = [];
    for (var i = 1; i <= rq.numItems; i++) {
        var q = rq.item(i), outs = [];
        for (var o = 1; o <= q.numOutputModules; o++) {
            var om = q.outputModule(o);
            outs.push({ file: om.file ? om.file.fsName : null, template: om.name });
        }
        rows.push({ i: i, comp: q.comp.name, status: String(q.status), render: q.render, start: q.timeSpanStart,
                    duration: q.timeSpanDuration, outputs: outs });
    }
    return kitOut(a, { ok: true, count: rows.length, items: rows });
}

function kitSaveCheck(a) {
    a = a || {};
    var p = app.project, f = p.file, res = { file: f ? f.fsName : null, dirty: p.dirty, exists: f ? f.exists : false };
    if (f && f.exists) { res.modified = String(f.modified); res.bytes = f.length; }
    if (a.expect) {
        var e = new File(a.expect);
        res.expect = e.fsName;
        res.sameFile = !!(f && e.fsName.toLowerCase() === f.fsName.toLowerCase());
    }
    res.ok = !!f && !p.dirty && (a.expect ? res.sameFile : true);
    return res;
}

function kitNorm(s) {
    s = String(s === undefined || s === null ? '' : s);
    var o = '', i, c;
    for (i = 0; i < s.length; i++) {
        c = s.charCodeAt(i);
        if (c >= 0xFF01 && c <= 0xFF5E) { c -= 0xFEE0; }
        if (c === 0x3000) { c = 32; }
        o += String.fromCharCode(c);
    }
    return o.toLowerCase().replace(/[\s_\-\u00b7\u30fb|.\u3002,\uff0c\u3001:\uff1a\/\\]+/g, '');
}
function kitFind(a) {
    a = a || {};
    if (!a.q) { throw new Error('q is required'); }
    var test, words = [], i, k, max = a.max || 200, hits = [];
    if (a.regex) { var rx = new RegExp(a.q, 'i'); test = function (s) { return rx.test(String(s)); }; }
    else {
        var parts = String(a.q).split(/\s+/);
        for (i = 0; i < parts.length; i++) { var w = kitNorm(parts[i]); if (w) { words.push(w); } }
        test = function (s) { var n = kitNorm(s); for (var j = 0; j < words.length; j++) { if (n.indexOf(words[j]) < 0) { return false; } } return true; };
    }
    function folderPath(x) { var s = [], f = x.parentFolder; while (f && f !== app.project.rootFolder) { s.unshift(f.name); f = f.parentFolder; } return s.join('/'); }
    var p = app.project;
    for (i = 1; i <= p.numItems && hits.length < max; i++) {
        var it = p.item(i);
        if (it instanceof FootageItem && test(it.name)) { hits.push({ kind: 'footage', folder: folderPath(it), name: it.name, id: it.id }); }
        if (!(it instanceof CompItem)) { continue; }
        if (test(it.name)) { hits.push({ kind: 'comp', folder: folderPath(it), name: it.name, id: it.id, layers: it.numLayers }); }
        for (k = 1; k <= it.numLayers && hits.length < max; k++) {
            var L = it.layer(k), src = L.source ? L.source.name : null, fxHit = null;
            if (a.effects && L.property('ADBE Effect Parade')) {
                var ep = L.property('ADBE Effect Parade');
                for (var e = 1; e <= ep.numProperties; e++) { if (test(ep.property(e).name)) { fxHit = ep.property(e).name; break; } }
            }
            if (test(L.name) || (src && test(src)) || fxHit) {
                hits.push({ kind: 'layer', comp: it.name, compId: it.id, index: k, name: L.name, source: src,
                            enabled: L.enabled, inPoint: L.inPoint, outPoint: L.outPoint, parent: (L.parent ? L.parent.name : null), effect: fxHit });
            }
        }
    }
    return kitOut(a, { ok: hits.length > 0, q: a.q, file: p.file ? p.file.fsName : null, matches: hits.length, capped: hits.length >= max, hits: hits });
}

function kitQueueAdd(a) {
    a = a || {};
    if (!a.output) { throw new Error('output path required'); }
    var c = kitFindComp(a.comp);
    app.beginUndoGroup('dcc-kit queue add');
    try {
        var q = app.project.renderQueue.items.add(c);
        if (a.template) { q.applyTemplate(a.template); }
        if (a.start !== undefined) { q.timeSpanStart = a.start; }
        if (a.end !== undefined) { q.timeSpanDuration = a.end - (a.start !== undefined ? a.start : q.timeSpanStart); }
        var om = q.outputModule(1);
        if (a.omTemplate) { om.applyTemplate(a.omTemplate); }
        var f = new File(a.output);
        if (f.parent && !f.parent.exists) { f.parent.create(); }
        om.file = f;
        return { ok: true, index: app.project.renderQueue.numItems, comp: c.name, output: om.file.fsName, template: om.name };
    } finally {
        app.endUndoGroup();
    }
}

function kitQueueRender(a) {
    a = a || {};
    var rq = app.project.renderQueue, keep = [], i;
    if (a.only) {
        for (i = 1; i <= rq.numItems; i++) {
            var want = false;
            for (var k = 0; k < a.only.length; k++) { if (a.only[k] === i) { want = true; } }
            keep.push(rq.item(i).render);
            if (rq.item(i).status === RQItemStatus.QUEUED || rq.item(i).status === RQItemStatus.UNQUEUED) { rq.item(i).render = want; }
        }
    }
    var t0 = (new Date()).getTime();
    try {
        rq.render();
    } finally {
        if (a.only) { for (i = 1; i <= keep.length && i <= rq.numItems; i++) { try { rq.item(i).render = keep[i - 1]; } catch (e) {} } }
    }
    var res = kitQueue({});
    res.seconds = Math.round(((new Date()).getTime() - t0) / 100) / 10;
    return res;
}
