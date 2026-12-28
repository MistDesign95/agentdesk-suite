#!/usr/bin/env python3
"""c4d-translate: AI bidirectional translator for Cinema 4D 2026+ Native MCP.

Core workflow (offline show/plan, lossless copy + reopen-and-compare build):
  read   <scene.c4d | --current> [-o AI]
  show   <edit.ai.json> [target] [--track ...] [--summary | --raw]
  plan   <edit.ai.json>
  build  <edit.ai.json> [-o v2]
  status
  guide  [quick | edit | take | renderers | audit]
"""

from __future__ import annotations

import argparse
import datetime
import json
import pathlib
import shutil
import sys
from typing import Any

from host_core import get_host_script
from mcp_client import C4DSession
from json_io import read_json
from bundle_assets import collect_textures, publish_textures, texture_issues, sha256_file
from find_entities import format_find_text, search_entities
from overview import render_overview
from plan_diff import (
    NUMERIC_TOL,
    SCHEMA,
    check,
    compile_plan,
    differences,
    preview_plan,
    resolve_unique_material,
    resolve_unique_object,
    summarize_tracks,
)
from renderers import ADAPTERS, export_host_renderer_config, load_custom_renderers, summarize_renderer_warnings
from render_qa import run_render_qa
from scene_create import run_create

TOOL_VERSION = "0.3.2"


def save_json(p: pathlib.Path, obj: Any, pretty: bool = True) -> None:
    p.parent.mkdir(parents=True, exist_ok=True)
    text = json.dumps(
        obj,
        ensure_ascii=False,
        allow_nan=False,
        indent=2 if pretty else None,
        separators=None if pretty else (",", ":"),
    )
    p.write_text(text + "\n", encoding="utf-8")


def fresh_dir(target: pathlib.Path) -> pathlib.Path:
    p = target.resolve()
    if p.exists():
        stamp = datetime.datetime.now().strftime("%m%d_%H%M%S_%f")
        p = p.with_name(f"{p.name}_{stamp}")
    p.mkdir(parents=True, exist_ok=False)
    return p


def cmd_status() -> None:
    sess = C4DSession()
    info = sess.ping()
    flags = sess.render_flags()
    docs = sess.list_documents()
    custom = load_custom_renderers()
    out = {
        "toolVersion": TOOL_VERSION,
        "schema": SCHEMA,
        "c4dHost": info.get("host"),
        "pluginVersion": info.get("plugin_version"),
        "sessionId": info.get("session_id"),
        "renderEngine": info.get("render_engine"),
        "renderBusy": flags,
        "openDocuments": len(docs),
        "enabledAdapters": sorted(ADAPTERS.keys()),
        "customRenderers": [
            {"name": k, "displayName": v["displayName"], "cli": v["cli"], "docPath": v["docPath"]}
            for k, v in custom.items()
        ],
    }
    print(json.dumps(out, ensure_ascii=False, indent=2))


def cmd_read(file_path: pathlib.Path | None, current: bool, out_dir: pathlib.Path | None) -> pathlib.Path:
    sess = C4DSession()
    sess.assert_idle_for_python()
    renderer_cfg = export_host_renderer_config()

    source_file: pathlib.Path | None = None
    source_hash: str | None = None
    textures: dict[str, str] = {}

    if current:
        docs = sess.list_documents()
        check(docs, "C4D 当前没有打开的工程")
        model = sess.run_host_json(
            get_host_script(),
            {"op": "snapshot", "rendererConfig": renderer_cfg},
        )
        doc_path_str = model["document"].get("path") or ""
        if doc_path_str and pathlib.Path(doc_path_str).is_file():
            source_file = pathlib.Path(doc_path_str).resolve()
        # Foreground --current snapshots are ALWAYS read-only (baseHash=None) so unsaved
        # in-memory state can never be confused with or published as a stale disk file.
        source_hash = None
        default_out = (
            source_file.with_name(source_file.stem + "_AI")
            if source_file
            else pathlib.Path("C4D_AI").resolve()
        )
        dest = fresh_dir(out_dir or default_out)
        data_dir = dest / "data"
        data_dir.mkdir(parents=True, exist_ok=True)
    else:
        assert file_path is not None
        source_file = file_path.resolve(strict=True)
        check(source_file.suffix.lower() == ".c4d", "read 仅支持 .c4d 工程文件（或使用 --current）")
        source_hash = sha256_file(source_file)
        dest = fresh_dir(out_dir or source_file.with_name(source_file.stem + "_AI"))
        data_dir = dest / "data"
        data_dir.mkdir(parents=True, exist_ok=True)
        base_c4d = data_dir / "base.c4d"
        shutil.copyfile(source_file, base_c4d)
        check(sha256_file(base_c4d) == source_hash, "复制期间源文件发生变化")

        # Load data/base.c4d completely offscreen so foreground windows are never touched
        model = sess.run_host_json(
            get_host_script(),
            {
                "op": "snapshot",
                "filePath": str(base_c4d),
                "rendererConfig": renderer_cfg,
                "sourceDir": str(source_file.parent),
            },
        )
        textures = collect_textures(model, source_file.parent, data_dir)
        if textures:
            model = sess.run_host_json(get_host_script(), {
                "op": "snapshot", "filePath": str(base_c4d), "rendererConfig": renderer_cfg,
                "sourceDir": str(source_file.parent),
            })
        check(sha256_file(source_file) == source_hash, "读取期间原件发生变更")
        check(sha256_file(base_c4d) == source_hash, "读取期间副本发生变更")

    map_path = data_dir / "map.json"
    save_json(map_path, model, pretty=False)
    meta = {
        "schema": SCHEMA,
        "toolVersion": TOOL_VERSION,
        "source": str(source_file) if source_file else None,
        "baseHash": source_hash,
        "mapHash": sha256_file(map_path),
        "readMode": "current" if current else "copy",
        "textures": textures,
        "sessionId": sess.session_id,
        "calls": sess.calls,
    }
    manifest_path = data_dir / "manifest.json"
    save_json(manifest_path, meta, pretty=True)
    manifest_hash = sha256_file(manifest_path)

    edit_path = dest / "edit.ai.json"
    save_json(edit_path, {"schema": SCHEMA, "base": manifest_hash, "edits": []}, pretty=True)
    overview_path = dest / "overview.md"
    overview_path.write_text(render_overview(model, meta), encoding="utf-8")

    print("AI:", edit_path)
    print("Summary:", overview_path)
    print(
        f"Objects: {len(model['objects'])} | Materials: {len(model['materials'])} | "
        f"Takes: {len(model['takes'])} | Editable: {bool(source_hash) and not texture_issues(model, meta)}"
    )
    if not current:
        for issue in texture_issues(model, meta):
            print("NOTICE:", issue)
    for w in summarize_renderer_warnings(model):
        print("NOTICE:", w)
    return dest


def load_snapshot_bundle(edit_file: pathlib.Path) -> tuple[dict[str, Any], dict[str, Any], dict[str, Any], pathlib.Path]:
    edit_file = edit_file.resolve(strict=True)
    doc = read_json(edit_file)
    data_dir = edit_file.parent / "data"
    manifest_path = data_dir / "manifest.json"
    map_path = data_dir / "map.json"
    check(manifest_path.is_file() and map_path.is_file(), "缺少 data/manifest.json 或 data/map.json")
    check(isinstance(doc, dict) and doc.get("schema") == SCHEMA, f"edit.ai.json schema 不匹配，期望 {SCHEMA}")
    check(doc.get("base") == sha256_file(manifest_path), "edit.ai.json 与当前 data/manifest.json 不匹配（可能被篡改或错配）")
    meta = read_json(manifest_path)
    check(meta.get("schema") == SCHEMA, "manifest.json schema 不匹配")
    check(meta.get("mapHash") == sha256_file(map_path), "data/map.json 已被改动，请重新 read")
    model = read_json(map_path)
    return doc, meta, model, data_dir / "base.c4d"


def cmd_show(args: argparse.Namespace) -> None:
    _doc, _meta, model, _base = load_snapshot_bundle(args.file)
    if args.materials:
        print(json.dumps(model.get("materials", []), ensure_ascii=False, indent=2))
        return
    if args.takes:
        print(json.dumps(model.get("takes", []), ensure_ascii=False, indent=2))
        return
    if not args.target:
        brief = [
            {
                "path": o["path"],
                "id": o["id"],
                "type": o["typeName"],
                "locked": o["locked"],
                "drivers": o["drivers"],
                "tracks": {k: v["count"] for k, v in o["tracks"].items()},
            }
            for o in model.get("objects", [])
        ]
        print(json.dumps(brief, ensure_ascii=False, indent=2))
        return
    if args.summary:
        print(json.dumps(summarize_tracks(model, args.target, args.track), ensure_ascii=False, indent=2))
        return
    # Try object first, then material
    try:
        obj = resolve_unique_object(model, args.target)
    except ValueError:
        if any(args.target in (o["name"], o["path"], o["id"]) for o in model["objects"]):
            raise
        mat = resolve_unique_material(model, args.target)
        print(json.dumps(mat, ensure_ascii=False, indent=2))
        return
    if not args.track:
        compact = {
            **{k: v for k, v in obj.items() if k != "tracks"},
            "tracks": {
                k: {kk: vv for kk, vv in t.items() if kk != "keys"}
                for k, t in obj["tracks"].items()
            },
        }
        print(json.dumps(compact, ensure_ascii=False, indent=2))
        return
    tr = obj["tracks"].get(args.track)
    check(tr is not None, f"对象 {obj['path']} 没有轨道 {args.track}")
    if args.raw or "keys" not in tr:
        print(json.dumps(tr, ensure_ascii=False, indent=2))
    else:
        compact_keys = [[k["frame"], k["value"], k.get("interp")] for k in tr["keys"]]
        print(json.dumps({**{k: v for k, v in tr.items() if k != "keys"}, "keys": compact_keys}, ensure_ascii=False, indent=2))


def _load_model_for_find(target_path: pathlib.Path) -> dict[str, Any]:
    p = target_path.resolve(strict=True)
    if p.is_dir():
        edit_cand = p / "edit.ai.json"
        if edit_cand.is_file():
            return load_snapshot_bundle(edit_cand)[2]
        map_cand = p / "data" / "map.json"
        if map_cand.is_file():
            model = read_json(map_cand)
            check(isinstance(model, dict) and isinstance(model.get("objects"), list), "无效的 map.json")
            return model
        raise ValueError(f"目录中未找到 edit.ai.json 或 data/map.json: {p}")
    if p.name == "map.json":
        model = read_json(p)
        check(isinstance(model, dict) and isinstance(model.get("objects"), list), "无效的 map.json")
        return model
    return load_snapshot_bundle(p)[2]


def cmd_find(args: argparse.Namespace) -> None:
    if args.current:
        queries = list(args.terms)
        sess = C4DSession()
        sess.assert_idle_for_python()
        docs = sess.list_documents()
        check(docs, "C4D 当前没有打开的工程")
        model = sess.run_host_json(
            get_host_script(),
            {"op": "snapshot", "rendererConfig": export_host_renderer_config()},
        )
    else:
        check(
            len(args.terms) >= 2,
            "find 离线模式需要 <edit.ai.json|AI目录|map.json> <关键词...>；查前台工程请用 find --current <关键词...>",
        )
        model = _load_model_for_find(pathlib.Path(args.terms[0]))
        queries = list(args.terms[1:])

    result = search_entities(
        model,
        queries,
        kind=args.kind,
        exact=bool(args.exact),
        case_sensitive=bool(args.case),
        in_path=bool(args.in_path),
        limit=args.limit,
    )
    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    else:
        print(format_find_text(result, ids_only=bool(args.ids_only)))


def cmd_plan(edit_file: pathlib.Path) -> None:
    doc, meta, model, base = load_snapshot_bundle(edit_file)
    compiled = compile_plan(model, doc)
    issues = texture_issues(model, meta)
    out = {
        "previewOnly": True,
        "snapshotWritable": bool(meta.get("baseHash") and meta.get("readMode") != "current"
                                 and base.is_file() and not issues),
        "textureIssues": issues,
        "rendererWarnings": summarize_renderer_warnings(model),
        **preview_plan(compiled),
    }
    print(json.dumps(out, ensure_ascii=False, indent=2))


def cmd_build(edit_file: pathlib.Path, out_dir: pathlib.Path | None) -> pathlib.Path:
    doc, meta, model, base_c4d = load_snapshot_bundle(edit_file)
    check(
        meta.get("readMode") != "current" and meta.get("baseHash") and base_c4d.is_file(),
        "当前快照为只读（来自 --current 或未保存工程）；为防止内存与磁盘状态不一致，请先保存工程后使用 read <工程.c4d> 再执行 build",
    )
    check(sha256_file(base_c4d) == meta["baseHash"], "data/base.c4d 哈希不符，请重新 read")

    compiled = compile_plan(model, doc)
    dest = fresh_dir(out_dir or edit_file.parent.with_name(edit_file.parent.name + "_build"))
    audit_dir = dest / "audit"
    audit_dir.mkdir(parents=True, exist_ok=True)
    pending_c4d = dest / "pending.c4d"
    result_c4d = dest / "result.c4d"
    report_path = audit_dir / "report.json"

    total_tracks = sum(len(o.get("tracks", {})) for o in model["objects"])
    opaque_mats = sum(1 for m in model["materials"] if m.get("opaque"))
    report: dict[str, Any] = {
        "schema": SCHEMA,
        "toolVersion": TOOL_VERSION,
        "status": "pending",
        "phase": "init",
        "baseHash": meta["baseHash"],
        "numericTolerance": NUMERIC_TOL,
        "counts": {
            "objects": len(model["objects"]),
            "materials": len(model["materials"]),
            "opaqueMaterials": opaque_mats,
            "takes": len(model["takes"]),
            "tracks": total_tracks,
            "newTakes": len(compiled["takes"]),
            "ops": len(compiled["ops"]),
        },
        "changes": preview_plan(compiled),
        "rendererWarnings": summarize_renderer_warnings(model),
        "differences": [],
        "calls": [],
    }
    save_json(audit_dir / "edit.ai.json", doc, pretty=True)
    save_json(report_path, report, pretty=True)
    print("Output:", dest, flush=True)

    try:
        report["phase"] = "copy"
        shutil.copyfile(base_c4d, pending_c4d)
        check(sha256_file(pending_c4d) == meta["baseHash"], "副本复制哈希不符")
        report["phase"] = "textures"
        report["textures"] = publish_textures(model, meta, base_c4d.parent, dest)
    except Exception as ex:
        report.update(status="failed", error=str(ex))
        save_json(report_path, report)
        raise

    has_changes = bool(compiled["takes"] or compiled["ops"])
    if not has_changes:
        report["method"] = "byte-copy"
        report["outputHash"] = sha256_file(pending_c4d)
        pending_c4d.rename(result_c4d)
        report["status"] = "passed"
        report["phase"] = "complete"
        save_json(report_path, report, pretty=True)
        print("PASS:", result_c4d)
        print("Evidence:", report_path)
        print(json.dumps({"pass": True, "method": "byte-copy", "differences": []}, ensure_ascii=False))
        return dest

    sess = C4DSession()
    renderer_cfg = export_host_renderer_config()
    source_dir = str(dest)  # verify the published folder, independent of the original location
    try:
        report["phase"] = "preflight"
        prior = sess.run_host_json(
            get_host_script(),
            {"op": "snapshot", "filePath": str(pending_c4d), "rendererConfig": renderer_cfg, "sourceDir": source_dir},
        )
        preflight_diffs = differences(model, prior, ignore_doc_path=True)
        if preflight_diffs:
            report["differences"] = preflight_diffs
            raise RuntimeError("打开副本后快照发生预检偏移，已中止写入（请查看 audit/report.json）")

        report["phase"] = "apply"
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

        # Mandatory offscreen reload & full diff verification
        report["phase"] = "verify"
        after = sess.run_host_json(
            get_host_script(),
            {"op": "snapshot", "filePath": str(pending_c4d), "rendererConfig": renderer_cfg, "sourceDir": source_dir},
        )
        save_json(audit_dir / "after.json", after, pretty=False)

        diffs = differences(prior, after, compiled, ignore_doc_path=True)
        report["differences"] = diffs
        check(not diffs, f"保存重开后回读不符（{len(diffs)} 处差异），请查 audit/report.json")
        check(sha256_file(base_c4d) == meta["baseHash"], "构建期间 data/base.c4d 发生变化")

        report["method"] = "reopen-and-compare"
        report["outputHash"] = sha256_file(pending_c4d)
        pending_c4d.rename(result_c4d)
        report["status"] = "passed"
        report["phase"] = "complete"
    except Exception as ex:
        report["status"] = "failed"
        report["error"] = str(ex)
        raise
    finally:
        report["calls"] = sess.calls
        save_json(report_path, report, pretty=True)

    print("PASS:", result_c4d)
    print("Evidence:", report_path)
    brief = {
        "pass": True,
        "readback": True,
        "method": report["method"],
        "ops": len(compiled["ops"]),
        "newTakes": len(compiled["takes"]),
        "differences": [],
    }
    print(json.dumps(brief, ensure_ascii=False, separators=(",", ":")))
    return dest


def cmd_create(scene_file: pathlib.Path, out_dir: pathlib.Path | None) -> pathlib.Path:
    scene_file = scene_file.resolve(strict=True)
    dest = fresh_dir(out_dir or scene_file.with_name(scene_file.stem + "_create"))
    print("Output:", dest, flush=True)
    report = run_create(scene_file, dest)
    print("PASS:", dest / "result.c4d")
    print("Evidence:", dest / "audit" / "report.json")
    brief = {
        "pass": True,
        "readback": True,
        "command": "create",
        "counts": report.get("counts"),
        "differences": [],
    }
    print(json.dumps(brief, ensure_ascii=False, separators=(",", ":")))
    return dest


def cmd_render(args: argparse.Namespace) -> pathlib.Path:
    scene_file = args.file.resolve(strict=True)
    dest = fresh_dir(args.out or scene_file.with_name(scene_file.stem + "_render"))
    print("Output:", dest, flush=True)
    report = run_render_qa(
        scene_file,
        dest,
        frames_spec=args.frames,
        against_file=args.against,
        camera=args.camera,
        take=args.take,
        width=args.width,
        height=args.height,
        roi_spec=args.roi,
        identical=bool(args.identical),
        alpha=bool(args.alpha),
        force_standard=bool(args.standard),
    )
    print("PASS:", len(report["frames"]), "frames")
    if report.get("missingAssets") or report.get("assetCheckErrors"):
        print("NOTICE: 预览有缺图或未能完成贴图检查，详见 report.json 的 missingAssets 和 assetCheckErrors。")
    print("Evidence:", dest / "report.json")
    brief = {
        "pass": True,
        "frames": len(report["frames"]),
        "compared": bool(args.against),
        "maxDiff": max((f.get("maxDiff", 0) for f in report["frames"]), default=0) if args.against else None,
        "changedFrames": sum(1 for f in report["frames"] if f.get("changed", 0) > 0) if args.against else None,
    }
    print(json.dumps(brief, ensure_ascii=False, separators=(",", ":")))
    return dest


def cmd_guide(topic: str) -> None:
    readme = pathlib.Path(__file__).with_name("README.md").read_text(encoding="utf-8-sig")
    titles = {
        "quick": "快速调用",
        "edit": "既有工程编辑",
        "create": "从零创建",
        "render": "抽帧渲染与像素对比",
        "take": "Take 派生与覆写",
        "renderers": "渲染器边界与自建渲染器挂载",
        "audit": "读懂报告",
    }
    title = titles[topic]
    parts = readme.split("\n## " + title + "\n", 1)
    check(len(parts) == 2, f"README 缺少章节: {title}")
    print(parts[1].split("\n## ", 1)[0].strip())


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(
        prog="c4d-translate",
        description="Cinema 4D 2026+ 原生 MCP AI 双向翻译器（只读输入、副本构建、重开全量回读验收）",
    )
    ap.add_argument("--version", action="version", version=f"c4d-translate {TOOL_VERSION}")
    sub = ap.add_subparsers(dest="command", required=True)

    g = sub.add_parser("guide", help="查看快速调用、编辑、创建、渲染、Take、渲染器挂载或报告说明")
    g.add_argument("topic", nargs="?", choices=["quick", "edit", "create", "render", "take", "renderers", "audit"], default="quick")

    sub.add_parser("status", help="只读检查 C4D MCP 连通性、渲染占用状态与已启用适配器")

    p_read = sub.add_parser("read", help="读取 .c4d 工程或当前前台工程，生成 overview.md 与 edit.ai.json")
    p_read.add_argument("file", nargs="?", type=pathlib.Path, help=".c4d 工程路径（与 --current 互斥）")
    p_read.add_argument("--current", action="store_true", help="只读采集 C4D 当前活动工程")
    p_read.add_argument("-o", "--out", type=pathlib.Path, help="输出目录（重名自动加时间戳）")

    p_show = sub.add_parser("show", help="离线查询对象、材质、Take 或动画轨道（零接触 C4D）")
    p_show.add_argument("file", type=pathlib.Path, help="edit.ai.json 路径")
    p_show.add_argument("target", nargs="?", help="对象路径/名称/ID 或材质名称/ID")
    p_show.add_argument("--track", help="查看指定动画轨道")
    p_show.add_argument("--materials", action="store_true", help="列出全部材质")
    p_show.add_argument("--takes", action="store_true", help="列出全部 Take")
    fmt = p_show.add_mutually_exclusive_group()
    fmt.add_argument("--summary", action="store_true", help="输出轨道极值、帧范围与插值摘要")
    fmt.add_argument("--raw", action="store_true", help="输出原始键、切线手柄与 NBIT 标志")

    p_find = sub.add_parser("find", help="按名称/路径/通配符速查对象（或材质/Take/图层），直接输出名称与结构 ID")
    p_find.add_argument("--current", action="store_true", help="直接只读检索 C4D 当前前台工程（无需先 read）")
    p_find.add_argument("--kind", choices=["object", "material", "take", "layer", "all"], default="object", help="检索类型（默认 object）")
    p_find.add_argument("--exact", action="store_true", help="仅精确匹配名称、路径或 ID")
    p_find.add_argument("--case", action="store_true", help="区分大小写（默认不区分）")
    p_find.add_argument("--in-path", action="store_true", help="同时检索父级路径、对象类型与图层名")
    p_find.add_argument("--limit", type=int, default=50, help="最多显示条数（0 表示不限，默认 50）")
    p_find.add_argument("--ids-only", action="store_true", help="仅输出 名称<TAB>ID 两列，方便复制")
    p_find.add_argument("--json", action="store_true", help="输出结构化 JSON")
    p_find.add_argument("terms", nargs="+", help="离线模式：<edit.ai.json|AI目录|map.json> <关键词...>；--current 模式：<关键词...>")

    p_plan = sub.add_parser("plan", help="离线预演 edit.ai.json 命中范围与校验（零接触 C4D）")
    p_plan.add_argument("file", type=pathlib.Path, help="edit.ai.json 路径")

    p_build = sub.add_parser("build", help="在独立副本上执行改动并重开全量回读验收")
    p_build.add_argument("file", type=pathlib.Path, help="edit.ai.json 路径")
    p_build.add_argument("-o", "--out", type=pathlib.Path, help="输出目录（重名自动加时间戳）")

    p_create = sub.add_parser("create", help="从声明式 scene.json 从零创建 .c4d 并重开全量回读验收")
    p_create.add_argument("file", type=pathlib.Path, help="scene.json 路径")
    p_create.add_argument("-o", "--out", type=pathlib.Path, help="输出目录（重名自动加时间戳）")

    p_render = sub.add_parser("render", help="对 .c4d 抽帧渲染 PNG，并可选与原件做 ROI 像素对照验收")
    p_render.add_argument("file", type=pathlib.Path, help="待渲染的 .c4d 路径")
    p_render.add_argument("--frames", required=True, help="帧清单：0,15,30 或 0:30 或 all")
    p_render.add_argument("--against", type=pathlib.Path, help="对照 .c4d 路径（逐帧算像素差异）")
    p_render.add_argument("--camera", help="指定相机路径或唯一名称")
    p_render.add_argument("--take", help="指定渲染 Take 名称")
    p_render.add_argument("--width", type=int, help="覆盖渲染宽度")
    p_render.add_argument("--height", type=int, help="覆盖渲染高度")
    p_render.add_argument("--roi", help="局部统计区域 x,y,w,h")
    p_render.add_argument("--identical", action="store_true", help="要求与 --against 零像素差异")
    p_render.add_argument("--alpha", action="store_true", help="同时输出 PNG Alpha 通道")
    p_render.add_argument("--standard", action="store_true", help="忽略工程渲染引擎，强制用 C4D Standard 渲染")
    p_render.add_argument("-o", "--out", type=pathlib.Path, help="输出目录（重名自动加时间戳）")

    args = ap.parse_args(argv)
    if args.command == "guide":
        cmd_guide(args.topic)
    elif args.command == "status":
        cmd_status()
    elif args.command == "read":
        check(bool(args.current) != bool(args.file), "read 必须提供 .c4d 路径或 --current 之一")
        cmd_read(args.file, args.current, args.out)
    elif args.command == "show":
        cmd_show(args)
    elif args.command == "find":
        cmd_find(args)
    elif args.command == "plan":
        cmd_plan(args.file)
    elif args.command == "build":
        cmd_build(args.file, args.out)
    elif args.command == "create":
        cmd_create(args.file, args.out)
    elif args.command == "render":
        cmd_render(args)
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as ex:
        print(f"ERROR: {type(ex).__name__}: {ex}", file=sys.stderr)
        raise SystemExit(1)
