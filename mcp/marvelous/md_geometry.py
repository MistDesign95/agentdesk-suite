"""Shared bounds checks. Only explicit numeric mesh data can reach MD."""
import math, re, uuid
from md_wire import check, slug, INPUT, regular, STATE

def number(x,lo,hi):
    check(type(x) in (float,int) and math.isfinite(x) and lo<=x<=hi, f"Expected a finite number in [{lo},{hi}].")
    return float(x)

def integer(x,lo,hi):
    check(type(x)==int and lo<=x<=hi,f"Expected integer in [{lo},{hi}].")
    return x

def boolean(x):
    check(type(x)==bool,"Expected boolean.")
    return x

def cross(a,b,c):
    return (b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0])

def intersects(a,b,c,d):
    for i in [0,1]:
        if max(a[i],b[i])+1e-6 < min(c[i],d[i]) or max(c[i],d[i])+1e-6 < min(a[i],b[i]):
            return False
    return (cross(a,b,c)*cross(a,b,d)<=1e-6 and cross(c,d,a)*cross(c,d,b)<=1e-6)

def panels(values):
    check(type(values)==list and 1<=len(values)<=32,"Use 1 to 32 panels.")
    seen=set()
    out=[]
    for row in values:
        check(type(row)==dict and set(row)=={"name","points_mm"},"Panel expects name and points_mm.")
        name=row['name']
        check(isinstance(name,str) and re.fullmatch(r"[\w][\w .-]{0,59}",name) and name not in seen,"Invalid/duplicate panel name.")
        seen.add(name)
        xy=row["points_mm"]
        check(type(xy)==list and 3<=len(xy)<=160, "3..160 perimeter points, omit repeated closing point.")
        pts=[]
        for pair in xy:
            check(isinstance(pair,(list,tuple)) and len(pair)==2,"Provide [x_mm,y_mm].")
            pts.append(tuple(number(x,-7500,7500) for x in pair))
        n=len(pts)
        edges=list(zip(pts,pts[1:]+pts[:1]))
        check(all(1<=math.dist(a,b)<=3500 for a,b in edges),"Edge length must be 1..3500 mm.")
        area=abs(sum(a[0]*b[1]-b[0]*a[1] for a,b in edges))*.5
        check(25<=area<=4_000_000, "Outside panel area bounds.")
        for i,(a,b) in enumerate(edges):
            c=pts[(i+2)%n]
            check(abs(cross(a,b,c))>1.e-6 or (b[0]-a[0])*(c[0]-b[0])+(b[1]-a[1])*(c[1]-b[1])>0,
                  "Backtracking edges not allowed.")
            for j in range(i+2,n):
                if i or j<n-1:
                    check(not intersects(a,b,*edges[j]),f"Self-intersection on {name}: {i}, {j}.")
        out.append((name,[(x,y,0) for x,y in pts],area))
    check(sum(a for _,_,a in out)<=12_000_000, "Reduce total panel area.")
    return out

def clean_mesh(name, units, garment):
    """Rebuild a local, plain OBJ with only positive indices and no material files."""
    check(units in ('mm','cm','m'),"Units must be mm, cm or m.")
    factor={'mm':1.0,'cm':10.0,'m':1000.0}[units]
    file=regular(regular(INPUT)/(slug(name)+'.obj'))
    check(file.stat().st_size<=32_000_000,"Use a proxy below 32 MB.")
    verts=[]; tex=[]; uv_ids={}; faces=0; lines=[]
    with file.open('r',encoding='utf-8-sig') as src:
        for raw in src:
            check(len(raw)<=4096,'Long OBJ line.')
            parts=raw.partition('#')[0].split()
            if not parts:continue
            kind,*v=parts
            if kind=='v':
                check(3<=len(v)<=7 and len(verts)<200000,"Use 3D points, 200k vertex limit.")
                pt=tuple(number(float(x)*factor,-10000,10000) for x in v[:3])
                verts.append(pt)
                lines.append('v %.7f %.7f %.7f'%pt)
            elif kind=='vt':
                check(2<=len(v)<=3 and len(tex)<1200000,"UV count/format.")
                uv=tuple(number(float(x),-1000,1000) for x in v[:2])
                if uv not in uv_ids:
                    uv_ids[uv]=len(uv_ids)+1
                    lines.append('vt %.9f %.9f'%uv)
                tex.append(uv_ids[uv])
            elif kind=='f':
                check(len(v) in (3,4) and faces<350000, "Provide triangles or quads, max 350k faces.")
                clean=[]; inds=set()
                for item in v:
                    t=item.split('/')
                    check(1<=len(t)<=3,"Invalid face vertex.")
                    vi=integer(int(t[0]),1,len(verts))
                    inds.add(vi)
                    value=str(vi)
                    if len(t)>1 and t[1]:
                        value+='/'+str(tex[integer(int(t[1]),1,len(tex))-1])
                    elif garment:
                        raise ValueError('Garment OBJ needs UV indices on all faces.')
                    clean.append(value)
                check(len(inds)==len(v),"Repeated vertex in face.")
                faces+=1
                lines.append('f '+' '.join(clean))
            elif kind in ('g','o'):
                lines.append('g '+(re.sub('[^a-zA-Z0-9_-]','_', '_'.join(v))[:50] or "Geo"))
            elif kind not in ('vn','s','mtllib','usemtl'):
                raise ValueError("Unsupported OBJ directive. Export a geometry-only OBJ.")
    check(faces>0 and len(verts)>=3,"No mesh found.")
    span=[round(max(a)-min(a),4) for a in zip(*verts)]
    check(20<=max(span)<=5000, "Check source units. Maximum mesh dimension must be 20..5000 mm.")
    if not garment: check(100<=span[1]<=5000, "Expected Y-up avatar.")
    dest=regular(STATE)/(name+'_'+uuid.uuid4().hex[:10]+'.obj')
    with dest.open('x',encoding='ascii',newline='\n') as out:
        out.write('\n'.join(lines)+'\n')
    return dest, dict(source=name+'.obj',source_units=units,span_mm=span,vertices=len(verts),faces=faces,uv_entries=len(tex),unique_uvs=len(uv_ids))
