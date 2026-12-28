"""Check actual native readback in addition to JSON comparisons."""
import copy,math
from binary42 import runtime,split,vu,string

def setup_payload(blob,meta):
    spans=meta['spans']
    if not spans:return blob[8:-1]
    # Exclude the export hash, number of clips and first clip name.
    e=spans[0]['start']-len(vu(len(spans)))-len(string(spans[0]['name']))
    return blob[8:e]

def audit_binary(compiled,output,model,actual,strict=True):
    expected=copy.deepcopy(model);after=copy.deepcopy(actual)
    a,b=compiled.read_bytes(),output.read_bytes()
    first,second=runtime(compiled),runtime(output)
    same=setup_payload(a,first)==setup_payload(b,second)
    before=split(a,first,expected);now=split(b,second,after)
    failures=[];err=0;total=0
    if not same and strict:failures.append('setup binary changed')
    for label in before:
        if label not in now:failures.append('Missing clip '+label);continue
        old=expected['animations'][label].get('bones',{})
        new=after['animations'][label].get('bones',{})
        for bone,tracks in old.items():
            for kind,rows in tracks.items():
                if kind=='inherit':continue
                out=new.get(bone,{}).get(kind,[])
                tag=f'{label}/{bone}/{kind}'
                if len(out)!=len(rows):failures.append(tag+' count');continue
                for x,y in zip(rows,out):
                    total+=1
                    if x.keys()!=y.keys():failures.append(tag+' channels');break
                    for key,value in x.items():
                        if value==y[key]:continue
                        if type(value)!=type(y[key]):failures.append(tag+' interpolation');continue
                        xx,yy=(value,y[key]) if isinstance(value,list) else ([value],[y[key]])
                        if len(xx)!=len(yy):failures.append(tag+' dimensions');continue
                        for u,v in zip(xx,yy):
                            if u==v:continue
                            if isinstance(u,str) or not math.isfinite(u) or not math.isfinite(v) or abs(u-v)>1e-5+abs(u)*2e-6:
                                failures.append(tag+' '+key)
                            elif isinstance(u,(int,float)):err=max(err,abs(u-v))
    return {'setupBinaryEqual':same,'keysCompared':total,'maxNumericDelta':err,'fps':second['fps'],
            'durationsSec':{s['name']:s['duration'] for s in second['spans']}}, list(dict.fromkeys(failures))[:15]
