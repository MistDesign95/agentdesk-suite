"""Start a local Spine rig calibration workspace for one PSD and an optional draft."""

import argparse
import json
import os
import sys
import threading
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlsplit

ROOT = Path(__file__).resolve().parent

from extract import extract
from rig_spec import DEFAULT_ALPHA, Draft, confirm, draft_threshold, group_draw_offsets, json_bytes

STATIC = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/style.css": ("style.css", "text/css; charset=utf-8"),
    "/app.js": ("app.js", "text/javascript; charset=utf-8"),
}


def handler_for(manifest, cache, draft, output):
    safe_images = {"/" + name: cache / name for layer in manifest["layers"]
                   for name in (layer["asset"], layer["preview"]) if name}
    alpha_layers = {layer["id"]: layer for layer in manifest["layers"] if layer["alpha"]}
    workspace_data = json_bytes({
        "manifest": manifest, "spec": draft.spec,
        "assetIds": {key: asset["id"] for key, asset in draft.assets.items()},
        "drawOffsets": group_draw_offsets(draft.spec["layers"], draft.assets),
        "output": str(output),
    })

    class Handler(BaseHTTPRequestHandler):
        def send_data(self, status, data, mime, cache_control="no-store"):
            self.send_response(status)
            self.send_header("Content-Type", mime)
            self.send_header("Content-Length", str(len(data)))
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("X-Frame-Options", "DENY")
            self.send_header("Content-Security-Policy",
                             "default-src 'self'; img-src 'self' data:; "
                             "style-src 'self' 'unsafe-inline'; frame-ancestors 'none'")
            self.send_header("Cache-Control", cache_control)
            self.end_headers()
            self.wfile.write(data)

        def send_json(self, status, data):
            self.send_data(status, json_bytes(data), "application/json; charset=utf-8")

        @property
        def expected_host(self):
            return f"127.0.0.1:{self.server.server_port}"

        def do_GET(self):
            if self.headers.get("Host") != self.expected_host:
                return self.send_json(403, {"error": "请用本机启动时给出的地址打开"})
            url = urlsplit(self.path)
            path = unquote(url.path)
            if path in STATIC:
                filename, mime = STATIC[path]
                return self.send_data(200, (ROOT / "web" / filename).read_bytes(), mime)
            if path == "/api/workspace":
                return self.send_data(200, workspace_data, "application/json; charset=utf-8")
            if path == "/api/health":
                return self.send_json(200, {"ok": True})
            if path == "/api/hits":
                query = parse_qs(url.query)
                try:
                    x, y = (int(query[k][0]) for k in ("x", "y"))
                except (KeyError, ValueError):
                    return self.send_json(400, {"error": "需要整数像素坐标"})
                hits = []
                for key, layer in alpha_layers.items():
                    ax, ay = x - layer["x"], y - layer["y"]
                    if 0 <= ax < layer["width"] and 0 <= ay < layer["height"]:
                        with (cache / layer["alpha"]).open("rb") as stream:
                            stream.seek(ay * layer["width"] + ax)
                            if stream.read(1)[0]:
                                hits.append(key)
                return self.send_json(200, hits)
            if path.startswith("/api/alpha/"):
                layer = alpha_layers.get(path.removeprefix("/api/alpha/"))
                if layer:
                    return self.send_data(200, (cache / layer["alpha"]).read_bytes(), "application/octet-stream",
                                          "private, max-age=3600")
            if path in safe_images:
                return self.send_data(200, safe_images[path].read_bytes(), "image/png", "private, max-age=3600")
            if path.startswith("/weights/draft/") and path.endswith(".png"):
                identifier = path.removeprefix("/weights/draft/").removesuffix(".png")
                if identifier in draft.weights:
                    return self.send_data(200, draft.weights[identifier], "image/png", "private, max-age=3600")
            self.send_json(404, {"error": "文件不存在"})

        def do_POST(self):
            if (self.headers.get("Host") != self.expected_host or
                    self.headers.get("Origin") != f"http://{self.expected_host}"):
                return self.send_json(403, {"error": "来源与本机编辑器地址不一致"})
            if self.path != "/api/confirm":
                return self.send_json(404, {"error": "地址不存在"})
            if self.headers.get_content_type() != "application/json":
                return self.send_json(415, {"error": "确认请求须为 JSON"})
            try:
                size = int(self.headers.get("Content-Length", "0"))
                if not 0 < size <= 128 * 1024 * 1024:
                    return self.send_json(413, {"error": "确认请求为空或超过 128 MiB"})
                request = json.loads(self.rfile.read(size))
                self.send_json(200, confirm(request, draft, manifest, cache, output))
            except (ValueError, TypeError, AttributeError, KeyError, OSError) as error:
                self.send_json(400, {"error": str(error) or "确认数据无效"})

        def log_message(self, message, *args):
            if self.command == "POST":
                super().log_message(message, *args)

    return Handler


def choose_inputs():
    from windows_picker import choose_file

    psd = choose_file("选择角色 PSD", [("Photoshop", "*.psd;*.psb")])
    if not psd:
        return None, None
    parameters = choose_file(
        "选择 rig-spec 初稿（取消可直接打开 PSD）",
        [("rig-spec 初稿", "rig-spec.draft.json"), ("JSON", "*.json")],
        initial_dir=psd.parent,
    )
    return psd, parameters


def default_cache():
    local_appdata = os.environ.get("LOCALAPPDATA")
    base = Path(local_appdata) if local_appdata else Path.home() / "AppData" / "Local"
    return base / "spine-rig-align" / "workspace"


def default_output(psd, parameters):
    return parameters.parent if parameters else psd.parent / psd.stem


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--psd", type=Path)
    parser.add_argument("--choose", action="store_true", help="Choose input files in Windows dialogs")
    parser.add_argument("--parameters", type=Path, help="Path to rig-spec.draft.json")
    parser.add_argument("--group", type=str, default="", help="Optional PSD group path to extract selectively")
    parser.add_argument("--cache-dir", type=Path, default=default_cache(), help="Directory for extracted PSD images")
    parser.add_argument("--output", type=Path, help="Role directory for the confirmed rig-spec")
    parser.add_argument("--port", type=int, default=0)
    parser.add_argument("--no-browser", action="store_true")
    parser.add_argument("--extract-only", action="store_true")
    args = parser.parse_args()
    if not args.psd and not args.choose:
        parser.error("指定 --psd 或 --choose")
    try:
        if args.choose and not args.psd:
            args.psd, picked = choose_inputs()
            args.parameters = args.parameters or picked
            if args.psd is None:
                return 0
        psd = args.psd.resolve(strict=True)
        parameters = args.parameters.resolve(strict=True) if args.parameters else None
        original = parameters.read_bytes() if parameters else None
        draft_json = json.loads(original) if original is not None else None
        threshold = draft_threshold(draft_json) if draft_json is not None else DEFAULT_ALPHA
        group_path = args.group or (
            draft_json.get("source", {}).get("psdGroupPath", "")
            if isinstance(draft_json, dict) and isinstance(draft_json.get("source"), dict) else ""
        )
        include_indices = [
            layer["psdLayerIndex"]
            for layer in (draft_json.get("layers", []) if isinstance(draft_json, dict) else [])
            if isinstance(layer, dict) and type(layer.get("psdLayerIndex")) is int
        ]
        print(f"读取 PSD：{psd}", flush=True)
        cache = extract(
            psd, args.cache_dir.resolve(), threshold,
            group_path=group_path, include_indices=include_indices,
        )
        manifest = json.loads((cache / "manifest.json").read_text(encoding="utf-8"))
        manifest["psdPath"] = str(psd)
        print(f"图层清单：{cache / 'manifest.json'}", flush=True)
        if args.extract_only:
            return 0
        draft = Draft(manifest, cache, parameters, original=original)
        output = args.output.resolve() if args.output else default_output(psd, parameters)
        with ThreadingHTTPServer(("127.0.0.1", args.port), handler_for(manifest, cache, draft, output)) as server:
            url = f"http://127.0.0.1:{server.server_port}/"
            print(f"编辑器：{url}", flush=True)
            if not args.no_browser:
                threading.Thread(target=webbrowser.open, args=(url,), daemon=True).start()
            server.serve_forever()
    except KeyboardInterrupt:
        return 0
    except (ValueError, TypeError, AttributeError, KeyError, OSError) as error:
        print(f"无法打开：{error}", file=sys.stderr, flush=True)
        if args.choose:
            from windows_picker import display_error
            display_error(str(error))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
