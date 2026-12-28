"""Y-up OBJ cross-section measurements at caller-specified stations. Pure geometry, mm."""
from pathlib import Path
import math,collections
from pattern_logic import need,real,length,cross,area2,rnd

def mesh(path,units):
    need(units in ('mm','cm','m'),'单位需明确为 mm、cm 或 m。')
    factor={'mm':1,'cm':10,'m':1000}[units]
    path=Path(path)
    need(path.is_file() and 0<path.stat().st_size<=36_000_000,'仅支持 36 MB 内的 OBJ。')
    v=[]; tri=[]
    with path.open(encoding='utf-8-sig',errors='replace') as f:
        for line in f:
            part=line.split('#',1)[0].split()
            if not part:continue
            if part[0]=='v':
                need(4<=len(part)<=8 and len(v)<200000,'需要三维点，最多 20 万。')
                v.append(tuple(real(float(x)*factor,'顶点',-200000,200000) for x in part[1:4]))
            elif part[0]=='f':
                ids=[int(q.split('/')[0])-1 for q in part[1:]]
                need(len(ids) in (3,4) and 0<=min(ids) and max(ids)<len(v) and len(set(ids))==len(ids),'需顶点先行、正索引三角或四边面 OBJ。')
                tri.append(tuple(ids[:3]))
                if len(ids)==4:tri.append((ids[0],ids[2],ids[3]))
                need(len(tri)<=400000,'三角化后最多 40 万面。')
    need(v and tri,'缺顶点或面。')
    return v,tri

def hull(points):
    p=sorted(set(points))
    def half(v):
        out=[]
        for x in v:
            while len(out)>=2 and cross(out[-2],out[-1],x)<=1e-7:out.pop()
            out.append(x)
        return out
    return half(p)[:-1]+half(p[::-1])[:-1]

def inside(p,a):
    count=0
    for u,w in zip(p,p[1:]+p[:1]):
        if (u[1]>a[1])!=(w[1]>a[1]):
            count+=int(a[0]<u[0]+(a[1]-u[1])*(w[0]-u[0])/(w[1]-u[1]))
    return bool(count%2)

def cut(points,tri,height,xz=None,include=False):
    # Always sample just to the +Y side of a vertex. Join by mesh edge IDs, not by proximity.
    y=height
    if any(abs(p[1]-height)<1e-7 for p in points):y+=1e-5
    links=collections.defaultdict(list);cuts={}
    for a,b,c in tri:
        if min(points[a][1],points[b][1],points[c][1])>y or max(points[a][1],points[b][1],points[c][1])<=y:continue
        hit=[]
        for i,j in ((a,b),(b,c),(c,a)):
            A,B=points[i],points[j]
            if (A[1]>y)==(B[1]>y):continue
            key=(min(i,j),max(i,j))
            t=(y-A[1])/(B[1]-A[1])
            cuts[key]=tuple(A[k]+(B[k]-A[k])*t for k in (0,2))
            hit.append(key)
        if len(hit)==2:
            a,b=hit;links[a].append(b);links[b].append(a)
    left=set(links);rings=[];open_count=0
    while left:
        start=next(iter(left))
        queue=[start]; component=set()
        while queue:
            k=queue.pop()
            if k in component:continue
            component.add(k);queue.extend(links[k])
        left-=component
        if any(len(links[k])!=2 for k in component) or len(component)<3:
            open_count+=1;continue
        k=min(component);prev=None;polygon=[]
        while len(polygon)<len(component):
            polygon.append(cuts[k])
            u,w=links[k]
            prev,k=k,u if u!=prev else w
        if abs(area2(polygon))>1e-6:rings.append(polygon)
    rings.sort(key=lambda p:(-abs(area2(p)),min(p)))
    out=dict(y_mm=rnd(height),closed=len(rings),open_or_branched=open_count,loops=[],selected=None,notes=[])
    for i,p in enumerate(rings[:32]):
        h=hull(p)
        if len(h)<3:continue
        contour=length(p+[p[0]]); tape=length(h+[h[0]])
        x,z=zip(*p)
        record=dict(id=i,section_mm=rnd(contour),taut_hull_mm=rnd(tape),
                    width_mm=rnd(max(x)-min(x)),depth_mm=rnd(max(z)-min(z)),
                    box_xz_mm=list(map(rnd,[min(x),min(z),max(x),max(z)])))
        if xz is not None:record['contains_probe']=inside(p,xz)
        if include:record.update(path=[[rnd(u),rnd(w)]for u,w in p],hull=[[rnd(u),rnd(w)]for u,w in h])
        out['loops'].append(record)
    candidates=[r['id'] for r in out['loops'] if xz is None or r['contains_probe']]
    if len(candidates)==1 and len(rings)<=32 and open_count==0:out['selected']=candidates[0]
    else:out['notes'].append('存在开口、分叉或无法唯一确定目标环。换一个截高或指定环内 XZ 点后复核。')
    if len(rings)>32:out['notes'].append('截面超过 32 个闭环，已截断。')
    if open_count>0:out['notes'].append('开边服装或分离接缝需先检查拓扑，未自动焊点或补洞。')
    return out

def sections(path,units,heights_mm,probe_xz_mm=None,include=False):
    need(isinstance(heights_mm,list) and 1<=len(heights_mm)<=32,'一次指定 1 至 32 个世界 Y 高度。')
    if probe_xz_mm is not None:
        need(len(probe_xz_mm)==2,'请指定截面内部的 [X,Z]。')
        for x in probe_xz_mm:real(x,'定位点')
    v,f=mesh(path,units)
    need(len(f)*len(heights_mm)<=5_000_000,'请分批量取。')
    Y=[a[1] for a in v]
    rows=[]
    for h in heights_mm:
        y=real(h,'截面高度',min(Y),max(Y))
        rows.append(cut(v,f,y,probe_xz_mm,include))
    # A torso can become one closed loop with both upper arms. Do not auto-select the
    # larger of two nearby contours across a width discontinuity.
    selected=[(s,s['loops'][s['selected']]['width_mm']) for s in rows if s['selected'] is not None]
    for s,w in selected:
        if any(0<abs(t['y_mm']-s['y_mm'])<=80 and w>1.32*other for t,other in selected):
            s['selected']=None
            s['notes'].append('邻近轮廓宽度突变，可能合入手臂、附件或剪影变化，暂停选环。')
    return dict(vertices=len(v),triangles=len(f),up='Y',unit='mm',y_range_mm=[rnd(min(Y)),rnd(max(Y))],
        height_mm=rnd(max(Y)-min(Y)),probe_xz_mm=probe_xz_mm,stations=rows,
        basis='section_mm 沿三角网格截线走长，taut_hull_mm 为该截线的凸包周长，近似绷紧量带。'
              '所选高度仅为世界 Y 截面。请核实解剖标志，若手臂或附件并入同一环则改姿势或手量。数据不会自动写入成衣规格。')
