"""Loaded by the MD Python plug-in. All MD API calls run on its own GUI thread."""
import atexit, builtins, re, ctypes as ct, hashlib, json, os, threading, time, uuid
import utility_api as u
import pattern_api as p
import fabric_api as f
import export_api as x
import import_api as im
import ApiTypes as types
from md_wire import (PROTOCOL, VERSION, OUTPUT, INPUT, OWNER, STATE, READS, WRITES, IDENT,
                     ensure, check, send, read, encode, regular, slug)
from md_geometry import number, integer, boolean, panels, clean_mesh

def as_json(s):
    try:
        return json.loads(s)
    except (ValueError,TypeError):
        return s

def outline(i, full=False):
    row={"index":i,"name":p.GetPatternPieceName(i),"area_md":p.GetPatternPieceArea(i),
         "particle_distance_mm":p.GetParticleDistanceOfPattern(i),
         "fabric_index":p.GetPatternPieceFabricIndex(i),
         "seam_indices":p.GetSeamlinePairGroupListInPattern(i)}
    if full:
        row.update(outline_md=p.GetPatternOutlinePoints(i),bounds_md=p.GetBoundingBoxOfPattern(i),
                   pos_md=p.GetPatternPiecePos(i))
        if not row["outline_md"]:
            row["line_info"]=as_json(p.GetPatternLineInfo(i))
    return row

def lines(i):
    result=as_json(p.GetPatternLineInfo(i))
    check(isinstance(result,dict) and "lineCount" in result,"Cannot resolve pattern line numbers.")
    return result

def folder_for(name):
    out=regular(OUTPUT)/(slug(name)+"_"+time.strftime("%Y%m%d_%H%M%S")+"_"+uuid.uuid4().hex[:8])
    out.mkdir()
    return out

def digest(path):
    with regular(path).open("rb") as src:
        return hashlib.file_digest(src,"sha256").hexdigest()

def export(tool,args):
    name=slug(args['name'])
    folder=folder_for(name)
    path=lambda suffix:(folder/(name+suffix)).as_posix()
    if tool=='md_export_project':
        result=x.ExportZPrj(path('.zprj'),False)
    elif tool=='md_export_patterns':
        result=p.ExportPatternJSON(path('.json'))
    elif tool=='md_export_obj':
        o=types.ImportExportOption()
        o.bExportGarment=True
        o.bExportAvatar=boolean(args.get("include_avatar",False))
        o.bThin=True
        o.bSingleObject=False
        o.scale=1.0
        result=x.ExportOBJ(path('.obj'),o)
    elif tool=='md_snapshot':
        view=args["view"]
        views={"front":2,"back":8,"right":4,"three_quarter":3}
        check(view in views or view=="2d","Unknown MD view.")
        if view=="2d":
            result=x.ExportSnapshot2D(path(".png"),0)
        else:
            result=x.ExportStdViewImage(views[view],path(".png"),0,1440,1440,False)
    else:
        raise ValueError('Unexpected export.')
    files=[dict(name=file.name,bytes=file.stat().st_size) for file in folder.iterdir()
           if file.is_file() and file.stat().st_size]
    expected={"md_export_project":".zprj","md_export_patterns":".json","md_export_obj":".obj"}.get(tool)
    if tool=="md_snapshot": expected=".png"
    check(files and (not expected or any(item["name"].lower().endswith(expected) for item in files)),
          f"MD returned no verified {tool} output. Inspect {folder}.")
    data=dict(directory=folder.as_posix(),files=files[:80],total_files=len(files))
    if tool=="md_export_project":
        data["folder"]=folder.name
        data["sha256"]=digest(folder/(name+".zprj"))
    return data

def sew(values, count):
    check(type(values)==list and 1<=len(values)<=128,"Use 1..128 sewing pairs.")
    resolved={}; used=set(); ready=[]
    for row in values:
        check(isinstance(row,dict) and set(row)<={"a","b","forward_a","forward_b"},"Invalid sewing fields.")
        pair=[]
        for side in ("a","b"):
            item=row[side]
            check(type(item)==list and len(item)==2,"Use [patternIndex,lineIndex].")
            i=integer(item[0],0,count-1)
            if i not in resolved: resolved[i]=int(lines(i)["lineCount"])
            j=integer(item[1],0,resolved[i]-1)
            check((i,j) not in used,"Line repeated within sewing batch.")
            pair.extend([i,j]); used.add((i,j))
        check(pair[0]!=pair[2],"Only edges of different panels.")
        ready.append((*pair,boolean(row.get("forward_a",True)),boolean(row.get("forward_b",False))))
    initial=p.GetSeamlinePairGroupCount()
    for index,pair in enumerate(ready):
        ok=p.AddSeamlinePairGroup(*pair)
        if not ok or p.GetSeamlinePairGroupCount()!=initial+index+1:
            raise RuntimeError(f"MD did not confirm seam {index}. {index} earlier pairs committed. Inspect md_seams before continuing.")
    return dict(added=len(ready),first_index=initial)

class Service:
    def __init__(self):
        ensure()
        self.tid=threading.get_native_id()
        check(threading.current_thread() is threading.main_thread(), "Run from MD's main Python editor.")
        self.session=uuid.uuid4().hex
        self.busy=False
        self.seq=0
        self.timer=0
        self.box=STATE/self.session
        self.box.mkdir()
        self.owner=dict(session=self.session,protocol=PROTOCOL,pid=os.getpid(),version=VERSION,
                        started=time.time(),running=True)
        self.app_version=".".join(str(n()) for n in [u.GetMajorVersion,u.GetMinorVersion,u.GetPatchVersion])
        self.api=ct.WinDLL("user32",use_last_error=True)
        ft=ct.WINFUNCTYPE(None,ct.c_void_p,ct.c_uint,ct.c_size_t,ct.c_uint32)
        self.api.SetTimer.argtypes=[ct.c_void_p,ct.c_size_t,ct.c_uint,ft]
        self.api.SetTimer.restype=ct.c_size_t
        self.api.KillTimer.argtypes=[ct.c_void_p,ct.c_size_t]
        self.api.KillTimer.restype=ct.c_int
        self.callback=ft(self.tick)

    def start(self):
        self.timer=self.api.SetTimer(None,0,160,self.callback)
        check(self.timer,"Could not start the GUI-thread timer.")
        try:
            send(OWNER,self.owner)
            atexit.register(self.stop)
        except BaseException:
            self.stop()
            raise

    def stop(self):
        if self.timer:
            self.api.KillTimer(None,self.timer)
            self.timer=0
            try:
                if read(OWNER)["session"]==self.session:
                    send(OWNER,dict(self.owner,running=False))
            except BaseException:
                pass

    def status(self):
        a=dict(project=u.GetProjectNameW(),patterns=p.GetPatternCount(),fabrics=f.GetFabricCount(False),
               used_fabrics=f.GetFabricCount(True),
               avatars=x.GetAvatarCount(),seams=p.GetSeamlinePairGroupCount(),
               unsaved=u.CheckZPRJForUnsavedChanges())
        # A coarse project/count guard, not a hash of every vertex.
        a['scene_key']=hashlib.sha256(encode([self.session,self.seq,u.GetProjectFilePathW(),a])).hexdigest()[:20]
        return a

    def dispatch(self,tool,args):
        check(threading.get_native_id()==self.tid,"Not the original MD thread.")
        check(tool in (READS|WRITES) and isinstance(args,dict),"Unsupported command.")
        sc=self.status()
        n=sc['patterns']
        if tool=="md_status":
            return dict(online=True,host="Marvelous Designer",md_version=self.app_version,bridge=VERSION,
                        pid=os.getpid(),session=self.session,scene=sc,inbox=INPUT.as_posix(),exports=OUTPUT.as_posix())
        if tool=="md_patterns":
            start=integer(args.get('start',0),0,n)
            limit=integer(args.get('limit',32),1,64)
            full=boolean(args.get('include_points',False))
            return dict(scene=sc,patterns=[outline(i,full) for i in range(start,min(start+limit,n))])
        if tool=="md_pattern_lines":
            index=integer(args['index'],0,n-1)
            return dict(scene=sc,info=lines(index))
        if tool=="md_fabrics":
            return dict(scene=sc,fabrics=[dict(index=i,name=f.GetFabricNameW(i),front_rgba=f.GetFabricPBRMaterialBaseColor(i,0))
                                          for i in range(min(sc['fabrics'],160))])
        if tool=="md_seams":
            start=integer(args.get('start',0),0,sc['seams'])
            limit=integer(args.get('limit',64),1,256)
            return dict(scene=sc,groups=[dict(index=i,name=p.GetSeamlinePairGroupNameW(i))
                for i in range(start,min(sc['seams'],start+limit))],
                connectivity=as_json(p.GetPatternGroupsBySeamlineConnectivity()) if n else [])
        check(args.get('scene_key')==sc['scene_key'],"Scene guard changed. Read md_status and review before continuing.")
        if tool=="md_disconnect":
            self.stop()
            return dict(online=False)
        if tool in ("md_export_obj","md_export_project","md_export_patterns","md_snapshot"):
            check(n>0 or (sc['avatars']>0 and tool=='md_export_project'),"No geometry to export.")
            return dict(export=export(tool,args),scene=self.status())
        result={}
        if tool=="md_reopen_export":
            check(sc["project"]=="Untitled_MD" and not sc["unsaved"] and n==0 and not sc["avatars"]
                  and not sc["seams"] and sc["fabrics"]<=1,"Start a blank, unchanged Untitled_MD project to reopen a bridge export.")
            key=args["folder"]
            match=re.fullmatch(r"([a-zA-Z0-9][a-zA-Z0-9_-]{0,62})_[0-9]{8}_[0-9]{6}_[0-9a-f]{8}",key)
            check(match,"Use the export.folder returned by md_export_project.")
            folder=regular(regular(OUTPUT)/key)
            file=regular(folder/(slug(match.group(1))+".zprj"))
            check(file.stat().st_size<600_000_000 and digest(file)==args['sha256'],"Project size or SHA-256 differs from the supplied export.")
            opt=types.ImportZPRJOption()
            opt.bAppend=False
            opt.bLoadGarment=True
            opt.bLoadAvatar=True
            for prop in ["bLoadDisplaySettings","bLoadRenderProperties","bLoadSceneAndProps","bLoadCustomView"]:
                if hasattr(opt,prop):setattr(opt,prop,False)
            ok=im.ImportZprj(file.as_posix(),opt)
            result=dict(md_result=bool(ok),verified=(p.GetPatternCount()>0 or x.GetAvatarCount()>0))
        elif tool in ("md_import_avatar","md_import_garment"):
            garment=tool=="md_import_garment"
            check((garment and n==0 and sc["used_fabrics"]==0) or (not garment and sc["avatars"]==0),
                  "Use a project without this geometry. Import will not replace a garment or avatar.")
            temp,info=clean_mesh(args["name"],args["units"],garment)
            try:
                opts=types.ImportExportOption()
                opts.bAdd=True
                opts.ImportObjectType=2 if garment else 0
                opts.scale=1.0
                opts.bAutoTranslate=False
                opts.bTrace2DPatternsUVMap=garment
                opts.bAddArrangementPoints=False
                ok=im.ImportOBJ(temp.as_posix(),opts)
                result=dict(mesh=info,md_result=bool(ok))
                live=self.status()
                verified=(live["patterns"]>n if garment else live["avatars"]>sc["avatars"])
                result.update(verified=verified,trace_uv=garment)
                if not verified:
                    result["warning"]="No new editable patterns or avatar confirmed. A 3D-only mesh may exist even when the API returns false. Inspect MD. Do not repeat this import."
            finally:
                try:temp.unlink()
                except OSError: pass
        elif tool=="md_add_panels":
            batch=panels(args['panels'])
            check(n+len(batch)<=512,"Too many panels.")
            names={p.GetPatternPieceName(i) for i in range(n)}
            check(not any(name in names for name,_,_ in batch),"Panel name already exists.")
            made=[]
            for name,points,area in batch:
                i=p.CreatePatternWithPoints(points)
                check(i==n+len(made) and p.GetPatternCount()==i+1,
                      f"Pattern insertion did not match expected append order. {len(made)} confirmed. Inspect md_patterns.")
                p.SetPatternPieceName(i,name)
                made.append(dict(index=i,name=p.GetPatternPieceName(i),area_input_mm2=round(area,4)))
            result=dict(added=made)
        elif tool=="md_sew":
            result=sew(args['pairs'],n)
        elif tool=="md_layout":
            moves=args["moves"]
            check(type(moves)==list and 1<=len(moves)<=64,"Provide 1..64 2D translations.")
            batch=[];seen=set()
            for row in moves:
                check(type(row)==dict and set(row)=={"index","dx_mm","dy_mm"},"Expected index, dx_mm and dy_mm.")
                i=integer(row["index"],0,n-1)
                check(i not in seen,"Duplicate move.")
                seen.add(i)
                dx=number(row["dx_mm"],-3000,3000)
                dy=number(row["dy_mm"],-3000,3000)
                a,b=p.GetPatternPiecePos(i)
                number(a+dx,-7500,7500);number(b+dy,-7500,7500)
                batch.append((i,dx,dy,a,b))
            result["warning"]="MD may remesh the 3D garment after 2D edits. Arrange before final simulation and cache baking."
            result["moves"]=[]
            for i,dx,dy,a,b in batch:
                p.SetPatternPieceMove(i,dx,dy)
                u2,v2=p.GetPatternPiecePos(i)
                check(max(abs(u2-a-dx),abs(v2-b-dy))<0.05,"Unexpected position. Inspect md_patterns before continuing.")
                result["moves"].append(dict(index=i,from_mm=[a,b],to_mm=[u2,v2]))
        elif tool=="md_style":
            rows=args["changes"]
            check(type(rows)==list and 1<=len(rows)<=64,"Provide 1..64 rows.")
            selected=set();selections=[];colors={};names=set()
            for row in rows:
                check(type(row)==dict and set(row)<={"index","name","color"},"Expected index, name, color.")
                i=integer(row["index"],0,n-1)
                check(i not in selected,"Duplicate pattern index.")
                selected.add(i)
                name=row.get("name"); color=row.get("color")
                check(name is not None or color is not None,"Missing name or color.")
                if name is not None:
                    check(isinstance(name,str) and re.fullmatch(r"[\w][\w .-]{0,59}",name) and name not in names,"Invalid or duplicate name.")
                    names.add(name)
                if color is not None:
                    check(isinstance(color,str) and re.fullmatch(r"#[0-9a-fA-F]{6}",color),"Use #RRGGBB.")
                    k=integer(p.GetPatternPieceFabricIndex(i),0,sc["fabrics"]-1)
                    check(k not in colors or colors[k]==color,"Conflicting colors on one fabric.")
                    colors[k]=color
                selections.append((i,name))
            for i in range(n):
                if i in selected: continue
                check(p.GetPatternPieceName(i) not in names,"Name in use.")
                check(p.GetPatternPieceFabricIndex(i) not in colors,"This fabric is shared with unselected panels.")
            for k,color in colors.items():
                rgb=[v/255. for v in bytes.fromhex(color[1:])]
                ok=f.SetFabricPBRMaterialBaseColor(k,0,*rgb,1.0)
                check(ok,"MD did not confirm fabric color assignment.")
            for i,name in selections:
                if name is not None:p.SetPatternPieceName(i,name)
            result=dict(names=[p.GetPatternPieceName(i) for i,_ in selections],
                        fabric_colors={str(k):f.GetFabricPBRMaterialBaseColor(k,0) for k in colors})
        elif tool=="md_particle_distance":
            distance=number(args['mm'],5,50)
            indices=args["indices"]
            check(type(indices)==list and 1<=len(indices)<=64,"Provide 1..64 pattern indices.")
            indices=[integer(i,0,n-1) for i in indices]
            for i in indices:
                p.SetParticleDistanceOfPattern(i,distance)
            result=dict(particle_distance_mm=[p.GetParticleDistanceOfPattern(i) for i in indices])
        elif tool=="md_step":
            check(n>0,"No cloth.")
            steps=integer(args["steps"],1,30)
            check(u.Simulate(steps),"MD simulation failed. Inspect md_status.")
            result=dict(steps=steps)
        else:
            raise ValueError("Unsupported command.")
        self.seq+=1
        result["scene"]=self.status()
        return result

    def tick(self,hw,msg,ident,t):
        if self.busy or not self.timer or ident!=self.timer:
            return
        self.busy=True
        try:
            with os.scandir(self.box) as files:
                first=next((e.name for e in files if e.name.endswith(".req") and IDENT.fullmatch(e.name[:-4])),None)
            if first:
                self.handle(first[:-4])
        except BaseException as e:
            try: send(self.box/'last_error.json',dict(message=str(e)[:500],time=time.time()))
            except BaseException:pass
            if not self.box.exists(): self.stop()
        finally:
            self.busy=False

    def handle(self,uid):
        task=self.box/(uid+".req")
        claim=self.box/(uid+".work")
        response=self.box/(uid+".res")
        try:os.rename(task,claim)
        except (FileNotFoundError,FileExistsError,PermissionError):return
        base=dict(id=uid,session=self.session)
        try:
            try:
                data=read(claim)
                check(data.get("session")==self.session and uid==data.get("id"),"Wrong session.")
                check(read(OWNER).get("session")==self.session,"Newer host active.")
                now=time.time()
                number(data.get("deadline"),now,now+15)
                result=self.dispatch(data["tool"],data["args"])
                send(response,dict(base,ok=True,result=result))
            except BaseException as exc:
                send(response,dict(base,ok=False,error=f"{type(exc).__name__}: {str(exc)[:700]}"))
        finally:
            claim.unlink(missing_ok=True)

def start():
    previous=getattr(builtins,"_local_bridge_md_service",None)
    if previous:
        check(not previous.busy, "MD operation active. Wait before restarting.")
        previous.stop()
    obj=Service()
    builtins._local_bridge_md_service=obj
    obj.start()
    print("Codex MD Bridge",VERSION,"online for",obj.app_version)
    return obj
