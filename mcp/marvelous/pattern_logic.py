"""Walk sewing lines in mm. No MD state or external packages."""
from __future__ import annotations
import json, math, collections, itertools
from pathlib import Path

VERSION = "1.0.0"
ROLES = {'unspecified':'未指定'}

def need(test, message):
    if not test:
        raise ValueError(message)

def real(value, name, low=-100000, high=100000):
    need(type(value) in (float,int) and math.isfinite(value) and low <= value <= high, f"{name} 要在 {low} 到 {high} 之间，且为有限实数。")
    return float(value)

def rnd(x):
    return round(x,3)

def read_doc(path, size=24_000_000):
    with Path(path).open('rb') as f:
        raw=f.read(size+1)
    need(0<len(raw)<=size, '文件为空或过大。')
    obj=json.loads(raw.decode('utf-8-sig'))
    need(type(obj)==dict,'需要 JSON 对象。')
    return obj

def pair_check(a, b, mode='unknown', *, extra_mm=None, ratio=None, tol_mm=None,
               usable_stretch_pct=None, recovery_ok=None, zone=None):
    """B is measured against A, always on a stitch line; no seam allowances."""
    a=real(a,'A',.001,100000)
    b=real(b,'B',.001,100000)
    need(mode in ('unknown','equal','ease','gather','band','pleat'), '不支持的缝制意图。')
    need(zone is None or isinstance(zone,str) and 0<len(zone)<=180,'请写短的吃势区间说明。')
    # Local digital review policy; never infer couturier allowances from the sewn result.
    tol=max(2.0,min(a,b)*.01) if tol_mm is None else real(tol_mm,'tol_mm',0,100)
    row=dict(A_mm=rnd(a),B_mm=rnd(b),B_minus_A_mm=rnd(b-a),B_over_A=round(b/a,5),mode=mode,
             tolerance_mm=rnd(tol),status='OK',notes=[])
    def review(s):
        row['status']='REVIEW'
        row['notes'].append(s)
    if mode=='unknown':
        row.update(status='UNSPECIFIED',notes=['先标等长、吃势、抽褶、褶裥或罗纹。没有目标时只量长。'])
        return row
    target=a
    if mode=='ease':
        need(extra_mm is not None and ratio is None,'吃势需要指定 B 相对 A 的带符号 extra_mm。')
        target+=real(extra_mm,'extra_mm')
        need(target>0,'吃势目标必须大于零。')
        if not zone:
            review('标明确切吃势区和对位剪口，腋下另走缝。')
        else:
            row['zone']=zone
    elif mode in ('gather','band','pleat'):
        need(extra_mm is None and ratio is not None,'请指定 B 的展开净长 / A 的基准净长 ratio。')
        ratio=real(ratio,'ratio',.01,30)
        need((mode=='band' and ratio<=1) or (mode!='band' and ratio>=1),'抽褶、褶裥把长边放 B，收口把短罗纹放 B。')
        target=a*ratio
        if mode=='band':
            required=max(0,(a/b-1)*100)
            row['required_extension_pct']=rnd(required)
            if usable_stretch_pct is None or recovery_ok is not True:
                review('须实测沿缝方向可用伸长和回弹，再判断能否收口。')
            if usable_stretch_pct is not None and required>real(usable_stretch_pct,'usable_stretch_pct',0,1000)+1e-7:
                review('短边为缝到长边所需的伸长超过实测可用量。')
        if mode=='pleat':
            row['notes'].append('另外校验每组折量、山谷线和折向，长度达标不能代替褶位对齐。')
    else:
        need(extra_mm is None and ratio is None,'等长缝不能另设吃势或比例。')
    err=b-target
    row.update(target_B_mm=rnd(target),residual_mm=rnd(err))
    if abs(err)>tol+1e-6:
        review('净缝长偏离约定。先核对起止点、纸样和配对，不用粒子间距抵消。')
    return row

def ring(g):
    return g[0][:-1]+[row[-1] for row in g[:-1]]+g[-1][:0:-1]+[row[0] for row in g[:0:-1]]

def point(p):
    need(isinstance(p,(list,tuple)) and len(p)==2,'平面点需有两个坐标。')
    return (real(p[0],'x'),real(p[1],'y'))

def length(path):
    return sum(math.dist(a,b) for a,b in zip(path,path[1:]))

def area2(path):
    return sum(a[0]*b[1]-b[0]*a[1] for a,b in zip(path,path[1:]+path[:1]))
def cross(a,b,c):
    return (b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0])
def crosses(a,b,c,d):
    for i in (0,1):
        if max(a[i],b[i])+1e-7<min(c[i],d[i]) or max(c[i],d[i])+1e-7<min(a[i],b[i]):
            return False
    return cross(a,b,c)*cross(a,b,d)<=1e-8 and cross(c,d,a)*cross(c,d,b)<=1e-8

def outline(p,name):
    n=len(p)
    need(3<=n<=4096 and abs(area2(p))>.01, name+' 轮廓退化或超出检查范围。')
    e=list(zip(p,p[1:]+p[:1]))
    # Sweep on X. Shared neighbours may touch but may not double back.
    history=[]
    for lo,hi,i,a,b in sorted((min(a[0],b[0]),max(a[0],b[0]),i,a,b) for i,(a,b) in enumerate(e)):
        need(math.dist(a,b)>1e-5,name+' 含零长边。')
        c=p[(i+2)%n]
        need(abs(cross(a,b,c))>1e-7 or sum((b[t]-a[t])*(c[t]-b[t]) for t in (0,1))>=0,name+' 边界折返。')
        history=[v for v in history if v[0]+1e-7>=lo]
        for _,j,c,d in history:
            if abs(j-i) in (1,n-1):continue
            need(not crosses(a,b,c,d),f'{name} 边界 {i} 和 {j} 相交。')
        history.append((hi,i,a,b))
    return dict(vertices=n,area_mm2=rnd(abs(area2(p))*.5),perimeter_mm=rnd(length(p+[p[0]])),ccw=area2(p)>0)

def along(path,at):
    left=max(0,at)
    for a,b in zip(path,path[1:]):
        d=math.dist(a,b)
        if d>1e-10 and left<d:
            return tuple(x+(y-x)*(left/d) for x,y in zip(a,b))
        left-=d
    return path[-1]

def cutpath(path,start,end):
    """Walk an ordered, closed chain using normalized perimeter distance."""
    L=length(path)
    if end<start:
        return cutpath(path,end,start)[::-1]
    d=0
    p=[along(path,start*L)]
    for a,b in zip(path,path[1:]):
        d+=math.dist(a,b)
        if start*L+1.e-6<d<end*L-1.e-6:p.append(b)
    p.append(along(path,end*L))
    return p

def native_chains(doc, names=None):
    """Read measured intervals only for the tested Straight/Polyline, mm export.
    LengthParam interpretation is empirical. Do not treat LineID as an interval.
    Unsupported paths are withheld from scoring, never silently chorded.
    """
    need(doc.get('Unit')=='mm','只接受原生毫米导出，禁止猜单位或局部缩放。')
    rows=doc['PatternList']; groups=doc['SeamLinePairGroupList']
    need(isinstance(rows,list) and 0<len(rows)<=512 and isinstance(groups,list) and len(groups)<=4096,'原生版片数或缝线组数超出范围。')
    if names is not None:need(len(names)==len(rows),'重命名映射缺片。')
    form=(doc.get('formatVersion'),doc.get('formatMinorVersion'))
    warnings=[]
    if form!=(1,4): warnings.append('未校准的 MD JSON 版本，须比对原生线长。')
    raw=[str(row.get('Name') or 'Panel') for row in rows] if names is None else list(names)
    labels=collections.Counter(raw)
    ids={}; faces={}; chains=[]; coverage=collections.defaultdict(list)
    for i,row in enumerate(rows):
        n=raw[i] if labels[raw[i]]==1 else f'{raw[i]} [{i}]'
        need(row['ID'] not in ids and n not in faces and 0<len(n)<=160,'版片 ID 或命名映射冲突。')
        ids[row['ID']]=n
        notes=dict(index=i,grain_deg=row.get('fGrainlineAngle'),grain_mode=row.get('strGrainlineOrientation'),
                   notches=len(row.get('NotchList',[])),allowances=len(row.get('OuterSeamAllowanceList',[])),
                   internal_lines=len(row.get('InternalLineList',[])),fabric_id=row.get('CurrentFabricUUID'))
        faces[n]=notes
        if row.get('IsClosed') is not True:
            warnings.append(f'{n} 轮廓未闭合或状态未知，跳过测量。')
            continue
        lines=row['ShapeInfo']['LineList']
        need(isinstance(lines,list) and 1<=len(lines)<=4096,'不支持的轮廓边数。')
        kinds={p.get('PointType') for line in lines for p in line['PointList']}
        if not kinds or kinds-{'Straight','Polyline'}:
            warnings.append(f'{n} 含未校准的曲线点，改用原生分段量长。')
            continue
        path=[]; lens=[]; line_ids=[]
        for ln in lines:
            seg=[point([c['Position']['x'],c['Position']['y']]) for c in ln['PointList']]
            need(len(seg)>=2 and (not path or math.dist(path[-1],seg[0])<.03),f'{n} 轮廓段不连续。')
            if not path:path.append(seg[0])
            path+=seg[1:]
            lens.append(length(seg))
            line_ids.append(ln['ID'])
        need(math.dist(path[0],path[-1])<.03,n+' 轮廓首尾未闭合。')
        notes.update(outline(path[:-1],n),points=path[:-1],line_mm=lens,line_ids=line_ids)
        if notes['grain_deg'] is None:warnings.append(n+' 缺失布纹角。')
    pair_count=sum(len(g['PairList']) for g in groups)
    need(pair_count<=8192,'请分批处理大型工程。')
    for i,group in enumerate(groups):
        if not group['PairList']:warnings.append(f'第 {i} 组没有可查的缝线。')
        for j,pair in enumerate(group['PairList']):
            ns=[];paths=[];directions=[];intervals=[];notes=[]
            for key in ('First','Second'):
                side=pair[key]; n=ids.get(side.get('ShapeID'))
                if n is None or 'points' not in faces[n]:
                    notes.append('内线、未支持的缝法或未知轮廓，需用 MD 复量。')
                    continue
                ns.append(n); face=faces[n]; p=face['points']
                prm=side.get('LengthParam',{})
                a=real(prm.get('fStart'),'fStart',-1e-6,1.000001)
                b=real(prm.get('fEnd'),'fEnd',-1e-6,1.000001)
                forward=side.get('Direction')
                if type(forward)!=bool or (b>a)!=forward or abs(b-a)<1.e-8:
                    notes.append('反向跨原点或不明零长区间，需原生复量。')
                    continue
                if side.get('LineID') not in face['line_ids']:
                    notes.append('缝线起始线号无法映射至外轮廓。')
                    continue
                paths.append(cutpath(p+[p[0]],a,b)); intervals.append([a,b])
                directions.append(forward==face['ccw'])
                coverage[n].append((min(a,b),max(a,b),i,j))
            if notes:
                warnings.append(f'缝线 {i}.{j} '+''.join(dict.fromkeys(notes)))
                continue
            if directions[0]==directions[1]:
                notes.append('沿轮廓同向，检查布面、反缝和两端是否相交。')
            chains.append(dict(names=ns,paths=paths,parts=1,group=i,pair=j,intervals=intervals,
                               group_name=str(group.get('Name',''))[:100],notes=notes))
    for n,spans in coverage.items():
        high=-1
        for lo,hi,i,j in sorted(spans):
            if (high-lo)*faces[n]['perimeter_mm']>.25:
                warnings.append(f'{n} 的 {i}.{j} 区间与其他缝线重叠，检查叠缝意图。')
            high=max(high,hi)
    return faces,chains,dict(format=list(form),groups=len(groups),pairs=pair_count,warnings=warnings)

def rolemap(chains,faces,profile):
    need(profile=='generic','Only generic audit is available.')
    for i,c in enumerate(chains):
        c.update(role='unspecified',key=f"{c['group']}.{c['pair']}" if 'group' in c else str(i))

def audit(parsed, profile='generic', overrides=None, drawings=False):
    faces,chains,info=parsed
    rolemap(chains,faces,profile)
    defaults={}
    overrides=overrides or {}
    need(set(overrides)<={c['key'] for c in chains},'存在未匹配的缝线编号，请先读出编号。')
    seams=[]
    for c in chains:
        role,key=c['role'],c['key']
        spec=overrides.get(key, defaults.get(role,{}))
        a,b=c['paths']
        rec=pair_check(length(a),length(b),**spec)
        rec.update(key=key,role=role,label=ROLES[role],panels=c['names'],parts=c['parts'])
        for k in ('group','pair','intervals','group_name'):
            if k in c:rec[k]=c[k]
        if c.get('notes'):
            rec['status']='REVIEW'; rec['notes'].extend(c['notes'])
        if drawings:
            rec['paths']=[[[rnd(x),rnd(y)]for x,y in p] for p in c['paths']]
        seams.append(rec)
    warnings=list(info.get('warnings',[]))
    if not seams:warnings.append('没有可量的接缝，不能判通过。')
    if any(v.get('internal_lines',0) for v in faces.values()):
        warnings.append('本轮只验外轮廓，内线、省量和褶位另验。')
    if any(v.get('allowances',0) for v in faces.values()):
        warnings.append('有额外缝份，核对走缝基准是否仍为净线。')
    stats=dict(collections.Counter(v['status'] for v in seams))
    verdict='REVIEW' if warnings or stats.get('REVIEW') else ('UNSPECIFIED' if stats.get('UNSPECIFIED') else 'OK')
    out=dict(version=VERSION,profile=profile,scope='仅二维接缝与轮廓，不代表试穿或动作通过。',verdict=verdict,
             stats=stats,metadata={k:v for k,v in info.items() if k!='warnings'},warnings=warnings,
             pieces={n:{k:v for k,v in f.items() if k not in ['line_ids','line_mm','points']} for n,f in faces.items()},seams=seams)
    if drawings:
        for n,v in faces.items():
            if 'points' in v:out['pieces'][n]['points']=[[rnd(x),rnd(y)] for x,y in v['points']]
    return out
