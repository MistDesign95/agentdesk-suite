"""Renderer adapter protocol for c4d-translate.

Core c4d-translate stays strictly renderer-agnostic. Each renderer (built-in
Standard/Physical or future custom renderers) plugs in via RendererAdapter.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any


@dataclass(frozen=True)
class RendererParamSpec:
    """One declarative parameter exposed by a renderer adapter."""

    key: str
    desc_id: str  # dot-separated DescID, e.g. "2100"
    value_type: str  # "float", "int", "bool", "rgb", "str"
    min_value: float | None = None
    max_value: float | None = None
    shader_link_id: str | None = None  # optional shader slot that overrides flat value


@dataclass(frozen=True)
class RendererAdapter:
    """Pluggable adapter interface for C4D render engines & materials.

    To add a custom renderer later, create `renderers/<your_renderer>.py`,
    define a subclass/instance of RendererAdapter, and register it in
    `renderers/__init__.py`. Core snapshot/plan/apply/diff automatically picks it up.
    """

    name: str
    display_name: str
    engine_ids: tuple[int, ...] = ()
    material_type_ids: tuple[int, ...] = ()
    tag_type_ids: tuple[int, ...] = ()
    videopost_type_ids: tuple[int, ...] = ()
    material_params: tuple[RendererParamSpec, ...] = ()
    light_tag_params: tuple[RendererParamSpec, ...] = ()
    camera_tag_params: tuple[RendererParamSpec, ...] = ()
    videopost_params: tuple[RendererParamSpec, ...] = ()
    notes: str = ""

    def detect_engine(self, engine_id: int | None) -> bool:
        return engine_id is not None and engine_id in self.engine_ids

    def detect_material(self, type_id: int | None, node_space: str | None = None) -> bool:
        return type_id is not None and type_id in self.material_type_ids and not node_space

    def material_param_map(self) -> dict[str, RendererParamSpec]:
        return {p.key: p for p in self.material_params}

    def export_host_spec(self) -> dict[str, Any]:
        """Serialize declarative specs so host_core.py can inspect/write without hardcoding."""
        def pack(specs: tuple[RendererParamSpec, ...]) -> list[dict[str, Any]]:
            return [
                {
                    "key": p.key,
                    "descId": p.desc_id,
                    "type": p.value_type,
                    "shaderLinkId": p.shader_link_id,
                }
                for p in specs
            ]

        return {
            "name": self.name,
            "displayName": self.display_name,
            "engineIds": list(self.engine_ids),
            "materialTypeIds": list(self.material_type_ids),
            "tagTypeIds": list(self.tag_type_ids),
            "videopostTypeIds": list(self.videopost_type_ids),
            "materialParams": pack(self.material_params),
            "lightTagParams": pack(self.light_tag_params),
            "cameraTagParams": pack(self.camera_tag_params),
            "videopostParams": pack(self.videopost_params),
        }

    def validate_material_value(self, key: str, value: Any) -> Any:
        spec = self.material_param_map().get(key)
        if spec is None:
            raise ValueError(f"渲染器 {self.name} 不支持材质参数: {key}")
        return _validate_typed_value(spec, value)


def _validate_typed_value(spec: RendererParamSpec, value: Any) -> Any:
    import math

    t = spec.value_type
    if t == "bool":
        if not isinstance(value, bool):
            raise ValueError(f"{spec.key} 需要布尔值")
        return value
    if t == "int":
        if isinstance(value, bool) or not isinstance(value, int):
            raise ValueError(f"{spec.key} 需要整数")
        if spec.min_value is not None and value < spec.min_value:
            raise ValueError(f"{spec.key} 超出下限 {spec.min_value}")
        if spec.max_value is not None and value > spec.max_value:
            raise ValueError(f"{spec.key} 超出上限 {spec.max_value}")
        return value
    if t == "float":
        if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
            raise ValueError(f"{spec.key} 需要有限数字")
        v = float(value)
        if spec.min_value is not None and v < spec.min_value:
            raise ValueError(f"{spec.key} 超出下限 {spec.min_value}")
        if spec.max_value is not None and v > spec.max_value:
            raise ValueError(f"{spec.key} 超出上限 {spec.max_value}")
        return v
    if t == "rgb":
        if not isinstance(value, list) or len(value) != 3:
            raise ValueError(f"{spec.key} 需要 3 分量 RGB 数组 [r, g, b]")
        out = []
        for c in value:
            if isinstance(c, bool) or not isinstance(c, (int, float)) or not math.isfinite(c):
                raise ValueError(f"{spec.key} RGB 分量必须为有限数字")
            fc = float(c)
            if fc < 0.0 or fc > 1.0:
                raise ValueError(f"{spec.key} RGB 范围需在 0..1")
            out.append(fc)
        return out
    if t == "str":
        if not isinstance(value, str):
            raise ValueError(f"{spec.key} 需要字符串")
        return value
    raise ValueError(f"未知参数类型: {t}")
