"""Extract PSD layer images, preserving PSD canvas coordinates."""

import hashlib
import json
import shutil
import tempfile
from pathlib import Path

import numpy as np


def sha256(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def crop_to_canvas(image, bounds, canvas_size, threshold):
    left, top, right, bottom = bounds
    x, y = max(left, 0), max(top, 0)
    limit_x, limit_y = min(right, canvas_size[0]), min(bottom, canvas_size[1])
    empty = (min(x, canvas_size[0]), min(y, canvas_size[1])) * 2
    if limit_x <= x or limit_y <= y:
        return None, empty
    image = image.crop((x - left, y - top, limit_x - left, limit_y - top))
    cutoff = max(threshold, 1)
    alpha = image.getchannel("A").point([value if value >= cutoff else 0 for value in range(256)])
    crop = alpha.getbbox()
    if crop is None:
        return None, empty
    image.putalpha(alpha)
    return image.crop(crop), (x + crop[0], y + crop[1], x + crop[2], y + crop[3])


def scope_key(group_path="", include_indices=None):
    group = (group_path or "").strip().strip("/")
    indices = sorted({int(i) for i in (include_indices or [])})
    if not group and not indices:
        return None
    spec = {"group": group, "indices": indices}
    digest = hashlib.sha256(
        json.dumps(spec, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    ).hexdigest()[:12]
    return spec, digest


def extract(psd_path, cache, alpha_threshold=None, *, group_path="", include_indices=None):
    from PIL import Image, ImageChops
    from psd_tools import PSDImage
    from psd_tools.api.pil_io import get_pil_mode, post_process
    from psd_tools.composite.composite import Compositor
    from psd_tools.constants import Resource

    digest = sha256(psd_path)
    scoped_info = scope_key(group_path, include_indices)
    if scoped_info is None:
        scope_spec = None
        prefix = "v2-" if alpha_threshold is None else f"v3-a{alpha_threshold}-"
    else:
        scope_spec, scope_hash = scoped_info
        prefix = f"v4-s{scope_hash}-" if alpha_threshold is None else f"v4-a{alpha_threshold}-s{scope_hash}-"
    destination = cache / (prefix + digest)
    if (destination / "manifest.json").is_file():
        return destination

    target_group = scope_spec["group"] if scope_spec else ""
    index_set = set(scope_spec["indices"]) if scope_spec else set()
    scoped = scope_spec is not None

    psd = PSDImage.open(psd_path)
    cache.mkdir(parents=True, exist_ok=True)
    temporary = Path(tempfile.mkdtemp(prefix=".extract-", dir=cache))
    try:
        (temporary / "layers").mkdir()
        (temporary / "preview").mkdir()
        (temporary / "alpha").mkdir()
        layers = []
        all_groups = []
        kept_group_ids = set()
        group_parent = {}
        ids = set()
        next_index = 0
        leaf_draw_order = 0

        def mark_ancestors(group_id):
            cur = group_id
            while cur and cur not in kept_group_ids:
                kept_group_ids.add(cur)
                cur = group_parent.get(cur)

        def render_item(item, masks, base_info):
            left, top, right, bottom = item.bbox
            image_bounds = item.bbox
            width, height = right - left, bottom - top
            image = None
            if width > 0 and height > 0:
                # Clipping layers are separate entries in the manifest. Suppress
                # their inclusion when compositing a base layer.
                if item.clipping:
                    compositor = Compositor(item.bbox, 1.0, 0.0, layer_filter=lambda layer: layer is item)
                    compositor.apply(item, clip_compositing=True)
                    color, _, alpha = compositor.finish()
                    mode = get_pil_mode(psd.color_mode)
                    if mode in {"1", "L"}:
                        color = color[:, :, 0]
                    elif mode == "P":
                        mode = "RGB"
                    rendered = Image.fromarray((255 * color).astype(np.uint8), mode)
                    profile = psd.image_resources.get_data(Resource.ICC_PROFILE)
                    image = post_process(rendered, Image.fromarray((255 * alpha[:, :, 0]).astype(np.uint8)), profile)
                else:
                    image = item.composite(viewport=item.bbox, layer_filter=lambda layer: layer is item)
            if image is not None:
                image = image.convert("RGBA")
                alpha = image.getchannel("A")
                if item.clipping and base_info:
                    base_asset, base_bbox, base_item = base_info
                    base_alpha = None
                    if base_asset:
                        with Image.open(temporary / base_asset) as base_image:
                            base_alpha = base_image.getchannel("A")
                    elif base_item is not None:
                        base_img, base_bbox = render_item(base_item, masks, None)
                        if base_img is not None:
                            base_alpha = base_img.getchannel("A")
                    if base_alpha is not None and base_bbox is not None:
                        l, t, _, _ = base_bbox
                        alpha = ImageChops.multiply(alpha, base_alpha.crop((left - l, top - t, right - l, bottom - t)))
                elif masks:
                    compositor = Compositor(item.bbox, 1.0, 0.0)
                    for mask in masks:
                        shape, opacity = compositor._get_mask(mask)
                        if isinstance(shape, np.ndarray):
                            inherited_alpha = Image.fromarray((255 * shape[:, :, 0] * opacity).astype(np.uint8))
                            alpha = ImageChops.multiply(alpha, inherited_alpha)
                image.putalpha(alpha)
            if alpha_threshold is not None and image is not None:
                image, image_bounds = crop_to_canvas(image, image_bounds, (psd.width, psd.height), alpha_threshold)
            return image, image_bounds

        def visit(container, parent=None, names=(), indices=(), masks=(), in_target_group=False):
            nonlocal next_index, leaf_draw_order
            base = None
            for index, item in enumerate(container):
                item_indices = (*indices, index)
                item_names = (*names, item.name)
                embedded_id = item.layer_id
                kind_prefix = "group" if item.is_group() else "layer"
                identifier = f"{kind_prefix}_{embedded_id}"
                if embedded_id < 0 or identifier in ids:
                    identifier = kind_prefix + "_path_" + "_".join(map(str, item_indices))
                ids.add(identifier)
                item_path = "/".join(item_names)
                common = {
                    "id": identifier,
                    "psdLayerId": embedded_id if embedded_id >= 0 else None,
                    "psdLayerIndex": next_index,
                    "name": item.name,
                    "psdPath": item_path,
                    "group": parent,
                    "visible": item.is_visible(),
                    "opacity": item.opacity,
                    "blendMode": item.blend_mode.value.decode("ascii", errors="replace"),
                }
                layer_index = next_index
                next_index += 1
                if item.is_group():
                    all_groups.append(common)
                    group_parent[identifier] = parent
                    child_in_target = in_target_group or (bool(target_group) and item_path == target_group)
                    if not scoped or child_in_target:
                        mark_ancestors(identifier)
                    inherited = (*masks, item) if item.has_mask() or item.has_vector_mask() else masks
                    visit(item, identifier, item_names, item_indices, inherited, child_in_target)
                    base = None
                    continue

                draw_order = leaf_draw_order
                leaf_draw_order += 1
                want = (not scoped) or in_target_group or (layer_index in index_set)
                if not want:
                    if not item.clipping:
                        base = (None, None, item)
                    continue

                mark_ancestors(parent)
                image, image_bounds = render_item(item, masks, base)
                left, top, right, bottom = image_bounds
                width, height = right - left, bottom - top
                asset = None
                preview = None
                alpha_path = None
                if image is not None:
                    alpha = image.getchannel("A")
                    asset = f"layers/{identifier}.png"
                    image.save(temporary / asset, compress_level=1)
                    alpha_path = f"alpha/{identifier}.bin"
                    (temporary / alpha_path).write_bytes(alpha.tobytes())
                    preview = asset
                    if max(width, height) > 1750:
                        preview = f"preview/{identifier}.png"
                        thumb = image.copy()
                        thumb.thumbnail((1750, 1750), Image.Resampling.LANCZOS)
                        thumb.save(temporary / preview, compress_level=1)
                if not item.clipping:
                    base = (asset, image_bounds, item)
                layers.append(common | {
                    "kind": item.kind,
                    "clipping": bool(item.clipping),
                    "x": left, "y": top, "width": width, "height": height,
                    "psdBbox": [left, top, width, height] if asset else None,
                    "drawOrder": draw_order, "asset": asset, "preview": preview, "alpha": alpha_path,
                })

        visit(psd)
        groups = [g for g in all_groups if (not scoped or g["id"] in kept_group_ids)]
        if psd.has_preview():
            reference = psd.topil()
            if reference is not None:
                reference = reference.convert("RGBA")
                if scoped and max(reference.size) > 1750:
                    reference.thumbnail((1750, 1750), Image.Resampling.LANCZOS)
                reference.save(temporary / "photoshop-reference.png", compress_level=1)
        elif not scoped:
            reference = psd.topil()
            if reference is not None:
                reference.convert("RGBA").save(temporary / "photoshop-reference.png", compress_level=1)
        manifest = {
            "psdPath": str(psd_path),
            "psdSha256": digest,
            "alphaThreshold": alpha_threshold,
            "canvasWidth": psd.width, "canvasHeight": psd.height,
            **({"scope": scope_spec} if scope_spec is not None else {}),
            "groups": groups, "layers": layers,
        }
        (temporary / "manifest.json").write_text(
            json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8",
        )
        if sha256(psd_path) != digest:
            raise ValueError("PSD 在提取时发生变动，请重新打开")
        try:
            temporary.rename(destination)
        except OSError:
            if not (destination / "manifest.json").is_file():
                raise
    finally:
        if temporary.exists():
            shutil.rmtree(temporary)
    return destination
