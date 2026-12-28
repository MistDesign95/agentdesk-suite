"""dcc-kit/c4d/run.py - send a kit script (or your own copy of one) to Cinema 4D with parameters.

  python run.py <script> [-p key=value ...] [--params JSON|file.json] [--out result.json]
                [--timeout 120] [--undo] [--raw] [--dry]

  <script>   a kit name (inventory, readback) or a path to a .py
  -p k=v     one parameter; v is parsed as JSON when it can be (numbers, true, ["a","b"]), else kept as text
  --params   all parameters at once, inline JSON or a .json file (-p values override it)
  --out      also save the parsed result to this file
  --undo     wrap the run in one undo step (use when your script CHANGES the scene)
  --raw      print the whole MCP reply instead of the parsed result
  --dry      print the final code that would be sent, send nothing

The script receives a dict PARAMS. Lines '# kit:include <file>' are replaced with that file from this folder,
so a copied script keeps working as long as it is run through this runner.
The script reports by printing one line 'KIT_RESULT <json>' (kit_result() in _scan.py does it).
Exit codes: 0 ok | 1 the script raised or reported ok=false | 2 C4D/MCP unreachable | 4 usage.
"""
import argparse, importlib.util, json, pathlib, re, sys

HERE = pathlib.Path(__file__).resolve().parent
CLIENT = HERE.parent.parent / "cinema4d" / "call.py" 


def load_client():
    spec = importlib.util.spec_from_file_location("c4d_mcp_call", CLIENT)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def resolve(script):
    p = pathlib.Path(script)
    if p.suffix != ".py" and not p.exists():
        p = HERE / (script + ".py")
    if not p.exists():
        sys.exit(f"[dcc-kit] script not found: {script}")
    return p


def inline(code, base, seen=None):
    seen = seen or set()

    def rep(m):
        name = m.group(1).strip()
        f = (base / name) if (base / name).exists() else (HERE / name)
        if f in seen:
            return ""
        seen.add(f)
        return inline(f.read_text(encoding="utf-8"), f.parent, seen)

    return re.sub(r"^#\s*kit:include\s+(\S+)\s*$", rep, code, flags=re.M)


def coerce(v):
    try:
        return json.loads(v)
    except Exception:
        return v


def main():
    ap = argparse.ArgumentParser(add_help=True)
    ap.add_argument("script")
    ap.add_argument("-p", "--param", action="append", default=[])
    ap.add_argument("--params")
    ap.add_argument("--out")
    ap.add_argument("--timeout", type=int, default=120)
    ap.add_argument("--undo", action="store_true")
    ap.add_argument("--raw", action="store_true")
    ap.add_argument("--dry", action="store_true")
    a = ap.parse_args()

    params = {}
    if a.params:
        src = pathlib.Path(a.params)
        params = json.loads(src.read_text(encoding="utf-8") if src.exists() else a.params)
    for kv in a.param:
        if "=" not in kv:
            print(f"[dcc-kit] -p needs key=value, got: {kv}", file=sys.stderr)
            return 4
        k, v = kv.split("=", 1)
        params[k] = coerce(v)

    path = resolve(a.script)
    body = inline(path.read_text(encoding="utf-8"), path.parent)
    code = "import json as _kit_json\nPARAMS = _kit_json.loads(%r)\n" % json.dumps(params, ensure_ascii=False) + body
    if a.dry:
        print(code)
        return 0

    try:
        client = load_client()
        reply = client.post({"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                             "params": {"name": "exec_python",
                                        "arguments": {"code": code, "timeout_seconds": a.timeout, "undo": a.undo}}})
    except Exception as e:  # connection refused, token missing, timeout
        print(json.dumps({"ok": False, "stage": "connect", "error": str(e)}, ensure_ascii=False))
        return 2

    if a.raw:
        print(json.dumps(reply, ensure_ascii=False, indent=2))
        return 0
    res = reply.get("result", {}) if isinstance(reply, dict) else {}
    st = res.get("structuredContent") or {}
    stdout = st.get("stdout", "") if isinstance(st, dict) else ""
    found = None
    for line in stdout.splitlines():
        if line.startswith("KIT_RESULT "):
            found = line[len("KIT_RESULT "):]
    if found is not None:
        out = json.loads(found)
        rest = "\n".join(l for l in stdout.splitlines() if not l.startswith("KIT_RESULT "))
        if rest.strip():
            out.setdefault("stdout", rest[-4000:])
    else:
        out = {"ok": not res.get("isError") and "error" not in st, "stdout": stdout[-8000:]}
        for k in ("error", "traceback", "warnings"):
            if isinstance(st, dict) and st.get(k):
                out[k] = st[k]
        if res.get("isError") and not st:
            out["error"] = res.get("content")
    if a.out:
        pathlib.Path(a.out).parent.mkdir(parents=True, exist_ok=True)
        pathlib.Path(a.out).write_text(json.dumps(out, ensure_ascii=False, indent=1), encoding="utf-8")
    print(json.dumps(out, ensure_ascii=False, indent=1))
    return 0 if out.get("ok", True) else 1


if __name__ == "__main__":
    sys.exit(main())
