"""Fixed, versioned Cinema 4D Python host script injected via MCP `exec_python`.

Design rules (v0.3.0):
- Operates on offscreen `LoadDocument` + `KillDocument` whenever `filePath` is provided,
  so user foreground documents, unsaved drafts, and window focus are never disturbed.
- Uses bijective, percent-escaped structural IDs (`obj:A%2FB#0`, `obj:A#0/B#0`) that cannot
  collide even when object names contain `/`, `#`, or `[1]`, and stay 100% invariant on reload.
- Preserves full CCurve animation data: interpolation, left/right tangents, NBIT_CKEY_* flags,
  and exact rational sub-frame BaseTime (`fractions.Fraction`).
- Detects Standard/Redshift/custom Node Materials via `maxon.Id` (fail-closed on probe errors).
- Reads/writes Camera f-stop via `1201` (`CAMERAOBJECT_FNUMBER_VALUE`), sets `1200` to Custom.
- Preserves multi-Take insertion order (`InsertAfter`) and follows Take override pitfalls (#34, #45).
"""

from __future__ import annotations

HOST_SCRIPT = r'''
import fractions
import json
import math
import os
import traceback

import c4d

try:
    import maxon
except Exception:
    maxon = None


def _norm_path(p):
    return os.path.normcase(os.path.abspath(str(p)))


def _esc_seg(name):
    return str(name).replace("%", "%25").replace("/", "%2F").replace("#", "%23")


def _round_num(v, digits=6):
    if isinstance(v, bool):
        return v
    if isinstance(v, (int, float)):
        if not math.isfinite(v):
            return 0.0
        r = round(float(v), digits)
        return 0.0 if r == 0.0 else r
    return v


def _vec_list(v, to_deg=False):
    vals = [float(v.x), float(v.y), float(v.z)]
    if to_deg:
        vals = [math.degrees(x) for x in vals]
    return [_round_num(x) for x in vals]


def _serialize_val(v):
    if v is None or isinstance(v, (bool, int, str)):
        return v
    if isinstance(v, float):
        return _round_num(v)
    if isinstance(v, c4d.Vector):
        return [_round_num(v.x), _round_num(v.y), _round_num(v.z)]
    if isinstance(v, c4d.BaseTime):
        return _round_num(v.Get())
    return None


def _descid_to_str(did):
    parts = []
    for i in range(did.GetDepth()):
        parts.append(str(did[i].id))
    return ".".join(parts)


def _str_to_descid(spec, target=None):
    parts = [int(x) for x in str(spec).split(".") if x != ""]
    if not parts:
        raise ValueError("Empty DescID: " + str(spec))
    if parts[0] == c4d.ID_USERDATA and len(parts) >= 2 and target is not None:
        for did, _bc in target.GetUserDataContainer():
            if did.GetDepth() >= 2 and did[0].id == c4d.ID_USERDATA and did[1].id == parts[1]:
                if len(parts) == 2:
                    return did
                if len(parts) == 3:
                    return c4d.DescID(did[0], did[1], c4d.DescLevel(parts[2], c4d.DTYPE_REAL, 0))
    if len(parts) == 1:
        return c4d.DescID(c4d.DescLevel(parts[0]))
    if len(parts) == 2:
        p0, p1 = parts
        if p0 in (
            c4d.ID_BASEOBJECT_REL_POSITION,
            c4d.ID_BASEOBJECT_REL_ROTATION,
            c4d.ID_BASEOBJECT_REL_SCALE,
        ) and p1 in (c4d.VECTOR_X, c4d.VECTOR_Y, c4d.VECTOR_Z):
            return c4d.DescID(
                c4d.DescLevel(p0, c4d.DTYPE_VECTOR, 0),
                c4d.DescLevel(p1, c4d.DTYPE_REAL, 0),
            )
        return c4d.DescID(c4d.DescLevel(p0), c4d.DescLevel(p1))
    return c4d.DescID(*[c4d.DescLevel(p) for p in parts])


def _safe_get_param(node, spec):
    try:
        did = _str_to_descid(spec, node)
        val = node.GetParameter(did, c4d.DESCFLAGS_GET_NONE)
        if val is not None:
            return val
    except Exception:
        pass
    try:
        parts = [int(x) for x in str(spec).split(".")]
        if len(parts) == 1:
            return node[parts[0]]
    except Exception:
        pass
    return None


def _safe_set_param(node, spec, value, value_type=None):
    # Camera f-stop value (1201) requires setting preset dropdown (1200) to Custom (0) first
    if node.GetType() == c4d.Ocamera and str(spec) == "1201":
        try:
            node.SetParameter(c4d.DescID(c4d.DescLevel(1200)), 0, c4d.DESCFLAGS_SET_NONE)
        except Exception:
            pass
    did = _str_to_descid(spec, node)
    v = value
    if value_type == "rgb" or (isinstance(value, list) and len(value) == 3):
        v = c4d.Vector(float(value[0]), float(value[1]), float(value[2]))
    elif value_type == "bool":
        v = bool(value)
    elif value_type == "int":
        v = int(value)
    elif value_type == "float":
        v = float(value)
    ok = node.SetParameter(did, v, c4d.DESCFLAGS_SET_NONE)
    if not ok:
        parts = [int(x) for x in str(spec).split(".")]
        if len(parts) == 1:
            node[parts[0]] = v
            ok = True
    if not ok:
        raise ValueError("Failed to set parameter " + str(spec))


def _make_basetime(frame, fps):
    """Build exact rational BaseTime preserving sub-frames (e.g. 0.125 at 30fps -> 1/240)."""
    fps_int = int(round(float(fps)))
    f = float(frame)
    if abs(f - round(f)) < 1e-7:
        return c4d.BaseTime(int(round(f)), fps_int)
    frac = fractions.Fraction(str(round(f, 6))).limit_denominator(10000)
    return c4d.BaseTime(frac.numerator, frac.denominator * fps_int)


TRACK_ALIASES = {
    "903.1000": ("position.x", False),
    "903.1001": ("position.y", False),
    "903.1002": ("position.z", False),
    "904.1000": ("rotation.h", True),
    "904.1001": ("rotation.p", True),
    "904.1002": ("rotation.b", True),
    "905.1000": ("scale.x", False),
    "905.1001": ("scale.y", False),
    "905.1002": ("scale.z", False),
    "901": ("editorMode", False),
    "902": ("renderMode", False),
    "500": ("focalLength", False),
    "90001": ("brightness", False),
}

CAMERA_PARAMS = [
    ("focalLength", "500", "float"),
    ("aperture", "1006", "float"),
    ("filmOffsetX", "1118", "float"),
    ("filmOffsetY", "1119", "float"),
    ("fstop", "1201", "float"),
    ("focusDistance", "1010", "float"),
]

LIGHT_PARAMS = [
    ("color", "90000", "rgb"),
    ("brightness", "90001", "float"),
    ("lightType", "90002", "int"),
    ("areaSizeX", "100010", "float"),
    ("areaSizeY", "100011", "float"),
]

DRIVER_TAG_RULES = {
    getattr(c4d, "Tprotection", 5629): ("protection-tag", "all"),
    getattr(c4d, "Ttargetexpression", 5676): ("target-tag", "rotation"),
    getattr(c4d, "Taligntospline", 5699): ("align-to-spline", "pos_rot"),
    1019364: ("constraint-tag", "all"),
    getattr(c4d, "Texpresso", 1001149): ("xpresso-tag", "warn"),
    getattr(c4d, "Tpython", 1022749): ("python-tag", "warn"),
}

INTERP_TO_STR = {
    c4d.CINTERPOLATION_SPLINE: "spline",
    c4d.CINTERPOLATION_LINEAR: "linear",
    c4d.CINTERPOLATION_STEP: "step",
}

STR_TO_INTERP = {v: k for k, v in INTERP_TO_STR.items()}

KNOWN_NODE_SPACES = [
    "net.maxon.nodespace.standard",
    "com.redshift3d.redshift4c4d.class.nodespace",
    "net.maxon.neutron.nodespace",
]


def _classify_unsupported(type_id, kind, renderer_cfg, node_space=None):
    ns_low = (node_space or "").lower()
    for key, sig in renderer_cfg.get("unsupported", {}).items():
        if kind == "engine" and type_id in sig.get("engineIds", []):
            return key
        if kind == "material":
            if type_id in sig.get("materialTypeIds", []):
                return key
            for hint in sig.get("nodeSpaceHints", []):
                if hint and hint in ns_low:
                    return key
        if kind == "tag" and type_id in sig.get("tagTypeIds", []):
            return key
        if kind == "videopost" and type_id in sig.get("videopostTypeIds", []):
            return key
    return None


def _get_material_nodespace(mat, renderer_cfg):
    """Detect node-based materials reliably; fail-closed if node probing errors."""
    if not hasattr(mat, "GetNodeMaterialReference"):
        return None
    try:
        nm = mat.GetNodeMaterialReference()
        if nm is None:
            return None
        candidates = list(KNOWN_NODE_SPACES)
        if hasattr(c4d, "GetActiveNodeSpaceId"):
            try:
                act = c4d.GetActiveNodeSpaceId()
                act_s = str(act)
                if act_s and act_s not in candidates:
                    candidates.append(act_s)
            except Exception:
                pass
        for sig in renderer_cfg.get("unsupported", {}).values():
            for h in sig.get("nodeSpaceHints", []):
                if h and "." in h and h not in candidates:
                    candidates.append(h)
        failures = []
        for sp in candidates:
            sid = maxon.Id(sp) if maxon is not None else sp
            try:
                if nm.HasSpace(sid):
                    return sp
            except Exception:
                failures.append(sp)
        return "probe-error:" + ",".join(failures) if failures else None
    except Exception as ex:
        return "probe-error:" + type(ex).__name__


def _read_track(tr, fps, track_block=None):
    did_str = _descid_to_str(tr.GetDescriptionID())
    alias, is_rot = TRACK_ALIASES.get(did_str, ("param:" + did_str, False))
    cat_id = tr.GetTrackCategory()
    if cat_id == c4d.CTRACK_CATEGORY_VALUE:
        cat = "value"
    elif cat_id == c4d.CTRACK_CATEGORY_DATA:
        cat = "data"
    else:
        cat = "plugin"
    curve = tr.GetCurve()
    count = curve.GetKeyCount() if curve is not None else 0
    block = track_block
    if cat == "plugin":
        block = block or "plugin-track"
    elif count > 2000:
        block = block or "dense-over-2000"

    info = {
        "descId": did_str,
        "category": cat,
        "unit": "deg" if is_rot else "raw",
        "count": count,
    }
    if block:
        info["block"] = block
        return alias, info

    keys = []
    for i in range(count):
        k = curve.GetKey(i)
        frame = _round_num(k.GetTime().Get() * fps)
        if cat == "value":
            val = k.GetValue()
            val = _round_num(math.degrees(val) if is_rot else val)
        else:
            val = _serialize_val(k.GetGeData())
        interp = INTERP_TO_STR.get(k.GetInterpolation(), "unknown")
        entry = {"frame": frame, "value": val, "interp": interp}
        if cat == "value" and interp == "spline":
            tl = _round_num(k.GetTimeLeft().Get() * fps)
            vl = k.GetValueLeft()
            tr_ = _round_num(k.GetTimeRight().Get() * fps)
            vr = k.GetValueRight()
            if is_rot:
                vl = math.degrees(vl)
                vr = math.degrees(vr)
            entry["tangents"] = [tl, _round_num(vl), tr_, _round_num(vr)]
            entry["flags"] = {
                "auto": bool(k.GetNBit(c4d.NBIT_CKEY_AUTO)),
                "clamp": bool(k.GetNBit(c4d.NBIT_CKEY_CLAMP)),
                "break": bool(k.GetNBit(c4d.NBIT_CKEY_BREAK)),
                "lockO": bool(k.GetNBit(c4d.NBIT_CKEY_LOCK_O)),
                "lockT": bool(k.GetNBit(c4d.NBIT_CKEY_LOCK_T)),
                "lockL": bool(k.GetNBit(c4d.NBIT_CKEY_LOCK_L)),
                "weighted": bool(k.GetNBit(c4d.NBIT_CKEY_WEIGHTEDTANGENT)),
            }
        keys.append(entry)
    info["keys"] = keys
    return alias, info


def _collect_layers(doc):
    layers = []
    layer_by_ptr = {}
    root = doc.GetLayerObjectRoot()
    if root is None:
        return layers, layer_by_ptr

    def walk(node, parent_id, parent_id_path):
        cur = node
        sib_counts = {}
        while cur is not None:
            name = cur.GetName()
            idx = sib_counts.get(name, 0)
            sib_counts[name] = idx + 1
            id_seg = f"{_esc_seg(name)}#{idx}"
            id_path = f"{parent_id_path}/{id_seg}" if parent_id_path else id_seg
            uid = "layer:" + id_path
            ld = cur.GetLayerData(doc) or {}
            rec = {
                "id": uid,
                "name": name,
                "parentId": parent_id,
                "locked": bool(ld.get("locked", False)),
                "view": bool(ld.get("view", True)),
                "render": bool(ld.get("render", True)),
                "solo": bool(ld.get("solo", False)),
            }
            layers.append(rec)
            layer_by_ptr[cur] = rec
            if cur.GetDown() is not None:
                walk(cur.GetDown(), uid, id_path)
            cur = cur.GetNext()

    walk(root.GetDown(), None, "")
    return layers, layer_by_ptr


def _read_primitive_params(obj):
    otype = obj.GetType()
    p = {}
    if otype == c4d.Ocamera:
        for pkey, pdid, _ptype in CAMERA_PARAMS:
            sv = _serialize_val(_safe_get_param(obj, pdid))
            if sv is not None:
                p[pkey] = sv
    elif otype == c4d.Olight:
        for pkey, pdid, _ptype in LIGHT_PARAMS:
            sv = _serialize_val(_safe_get_param(obj, pdid))
            if sv is not None:
                p[pkey] = sv
        st = _serialize_val(_safe_get_param(obj, str(c4d.LIGHT_SHADOWTYPE)))
        if st is not None:
            p["shadowType"] = int(st)
    elif otype == c4d.Ocube:
        sv = _serialize_val(_safe_get_param(obj, str(c4d.PRIM_CUBE_LEN)))
        if sv is not None:
            p["size"] = sv
        if _safe_get_param(obj, str(c4d.PRIM_CUBE_DOFILLET)):
            fr = _serialize_val(_safe_get_param(obj, str(c4d.PRIM_CUBE_FRAD)))
            if fr is not None:
                p["fillet"] = fr
            p["filletSub"] = _serialize_val(_safe_get_param(obj, str(c4d.PRIM_CUBE_SUBF)))
        else:
            p["fillet"] = 0.0
    elif otype == c4d.Osphere:
        for k, cid in [("radius", c4d.PRIM_SPHERE_RAD), ("segments", c4d.PRIM_SPHERE_SUB)]:
            sv = _serialize_val(_safe_get_param(obj, str(cid)))
            if sv is not None:
                p[k] = sv
    elif otype == c4d.Ocylinder:
        for k, cid in [("radius", c4d.PRIM_CYLINDER_RADIUS), ("height", c4d.PRIM_CYLINDER_HEIGHT), ("segments", c4d.PRIM_CYLINDER_SEG)]:
            sv = _serialize_val(_safe_get_param(obj, str(cid)))
            if sv is not None:
                p[k] = sv
        if _safe_get_param(obj, str(c4d.PRIM_CYLINDER_FILLET)):
            p["fillet"] = _serialize_val(_safe_get_param(obj, str(c4d.PRIM_CYLINDER_FILLETRADIUS)))
            p["filletSub"] = _serialize_val(_safe_get_param(obj, str(c4d.PRIM_CYLINDER_FSUB)))
        else:
            p["fillet"] = 0.0
    elif otype == c4d.Oplane:
        for k, cid in [("width", c4d.PRIM_PLANE_WIDTH), ("height", c4d.PRIM_PLANE_HEIGHT),
                       ("subW", c4d.PRIM_PLANE_SUBW), ("subH", c4d.PRIM_PLANE_SUBH)]:
            sv = _serialize_val(_safe_get_param(obj, str(cid)))
            if sv is not None:
                p[k] = sv
    elif otype == c4d.Otorus:
        for k, cid in [("ringRadius", c4d.PRIM_TORUS_OUTERRAD), ("tubeRadius", c4d.PRIM_TORUS_INNERRAD),
                       ("segments", c4d.PRIM_TORUS_SEG), ("ringSegments", c4d.PRIM_TORUS_CSUB)]:
            sv = _serialize_val(_safe_get_param(obj, str(cid)))
            if sv is not None:
                p[k] = sv
    elif otype == c4d.Ocone:
        for k, cid in [("bottomRadius", c4d.PRIM_CONE_BRAD), ("topRadius", c4d.PRIM_CONE_TRAD),
                       ("height", c4d.PRIM_CONE_HEIGHT), ("segments", c4d.PRIM_CONE_SEG)]:
            sv = _serialize_val(_safe_get_param(obj, str(cid)))
            if sv is not None:
                p[k] = sv
    elif otype == c4d.Omgcloner:
        m = _serialize_val(_safe_get_param(obj, str(c4d.ID_MG_MOTIONGENERATOR_MODE)))
        if m == c4d.ID_MG_MOTIONGENERATOR_MODE_GRIDARRAY:
            p["mode"] = "grid"
            p["count"] = _serialize_val(_safe_get_param(obj, str(c4d.MG_GRID_RESOLUTION)))
            p["step"] = _serialize_val(_safe_get_param(obj, str(c4d.MG_GRID_SIZE)))
        elif m == c4d.ID_MG_MOTIONGENERATOR_MODE_LINEAR:
            p["mode"] = "linear"
            p["count"] = _serialize_val(_safe_get_param(obj, str(c4d.MG_LINEAR_COUNT)))
            p["offset"] = _serialize_val(_safe_get_param(obj, str(c4d.MG_LINEAR_OBJECT_POSITION)))
        elif m == c4d.ID_MG_MOTIONGENERATOR_MODE_RADIAL:
            p["mode"] = "radial"
            p["count"] = _serialize_val(_safe_get_param(obj, str(c4d.MG_RADIAL_COUNT)))
            p["radius"] = _serialize_val(_safe_get_param(obj, str(c4d.MG_RADIAL_RADIUS)))
    return p


def _snapshot(doc, renderer_cfg, source_dir=None):
    fps = float(doc.GetFps())
    min_f = _round_num(doc.GetMinTime().Get() * fps)
    max_f = _round_num(doc.GetMaxTime().Get() * fps)
    cur_f = _round_num(doc.GetTime().Get() * fps)
    dirty = bool(doc.GetChanged()) if hasattr(doc, "GetChanged") else False

    unsupported_found = []

    def mark_unsupported(tag):
        if tag and tag not in unsupported_found:
            unsupported_found.append(tag)

    # Materials first so objects can record bound material IDs
    adapters = renderer_cfg.get("adapters", [])
    materials = []
    mat_by_ptr = {}
    shader_owners = {}
    mat = doc.GetFirstMaterial()
    mat_name_counts = {}
    while mat is not None:
        mtype = mat.GetType()
        ns = _get_material_nodespace(mat, renderer_cfg)
        mname = mat.GetName()
        midx = mat_name_counts.get(mname, 0)
        mat_name_counts[mname] = midx + 1
        uid = f"mat:{_esc_seg(mname)}#{midx}"
        mat_by_ptr[mat] = uid
        matched_adapter = None
        if not ns:
            for ad in adapters:
                if mtype in ad.get("materialTypeIds", []):
                    matched_adapter = ad
                    break
        if matched_adapter is not None:
            mparams = {}
            shader_links = {}
            for pspec in matched_adapter.get("materialParams", []):
                raw = _safe_get_param(mat, pspec["descId"])
                sv = _serialize_val(raw)
                if sv is not None:
                    if pspec.get("type") == "bool":
                        sv = bool(sv)
                    mparams[pspec["key"]] = sv
                sl_id = pspec.get("shaderLinkId")
                if sl_id:
                    sh = _safe_get_param(mat, sl_id)
                    if sh is not None:
                        shader_links[pspec["key"]] = getattr(sh, "GetName", lambda: "shader")()
                        shader_owners.setdefault(sh, []).append([uid, pspec["key"]])
            materials.append({
                "id": uid,
                "name": mname,
                "typeId": mtype,
                "typeName": mat.GetTypeName(),
                "renderer": matched_adapter["name"],
                "opaque": False,
                "params": mparams,
                "shaderLinks": shader_links,
            })
        else:
            unsup = _classify_unsupported(mtype, "material", renderer_cfg, ns)
            mark_unsupported(unsup or f"material:{mtype}" + (f"({ns})" if ns else ""))
            materials.append({
                "id": uid,
                "name": mname,
                "typeId": mtype,
                "typeName": mat.GetTypeName(),
                "renderer": unsup or "unknown",
                "nodeSpace": ns,
                "opaque": True,
                "params": {},
                "shaderLinks": {},
            })
        mat = mat.GetNext()

    layers, layer_by_ptr = _collect_layers(doc)

    objects = []
    obj_by_ptr = {}

    def walk_obj(node, parent_id, parent_display_path, parent_id_path):
        cur = node
        sibling_counts = {}
        while cur is not None:
            name = cur.GetName()
            idx = sibling_counts.get(name, 0)
            sibling_counts[name] = idx + 1
            disp_seg = name if idx == 0 else f"{name}[{idx}]"
            disp_path = f"{parent_display_path}/{disp_seg}" if parent_display_path else disp_seg
            id_seg = f"{_esc_seg(name)}#{idx}"
            id_path = f"{parent_id_path}/{id_seg}" if parent_id_path else id_seg
            uid = "obj:" + id_path

            layer_obj = cur.GetLayerObject(doc)
            layer_rec = layer_by_ptr.get(layer_obj) if layer_obj is not None else None
            locked = bool(layer_rec["locked"]) if layer_rec else False

            tags = []
            drivers = []
            bound_mats = []
            block_all = False
            block_rot = False
            block_pos = False
            t = cur.GetFirstTag()
            while t is not None:
                tid = t.GetType()
                tname = t.GetName()
                ttype = t.GetTypeName()
                tags.append({"typeId": tid, "typeName": ttype, "name": tname})
                if tid == c4d.Ttexture:
                    mref = t[c4d.TEXTURETAG_MATERIAL]
                    if mref is not None and mref in mat_by_ptr:
                        bound_mats.append(mat_by_ptr[mref])
                unsup = _classify_unsupported(tid, "tag", renderer_cfg)
                if unsup:
                    mark_unsupported(unsup)
                rule = DRIVER_TAG_RULES.get(tid)
                if rule:
                    dname, scope = rule
                    if dname not in drivers:
                        drivers.append(dname)
                    if scope == "all":
                        block_all = True
                    elif scope == "rotation":
                        block_rot = True
                    elif scope == "pos_rot":
                        block_pos = True
                        block_rot = True
                t = t.GetNext()

            params = _read_primitive_params(cur)

            tracks = {}
            for tr in cur.GetCTracks():
                did_str = _descid_to_str(tr.GetDescriptionID())
                alias_name = TRACK_ALIASES.get(did_str, ("param:" + did_str, False))[0]
                tblock = None
                if locked:
                    tblock = "locked-layer"
                elif block_all and alias_name.startswith(("position.", "rotation.", "scale.")):
                    tblock = drivers[0] if drivers else "driven"
                elif block_pos and alias_name.startswith("position."):
                    tblock = "align-to-spline"
                elif block_rot and alias_name.startswith("rotation."):
                    tblock = "target-tag" if "target-tag" in drivers else "align-to-spline"
                alias, tdata = _read_track(tr, fps, tblock)
                tracks[alias] = tdata

            rec = {
                "id": uid,
                "name": name,
                "path": disp_path,
                "typeId": cur.GetType(),
                "typeName": cur.GetTypeName(),
                "parentId": parent_id,
                "layer": layer_rec["name"] if layer_rec else None,
                "locked": locked,
                "editorMode": int(cur.GetEditorMode()),
                "renderMode": int(cur.GetRenderMode()),
                "transform": {
                    "position": _vec_list(cur.GetRelPos(), False),
                    "rotationDeg": _vec_list(cur.GetRelRot(), True),
                    "scale": _vec_list(cur.GetRelScale(), False),
                },
                "params": params,
                "materialIds": bound_mats,
                "tags": tags,
                "drivers": drivers,
                "tracks": dict(sorted(tracks.items())),
            }
            objects.append(rec)
            obj_by_ptr[cur] = uid
            if cur.GetDown() is not None:
                walk_obj(cur.GetDown(), uid, disp_path, id_path)
            cur = cur.GetNext()

    walk_obj(doc.GetFirstObject(), None, "", "")

    # RenderData & VideoPosts
    render_data_list = []
    active_rd = doc.GetActiveRenderData()
    rd = doc.GetFirstRenderData()
    active_engine_id = 0
    active_rd_name = None
    while rd is not None:
        bc = rd.GetDataInstance()
        eng_id = int(bc[c4d.RDATA_RENDERENGINE]) if bc[c4d.RDATA_RENDERENGINE] is not None else 0
        is_active = rd == active_rd
        if is_active:
            active_engine_id = eng_id
            active_rd_name = rd.GetName()
        vps = []
        vp = rd.GetFirstVideoPost()
        while vp is not None:
            vtid = vp.GetType()
            vps.append({"typeId": vtid, "name": vp.GetName()})
            unsup = _classify_unsupported(vtid, "videopost", renderer_cfg)
            if unsup:
                mark_unsupported(unsup)
            vp = vp.GetNext()
        unsup_eng = _classify_unsupported(eng_id, "engine", renderer_cfg)
        if unsup_eng:
            mark_unsupported(unsup_eng)
        else:
            known_eng = any(eng_id in ad.get("engineIds", []) for ad in adapters)
            if not known_eng:
                mark_unsupported(f"engine:{eng_id}")
        render_data_list.append({
            "name": rd.GetName(),
            "active": is_active,
            "engineId": eng_id,
            "width": _round_num(bc[c4d.RDATA_XRES]),
            "height": _round_num(bc[c4d.RDATA_YRES]),
            "frameRate": _round_num(bc[c4d.RDATA_FRAMERATE]),
            "frameSequence": int(bc[c4d.RDATA_FRAMESEQUENCE]) if bc[c4d.RDATA_FRAMESEQUENCE] is not None else 0,
            "frameFrom": _round_num(bc[c4d.RDATA_FRAMEFROM].Get() * fps) if isinstance(bc[c4d.RDATA_FRAMEFROM], c4d.BaseTime) else None,
            "frameTo": _round_num(bc[c4d.RDATA_FRAMETO].Get() * fps) if isinstance(bc[c4d.RDATA_FRAMETO], c4d.BaseTime) else None,
            "saveImage": bool(bc[c4d.RDATA_SAVEIMAGE]),
            "path": str(bc[c4d.RDATA_PATH] or ""),
            "videoPosts": vps,
        })
        rd = rd.GetNext()

    # Active camera
    bd = doc.GetRenderBaseDraw()
    cam = bd.GetSceneCamera(doc) if bd is not None else None
    active_cam_id = obj_by_ptr.get(cam) if cam is not None else None

    # Take tree
    takes = []
    active_take_id = None
    td = doc.GetTakeData()
    if td is not None:
        cur_take = td.GetCurrentTake()
        main_take = td.GetMainTake()

        def walk_take(tk, parent_id, parent_id_path):
            nonlocal active_take_id
            cur = tk
            sib_counts = {}
            while cur is not None:
                tname = cur.GetName()
                tidx = sib_counts.get(tname, 0)
                sib_counts[tname] = tidx + 1
                id_seg = f"{_esc_seg(tname)}#{tidx}"
                id_path = f"{parent_id_path}/{id_seg}" if parent_id_path else id_seg
                tuid = "take:" + id_path
                if cur == cur_take:
                    active_take_id = tuid
                if cur.IsMain():
                    # C4D only populates main_take.GetCamera/GetRenderData after switching away to a child Take.
                    # Using GetEffectiveCamera / GetEffectiveRenderData keeps Main Take's readout invariant!
                    eff_cam = cur.GetEffectiveCamera(td)
                    tk_cam = eff_cam[0] if (eff_cam and eff_cam[0] is not None) else cam
                    eff_rd = cur.GetEffectiveRenderData(td)
                    tk_rd = eff_rd[0] if (eff_rd and eff_rd[0] is not None) else active_rd
                else:
                    tk_cam = cur.GetCamera(td)
                    tk_rd = cur.GetRenderData(td)
                overrides = []
                if not cur.IsMain():
                    for ov in cur.GetOverrides():
                        scene_node = ov.GetSceneNode()
                        if scene_node is None:
                            continue
                        target_uid = obj_by_ptr.get(scene_node) or mat_by_ptr.get(scene_node) or ("node:" + _esc_seg(scene_node.GetName()))
                        ov_params = {}
                        for odid in ov.GetAllOverrideDescID():
                            dstr = _descid_to_str(odid)
                            raw = ov.GetParameter(odid, c4d.DESCFLAGS_GET_NONE)
                            ov_params[dstr] = _serialize_val(raw)
                        overrides.append({
                            "targetId": target_uid,
                            "targetName": scene_node.GetName(),
                            "params": dict(sorted(ov_params.items())),
                        })
                takes.append({
                    "id": tuid,
                    "name": tname,
                    "isMain": bool(cur.IsMain()),
                    "parentId": parent_id,
                    "checked": bool(cur.IsChecked()),
                    "cameraId": obj_by_ptr.get(tk_cam) if tk_cam is not None else None,
                    "renderDataName": tk_rd.GetName() if tk_rd is not None else None,
                    "overrides": overrides,
                })
                if cur.GetDown() is not None:
                    walk_take(cur.GetDown(), tuid, id_path)
                cur = cur.GetNext()

        if main_take is not None:
            walk_take(main_take, None, "")

    # External assets — record copy resolvability and source resolvability separately
    assets = []
    try:
        raw_assets = []
        asset_status = c4d.documents.GetAllAssetsNew(
            doc,
            False,
            "",
            c4d.ASSETDATA_FLAG_TEXTURESONLY,
            raw_assets,
        )
        if asset_status not in (c4d.GETALLASSETSRESULT_OK, c4d.GETALLASSETSRESULT_MISSING):
            raise RuntimeError("GetAllAssetsNew 状态异常: " + str(asset_status))
        seen_assets = {}
        doc_dir_local = doc.GetDocumentPath() or ""
        for a in raw_assets:
            fname = str(a.get("filename") or "")
            # C4D expands a resolved relative bitmap to the copy's absolute path.
            # Use the local path for comparison across different output folders.
            if source_dir and doc_dir_local and os.path.isabs(fname):
                try:
                    local = os.path.relpath(fname, doc_dir_local)
                    if local != ".." and not local.startswith(".." + os.sep):
                        fname = local
                except ValueError:
                    pass  # different volumes
            if fname and not os.path.isabs(fname) and "://" not in fname:
                fname = os.path.normpath(fname).replace("\\", "/")
            if not fname:
                continue
            # Preserve each owner. Clearing one link must not mask the loss
            # of a second reference to the same file, including plugin links.
            refs = shader_owners.get(a.get("owner"), [["", ""]])
            if fname in seen_assets:
                seen_assets[fname]["references"].extend(refs)
                continue
            is_rel = not os.path.isabs(fname)
            if not is_rel:
                in_copy = os.path.isfile(fname)
                at_source = in_copy
            else:
                in_copy = bool(a.get("exists")) or (bool(doc_dir_local) and os.path.isfile(os.path.normpath(os.path.join(doc_dir_local, fname))))
                at_source = (bool(source_dir) and os.path.isfile(os.path.normpath(os.path.join(source_dir, fname)))) if source_dir else in_copy
            record = {
                "filename": fname,
                "references": list(refs),
                "isRelative": is_rel,
                "existsInCopy": in_copy,
                "existsAtSource": at_source,
                "exists": in_copy,
            }
            seen_assets[fname] = record
            assets.append(record)
        for item in assets:
            item["references"].sort()
        if asset_status == c4d.GETALLASSETSRESULT_MISSING and all(a["exists"] for a in assets):
            raise RuntimeError("Cinema 4D 报告有缺失贴图，但没有可识别的缺失路径")
        assets.sort(key=lambda x: x["filename"].lower())
    except Exception as ex:
        raise RuntimeError("无法核实工程贴图: " + str(ex)) from ex

    doc_dir = doc.GetDocumentPath() or ""
    doc_name = doc.GetDocumentName() or ""
    doc_full = os.path.join(doc_dir, doc_name) if (doc_dir and doc_name) else ""

    return {
        "format": 2,
        "document": {
            "name": doc_name,
            "path": doc_full,
            "dirty": dirty,
            "fps": _round_num(fps),
            "minFrame": min_f,
            "maxFrame": max_f,
            "currentFrame": cur_f,
            "activeCameraId": active_cam_id,
            "activeTakeId": active_take_id,
            "activeRenderDataName": active_rd_name,
            "activeEngineId": active_engine_id,
        },
        "renderers": {
            "enabledAdapters": [ad["name"] for ad in adapters],
            "unsupportedDetected": unsupported_found,
        },
        "layers": layers,
        "objects": objects,
        "materials": materials,
        "renderData": render_data_list,
        "takes": takes,
        "assets": assets,
    }


def _index_scene(doc):
    objs_by_id = {}
    mats_by_id = {}
    takes_by_id = {}
    takes_by_name = {}
    rds_by_name = {}

    def walk_obj(node, parent_id_path):
        cur = node
        sibling_counts = {}
        while cur is not None:
            name = cur.GetName()
            idx = sibling_counts.get(name, 0)
            sibling_counts[name] = idx + 1
            id_seg = f"{_esc_seg(name)}#{idx}"
            id_path = f"{parent_id_path}/{id_seg}" if parent_id_path else id_seg
            uid = "obj:" + id_path
            if uid in objs_by_id:
                raise RuntimeError("重复对象 ID: " + uid)
            objs_by_id[uid] = cur
            if cur.GetDown() is not None:
                walk_obj(cur.GetDown(), id_path)
            cur = cur.GetNext()

    walk_obj(doc.GetFirstObject(), "")

    mat = doc.GetFirstMaterial()
    mat_name_counts = {}
    while mat is not None:
        mname = mat.GetName()
        midx = mat_name_counts.get(mname, 0)
        mat_name_counts[mname] = midx + 1
        uid = f"mat:{_esc_seg(mname)}#{midx}"
        if uid in mats_by_id:
            raise RuntimeError("重复材质 ID: " + uid)
        mats_by_id[uid] = mat
        mat = mat.GetNext()

    rd = doc.GetFirstRenderData()
    while rd is not None:
        rd_name = rd.GetName()
        rds_by_name[rd_name] = None if rd_name in rds_by_name else rd
        rd = rd.GetNext()

    td = doc.GetTakeData()
    if td is not None and td.GetMainTake() is not None:
        def walk_take(tk, parent_id_path):
            cur = tk
            sib_counts = {}
            while cur is not None:
                tname = cur.GetName()
                tidx = sib_counts.get(tname, 0)
                sib_counts[tname] = tidx + 1
                id_seg = f"{_esc_seg(tname)}#{tidx}"
                id_path = f"{parent_id_path}/{id_seg}" if parent_id_path else id_seg
                uid = "take:" + id_path
                if uid in takes_by_id:
                    raise RuntimeError("重复 Take ID: " + uid)
                takes_by_id[uid] = cur
                takes_by_name[tname] = None if tname in takes_by_name else cur
                if cur.GetDown() is not None:
                    walk_take(cur.GetDown(), id_path)
                cur = cur.GetNext()

        walk_take(td.GetMainTake(), "")

    return objs_by_id, mats_by_id, takes_by_id, takes_by_name, rds_by_name


def _write_curve_keys(obj, desc_id_str, category, is_rot, keys_spec, fps):
    did = _str_to_descid(desc_id_str, obj)
    tr = obj.FindCTrack(did)
    if tr is None:
        tr = c4d.CTrack(obj, did)
        obj.InsertTrackSorted(tr)
    curve = tr.GetCurve()
    curve.FlushKeys()
    for row in keys_spec:
        bt = _make_basetime(row["frame"], fps)
        added = curve.AddKey(bt)
        key = added["key"]
        if category == "data":
            key.SetGeData(curve, row["value"])
        else:
            val = float(row["value"])
            if is_rot:
                val = math.radians(val)
            key.SetValue(curve, val)
        interp_name = row.get("interp", "spline")
        interp_const = STR_TO_INTERP.get(interp_name, c4d.CINTERPOLATION_SPLINE)
        key.SetInterpolation(curve, interp_const)
        if category == "value" and interp_name == "spline":
            flags = row.get("flags") or {"auto": True, "clamp": True}
            flag_map = [
                ("auto", c4d.NBIT_CKEY_AUTO),
                ("clamp", c4d.NBIT_CKEY_CLAMP),
                ("break", c4d.NBIT_CKEY_BREAK),
                ("lockO", c4d.NBIT_CKEY_LOCK_O),
                ("lockT", c4d.NBIT_CKEY_LOCK_T),
                ("lockL", c4d.NBIT_CKEY_LOCK_L),
                ("weighted", c4d.NBIT_CKEY_WEIGHTEDTANGENT),
            ]
            for fk, nbit in flag_map:
                if fk in flags:
                    ctrl = c4d.NBITCONTROL_SET if flags[fk] else c4d.NBITCONTROL_CLEAR
                    key.ChangeNBit(nbit, ctrl)
            tangents = row.get("tangents")
            if tangents is not None and not flags.get("auto", False):
                tl, vl, tr_, vr = tangents
                if is_rot:
                    vl = math.radians(float(vl))
                    vr = math.radians(float(vr))
                key.SetTimeLeft(curve, _make_basetime(tl, fps))
                key.SetValueLeft(curve, float(vl))
                key.SetTimeRight(curve, _make_basetime(tr_, fps))
                key.SetValueRight(curve, float(vr))


def _apply(doc, payload):
    fps = float(doc.GetFps())
    objs_by_id, mats_by_id, takes_by_id, takes_by_name, rds_by_name = _index_scene(doc)
    td = doc.GetTakeData()
    referenced = {tk.get(k) for tk in payload.get("takes", []) for k in ("parent", "copy")}
    for op in payload.get("ops", []):
        if op.get("kind") == "take_override":
            referenced.add(op["takeName"])
        elif op.get("field") == "activeTakeName":
            referenced.add(op["after"])
    for name in referenced:
        if name in takes_by_name and takes_by_name[name] is None:
            raise ValueError("Take 名称不唯一: " + str(name))

    # 1. Create / copy Takes preserving exact declaration order
    for tk_spec in payload.get("takes", []):
        if td is None:
            raise RuntimeError("当前文档没有 TakeData")
        tname = tk_spec["name"]
        if tname in takes_by_name:
            raise ValueError("Take 已存在: " + tname)
        parent = takes_by_name.get(tk_spec.get("parent")) if tk_spec.get("parent") else td.GetMainTake()
        if parent is None:
            raise ValueError("父 Take 不存在: " + str(tk_spec.get("parent")))
        clone_from = takes_by_name.get(tk_spec["copy"]) if tk_spec.get("copy") else None
        if tk_spec.get("copy") and clone_from is None:
            raise ValueError("复制源 Take 不存在: " + str(tk_spec.get("copy")))
        if clone_from is not None and clone_from.IsMain():
            clone_from = None
        existing_children = parent.GetChildren()
        last_child = existing_children[-1] if existing_children else None
        new_tk = td.AddTake(tname, parent, clone_from)
        if new_tk is None:
            raise RuntimeError("创建 Take 失败: " + tname)
        new_tk.SetName(tname)
        # Preserve declaration order instead of C4D's default front-insertion
        if last_child is not None and new_tk != last_child:
            new_tk.Remove()
            new_tk.InsertAfter(last_child)
        if tk_spec.get("cameraId"):
            cam_obj = objs_by_id.get(tk_spec["cameraId"])
            if cam_obj is None:
                raise ValueError("Take 相机不存在: " + str(tk_spec["cameraId"]))
            new_tk.SetCamera(td, cam_obj)
        if tk_spec.get("renderDataName"):
            rd_obj = rds_by_name.get(tk_spec["renderDataName"])
            if rd_obj is None:
                raise ValueError("Take RenderData 不存在或重名: " + str(tk_spec["renderDataName"]))
            new_tk.SetRenderData(td, rd_obj)
        takes_by_name[tname] = new_tk

    # 2. Apply operations
    for op in payload.get("ops", []):
        kind = op["kind"]
        if kind == "transform_static":
            obj = objs_by_id[op["targetId"]]
            comp = op["component"]
            val = op["after"]
            if comp == "position":
                obj.SetRelPos(c4d.Vector(float(val[0]), float(val[1]), float(val[2])))
            elif comp == "rotation":
                obj.SetRelRot(c4d.Vector(math.radians(val[0]), math.radians(val[1]), math.radians(val[2])))
            elif comp == "scale":
                obj.SetRelScale(c4d.Vector(float(val[0]), float(val[1]), float(val[2])))
            else:
                axis_idx = {"x": 0, "y": 1, "z": 2, "h": 0, "p": 1, "b": 2}[comp.split(".")[1]]
                base = comp.split(".")[0]
                if base == "position":
                    v = obj.GetRelPos()
                    arr = [v.x, v.y, v.z]
                    arr[axis_idx] = float(val)
                    obj.SetRelPos(c4d.Vector(*arr))
                elif base == "rotation":
                    v = obj.GetRelRot()
                    arr = [v.x, v.y, v.z]
                    arr[axis_idx] = math.radians(float(val))
                    obj.SetRelRot(c4d.Vector(*arr))
                elif base == "scale":
                    v = obj.GetRelScale()
                    arr = [v.x, v.y, v.z]
                    arr[axis_idx] = float(val)
                    obj.SetRelScale(c4d.Vector(*arr))
        elif kind == "track_keys":
            obj = objs_by_id[op["targetId"]]
            _write_curve_keys(
                obj,
                op["descId"],
                op.get("category", "value"),
                op.get("unit") == "deg",
                op["afterKeys"],
                fps,
            )
        elif kind == "object_param":
            obj = objs_by_id[op["targetId"]]
            pkey = op["param"]
            if pkey == "editorMode":
                obj.SetEditorMode(int(op["after"]))
            elif pkey == "renderMode":
                obj.SetRenderMode(int(op["after"]))
            else:
                _safe_set_param(obj, op["descId"], op["after"], op.get("valueType"))
        elif kind == "material_param":
            mat = mats_by_id[op["targetId"]]
            if op.get("clearShaderLinkId"):
                _safe_set_param(mat, op["clearShaderLinkId"], None)
            _safe_set_param(mat, op["descId"], op["after"], op.get("valueType"))
        elif kind == "take_override":
            if td is None:
                raise RuntimeError("当前文档没有 TakeData")
            tk = takes_by_name[op["takeName"]]
            target = objs_by_id.get(op["targetId"]) or mats_by_id.get(op["targetId"])
            if target is None:
                raise ValueError("Take 覆写目标不存在: " + str(op["targetId"]))
            did = _str_to_descid(op["descId"], target)
            val = op["after"]
            if op.get("unit") == "deg":
                val = math.radians(float(val))
            elif op.get("valueType") == "rgb" or (isinstance(val, list) and len(val) == 3):
                val = c4d.Vector(float(val[0]), float(val[1]), float(val[2]))
            elif op.get("valueType") == "bool":
                val = bool(val)
            elif op.get("valueType") == "int":
                val = int(val)
            elif op.get("valueType") == "float":
                val = float(val)
            ov = tk.FindOrAddOverrideParam(td, target, did, val, None)
            if ov is None:
                raise RuntimeError("创建 Take 覆写失败: " + op["takeName"] + "/" + op["descId"])
            ov.SetParameter(did, val, c4d.DESCFLAGS_SET_NONE)
        elif kind == "document_setting":
            field = op["field"]
            if field == "activeCameraId":
                cam = objs_by_id[op["after"]]
                doc.GetRenderBaseDraw().SetSceneCamera(cam)
            elif field == "activeTakeName":
                if td is None:
                    raise RuntimeError("当前文档没有 TakeData")
                td.SetCurrentTake(takes_by_name[op["after"]])
            elif field == "frameRange":
                doc.SetMinTime(_make_basetime(op["after"][0], fps))
                doc.SetMaxTime(_make_basetime(op["after"][1], fps))
        else:
            raise ValueError("未知操作类型: " + str(kind))

    doc.ExecutePasses(None, True, True, True, c4d.BUILDFLAGS_NONE)

    out_path = payload["savePath"]
    ok = c4d.documents.SaveDocument(
        doc,
        out_path,
        c4d.SAVEDOCUMENTFLAGS_DONTADDTORECENTLIST,
        c4d.FORMAT_C4DEXPORT,
    )
    if not ok:
        raise RuntimeError("SaveDocument 失败: " + str(out_path))
    return {"saved": out_path, "appliedOps": len(payload.get("ops", []))}


def _main():
    result = {"ok": False, "error": None, "result": None}
    offscreen_doc = None
    try:
        with open(__C4D_TR_IN__, "r", encoding="utf-8") as fp:
            req = json.load(fp)
        payload = req["payload"]
        file_path = payload.get("filePath")
        if file_path:
            offscreen_doc = c4d.documents.LoadDocument(
                file_path, c4d.SCENEFILTER_OBJECTS | c4d.SCENEFILTER_MATERIALS
            )
            if offscreen_doc is None:
                raise RuntimeError("离屏 LoadDocument 失败: " + str(file_path))
            target_doc = offscreen_doc
        else:
            expected = req.get("expectedDocPath")
            if expected:
                doc_dir = doc.GetDocumentPath() or ""
                doc_name = doc.GetDocumentName() or ""
                actual = os.path.join(doc_dir, doc_name) if (doc_dir and doc_name) else ""
                if not actual or _norm_path(actual) != _norm_path(expected):
                    raise RuntimeError(f"活动文档不匹配: 期望 {expected}, 实际 {actual or '<未命名>'}")
            target_doc = doc

        op = payload["op"]
        if op == "snapshot":
            result["result"] = _snapshot(target_doc, payload.get("rendererConfig", {}), payload.get("sourceDir"))
            result["ok"] = True
        elif op == "apply":
            if offscreen_doc is None or _norm_path(payload["savePath"]) != _norm_path(file_path):
                raise RuntimeError("只允许在已加载的离屏副本上写入并保存")
            result["result"] = _apply(target_doc, payload)
            result["ok"] = True
        else:
            raise ValueError("Unknown host op: " + str(op))
    except Exception as ex:
        result["error"] = f"{type(ex).__name__}: {ex}\n{traceback.format_exc()}"
    finally:
        if offscreen_doc is not None:
            c4d.documents.KillDocument(offscreen_doc)
    tmp_out = __C4D_TR_OUT__ + ".tmp"
    with open(tmp_out, "w", encoding="utf-8") as fp:
        json.dump(result, fp, ensure_ascii=False)
    os.replace(tmp_out, __C4D_TR_OUT__)


_main()
'''


def get_host_script() -> str:
    return HOST_SCRIPT
