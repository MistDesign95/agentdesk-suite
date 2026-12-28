"""Design intent, material and seam contracts for pattern preparation. Millimetres."""
from __future__ import annotations
from pathlib import Path
from math import asin,sin,degrees,radians,isfinite
from itertools import accumulate
from pattern_logic import need,real,read_doc,pair_check,rnd,outline

def walk(a_mm,b_mm,mode='unknown',paired_stations=False,**rule):
    """Use paired_stations only where each break is a corresponding registration mark."""
    for p in (a_mm,b_mm):
        need(isinstance(p,list) and 0<len(p)<=256,'两边分别提供 1 至 256 段净长。')
        for x in p:real(x,'净缝段长',.001,50000)
    totals=pair_check(sum(a_mm),sum(b_mm),mode,**rule)
    totals.update(A_marks_mm=list(map(rnd,accumulate(a_mm))),B_marks_mm=list(map(rnd,accumulate(b_mm))))
    if paired_stations:
        need(len(a_mm)==len(b_mm),'逐段对位需要两侧有相同数目的对位区间。')
        need(mode in ('equal','band','gather','pleat'),'吃势需将有余量区段和等长区段分开设目标。')
        factor=1 if mode=='equal' else rule['ratio']
        drift=[y-x*factor for x,y in zip(accumulate(a_mm),accumulate(b_mm))]
        totals.update(mark_residuals_mm=list(map(rnd,drift)))
        tol=rule.get('tol_mm')
        missed=[i+1 for i,(v,x,y) in enumerate(zip(drift,a_mm,b_mm)) if abs(v)>(tol if tol is not None else max(2,.01*min(x,y)))+1e-6]
        if missed:
            totals['status']='REVIEW'
            totals['notes'].append('累计走缝错位，复查对位编号 '+','.join(map(str,missed)))
    if not paired_stations and len(a_mm)+len(b_mm)>2:
        totals['notes'].append('仅比整组净长。需要核对每个剪口时按同一走向分段。')
    return totals

def dart_plan(intake_mm,source_radius_mm,target_radius_mm,shares=None):
    """Flat wedge rotation in apex-centred polar coordinates, not a full bodice generator."""
    old=real(source_radius_mm,'原省口两端至胸高点等半径',1,2000)
    new=real(target_radius_mm,'转省目标半径',1,2000)
    x=real(intake_mm,'原省口弦长',.1,3000)
    need(0<x<2*old,'原省口需小于两倍半径。')
    weights=[1] if shares is None else shares
    need(isinstance(weights,list) and 1<=len(weights)<=8 and all(real(w,'角度份额',.00001,1)>0 for w in weights)
         and abs(sum(weights)-1)<.00001,'所有新省的角度份额需合计为 1。')
    angle=2*asin(x/(2*old))
    return dict(angle_deg=rnd(degrees(angle)),result=[dict(share=w,angle_deg=rnd(degrees(angle*w)),
           chord_mm=rnd(2*new*sin(angle*w/2))) for w in weights],
        basis='在平面纸样上以胸高点为圆心，按等半径弦长计算理想楔角。分省保留总角，各新省共用目标半径。省口宽度随半径变化。',
        next='实际外缘若不等半径，应在纸样上旋转求交。另定省尖回退，合省修顺，走缝并试穿。未修改 MD。',
        sources=[])

def skirt(waist_mm,hip_mm,length_mm,waist_ease_mm,hip_ease_mm,band_height_mm=40,
          kind='gather',ratio=None,pleats=None,depth_mm=None,opening_mm=210,hip_depth_mm=None):
    """2 skirts and 2 waistband faces, left side closure. Stitched net dimensions only."""
    W=real(waist_mm,'腰围',250,2400)+real(waist_ease_mm,'腰松量',0,500)
    H=real(hip_mm,'臀围',250,3000)+real(hip_ease_mm,'臀松量',0,1000)
    L=real(length_mm,'腰头下缘至裙摆长',100,2000)
    B=real(band_height_mm,'腰头净高',10,200)
    opening=real(opening_mm,'裙片侧开口',0,L-1)
    need(opening==0 or opening>=1,'开口小于 1 mm。')
    hipY=None if hip_depth_mm is None else real(hip_depth_mm,'腰头下缘至臀线',1,1000)
    need(hipY is None or hipY<=L,'臀线高度需在本裙片内，短裙独立核对开口。')
    need(kind in ('gather','knife'),'只支持抽褶或单向褶。')
    caution=[]; lines=[]; schedule=None
    if kind=='gather':
        need(ratio is not None and pleats is None and depth_mm is None,'抽褶只需展开倍率。')
        wide=W*real(ratio,'抽褶倍率',1,5)
    else:
        need(ratio is None and type(pleats)==int and 2<=pleats<=80 and pleats%2==0,'单向褶需给全圈偶数褶数和每褶深度，不传倍率。')
        depth=real(depth_mm,'单侧折深',2,250)
        pitch=W/pleats;take=2*depth
        wide=W+take*pleats
        if depth>pitch:caution.append('褶深超过成品褶距，会形成叠层，需改深度或指定重叠方案。')
        # Keep both side seams halfway between pleats, avoiding a pleat straddling a closure.
        for i in range(pleats//2):
            x=pitch/2+(pitch+take)*i
            lines.append([rnd(x),rnd(x+depth),rnd(x+take)])
        schedule=dict(per_face=pleats//2,pitch_mm=rnd(pitch),take_up_per_pleat_mm=rnd(take),
                      local_x_mm=lines,order=['折叠起点','回折线','对合点'],
                      direction='从正面看以各片左端为起点，缝合后沿同一环向。先落内部线，再用 Pleats Fold / Pleats Sewing。')
    if wide<H:caution.append('展开宽度小于臀围加松量，增加展开量或改用有侧展的裙片。')
    if W+2*opening<H:caution.append('腰口连同侧开衩的理论最大周界仍小于目标臀围，无法正常套入。')
    if opening and hipY is None:caution.append('缺腰头下缘到臀线的高度，请验证开口能否越过最宽处。')
    if hipY is not None and opening<hipY and W<H:caution.append('侧开口未到臀线，试穿时检查能否顺利穿脱。')
    need(wide/2<=3500 and wide/2*L<=4_000_000,'超出本机单片创建范围，先把前后片再分片。')
    x=wide/2; y=W/2; gap=60.;panels=[]
    # Seen from the front of each pattern, wearer-left is front +X and back -X.
    for i,n in enumerate(('Skirt_F','Skirt_B','Band_F','Band_B')):
        isband=i>=2;w,h=(y,B) if isband else (x,L)
        left=gap/2 if i%2 else -gap/2-w
        bottom=gap if isband else -L
        pts=[(0,0),(w,0)]
        if not isband and i==0 and opening:pts.append((w,L-opening))
        pts.extend([(w,h),(0,h)])
        if not isband and i==1 and opening:pts.append((0,L-opening))
        points=[[rnd(a+left),rnd(b+bottom)] for a,b in pts]
        outline([tuple(p) for p in points],n)
        panels.append(dict(name=n,points_mm=points))
    base=walk([y],[x],'gather' if kind=='gather' else 'pleat',ratio=wide/W)
    per=(schedule or {}).get('per_face')
    # Never put equal-quarter reference marks through a folded allowance.
    cuts=[.25,.5,.75] if per is None else sorted({int(i*per/4+.5)/per for i in (1,2,3)}-{0.,1.})
    registry=[dict(band_mm=rnd(t*W/2),skirt_mm=rnd(t*wide/2)) for t in cuts]
    join=('前、后裙顶各对同名腰头下边。先合褶，按 registration 依序对位。整段仅一褶时先齐左右端。'
          if per else '前、后裙顶各对同名腰头下边，分别标记中点和四分点。')
    return dict(unit='mm',draft_only=True,kind=kind,band_closed_mm=rnd(W),hip_target_mm=rnd(H),
        spread_mm=rnd(wide),hem_mm=rnd(wide),minimum_expansion_ratio=round(H/W,5),
        opening_mm=opening,closure='穿着者左侧开口贯穿腰头。先接右侧，左侧只缝裙摆至开口止点。闭合时另设拉链或扣合。' if opening else '固定闭合腰头。请验证整个腰口可套入。',
        panels=panels,grain='各片沿 Y 方向标记直纹，此设计采用直裁腰头。只给建议，需在 MD 核对实际布纹。',
        pleat_layout=schedule,waist_check_per_face=base,
        registration=registry,registration_note='从各片左端沿腰线量。单向褶定位点避开折量，居于相邻整褶之间。',
        sewing=[join,('正面看前片右边接后片左边，留出穿着者左侧开口。其余侧缝等长。' if opening else '正面看前片右边接后片左边，两侧等长。'),'腰头上边和裙摆自由。单层腰头示意，无里布、缝份或拉链几何。'],
        warnings=caution,verdict='REVIEW' if caution else 'DRAFT',
        next='返回的 panels 仅供 md_add_panels 另行建片。先读真实边号，补内部折线和开口，摆片、缝合后试坐和跨步。',
        sources=[])
