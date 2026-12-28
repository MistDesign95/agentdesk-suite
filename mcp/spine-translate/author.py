"""Declarative frame edits, and a small flat-art setup in PSD pixels."""
import math,fnmatch,copy,struct
from collections import defaultdict
from pathlib import Path
from binary42 import names,dimensions
def check(ok,msg):
    if not ok:raise ValueError(msg)
def only(m,keys):
    check(isinstance(m,dict),'Expected an object')
    unknown=set(m)-set(keys.split())
    check(not unknown,'Unknown fields: '+str(sorted(unknown)))
def num(x):
    check(type(x) in (int,float) and math.isfinite(x),'Expected a finite number: '+str(x))
    return x
def safe_relative(p):
    path=Path(p)
    check(str(p) and not path.anchor and '..' not in path.parts and ':' not in str(p),'Only relative asset names inside images: '+str(p))
    return path
def duration(x):
    if isinstance(x,dict):return max([x.get('time',0) if type(x.get('time')) in (float,int) else 0]+[duration(v) for v in x.values() if isinstance(v,(list,dict))])
    if isinstance(x,list) and x and isinstance(x[0],dict):return max(map(duration,x))
    return 0

def curve_keys(src,kind,fps,ease):
    dim=dimensions(kind);dest=[]
    check(ease in ('linear','smooth','stepped'),'ease must be linear, smooth or stepped')
    for a in src:
        check(len(a)==1+len(dim),'Wrong key dimension for '+kind)
        t=num(a[0])/fps
        check(t>=0 and (not dest or t>dest[-1]['time']+1e-7),'Key frames must increase and be nonnegative')
        v={'time':t,**{k:num(n) for k,n in zip(dim,a[1:])}}
        if dest and ease!='linear':
            p=dest[-1];s=p['time'];dt=(t-s)/3
            p['curve']='stepped' if ease=='stepped' else [n for k in dim for n in (s+dt,p[k],t-dt,v[k])]
        dest.append(v)
    check(dest,'No keys')
    return dest

def apply(m,plan,groups=None):
    fps=num(plan.get('fps',30));check(0<fps<=1000,'Bad fps')
    clips=m.setdefault('animations',{})
    bones=[r['name'] for r in m['bones']]
    changed=defaultdict(set);clones={}
    for item in plan.get('clips',[]):
        only(item,'name copy')
        n=item['name'];check(isinstance(n,str) and n.strip() and n not in clips,'Duplicate or empty clip: '+str(n))
        if 'copy' in item:
            base=item['copy'];check(base in clips and base not in clones,'Unknown original clip: '+base)
            clones[n]=base;clips[n]=copy.deepcopy(clips[base])
        else:clips[n]={'bones':{}}
    for edit in plan.get('edits',[]):
        only(edit,'clip bone track keys ease gain offset delay stagger falloff')
        clip=edit.get('clip',plan.get('clip'))
        check(clip in clips,'Unknown clip: '+str(clip))
        which=edit['bone'];pats=which if isinstance(which,list) else [which]
        selected=[]
        for pat in pats:
            found=[pat] if pat in bones else [b for b in bones if fnmatch.fnmatchcase(b,pat)]
            check(found,'Unknown bone: '+pat)
            selected.extend(found)
        check(selected and len(selected)==len(set(selected)),'Empty or repeated bones')
        k=edit.get('track','rotate')
        check(k in names[:-1],'Unknown bone channel: '+k)
        check('keys' in edit or 'ease' not in edit,'ease requires keys')
        check(set(edit)&{'keys','gain','offset','delay','stagger','falloff'},'Empty edit')
        if groups is not None:groups.append((clip,k,selected))
        gain=num(edit.get('gain',1));off=num(edit.get('offset',0));fall=num(edit.get('falloff',1))
        if 'keys' in edit:values=curve_keys(edit['keys'],k,fps,edit.get('ease','smooth'))
        for i,b in enumerate(selected):
            tracks=clips[clip].setdefault('bones',{}).setdefault(b,{})
            rows=copy.deepcopy(values) if 'keys' in edit else tracks.get(k)
            check(rows,'No existing '+b+'.'+k+' to modify')
            delta=(num(edit.get('delay',0))+i*num(edit.get('stagger',0)))/fps
            check(rows[0].get('time',0)+delta>=-1e-7,'Delay would put a key before frame 0')
            pivot=1 if k.startswith('scale') else 0
            def val(z):return num((z-pivot)*gain*(fall**i)+pivot+off)
            for row in rows:
                row['time']=max(0,row.get('time',0)+delta)
                for q in dimensions(k):row[q]=val(row.get(q,pivot))
                c=row.get('curve')
                if isinstance(c,list):row['curve']=[z+delta if j%2==0 else val(z) for j,z in enumerate(c)]
            tracks[k]=rows;changed[clip].add((b,k))
    for c in plan.get('clips',[]):check('copy' in c or changed[c['name']],'New clip has no tracks')
    return changed,clones

def setup(r,root,fps):
    only(r,'bones parts origin')
    x0,y0=r.get('origin',[0,0])
    m=dict(skeleton=dict(spine='4.2.43',images='./images/',fps=fps),bones=[],slots=[],skins=[dict(name='default',attachments={})],animations={})
    idx={};pose={}
    def xy(x,y):return complex(x-x0,y0-y)
    def local(p,b):
        z,a=pose[b]
        return (p-z)/a
    for n,parent,x,y,tx,ty in r['bones']:
        check(n and n not in idx and ((not idx and parent is None) or parent in idx),'Bad bone order or name: '+str(n))
        p=xy(x,y);u=xy(tx,ty)-p
        check(abs(u)>.0001,'Zero length: '+n)
        q=local(p,parent) if parent else p
        a=u/abs(u);d=a/pose[parent][1] if parent else a
        bone=dict(name=n,x=q.real,y=q.imag,length=abs(u),rotation=math.degrees(math.atan2(d.imag,d.real)))
        if parent:bone['parent']=parent
        idx[n]=len(idx);pose[n]=(p,a);m['bones'].append(bone)
    for part in r['parts']:
        only(part,'name image at bind grid')
        n=part['name'];path=part.get('image',n)
        file=root/safe_relative(path+'.png')
        with file.open('rb') as fp:head=fp.read(24)
        check(head[:8]==b'\x89PNG\r\n\x1a\n','Expected PNG: '+str(file))
        w,h=struct.unpack('>II',head[16:24])
        x,y=part['at'];bb=part['bind'];bb=[bb] if isinstance(bb,str) else bb
        check(bb and all(k in idx for k in bb),'Unknown bind: '+str(bb))
        b=bb[0];a=dict(width=w,height=h,path=path)
        check(n not in m['skins'][0]['attachments'],'Duplicate part '+n)
        if len(bb)==1:
            q=local(xy(x+w/2,y+h/2),b);d=pose[b][1]
            a.update(x=q.real,y=q.imag,rotation=-math.degrees(math.atan2(d.imag,d.real)))
        else:
            nx,ny=part.get('grid',[8,8]);check(all(type(i)==int and 1<=i<=96 for i in (nx,ny)),'Grid range 1..96')
            bound=[(i,0) for i in range(nx)]+[(nx,j) for j in range(ny)]+[(i,ny) for i in range(nx,0,-1)]+[(0,j) for j in range(ny,0,-1)]
            uv=bound+[(i,j) for j in range(1,ny) for i in range(1,nx)]
            ix=dict(zip(uv,range(len(uv))));t=[];verts=[]
            for j in range(ny):
                for i in range(nx):
                    l,r,u,v=ix[i,j],ix[i+1,j],ix[i,j+1],ix[i+1,j+1]
                    t.extend([l,r,v,l,v,u])
            centers=[pose[k][0] for k in bb]
            for i,j in uv:
                p=xy(x+i*w/nx,y+j*h/ny)
                choices=[]
                for k,(a0,a1) in enumerate(zip(centers,centers[1:])):
                    check(a0!=a1,'Coincident bind pivots')
                    s=min(1,max(0,((p-a0)/(a1-a0)).real))
                    choices.append((abs(p-(a0+(a1-a0)*s)),k,s))
                _,k,s=min(choices)
                links=[(bn,wt) for bn,wt in [(bb[k],1-s),(bb[k+1],s)] if wt>1e-7]
                verts.append(len(links))
                for bn,wt in links:
                    q=local(p,bn);verts.extend([idx[bn],q.real,q.imag,wt])
            hlen=len(bound)
            a.update(type='mesh',uvs=[c for i,j in uv for c in (i/nx,j/ny)],vertices=verts,triangles=t,hull=hlen,
                     edges=[c for j in range(hlen) for c in (2*j,2*((j+1)%hlen))])
        m['slots'].append(dict(name=n,bone=b,attachment=n))
        m['skins'][0]['attachments'][n]={n:a}
    return m
