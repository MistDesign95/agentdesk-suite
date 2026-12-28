"""Renderer adapter registry, unsupported third-party detection, and custom CLI renderer mounting."""

from __future__ import annotations

import json
import pathlib
from typing import Any

from .base import RendererAdapter
from .standard import STANDARD_ADAPTER

# Register enabled declarative adapters here.
ADAPTERS: dict[str, RendererAdapter] = {
    STANDARD_ADAPTER.name: STANDARD_ADAPTER,
}

# Known third-party renderers intentionally NOT managed by c4d-translate.
UNSUPPORTED_SIGNATURES: dict[str, dict[str, Any]] = {
    "octane": {
        "displayName": "OctaneRender",
        "engineIds": [1029525],
        "materialTypeIds": [1029501, 1029502, 1029503, 1029622],
        "tagTypeIds": [1029524, 1029526, 1029603, 1029643],
        "videopostTypeIds": [1029525],
        "notice": "检测到 Octane 资产/渲染器：本工具不纳管 Octane，相关节点已标记为 opaque 保持原样；如需修改 Octane 请沿用以往方式（cinema4d-mcp）。",
    },
    "redshift": {
        "displayName": "Redshift",
        "engineIds": [1036219],
        "materialTypeIds": [1036224],
        "tagTypeIds": [1036222, 1036751, 1036754],
        "videopostTypeIds": [1036219],
        "nodeSpaceHints": ["redshift"],
        "notice": "检测到 Redshift 资产/渲染器：本工具不纳管 Redshift，相关节点已标记为 opaque 保持原样；如需修改 Redshift 请沿用以往方式。",
    },
}

CUSTOM_REGISTRY_PATH = pathlib.Path(__file__).with_name("custom_registry.json")


def load_custom_renderers(registry_path: pathlib.Path | None = None) -> dict[str, dict[str, Any]]:
    """Load user-mounted custom CLI renderers from custom_registry.json."""
    path = registry_path or CUSTOM_REGISTRY_PATH
    if not path.is_file():
        return {}
    raw = json.loads(path.read_text(encoding="utf-8-sig"))
    entries = raw.get("renderers", []) if isinstance(raw, dict) else []
    out: dict[str, dict[str, Any]] = {}
    for item in entries:
        if not isinstance(item, dict) or not item.get("name"):
            continue
        name = str(item["name"]).strip()
        display = str(item.get("displayName") or name)
        cli = str(item.get("cli") or "").strip()
        doc_path = str(item.get("docPath") or "").strip()
        summary = str(item.get("summary") or "").strip()
        parts = [f"检测到已挂载自建渲染器 {display}（{name}）：已标为 opaque 保持原样，由其专用 CLI 控制。"]
        if summary:
            parts.append(summary)
        if doc_path:
            parts.append(f"控制文档: {doc_path}")
        if cli:
            parts.append(f"CLI 入口: {cli}")
        out[name] = {
            "name": name,
            "displayName": display,
            "engineIds": [int(x) for x in item.get("engineIds", [])],
            "materialTypeIds": [int(x) for x in item.get("materialTypeIds", [])],
            "tagTypeIds": [int(x) for x in item.get("tagTypeIds", [])],
            "videopostTypeIds": [int(x) for x in item.get("videopostTypeIds", [])],
            "nodeSpaceHints": [str(x).lower() for x in item.get("nodeSpaceHints", [])],
            "cli": cli,
            "docPath": doc_path,
            "summary": summary,
            "notice": " ".join(parts),
            "custom": True,
        }
    return out


def all_external_signatures(registry_path: pathlib.Path | None = None) -> dict[str, dict[str, Any]]:
    merged = dict(UNSUPPORTED_SIGNATURES)
    merged.update(load_custom_renderers(registry_path))
    return merged


def get_adapter(name: str) -> RendererAdapter:
    if name not in ADAPTERS:
        raise ValueError(f"未注册的渲染器适配器: {name}（已注册: {', '.join(sorted(ADAPTERS))}）")
    return ADAPTERS[name]


def adapter_for_material(type_id: int | None, node_space: str | None = None) -> RendererAdapter | None:
    for adapter in ADAPTERS.values():
        if adapter.detect_material(type_id, node_space):
            return adapter
    return None


def adapter_for_engine(engine_id: int | None) -> RendererAdapter | None:
    for adapter in ADAPTERS.values():
        if adapter.detect_engine(engine_id):
            return adapter
    return None


def export_host_renderer_config(registry_path: pathlib.Path | None = None) -> dict[str, Any]:
    """Bundle registered adapters + unsupported & mounted custom CLI signatures for host_core.py."""
    return {
        "adapters": [a.export_host_spec() for a in ADAPTERS.values()],
        "unsupported": all_external_signatures(registry_path),
    }


def summarize_renderer_warnings(
    model: dict[str, Any], registry_path: pathlib.Path | None = None
) -> list[str]:
    """Produce human/AI-readable notices for unsupported or mounted custom CLI renderers."""
    sigs = all_external_signatures(registry_path)
    warnings: list[str] = []
    seen: set[str] = set()
    detected = model.get("renderers", {}).get("unsupportedDetected", [])
    for key in detected:
        if key in seen:
            continue
        seen.add(key)
        sig = sigs.get(key)
        if sig:
            warnings.append(sig["notice"])
        else:
            warnings.append(
                f"检测到未接入的渲染器或节点（{key}）：已标记为 opaque 保持原样；可将自建渲染器的 CLI 与控制文档登记到 renderers/custom_registry.json。"
            )
    return warnings
