"""Keep project-local texture paths usable in isolated copies and published builds."""
from __future__ import annotations

import hashlib
import shutil
from pathlib import Path, PureWindowsPath


def sha256_file(p: Path) -> str:
    h = hashlib.sha256()
    with p.open("rb") as fp:
        for chunk in iter(lambda: fp.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


_TEXTURE_SUFFIXES = set(
    ".bmp .dds .exr .gif .hdr .heic .iff .jpeg .jpg .jpe .ktx .png .psb .psd .rla .rpf "
    ".tga .tif .tiff .tx .webp .b3d .mov .mp4 .avi .m4v .mxf".split()
)


def _local_name(name: str) -> Path | None:
    """Never import arbitrary files or expand a path outside the snapshot."""
    p = PureWindowsPath(name)
    if (p.anchor or p.suffix.lower() not in _TEXTURE_SUFFIXES
            or any(part in ("", "..") or part.rstrip(" .") != part
                   or any(c in part for c in ':*?"<>|\0') or PureWindowsPath(part).is_reserved()
                   for part in p.parts)):
        return None
    return Path(*p.parts)


def _copy_checked(root: Path, dest: Path, name: Path, expected: str | None = None) -> str:
    source = (root / name).resolve(strict=True)
    target = dest / name
    if not source.is_relative_to(root.resolve()) or not target.resolve().is_relative_to(dest.resolve()):
        raise ValueError(f"贴图路径超出工程目录: {name}")
    digest = sha256_file(source)
    if expected is not None and digest != expected:
        raise ValueError(f"快照贴图哈希不符，请重新 read: {name}")
    target.parent.mkdir(parents=True, exist_ok=True)
    with source.open("rb") as src, target.open("xb") as dst:
        shutil.copyfileobj(src, dst, 1024 * 1024)
    if sha256_file(target) != digest:
        raise ValueError(f"贴图复制校验失败: {name}")
    return digest


def collect_textures(model: dict, source: Path, data_dir: Path) -> dict[str, str]:
    copied: dict[str, str] = {}
    seen: set[Path] = set()
    for asset in model.get("assets", []):
        if not asset.get("isRelative"):
            continue
        name = _local_name(asset["filename"])
        if name is None:
            continue
        # Cinema 4D also searches tex/ for a bare file name.
        for rel in (name, Path("tex") / name):
            path = source / rel
            if not path.is_file() or not path.resolve().is_relative_to(source.resolve()):
                continue
            if rel not in seen:
                copied[rel.as_posix()] = _copy_checked(source, data_dir, rel)
                seen.add(rel)
            break
    return copied


def texture_issues(model: dict, meta: dict) -> list[str]:
    issues = []
    names = {Path(k) for k in meta.get("textures", {})}
    for asset in model.get("assets", []):
        filename = asset["filename"]
        if not asset.get("existsInCopy", asset.get("exists", False)):
            issues.append(f"副本中缺少贴图，请在源工程收集资源后重新 read: {filename}")
        elif asset.get("isRelative"):
            name = _local_name(filename)
            if name is None or (name not in names and Path("tex") / name not in names):
                issues.append(f"相对贴图未纳入快照，请将其收集到工程目录后重新 read: {filename}")
    return issues


def publish_textures(model: dict, meta: dict, source: Path, dest: Path) -> dict[str, str]:
    issues = texture_issues(model, meta)
    if issues:
        raise ValueError("\n".join(issues[:10]))
    files = meta.get("textures", {})
    for name, digest in files.items():
        rel = _local_name(name)
        if rel is None or not isinstance(digest, str) or len(digest) != 64:
            raise ValueError(f"快照贴图清单无效: {name}")
        _copy_checked(source, dest, rel, digest)
    return files
