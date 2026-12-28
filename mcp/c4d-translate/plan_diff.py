"""Offline declarative edit planner, curve math, summary inspector, and full snapshot differ."""

from __future__ import annotations

import copy
import fnmatch
import math
from collections import Counter
from typing import Any

from renderers import all_external_signatures, get_adapter

SCHEMA = "c4d-translate/1"
NUMERIC_TOL = 1e-4

VECTOR_CHANNELS: dict[str, tuple[str, ...]] = {
    "position": ("position.x", "position.y", "position.z"),
    "rotation": ("rotation.h", "rotation.p", "rotation.b"),
    "scale": ("scale.x", "scale.y", "scale.z"),
}

CHANNEL_DESCIDS: dict[str, tuple[str, str]] = {
    "position.x": ("903.1000", "raw"),
    "position.y": ("903.1001", "raw"),
    "position.z": ("903.1002", "raw"),
    "rotation.h": ("904.1000", "deg"),
    "rotation.p": ("904.1001", "deg"),
    "rotation.b": ("904.1002", "deg"),
    "scale.x": ("905.1000", "raw"),
    "scale.y": ("905.1001", "raw"),
    "scale.z": ("905.1002", "raw"),
    "editorMode": ("901", "raw"),
    "renderMode": ("902", "raw"),
    "focalLength": ("500", "raw"),
    "brightness": ("90001", "raw"),
}

DESCID_TO_CHANNEL: dict[str, str] = {did: ch for ch, (did, _u) in CHANNEL_DESCIDS.items()}

TYPED_TRACK_OBJECT_TYPES: dict[str, tuple[int, str]] = {
    "focalLength": (5103, "摄像机"),
    "brightness": (5102, "灯光"),
}

CAMERA_PARAM_META: dict[str, tuple[str, str, float | None, float | None]] = {
    "focalLength": ("500", "float", 1.0, 5000.0),
    "aperture": ("1006", "float", 0.1, 1000.0),
    "filmOffsetX": ("1118", "float", -10.0, 10.0),
    "filmOffsetY": ("1119", "float", -10.0, 10.0),
    "fstop": ("1201", "float", 0.1, 128.0),
    "focusDistance": ("1010", "float", 0.0, 1e9),
}

LIGHT_PARAM_META: dict[str, tuple[str, str, float | None, float | None]] = {
    "color": ("90000", "rgb", 0.0, 1.0),
    "brightness": ("90001", "float", 0.0, 1e6),
    "lightType": ("90002", "int", 0, 20),
    "areaSizeX": ("100010", "float", 0.0, 1e7),
    "areaSizeY": ("100011", "float", 0.0, 1e7),
}


def check(cond: Any, msg: str) -> None:
    if not cond:
        raise ValueError(msg)


def only_fields(obj: Any, allowed: set[str], ctx: str = "") -> None:
    check(isinstance(obj, dict), f"{ctx}应为 JSON 对象")
    unknown = sorted(set(obj.keys()) - allowed)
    check(not unknown, f"{ctx}包含未知字段: {', '.join(unknown)}")


def finite_num(v: Any, label: str = "数值") -> float:
    check(not isinstance(v, bool) and isinstance(v, (int, float)) and math.isfinite(v), f"{label}必须为有限数字: {v}")
    return float(v)


def vec3(v: Any, label: str = "向量") -> list[float]:
    check(isinstance(v, list) and len(v) == 3, f"{label}需要 3 个分量 [x, y, z]")
    return [finite_num(c, label) for c in v]


def round6(v: float) -> float:
    check(math.isfinite(v), "计算结果超过有效数值范围")
    r = round(float(v), 6)
    return 0.0 if r == 0.0 else r


def _find_duplicate_ids(model: dict[str, Any]) -> list[str]:
    dups: list[str] = []
    for section in ("objects", "materials", "layers", "takes"):
        seen: set[str] = set()
        for item in model.get(section, []):
            uid = item.get("id")
            if uid in seen:
                dups.append(f"{section}:{uid}")
            seen.add(uid)
    return dups


def assert_unique_ids(model: dict[str, Any]) -> None:
    dups = _find_duplicate_ids(model)
    check(not dups, f"快照存在重复 ID（拒绝继续操作以防写错目标）: {', '.join(dups[:6])}")


def resolve_unique_object(model: dict[str, Any], selector: str) -> dict[str, Any]:
    check(isinstance(selector, str) and selector.strip(), "对象选择器不能为空")
    objs = model.get("objects", [])
    by_id = [o for o in objs if o["id"] == selector]
    if len(by_id) == 1:
        return by_id[0]
    if len(by_id) > 1:
        raise ValueError(f"快照中对象 ID 重复: {selector}")
    by_path = [o for o in objs if o["path"] == selector]
    by_name = [o for o in objs if o["name"] == selector]
    if len(by_path) == 1:
        if any(o["id"] != by_path[0]["id"] for o in by_name):
            raise ValueError(f"对象路径 '{selector}' 与其他对象名称重名，请改用唯一 ID")
        return by_path[0]
    if len(by_path) > 1:
        ids = ", ".join(o["id"] for o in by_path[:6])
        raise ValueError(f"对象路径重名 '{selector}'，请改用唯一 ID（候选: {ids}）")
    if len(by_name) == 1:
        return by_name[0]
    if len(by_name) > 1:
        ids = ", ".join(o["id"] for o in by_name[:6])
        raise ValueError(f"对象名重名 '{selector}'，请改用完整路径或唯一 ID（候选: {ids}）")
    raise ValueError(f"找不到对象: {selector}")


def resolve_objects(model: dict[str, Any], selector: str | list[str]) -> list[dict[str, Any]]:
    items = selector if isinstance(selector, list) else [selector]
    check(items, "对象列表不能为空")
    objs = model.get("objects", [])
    selected: list[dict[str, Any]] = []
    seen: set[str] = set()
    for pat in items:
        check(isinstance(pat, str) and pat.strip(), "对象选择器必须为非空字符串")
        # IDs encode names verbatim apart from path separators and occurrence markers.
        if ("*" in pat or "?" in pat) and not pat.startswith("obj:"):
            matched = [
                o for o in objs if fnmatch.fnmatchcase(o["path"], pat) or fnmatch.fnmatchcase(o["name"], pat)
            ]
            check(matched, f"通配符未命中任何对象: {pat}")
        else:
            matched = [resolve_unique_object(model, pat)]
        for o in matched:
            check(o["id"] not in seen, f"同一条规则重复命中对象: {o['path']} ({o['id']})")
            seen.add(o["id"])
            selected.append(o)
    return selected


def resolve_unique_material(model: dict[str, Any], selector: str) -> dict[str, Any]:
    check(isinstance(selector, str) and selector.strip(), "材质选择器不能为空")
    mats = model.get("materials", [])
    by_id = [m for m in mats if m["id"] == selector]
    if len(by_id) == 1:
        return by_id[0]
    if len(by_id) > 1:
        raise ValueError(f"快照中材质 ID 重复: {selector}")
    by_name = [m for m in mats if m["name"] == selector]
    if len(by_name) == 1:
        return by_name[0]
    if len(by_name) > 1:
        ids = ", ".join(m["id"] for m in by_name[:6])
        raise ValueError(f"材质重名 '{selector}'，请改用唯一 ID（候选: {ids}）")
    raise ValueError(f"找不到材质: {selector}")


def _canonical_channel_for_guard(key_name: str, desc_id: str | None = None) -> str:
    if desc_id and desc_id in DESCID_TO_CHANNEL:
        return DESCID_TO_CHANNEL[desc_id]
    if key_name.startswith("param:"):
        raw_did = key_name[6:]
        if raw_did in DESCID_TO_CHANNEL:
            return DESCID_TO_CHANNEL[raw_did]
    return key_name


def _check_driver_block(obj: dict[str, Any], channel: str, desc_id: str | None = None) -> None:
    check(not obj.get("locked"), f"对象 {obj['path']} 位于锁定图层，禁止修改")
    chan = _canonical_channel_for_guard(channel, desc_id)
    drivers = obj.get("drivers", [])
    if "protection-tag" in drivers or "constraint-tag" in drivers:
        if chan.startswith(("position", "rotation", "scale")):
            raise ValueError(f"对象 {obj['path']} 受保护/约束标签控制（{', '.join(drivers)}），禁止直接改变换")
    if "align-to-spline" in drivers and chan.startswith(("position", "rotation")):
        raise ValueError(f"对象 {obj['path']} 受 Align to Spline 标签驱动，禁止直接改位置或旋转")
    if "target-tag" in drivers and chan.startswith("rotation"):
        raise ValueError(f"对象 {obj['path']} 挂有目标标签（target-tag），旋转会被标签覆写；请先移除标签或改目标对象")


def _get_static_transform_value(obj: dict[str, Any], channel: str) -> float:
    tr = obj["transform"]
    base, axis = channel.split(".")
    idx = {"x": 0, "y": 1, "z": 2, "h": 0, "p": 1, "b": 2}[axis]
    if base == "position":
        return float(tr["position"][idx])
    if base == "rotation":
        return float(tr["rotationDeg"][idx])
    if base == "scale":
        return float(tr["scale"][idx])
    raise ValueError(f"不支持的变换通道: {channel}")


def _build_new_keys(
    raw_keys: Any,
    ease: str,
    delay: float,
    gain: float,
    offset: float,
    pivot: float,
) -> list[dict[str, Any]]:
    check(isinstance(raw_keys, list) and 1 <= len(raw_keys) <= 2000, "keys 需要 1..2000 个关键帧")
    check(ease in ("smooth", "linear", "step"), "ease 仅支持 smooth、linear 或 step")
    out: list[dict[str, Any]] = []
    prev_f = -math.inf
    for row in raw_keys:
        check(isinstance(row, list) and len(row) == 2, "单轴 keys 每项格式为 [帧, 值]")
        f = round6(finite_num(row[0], "帧号") + delay)
        check(f > prev_f + 1e-6, f"关键帧必须严格递增: {f} <= {prev_f}")
        prev_f = f
        v = round6(pivot + (finite_num(row[1], "键值") - pivot) * gain + offset)
        entry: dict[str, Any] = {
            "frame": f,
            "value": v,
            "interp": "spline" if ease == "smooth" else ease,
        }
        if ease == "smooth":
            entry["flags"] = {
                "auto": True,
                "clamp": True,
                "break": False,
                "lockO": False,
                "lockT": False,
                "lockL": False,
                "weighted": False,
            }
            entry["_autoTangents"] = True
        out.append(entry)
    return out


def _adjust_existing_keys(
    existing_keys: list[dict[str, Any]],
    *,
    category: str,
    gain: float,
    offset: float,
    pivot: float,
    shift: float,
    frames: list[float] | None,
) -> list[dict[str, Any]]:
    check(category == "value", "DATA 轨不支持调幅/偏移，请使用 keys 或 value")
    lo, hi = (-math.inf, math.inf) if frames is None else (frames[0], frames[1])
    out = copy.deepcopy(existing_keys)
    matched = 0
    prev_f = -math.inf
    for k in out:
        in_range = k["frame"] >= lo - 1e-6 and k["frame"] <= hi + 1e-6
        if in_range:
            matched += 1
            k["frame"] = round6(k["frame"] + shift)
            k["value"] = round6(pivot + (float(k["value"]) - pivot) * gain + offset)
            if k.get("interp") == "spline" and "tangents" in k and not k.get("flags", {}).get("auto", False):
                tl, vl, tr_, vr = k["tangents"]
                k["tangents"] = [round6(tl), round6(vl * gain), round6(tr_), round6(vr * gain)]
        check(k["frame"] > prev_f + 1e-5, f"移键导致关键帧碰撞或交叉（帧 {k['frame']}）")
        prev_f = k["frame"]
    check(matched > 0, "frames 选区内没有命中任何关键帧")
    return out


def compile_plan(model: dict[str, Any], doc: dict[str, Any]) -> dict[str, Any]:
    """Validate an edit.ai.json offline and compile concrete operations."""
    assert_unique_ids(model)
    only_fields(doc, {"schema", "base", "takes", "document", "edits"}, "编辑文件 ")
    check(doc.get("schema") == SCHEMA, f"schema 不匹配，期望 {SCHEMA}")
    check(isinstance(doc.get("edits", []), list), "edits 必须为数组")

    check(isinstance(doc.get("takes", []), list), "takes 必须为数组")
    # The host addresses Takes and RenderData by name. Reject ambiguity only
    # for referenced names, so unrelated edits in such scenes remain possible.
    take_counts = Counter(t["name"] for t in model.get("takes", []))
    planned_takes: list[dict[str, Any]] = []
    take_names = set(take_counts)
    main_take_names = {t["name"] for t in model.get("takes", []) if t.get("isMain")}
    rd_counts = Counter(r["name"] for r in model.get("renderData", []))

    def require_take(name: Any, field: str, *, override: bool = False) -> None:
        check(isinstance(name, str) and name.strip() and name in take_names, f"{field} Take 不存在: {name}")
        check(take_counts[name] <= 1, f"{field} Take 重名，无法唯一定位: {name}")
        check(not override or name not in main_take_names, f"{field} 禁止覆写主 Take: {name}")

    for idx, tk in enumerate(doc.get("takes", [])):
        ctx = f"takes[{idx}] "
        only_fields(tk, {"name", "parent", "copy", "camera", "renderData"}, ctx)
        tname = tk.get("name")
        check(isinstance(tname, str) and tname.strip(), f"{ctx}name 不能为空")
        check(tname not in take_names, f"{ctx}Take 名已存在: {tname}")
        parent = tk.get("parent")
        if parent is not None:
            require_take(parent, ctx + "parent")
        copy_src = tk.get("copy")
        if copy_src is not None:
            require_take(copy_src, ctx + "copy")
        cam_id = None
        if tk.get("camera") is not None:
            cam_obj = resolve_unique_object(model, tk["camera"])
            check(cam_obj["typeId"] == 5103, f"{ctx}对象不是摄像机: {cam_obj['path']}")
            cam_id = cam_obj["id"]
        rd_name = tk.get("renderData")
        if rd_name is not None:
            check(isinstance(rd_name, str) and rd_name.strip() and rd_counts[rd_name] == 1,
                  f"{ctx}RenderData 不存在或重名: {rd_name}")
        take_names.add(tname)
        planned_takes.append({
            "name": tname,
            "parent": parent,
            "copy": copy_src,
            "cameraId": cam_id,
            "renderDataName": rd_name,
        })

    ops: list[dict[str, Any]] = []
    seen_targets: set[str] = set()

    def register_target(keys: str | list[str], op: dict[str, Any]) -> None:
        key_list = [keys] if isinstance(keys, str) else list(keys)
        for k in key_list:
            check(k not in seen_targets, f"同一目标被重复编辑: {k}")
        for k in key_list:
            seen_targets.add(k)
        ops.append(op)

    # Optional document-level settings
    doc_cfg = doc.get("document")
    if doc_cfg is not None:
        only_fields(doc_cfg, {"activeCamera", "activeTake", "frameRange"}, "document ")
        if "activeCamera" in doc_cfg:
            cam = resolve_unique_object(model, doc_cfg["activeCamera"])
            check(cam["typeId"] == 5103, f"document.activeCamera 不是摄像机: {cam['path']}")
            register_target("doc/activeCamera", {
                "kind": "document_setting",
                "field": "activeCameraId",
                "prior": model["document"].get("activeCameraId"),
                "after": cam["id"],
                "label": cam["path"],
            })
        if "activeTake" in doc_cfg:
            tname = doc_cfg["activeTake"]
            require_take(tname, "document.activeTake")
            register_target("doc/activeTake", {
                "kind": "document_setting",
                "field": "activeTakeName",
                "prior": next((t["name"] for t in model.get("takes", []) if t["id"] == model["document"].get("activeTakeId")), None),
                "after": tname,
            })
        if "frameRange" in doc_cfg:
            fr = doc_cfg["frameRange"]
            check(isinstance(fr, list) and len(fr) == 2, "document.frameRange 需要 [start, end]")
            s0, s1 = finite_num(fr[0], "start"), finite_num(fr[1], "end")
            check(s1 >= s0, "document.frameRange 结束帧不能小于起始帧")
            register_target("doc/frameRange", {
                "kind": "document_setting",
                "field": "frameRange",
                "prior": [model["document"]["minFrame"], model["document"]["maxFrame"]],
                "after": [round6(s0), round6(s1)],
            })

    # Edits
    for idx, e in enumerate(doc.get("edits", [])):
        ctx = f"edits[{idx}] "
        check(isinstance(e, dict), f"{ctx}必须为对象")
        has_obj = "object" in e
        has_mat = "material" in e
        check(has_obj != has_mat, f"{ctx}必须且只能指定 object 或 material 之一")

        if has_mat:
            only_fields(e, {"material", "param", "value", "clearShader", "take"}, ctx)
            mat = resolve_unique_material(model, e["material"])
            if mat.get("opaque"):
                sig = all_external_signatures().get(mat.get("renderer", ""))
                hint = sig["notice"] if sig else f"材质 {mat['name']} 为未接入的 opaque 渲染器材质（{mat.get('renderer')}），禁止写入。"
                raise ValueError(f"{ctx}{hint}")
            adapter = get_adapter(mat["renderer"])
            pkey = e.get("param")
            check(isinstance(pkey, str) and pkey, f"{ctx}缺少 param")
            check("value" in e, f"{ctx}材质编辑缺少 value")
            validated = adapter.validate_material_value(pkey, e["value"])
            spec = adapter.material_param_map()[pkey]
            links = mat.get("shaderLinks", {})
            linked = pkey in links
            shader_name = links.get(pkey) or "未命名"
            if "clearShader" in e:
                check(isinstance(e["clearShader"], bool), f"{ctx}clearShader 必须为 JSON 布尔值 true 或 false")
            clear_shader = bool(e.get("clearShader", False))
            tk_name = e.get("take")
            if "take" in e:
                require_take(tk_name, ctx, override=True)
                check(not clear_shader, f"{ctx}Take 覆写不支持 clearShader，请在主材质上解除 Shader 链接")
                if linked:
                    raise ValueError(
                        f"{ctx}材质 {mat['name']}.{pkey} 上挂有 Shader 链接（{shader_name}），Take 内无法单独解除链接，请先在主材质解除"
                    )
                register_target(f"take/{tk_name}/{mat['id']}/{spec.desc_id}", {
                    "kind": "take_override",
                    "takeName": tk_name,
                    "targetId": mat["id"],
                    "targetName": mat["name"],
                    "param": pkey,
                    "descId": spec.desc_id,
                    "valueType": spec.value_type,
                    "unit": "raw",
                    "prior": mat.get("params", {}).get(pkey),
                    "after": validated,
                })
            else:
                if linked and not clear_shader:
                    raise ValueError(
                        f"{ctx}材质 {mat['name']}.{pkey} 上挂有 Shader 链接（{shader_name}），直接改值会被遮挡；若确需改为纯值请加 \"clearShader\": true"
                    )
                register_target(f"mat/{mat['id']}/{spec.desc_id}", {
                    "kind": "material_param",
                    "targetId": mat["id"],
                    "targetName": mat["name"],
                    "renderer": mat["renderer"],
                    "param": pkey,
                    "descId": spec.desc_id,
                    "valueType": spec.value_type,
                    "clearShaderLinkId": spec.shader_link_id if (linked and clear_shader) else None,
                    "prior": mat.get("params", {}).get(pkey),
                    "after": validated,
                })
            continue

        # Object Take override
        if "take" in e:
            only_fields(e, {"object", "take", "track", "param", "value"}, ctx)
            tk_name = e["take"]
            require_take(tk_name, ctx, override=True)
            check(("param" in e) != ("track" in e), f"{ctx}Take 覆写需指定 param 或 track 之一")
            key_name = e.get("param") or e.get("track")
            check(isinstance(key_name, str) and key_name, f"{ctx}Take 覆写需指定 param 或 track")
            check("value" in e, f"{ctx}Take 覆写需指定 value")
            for obj in resolve_objects(model, e["object"]):
                did, vtype, unit, val = _resolve_single_param(obj, key_name, e["value"], ctx, allow_transform=True, allow_raw_descid=True)
                _check_driver_block(obj, key_name, did)
                register_target(f"take/{tk_name}/{obj['id']}/{did}", {
                    "kind": "take_override",
                    "takeName": tk_name,
                    "targetId": obj["id"],
                    "targetPath": obj["path"],
                    "param": key_name,
                    "descId": did,
                    "valueType": vtype,
                    "unit": unit,
                    "after": val,
                })
            continue

        # Static object param edit
        if "param" in e:
            only_fields(e, {"object", "param", "value"}, ctx)
            check("value" in e, f"{ctx}对象参数编辑需指定 value")
            pkey = e["param"]
            check(isinstance(pkey, str) and pkey, f"{ctx}缺少 param")
            for obj in resolve_objects(model, e["object"]):
                did, vtype, unit, val = _resolve_single_param(obj, pkey, e["value"], ctx, allow_transform=False, allow_raw_descid=False)
                _check_driver_block(obj, pkey, did)
                for tr in obj.get("tracks", {}).values():
                    if tr["descId"] == did or tr["descId"].startswith(did + "."):
                        check(not tr.get("block") and not tr.get("count"),
                              f"{ctx}{obj['path']}.{pkey} 已有动画或受保护，不能用静态参数覆盖")
                prior = obj.get("editorMode") if pkey == "editorMode" else (
                    obj.get("renderMode") if pkey == "renderMode" else obj.get("params", {}).get(pkey)
                )
                register_target(f"obj/{obj['id']}/did/{did}", {
                    "kind": "object_param",
                    "targetId": obj["id"],
                    "targetPath": obj["path"],
                    "param": pkey,
                    "descId": did,
                    "valueType": vtype,
                    "unit": unit,
                    "prior": prior,
                    "after": val,
                })
            continue

        # Track / Transform edit
        only_fields(
            e,
            {"object", "track", "value", "keys", "ease", "gain", "offset", "pivot", "delay", "stagger", "falloff", "shift", "frames"},
            ctx,
        )
        track = e.get("track")
        check(isinstance(track, str) and track, f"{ctx}缺少 track 或 param")
        has_keys = "keys" in e
        has_val = "value" in e
        check(not (has_keys and has_val), f"{ctx}keys 和 value 不能同时指定")
        if has_keys:
            check("shift" not in e and "frames" not in e,
                  f"{ctx}keys 替换整轨，不能与 shift 或 frames 混用；新键延迟请用 delay")
        has_mod = any(k in e for k in ("gain", "offset", "shift", "falloff"))
        check(has_keys or has_val or has_mod, f"{ctx}缺少有效改动（value / keys / gain / offset / shift）")
        if not has_keys:
            for k in ("ease", "delay", "stagger"):
                check(k not in e, f"{ctx}{k} 仅可与 keys 一起使用")
        if has_val:
            check(not has_mod and "pivot" not in e and "frames" not in e, f"{ctx}value 仅用于直接设静态值")

        frames_span = None
        if "frames" in e:
            fr = e["frames"]
            check(isinstance(fr, list) and len(fr) == 2, f"{ctx}frames 格式为 [start, end]")
            lo, hi = finite_num(fr[0], "frames[0]"), finite_num(fr[1], "frames[1]")
            check(hi >= lo, f"{ctx}frames 区间倒序")
            frames_span = [lo, hi]

        targets = resolve_objects(model, e["object"])
        base_gain = finite_num(e.get("gain", 1.0), "gain")
        falloff = finite_num(e.get("falloff", 1.0), "falloff")
        delay0 = finite_num(e.get("delay", 0.0), "delay")
        stagger = finite_num(e.get("stagger", 0.0), "stagger")
        shift = finite_num(e.get("shift", 0.0), "shift")
        ease = e.get("ease", "smooth")

        for i, obj in enumerate(targets):
            try:
                gain_i = base_gain * (falloff ** i)
            except OverflowError as ex:
                raise ValueError(f"{ctx}falloff 计算溢出") from ex
            delay_i = delay0 + i * stagger

            # Vector shorthand (position / rotation / scale)
            if track in VECTOR_CHANNELS:
                sub_channels = VECTOR_CHANNELS[track]
                _check_driver_block(obj, track)
                if has_keys:
                    check(isinstance(e["keys"], list) and len(e["keys"]) >= 1, f"{ctx}keys 不能为空")
                    off_v = vec3(e["offset"], "offset") if "offset" in e else [0.0, 0.0, 0.0]
                    piv_default = [1.0, 1.0, 1.0] if track == "scale" else [0.0, 0.0, 0.0]
                    if track == "position" and abs(gain_i - 1.0) > 1e-9:
                        check("pivot" in e, f"{ctx}位置调幅必须明确指定 pivot [x, y, z]")
                    piv_v = vec3(e["pivot"], "pivot") if "pivot" in e else piv_default
                    per_axis_raw: list[list[list[Any]]] = [[], [], []]
                    for row in e["keys"]:
                        check(isinstance(row, list) and len(row) == 4, f"{ctx}向量轨道 {track} 每键需为 [帧, x, y, z]")
                        for ax in range(3):
                            per_axis_raw[ax].append([row[0], row[ax + 1]])
                    for ax, ch in enumerate(sub_channels):
                        existing = obj["tracks"].get(ch)
                        if existing and existing.get("block"):
                            raise ValueError(f"{ctx}{obj['path']}.{ch} 受保护: {existing['block']}")
                        did, unit = CHANNEL_DESCIDS[ch]
                        after_keys = _build_new_keys(per_axis_raw[ax], ease, delay_i, gain_i, off_v[ax], piv_v[ax])
                        register_target(f"obj/{obj['id']}/did/{did}", {
                            "kind": "track_keys",
                            "targetId": obj["id"],
                            "targetPath": obj["path"],
                            "track": ch,
                            "descId": did,
                            "category": "value",
                            "unit": unit,
                            "replace": True,
                            "ease": ease,
                            "priorCount": existing["count"] if existing else 0,
                            "afterKeys": after_keys,
                        })
                else:
                    check("shift" not in e and "frames" not in e, f"{ctx}shift 和 frames 仅用于已有单轴关键帧")
                    for ch in sub_channels:
                        existing = obj["tracks"].get(ch)
                        check(not existing or not existing.get("block"), f"{ctx}{obj['path']}.{ch} 受保护")
                        check(not existing or existing["count"] == 0, f"{ctx}{obj['path']}.{ch} 已有关键帧，请按单轴或使用 keys 修改")
                    prior_vec = list(obj["transform"]["rotationDeg" if track == "rotation" else track])
                    if has_val:
                        after_vec = [round6(c) for c in vec3(e["value"], "value")]
                    else:
                        off_v = vec3(e["offset"], "offset") if "offset" in e else [0.0, 0.0, 0.0]
                        piv_default = [1.0, 1.0, 1.0] if track == "scale" else [0.0, 0.0, 0.0]
                        if track == "position" and abs(gain_i - 1.0) > 1e-9:
                            check("pivot" in e, f"{ctx}位置调幅必须明确指定 pivot [x, y, z]")
                        piv_v = vec3(e["pivot"], "pivot") if "pivot" in e else piv_default
                        after_vec = [round6(piv_v[a] + (prior_vec[a] - piv_v[a]) * gain_i + off_v[a]) for a in range(3)]
                    axis_conflict_keys = [f"obj/{obj['id']}/did/{CHANNEL_DESCIDS[ch][0]}" for ch in sub_channels]
                    register_target(axis_conflict_keys, {
                        "kind": "transform_static",
                        "targetId": obj["id"],
                        "targetPath": obj["path"],
                        "component": track,
                        "prior": prior_vec,
                        "after": after_vec,
                    })
                continue

            # Single-axis or indexed track
            existing = obj["tracks"].get(track)
            if track in TYPED_TRACK_OBJECT_TYPES:
                req_tid, req_label = TYPED_TRACK_OBJECT_TYPES[track]
                check(obj["typeId"] == req_tid, f"{ctx}轨道 {track} 仅适用于{req_label}，对象 {obj['path']} 是 {obj['typeName']}")
            if track in CHANNEL_DESCIDS:
                did, unit = CHANNEL_DESCIDS[track]
                category = "data" if track in ("editorMode", "renderMode") else "value"
            elif existing is not None:
                did = existing["descId"]
                unit = existing.get("unit", "raw")
                category = existing.get("category", "value")
            else:
                raise ValueError(f"{ctx}对象 {obj['path']} 不存在轨道: {track}")

            _check_driver_block(obj, track, did)
            if existing and existing.get("block"):
                raise ValueError(f"{ctx}{obj['path']}.{track} 受保护: {existing['block']}")

            piv_default = 1.0 if track.startswith("scale.") else 0.0
            if track.startswith("position.") and abs(gain_i - 1.0) > 1e-9:
                check("pivot" in e, f"{ctx}位置调幅必须明确指定 pivot")
            piv = finite_num(e["pivot"], "pivot") if "pivot" in e else piv_default
            off = finite_num(e["offset"], "offset") if "offset" in e else 0.0

            if has_keys:
                if category == "data":
                    check(isinstance(e["keys"], list) and 1 <= len(e["keys"]) <= 2000, f"{ctx}DATA 轨 keys 需要 1..2000 个关键帧")
                    check(not {"gain", "pivot", "falloff", "offset"}.intersection(e),
                          f"{ctx}DATA 轨不支持调幅或偏移")
                    check(e.get("ease", "step") == "step", f"{ctx}DATA 轨只支持 step 插值")
                    after_keys = []
                    prev_f = -math.inf
                    for row in e["keys"]:
                        check(isinstance(row, list) and len(row) == 2, f"{ctx}DATA 轨每键为 [帧, 值]")
                        f = round6(finite_num(row[0], "帧号") + delay_i)
                        check(f > prev_f + 1e-6, f"{ctx}关键帧必须严格递增")
                        prev_f = f
                        if track in ("editorMode", "renderMode"):
                            _resolve_single_param(obj, track, row[1], ctx)
                        after_keys.append({"frame": f, "value": row[1], "interp": "step"})
                else:
                    after_keys = _build_new_keys(e["keys"], ease, delay_i, gain_i, off, piv)
                    if track in TYPED_TRACK_OBJECT_TYPES:
                        for key in after_keys:
                            _resolve_single_param(obj, track, key["value"], ctx)
                register_target(f"obj/{obj['id']}/did/{did}", {
                    "kind": "track_keys",
                    "targetId": obj["id"],
                    "targetPath": obj["path"],
                    "track": track,
                    "descId": did,
                    "category": category,
                    "unit": unit,
                    "replace": True,
                    "ease": "step" if category == "data" else ease,
                    "priorCount": existing["count"] if existing else 0,
                    "afterKeys": after_keys,
                })
            elif existing and existing["count"] > 0:
                check(not has_val, f"{ctx}{obj['path']}.{track} 已有关键帧，不能用静态 value 覆盖")
                after_keys = _adjust_existing_keys(
                    existing["keys"],
                    category=category,
                    gain=gain_i,
                    offset=off,
                    pivot=piv,
                    shift=shift,
                    frames=frames_span,
                )
                if track in TYPED_TRACK_OBJECT_TYPES:
                    for original, key in zip(existing["keys"], after_keys):
                        if original["value"] != key["value"]:
                            _resolve_single_param(obj, track, key["value"], ctx)
                register_target(f"obj/{obj['id']}/did/{did}", {
                    "kind": "track_keys",
                    "targetId": obj["id"],
                    "targetPath": obj["path"],
                    "track": track,
                    "descId": did,
                    "category": category,
                    "unit": unit,
                    "replace": False,
                    "ease": "preserve",
                    "priorCount": existing["count"],
                    "afterKeys": after_keys,
                })
            else:
                check("shift" not in e and "frames" not in e, f"{ctx}shift 和 frames 仅用于已有关键帧")
                check(track.startswith(("position.", "rotation.", "scale.")), f"{ctx}{obj['path']}.{track} 无关键帧，请用 param 字段修改静态参数")
                prior_v = _get_static_transform_value(obj, track)
                after_v = round6(finite_num(e["value"], "value")) if has_val else round6(piv + (prior_v - piv) * gain_i + off)
                register_target(f"obj/{obj['id']}/did/{did}", {
                    "kind": "transform_static",
                    "targetId": obj["id"],
                    "targetPath": obj["path"],
                    "component": track,
                    "prior": prior_v,
                    "after": after_v,
                })

    return {"takes": planned_takes, "ops": ops}


def _resolve_single_param(
    obj: dict[str, Any],
    pkey: str,
    raw_val: Any,
    ctx: str,
    *,
    allow_transform: bool = False,
    allow_raw_descid: bool = False,
) -> tuple[str, str, str, Any]:
    if pkey in ("editorMode", "renderMode"):
        check(not isinstance(raw_val, bool) and isinstance(raw_val, int) and raw_val in (0, 1, 2), f"{ctx}{pkey} 必须为 0(开)/1(关)/2(默认)")
        return CHANNEL_DESCIDS[pkey][0], "int", "raw", raw_val
    if pkey in CHANNEL_DESCIDS and pkey.startswith(("position.", "rotation.", "scale.")):
        check(allow_transform, f"{ctx}变换通道 {pkey} 请使用 track 字段修改（以确保角度单位与保护检查一致）")
        did, unit = CHANNEL_DESCIDS[pkey]
        return did, "float", unit, round6(finite_num(raw_val, pkey))
    if obj["typeId"] == 5103 and pkey in CAMERA_PARAM_META:
        did, vtype, lo, hi = CAMERA_PARAM_META[pkey]
        v = round6(finite_num(raw_val, pkey))
        check((lo is None or v >= lo) and (hi is None or v <= hi), f"{ctx}{pkey} 越界 [{lo}, {hi}]")
        return did, vtype, "raw", v
    if obj["typeId"] == 5102 and pkey in LIGHT_PARAM_META:
        did, vtype, lo, hi = LIGHT_PARAM_META[pkey]
        if vtype == "rgb":
            vals = vec3(raw_val, pkey)
            check(all(0.0 <= c <= 1.0 for c in vals), f"{ctx}{pkey} RGB 范围需在 0..1")
            return did, "rgb", "raw", [round6(c) for c in vals]
        if vtype == "int":
            check(not isinstance(raw_val, bool) and isinstance(raw_val, int), f"{ctx}{pkey} 需要整数")
            check((lo is None or raw_val >= lo) and (hi is None or raw_val <= hi), f"{ctx}{pkey} 越界")
            return did, "int", "raw", raw_val
        v = round6(finite_num(raw_val, pkey))
        check((lo is None or v >= lo) and (hi is None or v <= hi), f"{ctx}{pkey} 越界")
        return did, "float", "raw", v
    if pkey.startswith("param:"):
        check(allow_raw_descid, f"{ctx}普通静态 param 不支持未索引的原始 DescID '{pkey}'（无法回读验收）；请改用已支持参数名或 Take 覆写")
        did = pkey[6:]
        parts = did.split(".")
        check(all(p.isascii() and p.isdecimal() for p in parts), f"{ctx}非法 DescID: {pkey}")
        # The host parses every level as an integer. Normalize before guard,
        # unit and duplicate checks so leading zeros cannot mask an alias.
        did = ".".join(str(int(p)) for p in parts)
        alias = DESCID_TO_CHANNEL.get(did)
        if alias is not None and (alias not in TYPED_TRACK_OBJECT_TYPES or
                                  obj["typeId"] == TYPED_TRACK_OBJECT_TYPES[alias][0]):
            return _resolve_single_param(obj, alias, raw_val, ctx, allow_transform=allow_transform)
        check(did.split(".")[0] not in ("903", "904", "905"),
              f"{ctx}变换覆写需要指定合法的单轴通道，例如 rotation.h")
        unit = "raw"
        if isinstance(raw_val, bool):
            return did, "bool", unit, raw_val
        if isinstance(raw_val, int):
            return did, "int", unit, raw_val
        if isinstance(raw_val, float):
            return did, "float", unit, round6(finite_num(raw_val, pkey))
        if isinstance(raw_val, list) and len(raw_val) == 3:
            return did, "rgb", unit, [round6(c) for c in vec3(raw_val, pkey)]
        raise ValueError(f"{ctx}不支持的参数值类型: {type(raw_val).__name__}")
    raise ValueError(f"{ctx}对象 {obj['path']} ({obj['typeName']}) 不支持参数: {pkey}")


def preview_plan(compiled: dict[str, Any]) -> dict[str, Any]:
    """Produce a compact human/AI-readable summary of compiled changes."""
    items = []
    for op in compiled["ops"]:
        row: dict[str, Any] = {"kind": op["kind"]}
        if "targetPath" in op:
            row["target"] = op["targetPath"]
        elif "targetName" in op:
            row["target"] = op["targetName"]
        if op["kind"] == "track_keys":
            ks = op["afterKeys"]
            row["track"] = op["track"]
            row["mode"] = f"replace/{op['ease']}" if op["replace"] else "adjust"
            row["keys"] = len(ks)
            row["first"] = [ks[0]["frame"], ks[0]["value"]]
            row["last"] = [ks[-1]["frame"], ks[-1]["value"]]
        elif op["kind"] == "transform_static":
            row["component"] = op["component"]
            row["before"] = op["prior"]
            row["after"] = op["after"]
        elif op["kind"] in ("object_param", "material_param"):
            row["param"] = op["param"]
            row["before"] = op.get("prior")
            row["after"] = op["after"]
        elif op["kind"] == "take_override":
            row["take"] = op["takeName"]
            row["param"] = op["param"]
            row["after"] = op["after"]
        elif op["kind"] == "document_setting":
            row["field"] = op["field"]
            row["before"] = op.get("prior")
            row["after"] = op["after"]
        items.append(row)
    return {
        "newTakes": compiled["takes"],
        "opCount": len(items),
        "ops": items,
    }


def _strip_doc_identity(snap: dict[str, Any], ignore_doc_path: bool) -> dict[str, Any]:
    s = copy.deepcopy(snap)
    s.get("document", {}).pop("dirty", None)
    if ignore_doc_path:
        s.get("document", {}).pop("name", None)
        s.get("document", {}).pop("path", None)
    return s


def differences(
    before: dict[str, Any],
    actual: dict[str, Any],
    compiled: dict[str, Any] | None = None,
    *,
    ignore_doc_path: bool = False,
    tol: float = NUMERIC_TOL,
) -> list[dict[str, Any]]:
    """Full-snapshot diff verifying all edited fields match AND untouched fields did not drift."""
    diffs: list[dict[str, Any]] = []
    for label, snap in (("before", before), ("actual", actual)):
        dups = _find_duplicate_ids(snap)
        if dups:
            diffs.append({"path": f"{label}/duplicateIds", "expected": [], "actual": dups})
    if diffs:
        return diffs

    wanted = _strip_doc_identity(before, ignore_doc_path)
    got = _strip_doc_identity(actual, ignore_doc_path)

    def cmp(a: Any, b: Any, path: str) -> None:
        if len(diffs) >= 50:
            return
        if type(a) is bool or type(b) is bool:
            if a != b:
                diffs.append({"path": path, "expected": a, "actual": b})
            return
        if isinstance(a, (int, float)) and isinstance(b, (int, float)):
            if abs(float(a) - float(b)) > tol:
                diffs.append({"path": path, "expected": a, "actual": b})
            return
        if a == b:
            return
        if isinstance(a, dict) and isinstance(b, dict):
            for k in sorted(set(a.keys()) | set(b.keys())):
                if k == "_autoTangents":
                    continue
                if k not in a:
                    diffs.append({"path": f"{path}/{k}", "expected": None, "actual": b[k]})
                elif k not in b:
                    diffs.append({"path": f"{path}/{k}", "expected": a[k], "actual": None})
                else:
                    cmp(a[k], b[k], f"{path}/{k}")
            return
        if isinstance(a, list) and isinstance(b, list):
            if len(a) != len(b):
                diffs.append({"path": path, "expected": f"len={len(a)}", "actual": f"len={len(b)}"})
                return
            for i, (x, y) in enumerate(zip(a, b)):
                cmp(x, y, f"{path}[{i}]")
            return
        diffs.append({"path": path, "expected": a, "actual": b})

    if compiled:
        obj_map_w = {o["id"]: o for o in wanted.get("objects", [])}
        obj_map_g = {o["id"]: o for o in got.get("objects", [])}
        mat_map_w = {m["id"]: m for m in wanted.get("materials", [])}
        take_map_w = {t["name"]: t for t in wanted.get("takes", [])}
        take_map_g = {t["name"]: t for t in got.get("takes", [])}
        cur_frame = float(wanted.get("document", {}).get("currentFrame", 0.0))

        # Project new Takes into `wanted`
        main_id = next((t["id"] for t in wanted.get("takes", []) if t.get("isMain")), None)
        for tk in compiled.get("takes", []):
            actual_tk = take_map_g.get(tk["name"])
            if actual_tk is None:
                diffs.append({"path": f"takes/{tk['name']}", "expected": "created", "actual": None})
                continue
            missing = [name for name in (tk.get("parent"), tk.get("copy")) if name and name not in take_map_w]
            if missing:
                diffs.append({"path": f"takes/{tk['name']}/dependencies", "expected": missing, "actual": None})
                continue
            parent_id = take_map_w[tk["parent"]]["id"] if tk.get("parent") else main_id
            copy_src = take_map_w[tk["copy"]] if tk.get("copy") else None
            is_copy_non_main = copy_src is not None and not copy_src.get("isMain")
            base_ov = copy.deepcopy(copy_src["overrides"]) if is_copy_non_main else []
            base_cam = tk["cameraId"] if tk.get("cameraId") is not None else (
                copy_src["cameraId"] if is_copy_non_main else None
            )
            base_rd = tk["renderDataName"] if tk.get("renderDataName") is not None else (
                copy_src["renderDataName"] if is_copy_non_main else None
            )
            new_rec = {
                "id": actual_tk["id"],
                "name": tk["name"],
                "isMain": False,
                "parentId": parent_id,
                "checked": actual_tk["checked"],
                "cameraId": base_cam,
                "renderDataName": base_rd,
                "overrides": base_ov,
            }
            wanted["takes"].append(new_rec)
            take_map_w[tk["name"]] = new_rec

        # Project ops into `wanted`
        for op in compiled.get("ops", []):
            kind = op["kind"]
            if kind == "transform_static":
                o = obj_map_w[op["targetId"]]
                comp = op["component"]
                if comp == "position":
                    o["transform"]["position"] = list(op["after"])
                elif comp == "rotation":
                    o["transform"]["rotationDeg"] = list(op["after"])
                elif comp == "scale":
                    o["transform"]["scale"] = list(op["after"])
                else:
                    base, axis = comp.split(".")
                    idx = {"x": 0, "y": 1, "z": 2, "h": 0, "p": 1, "b": 2}[axis]
                    field = "rotationDeg" if base == "rotation" else base
                    o["transform"][field][idx] = op["after"]
            elif kind == "track_keys":
                o_w = obj_map_w[op["targetId"]]
                o_g = obj_map_g.get(op["targetId"])
                tr_name = op["track"]
                actual_track = o_g["tracks"].get(tr_name) if o_g else None
                expected_keys = copy.deepcopy(op["afterKeys"])
                if actual_track and isinstance(actual_track.get("keys"), list) and len(actual_track["keys"]) == len(expected_keys):
                    for ek, ak in zip(expected_keys, actual_track["keys"]):
                        # Existing automatic handles are also recomputed after
                        # shifts or gain changes, including on neighboring keys.
                        automatic = ek.pop("_autoTangents", False) or ek.get("flags", {}).get("auto")
                        if automatic and ak.get("interp") == "spline":
                            handles = ak.get("tangents")
                            if (isinstance(handles, list) and len(handles) == 4 and
                                    all(type(v) in (int, float) and math.isfinite(v) for v in handles)):
                                ek["tangents"] = handles
                            else:
                                diffs.append({"path": f"{op['targetId']}/{tr_name}/{ek['frame']}/tangents",
                                              "expected": "4 finite numbers", "actual": handles})
                else:
                    for ek in expected_keys:
                        ek.pop("_autoTangents", None)
                o_w["tracks"][tr_name] = {
                    "descId": op["descId"],
                    "category": op["category"],
                    "unit": op["unit"],
                    "count": len(expected_keys),
                    "keys": expected_keys,
                }
                o_w["tracks"] = dict(sorted(o_w["tracks"].items()))

                # Reflect currentFrame evaluation on static readout (exact key match when key sits on cur_frame)
                exact_key = next((k for k in expected_keys if abs(float(k["frame"]) - cur_frame) <= 1e-6), None)
                if tr_name.startswith(("position.", "rotation.", "scale.")):
                    base, axis = tr_name.split(".")
                    idx = {"x": 0, "y": 1, "z": 2, "h": 0, "p": 1, "b": 2}[axis]
                    field = "rotationDeg" if base == "rotation" else base
                    if exact_key is not None:
                        o_w["transform"][field][idx] = exact_key["value"]
                    elif o_g is not None:
                        o_w["transform"][field][idx] = o_g["transform"][field][idx]
                elif tr_name in ("editorMode", "renderMode"):
                    if exact_key is not None:
                        o_w[tr_name] = exact_key["value"]
                    elif o_g is not None:
                        o_w[tr_name] = o_g[tr_name]
                elif tr_name in o_w.get("params", {}):
                    if exact_key is not None:
                        o_w["params"][tr_name] = exact_key["value"]
                    elif o_g is not None and tr_name in o_g.get("params", {}):
                        o_w["params"][tr_name] = o_g["params"][tr_name]
            elif kind == "object_param":
                o = obj_map_w[op["targetId"]]
                if op["param"] == "editorMode":
                    o["editorMode"] = op["after"]
                elif op["param"] == "renderMode":
                    o["renderMode"] = op["after"]
                else:
                    o["params"][op["param"]] = copy.deepcopy(op["after"])
            elif kind == "material_param":
                m = mat_map_w[op["targetId"]]
                m["params"][op["param"]] = copy.deepcopy(op["after"])
                if op.get("clearShaderLinkId"):
                    m["shaderLinks"].pop(op["param"], None)
                    cleared = [op["targetId"], op["param"]]
                    for asset in wanted.get("assets", []):
                        if cleared in asset.get("references", []):
                            asset["references"] = [r for r in asset["references"] if r != cleared]
                    if "assets" in wanted:
                        wanted["assets"] = [a for a in wanted["assets"] if a.get("references") != []]
            elif kind == "take_override":
                tk_w = take_map_w.get(op["takeName"])
                if tk_w is None:
                    diffs.append({"path": f"takes/{op['takeName']}", "expected": "present", "actual": None})
                    continue
                ov = next((x for x in tk_w["overrides"] if x["targetId"] == op["targetId"]), None)
                if ov is None:
                    tname = op.get("targetName") or obj_map_w.get(op["targetId"], {}).get("name", "")
                    ov = {"targetId": op["targetId"], "targetName": tname, "params": {}}
                    tk_w["overrides"].append(ov)
                ov_val = math.radians(op["after"]) if op.get("unit") == "deg" else copy.deepcopy(op["after"])
                ov["params"][op["descId"]] = round6(ov_val) if isinstance(ov_val, float) else ov_val
                ov["params"] = dict(sorted(ov["params"].items()))
            elif kind == "document_setting":
                field = op["field"]
                if field == "activeCameraId":
                    wanted["document"]["activeCameraId"] = op["after"]
                elif field == "activeTakeName":
                    tk_target = take_map_w.get(op["after"])
                    if tk_target:
                        wanted["document"]["activeTakeId"] = tk_target["id"]
                        if tk_target.get("cameraId"):
                            wanted["document"]["activeCameraId"] = tk_target["cameraId"]
                        if tk_target.get("renderDataName"):
                            wanted["document"]["activeRenderDataName"] = tk_target["renderDataName"]
                            for rd in wanted.get("renderData", []):
                                rd["active"] = rd["name"] == tk_target["renderDataName"]
                                if rd["active"]:
                                    wanted["document"]["activeEngineId"] = rd["engineId"]
                elif field == "frameRange":
                    wanted["document"]["minFrame"] = op["after"][0]
                    wanted["document"]["maxFrame"] = op["after"][1]

    # Compare takes by stable ID so tree traversal order nuances don't cause false positives
    wanted_takes_by_id = {t["id"]: t for t in wanted.pop("takes", [])}
    got_takes_by_id = {t["id"]: t for t in got.pop("takes", [])}
    cmp(wanted_takes_by_id, got_takes_by_id, "project/takes")
    cmp(wanted, got, "project")
    return diffs


def summarize_tracks(model: dict[str, Any], target_selector: str, track_filter: str | None = None) -> dict[str, Any]:
    """Offline summary of an object's animation tracks: extrema, frames, interpolation."""
    obj = resolve_unique_object(model, target_selector)
    rows = []
    for name, tr in obj.get("tracks", {}).items():
        if track_filter and name != track_filter:
            continue
        if tr.get("block"):
            rows.append({"track": name, "count": tr["count"], "block": tr["block"]})
            continue
        ks = tr.get("keys", [])
        if not ks:
            continue
        row: dict[str, Any] = {
            "track": name,
            "descId": tr["descId"],
            "unit": tr.get("unit", "raw"),
            "category": tr.get("category", "value"),
            "keys": len(ks),
            "firstFrame": ks[0]["frame"],
            "lastFrame": ks[-1]["frame"],
            "interps": sorted({k.get("interp", "unknown") for k in ks}),
        }
        if tr.get("category") == "value":
            vals = [float(k["value"]) for k in ks]
            min_i = vals.index(min(vals))
            max_i = vals.index(max(vals))
            row["min"] = {"value": vals[min_i], "frame": ks[min_i]["frame"]}
            row["max"] = {"value": vals[max_i], "frame": ks[max_i]["frame"]}
        rows.append(row)
    return {"object": obj["path"], "id": obj["id"], "tracks": rows}
