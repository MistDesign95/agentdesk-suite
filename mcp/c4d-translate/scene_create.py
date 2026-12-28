"""Declarative scene creation (`create scene.json`) on offscreen BaseDocument with full verification."""

from __future__ import annotations

import json
import math
import pathlib
from typing import Any

from host_core import get_host_script
from json_io import read_json
from mcp_client import C4DSession
from plan_diff import (
    NUMERIC_TOL,
    SCHEMA,
    check,
    compile_plan,
    differences,
    finite_num,
    only_fields,
    preview_plan,
    round6,
    vec3,
)
from renderers import STANDARD_ADAPTER, export_host_renderer_config

LIGHT_TYPES = {
    "omni": 0,
    "spot": 1,
    "distant": 3,
    "area": 8,
}

SHADOW_TYPES = {
    "none": 0,
    "soft": 1,
    "hard": 2,
    "area": 3,
}

KIND_TO_TYPEID = {
    "null": 5140,
    "cube": 5159,
    "sphere": 5160,
    "cylinder": 5170,
    "plane": 5168,
    "torus": 5163,
    "cone": 5162,
    "camera": 5103,
    "light": 5102,
    "cloner": 1018544,
}

ALLOWED_KINDS = set(KIND_TO_TYPEID.keys())

HOST_CREATE_SCRIPT = r'''
import fractions
import json
import math
import os
import traceback

import c4d


def _make_basetime(frame, fps):
    fps_int = int(round(float(fps)))
    f = float(frame)
    if abs(f - round(f)) < 1e-7:
        return c4d.BaseTime(int(round(f)), fps_int)
    frac = fractions.Fraction(str(round(f, 6))).limit_denominator(10000)
    return c4d.BaseTime(frac.numerator, frac.denominator * fps_int)


def _set_mat_param(mat, desc_id, val, vtype):
    pid = int(desc_id)
    if vtype == "rgb":
        mat[pid] = c4d.Vector(float(val[0]), float(val[1]), float(val[2]))
    elif vtype == "bool":
        mat[pid] = bool(val)
    elif vtype == "float":
        mat[pid] = float(val)
    elif vtype == "int":
        mat[pid] = int(val)


def _create_scene(new_doc, spec):
    dcfg = spec["document"]
    fps = int(dcfg["fps"])
    new_doc.SetFps(fps)
    new_doc.SetMinTime(_make_basetime(dcfg["frameRange"][0], fps))
    new_doc.SetMaxTime(_make_basetime(dcfg["frameRange"][1], fps))
    new_doc.SetTime(_make_basetime(dcfg["frameRange"][0], fps))

    rd = new_doc.GetActiveRenderData()
    bc = rd.GetDataInstance()
    bc[c4d.RDATA_RENDERENGINE] = 0
    bc[c4d.RDATA_XRES] = float(dcfg["width"])
    bc[c4d.RDATA_YRES] = float(dcfg["height"])
    bc[c4d.RDATA_FRAMERATE] = float(fps)
    bc[c4d.RDATA_SAVEIMAGE] = False

    # 1. Materials (Standard Mmaterial)
    mat_param_meta = spec["standardMatMeta"]
    mats_by_name = {}
    for mspec in spec.get("materials", []):
        mat = c4d.BaseMaterial(c4d.Mmaterial)
        mat.SetName(mspec["name"])
        for pkey, pval in mspec["params"].items():
            did, vtype = mat_param_meta[pkey]
            _set_mat_param(mat, did, pval, vtype)
        new_doc.InsertMaterial(mat)
        mats_by_name[mspec["name"]] = mat

    # 2. Objects (preserve order using InsertUnderLast / InsertObject after last root)
    kind_to_type = {
        "null": c4d.Onull,
        "cube": c4d.Ocube,
        "sphere": c4d.Osphere,
        "cylinder": c4d.Ocylinder,
        "plane": c4d.Oplane,
        "torus": c4d.Otorus,
        "cone": c4d.Ocone,
        "camera": c4d.Ocamera,
        "light": c4d.Olight,
        "cloner": c4d.Omgcloner,
    }
    objs_by_name = {}
    look_at_rotations = {}
    last_root = None

    for ospec in spec.get("objects", []):
        kind = ospec["kind"]
        obj = c4d.BaseObject(kind_to_type[kind])
        obj.SetName(ospec["name"])
        parent_name = ospec.get("parent")
        if parent_name:
            obj.InsertUnderLast(objs_by_name[parent_name])
        else:
            new_doc.InsertObject(obj, None, last_root)
            last_root = obj
        obj.Message(c4d.MSG_MENUPREPARE, new_doc)

        p = ospec.get("params", {})
        if kind == "cube":
            if "size" in p:
                s = p["size"]
                obj[c4d.PRIM_CUBE_LEN] = c4d.Vector(float(s[0]), float(s[1]), float(s[2]))
            if "fillet" in p:
                obj[c4d.PRIM_CUBE_DOFILLET] = p["fillet"] > 0
            if p.get("fillet", 0) > 0:
                obj[c4d.PRIM_CUBE_FRAD] = float(p["fillet"])
                if hasattr(c4d, "PRIM_CUBE_SUBF"):
                    obj[c4d.PRIM_CUBE_SUBF] = int(p.get("filletSub", 3))
        elif kind == "sphere":
            if "radius" in p:
                obj[c4d.PRIM_SPHERE_RAD] = float(p["radius"])
            if "segments" in p:
                obj[c4d.PRIM_SPHERE_SUB] = int(p["segments"])
        elif kind == "cylinder":
            if "radius" in p:
                obj[c4d.PRIM_CYLINDER_RADIUS] = float(p["radius"])
            if "height" in p:
                obj[c4d.PRIM_CYLINDER_HEIGHT] = float(p["height"])
            if "segments" in p:
                obj[c4d.PRIM_CYLINDER_SEG] = int(p["segments"])
            if "fillet" in p:
                obj[c4d.PRIM_CYLINDER_FILLET] = p["fillet"] > 0
            if p.get("fillet", 0) > 0:
                obj[c4d.PRIM_CYLINDER_FILLETRADIUS] = float(p["fillet"])
                obj[c4d.PRIM_CYLINDER_FSUB] = int(p.get("filletSub", 3))
        elif kind == "plane":
            if "width" in p:
                obj[c4d.PRIM_PLANE_WIDTH] = float(p["width"])
            if "height" in p:
                obj[c4d.PRIM_PLANE_HEIGHT] = float(p["height"])
            if "subW" in p:
                obj[c4d.PRIM_PLANE_SUBW] = int(p["subW"])
            if "subH" in p:
                obj[c4d.PRIM_PLANE_SUBH] = int(p["subH"])
        elif kind == "torus":
            if "ringRadius" in p:
                obj[c4d.PRIM_TORUS_OUTERRAD] = float(p["ringRadius"])
            if "tubeRadius" in p:
                obj[c4d.PRIM_TORUS_INNERRAD] = float(p["tubeRadius"])
            if "segments" in p:
                obj[c4d.PRIM_TORUS_SEG] = int(p["segments"])
            if "ringSegments" in p:
                obj[c4d.PRIM_TORUS_CSUB] = int(p["ringSegments"])
        elif kind == "cone":
            if "bottomRadius" in p:
                obj[c4d.PRIM_CONE_BRAD] = float(p["bottomRadius"])
            if "topRadius" in p:
                obj[c4d.PRIM_CONE_TRAD] = float(p["topRadius"])
            if "height" in p:
                obj[c4d.PRIM_CONE_HEIGHT] = float(p["height"])
            if "segments" in p:
                obj[c4d.PRIM_CONE_SEG] = int(p["segments"])
        elif kind == "camera":
            if "focalLength" in p:
                obj[500] = float(p["focalLength"])
            if "aperture" in p:
                obj[1006] = float(p["aperture"])
            if "fstop" in p:
                # 1200 is preset dropdown (0=Custom), 1201 is float f-stop value
                obj[1200] = 0
                obj[1201] = float(p["fstop"])
            if "focusDistance" in p:
                obj[1010] = float(p["focusDistance"])
        elif kind == "light":
            if "lightType" in p:
                obj[90002] = int(p["lightType"])
            if "color" in p:
                c = p["color"]
                obj[90000] = c4d.Vector(float(c[0]), float(c[1]), float(c[2]))
            if "brightness" in p:
                obj[90001] = float(p["brightness"])
            if "areaSize" in p:
                obj[100010] = float(p["areaSize"][0])
                obj[100011] = float(p["areaSize"][1])
            if "shadowType" in p:
                obj[c4d.LIGHT_SHADOWTYPE] = int(p["shadowType"])
        elif kind == "cloner":
            mode = p.get("mode", "grid")
            if mode == "grid":
                obj[c4d.ID_MG_MOTIONGENERATOR_MODE] = c4d.ID_MG_MOTIONGENERATOR_MODE_GRIDARRAY
                obj[c4d.MG_GRID_MODE] = c4d.MG_GRID_MODE_PERSTEP
                if "count" in p:
                    c = p["count"]
                    obj[c4d.MG_GRID_RESOLUTION] = c4d.Vector(int(c[0]), int(c[1]), int(c[2]))
                if "step" in p:
                    st = p["step"]
                    obj[c4d.MG_GRID_SIZE] = c4d.Vector(float(st[0]), float(st[1]), float(st[2]))
            elif mode == "linear":
                obj[c4d.ID_MG_MOTIONGENERATOR_MODE] = c4d.ID_MG_MOTIONGENERATOR_MODE_LINEAR
                obj[c4d.MG_LINEAR_MODE] = c4d.MG_LINEAR_MODE_STEP
                if "count" in p:
                    obj[c4d.MG_LINEAR_COUNT] = int(p["count"])
                if "offset" in p:
                    off = p["offset"]
                    obj[c4d.MG_LINEAR_OBJECT_POSITION] = c4d.Vector(float(off[0]), float(off[1]), float(off[2]))
            elif mode == "radial":
                obj[c4d.ID_MG_MOTIONGENERATOR_MODE] = c4d.ID_MG_MOTIONGENERATOR_MODE_RADIAL
                if "count" in p:
                    obj[c4d.MG_RADIAL_COUNT] = int(p["count"])
                if "radius" in p:
                    obj[c4d.MG_RADIAL_RADIUS] = float(p["radius"])

        pos = ospec.get("position")
        if pos is not None:
            obj.SetRelPos(c4d.Vector(float(pos[0]), float(pos[1]), float(pos[2])))
        scale = ospec.get("scale")
        if scale is not None:
            obj.SetRelScale(c4d.Vector(float(scale[0]), float(scale[1]), float(scale[2])))
        rot = ospec.get("rotation")
        look_at = ospec.get("lookAt")
        if look_at is not None:
            p_vec = obj.GetRelPos()
            t_vec = c4d.Vector(float(look_at[0]), float(look_at[1]), float(look_at[2]))
            hpb = c4d.utils.VectorToHPB(t_vec - p_vec)
            look_at_rotations[ospec["name"]] = [math.degrees(v) for v in (hpb.x, hpb.y, hpb.z)]
            obj.SetRelRot(hpb)
        elif rot is not None:
            obj.SetRelRot(c4d.Vector(math.radians(rot[0]), math.radians(rot[1]), math.radians(rot[2])))

        if "editorMode" in ospec:
            obj.SetEditorMode(int(ospec["editorMode"]))
        if "renderMode" in ospec:
            obj.SetRenderMode(int(ospec["renderMode"]))

        if ospec.get("material"):
            tt = obj.MakeTag(c4d.Ttexture)
            tt[c4d.TEXTURETAG_MATERIAL] = mats_by_name[ospec["material"]]
            tt[c4d.TEXTURETAG_PROJECTION] = c4d.TEXTURETAG_PROJECTION_UVW

        objs_by_name[ospec["name"]] = obj

    if dcfg.get("activeCamera"):
        new_doc.GetRenderBaseDraw().SetSceneCamera(objs_by_name[dcfg["activeCamera"]])

    new_doc.ExecutePasses(None, True, True, True, c4d.BUILDFLAGS_NONE)
    out_path = spec["savePath"]
    ok = c4d.documents.SaveDocument(
        new_doc,
        out_path,
        c4d.SAVEDOCUMENTFLAGS_DONTADDTORECENTLIST,
        c4d.FORMAT_C4DEXPORT,
    )
    if not ok:
        raise RuntimeError("SaveDocument 失败: " + str(out_path))
    return {"saved": out_path, "objects": len(objs_by_name), "materials": len(mats_by_name),
            "lookAtRotations": look_at_rotations}


def _main():
    result = {"ok": False, "error": None, "result": None}
    new_doc = None
    try:
        with open(__C4D_TR_IN__, "r", encoding="utf-8") as fp:
            req = json.load(fp)
        # Offscreen BaseDocument: never touches foreground document list or user drafts!
        new_doc = c4d.documents.BaseDocument()
        result["result"] = _create_scene(new_doc, req["payload"])
        result["ok"] = True
    except Exception as ex:
        result["error"] = f"{type(ex).__name__}: {ex}\n{traceback.format_exc()}"
    finally:
        if new_doc is not None:
            c4d.documents.KillDocument(new_doc)
    tmp_out = __C4D_TR_OUT__ + ".tmp"
    with open(tmp_out, "w", encoding="utf-8") as fp:
        json.dump(result, fp, ensure_ascii=False)
    os.replace(tmp_out, __C4D_TR_OUT__)


_main()
'''


def _integer(value: Any, label: str, minimum: int = 1) -> int:
    n = finite_num(value, label)
    check(n.is_integer() and minimum <= n <= 2147483647, f"{label} 必须为不小于 {minimum} 的 32 位整数")
    return int(n)


def validate_scene_spec(raw: dict[str, Any]) -> dict[str, Any]:
    """Validate scene inputs offline. Edits and Takes are resolved against the created snapshot."""
    only_fields(raw, {"document", "materials", "objects", "takes", "edits"}, "scene.json ")
    for section in ("materials", "objects", "takes", "edits"):
        check(isinstance(raw.get(section, []), list), f"{section} 必须为数组")
        for idx, item in enumerate(raw.get(section, [])):
            check(isinstance(item, dict), f"{section}[{idx}] 必须为对象")
    dcfg_raw = raw.get("document", {})
    only_fields(dcfg_raw, {"fps", "frameRange", "frames", "width", "height", "activeCamera"}, "document ")
    check(not ("frames" in dcfg_raw and "frameRange" in dcfg_raw), "document.frames 与 frameRange 不能同时指定")

    fps_val = finite_num(dcfg_raw.get("fps", 30), "document.fps")
    check(abs(fps_val - round(fps_val)) < 1e-9, f"Cinema 4D 文档帧率仅支持整数（如 24/25/30/60），不支持 {fps_val}")
    fps = int(round(fps_val))
    check(1 <= fps <= 240, "document.fps 需在 1..240 之间")

    if "frameRange" in dcfg_raw:
        fr = dcfg_raw["frameRange"]
        check(isinstance(fr, list) and len(fr) == 2, "document.frameRange 需为 [start, end]")
        f0, f1 = finite_num(fr[0], "start"), finite_num(fr[1], "end")
        check(f1 >= f0, "document.frameRange 结束帧不能小于起始帧")
        frame_range = [round6(f0), round6(f1)]
    elif "frames" in dcfg_raw:
        n = _integer(dcfg_raw["frames"], "document.frames")
        frame_range = [0.0, float(n - 1)]
    else:
        frame_range = [0.0, 90.0]

    width = _integer(dcfg_raw.get("width", 1280), "document.width")
    height = _integer(dcfg_raw.get("height", 720), "document.height")
    check(16 <= width <= 16384 and 16 <= height <= 16384, "分辨率需在 16..16384 之间")

    std_map = STANDARD_ADAPTER.material_param_map()
    mat_names: set[str] = set()
    materials: list[dict[str, Any]] = []
    for idx, m in enumerate(raw.get("materials", [])):
        ctx = f"materials[{idx}] "
        mname = m.get("name")
        check(isinstance(mname, str) and mname.strip(), f"{ctx}name 不能为空")
        check(mname not in mat_names, f"{ctx}材质名重复: {mname}")
        allowed_m = {"name"} | set(std_map.keys())
        only_fields(m, allowed_m, ctx)
        params: dict[str, Any] = {}
        for k, v in m.items():
            if k == "name":
                continue
            params[k] = STANDARD_ADAPTER.validate_material_value(k, v)
        mat_names.add(mname)
        materials.append({"name": mname, "params": params})

    raw_objs = raw.get("objects", [])
    obj_names: set[str] = set()
    camera_names: set[str] = set()
    objects: list[dict[str, Any]] = []
    for idx, o in enumerate(raw_objs):
        ctx = f"objects[{idx}] "
        name = o.get("name")
        kind = o.get("kind")
        check(isinstance(name, str) and name.strip(), f"{ctx}name 不能为空")
        check(name not in obj_names, f"{ctx}对象名重复（create 要求唯一对象名以便后续编辑引用）: {name}")
        check(isinstance(kind, str) and kind in ALLOWED_KINDS, f"{ctx}不支持的 kind: {kind}（支持: {', '.join(sorted(ALLOWED_KINDS))}）")

        common = {"name", "kind", "parent", "position", "rotation", "scale", "lookAt", "material", "editorMode", "renderMode"}
        kind_fields: dict[str, set[str]] = {
            "null": set(),
            "cube": {"size", "fillet", "filletSub"},
            "sphere": {"radius", "segments"},
            "cylinder": {"radius", "height", "segments", "fillet", "filletSub"},
            "plane": {"width", "height", "subW", "subH"},
            "torus": {"ringRadius", "tubeRadius", "segments", "ringSegments"},
            "cone": {"bottomRadius", "topRadius", "height", "segments"},
            "camera": {"focalLength", "aperture", "fstop", "focusDistance"},
            "light": {"lightType", "color", "brightness", "areaSize", "shadowType"},
            "cloner": {"mode", "count", "step", "offset", "radius"},
        }
        only_fields(o, common | kind_fields[kind], ctx)
        check(not ("rotation" in o and "lookAt" in o), f"{ctx}rotation 与 lookAt 不能同时指定")
        if "lookAt" in o:
            check(kind in ("camera", "light"), f"{ctx}仅 camera 和 light 支持 lookAt")
        if "parent" in o:
            check(isinstance(o["parent"], str) and o["parent"] in obj_names, f"{ctx}parent '{o['parent']}' 必须先于子对象声明")
        if "material" in o:
            check(isinstance(o["material"], str) and o["material"] in mat_names, f"{ctx}引用的材质不存在: {o['material']}")

        entry: dict[str, Any] = {"name": name, "kind": kind, "params": {}}
        if "parent" in o:
            entry["parent"] = o["parent"]
        if "position" in o:
            entry["position"] = vec3(o["position"], ctx + "position")
        if "rotation" in o:
            entry["rotation"] = vec3(o["rotation"], ctx + "rotation")
        if "scale" in o:
            entry["scale"] = vec3(o["scale"], ctx + "scale")
        if "lookAt" in o:
            entry["lookAt"] = vec3(o["lookAt"], ctx + "lookAt")
            check(entry["lookAt"] != entry.get("position", [0, 0, 0]), f"{ctx}lookAt 不能与位置重合")
        if "material" in o:
            entry["material"] = o["material"]
        for mode_k in ("editorMode", "renderMode"):
            if mode_k in o:
                mv = o[mode_k]
                check(not isinstance(mv, bool) and isinstance(mv, int) and mv in (0, 1, 2), f"{ctx}{mode_k} 需为 0/1/2")
                entry[mode_k] = mv

        p = entry["params"]
        if kind == "cube":
            if "size" in o:
                p["size"] = vec3(o["size"], ctx + "size")
            if "fillet" in o:
                p["fillet"] = finite_num(o["fillet"], ctx + "fillet")
            if "filletSub" in o:
                p["filletSub"] = _integer(o["filletSub"], ctx + "filletSub")
        elif kind == "sphere":
            if "radius" in o:
                p["radius"] = finite_num(o["radius"], ctx + "radius")
            if "segments" in o:
                p["segments"] = _integer(o["segments"], ctx + "segments")
        elif kind == "cylinder":
            for fk in ("radius", "height", "fillet"):
                if fk in o:
                    p[fk] = finite_num(o[fk], ctx + fk)
            for ik in ("segments", "filletSub"):
                if ik in o:
                    p[ik] = _integer(o[ik], ctx + ik, 3 if ik == "segments" else 1)
        elif kind == "plane":
            for fk in ("width", "height"):
                if fk in o:
                    p[fk] = finite_num(o[fk], ctx + fk)
            for ik in ("subW", "subH"):
                if ik in o:
                    p[ik] = _integer(o[ik], ctx + ik)
        elif kind == "torus":
            for fk in ("ringRadius", "tubeRadius"):
                if fk in o:
                    p[fk] = finite_num(o[fk], ctx + fk)
            for ik in ("segments", "ringSegments"):
                if ik in o:
                    p[ik] = _integer(o[ik], ctx + ik, 3)
        elif kind == "cone":
            for fk in ("bottomRadius", "topRadius", "height"):
                if fk in o:
                    p[fk] = finite_num(o[fk], ctx + fk)
            if "segments" in o:
                p["segments"] = _integer(o["segments"], ctx + "segments", 3)
        elif kind == "camera":
            camera_names.add(name)
            for fk in ("focalLength", "aperture", "fstop", "focusDistance"):
                if fk in o:
                    p[fk] = finite_num(o[fk], ctx + fk)
        elif kind == "light":
            if "lightType" in o:
                lt = o["lightType"]
                if isinstance(lt, str):
                    check(lt in LIGHT_TYPES, f"{ctx}lightType 需为 omni/spot/distant/area 或整数")
                    p["lightType"] = LIGHT_TYPES[lt]
                else:
                    p["lightType"] = _integer(lt, ctx + "lightType", 0)
                    check(p["lightType"] <= 9, f"{ctx}lightType 越界")
            if "color" in o:
                c = vec3(o["color"], ctx + "color")
                check(all(0.0 <= ch <= 1.0 for ch in c), f"{ctx}color RGB 范围 0..1")
                p["color"] = c
            if "brightness" in o:
                p["brightness"] = finite_num(o["brightness"], ctx + "brightness")
            if "areaSize" in o:
                az = o["areaSize"]
                check(isinstance(az, list) and len(az) == 2, f"{ctx}areaSize 需为 [w, h]")
                p["areaSize"] = [finite_num(az[0], ctx + "areaSize[0]"), finite_num(az[1], ctx + "areaSize[1]")]
            if "shadowType" in o:
                st = o["shadowType"]
                if isinstance(st, str):
                    check(st in SHADOW_TYPES, f"{ctx}shadowType 需为 none/soft/hard/area")
                    p["shadowType"] = SHADOW_TYPES[st]
                else:
                    p["shadowType"] = _integer(st, ctx + "shadowType", 0)
                    check(p["shadowType"] in SHADOW_TYPES.values(), f"{ctx}shadowType 越界")
        elif kind == "cloner":
            mode = o.get("mode", "grid")
            check(mode in ("grid", "linear", "radial"), f"{ctx}cloner mode 需为 grid/linear/radial")
            mode_param = {"grid": "step", "linear": "offset", "radial": "radius"}[mode]
            only_fields(o, common | {"mode", "count", mode_param}, ctx + mode + " ")
            p["mode"] = mode
            if mode == "grid":
                if "count" in o:
                    p["count"] = [_integer(c, ctx + "count") for c in vec3(o["count"], ctx + "count")]
                    check(max(p["count"]) <= 2000000, f"{ctx}grid count 每个维度不能超过 2000000")
                if "step" in o:
                    p["step"] = vec3(o["step"], ctx + "step")
            elif mode == "linear":
                if "count" in o:
                    p["count"] = _integer(o["count"], ctx + "count", 0)
                if "offset" in o:
                    p["offset"] = vec3(o["offset"], ctx + "offset")
            elif mode == "radial":
                if "count" in o:
                    p["count"] = _integer(o["count"], ctx + "count", 0)
                if "radius" in o:
                    p["radius"] = finite_num(o["radius"], ctx + "radius")

        if kind in ("cube", "cylinder"):
            check(p.get("fillet", 0) >= 0, f"{ctx}fillet 不能为负数")
            check("filletSub" not in p or p.get("fillet", 0) > 0, f"{ctx}filletSub 需要正数 fillet")
        obj_names.add(name)
        objects.append(entry)

    active_cam = dcfg_raw.get("activeCamera")
    if active_cam is not None:
        check(isinstance(active_cam, str) and active_cam in camera_names, f"document.activeCamera 不是已声明的摄像机: {active_cam}")

    return {
        "document": {
            "fps": fps,
            "frameRange": frame_range,
            "width": width,
            "height": height,
            "activeCamera": active_cam,
        },
        "materials": materials,
        "objects": objects,
        "takes": raw.get("takes", []),
        "edits": raw.get("edits", []),
        "standardMatMeta": {k: [v.desc_id, v.value_type] for k, v in std_map.items()},
    }


def _num_diff(a: Any, b: Any, tol: float = NUMERIC_TOL) -> bool:
    if isinstance(a, bool) or isinstance(b, bool):
        return a is not b
    if isinstance(a, (int, float)) and isinstance(b, (int, float)):
        return not math.isfinite(a) or not math.isfinite(b) or abs(float(a) - float(b)) > tol
    if isinstance(a, list) and isinstance(b, list) and len(a) == len(b):
        return any(_num_diff(x, y, tol) for x, y in zip(a, b))
    return a != b


def _verify_created_structure(
    snap: dict[str, Any], spec: dict[str, Any], look_at_rotations: dict[str, list[float]] | None = None,
) -> list[dict[str, Any]]:
    """Independently verify EVERY requested field in scene.json against the reloaded snapshot."""
    diffs: list[dict[str, Any]] = []
    d = spec["document"]
    if _num_diff(snap["document"]["fps"], d["fps"], 1e-3):
        diffs.append({"path": "document/fps", "expected": d["fps"], "actual": snap["document"]["fps"]})
    if _num_diff(snap["document"]["minFrame"], d["frameRange"][0], 1e-3):
        diffs.append({"path": "document/minFrame", "expected": d["frameRange"][0], "actual": snap["document"]["minFrame"]})
    if _num_diff(snap["document"]["maxFrame"], d["frameRange"][1], 1e-3):
        diffs.append({"path": "document/maxFrame", "expected": d["frameRange"][1], "actual": snap["document"]["maxFrame"]})

    # Verify active RenderData resolution
    active_rd = next((r for r in snap.get("renderData", []) if r.get("active")), None)
    if active_rd is None:
        diffs.append({"path": "renderData/active", "expected": "present", "actual": None})
    else:
        if _num_diff(active_rd.get("frameRate"), d["fps"]):
            diffs.append({"path": "renderData/frameRate", "expected": d["fps"], "actual": active_rd.get("frameRate")})
        if _num_diff(active_rd.get("width"), d["width"], 1e-2):
            diffs.append({"path": "renderData/width", "expected": d["width"], "actual": active_rd.get("width")})
        if _num_diff(active_rd.get("height"), d["height"], 1e-2):
            diffs.append({"path": "renderData/height", "expected": d["height"], "actual": active_rd.get("height")})

    for section in ("objects", "materials"):
        if len(snap.get(section, [])) != len(spec[section]):
            diffs.append({"path": section + "/count", "expected": len(spec[section]), "actual": len(snap.get(section, []))})
    by_name = {o["name"]: o for o in snap.get("objects", [])}
    mat_by_name = {m["name"]: m for m in snap.get("materials", [])}

    # Verify activeCamera
    if d.get("activeCamera"):
        expected_cam = by_name.get(d["activeCamera"])
        expected_cam_id = expected_cam["id"] if expected_cam else f"missing:{d['activeCamera']}"
        if snap["document"].get("activeCameraId") != expected_cam_id:
            diffs.append({
                "path": "document/activeCameraId",
                "expected": expected_cam_id,
                "actual": snap["document"].get("activeCameraId"),
            })

    # Verify every object: typeId, parentId, transform, visibility, params, material binding
    for ospec in spec["objects"]:
        oname = ospec["name"]
        got = by_name.get(oname)
        if got is None:
            diffs.append({"path": f"objects/{oname}", "expected": "created", "actual": None})
            continue
        expected_tid = KIND_TO_TYPEID[ospec["kind"]]
        if got.get("typeId") != expected_tid:
            diffs.append({"path": f"objects/{oname}/typeId", "expected": expected_tid, "actual": got.get("typeId")})
        expected_parent_id = by_name[ospec["parent"]]["id"] if ospec.get("parent") in by_name else (
            f"missing:{ospec['parent']}" if ospec.get("parent") else None
        )
        if got.get("parentId") != expected_parent_id:
            diffs.append({"path": f"objects/{oname}/parentId", "expected": expected_parent_id, "actual": got.get("parentId")})
        if "position" in ospec and _num_diff(got["transform"]["position"], ospec["position"]):
            diffs.append({"path": f"objects/{oname}/position", "expected": ospec["position"], "actual": got["transform"]["position"]})
        if "scale" in ospec and _num_diff(got["transform"]["scale"], ospec["scale"]):
            diffs.append({"path": f"objects/{oname}/scale", "expected": ospec["scale"], "actual": got["transform"]["scale"]})
        if "rotation" in ospec and _num_diff(got["transform"]["rotationDeg"], ospec["rotation"], 1e-2):
            diffs.append({"path": f"objects/{oname}/rotation", "expected": ospec["rotation"], "actual": got["transform"]["rotationDeg"]})
        if "lookAt" in ospec:
            expected_rot = (look_at_rotations or {}).get(oname)
            actual_rot = got["transform"].get("rotationDeg")
            if expected_rot is None or _num_diff(actual_rot, expected_rot, 1e-2):
                diffs.append({"path": f"objects/{oname}/lookAt/rotationDeg", "expected": expected_rot, "actual": actual_rot})
        for mk in ("editorMode", "renderMode"):
            if mk in ospec and got.get(mk) != ospec[mk]:
                diffs.append({"path": f"objects/{oname}/{mk}", "expected": ospec[mk], "actual": got.get(mk)})

        # Check material binding
        if ospec.get("material"):
            m_rec = mat_by_name.get(ospec["material"])
            m_id = m_rec["id"] if m_rec else f"missing:{ospec['material']}"
            if m_id not in got.get("materialIds", []):
                diffs.append({"path": f"objects/{oname}/material", "expected": m_id, "actual": got.get("materialIds", [])})

        # Check requested params (missing param MUST fail!)
        got_params = got.get("params", {})
        for pk, pv in ospec.get("params", {}).items():
            if pk == "areaSize":
                ax, ay = got_params.get("areaSizeX"), got_params.get("areaSizeY")
                if ax is None or ay is None or _num_diff([ax, ay], pv, 1e-2):
                    diffs.append({"path": f"objects/{oname}/params/areaSize", "expected": pv, "actual": [ax, ay]})
                continue
            if pk not in got_params or _num_diff(got_params[pk], pv, 1e-2):
                diffs.append({"path": f"objects/{oname}/params/{pk}", "expected": pv, "actual": got_params.get(pk)})

    # Verify every material & every requested param (missing param MUST fail!)
    for mspec in spec["materials"]:
        mname = mspec["name"]
        got = mat_by_name.get(mname)
        if got is None:
            diffs.append({"path": f"materials/{mname}", "expected": "created", "actual": None})
            continue
        gparams = got.get("params", {})
        for k, v in mspec["params"].items():
            if k not in gparams or _num_diff(gparams[k], v):
                diffs.append({"path": f"materials/{mname}/{k}", "expected": v, "actual": gparams.get(k)})
    return diffs


def run_create(scene_file: pathlib.Path, out_dir: pathlib.Path) -> dict[str, Any]:
    raw = read_json(scene_file)
    spec = validate_scene_spec(raw)

    out_dir = out_dir.resolve()
    check(not out_dir.exists() or not any(out_dir.iterdir()), f"创建场景需要空输出目录: {out_dir}")
    audit_dir = out_dir / "audit"
    audit_dir.mkdir(parents=True, exist_ok=True)
    pending_c4d = out_dir / "pending.c4d"
    result_c4d = out_dir / "result.c4d"
    report_path = audit_dir / "report.json"
    (audit_dir / "scene.json").write_text(json.dumps(raw, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    report: dict[str, Any] = {
        "schema": SCHEMA,
        "command": "create",
        "method": "reopen-and-compare",
        "status": "pending",
        "phase": "create",
        "numericTolerance": NUMERIC_TOL,
        "differences": [],
        "calls": [],
    }
    sess = C4DSession()
    renderer_cfg = export_host_renderer_config()

    try:
        # Step 1: Build completely offscreen on a fresh BaseDocument and save pending.c4d
        created = sess.run_host_json(
            HOST_CREATE_SCRIPT,
            {**spec, "savePath": str(pending_c4d)},
            timeout_seconds=45.0,
        )

        # Step 2: Reload offscreen and verify created structure against scene.json
        report["phase"] = "snapshot-created"
        prior = sess.run_host_json(
            get_host_script(),
            {"op": "snapshot", "filePath": str(pending_c4d), "rendererConfig": renderer_cfg},
        )
        struct_diffs = _verify_created_structure(prior, spec, created.get("lookAtRotations"))
        if struct_diffs:
            report["differences"] = struct_diffs
            raise RuntimeError(f"新建场景结构校验不符（{len(struct_diffs)} 处），请查 audit/report.json")

        # Step 3: Optional takes / edits applied offscreen on pending.c4d
        compiled: dict[str, Any] = {"takes": [], "ops": []}
        if spec["takes"] or spec["edits"]:
            report["phase"] = "apply-edits"
            edit_doc = {
                "schema": SCHEMA,
                "base": "create",
                "takes": spec["takes"],
                "edits": spec["edits"],
            }
            compiled = compile_plan(prior, edit_doc)
            report["changes"] = preview_plan(compiled)
            sess.run_host_json(
                get_host_script(),
                {
                    "op": "apply",
                    "filePath": str(pending_c4d),
                    "takes": compiled["takes"],
                    "ops": compiled["ops"],
                    "savePath": str(pending_c4d),
                },
            )

        # Step 4: Mandatory offscreen reload & full diff verification
        report["phase"] = "verify"
        after = sess.run_host_json(
            get_host_script(),
            {"op": "snapshot", "filePath": str(pending_c4d), "rendererConfig": renderer_cfg},
        )
        (audit_dir / "after.json").write_text(json.dumps(after, ensure_ascii=False) + "\n", encoding="utf-8")

        diffs = differences(prior, after, compiled, ignore_doc_path=True)
        report["differences"] = diffs
        check(not diffs, f"创建重开后回读不符（{len(diffs)} 处差异），请查 audit/report.json")

        pending_c4d.rename(result_c4d)
        report["status"] = "passed"
        report["phase"] = "complete"
        report["counts"] = {
            "objects": len(after["objects"]),
            "materials": len(after["materials"]),
            "takes": len(after["takes"]),
            "ops": len(compiled["ops"]),
        }
    except Exception as ex:
        report["status"] = "failed"
        report["error"] = str(ex)
        raise
    finally:
        report["calls"] = sess.calls
        report_path.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return report
