"""Strict JSON input shared by scene creation and bundle editing."""
from __future__ import annotations

import json
from pathlib import Path
from typing import Any


def read_json(p: Path) -> Any:
    def unique_pairs(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
        obj: dict[str, Any] = {}
        for k, v in pairs:
            if k in obj:
                raise ValueError(f"{p.name} 存在重复键: {k}")
            obj[k] = v
        return obj

    def invalid_constant(value: str) -> None:
        raise ValueError(f"{p.name} 非法数字: {value}")

    return json.loads(p.read_text(encoding="utf-8-sig"), object_pairs_hook=unique_pairs,
                      parse_constant=invalid_constant)
