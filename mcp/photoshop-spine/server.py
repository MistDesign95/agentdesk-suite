"""Local Photoshop / Spine MCP bridge."""
import json
import os
from pathlib import Path
import subprocess
import re
from mcp.server.fastmcp import FastMCP

mcp = FastMCP("Photoshop-Spine local bridge")
SPINE = os.environ.get('SPINE_CLI')
VERSION = os.environ.get('SPINE_VERSION', '4.3.26')
def require_cli():
    if not SPINE or not Path(SPINE).is_absolute() or not Path(SPINE).is_file() or os.environ.get('SPINE_ENABLE_CLI') != '1':
        raise ValueError("Configure SPINE_CLI and explicitly enable SPINE_ENABLE_CLI for local operation.")


SERIALIZER = r'''
function enc(v) {
    if (v === null) return "null";
    if (typeof v === "string") return '"' + v.replace(/\\/g,"\\\\").replace(/"/g,'\\"').replace(/\r/g,"\\r").replace(/\n/g,"\\n").replace(/\t/g,"\\t") + '"';
    if (typeof v === "number" || typeof v === "boolean") return String(v);
    var a = [], k;
    if (v instanceof Array) { for(k=0;k<v.length;k++) a.push(enc(v[k])); return '['+a.join(',')+']'; }
    for(k in v) if(v.hasOwnProperty(k)) a.push(enc(k)+':'+enc(v[k]));
    return '{'+a.join(',')+'}';
}
'''

def photoshop():
    import pythoncom
    import win32com.client
    pythoncom.CoInitialize()
    return win32com.client.Dispatch("Photoshop.Application")

@mcp.tool()
def photoshop_active_document() -> dict:
    """Read the active PSD path, dimensions, and full layer hierarchy."""
    script = SERIALIZER + r'''
    var d=app.activeDocument;
    function walk(c,p) { var a=[]; for(var i=0;i<c.layers.length;i++) {
      var l=c.layers[i], q=p.concat([i]), b=l.bounds;
      var o={name:l.name,path:q,visible:l.visible,opacity:l.opacity,blend:String(l.blendMode),type:l.typename,bounds:[b[0].as('px'),b[1].as('px'),b[2].as('px'),b[3].as('px')]};
      if(l.typename==='LayerSet') o.children=walk(l,q);
      else {try{o.kind=String(l.kind);o.clipped=l.grouped;}catch(e){}}
      a.push(o);
    } return a; }
    enc({name:d.name,path:d.fullName.fsName,width:d.width.as('px'),height:d.height.as('px'),saved:d.saved,layers:walk(d,[])});
    '''
    return json.loads(photoshop().DoJavaScript(script))

@mcp.tool()
def photoshop_documents() -> dict:
    """Read every open PSD's path, dimensions, visibility, and full layer hierarchy."""
    script = SERIALIZER + r'''
    function walk(c,p) { var a=[]; for(var i=0;i<c.layers.length;i++) {
      var l=c.layers[i], q=p.concat([i]), b=l.bounds;
      var o={name:l.name,path:q,visible:l.visible,opacity:l.opacity,blend:String(l.blendMode),type:l.typename,bounds:[b[0].as('px'),b[1].as('px'),b[2].as('px'),b[3].as('px')]};
      if(l.typename==='LayerSet')o.children=walk(l,q);
      else {try{o.kind=String(l.kind);o.clipped=l.grouped;}catch(e){}}
      a.push(o);
    } return a; }
    var a=[];for(var k=0;k<app.documents.length;k++) {var d=app.documents[k];
      a.push({name:d.name,path:d.fullName.fsName,width:d.width.as('px'),height:d.height.as('px'),saved:d.saved,layers:walk(d,[])});
    }enc({active:app.activeDocument.name,documents:a});
    '''
    return json.loads(photoshop().DoJavaScript(script))

@mcp.tool()
def photoshop_export_parts(output_directory: str, parts: list[dict], document_name: str = "") -> dict:
    """Export isolated PSD parts as cropped PNGs from a duplicate; preserve the original document."""
    out = Path(output_directory)
    if not out.is_absolute() or not 1 <= len(parts) <= 1024:
        raise ValueError("Supply a fresh absolute output directory and parts.")
    ids = set()
    for item in parts:
        key = item['id']
        if not re.fullmatch(r'[A-Za-z0-9_-]{1,100}', key) or key.lower() in ids or re.fullmatch(r'CON|PRN|AUX|NUL|(?:COM|LPT)[0-9]', key, re.I):
            raise ValueError("Invalid or duplicate part id.")
        ids.add(key.lower())
    out.mkdir(parents=True, exist_ok=False)
    cfg = json.dumps({"out": str(out), "parts": parts, "document":document_name}, ensure_ascii=True)
    script = SERIALIZER + 'var cfg=' + cfg + ';' + r'''
    var original=app.activeDocument,src=cfg.document?app.documents.getByName(cfg.document):original;
    app.activeDocument=src;
    var work=src.duplicate('__Spine_export__',false), result=[];
    var oldDialogs=app.displayDialogs; app.displayDialogs=DialogModes.NO;
    function hide(c) { for(var i=0;i<c.layers.length;i++) {c.layers[i].visible=false;if(c.layers[i].typename==='LayerSet')hide(c.layers[i]);} }
    function descendants(c,s) { for(var i=0;i<c.layers.length;i++) {c.layers[i].visible=s.layers[i].visible;if(c.layers[i].typename==='LayerSet')descendants(c.layers[i],s.layers[i]);} }
    function showPath(p) { var c=work,s=src,l; for(var i=0;i<p.length;i++) {l=c.layers[p[i]]; l.visible=true; c=l;s=s.layers[p[i]];} if(l.typename==='LayerSet')descendants(l,s); return l; }
    try {
      hide(work);
      for(var i=0;i<cfg.parts.length;i++) {
        var part=cfg.parts[i]; hide(work);
        for(var j=0;j<part.paths.length;j++) showPath(part.paths[j]);
        var tmp=work.duplicate('__Spine_part__',true);
        var bb=tmp.activeLayer.bounds;
        var b=[bb[0].as('px'),bb[1].as('px'),bb[2].as('px'),bb[3].as('px')];
        tmp.trim(TrimType.TRANSPARENT,true,true,true,true);
        var f=new File(cfg.out+'/'+part.id+'.png');
        var opt=new PNGSaveOptions();opt.compression=6;
        tmp.saveAs(f,opt,true,Extension.LOWERCASE);
        result.push({id:part.id,name:part.name,file:f.fsName,bounds:b,width:tmp.width.as('px'),height:tmp.height.as('px')});
        tmp.close(SaveOptions.DONOTSAVECHANGES);
      }
    } finally { work.close(SaveOptions.DONOTSAVECHANGES);app.activeDocument=original;app.displayDialogs=oldDialogs; }
    enc({parts:result,source:src.fullName.fsName});
    '''
    return json.loads(photoshop().DoJavaScript(script))

@mcp.tool()
def spine_cli(arguments: list[str], log_file: str) -> dict:
    """Invoke the installed Spine CLI for import, export, or project inspection."""
    require_cli()
    env = os.environ.copy()
    proc = subprocess.run([SPINE, "-u", VERSION, *arguments], capture_output=True, timeout=180, creationflags=subprocess.CREATE_NO_WINDOW, env=env)
    log = proc.stdout.decode("utf-8", errors="replace") + proc.stderr.decode("utf-8", errors="replace")
    log = re.sub(r'Licensed to:[^\r\n]*','Licensed to: local installation',log)
    log = '\n'.join(line for line in log.splitlines() if '@' not in line)
    with Path(log_file).open('x', encoding='utf8') as f:
        f.write(log)
    return {"returncode":proc.returncode,"log_file":log_file,"log":log[-16000:]}

@mcp.tool()
def spine_open_project(project_file: str) -> dict:
    """Open a saved Spine project in the installed editor using its CLI entry point."""
    require_cli()
    project=Path(project_file)
    if not project.is_file() or project.suffix.lower()!='.spine':raise ValueError('Expected an existing .spine project')
    executable=str(Path(SPINE).with_suffix('.exe'))
    process=subprocess.Popen([executable,'-u',VERSION,str(project)],creationflags=subprocess.CREATE_NO_WINDOW)
    return {'project':str(project),'launcher_pid':process.pid,'launch_requested':True}

if __name__ == "__main__":
    mcp.run(transport="stdio")
