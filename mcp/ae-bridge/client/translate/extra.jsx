function propertyAt(l, t) {
        var v = l, i, part;
        if (!t.path) { return l.property("ADBE Transform Group").property(t.match); }
        for (i=0;i<t.path.length;i++) {
            part=t.path[i]; v=v.property(part[0]);
            need(v && v.matchName===part[1],"Property path changed at " + part[1]);
        }
        return v;
    }
    function pathData(s) {
        return {vertices:s.vertices,inTangents:s.inTangents,outTangents:s.outTangents,closed:s.closed};
    }
    function shapeValue(v) {
        var s=new Shape();
        s.vertices=v.vertices; s.inTangents=v.inTangents; s.outTangents=v.outTangents; s.closed=v.closed;
        return s;
    }
    var pluginInfo=null;
    function versionOf(match) {
        if (!pluginInfo) {
            var all=app.effects,i;
            pluginInfo={};
            for(i=0;i<all.length;i++) { pluginInfo["!"+all[i].matchName]=all[i].version; }
        }
        return pluginInfo["!"+match] || "unknown";
    }
    function collectMore(l,c,z) {
        var count=0, root, i, label, route, prop, v, d, td;
        function walk(g, key, parts, labels, plugin, pin, depth) {
            if (depth>12 || count>=500) { z.partial=true; return; }
            var i,v,t,m,k,p,n,dim,kind,fx,bind,enumV=PropertyValueType;
            for (i=1;i<=g.numProperties;i++) {
                if (count>=500) { z.partial=true; break; }
                count++; k=key+"/"+i;
                try {
                    v=g.property(i); if (!v) { continue; }
                    m=String(v.matchName); p=parts.concat([[i,m]]); n=labels.concat([v.name]);
                    fx=plugin; bind=pin;
                    if (key==="fx") { fx=m; }
                    if (v.propertyType!==PropertyType.PROPERTY) {
                        if (m.indexOf("PosPin Atom")>=0) {
                            bind=-1;
                            try { bind=Number(v.property("ADBE FreePin3 PosPin Vtx Index").value); } catch(ignoreVtx) {}
                        }
                        if (v.numProperties) { walk(v,k,p,n,fx,bind,depth+1); }
                        continue;
                    }
                    kind=v.propertyValueType;
                    dim=0;
                    if (kind===enumV.OneD) { dim=1; }
                    if (kind===enumV.TwoD || kind===enumV.TwoD_SPATIAL) { dim=2; }
                    if (kind===enumV.ThreeD || kind===enumV.ThreeD_SPATIAL) { dim=3; }
                    if (kind===enumV.COLOR) { dim=4; }
                    if (kind===enumV.SHAPE) {
                        t={match:m,count:v.numKeys,dim:0,expr:v.expression||"",active:!!v.expressionEnabled,shape:true};
                        if (t.count || t.expr) { t.block="animated-shape"; }
                        else {
                            var shp=v.valueAtTime(0,true);
                            t.value=pathData(shp);
                            if (shp.featherSegLocs && shp.featherSegLocs.length) { t.block="variable-feather"; }
                        }
                    } else if (dim) {
                        t=track(v,dim,c.frameDuration);
                        if (kind===enumV.COLOR) { t.color=true; }
                        if (v.hasMin) { t.min=v.minValue; }
                        if (v.hasMax) { t.max=v.maxValue; }
                    } else { z.opaque++; continue; }
                    t.path=p; t.label=n.join(" / ");
                    if (fx) {
                        t.plugin=fx;
                        if (fx.indexOf("ADBE ")!==0) {
                            t.pluginVersion=versionOf(fx);
                            if (fx!=="OLM OLM Blur" || t.pluginVersion!=="1.2x0" || m!=="OLM OLM Blur-0005") { t.block="plugin-version"; }
                        }
                        if (fx.indexOf("ADBE FreePin")===0) {
                            t.vertex=bind;
                            if (!(bind>=0 && m.indexOf("PosPin Position")>=0 && dim===2)) { t.block="puppet-internal"; }
                        }
                    }
                    if (l.locked) { t.block="locked"; }
                    if (m==="ADBE Camera Zoom") { k="zoom"; }
                    if (m==="ADBE Light Intensity") { k="intensity"; }
                    if (m==="ADBE Light Color") { k="lightColor"; }
                    z.tracks[k]=t;
                } catch(err) { z.opaque++; }
            }
        }
        z.opaque=0;
        var groups=[["ADBE Effect Parade","fx"],["ADBE Mask Parade","mask"],["ADBE Root Vectors Group","shape"],
            ["ADBE Camera Options Group","camera"],["ADBE Light Options Group","light"]];
        for (i=0;i<groups.length;i++) {
            root=l.property(groups[i][0]); label=groups[i][1];
            if (root) { walk(root,label,[[groups[i][0],groups[i][0]]],[],"",-1,0); }
        }
        if (z.text) {
            td=l.property("ADBE Text Properties").property("ADBE Text Document").valueAtTime(0,true);
            z.text.applyFill=!!td.applyFill;
            if (td.applyFill) { z.text.fill=td.fillColor; }
            z.text.uniform=false;
            try {
                var cr=td.characterRange(0,td.text.length);
                z.text.uniform=!!td.text.length && cr.font!==undefined && cr.fontSize!==undefined &&
                    cr.applyFill!==undefined && (!td.applyFill || cr.fillColor!==undefined) &&
                    cr.tracking!==undefined && cr.fauxBold!==undefined && cr.fauxItalic!==undefined;
            } catch(noRange) {}
        }
    }
    function newEase(values) {
        var out=[], i;
        for(i=0;i<values.length;i++) { out.push(new KeyframeEase(values[i][0],values[i][1])); }
        return out;
    }
    function restoreKeys(v,keys,fd) {
        var i,k,types={linear:KeyframeInterpolationType.LINEAR,hold:KeyframeInterpolationType.HOLD,bezier:KeyframeInterpolationType.BEZIER};
        for(i=v.numKeys;i>=1;i--) { v.removeKey(i); }
        for(i=0;i<keys.length;i++) { v.setValueAtTime(keys[i].frame*fd,keys[i].value); }
        need(v.numKeys===keys.length,"Key collision");
        for(i=1;i<=keys.length;i++) {
            k=keys[i-1];
            if(k.ease) { v.setTemporalEaseAtKey(i,newEase(k.ease[0]),newEase(k.ease[1])); }
            v.setInterpolationTypeAtKey(i,types[k.type[0]],types[k.type[1]]);
            if(k.ease && k.type[0]==="bezier" && k.type[1]==="bezier") {
                v.setTemporalContinuousAtKey(i,!!k.cont);
                v.setTemporalAutoBezierAtKey(i,!!k.auto);
            }
            if(k.tan) {
                v.setSpatialAutoBezierAtKey(i,false); v.setSpatialContinuousAtKey(i,false);
                v.setSpatialTangentsAtKey(i,k.tan[0],k.tan[1]);
                if(k.sCont) { v.setSpatialContinuousAtKey(i,true); }
                if(k.sAuto) { v.setSpatialAutoBezierAtKey(i,true); }
            }
            if(k.label) { v.setLabelAtKey(i,k.label); }
        }
    }
    function writeText(l,patch) {
        var v=l.property("ADBE Text Properties").property("ADBE Text Document"), d=v.value;
        need(!v.numKeys && !v.expression,"Protected text");
        var old=l.name;
        if(patch.value!==undefined) { d.text=patch.value; }
        if(patch.font!==undefined) { d.font=patch.font; }
        if(patch.size!==undefined) { d.fontSize=patch.size; }
        if(patch.fill!==undefined) { d.applyFill=true; d.fillColor=patch.fill; }
        v.setValue(d);
        if(l.name!==old) { l.name=old; }
    }
    function loadArt(file) {
        var f=new File(file);
        need(f.exists,"Missing asset "+file);
        var opt=new ImportOptions(f); opt.sequence=false; opt.importAs=ImportAsType.FOOTAGE;
        return p.importFile(opt);
    }
    function advanced(l,c,x,v) {
        var a=x.after,y,k;
        if (x.mode==="range") {
            l.inPoint=a[0]*c.frameDuration;l.outPoint=a[1]*c.frameDuration;
        } else if (x.mode==="text") { writeText(l,a); }
        else if (x.mode==="source") {
            var oldName=l.name;
            y=x.asset ? loadArt(x.asset) : p.itemByID(a);
            need(y && y.width===l.source.width && y.height===l.source.height && Math.abs(y.pixelAspect-l.source.pixelAspect)<0.00001,"Source size/aspect mismatch");
            l.replaceSource(y,false);
            if(l.name!==oldName) { l.name=oldName; }
        } else if (x.mode==="expression") {
            var e=$.global.aebSetExpr(v,a);
            need(e.ok,"Expression rolledBack="+e.rolledBack+" "+e.error);
            if(a) {
                for(k=0;k<3;k++) { y=v.valueAtTime(c.duration*k/3,false);need(!v.expressionError,v.expressionError); }
            }
        } else if (x.mode==="path") { v.setValue(shapeValue(a)); }
        else if (x.mode==="curve") { restoreKeys(v,x.full,c.frameDuration); }
        else { return false; }
        return true;
    }
