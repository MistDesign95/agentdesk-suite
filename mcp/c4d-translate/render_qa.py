"""Frame rendering and pixel-level QA comparison for c4d-translate.

- Zero external Python dependencies (pure stdlib PNG decoder using struct + zlib).
- Loads scenes offscreen via `LoadDocument` + `KillDocument` (zero foreground window impact,
  verifies original file SHA-256 unchanged, and resolves relative `./tex/` textures natively).
- Switches to target `--take` BEFORE probing/checking/cloning the effective RenderData.
- Supports `--against <ref.c4d>`, `--roi x,y,w,h`, and `--identical`.
"""

from __future__ import annotations

from array import array
import hashlib
import json
import pathlib
import re
import struct
import zlib
from typing import Any

from mcp_client import C4DSession
from plan_diff import check
from renderers import ADAPTERS, all_external_signatures

HOST_RENDER_SCRIPT = r'''
import json
import os
import traceback

import c4d


def _esc_seg(name):
    return str(name).replace("%", "%25").replace("/", "%2F").replace("#", "%23")


def _find_obj_by_selector(doc, selector):
    matches_path = []
    matches_name = []

    def walk(node, parent_disp, parent_id):
        cur = node
        sib = {}
        while cur is not None:
            name = cur.GetName()
            idx = sib.get(name, 0)
            sib[name] = idx + 1
            disp_seg = name if idx == 0 else f"{name}[{idx}]"
            disp_path = f"{parent_disp}/{disp_seg}" if parent_disp else disp_seg
            id_seg = f"{_esc_seg(name)}#{idx}"
            id_path = f"{parent_id}/{id_seg}" if parent_id else id_seg
            uid = "obj:" + id_path
            if uid == selector:
                return cur
            if disp_path == selector:
                matches_path.append(cur)
            if name == selector:
                matches_name.append(cur)
            if cur.GetDown() is not None:
                found = walk(cur.GetDown(), disp_path, id_path)
                if found is not None:
                    return found
            cur = cur.GetNext()
        return None

    exact = walk(doc.GetFirstObject(), "", "")
    if exact is not None:
        return exact
    if len(matches_path) == 1:
        return matches_path[0]
    if len(matches_path) > 1:
        raise ValueError("相机路径重名，请提供唯一 ID: " + selector)
    if len(matches_name) == 1:
        return matches_name[0]
    if len(matches_name) > 1:
        raise ValueError("相机重名，请提供完整路径或唯一 ID: " + selector)
    raise ValueError("找不到指定相机: " + selector)


def _find_take(doc, name):
    td = doc.GetTakeData()
    if td is None or td.GetMainTake() is None:
        raise ValueError("当前文档没有 TakeData")

    matches = []

    def walk(tk):
        cur = tk
        while cur is not None:
            if cur.GetName() == name:
                matches.append(cur)
            if cur.GetDown() is not None:
                walk(cur.GetDown())
            cur = cur.GetNext()

    walk(td.GetMainTake())
    if not matches:
        raise ValueError("找不到指定 Take: " + name)
    if len(matches) != 1:
        raise ValueError("Take 重名，请先为目标 Take 设置唯一名称: " + name)
    return matches[0]


def _select_take_and_effective_rd(doc, take_name):
    td = doc.GetTakeData()
    tk = None
    if take_name:
        tk = _find_take(doc, take_name)
        if td.GetCurrentTake() != tk:
            td.SetCurrentTake(tk)
            if td.GetCurrentTake() != tk:
                raise RuntimeError("无法切换到指定 Take: " + take_name)
        doc.ExecutePasses(None, True, True, True, c4d.BUILDFLAGS_NONE)
    elif td is not None:
        tk = td.GetCurrentTake()
    rd = None
    if tk is not None and td is not None:
        eff = tk.GetEffectiveRenderData(td)
        if eff and eff[0] is not None:
            rd = eff[0]
    if rd is None:
        rd = doc.GetActiveRenderData()
    return rd


def _check_textures(doc):
    """Keep previews available, but never certify equality when textures are unverified."""
    missing = []
    try:
        raw = []
        flags = c4d.ASSETDATA_FLAG_TEXTURESONLY | c4d.ASSETDATA_FLAG_CURRENTTAKEONLY
        status = c4d.documents.GetAllAssetsNew(doc, False, "", flags, raw)
        if status not in (c4d.GETALLASSETSRESULT_OK, c4d.GETALLASSETSRESULT_MISSING):
            return [], "GetAllAssetsNew 返回异常: " + str(status)
        doc_dir = doc.GetDocumentPath() or ""
        for a in raw:
            fname = str(a.get("filename") or "")
            if not fname:
                continue
            exists = bool(a.get("exists"))
            if not exists:
                if os.path.isabs(fname):
                    exists = os.path.isfile(fname)
                elif doc_dir:
                    exists = any(os.path.isfile(os.path.join(base, fname))
                                 for base in (doc_dir, os.path.join(doc_dir, "tex")))
            if not exists and fname not in missing:
                missing.append(fname)
        if status == c4d.GETALLASSETSRESULT_MISSING and not missing:
            return [], "C4D 报告贴图缺失，无法核实具体路径"
    except Exception as exc:
        return missing, "检查贴图失败: " + str(exc)
    return missing, None


def _probe_meta(doc, payload):
    rd = _select_take_and_effective_rd(doc, payload.get("take"))
    fps = float(doc.GetFps())
    bc = rd.GetDataInstance()
    eng_id = int(bc[c4d.RDATA_RENDERENGINE]) if bc[c4d.RDATA_RENDERENGINE] is not None else 0
    missing, asset_error = _check_textures(doc)
    return {
        "fps": fps,
        "minFrame": int(round(doc.GetMinTime().Get() * fps)),
        "maxFrame": int(round(doc.GetMaxTime().Get() * fps)),
        "width": int(round(float(bc[c4d.RDATA_XRES]))),
        "height": int(round(float(bc[c4d.RDATA_YRES]))),
        "engineId": eng_id,
        "renderDataName": rd.GetName(),
        "missingAssets": missing,
        "assetCheckError": asset_error,
    }


def _render_frame(doc, payload):
    # Switch to target Take FIRST, then read & validate its effective RenderData
    rd = _select_take_and_effective_rd(doc, payload.get("take"))
    fps = float(doc.GetFps())
    bc_orig = rd.GetDataInstance()
    eng_id = int(bc_orig[c4d.RDATA_RENDERENGINE]) if bc_orig[c4d.RDATA_RENDERENGINE] is not None else 0
    allowed_engines = set(payload.get("allowedEngines", [0, 1023342, 300001061]))
    force_std = bool(payload.get("forceStandard", False))
    if eng_id not in allowed_engines and not force_std:
        raise RuntimeError(f"UNSUPPORTED_ENGINE:{eng_id}")

    rc = rd.GetClone(c4d.COPYFLAGS_NONE)
    s = rc.GetDataInstance()
    w = payload["width"] if payload.get("width") is not None else round(float(s[c4d.RDATA_XRES]))
    h = payload["height"] if payload.get("height") is not None else round(float(s[c4d.RDATA_YRES]))
    if w <= 0 or h <= 0 or w * h > 64_000_000:
        raise ValueError(f"不支持的渲染尺寸: {w}x{h}")
    s[c4d.RDATA_XRES] = float(w)
    s[c4d.RDATA_YRES] = float(h)
    s[c4d.RDATA_FRAMESEQUENCE] = c4d.RDATA_FRAMESEQUENCE_CURRENTFRAME
    s[c4d.RDATA_SAVEIMAGE] = False
    s[c4d.RDATA_MULTIPASS_SAVEIMAGE] = False
    s[c4d.RDATA_RENDERREGION] = False
    if payload.get("alpha"):
        s[c4d.RDATA_ALPHACHANNEL] = True
    if force_std:
        s[c4d.RDATA_RENDERENGINE] = 0

    bd = doc.GetRenderBaseDraw()
    if payload.get("camera"):
        cam = _find_obj_by_selector(doc, payload["camera"])
        if cam.GetType() != c4d.Ocamera:
            raise ValueError("指定对象不是摄像机: " + payload["camera"])
        bd.SetSceneCamera(cam)

    frame = int(payload["frame"])
    doc.SetTime(c4d.BaseTime(frame, int(round(fps))))
    doc.ExecutePasses(None, True, True, True, c4d.BUILDFLAGS_NONE)

    bmp = c4d.bitmaps.MultipassBitmap(w, h, c4d.COLORMODE_RGB)
    try:
        if payload.get("alpha"):
            bmp.AddChannel(True, True)
        res = c4d.documents.RenderDocument(doc, s, bmp, c4d.RENDERFLAGS_EXTERNAL, None)
        if res != c4d.RENDERRESULT_OK:
            raise RuntimeError(f"RenderDocument 失败，错误码: {res}")
        out_png = payload["outPng"]
        os.makedirs(os.path.dirname(out_png), exist_ok=True)
        save_bits = c4d.SAVEBIT_ALPHA if payload.get("alpha") else c4d.SAVEBIT_NONE
        saved = bmp.Save(out_png, c4d.FILTER_PNG, None, save_bits)
    finally:
        bmp.FlushAll()
    if saved != c4d.IMAGERESULT_OK:
        raise RuntimeError(f"PNG 保存失败，错误码: {saved}")
    return {
        "frame": frame,
        "width": w,
        "height": h,
        "engineId": 0 if force_std else eng_id,
        "renderDataName": rd.GetName(),
        "file": out_png,
    }


def _main():
    result = {"ok": False, "error": None, "result": None}
    offscreen_doc = None
    try:
        with open(__C4D_TR_IN__, "r", encoding="utf-8") as fp:
            req = json.load(fp)
        payload = req["payload"]
        file_path = payload.get("filePath")
        if not file_path:
            raise ValueError("render 宿主脚本缺少 filePath")
        offscreen_doc = c4d.documents.LoadDocument(
            file_path, c4d.SCENEFILTER_OBJECTS | c4d.SCENEFILTER_MATERIALS
        )
        if offscreen_doc is None:
            raise RuntimeError("离屏 LoadDocument 失败: " + str(file_path))
        if payload["op"] == "probe":
            result["result"] = _probe_meta(offscreen_doc, payload)
        elif payload["op"] == "render_frame":
            result["result"] = _render_frame(offscreen_doc, payload)
        else:
            raise ValueError("Unknown render op: " + str(payload["op"]))
        result["ok"] = True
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


def decode_png(raw: bytes) -> dict[str, Any]:
    """Return RGBA8 for display and keep original 16-bit samples for exact comparisons."""
    check(len(raw) >= 33 and raw[:8] == b"\x89PNG\r\n\x1a\n", "非有效 PNG 文件")
    ihdr_len = struct.unpack(">I", raw[8:12])[0]
    check(raw[12:16] == b"IHDR" and ihdr_len == 13, "PNG IHDR 损坏")
    w, h, bit_depth, color_type, comp, flt, interlace = struct.unpack(">IIBBBBB", raw[16:29])
    check(w > 0 and h > 0 and w * h <= 64_000_000, f"不支持的 PNG 尺寸: {w}x{h}")
    check(bit_depth in (8, 16) and comp == 0 and flt == 0 and interlace == 0, "仅支持非隔行 8/16 位标准 PNG")
    channels_map = {0: 1, 2: 3, 4: 2, 6: 4}
    check(color_type in channels_map, f"不支持的 PNG 色彩类型: {color_type}")
    channels = channels_map[color_type]

    idat_parts: list[bytes] = []
    transparent_key = None
    seen_iend = False
    pos = 8
    while pos + 12 <= len(raw):
        clen = struct.unpack(">I", raw[pos : pos + 4])[0]
        ctype = raw[pos + 4 : pos + 8]
        check(pos + 12 + clen <= len(raw), "PNG 块截断")
        end = pos + 8 + clen
        supplied_crc = struct.unpack_from(">I", raw, end)[0]
        check(zlib.crc32(memoryview(raw)[pos + 4:end]) == supplied_crc, f"PNG 块 CRC 错误: {ctype!r}")
        if ctype == b"IDAT":
            idat_parts.append(raw[pos + 8:end])
        elif ctype == b"tRNS":
            check(color_type in (0, 2) and clen == channels * 2, "PNG tRNS 损坏")
            transparent_key = struct.unpack_from(f">{channels}H", raw, pos + 8)
        elif ctype == b"IEND":
            check(clen == 0 and end + 4 == len(raw), "PNG IEND 终止块异常")
            seen_iend = True
            break
        pos += 12 + clen
    check(seen_iend, "PNG 缺少 IEND 尾部")

    bpp = channels * (bit_depth // 8)
    stride = w * bpp
    expected = h * (stride + 1)
    inflater = zlib.decompressobj()
    decompressed = inflater.decompress(b"".join(idat_parts), expected + 1)
    check(inflater.eof and not inflater.unused_data and len(decompressed) == expected, "PNG 像素字节数不符")

    pixels = bytearray(h * stride)
    for y in range(h):
        src_row = y * (stride + 1)
        fmode = decompressed[src_row]
        dst_row = y * stride
        prev_row = (y - 1) * stride
        for x in range(stride):
            v = decompressed[src_row + 1 + x]
            a = pixels[dst_row + x - bpp] if x >= bpp else 0
            b = pixels[prev_row + x] if y > 0 else 0
            c = pixels[prev_row + x - bpp] if (y > 0 and x >= bpp) else 0
            if fmode == 0:
                val = v
            elif fmode == 1:
                val = (v + a) & 0xFF
            elif fmode == 2:
                val = (v + b) & 0xFF
            elif fmode == 3:
                val = (v + ((a + b) >> 1)) & 0xFF
            elif fmode == 4:
                p = a + b - c
                pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
                pr = a if (pa <= pb and pa <= pc) else (b if pb <= pc else c)
                val = (v + pr) & 0xFF
            else:
                raise ValueError(f"未知 PNG 滤波类型: {fmode}")
            pixels[dst_row + x] = val

    del decompressed
    rgba16 = None
    if bit_depth == 8:
        rgba = bytearray(w * h * 4)
        if color_type == 6:
            rgba[:] = pixels
        elif color_type == 2:
            for i in range(w * h):
                j = i * 3
                k = i * 4
                rgba[k] = pixels[j]
                rgba[k + 1] = pixels[j + 1]
                rgba[k + 2] = pixels[j + 2]
                rgba[k + 3] = 0 if transparent_key == (pixels[j], pixels[j + 1], pixels[j + 2]) else 255
        elif color_type == 0:
            for i in range(w * h):
                g = pixels[i]
                k = i * 4
                rgba[k] = rgba[k + 1] = rgba[k + 2] = g
                rgba[k + 3] = 0 if transparent_key == (g,) else 255
        elif color_type == 4:
            for i in range(w * h):
                g, al = pixels[i * 2], pixels[i * 2 + 1]
                k = i * 4
                rgba[k] = rgba[k + 1] = rgba[k + 2] = g
                rgba[k + 3] = al
    else:
        rgba16 = array("H")
        for vals in struct.iter_unpack(f">{channels}H", pixels):
            opaque = 0 if vals == transparent_key else 65535
            if color_type == 6:
                rgba16.extend(vals)
            elif color_type == 2:
                rgba16.extend((*vals, opaque))
            elif color_type == 0:
                rgba16.extend((vals[0], vals[0], vals[0], opaque))
            elif color_type == 4:
                rgba16.extend((vals[0], vals[0], vals[0], vals[1]))
        rgba = bytes((v + 128) // 257 for v in rgba16)

    decoded = {"w": w, "h": h, "bits": bit_depth, "channels": channels, "rgba": bytes(rgba)}
    if rgba16 is not None:
        decoded["rgba16"] = rgba16
    return decoded


def encode_png_rgba(w: int, h: int, rgba: bytes) -> bytes:
    """Minimal pure-Python RGBA PNG encoder (useful for offline unit tests)."""
    check(len(rgba) == w * h * 4, "RGBA 缓冲长度不匹配")

    def chunk(ctype: bytes, data: bytes) -> bytes:
        crc = zlib.crc32(ctype + data) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + ctype + data + struct.pack(">I", crc)

    raw_rows = bytearray()
    stride = w * 4
    for y in range(h):
        raw_rows.append(0)
        raw_rows.extend(rgba[y * stride : (y + 1) * stride])
    ihdr = struct.pack(">IIBBBBB", w, h, 8, 6, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(bytes(raw_rows))) + chunk(b"IEND", b"")


def parse_frames_spec(spec: str, min_f: int, max_f: int) -> list[int]:
    check(min_f <= max_f, "工程帧范围为空或倒序")
    if spec == "all":
        return list(range(min_f, max_f + 1))
    nums: list[int] = []
    for part in str(spec).split(","):
        m = re.fullmatch(r"(-?\d+)(?::(-?\d+))?", part.strip())
        check(m is not None, "帧格式应为 0,15,30 或 0:30 或 all")
        lo = int(m.group(1))
        hi = int(m.group(2)) if m.group(2) is not None else lo
        check(lo <= hi, f"帧区间倒序: {part}")
        check(lo >= min_f and hi <= max_f, f"帧号越界（工程范围 {min_f}..{max_f}）: {part}")
        nums.extend(range(lo, hi + 1))
    out = sorted(set(nums))
    check(out, "未选中任何帧")
    return out


def parse_roi(spec: str | None) -> tuple[int, int, int, int] | None:
    if not spec:
        return None
    parts = [p.strip() for p in spec.split(",")]
    check(len(parts) == 4 and all(p.isdigit() for p in parts), "ROI 格式需为 x,y,w,h（非负整数）")
    x, y, w, h = (int(p) for p in parts)
    check(w > 0 and h > 0, "ROI 宽高需大于 0")
    return (x, y, w, h)


def pixel_metrics(
    img: dict[str, Any],
    ref: dict[str, Any] | None = None,
    roi: tuple[int, int, int, int] | None = None,
) -> dict[str, Any]:
    w, h = img["w"], img["h"]
    rgba = img.get("rgba16", img["rgba"])
    if ref is not None:
        check(w == ref["w"] and h == ref["h"], f"对照画幅不一致: {w}x{h} vs {ref['w']}x{ref['h']}")
    left, top, rw, rh = roi if roi is not None else (0, 0, w, h)
    check(left >= 0 and top >= 0 and rw > 0 and rh > 0 and left + rw <= w and top + rh <= h, "ROI 超出画幅")

    visible = 0
    transparent = 0
    luma_sum = 0.0
    changed = 0
    max_diff = 0
    total_diff = 0
    ref_rgba = ref.get("rgba16", ref["rgba"]) if ref is not None else None
    # Compare at the highest precision supplied, then report on the familiar 0..255 scale.
    scale = 257 if "rgba16" in img or (ref is not None and "rgba16" in ref) else 1
    mult = 1 if "rgba16" in img else scale
    ref_mult = 1 if ref is not None and "rgba16" in ref else scale

    for y in range(top, top + rh):
        row_off = y * w * 4
        for x in range(left, left + rw):
            i = row_off + x * 4
            r, g, b, a = rgba[i], rgba[i + 1], rgba[i + 2], rgba[i + 3]
            if a:
                visible += 1
            else:
                transparent += 1
            luma_sum += (0.2126 * r + 0.7152 * g + 0.0722 * b) * mult
            if ref_rgba is not None:
                dr = abs(r * mult - ref_rgba[i] * ref_mult)
                dg = abs(g * mult - ref_rgba[i + 1] * ref_mult)
                db = abs(b * mult - ref_rgba[i + 2] * ref_mult)
                da = abs(a * mult - ref_rgba[i + 3] * ref_mult)
                peak = max(dr, dg, db, da)
                if peak:
                    changed += 1
                    if peak > max_diff:
                        max_diff = peak
                    total_diff += dr + dg + db + da

    npix = rw * rh
    out: dict[str, Any] = {
        "width": rw,
        "height": rh,
        "visible": visible,
        "transparent": transparent,
        "meanLuma": round(luma_sum / (npix * scale), 4),
    }
    if ref_rgba is not None:
        out["changed"] = changed
        out["maxDiff"] = max_diff if scale == 1 else round(max_diff / scale, 6)
        out["meanDiff"] = round(total_diff / (4.0 * npix * scale), 6)
    return out


def _sha256_bytes(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


def _sha256_file(p: pathlib.Path) -> str:
    h = hashlib.sha256()
    with p.open("rb") as fp:
        for chunk in iter(lambda: fp.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def run_render_qa(
    scene_file: pathlib.Path,
    out_dir: pathlib.Path,
    *,
    frames_spec: str,
    against_file: pathlib.Path | None = None,
    camera: str | None = None,
    take: str | None = None,
    width: int | None = None,
    height: int | None = None,
    roi_spec: str | None = None,
    identical: bool = False,
    alpha: bool = False,
    force_standard: bool = False,
) -> dict[str, Any]:
    scene_file = scene_file.resolve(strict=True)
    check(scene_file.suffix.lower() == ".c4d", "render 仅支持 .c4d 工程文件")
    if against_file is not None:
        against_file = against_file.resolve(strict=True)
        check(against_file.suffix.lower() == ".c4d", "--against 需要 .c4d 工程文件")
    out_dir = out_dir.resolve()

    allowed_engines = sorted({eid for ad in ADAPTERS.values() for eid in ad.engine_ids})
    sigs = all_external_signatures()
    report_path = out_dir / "report.json"
    report: dict[str, Any] = {
        "status": "pending",
        "source": str(scene_file),
        "against": str(against_file) if against_file else None,
        "camera": camera,
        "take": take,
        "roi": None,
        "alpha": alpha,
        "identicalRequired": identical,
        "forceStandard": force_standard,
        "missingAssets": {},
        "assetCheckErrors": {},
        "frames": [],
        "calls": [],
    }
    sess = C4DSession()
    sources = [(True, against_file), (False, scene_file)] if against_file else [(False, scene_file)]

    try:
        check(not identical or against_file is not None, "--identical 需要同时指定 --against")
        for name, dim in (("width", width), ("height", height)):
            check(dim is None or (type(dim) is int and dim > 0), f"--{name} 必须为正整数")
        roi = parse_roi(roi_spec)
        report["roi"] = list(roi) if roi else None
        frame_numbers: list[int] | None = None
        baseline_fps: float | None = None
        baseline_size = None
        for is_ref, src_path in sources:
            assert src_path is not None
            sha_before = _sha256_file(src_path)
            # Load offscreen read-only from src_path so relative ./tex/ assets resolve natively
            # and foreground C4D windows are never touched. Verify SHA-256 unchanged afterwards.
            meta = sess.run_host_json(
                HOST_RENDER_SCRIPT,
                {"op": "probe", "filePath": str(src_path), "take": take},
            )
            role = "against" if is_ref else "source"
            if meta.get("missingAssets"):
                report["missingAssets"][role] = meta["missingAssets"]
            if meta.get("assetCheckError"):
                report["assetCheckErrors"][role] = meta["assetCheckError"]
            report["againstRenderDataName" if is_ref else "renderDataName"] = meta.get("renderDataName")
            eng_id = meta["engineId"]
            if eng_id not in allowed_engines and not force_standard:
                matched_notice = None
                for sig in sigs.values():
                    if eng_id in sig.get("engineIds", []):
                        matched_notice = sig["notice"]
                        break
                raise RuntimeError(
                    matched_notice
                    or f"工程渲染引擎 ID={eng_id} 未接入本工具；请改用其专用 CLI，或加 --standard 强制用 C4D Standard 渲染。"
                )
            if identical:
                check(not meta.get("assetCheckError") and not meta.get("missingAssets"),
                      f"{role} 缺少贴图或贴图检查失败，无法执行 --identical，请查 report.json")
            w, h = width or meta["width"], height or meta["height"]
            check(w > 0 and h > 0 and w * h <= 64_000_000, f"不支持的渲染尺寸: {w}x{h}")
            if roi:
                check(roi[0] + roi[2] <= w and roi[1] + roi[3] <= h, "ROI 超出画幅")
            nums = parse_frames_spec(frames_spec, meta["minFrame"], meta["maxFrame"])
            if frame_numbers is None:
                frame_numbers = nums
                baseline_fps = meta["fps"]
                report["fps"] = baseline_fps
                report["numbers"] = nums
                baseline_size = (w, h)
            else:
                check((w, h) == baseline_size, "对照画幅不一致")
                check(abs(meta["fps"] - (baseline_fps or 0.0)) < 1e-4, "对照工程帧率不一致")
                check(nums == frame_numbers, "对照工程帧范围不匹配")

            sub_folder = out_dir / ("before" if is_ref else "frames")
            sub_folder.mkdir(parents=True, exist_ok=True)
            for f in nums:
                fname = f"{f:06d}.png"
                out_png = sub_folder / fname
                sess.run_host_json(
                    HOST_RENDER_SCRIPT,
                    {
                        "op": "render_frame",
                        "filePath": str(src_path),
                        "frame": f,
                        "outPng": str(out_png),
                        "camera": camera,
                        "take": take,
                        "width": width,
                        "height": height,
                        "alpha": alpha,
                        "allowedEngines": allowed_engines,
                        "forceStandard": force_standard,
                    },
                    timeout_seconds=55.0,
                )
                raw_bytes = out_png.read_bytes()
                img = decode_png(raw_bytes)
                check((img["w"], img["h"]) == (w, h), f"第 {f} 帧输出尺寸与预期 {w}x{h} 不符")
                check(not alpha or img["channels"] in (2, 4), f"第 {f} 帧 PNG 缺少请求的 Alpha 通道")
                if not is_ref:
                    ref_img = decode_png((out_dir / "before" / fname).read_bytes()) if against_file else None
                    m = pixel_metrics(img, ref_img, roi)
                    report["frames"].append({
                        "frame": f,
                        "name": fname,
                        "sha256": _sha256_bytes(raw_bytes),
                        "bits": img["bits"],
                        "channels": img["channels"],
                        **m,
                    })
                    if identical:
                        check(ref_img is not None and m.get("changed", 1) == 0, f"第 {f} 帧出现像素差异（changed={m.get('changed')}）")

            check(_sha256_file(src_path) == sha_before, f"渲染期间源文件发生变化: {src_path}")

        report["status"] = "passed"
    except Exception as ex:
        report["status"] = "failed"
        report["error"] = str(ex)
        raise
    finally:
        report["calls"] = sess.calls
        report_path.parent.mkdir(parents=True, exist_ok=True)
        report_path.write_text(
            json.dumps(report, ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8",
        )
    return report
