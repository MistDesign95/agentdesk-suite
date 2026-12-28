"""Extra read-only FastMCP tools. No changes to the embedded MD host or IPC protocol."""
import re, math, hashlib,json
from typing import Any,Literal
from pydantic import BaseModel,ConfigDict,Field
from md_wire import OUTPUT, INPUT, ROOT, regular, slug, check
from md_geometry import panels
from pattern_section import sections
from pattern_logic import VERSION, audit, native_chains, read_doc, rnd
from pattern_design import skirt, walk, dart_plan

Mode=Literal['unknown','equal','ease','gather','band','pleat']

class Rule(BaseModel):
    model_config=ConfigDict(extra="forbid",allow_inf_nan=False)
    mode:Mode='unknown'
    extra_mm:float|None=Field(None,description="Ease only. Signed B minus A target in mm.")
    ratio:float|None=Field(None,description="B divided by A. Gather/pleat >=1, band <=1.")
    tol_mm:float|None=Field(None,ge=0,le=100,description="Tolerance in mm. Default for this project is max(2 mm, 1% of the shorter run).")
    zone:str|None=Field(None,max_length=180,description="For ease, name the registration marks bounding its distribution.")
    usable_stretch_pct:float|None=Field(None,ge=0,le=1000,description="Extension from rested length. Use a swatch in the actual seam direction.")
    recovery_ok:bool|None=None
class Edge(BaseModel):
    model_config=ConfigDict(extra='forbid',strict=True)
    panel:int=Field(ge=0)
    line:int=Field(ge=0)
    forward:bool

def params(rule):
    return rule.model_dump(exclude_none=True) if rule is not None else {}

def exported(folder,expected_sha256=None):
    # Match the bridge's *entire* export folder. Reconstruct the one permitted filename.
    m=re.fullmatch(r'([A-Za-z0-9][A-Za-z0-9_-]{0,62})_[0-9]{8}_[0-9]{6}_[0-9a-f]{8}',folder)
    check(m,'请传 md_export_patterns 返回的 folder 名称，不接受路径。')
    stem=slug(m[1])
    regular(ROOT);regular(OUTPUT)
    base=regular(OUTPUT/folder)
    check(base.is_dir() and base.resolve().parent==OUTPUT.resolve(),'导出目录无效。')
    file=regular(base/(stem+'.json'))
    check(file.is_file() and file.resolve().parent==base.resolve(),'不是本地纸样文件。')
    with file.open('rb') as f:raw=f.read(24_000_001)
    check(0<len(raw)<=24_000_000,'MD 纸样大小需在 24 MB 内。')
    sha=hashlib.sha256(raw).hexdigest()
    check(expected_sha256 is None or expected_sha256==sha,'纸样哈希与导出记录不同。')
    return json.loads(raw.decode('utf-8-sig')),sha

def outline_review(invoke):
    s=invoke('md_status')['scene']
    rows=[]
    for start in range(0,min(s['patterns'],128),24):
        v=invoke('md_patterns',dict(start=start,limit=24,include_points=False))
        check(s['scene_key']==v['scene']['scene_key'],'工程已变化，请先重读状态。')
        for q in v['patterns']:
            rows.append(dict(index=q['index'],name=q['name'],fabric=q.get('fabric_index'),
                            pd_mm=q.get('particle_distance_mm'),sewing_groups=len(q.get('seam_indices') or [])))
    return dict(scene=s,version=VERSION,scope='live_inventory',verdict='UNMEASURED',
            pieces=rows[:128],truncated=s['patterns']>128,
            next='只读清点不能确定具体缝长、方向、布纹或合体。已有纸样请传导出 folder。新增整边缝合先用 md_check_sewing。')

def check_live(invoke,scene_key,a,b,rule=None,paired_stations=False):
    cache={};used=set()
    def read(seq):
        data=[]
        for e in seq:
            check((e.panel,e.line) not in used,'同一条整边被重复使用，部分缝线请在 MD 分段复查。')
            used.add((e.panel,e.line))
            if e.panel not in cache:
                v=invoke('md_pattern_lines',dict(index=e.panel))
                check(v['scene']['scene_key']==scene_key,'当前工程已变化，请重读 md_status。')
                cache[e.panel]=v['info']
            info=cache[e.panel]
            q=next((p for p in info['lines'] if p['lineIndex']==e.line),None)
            check(q is not None,'找不到实际 MD 线号。')
            data.append(dict(panel=e.panel,line=e.line,forward=e.forward,mm=q['length'],
                start=q['start' if e.forward else 'end'],end=q['end' if e.forward else 'start']))
        return data
    check(1<=len(a)<=64 and 1<=len(b)<=64 and len({e.panel for e in a+b})<=16,'每边 1 至 64 段，合计不多于 16 片。')
    A,B=read(a),read(b)
    check(invoke('md_status')['scene']['scene_key']==scene_key,'测量期间工程有变动。')
    report=walk([v['mm'] for v in A],[v['mm'] for v in B],paired_stations=paired_stations,**params(rule))
    notes=[]
    for row in (A,B):
        for x,y in zip(row,row[1:]):
            if x['panel']!=y['panel']:
                notes.append('跨片接续，另核对两片的连接站位。')
            elif math.hypot(*(x['end'][k]-y['start'][k] for k in ('x','y')))>.1:
                notes.append('同片连续段首尾不相接，请检查线序或 forward。')
    if len(A)==len(B)==1 and A[0]['forward']==B[0]['forward']:
        notes.append('两侧整边同向，核对面向与对位线是否交叉。')
    if len(A)!=len(B) or any(x['panel']==y['panel'] for x,y in zip(A,B)):
        notes.append('本机 md_sew 只接受不同裁片的逐对完整边，1:N 或同片缝需另行处理。')
    if notes:
        report['notes'].extend(dict.fromkeys(notes));report['status']='REVIEW'
    return dict(scope='proposed_full_lines',A=A,B=B,check=report,
        caveat='只读量整边。未检测已占用的局部缝线、三维翻面或试穿，也未执行缝合。')

def register(mcp,ro,invoke):
    @mcp.tool(annotations=ro)
    def md_measure_sections(name:str,units:Literal['mm','cm','m'],heights_mm:list[float],probe_xz_mm:tuple[float,float]|None=None)->dict[str,Any]:
        """Read an existing inbox OBJ stem offline at Y-up world heights in mm. Returns closed-loop contour and taut convex hull girths. Optional interior probe [X,Z] in mm. Check arm merger and anatomical heights manually."""
        regular(ROOT)
        source=regular(regular(INPUT)/(slug(name)+'.obj'))
        check(source.resolve().parent==INPUT.resolve(),'OBJ 必须是本机 inbox 内的常规文件。')
        return sections(source,units,heights_mm,probe_xz_mm)

    @mcp.tool(annotations=ro)
    def md_walk_seam(a_mm:list[float],b_mm:list[float],rule:Rule|None=None,paired_stations:bool=False)->dict[str,Any]:
        """Offline walking of A and B net sewing-line lengths in order. Compare total or matched stations. B is the eased, gathered, pleated or shorter band edge. No unlabelled intent is passed."""
        return walk(a_mm,b_mm,paired_stations=paired_stations,**params(rule))

    @mcp.tool(annotations=ro)
    def md_check_sewing(scene_key:str,a:list[Edge],b:list[Edge],rule:Rule|None=None,paired_stations:bool=False)->dict[str,Any]:
        """Read the proposed full outline lines from live MD before sewing. Each side uses ordered {panel,line,forward} references. Checks continuity and length only, never executes stitches."""
        return check_live(invoke,scene_key,a,b,rule,paired_stations)

    @mcp.tool(annotations=ro)
    def md_pattern_audit(folder:str|None=None,profile:Literal['generic']='generic',
        sha256:str|None=None,rules:dict[str,Rule]|None=None,offset:int=0,limit:int=40)->dict[str,Any]:
        """Without folder, inspect live inventory only. With md_export_patterns export.folder (or basename of export.directory), walk supported outer sewing intervals offline. Optionally verify SHA. Set explicit rules by returned key."""
        if folder is None:
            check(profile=='generic' and not rules and sha256 is None,'指定模板或缝长规则时请提供已有纸样 folder。')
            return outline_review(invoke)
        check(0<=offset<=8192 and 1<=limit<=80,'offset 和 limit 超出范围。')
        doc,digest=exported(folder,sha256)
        summary=audit(native_chains(doc),profile,{k:params(v) for k,v in (rules or {}).items()})
        summary.update(folder=folder,sha256=digest,total=len(summary['seams']),offset=offset)
        summary['seams']=summary['seams'][offset:offset+limit]
        if len(summary['pieces'])>96:
            summary['pieces']=dict(list(summary['pieces'].items())[:96])
            summary['pieces_truncated']=True
        if len(summary['warnings'])>80:
            summary['warning_count']=len(summary['warnings'])
            summary['warnings']=summary['warnings'][:80]
        return summary

    @mcp.tool(annotations=ro)
    def md_skirt_draft(waist_mm:float,hip_mm:float,length_mm:float,waist_ease_mm:float,hip_ease_mm:float,
        band_height_mm:float=40,kind:Literal['gather','knife']='gather',ratio:float|None=None,
        pleats:int|None=None,depth_mm:float|None=None,opening_mm:float=210,hip_depth_mm:float|None=None)->dict[str,Any]:
        """Offline 4-piece net skirt draft. Gather uses ratio, knife uses full even pleat count and depth. Length, side opening and hip depth measured from waistband bottom. Returns validated panels for md_add_panels, not sewn or placed."""
        out=skirt(**locals())
        panels(out['panels'])
        return out

    @mcp.tool(annotations=ro)
    def md_dart_transfer(intake_mm:float,source_radius_mm:float,target_radius_mm:float,shares:list[float]|None=None)->dict[str,Any]:
        """Flat dart rotation at a shaping apex. Equal-radius chord model only. Fractions split the angle, not intake width. The final sewn tip and trued edge still require fitting."""
        return dart_plan(**locals())
