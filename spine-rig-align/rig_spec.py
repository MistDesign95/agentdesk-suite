"""Read and confirm the shared rig-spec v1 format."""

import base64
import binascii
import io
import json
import math
import os
import re
import shutil
import tempfile
from collections import Counter, defaultdict
from contextlib import contextmanager
from datetime import datetime
from pathlib import Path

import numpy as np
from PIL import Image


TYPES = {"rigid", "joint", "chain"}
WEIGHTED = {"joint", "chain"}
CURRENT_VERSION = 1.1
DEFAULT_ALPHA = 16
EDGE_EXTENSION = 16
ID = re.compile(r"[\w.-]+")
FILES = ("rig-spec.draft.json", "rig-spec.confirmed.json", "rig-spec.diff.json")


def json_bytes(data):
    return (json.dumps(data, ensure_ascii=False, indent=2, allow_nan=False) + "\n").encode()


def source_fields(manifest):
    return {key: manifest[key] for key in ("psdPath", "psdSha256", "canvasWidth", "canvasHeight")}


def default_layer(layer):
    return {
        "id": layer["id"], "psdPath": layer["psdPath"], "bind": "none",
        "mainBone": None, "candidates": [], "mirrorOf": None, "slot": layer["id"],
        "attachments": [], "drawOrder": layer["drawOrder"], "weightMap": None,
        "occlusionRefs": [],
    }


def empty_draft(manifest):
    return {
        "specVersion": CURRENT_VERSION, "role": Path(manifest["psdPath"]).stem,
        "source": source_fields(manifest) | {
            "exportScale": 1, "coordinateSystem": "psd-pixels-top-left",
            "alphaThreshold": manifest["alphaThreshold"] if manifest.get("alphaThreshold") is not None else DEFAULT_ALPHA,
            "psdGroupPath": "", "originMode": "root-pivot",
        },
        "bones": [], "layers": [], "occlusion": [], "notes": "",
    }


def require(condition, message):
    if not condition:
        raise ValueError(message)


def number(value):
    return type(value) in {int, float} and math.isfinite(value)


def draft_threshold(spec):
    require(isinstance(spec, dict), "需要 rig-spec 对象")
    version = spec.get("specVersion")
    if type(version) is int and version == 1:
        return None
    require(version == CURRENT_VERSION, "需要 rig-spec v1.1（v1 初稿可读取）")
    source = spec.get("source", {})
    require(isinstance(source, dict), "source 必须是对象")
    value = source.get("alphaThreshold")
    require(type(value) is int and 0 <= value <= 255, "source.alphaThreshold 须为 0–255 的整数")
    return value


def by_id(items, label):
    require(isinstance(items, list), f"{label} 必须是数组")
    found = {}
    for item in items:
        require(isinstance(item, dict), f"{label} 的条目必须是对象")
        identifier = item.get("id")
        require(isinstance(identifier, str) and ID.fullmatch(identifier)
                and identifier not in {".", ".."}, f"{label} ID 无效：{identifier}")
        require(identifier not in found, f"{label} ID 重复：{identifier}")
        found[identifier] = item
    return found


def order_offset(offsets):
    if offsets:
        best, votes = offsets.most_common(1)[0]
        if votes >= 2 and votes * 2 > offsets.total():
            return best
    return 0


def group_draw_offsets(layers, assets):
    offsets = defaultdict(Counter)
    for layer in layers:
        asset = assets.get(layer["id"])
        if asset:
            offsets[asset["group"]][asset["drawOrder"] - layer["drawOrder"]] += 1
    return {group: order_offset(counts) for group, counts in offsets.items()}


def legacy_assets(manifest, layers):
    """Resolve legacy layers only when the saved identity or path is unique."""
    assets = {asset["id"]: asset for asset in manifest["layers"]}
    embedded = defaultdict(list)
    paths = defaultdict(list)
    for asset in assets.values():
        paths[asset["psdPath"]].append(asset)
        if asset.get("psdLayerId") is not None:
            embedded[asset["psdLayerId"]].append(asset)
    used = set()
    resolved = {}
    for identifier, layer in layers.items():
        asset = assets.get(identifier)
        if asset is None and "psdLayerId" in layer:
            require(type(layer["psdLayerId"]) is int, f"{identifier} 的 psdLayerId 必须为整数")
            matches = embedded[layer["psdLayerId"]]
            require(len(matches) == 1 and layer.get("psdPath") == matches[0]["psdPath"],
                    f"{identifier} 的 psdLayerId 与 PSD 图层路径不匹配")
            asset = matches[0]
        if asset is None:
            candidates = paths.get(layer.get("psdPath"), [])
            if len(candidates) != 1:
                continue
            asset = candidates[0]
        require(asset["id"] not in used, f"{identifier} 指向已使用的 PSD 图层")
        used.add(asset["id"])
        resolved[identifier] = asset
    return resolved


def indexed_assets(manifest, layers):
    by_index = {asset["psdLayerIndex"]: asset for asset in manifest["layers"]}
    seen = set()
    resolved = {}
    for key, layer in layers.items():
        index = layer.get("psdLayerIndex")
        require(type(index) is int and index in by_index, f"{key} 的 psdLayerIndex 无效或不是叶图层")
        require(index not in seen, f"PSD 图层索引 {index} 重复")
        seen.add(index)
        bbox = layer.get("psdBbox")
        asset = by_index[index]
        require(isinstance(bbox, list) and len(bbox) == 4 and all(type(v) is int for v in bbox)
                and bbox == asset["psdBbox"],
                f"{key} 的 psdBbox 与 PSD 索引 {index} 在当前 Alpha 阈值下的包围盒不一致（{asset['psdBbox']}）")
        x, y, width, height = bbox
        require(0 <= x < x + width <= manifest["canvasWidth"] and
                0 <= y < y + height <= manifest["canvasHeight"], f"{key} 的 psdBbox 超出 PSD 画布")
        resolved[key] = asset
    return resolved


def validate(spec, manifest, kind):
    threshold = draft_threshold(spec)
    indexed = threshold is not None
    require(kind != "confirmed" or indexed, "请将 v1 初稿升级为 rig-spec v1.1 后保存确认版")
    require(isinstance(spec.get("role"), str) and spec["role"].strip(), "需要角色标识 role")
    source = spec.get("source", {})
    require(isinstance(source, dict), "source 必须是对象")
    for key in ("psdSha256", "canvasWidth", "canvasHeight"):
        require(source.get(key) == manifest[key], f"source.{key} 与当前 PSD 不一致")
    require(source.get("coordinateSystem") == "psd-pixels-top-left", "坐标系必须为 PSD 左上像素")
    require(number(source.get("exportScale")) and source["exportScale"] > 0, "导出缩放必须大于 0")
    if indexed:
        require(threshold == manifest.get("alphaThreshold"), "源 Alpha 阈值与提取清单不一致")
        require(source.get("originMode", "root-pivot") == "root-pivot", "source.originMode 须为 root-pivot")
        group_path = source.get("psdGroupPath", "")
        require(isinstance(group_path, str) and (not group_path or
                any(group["psdPath"] == group_path for group in manifest["groups"])), "source.psdGroupPath 不在 PSD 组中")
    bones = by_id(spec.get("bones"), "骨骼")
    layers = by_id(spec.get("layers"), "图层")
    occlusion = by_id(spec.get("occlusion", []), "遮挡")
    assets = indexed_assets(manifest, layers) if indexed else legacy_assets(manifest, layers)
    children = defaultdict(list)
    for key, bone in bones.items():
        parent = bone.get("parent")
        require(parent is None or isinstance(parent, str) and parent in bones, f"{key} 的父骨不存在")
        if parent is not None:
            children[parent].append(key)
        require(bone.get("type") in TYPES, f"{key} 的骨骼类型无效")
        coordinates = (bone.get("head"), bone.get("tail"), bone.get("pivot", bone.get("head")))
        for point in coordinates:
            require(isinstance(point, list) and len(point) == 2 and
                    all(number(v) and 0 <= v <= source[k]
                        for v, k in zip(point, ("canvasWidth", "canvasHeight"))),
                    f"{key} 的头、尾或轴心超出 PSD 画布")
        if indexed:
            require(coordinates[2] != coordinates[1], f"{key} 的轴心不能与骨尾重合")
        else:
            require(coordinates[0] != coordinates[1], f"{key} 的头尾不能重合")
        ancestor = parent
        seen = {key}
        while isinstance(ancestor, str) and ancestor in bones:
            require(ancestor not in seen, f"{key} 的父级形成循环")
            seen.add(ancestor)
            ancestor = bones[ancestor].get("parent")
        if "limits" in bone:
            limits = bone["limits"]
            require(bone["type"] == "joint" and isinstance(limits, dict)
                    and limits.get("unit") == "degree" and number(limits.get("min"))
                    and number(limits.get("max")) and limits["min"] <= limits["max"],
                    f"{key} 的关节限位无效")
        if "physics" in bone:
            require(bone["physics"] in {"off", "light", "medium", "heavy"}, f"{key} 的物理档位无效")
    for key, bone in bones.items():
        if "chain" not in bone:
            continue
        count = 1
        current = key
        while True:
            continuation = [child for child in children[current] if bones[child]["type"] == "chain"]
            if len(continuation) != 1:
                break
            current = continuation[0]
            count += 1
        require(bone["type"] == "chain" and isinstance(bone["chain"], dict)
                and type(bone["chain"].get("links")) is int
                and bone["chain"]["links"] == count, f"{key} 的链节数应为 {count}")
    for key, layer in layers.items():
        bind = layer.get("bind")
        require(bind in TYPES | {"none"}, f"{key} 的绑定类型无效")
        if indexed and "export" in layer:
            require(bind == "none" and type(layer["export"]) is bool, f"{key} 的 export 只允许用于不绑定图层，值须为布尔值")
        bone = layer.get("mainBone")
        require((bone is None and bind == "none") or isinstance(bone, str) and bone in bones,
                f"{key} 缺少有效主骨")
        candidates = layer.get("candidates", [])
        require(isinstance(candidates, list) and
                all(isinstance(candidate, str) and candidate in bones and candidate != bone
                    for candidate in candidates) and len(set(candidates)) == len(candidates),
                f"{key} 的候选骨无效")
        if bind == "chain":
            previous = bone
            for candidate in candidates:
                require(bones[candidate]["parent"] == previous and bones[candidate]["type"] == "chain",
                        f"{key} 的候选骨应沿柔性链从根到梢依次排列")
                previous = candidate
        weight = layer.get("weightMap")
        if bind in WEIGHTED:
            require(candidates, f"{key} 至少需要一根候选骨（灰度 255 的目标）")
            if key in assets:
                require(assets[key]["asset"] is not None, f"{key} 没有可编辑的 PSD 像素")
            require(weight == f"weights/{kind}/{key}.png", f"{key} 的 {kind} 权重路径无效")
        else:
            require(weight is None, f"{key} 的绑定类型不使用权重图")
        mirror = layer.get("mirrorOf")
        require(mirror is None or isinstance(mirror, str) and mirror != key
                and layers.get(mirror, {}).get("mirrorOf") == key, f"{key} 的镜像必须成对")
        require(number(layer.get("drawOrder")), f"{key} 的绘制顺序无效")
        require(all(isinstance(a, dict) and a.get("layer") in layers for a in layer.get("attachments", [])),
                f"{key} 的附件图层不存在")
        require(all(ref in occlusion for ref in layer.get("occlusionRefs", [])),
                f"{key} 的遮挡记录不存在")
        if "userNote" in layer and layer["userNote"] is not None:
            require(isinstance(layer["userNote"], str), f"{key} 的 userNote 必须为字符串")
    for key, item in occlusion.items():
        require(item.get("layer") in layers and all(ref in layers for ref in item.get("against", []))
                and item.get("relation") in {"behind", "in_front_of"}, f"{key} 的遮挡记录无效")
    return assets


def alpha_coverage(asset, cache, threshold=0):
    with Image.open(cache / asset["asset"]) as layer_image:
        return np.asarray(layer_image.getchannel("A")) >= max(threshold, 1)


def extend_weight(values, covered):
    from scipy.ndimage import distance_transform_edt

    nearest = distance_transform_edt(~covered, return_distances=False, return_indices=True)
    return values[nearest[0], nearest[1]]


def valid_weight_edge(values, covered):
    from scipy.ndimage import distance_transform_edt

    distance, nearest = distance_transform_edt(~covered, return_indices=True)
    rows, columns = np.nonzero((distance > 0) & (distance <= EDGE_EXTENSION)
                              & (values != values[nearest[0], nearest[1]]))
    if not rows.size:
        return True

    # Equidistant edge pixels can carry different values. Any genuinely nearest
    # pixel is an acceptable source, independent of the PSD tool's tie-break.
    squared = np.rint(distance[rows, columns] ** 2).astype(int)
    for radius_squared in np.unique(squared):
        within_radius = squared == radius_squared
        y, x = rows[within_radius], columns[within_radius]
        expected = values[y, x]
        matched = np.zeros(y.shape, dtype=bool)
        radius = math.isqrt(radius_squared)
        for dy in range(-radius, radius + 1):
            dx = math.isqrt(radius_squared - dy * dy)
            if dx * dx + dy * dy != radius_squared:
                continue
            for offset in {-dx, dx}:
                rr, cc = y + dy, x + offset
                valid = (rr >= 0) & (cc >= 0) & (rr < values.shape[0]) & (cc < values.shape[1]) & ~matched
                matched[valid] = covered[rr[valid], cc[valid]] & (values[rr[valid], cc[valid]] == expected[valid])
        if not matched.all():
            return False
    return True


def read_weight(content, asset, cache, painted=False, *, version=1):
    try:
        with Image.open(io.BytesIO(content)) as image:
            require(image.format == "PNG", "权重必须为 PNG")
            require(image.size == (asset["width"], asset["height"]), f"{asset['name']} 的权重尺寸与图层不一致")
            permitted_modes = {"L", "RGB", "RGBA"} if painted else {"L"}
            require(image.mode in permitted_modes, "原始权重须为 8 位灰度 PNG")
            values = np.array(image.getchannel("R") if image.mode != "L" else image)
    except OSError as error:
        raise ValueError(f"{asset['name']} 的权重 PNG 无法打开") from error
    covered = alpha_coverage(asset, cache)
    if version == CURRENT_VERSION:
        if painted:
            return extend_weight(values, covered)
        require(valid_weight_edge(values, covered), f"{asset['name']} 的透明区须向外延续最近边缘权重至少 {EDGE_EXTENSION} px")
    elif painted:
        values[~covered] = 0
    else:
        require(not np.any(values[~covered]), f"{asset['name']} 的透明区权重应为 0")
    return values


class Draft:
    def __init__(self, manifest, cache, path=None, *, original=None):
        self.original = original if original is not None else (path.read_bytes() if path else json_bytes(empty_draft(manifest)))
        self.spec = json.loads(self.original)
        self.weights = {}
        self.assets = validate(self.spec, manifest, "draft")
        if path:
            base = path.parent.resolve()
            for key, layer in by_id(self.spec.get("layers"), "图层").items():
                expected = f"weights/draft/{key}.png"
                if layer.get("weightMap") != expected or key not in self.assets:
                    continue
                weight = (base / expected).resolve()
                require(weight.is_relative_to(base), f"{key} 的权重图必须在初稿目录")
                require(weight.is_file(), f"找不到初稿权重图：{weight}")
                self.weights[key] = weight.read_bytes()
        self.arrays = {key: read_weight(data, self.assets[key], cache, version=self.spec["specVersion"])
                       for key, data in self.weights.items()}
        self.time = datetime.fromtimestamp(path.stat().st_mtime).astimezone() if path else datetime.now().astimezone()


def difference(draft, confirmed, arrays, coverage, moment):
    counts = dict.fromkeys((
        "bonesAdded", "bonesRemoved", "bonesReparented", "typeChanged", "pivotMoved",
        "chainLengthChanged", "limitsChanged", "layersRebound", "mirrorsSet",
        "drawOrderChanged", "notesChanged", "layersAdded", "layersRemoved", "bonesMoved",
    ), 0)
    changes = {
        "role": confirmed["role"], "psdSha256": confirmed["source"]["psdSha256"],
        "from": {"file": FILES[0], "by": "agent", "time": draft.time.isoformat()},
        "to": {"file": FILES[1], "by": "user", "time": moment.isoformat()},
        "counts": counts, "bones": [], "layers": [], "weights": [],
    }

    def add(section, kind, key, count=None, **fields):
        changes[section].append({"kind": kind, "bone" if section == "bones" else "layer": key, **fields})
        if count:
            counts[count] += 1

    bone_fields = (
        ("parent", "reparent", "bonesReparented"), ("type", "type", "typeChanged"),
        ("pivot", "pivot", "pivotMoved"), ("chain", "chain", "chainLengthChanged"),
        ("limits", "limits", "limitsChanged"), ("head", "head", "bonesMoved"), ("tail", "tail", "bonesMoved"),
        ("physics", "physics", None), ("name", "name", None), ("note", "note", "notesChanged"),
    )
    layer_fields = (
        ("bind", "rebind", None), ("mainBone", "mainBone", None),
        ("candidates", "candidates", None), ("mirrorOf", "mirror", "mirrorsSet"),
        ("drawOrder", "drawOrder", "drawOrderChanged"), ("slot", "slot", None),
        ("attachments", "attachments", None), ("export", "export", None),
        ("note", "note", "notesChanged"), ("userNote", "userNote", "notesChanged"),
    )
    for section, fields in (("bones", bone_fields), ("layers", layer_fields)):
        before = {item["id"]: item for item in draft.spec[section]}
        after = {item["id"]: item for item in confirmed[section]}
        for key in sorted(before.keys() | after.keys()):
            if key not in before:
                add(section, "add", key, section + "Added", to=after[key])
                continue
            if key not in after:
                add(section, "remove", key, section + "Removed", **{"from": before[key]})
                continue
            for field, kind, count in fields:
                a, b = before[key].get(field), after[key].get(field)
                if field == "pivot":
                    a, b = a or before[key]["head"], b or after[key]["head"]
                if field == "userNote":
                    a, b = a or "", b or ""
                if a == b:
                    continue
                detail = {"from": a, "to": b}
                if field == "pivot":
                    detail["delta"] = [round(end - start, 1) for start, end in zip(a, b)]
                if field == "mirrorOf":
                    detail["of"] = b
                if field == "chain":
                    detail = {"from": a["links"] if a else None, "to": b["links"] if b else None}
                if field == "limits":
                    detail = {"from": [a["min"], a["max"]] if a else None,
                              "to": [b["min"], b["max"]] if b else None}
                add(section, kind, key, count, **detail)

    counts["layersRebound"] = len({entry["layer"] for entry in changes["layers"]
                                  if entry["kind"] in {"rebind", "mainBone", "candidates"}})

    for key in sorted(draft.arrays.keys() | arrays.keys()):
        before, after = draft.arrays.get(key), arrays.get(key)
        a = before.astype(np.int16) if before is not None else 0
        b = after.astype(np.int16) if after is not None else 0
        delta = b - a
        changed = delta[coverage[key] & (delta != 0)]
        if changed.size or before is None or after is None:
            mean = round(float(changed.mean()), 3) if changed.size else 0
            direction = "新增" if before is None else "更软" if mean > 0 else "更硬" if mean < 0 else "无净变化"
            changes["weights"].append({"layer": key, "changedPixels": int(changed.size),
                                       "meanDelta": mean, "direction": direction})
    changes["summary"] = f"骨骼变更 {len(changes['bones'])} 项，图层变更 {len(changes['layers'])} 项，权重变更 {len(changes['weights'])} 层"
    return changes


@contextmanager
def output_lock(output):
    with (output / ".rig-spec.lock").open("a+b") as lock:
        if os.name == "nt":
            import msvcrt
            lock.seek(0, os.SEEK_END)
            if not lock.tell():
                lock.write(b"\0")
                lock.flush()
            lock.seek(0)
            msvcrt.locking(lock.fileno(), msvcrt.LK_LOCK, 1)
        else:
            import fcntl
            fcntl.flock(lock, fcntl.LOCK_EX)
        yield


def publish(staging, output, spec):
    previous_path = output / FILES[1]
    sources = [file.relative_to(staging) for file in staging.rglob("*") if file.is_file()]
    draft_files = [file for file in sources if file == Path(FILES[0]) or file.parts[:2] == ("weights", "draft")]
    editable = [file for file in sources if file not in draft_files]
    obsolete = []
    if previous_path.is_file():
        previous = json.loads(previous_path.read_text(encoding="utf-8"))
        require(previous["source"]["psdSha256"] == spec["source"]["psdSha256"] and previous["role"] == spec["role"],
                "输出目录已有另一个角色或另一个 PSD 的确认版")
        for layer in previous["layers"]:
            key = layer["id"]
            if isinstance(key, str) and ID.fullmatch(key) and key not in {".", ".."}:
                old = Path("weights", "confirmed", key + ".png")
                if layer.get("weightMap") == old.as_posix() and old not in editable:
                    obsolete.append(old)
    for relative in sources + obsolete:
        require((output / relative).resolve().is_relative_to(output), "输出文件必须在角色目录内")
    for relative in draft_files:
        target = output / relative
        if target.exists():
            require(target.read_bytes() == (staging / relative).read_bytes(), f"输出目录已有不同的 {relative}")

    # Install the spec after its masks. Preserve prior files for rollback if a
    # destination is locked or otherwise fails during a write.
    added_draft = [file for file in draft_files if not (output / file).exists()]
    writes = sorted(editable + added_draft, key=lambda file: file == Path(FILES[1]))
    operations = writes + [file for file in obsolete if (output / file).exists()]
    backup = staging / ".previous"
    for relative in operations:
        target = output / relative
        if target.exists():
            saved = backup / relative
            saved.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(target, saved)

    applied = []
    try:
        for relative in writes:
            target = output / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            (staging / relative).replace(target)
            applied.append(relative)
        for relative in obsolete:
            if (output / relative).is_file():
                (output / relative).unlink()
                applied.append(relative)
    except OSError:
        for relative in reversed(applied):
            saved, target = backup / relative, output / relative
            if saved.exists():
                saved.replace(target)
            else:
                target.unlink(missing_ok=True)
        raise


def confirm(payload, draft, manifest, cache, output):
    require(isinstance(payload, dict) and isinstance(payload.get("masks"), dict), "确认请求格式有误")
    spec = payload.get("spec")
    require(draft.spec["specVersion"] == CURRENT_VERSION and isinstance(spec, dict)
            and spec.get("specVersion") == CURRENT_VERSION, "请将 v1 初稿升级为 rig-spec v1.1 后保存确认版")
    assets = validate(spec, manifest, "confirmed")
    require(spec["source"] == draft.spec["source"] and spec["role"] == draft.spec["role"],
            "确认版的角色与 PSD 来源必须和初稿一致")
    for key in assets.keys() & draft.assets.keys():
        require(assets[key]["psdLayerIndex"] == draft.assets[key]["psdLayerIndex"],
                f"{key} 不能改指另一个 PSD 图层")
    weighted = {layer["id"] for layer in spec["layers"] if layer["bind"] in WEIGHTED}
    require(payload["masks"].keys() <= weighted, "含有未绑定到关节或柔性链的权重图")
    coverage = {key: alpha_coverage(assets.get(key) or draft.assets[key], cache, spec["source"]["alphaThreshold"])
                for key in weighted | draft.arrays.keys()}
    arrays = {}
    for layer_id in weighted:
        asset = assets[layer_id]
        if layer_id in payload["masks"]:
            try:
                content = base64.b64decode(payload["masks"][layer_id], validate=True)
            except (binascii.Error, TypeError) as error:
                raise ValueError(f"{layer_id} 的权重编码无效") from error
            arrays[layer_id] = read_weight(content, asset, cache, painted=True, version=CURRENT_VERSION)
        elif layer_id in draft.arrays:
            arrays[layer_id] = extend_weight(draft.arrays[layer_id], coverage[layer_id])
        else:
            arrays[layer_id] = np.zeros((asset["height"], asset["width"]), dtype=np.uint8)
    moment = datetime.now().astimezone()
    diff = difference(draft, spec, arrays, coverage, moment)
    output = output.resolve()
    output.mkdir(parents=True, exist_ok=True)
    staging = Path(tempfile.mkdtemp(prefix=".confirmation-", dir=output))
    try:
        (staging / FILES[0]).write_bytes(draft.original)
        for key, value in draft.weights.items():
            target = staging / "weights" / "draft" / (key + ".png")
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(value)
        for key, value in arrays.items():
            target = staging / "weights" / "confirmed" / (key + ".png")
            target.parent.mkdir(parents=True, exist_ok=True)
            Image.fromarray(value).save(target)
        (staging / FILES[1]).write_bytes(json_bytes(spec))
        (staging / FILES[2]).write_bytes(json_bytes(diff))
        with output_lock(output):
            publish(staging, output, spec)
    finally:
        if staging.exists():
            shutil.rmtree(staging)
    return {"directory": str(output), "diff": diff}
