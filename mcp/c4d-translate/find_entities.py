"""Fast entity lookup (`find`) returning exact names, structural IDs, and hierarchy paths.

Supports:
- Offline lookup against an AI snapshot directory, `edit.ai.json`, or `data/map.json` (zero C4D calls).
- Live read-only lookup against the active foreground C4D document via `--current`.
- Multi-keyword substring or wildcard (`*`, `?`) matching, exact mode, case-sensitive mode,
  duplicate-name warnings, compact human output, and `--json` machine output.
"""

from __future__ import annotations

import fnmatch
from collections import Counter
from typing import Any

KINDS = ("object", "material", "take", "layer")


def _match_rank(
    query: str,
    *,
    name: str,
    uid: str,
    path: str = "",
    extra_fields: tuple[str, ...] = (),
    exact: bool = False,
    case_sensitive: bool = False,
    in_path: bool = False,
) -> int | None:
    q = query if case_sensitive else query.lower()
    n = name if case_sensitive else name.lower()
    u = uid if case_sensitive else uid.lower()
    p = path if case_sensitive else path.lower()
    search_path = in_path or ("/" in q)

    if u == q:
        return 0
    if n == q:
        return 1
    if p and p == q:
        return 2
    if exact:
        return None

    has_wild = ("*" in q) or ("?" in q)
    if has_wild:
        if fnmatch.fnmatchcase(n, q):
            return 3
        if search_path and p and fnmatch.fnmatchcase(p, q):
            return 4
        if fnmatch.fnmatchcase(u, q) and (search_path or q.startswith(("obj:", "mat:", "take:", "layer:"))):
            return 5
        if in_path:
            for ef in extra_fields:
                e = ef if case_sensitive else ef.lower()
                if e and fnmatch.fnmatchcase(e, q):
                    return 6
        return None

    if n.startswith(q):
        return 3
    if q in n:
        return 4
    if search_path and p and q in p:
        return 5
    if (search_path or q.startswith(("obj:", "mat:", "take:", "layer:"))) and q in u:
        return 6
    if in_path:
        for ef in extra_fields:
            e = ef if case_sensitive else ef.lower()
            if e and q in e:
                return 7
    return None


def search_entities(
    model: dict[str, Any],
    queries: list[str],
    *,
    kind: str = "object",
    exact: bool = False,
    case_sensitive: bool = False,
    in_path: bool = False,
    limit: int = 50,
) -> dict[str, Any]:
    """Search objects, materials, takes, and/or layers in a snapshot model."""
    clean_queries = [q.strip() for q in queries if isinstance(q, str) and q.strip()]
    if not clean_queries:
        raise ValueError("请提供至少一个检索关键词（对象名、路径片段、ID 或通配符）")
    if kind not in (*KINDS, "all"):
        raise ValueError(f"不支持的 --kind: {kind}（支持: object, material, take, layer, all）")
    if limit < 0:
        raise ValueError("--limit 不能为负数")

    target_kinds = KINDS if kind == "all" else (kind,)
    ranked: list[tuple[int, int, dict[str, Any]]] = []
    order = 0

    def best_rank(name: str, uid: str, path: str = "", extra: tuple[str, ...] = ()) -> int | None:
        best: int | None = None
        for q in clean_queries:
            r = _match_rank(
                q,
                name=name,
                uid=uid,
                path=path,
                extra_fields=extra,
                exact=exact,
                case_sensitive=case_sensitive,
                in_path=in_path,
            )
            if r is not None and (best is None or r < best):
                best = r
        return best

    if "object" in target_kinds:
        objs = model.get("objects", [])
        name_counts = Counter(o.get("name", "") for o in objs)
        path_counts = Counter(o.get("path", "") for o in objs)
        active_cam_id = model.get("document", {}).get("activeCameraId")
        for o in objs:
            name = str(o.get("name") or "")
            uid = str(o.get("id") or "")
            path = str(o.get("path") or "")
            tname = str(o.get("typeName") or "")
            layer = str(o.get("layer") or "")
            r = best_rank(name, uid, path, (tname, layer))
            if r is None:
                continue
            tracks = {k: v.get("count", 0) for k, v in o.get("tracks", {}).items()}
            nc = name_counts[name]
            pc = path_counts[path]
            ranked.append((
                r,
                order,
                {
                    "kind": "object",
                    "name": name,
                    "id": uid,
                    "path": path,
                    "type": tname,
                    "duplicateName": nc > 1,
                    "nameCount": nc,
                    "ambiguousPath": pc > 1,
                    "activeCamera": uid == active_cam_id,
                    "locked": bool(o.get("locked")),
                    "drivers": list(o.get("drivers", [])),
                    "layer": o.get("layer"),
                    "tracks": tracks,
                },
            ))
            order += 1

    if "material" in target_kinds:
        mats = model.get("materials", [])
        name_counts = Counter(m.get("name", "") for m in mats)
        for m in mats:
            name = str(m.get("name") or "")
            uid = str(m.get("id") or "")
            renderer = str(m.get("renderer") or "")
            tname = str(m.get("typeName") or "")
            r = best_rank(name, uid, "", (renderer, tname))
            if r is None:
                continue
            nc = name_counts[name]
            ranked.append((
                r,
                order,
                {
                    "kind": "material",
                    "name": name,
                    "id": uid,
                    "type": tname,
                    "renderer": renderer,
                    "opaque": bool(m.get("opaque")),
                    "duplicateName": nc > 1,
                    "nameCount": nc,
                    "shaderLinks": dict(m.get("shaderLinks", {})),
                },
            ))
            order += 1

    if "take" in target_kinds:
        takes = model.get("takes", [])
        name_counts = Counter(t.get("name", "") for t in takes)
        active_take_id = model.get("document", {}).get("activeTakeId")
        for t in takes:
            name = str(t.get("name") or "")
            uid = str(t.get("id") or "")
            r = best_rank(name, uid)
            if r is None:
                continue
            nc = name_counts[name]
            ranked.append((
                r,
                order,
                {
                    "kind": "take",
                    "name": name,
                    "id": uid,
                    "isMain": bool(t.get("isMain")),
                    "active": uid == active_take_id,
                    "duplicateName": nc > 1,
                    "nameCount": nc,
                    "overrides": len(t.get("overrides", [])),
                    "renderDataName": t.get("renderDataName"),
                },
            ))
            order += 1

    if "layer" in target_kinds:
        layers = model.get("layers", [])
        name_counts = Counter(l.get("name", "") for l in layers)
        for lay in layers:
            name = str(lay.get("name") or "")
            uid = str(lay.get("id") or "")
            r = best_rank(name, uid)
            if r is None:
                continue
            nc = name_counts[name]
            ranked.append((
                r,
                order,
                {
                    "kind": "layer",
                    "name": name,
                    "id": uid,
                    "locked": bool(lay.get("locked")),
                    "view": bool(lay.get("view", True)),
                    "render": bool(lay.get("render", True)),
                    "duplicateName": nc > 1,
                    "nameCount": nc,
                },
            ))
            order += 1

    ranked.sort(key=lambda item: (item[0], item[1]))
    total = len(ranked)
    sliced = ranked if limit == 0 else ranked[:limit]
    return {
        "queries": clean_queries,
        "kind": kind,
        "exact": exact,
        "caseSensitive": case_sensitive,
        "totalMatches": total,
        "truncated": limit > 0 and total > limit,
        "matches": [item[2] for item in sliced],
    }


def format_find_text(result: dict[str, Any], *, ids_only: bool = False) -> str:
    matches = result["matches"]
    if not matches:
        return f"未找到匹配项（queries={result['queries']}, kind={result['kind']}）。"

    lines: list[str] = []
    if ids_only:
        for m in matches:
            lines.append(f"{m['name']}\t{m['id']}")
        if result["truncated"]:
            lines.append(f"# 已截断：显示 {len(matches)}/{result['totalMatches']} 条，可加 --limit 0 查看全部")
        return "\n".join(lines)

    for m in matches:
        k = m["kind"]
        dup = f" [重名×{m['nameCount']}，请用id]" if m.get("duplicateName") else ""
        if k == "object":
            extras = [f"type={m['type']}"]
            if m.get("activeCamera"):
                extras.append("★当前相机")
            if m.get("locked"):
                extras.append("锁定图层")
            if m.get("drivers"):
                extras.append("drivers=" + ",".join(m["drivers"]))
            if m.get("tracks"):
                tr_str = ",".join(f"{tk}×{cnt}" for tk, cnt in list(m["tracks"].items())[:6])
                extras.append(f"tracks={tr_str}")
            lines.append(
                f"[object] {m['name']}{dup}  id={m['id']}  path={m['path']}  {'  '.join(extras)}"
            )
        elif k == "material":
            state = "opaque" if m.get("opaque") else m.get("renderer", "editable")
            extra = f"  links={','.join(m['shaderLinks'].keys())}" if m.get("shaderLinks") else ""
            lines.append(f"[material] {m['name']}{dup}  id={m['id']}  state={state}{extra}")
        elif k == "take":
            flags = []
            if m.get("isMain"):
                flags.append("主Take")
            if m.get("active"):
                flags.append("当前")
            flags.append(f"overrides={m['overrides']}")
            lines.append(f"[take] {m['name']}{dup}  id={m['id']}  {' '.join(flags)}")
        elif k == "layer":
            flags = "锁定" if m.get("locked") else "正常"
            lines.append(f"[layer] {m['name']}{dup}  id={m['id']}  {flags}")

    if result["truncated"]:
        lines.append(f"... 共命中 {result['totalMatches']} 项，当前仅显示前 {len(matches)} 项（加 --limit 0 查看全部）")
    return "\n".join(lines)
