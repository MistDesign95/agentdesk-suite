"""Generate concise, AI-first overview.md from a C4D snapshot."""

from __future__ import annotations

from typing import Any
from bundle_assets import texture_issues

from renderers import summarize_renderer_warnings


def _clean(s: Any) -> str:
    return str(s or "").replace("\r", " ").replace("\n", " ").replace("|", "｜").strip()[:100]


def render_overview(model: dict[str, Any], meta: dict[str, Any]) -> str:
    doc = model["document"]
    objs = model.get("objects", [])
    mats = model.get("materials", [])
    takes = model.get("takes", [])
    assets = model.get("assets", [])

    total_tracks = sum(len(o.get("tracks", {})) for o in objs)
    total_keys = sum(t.get("count", 0) for o in objs for t in o.get("tracks", {}).values())
    blocked_tracks = sum(1 for o in objs for t in o.get("tracks", {}).values() if t.get("block"))
    opaque_mats = sum(1 for m in mats if m.get("opaque"))
    missing_at_source = [a["filename"] for a in assets if not a.get("existsAtSource", a.get("exists", False))]
    missing_in_copy = [a["filename"] for a in assets if not a.get("existsInCopy", a.get("exists", False))]
    issues = texture_issues(model, meta)
    writable = meta.get("baseHash") and meta.get("readMode") != "current" and not issues

    asset_note = f"{len(assets)} 贴图（源目录缺失 {len(missing_at_source)}"
    if len(missing_in_copy) != len(missing_at_source):
        asset_note += f"，隔离副本相对路径未随拷 {len(missing_in_copy)}"
    asset_note += "）"

    lines = [
        "# C4D 工程摘要",
        "",
        f"{_clean(meta.get('source') or doc.get('name') or '未命名工程')} · "
        f"{'可构建副本' if writable else '只读快照'}",
        f"{doc['fps']:g} fps | 帧范围 {doc['minFrame']:g}..{doc['maxFrame']:g} | "
        f"{len(objs)} 对象 | {len(mats)} 材质（{opaque_mats} opaque）| {len(takes)} Take | "
        f"{total_tracks} 动画轨（{total_keys} 键，{blocked_tracks} 受保护）| {asset_note}",
        "",
        "**规则**：只改 `edit.ai.json`；禁止手动改 `data/`。旋转统一用**度数**（H/P/B）。"
        "动画使用稀疏关键帧，新写 `keys` 默认 `smooth`（自动置 `NBIT_CKEY_AUTO + CLAMP`，动画师可手调曲线）。"
        "改前离线 `plan`，成功标志为 `audit/report.json` 中 `status=\"passed\"` 且 `differences=[]`。",
        "",
        "常用命令：`find edit.ai.json 关键词` | `show edit.ai.json [对象路径或ID] [--summary | --raw]` | `plan edit.ai.json` | `build edit.ai.json -o v2`",
    ]

    warnings = summarize_renderer_warnings(model)
    if warnings:
        lines.append("")
        lines.append("## 渲染器与边界提示")
        for w in warnings:
            lines.append(f"- {w}")

    if missing_at_source:
        lines.append("")
        lines.append("## 源目录缺失贴图（前 15 项）")
        for f in missing_at_source[:15]:
            lines.append(f"- {_clean(f)}")
    if meta.get("readMode") == "current":
        lines.extend(["", "前台快照仅供查看。需要构建时请先保存工程，再按文件路径读取。"])
    elif issues:
        lines.extend(["", "## 构建前需处理的贴图", *[f"- {_clean(i)}" for i in issues[:15]]])
    elif meta.get("textures"):
        lines.extend(["", f"已随快照收集 {len(meta['textures'])} 个相对贴图。交付时请保留 result.c4d 旁的贴图目录。"])

    rds = model.get("renderData", [])
    if rds:
        lines.extend(["", "## 渲染设置", "", "|名称|当前|引擎ID|分辨率|帧率|帧段|", "|---|---|---|---|---|---|"])
        for r in rds[:12]:
            fr = f"{r['frameFrom']}..{r['frameTo']}" if r.get("frameFrom") is not None else "-"
            lines.append(
                f"|{_clean(r['name'])}|{'✓' if r['active'] else ''}|{r['engineId']}|"
                f"{r['width']:g}×{r['height']:g}|{r['frameRate']:g}|{fr}|"
            )

    if takes:
        lines.extend(["", "## Take 列表", "", "|名称|主Take|启用|覆写数|渲染设置|", "|---|---|---|---|---|"])
        for t in takes[:20]:
            lines.append(
                f"|{_clean(t['name'])}|{'✓' if t.get('isMain') else ''}|{'✓' if t.get('checked') else ''}|"
                f"{len(t.get('overrides', []))}|{_clean(t.get('renderDataName') or '-')}|"
            )

    lines.extend(["", "## 对象大纲（前 40 项）", "", "|路径|类型|标签/保护|动画轨道|", "|---|---|---|---|"])
    for o in objs[:40]:
        flags = []
        if o["id"] == doc.get("activeCameraId"):
            flags.append("★当前相机")
        if o.get("locked"):
            flags.append("锁定图层")
        flags.extend(o.get("drivers", []))
        tr_parts = []
        for tname, tinfo in o.get("tracks", {}).items():
            tag = f"{tname}×{tinfo['count']}"
            if tinfo.get("block"):
                tag += f"({tinfo['block']})"
            tr_parts.append(tag)
        lines.append(
            f"|{_clean(o['path'])}|{_clean(o['typeName'])}|"
            f"{_clean(' '.join(flags)) or '-'}|{_clean(' '.join(tr_parts[:6])) or '-'}|"
        )
    if len(objs) > 40:
        lines.append(f"\n余下 {len(objs) - 40} 个对象请用 `find edit.ai.json 关键词` 或 `show edit.ai.json` 查询。")

    if mats:
        lines.extend(["", "## 材质（前 25 项）", "", "|名称|渲染器|状态|说明|", "|---|---|---|---|"])
        for m in mats[:25]:
            status = "opaque(只读)" if m.get("opaque") else "可编辑"
            note = (
                f"链接: {', '.join(m.get('shaderLinks', {}).keys())}"
                if m.get("shaderLinks")
                else _clean(m.get("nodeSpace") or m.get("typeName"))
            )
            lines.append(f"|{_clean(m['name'])}|{_clean(m['renderer'])}|{status}|{_clean(note)}|")
        if len(mats) > 25:
            lines.append(f"\n余下 {len(mats) - 25} 个材质请用 `show edit.ai.json --materials` 查询。")

    return "\n".join(lines) + "\n"
