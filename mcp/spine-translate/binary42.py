"""Spine 4.2 bone timeline splice. Other blocks are opaque and stay byte-identical."""
import json,struct,subprocess
from pathlib import Path
from collections import OrderedDict

names='rotate translate translatex translatey scale scalex scaley shear shearx sheary inherit'.split()
def dimensions(k):
    return ('x','y') if k in ('translate','scale','shear') else ('value',)
def vu(n):
    if n<0:raise ValueError('negative length')
    return bytes([(n&127)|128])+vu(n>>7) if n>=128 else bytes([n])
def string(s):
    b=s.encode('utf8')
    return vu(len(b)+1)+b
def fl(v):return struct.pack('>f',v)

class Cursor:
    def __init__(self,b,i):self.b=b;self.i=i
    def take(self,n):
        self.i+=n
        if self.i>len(self.b):raise ValueError('Truncated Spine data')
        return self.b[self.i-n:self.i]
    def byte(self):return self.take(1)[0]
    def var(self):
        v=0
        for j in range(5):
            c=self.byte();v|=(c&127)<<(7*j)
            if c<128:return v
        raise ValueError('Invalid length')
    def f(self):return struct.unpack('>f',self.take(4))[0]
    def curve(self,n):
        kind=self.byte()
        if kind==2:return [self.f() for _ in range(4*n)]
        if kind==1:return 'stepped'
        if kind!=0:raise ValueError('Unknown interpolation')
    def skip_slots(self):
        for _ in range(self.var()):
            self.var()
            for _ in range(self.var()):
                k,n=self.byte(),self.var()
                if k==0:
                    for _ in range(n):self.take(4);self.var()
                else:
                    size=[0,4,3,7,6,1][k];self.var()
                    for j in range(n):
                        self.take(4+size)
                        if j:self.curve(size)
    def read_bone(self):
        start=self.i
        k=names[self.byte()];n=self.var();keys=[]
        if k!='inherit':self.var()
        dim=dimensions(k)
        for j in range(n):
            t=self.f()
            if k=='inherit':self.byte();continue
            row={'time':t,**{c:self.f() for c in dim}}
            if j:
                curve=self.curve(len(dim))
                if curve is not None:keys[-1]['curve']=curve
            keys.append(row)
        return k,keys,self.b[start:self.i]

def track(k,keys):
    cols=dimensions(k)
    count=sum(len(cols) for row in keys[:-1] if isinstance(row.get('curve'),list))
    out=[bytes([names.index(k)]),vu(len(keys)),vu(count)]
    for j,row in enumerate(keys):
        out.append(fl(row['time']))
        for col in cols:out.append(fl(row[col]))
        if j:
            c=keys[j-1].get('curve')
            if isinstance(c,list):
                if len(c)!=4*len(cols):raise ValueError('Bad Bezier dimension')
                out.append(b'\2'+b''.join(map(fl,c)))
            else:out.append(b'\1' if c=='stepped' else b'\0')
    return b''.join(out)

def runtime(path):
    proc=subprocess.run(['node',str(Path(__file__).with_name('index42.mjs')),str(path)],capture_output=True,timeout=120)
    if proc.returncode:raise ValueError('Spine Core: '+proc.stderr.decode('utf8','replace')[:800])
    return json.loads(proc.stdout)

def split(b,meta,model):
    """Bind exact float keys to the compact JSON view and index unchanged bytes."""
    result={};bone_names=[x['name'] for x in model['bones']]
    if [x[0] for x in meta['pose']]!=bone_names:raise ValueError('Skeleton bone order mismatch')
    for span in meta['spans']:
        label=span['name'];a=span['start'];z=span['end']
        c=Cursor(b,a);n=c.var();s=c.i;c.skip_slots();h=c.i
        groups=OrderedDict()
        for _ in range(c.var()):
            ix=c.var();group=groups.setdefault(ix,{})
            for _ in range(c.var()):
                kind,rows,raw=c.read_bone()
                if kind in group:raise ValueError('Duplicate bone channel')
                group[kind]=raw
                if kind!='inherit':
                    dest=model['animations'][label]['bones'][bone_names[ix]]
                    if len(dest[kind])!=len(rows):raise ValueError('Key count mismatch')
                    dest[kind]=rows
        if c.i>z:raise ValueError('Invalid Spine animation boundaries')
        result[label]=(n,b[s:h],groups,b[c.i:z],b[a:z])
    return result

def splice(b,meta,model,edits,clones,original=None):
    import copy
    parsed=split(b,meta,copy.deepcopy(original if original is not None else model))
    if parsed:
        a=meta['spans'][0]['start'];first=string(next(iter(parsed)))
        off=a-len(first)-len(vu(len(parsed)))
        if b[off:a]!=vu(len(parsed))+first or meta['spans'][-1]['end']!=len(b):
            raise ValueError('Unexpected animation layout')
    else:
        off=len(b)-1
        if b[-1:]!=b'\0':raise ValueError('Missing animation count')
    labels=list(parsed)+[k for k in model['animations'] if k not in parsed]
    ids={v['name']:j for j,v in enumerate(model['bones'])}
    out=[b[:off],vu(len(labels))]
    for label in labels:
        out.append(string(label))
        base=clones.get(label,label)
        count,slot,groups,tail,raw=parsed.get(base,(0,b'\0',{},b'\0'*7,b''))
        if not edits.get(label) and raw:out.append(raw);continue
        fresh=copy.deepcopy(groups)
        for bone,k in sorted(edits.get(label,[])):
            x=fresh.setdefault(ids[bone],{})
            if k not in x:count+=1
            x[k]=track(k,model['animations'][label]['bones'][bone][k])
        out.extend([vu(count),slot,vu(len(fresh))])
        for ix,x in fresh.items():out.extend([vu(ix),vu(len(x)),*x.values()])
        out.append(tail)
    return b''.join(out)
