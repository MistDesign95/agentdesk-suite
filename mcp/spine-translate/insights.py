"""Compact, offline answers for the editing CLI. No project writes."""
import math
from author import check, duration, num
from binary42 import dimensions, names

def group_rows(groups,stats,compact):
    """Use the exact order captured by apply(), count final rows once per rule."""
    lookup={(r['clip'],r['bone'],r['track']):r for r in stats['tracks']}
    result=[]
    for index,(clip,kind,bones) in enumerate(groups,1):
        rows=[lookup[clip,b,kind] for b in bones]
        result.append(dict(rule=index,clip=clip,track=kind,bones=len(bones),names=compact(bones),
                           keys=sum(x['keys'] for x in rows),
                           controlValues=sum(x['controlValues'] for x in rows)))
    return result

def summarize(model,plan,bones,kind=None,clip=None):
    """One row per selected bone channel. Extrema are key values, not samples."""
    check(bones,'Specify at least one bone for --summary')
    fps=plan.get('fps',30)
    animations=model.get('animations',{})
    parents={b['name']:b.get('parent') for b in model['bones']}
    check(clip is None or clip in animations,'Unknown clip: '+str(clip))
    check(kind is None or kind in names[:-1],'--summary supports transform channels only')
    for bone in bones:check(bone in parents,'Unknown bone: '+bone)
    result=[]
    for label,animation in animations.items():
        if clip is not None and label!=clip:continue
        length=round(duration(animation)*fps,4)
        for bone in bones:
            for track,rows in animation.get('bones',{}).get(bone,{}).items():
                if track not in names[:-1] or (kind and kind!=track) or not rows:continue
                frames=[round(r.get('time',0)*fps,4) for r in rows]
                bounds={}
                for field in dimensions(track):
                    values=[r.get(field,1 if track.startswith('scale') else 0) for r in rows]
                    def point(i):
                        c=rows[i-1].get('curve') if i else None
                        prev=None if i==0 else ('bezier' if isinstance(c,list) else 'stepped' if c=='stepped' else 'linear')
                        return dict(value=values[i],frame=frames[i],incoming=prev)
                    bounds[field]={'min':point(values.index(min(values))),'max':point(values.index(max(values)))}
                result.append(dict(clip=label,durationFrames=length,bone=bone,parent=parents[bone],
                                   track=track,keys=len(rows),firstFrame=frames[0],lastFrame=frames[-1],
                                   extrema=bounds))
    check(result,'No matching transform tracks')
    return dict(skeleton=plan['name'],fps=fps,tracks=result)

def mesh_stats(items,bone_count):
    """Inspect *generated rig* mesh arrays. Native projects use their own binary checks."""
    meshes=[]
    for skin,slot,name,part in items:
        if part.get('type')!='mesh':continue
        tag='Mesh '+slot+'/'+name+': '
        uv,tri,links=part['uvs'],part['triangles'],part['vertices']
        count=len(uv)//2
        check(count>0 and len(uv)%2==0 and tri and len(tri)%3==0,tag+'incomplete geometry')
        check(all(isinstance(i,int) and 0<=i<count for i in tri),tag+'bad triangle index')
        check(len(links)!=count*2,tag+'missing skin weights')
        offset=0;worst=0.0;used=set()
        for _ in range(count):
            check(offset<len(links),tag+'missing vertex')
            n=links[offset];offset+=1
            check(type(n)==int and n>=1 and offset+n*4<=len(links),tag+'invalid weight array')
            total=0
            for j in range(n):
                index,x,y,w=links[offset:offset+4];offset+=4
                check(type(index)==int and 0<=index<bone_count,tag+'invalid bone')
                check(0<=num(w)<=1 and math.isfinite(num(x)) and math.isfinite(num(y)),tag+'invalid influence')
                used.add(index);total+=w
            worst=max(worst,abs(total-1))
        check(offset==len(links),tag+'extra vertex data')
        check(worst<=.001,tag+'weight sum error '+str(worst))
        meshes.append(dict(skin=skin,slot=slot,name=name,vertices=count,triangles=len(tri)//3,
                           weightedBones=len(used),maxWeightSumError=worst))
    return dict(meshes=len(meshes),vertices=sum(x['vertices'] for x in meshes),
                triangles=sum(x['triangles'] for x in meshes),
                maxWeightSumError=max((x['maxWeightSumError'] for x in meshes),default=None),
                meshDetails=meshes)
