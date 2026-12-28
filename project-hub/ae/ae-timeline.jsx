(function () {
    var project = app.project;
    if (!project || !project.file || project.dirty) throw new Error("Save the open AE project before capturing its timeline");
    if (project.renderQueue.rendering) throw new Error("Wait for the current render before capturing its timeline");
    var active = project.activeItem;
    var data = { file: project.file.fsName, active: active instanceof CompItem ? active.id : null, renders: [], comps: [], rows: [] };
    var graph = {}, remaps = {};

    function fileOf(source) { try { return source && source.file ? source.file.fsName : null; } catch (e) { return null; } }
    function stillOf(source) { return source ? !!source.isStill : null; }

    for (var i = 1; i <= project.numItems; i++) {
        var c = project.item(i);
        if (!(c instanceof CompItem)) continue;
        var meta = { id: c.id, name: c.name, duration: c.duration, fps: c.frameRate, width: c.width, height: c.height, displayStartTime: c.displayStartTime };
        data.comps.push(meta);
        graph[c.id] = { comp: meta, rows: [] };
        for (var j = 1; j <= c.numLayers; j++) {
            var l = c.layer(j), source = null, original = null, proxy = null, kind = "native", still = null, missing = false, useProxy = false;
            try { source = l.source; } catch (e) {}
            if (source instanceof CompItem || source instanceof FootageItem) {
                proxy = source.proxySource;
                useProxy = !!source.useProxy;
                if (source instanceof CompItem) kind = "precomp";
                else {
                    original = source.file ? source.file.fsName : fileOf(source.mainSource);
                    still = stillOf(source.mainSource);
                    missing = source.footageMissing;
                    kind = original ? "footage" : (source.mainSource instanceof SolidSource ? "solid" : "generated");
                }
            }
            if (l.nullLayer) kind = "null";
            else if (l.adjustmentLayer) kind = "adjustment";
            else if (l.matchName === "ADBE Text Layer") kind = "text";
            else if (l.matchName === "ADBE Vector Layer") kind = "shape";
            else if (l.matchName === "ADBE Camera Layer") kind = "camera";
            else if (l.matchName === "ADBE Light Layer") kind = "light";
            var row = { comp: c.id, id: l.id || j, index: j, name: l.name, inPoint: l.inPoint, outPoint: l.outPoint,
                startTime: l.startTime, stretch: l.stretch, remap: !!l.timeRemapEnabled, enabled: !!l.enabled,
                hasAudio: !!l.hasAudio, hasVideo: !!l.hasVideo, kind: kind, sourceId: source ? source.id : null,
                sourceName: source ? source.name : null, file: original, proxy: fileOf(proxy), proxyStill: stillOf(proxy),
                useProxy: useProxy, isStill: still, missing: !!missing };
            if (row.remap && kind === "precomp" && !useProxy) remaps[c.id + "/" + row.id] = l.property("ADBE Time Remapping");
            graph[c.id].rows.push(row);
            data.rows.push(row);
        }
    }
    for (var r = 1; r <= project.renderQueue.numItems; r++) {
        var item = project.renderQueue.item(r);
        if (!item.comp) continue;
        var time = null;
        try { if (item.status === RQItemStatus.DONE && item.startTime) time = new Date(item.startTime.getTime() + (item.elapsedSeconds || 0) * 1000).getTime(); } catch (ignore) {}
        var outputs = [];
        for (var m = 1; m <= item.numOutputModules; m++) {
            var output = fileOf(item.outputModule(m));
            if (output) outputs.push(output);
        }
        data.renders.push({ comp: item.comp.id, renderedAt: time, outputs: outputs, start: item.timeSpanStart, duration: item.timeSpanDuration });
    }

    function child(row) { return row.kind === "precomp" && !row.useProxy ? graph[row.sourceId] : null; }
    var memo = {};
    function hasRemap(node) {
        if (memo[node.comp.id] !== undefined) return memo[node.comp.id];
        memo[node.comp.id] = false;
        for (var i = 0; i < node.rows.length; i++) {
            var row = node.rows[i], next = child(row);
            if (next && (row.remap || hasRemap(next))) { memo[node.comp.id] = true; break; }
        }
        return memo[node.comp.id];
    }

    function projectFrames(id, start, end) {
        var root = graph[id];
        if (!root || !hasRemap(root)) return null;
        var fps = root.comp.fps, frames = Math.round(root.comp.duration * fps), windows = {}, epsilon = 1e-8;
        function visit(node, frame, time, prefix, changed, parents) {
            if (time < -epsilon || time >= node.comp.duration - epsilon || parents[node.comp.id]) return;
            parents[node.comp.id] = true;
            for (var i = 0; i < node.rows.length; i++) {
                var row = node.rows[i], next = child(row), branch = prefix + "/" + row.id;
                if (time < row.inPoint - epsilon || time >= row.outPoint - epsilon) continue;
                if (changed) {
                    var ranges = windows[branch] || (windows[branch] = []), last = ranges[ranges.length - 1];
                    if (last && last[1] === frame) last[1]++;
                    else ranges.push([frame, frame + 1]);
                }
                if (!next || (!changed && !row.remap && !hasRemap(next))) continue;
                var property = remaps[node.comp.id + "/" + row.id];
                var childTime = property ? property.valueAtTime(time, false) : (time - row.startTime) * 100 / row.stretch;
                visit(next, frame, childTime, branch, changed || !!property, parents);
            }
            delete parents[node.comp.id];
        }
        var first = start === undefined ? 0 : start;
        var stop = end === undefined ? frames : Math.min(frames, end);
        for (var frame = first; frame < stop; frame++) visit(root, frame, frame / fps, "", false, {});
        var entries = [];
        for (var key in windows) if (windows.hasOwnProperty(key)) entries.push([key, windows[key]]);
        return entries;
    }

    $.global[HUB_TIMELINE_SLOT] = { project: project, data: data, projectFrames: projectFrames };
    $.global.AEB_OUT = { file: data.file, active: data.active, renders: data.renders, comps: data.comps.length, rows: data.rows.length };
})();
