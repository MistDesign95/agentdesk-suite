"""Codex stdio MCP for the local Marvelous Designer user session."""
import sys
from pathlib import Path
from typing import Literal, Any
from mcp.server.fastmcp import FastMCP
from mcp.types import ToolAnnotations
from pydantic import BaseModel, ConfigDict, Field
sys.path.insert(0,str(Path(__file__).resolve().parent))
from md_wire import invoke

mcp=FastMCP("marvelous_designer",log_level="WARNING",instructions=(
    "For local Marvelous Designer. Call md_status first, check the active project and get scene_key. "
    "Pass its latest value for each edit or export, then use the returned scene.scene_key. "
    "Use MD's readback line indices for sewing. Operations are not transactions. Inspect after errors, never retry a timed-out edit blindly. "
    "Use md_walk_seam or md_check_sewing before stitching and md_pattern_audit after export. "
    "OBJ stems refer only to files in the local inbox. Each export gets a fresh subfolder."))
ro=ToolAnnotations(readOnlyHint=True,destructiveHint=False,idempotentHint=True,openWorldHint=False)
edit=ToolAnnotations(readOnlyHint=False,destructiveHint=True,idempotentHint=False,openWorldHint=False)
add=ToolAnnotations(readOnlyHint=False,destructiveHint=False,idempotentHint=False,openWorldHint=False)

class Panel(BaseModel):
    model_config=ConfigDict(extra="forbid")
    name:str=Field(min_length=1,max_length=60)
    points_mm:list[tuple[float,float]]=Field(min_length=3,max_length=160,
        description="Straight perimeter points in MD 2D world coordinates, millimetres. No repeated closure vertex.")

class Move(BaseModel):
    model_config=ConfigDict(extra="forbid")
    index:int
    dx_mm:float
    dy_mm:float

class Style(BaseModel):
    model_config=ConfigDict(extra="forbid")
    index:int
    name:str|None=None
    color:str|None=Field(default=None,description="MD front fabric color as #RRGGBB")

class Seam(BaseModel):
    model_config=ConfigDict(extra="forbid")
    a:tuple[int,int]=Field(description="[pattern index, outline line index] on first panel")
    b:tuple[int,int]=Field(description="[pattern index, outline line index] on second panel")
    forward_a:bool=True
    forward_b:bool=False

@mcp.tool(annotations=ro)
def md_status()->dict[str,Any]:
    """Live round trip to MD. Returns version, PID, scene counts, unsaved flag, scene_key, inbox and export paths."""
    return invoke("md_status")

@mcp.tool(annotations=ro)
def md_patterns(start:int=0,limit:int=32,include_points:bool=False)->dict[str,Any]:
    """Read up to 64 panel names, native areas, fabric and seam indices. Optional outline and 2D location."""
    return invoke("md_patterns",locals())

@mcp.tool(annotations=ro)
def md_pattern_lines(index:int)->dict[str,Any]:
    """Read MD's actual outline line indices, lengths and endpoints for a zero-based pattern index before sewing."""
    return invoke("md_pattern_lines",locals())

@mcp.tool(annotations=ro)
def md_fabrics()->dict[str,Any]:
    """List fabrics in the current project, up to 160 entries."""
    return invoke("md_fabrics")

@mcp.tool(annotations=ro)
def md_seams(start:int=0,limit:int=64)->dict[str,Any]:
    """Read seam group names (up to 256 per page) and connected pattern groups from MD."""
    return invoke("md_seams",locals())

@mcp.tool(annotations=add)
def md_add_panels(scene_key:str,panels:list[Panel])->dict[str,Any]:
    """Append 1..32 non-self-intersecting straight-edged 2D panels in mm. Does not position them around an avatar or sew them."""
    return invoke("md_add_panels",dict(scene_key=scene_key,panels=[v.model_dump(mode='json') for v in panels]))

@mcp.tool(annotations=edit)
def md_sew(scene_key:str,pairs:list[Seam])->dict[str,Any]:
    """Sew 1..128 pairs of complete outline lines on different panels. Check line directions and existing seams before use."""
    return invoke("md_sew",dict(scene_key=scene_key,pairs=[v.model_dump(mode='json') for v in pairs]))

@mcp.tool(annotations=add)
def md_import_avatar(scene_key:str,name:str,units:Literal["mm","cm","m"])->dict[str,Any]:
    """Add a Y-up local OBJ avatar to a scene without avatars. Use a file stem in inbox, positive triangle/quad indices. No materials."""
    return invoke("md_import_avatar",locals())

@mcp.tool(annotations=add)
def md_import_garment(scene_key:str,name:str,units:Literal["mm","cm","m"])->dict[str,Any]:
    """Add a UV-mapped Y-up OBJ as garment to a scene without patterns. Trace 2D panels from UVs. Check verified plus md_patterns, not only md_result. Do not retry on partial import."""
    return invoke("md_import_garment",locals())

@mcp.tool(annotations=edit)
def md_layout(scene_key:str,moves:list[Move])->dict[str,Any]:
    """Translate up to 64 distinct patterns in the 2D workspace by dx_mm, dy_mm (positive Y is up). Can remesh the garment and change vertex order. Use before final simulation or caching."""
    return invoke("md_layout",dict(scene_key=scene_key,moves=[v.model_dump(mode='json') for v in moves]))

@mcp.tool(annotations=edit)
def md_style(scene_key:str,changes:list[Style])->dict[str,Any]:
    """Rename panels and/or set the front color of their existing fabrics. Include every panel sharing a fabric if recoloring."""
    return invoke("md_style",dict(scene_key=scene_key,changes=[v.model_dump(mode='json') for v in changes]))

@mcp.tool(annotations=edit)
def md_particle_distance(scene_key:str,indices:list[int],mm:float)->dict[str,Any]:
    """Set particle distance in mm (5..50) on an explicit list of 1..64 patterns, causing remeshing."""
    return invoke("md_particle_distance",locals())

@mcp.tool(annotations=edit)
def md_step(scene_key:str,steps:int)->dict[str,Any]:
    """Run 1..30 cloth steps with current MD dynamics. Use only after verifying placement. Saves nothing."""
    return invoke("md_step",locals())

@mcp.tool(annotations=edit)
def md_export_project(scene_key:str,name:str)->dict[str,Any]:
    """Save As a fresh native .zprj under exports. MD changes its active project path to the saved copy. Output names are ASCII stems, no extension or directory."""
    return invoke("md_export_project",locals())

@mcp.tool(annotations=edit)
def md_reopen_export(scene_key:str,folder:str,sha256:str)->dict[str,Any]:
    """Reload the avatar and garment of a trusted bridge export into untouched blank Untitled_MD only. Requires export.folder (not a path) and export.sha256."""
    return invoke("md_reopen_export",locals())

@mcp.tool(annotations=add)
def md_export_obj(scene_key:str,name:str,include_avatar:bool=False)->dict[str,Any]:
    """Write thin garment OBJ for DCC interchange at MD scale 1.0 to a new folder. Optional avatar."""
    return invoke("md_export_obj",locals())

@mcp.tool(annotations=add)
def md_export_patterns(scene_key:str,name:str)->dict[str,Any]:
    """Export native MD pattern data as JSON into a new folder."""
    report=invoke("md_export_patterns",locals())
    record=report.get("export",{})
    if record.get("directory"):record.setdefault("folder",Path(record["directory"]).name)
    return report

@mcp.tool(annotations=add)
def md_snapshot(scene_key:str,name:str,view:Literal["front","back","right","three_quarter","2d"])->dict[str,Any]:
    """Export a native 2D window or 3D garment view to a new folder. Does not render a photorealistic material pass."""
    return invoke("md_snapshot",locals())

@mcp.tool(annotations=edit)
def md_disconnect(scene_key:str)->dict[str,Any]:
    """Manually stop only the MD timer. Run Codex MD Bridge in MD again to reconnect. Does not exit MD."""
    return invoke("md_disconnect",locals())

from pattern_tools import register as register_pattern_tools
register_pattern_tools(mcp,ro,invoke)

if __name__=="__main__":
    mcp.run(transport="stdio")
