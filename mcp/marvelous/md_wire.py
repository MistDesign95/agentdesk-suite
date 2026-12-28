"""File IPC for one local MD session. No sockets and no Python payloads."""
import json, os, re, time, uuid
from pathlib import Path

ROOT = Path(os.environ.get("MD_EXCHANGE") or Path.home() / "Documents" / "LocalBridge" / "md")
if not ROOT.is_absolute(): raise ValueError("MD_EXCHANGE must be absolute.")
STATE = ROOT / "_bridge"
OWNER = STATE / "active.json"
INPUT = ROOT / "inbox"
OUTPUT = ROOT / "exports"
VERSION = "1.1.0"
PROTOCOL = 1
MAX_BYTES = 2_000_000
READS = {"md_status", "md_patterns", "md_fabrics", "md_seams", "md_pattern_lines"}
WRITES = {"md_add_panels", "md_sew", "md_step", "md_import_avatar", "md_import_garment",
          "md_export_project", "md_export_obj", "md_layout", "md_reopen_export", "md_style", "md_particle_distance", "md_snapshot", "md_export_patterns", "md_disconnect"}
IDENT = re.compile(r"[0-9a-f]{32}")
SLUG = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}")
HINT = "In Marvelous Designer, run Plugins > Plugins > Codex MD Bridge once. With several instances, start it in the target instance."

def check(ok, msg):
    if not ok:
        raise ValueError(msg)

def slug(s):
    check(isinstance(s,str) and SLUG.fullmatch(s) and not re.fullmatch(
        r'CON|PRN|AUX|NUL|(?:COM|LPT)[0-9]',s,re.I), "Use a plain file stem (A-Z, a-z, 0-9, _, -).")
    return s

def regular(path):
    check(not (path.lstat().st_file_attributes & 1024) if os.name=="nt" else not path.is_symlink(),
          "Links and reparse points are not allowed.")
    return path

def ensure():
    for folder in (ROOT, STATE, INPUT, OUTPUT):
        folder.mkdir(exist_ok=True,parents=True)
        regular(folder)

def encode(obj):
    return json.dumps(obj, ensure_ascii=False, separators=(",",":"), allow_nan=False).encode("utf-8")

def send(target,obj):
    data=encode(obj)
    check(len(data)<=MAX_BYTES, "Response or request too large. Use a smaller batch.")
    tmp=target.with_name(uuid.uuid4().hex+".tmp")
    try:
        with tmp.open("xb") as f:
            f.write(data)
        for i in range(6):
            try:
                os.replace(tmp,target)
                break
            except PermissionError:
                if i==5: raise
                time.sleep(.006)
    finally:
        tmp.unlink(missing_ok=True)

def read(path):
    regular(path)
    with path.open("rb") as f:
        data=f.read(MAX_BYTES+1)
    check(len(data)<=MAX_BYTES, "IPC file too large.")
    obj=json.loads(data)
    check(type(obj) is dict, "Invalid IPC envelope.")
    return obj

def current():
    try:
        a=read(OWNER)
    except (OSError,ValueError) as e:
        raise RuntimeError("MD bridge offline. "+HINT) from e
    check(a.get("protocol")==PROTOCOL and a.get("running") is True and
          IDENT.fullmatch(str(a.get("session",""))),"No compatible live session. "+HINT)
    return a

def invoke(tool, arguments=None):
    """A deadline is for starting a request. Already claimed edits are never auto-retried."""
    check(tool in (READS|WRITES),"Unknown command.")
    check(type(arguments) is dict or arguments is None, "Expected object.")
    a=current()
    session=a["session"]
    box=regular(STATE/session)
    uid=uuid.uuid4().hex
    req=box/(uid+".req")
    res=box/(uid+".res")
    claim=box/(uid+".work")
    ttl=4 if tool in READS else 12
    started=time.monotonic()
    send(req,dict(id=uid,session=session,deadline=time.time()+ttl,tool=tool,args=arguments or {}))
    try:
        while time.monotonic()-started<145:
            if res.exists():
                try: reply=read(res)
                except PermissionError:
                    time.sleep(.035)
                    continue
                check(reply.get("id")==uid and reply.get("session")==session, "Incorrect reply.")
                if not reply.get("ok"):
                    raise RuntimeError(reply.get("error","MD error"))
                return reply["result"]
            if time.monotonic()-started>ttl+.2 and req.exists():
                try: req.unlink()
                except FileNotFoundError: pass
                else: raise TimeoutError("MD did not claim this request. No edit started. "+HINT)
            if time.monotonic()-started>ttl+1 and not (claim.exists() or res.exists() or req.exists()):
                break
            time.sleep(.035)
        raise TimeoutError(f"MD claimed job {uid}, outcome unknown. Read md_status and inspect exports before retrying.")
    finally:
        for path in (req,res):
            try: path.unlink(missing_ok=True)
            except OSError: pass
