"""Built-in adapter for Cinema 4D Standard / Physical renderer & Mmaterial (5703)."""

from __future__ import annotations

from .base import RendererAdapter, RendererParamSpec

STANDARD_ADAPTER = RendererAdapter(
    name="standard",
    display_name="Cinema 4D Standard / Physical",
    engine_ids=(0, 1023342, 300001061),  # Standard, Physical, Viewport Renderer
    material_type_ids=(5703,),  # c4d.Mmaterial
    material_params=(
        RendererParamSpec("useColor", "2000", "bool"),
        RendererParamSpec("color", "2100", "rgb", shader_link_id="8000"),
        RendererParamSpec("colorBrightness", "2101", "float", 0.0, 100.0),
        RendererParamSpec("useLuminance", "2002", "bool"),
        RendererParamSpec("luminanceColor", "2300", "rgb", shader_link_id="8002"),
        RendererParamSpec("luminanceBrightness", "2301", "float", 0.0, 100.0),
        RendererParamSpec("useTransparency", "2003", "bool"),
        RendererParamSpec("transparencyColor", "2400", "rgb", shader_link_id="8003"),
        RendererParamSpec("transparencyBrightness", "2401", "float", 0.0, 100.0),
        RendererParamSpec("useReflectance", "2004", "bool"),
        RendererParamSpec("useAlpha", "2008", "bool"),
        RendererParamSpec("roughness", "1135", "float", 0.0, 1.0),
    ),
    notes="仅覆盖 C4D 原生 Standard/Physical 基础通道；通道上挂有 Shader 链接时写纯色会先校验保护。",
)
