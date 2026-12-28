import argparse
import json
import pathlib
import urllib.request


import sys
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent / 'c4d-translate'))
from mcp_client import MCPTransport, discover_token_file, open_local, parse_mcp_response

def post(message):
    token = discover_token_file().read_text(encoding="utf-8").strip()
    request = urllib.request.Request(
        MCPTransport().endpoint,
        data=json.dumps(message, ensure_ascii=False).encode("utf-8"),
        method="POST",
        headers={
            "Authorization": "Bearer " + token,
            "Accept": "application/json, text/event-stream",
            "Content-Type": "application/json",
        },
    )
    with open_local(request, timeout=180) as response:
        body = response.read().decode("utf-8", "replace")
    return parse_mcp_response(body)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("tool")
    parser.add_argument("--args", default="{}")
    parser.add_argument("--args-file")
    parser.add_argument("--code-file")
    parser.add_argument(
        "--save-image",
        help="write image content (e.g. capture_viewport / render_preview_image) to this PNG path",
    )
    options = parser.parse_args()

    if options.args_file:
        arguments = json.loads(pathlib.Path(options.args_file).read_text(encoding="utf-8"))
    else:
        arguments = json.loads(options.args)
    if options.code_file:
        arguments["code"] = pathlib.Path(options.code_file).read_text(encoding="utf-8")

    reply = post(
        {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": {"name": options.tool, "arguments": arguments},
        }
    )
    result = reply.get("result", reply)
    if options.save_image and isinstance(result, dict):
        import base64

        images = [b for b in result.get("content", []) if b.get("type") == "image"]
        if not images:
            print(json.dumps(reply, ensure_ascii=False, indent=2))
            raise SystemExit("no image in reply")
        target = pathlib.Path(options.save_image)
        target.parent.mkdir(parents=True, exist_ok=True)
        saved = []
        for i, block in enumerate(images):
            path = target if i == 0 else target.with_name(f"{target.stem}_{i}{target.suffix}")
            path.write_bytes(base64.b64decode(block["data"]))
            saved.append(str(path))
        print(json.dumps({"saved": saved}, ensure_ascii=False))
        return
    structured = result.get("structuredContent") if isinstance(result, dict) else None
    if structured is not None:
        print(json.dumps(structured, ensure_ascii=False, indent=2))
        return
    print(json.dumps(reply, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
