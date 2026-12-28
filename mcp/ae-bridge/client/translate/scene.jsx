function decorate(l,o) {
        var j,g,s,v,r;
        if (o.threeD) { l.threeDLayer=true; }
        if (o.name) { l.name=o.name; }
        if (o.kind==="text" && o.style) { writeText(l,o.style); }
        if (o.kind==="shape") {
            g=l.property("ADBE Root Vectors Group");
            s=g.addProperty("ADBE Vector Shape - Group");
            s.property("ADBE Vector Shape").setValue(shapeValue(o.path));
            s=g.addProperty("ADBE Vector Graphic - Fill");
            s.property("ADBE Vector Fill Color").setValue(o.color.concat([1]));
        }
        if (o.mask) {
            s=l.property("ADBE Mask Parade").addProperty("ADBE Mask Atom");
            s.property("ADBE Mask Shape").setValue(shapeValue(o.mask));
        }
        if (o.zoom!==undefined) { l.property("ADBE Camera Options Group").property("ADBE Camera Zoom").setValue(o.zoom); }
        if (o.intensity!==undefined) { l.property("ADBE Light Options Group").property("ADBE Light Intensity").setValue(o.intensity); }
        if (o.kind==="light") { l.lightType=LightType.POINT; }
        for (j=0;j<o.effects.length;j++) {
            r=o.effects[j];g=l.property("ADBE Effect Parade");
            need(r.match.indexOf("ADBE ")===0 || (r.match==="OLM OLM Blur" && versionOf(r.match)==="1.2x0"),"Unverified plugin version");
            need(g.canAddProperty(r.match),"Effect unavailable "+r.match);
            v=g.addProperty(r.match);
            if (r.name) { v.name=r.name; }
            if (r.value!==undefined) { v.property(1).setValue(r.value); }
        }
    }
    function createScene(scene) {
        var i,j,s,c,l,o,cs=[],ls=[],imports={},v,key,a,fd;
        for(i=0;i<scene.comps.length;i++) {
            s=scene.comps[i];
            c=p.items.addComp(s.name,s.width,s.height,1,s.frames/s.fps,s.fps);
            cs.push(c);
        }
        for(i=0;i<scene.comps.length;i++) {
            s=scene.comps[i]; c=cs[i]; ls=[]; fd=c.frameDuration;
            for(j=s.layers.length-1;j>=0;j--) {
                o=s.layers[j];
                if (o.kind==="comp") { l=c.layers.add(cs[o.ref]); }
                else if (o.kind==="image") {
                    key="asset_"+o.file;
                    if (!imports[key]) { imports[key]=loadArt(o.file); }
                    l=c.layers.add(imports[key]);
                } else if (o.kind==="solid") { l=c.layers.addSolid(o.color,o.name,o.width,o.height,1,c.duration); }
                else if (o.kind==="text") { l=c.layers.addText(o.text); }
                else if (o.kind==="shape") { l=c.layers.addShape(); }
                else if (o.kind==="null") { l=c.layers.addNull(); }
                else if (o.kind==="camera") { l=c.layers.addCamera(o.name,[c.width/2,c.height/2]); }
                else if (o.kind==="light") { l=c.layers.addLight(o.name,[c.width/2,c.height/2]); }
                else { throw Error("Bad layer kind"); }
                decorate(l,o); ls[j]=l;
            }
            for(j=0;j<ls.length;j++) {
                o=s.layers[j];l=ls[j];
                if(o.parentIndex!==undefined) { l.setParentWithJump(ls[o.parentIndex]); }
                for(a=0;a<o.transforms.length;a++) {
                    v=o.transforms[a];
                    l.property("ADBE Transform Group").property(v.match).setValue(v.value);
                }
                if(o.range) { l.inPoint=o.range[0]*fd; l.outPoint=o.range[1]*fd; }
            }
        }
    }
    function perform() {
        var i,v,n,old,f,c,s;
        if (q.op==="create") {
            need(!p.dirty && !p.file && !p.numItems && !p.renderQueue.numItems,"Blank host required");
            f=new File(q.output); need(!f.exists,"Output exists");
            p.save(f);need(p.file && p.file.fsName===f.fsName,"Cannot create project");
            try {
                app.beginUndoGroup("AE Translate Create");
                try { createScene(q.scene); } finally { app.endUndoGroup(); }
                p.save();need(!p.dirty,"Create save failed");return state();
            } catch(err) {
                if(p.file && p.file.fsName===f.fsName) { p.close(CloseOptions.DO_NOT_SAVE_CHANGES); }
                throw err;
            }
        }
        need(p.file && unmodified() && p.file.fsName===q.output,"Expected owned file");
        if(q.op==="project") {

            need(p.file.name==="projection-copy.aep","Expected projection copy");
            var points=[],target,probe,prop,expr,position,response,time;
            try {
                c=p.itemByID(q.comp);target=c.layer(q.index);
                need(target.id===q.layer,"Layer changed");
                probe=c.layers.addNull();probe.moveToEnd();probe.enabled=false;
                prop=probe.property("ADBE Transform Group").property("ADBE Position");
                expr="var L=thisComp.layer("+q.index+");var pt=L.toComp("+(q.point?json(q.point):"L.anchorPoint")+");[pt[0],pt[1]]";
                response=$.global.aebSetExpr(prop,expr);
                need(response.ok,response.error);
                for(i=0;i<q.numbers.length;i++) {
                    time=q.numbers[i]*c.frameDuration;
                    position=prop.valueAtTime(time,false);
                    need(!prop.expressionError && isFinite(position[0]) && isFinite(position[1]),"Projection failed");
                    points.push([q.numbers[i],position[0],position[1]]);
                }
            } finally {
                if(p.file && p.file.fsName===q.output) { p.close(CloseOptions.DO_NOT_SAVE_CHANGES); }
            }
            return points;
        }
        if(q.op==="collect") {
            app.beginUndoGroup("AE Translate Collect");
            try {
                for(i=0;i<q.links.length;i++) {
                    n=q.links[i];v=p.itemByID(n.id);old=v.name;
                    need(v.file && v.file.fsName===n.file && !v.useProxy,"Source changed or proxy active");
                    v.replace(new File(n.to));if(v.name!==old) { v.name=old; }
                }
            } finally { app.endUndoGroup(); }
            p.save();need(!p.dirty,"Collect save failed");return state();
        }
        if(q.op==="frame") {
            c=p.itemByID(q.comp);f=new File(q.file);
            need(!f.exists && q.frame>=0 && q.frame*c.frameDuration<c.duration,"Invalid frame output");
            c.saveFrameToPng(q.frame*c.frameDuration,f);
            guard();
            return {width:c.width,height:c.height,frame:q.frame};
        }
        throw Error("Invalid operation");
    }
