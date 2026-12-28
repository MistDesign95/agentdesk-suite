"""Offline translator for the local Spine 4.2 CLI. No changes to the input project."""
import argparse,sys,os,shutil,subprocess,datetime,json,hashlib,re,copy,math
from pathlib import Path
from insights import group_rows, mesh_stats, summarize
from author import check,num,apply,setup,only,duration,safe_relative
import binary42 as binary
VERSION='4.2.43'
TOOL_VERSION='1.2.1'
CLI=os.environ.get('SPINE_CLI')
def read(p):
    def unique(pairs):
        obj={}
        for k,v in pairs:
            check(k not in obj,'Duplicate key: '+k);obj[k]=v
        return obj
    return json.loads(p.read_text(encoding='utf-8-sig'),object_pairs_hook=unique)
def save(p,o,pretty=False):
    p.parent.mkdir(parents=True,exist_ok=True)
    p.write_text(json.dumps(o,ensure_ascii=False,allow_nan=False,indent=2 if pretty else None,separators=None if pretty else (',',':'))+'\n','utf8')
def sha(p):return hashlib.sha256(p.read_bytes()).hexdigest()
def fresh(p):
    p=p.resolve()
    if p.exists():p=p.with_name(p.name+'_'+datetime.datetime.now().strftime('%m%d_%H%M%S_%f'))
    p.mkdir(parents=True,exist_ok=False)
    return p
def native(args,calls,stage):
    check(CLI and Path(CLI).is_absolute() and Path(CLI).is_file(),"Set SPINE_CLI to the Spine executable.")
    calls.append(stage)
    result=subprocess.run([CLI,'-u',VERSION,*map(str,args)],capture_output=True,timeout=360,creationflags=getattr(subprocess,'CREATE_NO_WINDOW',0))
    text=(result.stdout+result.stderr).decode('utf8','replace')
    text='\n'.join(x for x in text.splitlines() if '@' not in x and 'Licensed to' not in x)
    if result.returncode in (0xC0000409,-1073740791):
        raise ValueError('Spine CLI 0xC0000409. Use the authorized local Spine environment. Check guide audit.')
    if result.returncode or 'Complete.' not in text or re.search(r'(?mi)^error|outside hull|^warning:.*missing',text):
        raise ValueError('Spine CLI '+str(result.returncode)+' '+text[-1200:])
    return text
def export(proj,folder,calls,stage):
    folder.mkdir(exist_ok=True,parents=True)
    args=[]
    for suffix,kind in [('.json','json'),('.skel','binary')]:
        cfg=folder.parent/('export-'+kind+'.json')
        save(cfg,{'class':'export-'+kind,'extension':suffix,'nonessential':True,'cleanUp':False,'open':False})
        args+=['-i',proj,'-o',folder,'-e',cfg]
    native(args,calls,stage)
    outputs=list(folder.glob('*.skel'))
    check(len(outputs)==1,'Expected one skeleton, got '+str(len(outputs))+'. Select one skeleton in an independent file.')
    f=outputs[0];return f.with_suffix('.json'),f
def parts(m):
    for skin in m.get('skins',[]):
        for slot,items in skin.get('attachments',{}).items():
            for n,a in items.items():yield skin['name'],slot,n,a
def textures(m,root,folder):
    # Copy only referenced art, never recursively copy an arbitrary images path.
    copied={};missing=[]
    for _,_,n,a in parts(m):
        if a.get('type','region') not in ('region','mesh','linkedmesh'):continue
        base=a.get('path',a.get('name',n));seq=a.get('sequence')
        paths=[base] if not seq else [base+str(j+seq.get('start',1)).zfill(seq.get('digits',0)) for j in range(seq['count'])]
        for key in paths:
            key=safe_relative(key);check(root.resolve() in (root/key).resolve().parents,'Unexpected image path')
            for suffix in ('.png','.jpg','.jpeg','.webp','.bmp'):
                f=root/(str(key)+suffix)
                if f.is_file():
                    rel=f.relative_to(root);dest=folder/rel
                    if rel not in copied:
                        dest.parent.mkdir(exist_ok=True,parents=True)
                        digest=sha(f);shutil.copyfile(f,dest)
                        check(sha(dest)==digest,'Image copy mismatch: '+str(rel))
                        copied[rel]=digest
                    break
            else:missing.append(str(key))
    return {'copied':len(copied),'missing':sorted(set(missing)),
            'sha256':{p.as_posix():v for p,v in copied.items()}}
def pack_names(labels):
    result=[];i=0
    while i<len(labels):
        n=labels[i];mt=re.match(r'^(.*?)(\d+)$',n);j=i+1
        if mt:
            while j<len(labels) and labels[j]==mt[1]+str(int(mt[2])+j-i).zfill(len(mt[2])):j+=1
        if j-i>2:result.append(n+'..'+labels[j-1][len(mt[1]):]);i=j
        else:result.append(n);i+=1
    return ' '.join(result)
def overview(m,plan,assets,pose,folder):
    bones=m['bones'];slots=m.get('slots',[]);fps=plan['fps'];clips=m.get('animations',{})
    lines=['# '+plan['name'],f"{fps:g} fps | {len(bones)} bones | {len(slots)} slots | {len(clips)} clips | {assets['copied']} images",
           'Edit edit.ai.json only. Frames start at 0. Rotations are local degrees.',
           '用稀疏关键姿势和 Spine 可编辑贝塞尔手柄控制节奏，避免逐帧烘焙。新写 keys 默认 smooth。',
           'show edit.ai.json BONE --summary | guide edit | build edit.ai.json -o NEW_DIR',
           '## Clips']
    for label,clip in clips.items():
        v=clip.get('bones',{})
        lines.append(f"- {label} | {duration(clip)*fps:.2f} frames | {sum(len(t) for t in v.values())} bone tracks | {', '.join(clip.keys())}")
    if assets['missing']:lines.append('Missing images: '+', '.join(assets['missing'][:15]))
    lines.append('## Bone chains (parent > children in order)')
    children={}
    for b in bones:children.setdefault(b.get('parent'),[]).append(b['name'])
    paths=[]
    for b in bones:
        p=b.get('parent')
        if p is not None and len(children[p])==1:continue
        a=[b['name']]
        while len(children.get(a[-1],[]))==1:
            z=children[a[-1]][0];check(z not in a,'Bone cycle');a.append(z)
        lines.append('- '+(p or '/')+' > '+pack_names(a));paths.append([p,a])
    lines.append('## Slots (back to front) and mesh vertex counts')
    refs={};summary=[]
    for skin,s,n,a in parts(m):
        v=len(a.get('uvs',[]))//2
        if v:refs[s]=max(v,refs.get(s,0))
        summary.append([skin,s,n,a.get('path',n),a.get('type','region'),v])
    lines.append(' '.join(s['name']+(':'+str(refs[s['name']]) if s['name'] in refs else '') for s in slots))
    extra={key:len(m[key]) for key in ('ik','physics','transform','path','events') if m.get(key)}
    if extra:lines.append('Other data: '+str(extra))
    (folder/'overview.md').write_text('\n'.join(lines)+'\n','utf8')
    save(folder/'data'/'map.json',dict(chains=paths,pose=pose,slots=slots,parts=summary,tracks={n:{b:{k:len(rows) for k,rows in t.items()} for b,t in a.get('bones',{}).items()} for n,a in clips.items()}))
def decode(file,dest=None,images=None):
    folder=fresh(Path(dest) if dest else file.with_name(file.stem+'_AI'))
    data=folder/'data';data.mkdir()
    isproj=file.suffix.lower()=='.spine'
    source=sha(file);calls=[]
    if isproj:
        jf,sf=export(file,data/'export',calls,'export')
        m=read(jf);name=jf.stem;meta=binary.runtime(sf)
        binary.split(sf.read_bytes(),meta,m);save(data/'runtime.json',meta)
        shutil.copyfile(file,data/'source.spine')
        fps=meta['fps'] or 30
    else:
        check(file.suffix.lower()=='.json','Expected .spine or original import JSON')
        m=read(file);name=file.stem;meta={'pose':[]};fps=m.get('skeleton',{}).get('fps',30)
    check(source==sha(file),'Source changed during export')
    check(m.get('bones') and m.get('skeleton',{}).get('spine','4.2.').startswith('4.2.'),'Expected Spine 4.2 JSON')
    root=Path(images) if images else file.parent/(m['skeleton'].get('images') or '')
    assets=textures(m,root,folder/'images')
    save(data/'base.json',m)
    manifest=dict(mode='native' if isproj else 'json',name=name,source=str(file),sha256=source,assets=assets)
    manifest.update(toolVersion=TOOL_VERSION,cliStarts=len(calls),cliStages=calls)
    manifest['checks']={str(p.relative_to(data)):sha(p) for p in data.rglob('*') if p.is_file()}
    save(data/'manifest.json',manifest)
    plan={'name':name,'fps':fps,'base':'data/base.json','clip':next(iter(m.get('animations',{})),''),'edits':[]}
    save(folder/'edit.ai.json',plan,True);overview(m,plan,assets,meta['pose'],folder)
    print('AI:',folder/'edit.ai.json')
    print('Spine CLI starts (read):',len(calls),'| fps:',fps,'| images verified:',assets['copied']);print('Summary:',folder/'overview.md')
    print('Base bytes:',file.stat().st_size,'| summary + edit:',sum((folder/f).stat().st_size for f in ('overview.md','edit.ai.json')))
    if assets['missing']:print('Missing art:',assets['missing'][:12])
    return folder
def collect(p,groups=None):
    plan=read(p);only(plan,'name fps base clip clips edits rig images')
    name=plan['name'];check(bool(re.fullmatch(r'[^\\/:*?"<>|\x00-\x1f]+',name)) and name[-1] not in ' .','Invalid skeleton name')
    root=p.parent;images=root/plan.get('images','images');native_data=None
    check(('rig' in plan)!=('base' in plan),'Use either base or rig')
    if 'rig' in plan:m=setup(plan['rig'],images,num(plan.get('fps',30)))
    else:
        base=(root/plan['base']).resolve();data=base.parent;manifest=data/'manifest.json'
        m=read(base)
        if manifest.exists() and base.name=='base.json':
            info=read(manifest)
            for f,z in info['checks'].items():check(sha(data/safe_relative(f))==z,'Changed base file: '+f)
            if info['mode']=='native':
                check(name==info['name'],'Keep the source skeleton name')
                native_data=(data,read(data/'runtime.json'),info)
        elif 'images' not in plan:images=base.parent/(m.get('skeleton',{}).get('images') or '')
    check(m.get('bones') and m.get('skeleton',{}).get('spine','4.2.').startswith('4.2.'),'Spine 4.2 base required')
    changes,clones=apply(m,plan,groups)
    return plan,m,images,native_data,changes,clones
def show(p,args):
    plan,m,*_=collect(p);fps=plan.get('fps',30)
    if getattr(args,'summary',False):
        print(json.dumps(summarize(m,plan,args.bone,args.track,args.clip),ensure_ascii=False,separators=(',',':')))
        return
    if not args.bone:
        print('Bones:',pack_names([b['name'] for b in m['bones']]))
        for n,a in m.get('animations',{}).items():print(n,round(duration(a)*fps,3),'frames')
        return
    clip=args.clip or plan.get('clip')
    if clip:check(clip in m.get('animations',{}),'Unknown clip: '+clip)
    for b in args.bone:
        setup_bone=next((z for z in m['bones'] if z['name']==b),None)
        check(setup_bone,'Unknown bone: '+b)
        print(json.dumps(setup_bone,ensure_ascii=False))
        tracks=m.get('animations',{}).get(clip,{}).get('bones',{}).get(b,{})
        if args.track:check(args.track in tracks,'No '+args.track+' for '+b)
        for k,rows in tracks.items():
            if args.track and args.track!=k:continue
            if k=='inherit' or args.raw:print(k,json.dumps(rows,ensure_ascii=False));continue
            v=[[round(r.get('time',0)*fps,4),*[round(r.get(c,1 if k.startswith('scale') else 0),5) for c in binary.dimensions(k)]] for r in rows]
            print(k,len(rows),'keys',json.dumps(v,separators=(',',':')))
def normalized(m):
    d=copy.deepcopy(m)
    for k in ('hash','images','audio'):d.get('skeleton',{}).pop(k,None)
    return d
def verify(base,after,target,changes,clones):
    a,b=normalized(base or {}),normalized(after)
    changed=[]
    for k in (set(a)|set(b) if base is not None else ()):
        if k!='animations' and a.get(k)!=b.get(k):changed.append(k)
    if set(after.get('animations',{}))!=set(target.get('animations',{})):changed.append('clip list')
    for n,clip in target.get('animations',{}).items():
        aa=copy.deepcopy((base or {}).get('animations',{}).get(clones.get(n,n),{}))
        bb=copy.deepcopy(after.get('animations',{}).get(n,{}))
        for bone,k in changes.get(n,()):
            r=bb.get('bones',{}).get(bone,{}).get(k,[])
            q=clip['bones'][bone][k]
            if len(r)!=len(q):changed.append(f'key count {n}/{bone}/{k}')
            else:
                for i,(x,y) in enumerate(zip(r,q)):
                    # Even JSON/rig builds must retain the authored Bezier handles in Spine.
                    if i+1<len(q) and isinstance(y.get('curve'),list):
                        handles=x.get('curve')
                        if not isinstance(handles,list) or len(handles)!=4*len(binary.dimensions(k)):
                            changed.append(f'missing Bezier handles {n}/{bone}/{k} key {i}');break
                    if any(abs(x.get(c,1 if c!='time' and k.startswith('scale') else 0)-y[c])>(.00015 if c=='time' else .011) for c in ('time',*binary.dimensions(k))):
                        changed.append(f'value {n}/{bone}/{k}');break
            for tree in (aa,bb):
                tracks=tree.get('bones',{}).get(bone,{})
                tracks.pop(k,None)
                if not tracks:tree.get('bones',{}).pop(bone,None)
                if not tree.get('bones'):tree.pop('bones',None)
        if base is not None and aa!=bb:changed.append('other tracks: '+n)
    return changed
def edit_stats(model,changes):
    """Count final selected tracks once per clip, even after overlapping edits."""
    rows=[]
    for clip in sorted(changes):
        for name,kind in sorted(changes[clip]):
            keys=model['animations'][clip]['bones'][name][kind]
            controls=sum(len(x['curve'])//2 for x in keys[:-1] if isinstance(x.get('curve'),list))
            rows.append(dict(clip=clip,bone=name,track=kind,keys=len(keys),controlValues=controls))
    bones=sorted({r['bone'] for r in rows})
    return dict(editedBones=len(bones),editedTracks=len(rows),editedKeys=sum(r['keys'] for r in rows),
                editedControlValues=sum(r['controlValues'] for r in rows),boneNames=bones,tracks=rows)

def asset_audit(folder,assets,previous=None):
    hashes=assets['sha256']
    failed=[k for k,h in hashes.items() if not (folder/k).is_file() or sha(folder/k)!=h]
    return dict(imagesVerified=len(hashes)-len(failed),imageHashMismatches=failed,
                sameImagesAsRead=None if previous is None else previous==hashes)

def describe_edits(m,changes,groups):
    stats=edit_stats(m,changes)
    stats['rules']=group_rows(groups,stats,pack_names)
    return stats

def preview(p):
    groups=[]
    plan,m,images,raw,changes,clones=collect(p,groups)
    stats=describe_edits(m,changes,groups)
    info=dict(previewOnly=True,cliStarts=0,skeleton=plan['name'],fps=plan.get('fps',30),copies=clones,
              **{k:v for k,v in stats.items() if k not in ('boneNames','tracks')})
    if 'rig' in plan:info.update(mesh_stats(parts(m),len(m['bones'])))
    return info

def brief(a):
    # One machine-readable line. Full per-track details stay on disk.
    obj={k:v for k,v in a.items() if k not in ('tracks','boneNames','cliStages','meshDetails')}
    if len(json.dumps(obj.get('rules',[]),ensure_ascii=False))>800:
        obj['ruleCount']=len(obj.pop('rules'))
    print(json.dumps(obj,ensure_ascii=False,separators=(',',':')))

def build(p,dest=None,json_only=False):
    groups=[]
    plan,m,images,raw,changes,clones=collect(p,groups)
    calls=[];name=plan['name']
    out=fresh(Path(dest) if dest else p.parent/(name+'_build'))
    print('Output:',out,flush=True)
    imgrel='./images/'
    if raw:
        data,meta,info=raw
        imgrel=meta.get('images') or './'
        # Native blocks include their own image directory. Reject paths outside this output.
        if Path(imgrel).anchor or '..' in Path(imgrel).parts:
            imgrel='./images/'
    assets=textures(m,images,out/safe_relative(imgrel))
    check(not assets['missing'],'Missing images: '+str(assets['missing'][:10]))
    m.setdefault('skeleton',{})['images']=imgrel
    proj=out/(name+'.spine')
    audit=dict(toolVersion=TOOL_VERSION,mode='native' if raw else ('rig' if 'rig' in plan else 'json'),
               skeleton=name,images=assets['copied'],bones=len(m['bones']),slots=len(m.get('slots',[])),
               clips=list(m.get('animations',{})),**describe_edits(m,changes,groups))
    if raw:
        check(not json_only,'Native base uses .skel, no lossy JSON re-import')
        src=data/'export'/(name+'.skel')
        file=out/(name+'.skel')
        original=read(data/'base.json')
        payload=binary.splice(src.read_bytes(),meta,m,changes,clones,original)
        prev=meta.get('images')
        if prev and prev!=imgrel:
            cursor=binary.Cursor(payload,8)
            cursor.take(cursor.var()-1);cursor.take(20);check(cursor.byte()==1,'Missing image header');cursor.take(4)
            at=cursor.i;check(payload[at:].startswith(binary.string(prev)),'Bad image header')
            payload=payload[:at]+binary.string(imgrel)+payload[at+len(binary.string(prev)):]
        file.write_bytes(payload)
        test=binary.runtime(file)
        check([s['name'] for s in test['spans']]==list(m['animations']),'Invalid binary output')
        if not changes and not plan.get('clips') and (not prev or prev==imgrel):
            shutil.copyfile(data/'source.spine',proj)
            check(sha(proj)==info['sha256'],'Project copy mismatch')
            audit['exactProjectCopy']=True
    else:
        file=out/(name+'.json')
        save(file,m)
        if json_only:print(file);return out
    if not proj.exists():native(['-i',file,'-o',proj,'-r',name],calls,'import')
    check(proj.is_file() and proj.stat().st_size,'No native project')
    jf,sf=export(proj,out/'audit'/'readback',calls,'readback')
    actual=read(jf)
    source_manifest=(p.parent/plan['base']).resolve().parent/'manifest.json' if 'base' in plan else None
    previous=None
    if source_manifest and source_manifest.is_file() and Path(plan['base']).name=='base.json':
        origin=info if raw else read(source_manifest)
        previous=origin.get('assets',{}).get('sha256')
        audit['readCliStarts']=origin.get('cliStarts')
    audit.update(asset_audit(out/safe_relative(imgrel),assets,previous))
    audit.update(cliStarts=len(calls),cliStages=calls,otherTracksJsonEqual=None,
                 fps=actual.get('skeleton',{}).get('fps',30),
                 durationsSec={n:duration(a) for n,a in actual.get('animations',{}).items()})
    if raw:
        problems=verify(read(data/'export'/(name+'.json')),actual,m,changes,clones)
    else:
        check([b['name'] for b in actual['bones']]==[b['name'] for b in m['bones']],'Skeleton order changed')
        check(set(actual.get('animations',{}))==set(m.get('animations',{})),'Missing clips')
        check([(s['name'],s['bone']) for s in actual.get('slots',[])]==[(s['name'],s['bone']) for s in m.get('slots',[])],'Slot binding changed')
        check(sorted((s,n) for _,s,n,_ in parts(m))==sorted((s,n) for _,s,n,_ in parts(actual)),'Attachment list changed')
        problems=verify(None,actual,m,changes,{})
        if 'rig' in plan:
            try:
                ref=mesh_stats(parts(m),len(m['bones']))
                got=mesh_stats(parts(actual),len(actual['bones']))
                def counts(stats):
                    return sorted((v['skin'],v['slot'],v['name'],v['vertices'],v['triangles']) for v in stats['meshDetails'])
                if counts(ref)!=counts(got):problems.append('Mesh vertex or triangle count changed')
                audit.update(got)
            except (KeyError,ValueError,TypeError) as ex:
                problems.append('Mesh readback: '+str(ex))
    if raw:
        from audit42 import audit_binary
        audit['otherTracksJsonEqual']=not any(s.startswith('other tracks:') or s=='clip list' for s in problems)
        extra,diffs=audit_binary(file,sf,m,actual)
        problems.extend(diffs);audit.update(extra)
    if audit['imageHashMismatches']:problems.append('Image SHA256 mismatch')
    audit.update(differences=problems,projectHash=sha(proj),readback=True)
    audit['pass']=not problems
    save(out/'audit'/'report.json',audit,True)
    check(not problems,'Native differences, inspect audit/report.json: '+str(problems[:10]))
    print('Verified:',proj);print('Evidence:',out/'audit'/'report.json');brief(audit)
    return out
def guide(topic):
    # Keep command examples, task boundaries and evidence definitions in one place.
    doc=Path(__file__).with_name('README.md').read_text(encoding='utf-8-sig')
    title={'quick':'快速调用','edit':'已有工程','rig':'从零绑定','audit':'读懂报告'}[topic]
    section=doc.split('\n## '+title+'\n',1)
    check(len(section)==2,'Guide section missing: '+title)
    print(section[1].split('\n## ',1)[0].strip())

def main():
    ap=argparse.ArgumentParser(description='Spine 4.2.43 | 单骨架工程。默认只读输入，新目录交付，已有目录自动另存。',
        epilog='先用 guide 查例子。guide / plan / show 不调用 Spine。内置回读通过后按任务检查命中与画面。')
    ap.add_argument('--version',action='version',version='spine-translate '+TOOL_VERSION)
    sub=ap.add_subparsers(required=True,dest='command')
    g=sub.add_parser('guide',help='查常用命令、编辑规则、绑定例子或验收范围')
    g.add_argument('topic',nargs='?',choices=['quick','edit','rig','audit'],default='quick')
    for command,desc in [('read','读取 .spine 或原始导入 JSON，生成 overview.md 与 edit.ai.json'),
                         ('show','按骨骼查键。--summary 跨动作查极值、帧、入段插值'),
                         ('plan','离线预查规则命中和网格统计。不会生成或回读工程'),
                         ('build','从编辑文件构建新工程、复制贴图并通过 Spine CLI 回读')]:
        parser=sub.add_parser(command,help=desc,description=desc)
        parser.add_argument('file',type=Path,help='单骨架 .spine 或原始 JSON' if command=='read' else '编辑文件 edit.ai.json')
        if command in ('read','build'):parser.add_argument('-o','--out',help='新输出目录。若已存在，自动加时间戳')
        if command=='read':parser.add_argument('--images',help='指定输入图片目录')
        if command=='build':parser.add_argument('--json-only',action='store_true',help='仅原始 JSON 或新绑定，跳过导入及回读')
        if command=='show':
            parser.add_argument('bone',nargs='*',help='一个或多个精确骨名，放在选项前')
            parser.add_argument('--clip',help='动作名。--summary 默认跨所有动作，普通模式默认用编辑文件的 clip')
            parser.add_argument('--track',help='变换轨道，如 rotate、translate、scale')
            fmt=parser.add_mutually_exclusive_group()
            fmt.add_argument('--summary',action='store_true',help='每轨的最大和最小键值、所在帧、入段插值和完整动作时长。并列取首个键')
            fmt.add_argument('--raw',action='store_true',help='显示秒、原始键值、贝塞尔控制点')
    a=ap.parse_args()
    if a.command=='guide':return guide(a.topic)
    p=a.file.resolve(strict=True)
    if a.command=='read':decode(p,a.out,a.images)
    elif a.command=='show':show(p,a)
    elif a.command=='plan':print(json.dumps(preview(p),ensure_ascii=False,separators=(',',':')))
    else:build(p,a.out,a.json_only)

if __name__=='__main__':
    try:main()
    except Exception as ex:
        topic='rig' if any(s in str(ex).lower() for s in ('grid','mesh','bind','png','pivot')) else 'edit'
        if 'Spine CLI' in str(ex) or 'readback' in str(ex) or 'audit/' in str(ex):topic='audit'
        print('ERROR:',type(ex).__name__,str(ex),file=sys.stderr)
        print('Help: translate.py guide '+topic+' | translate.py --help',file=sys.stderr)
        sys.exit(1)
