# Register this file in Marvelous Designer's Plug-in Manager or run it from its Python Editor.
def _codex_start_local_md():
    import sys, importlib, builtins
    from pathlib import Path
    import os
    home=Path(os.environ["MD_BRIDGE_DIR"]) if os.environ.get("MD_BRIDGE_DIR") else None
    invoked=globals().get("__file__")
    if invoked and Path(invoked).is_absolute() and Path(invoked).name=="Codex MD Bridge.py":
        home=Path(invoked).parent
    if home is None or not home.is_absolute():
        raise ValueError("Set MD_BRIDGE_DIR to the full path of the plugin folder.")
    if not (home/"md_host.py").is_file():
        raise FileNotFoundError("Missing md_host.py in "+str(home))
    prev=getattr(builtins,"_local_bridge_md_service",None)
    if prev and prev.busy:
        raise RuntimeError("MD request still active, wait before restarting.")
    sys.path.insert(0,str(home))
    old=sys.dont_write_bytecode
    sys.dont_write_bytecode=True
    try:
        for name in ["md_wire","md_geometry","md_host"]:
            old_module=sys.modules.get(name)
            if old_module is not None:
                if Path(getattr(old_module,"__file__","")).parent.resolve()!=home.resolve():
                    if not prev:
                        raise RuntimeError("Plugin module name already in use: "+name)
                    del sys.modules[name]
                else:
                    importlib.reload(old_module)
        import md_host
        md_host.start()
    finally:
        sys.dont_write_bytecode=old
        sys.path.pop(0)

_codex_start_local_md()
