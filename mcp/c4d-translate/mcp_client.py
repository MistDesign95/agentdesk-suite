"""Zero-dependency HTTP client and safety guard for Cinema 4D 2026+ Native MCP.

Security & operational guarantees:
- Auto-discovers the latest token from `%APPDATA%/Maxon/Maxon Cinema 4D*/prefs/mcp/token`
  (or `C4D_MCP_TOKEN_FILE`). Never persists or prints the token.
- Locks `session_id` from `ping()` so C4D restarts mid-operation are caught immediately.
- Checks `get_render_status()` before any `exec_python` call (because `exec_python` invokes
  `c4d.StopAllThreads()` and would kill an active render). Only inspects top-level boolean
  flags — never dumps huge historical render queues.
- Most operations (read/build/create/render) run on offscreen `BaseDocument`/`LoadDocument`
  instances via `KillDocument`, never touching or closing the user's foreground document list.
- When foreground document helpers (`open_isolated_copy`/`close_owned`) are used, they track
  exact document path identity and never blindly force-close index 0.
"""

from __future__ import annotations

import glob
import re
import json
import os
import pathlib
import tempfile
import time
import urllib.error
import urllib.request
from typing import Any

class LocalRedirectGuard(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        raise RuntimeError("Refusing MCP redirect.")

def open_local(req, **kwargs):
    if not re.fullmatch(r"http://127\.0\.0\.1:[0-9]{1,5}/mcp", req.full_url):
        raise ValueError("Expected a loopback MCP endpoint.")
    return urllib.request.build_opener(urllib.request.ProxyHandler({}), LocalRedirectGuard).open(req, **kwargs)

DEFAULT_ENDPOINT = "http://127.0.0.1:5556/mcp"


def norm_path(p: str | pathlib.Path) -> str:
    return os.path.normcase(os.path.abspath(str(p)))


def discover_token_file() -> pathlib.Path:
    override = os.environ.get("C4D_MCP_TOKEN_FILE", "").strip()
    if override:
        p = pathlib.Path(override)
        if not p.is_file():
            raise RuntimeError(f"环境变量 C4D_MCP_TOKEN_FILE 指向的文件不存在: {p}")
        return p

    appdata = os.environ.get("APPDATA", "")
    if not appdata: raise RuntimeError("Set C4D_MCP_TOKEN_FILE.")
    pattern = os.path.join(appdata, "Maxon", "Maxon Cinema 4D*", "prefs", "mcp", "token")
    matches = [pathlib.Path(x) for x in glob.glob(pattern) if os.path.isfile(x)]
    if not matches:
        raise RuntimeError(
            "未找到 Cinema 4D MCP token 文件。请在 C4D 设置中开启 MCP 服务，或设置 C4D_MCP_TOKEN_FILE。"
        )
    matches.sort(key=lambda x: x.stat().st_mtime, reverse=True)
    return matches[0]


def parse_mcp_response(body: str) -> dict[str, Any]:
    """Parse either plain JSON or Streamable-HTTP SSE (`data: ...`) MCP responses."""
    text = body.strip()
    if not text:
        raise RuntimeError("C4D MCP 返回空响应")
    if text.startswith("{"):
        return json.loads(text)
    events: list[dict[str, Any]] = []
    for line in text.splitlines():
        if line.startswith("data: "):
            payload = line[6:].strip()
            if payload:
                events.append(json.loads(payload))
    if not events:
        raise RuntimeError(f"无法解析 C4D MCP 响应: {text[:300]}")
    for ev in reversed(events):
        if "result" in ev or "error" in ev:
            return ev
    return events[-1]


def extract_tool_payload(rpc_reply: dict[str, Any], tool_name: str) -> Any:
    if "error" in rpc_reply and rpc_reply["error"]:
        err = rpc_reply["error"]
        raise RuntimeError(f"C4D MCP RPC 错误 ({tool_name}): {err}")
    result = rpc_reply.get("result")
    if not isinstance(result, dict):
        return result
    is_error = bool(result.get("isError"))
    structured = result.get("structuredContent")
    if structured is not None and not is_error:
        return structured
    content = result.get("content") or []
    texts = [c.get("text", "") for c in content if isinstance(c, dict) and c.get("type") == "text"]
    joined = "\n".join(t for t in texts if t).strip()
    if is_error:
        raise RuntimeError(f"C4D MCP 工具报错 ({tool_name}): {joined or result}")
    if structured is not None:
        return structured
    if joined:
        try:
            return json.loads(joined)
        except json.JSONDecodeError:
            return {"text": joined}
    return result


class MCPTransport:
    """Thin JSON-RPC over HTTP transport for Cinema 4D native MCP."""

    def __init__(self, endpoint: str | None = None, token_file: pathlib.Path | None = None):
        self.endpoint = (endpoint or os.environ.get("C4D_MCP_URL") or DEFAULT_ENDPOINT).strip()
        self.token_file = token_file
        self._req_id = 0
        self.calls: list[dict[str, Any]] = []

    def _read_token(self) -> str:
        tf = self.token_file or discover_token_file()
        token = tf.read_text(encoding="utf-8").strip()
        if not token:
            raise RuntimeError(f"C4D MCP token 文件为空: {tf}")
        return token

    def call_tool(self, name: str, arguments: dict[str, Any] | None = None, timeout: float = 120.0) -> Any:
        self._req_id += 1
        req_id = self._req_id
        token = self._read_token()
        payload = {
            "jsonrpc": "2.0",
            "id": req_id,
            "method": "tools/call",
            "params": {"name": name, "arguments": arguments or {}},
        }
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        req = urllib.request.Request(
            self.endpoint,
            data=data,
            method="POST",
            headers={
                "Authorization": "Bearer " + token,
                "Accept": "application/json, text/event-stream",
                "Content-Type": "application/json",
            },
        )
        t0 = time.perf_counter()
        ok = False
        try:
            with open_local(req, timeout=timeout) as resp:
                raw = resp.read().decode("utf-8", "replace")
            parsed = parse_mcp_response(raw)
            out = extract_tool_payload(parsed, name)
            ok = True
            return out
        except urllib.error.HTTPError as ex:
            detail = ex.read().decode("utf-8", "replace")[:400]
            raise RuntimeError(f"C4D MCP HTTP {ex.code} ({name}): {detail}") from ex
        except urllib.error.URLError as ex:
            raise RuntimeError(
                f"无法连接 Cinema 4D 原生 MCP ({self.endpoint})。请确认 C4D 2026 已启动且设置中开启了 MCP 服务。({ex.reason})"
            ) from ex
        finally:
            ms = int((time.perf_counter() - t0) * 1000)
            self.calls.append({"tool": name, "ms": ms, "ok": ok})


class C4DSession:
    """Guarded Cinema 4D session that never touches or force-closes user-owned documents."""

    def __init__(self, transport: MCPTransport | None = None):
        self.transport = transport or MCPTransport()
        self.session_id: str | None = None
        self.host_info: dict[str, Any] | None = None
        self.owned_doc_name: str | None = None
        self.owned_doc_path: str | None = None
        self._prior_doc_key: tuple[str, str] | None = None

    @property
    def calls(self) -> list[dict[str, Any]]:
        return self.transport.calls

    def ping(self) -> dict[str, Any]:
        info = self.transport.call_tool("ping", {}, timeout=15.0)
        if not isinstance(info, dict) or not info.get("ok"):
            raise RuntimeError(f"C4D MCP ping 异常: {info}")
        sid = info.get("session_id")
        if not isinstance(sid, str) or not sid.strip():
            raise RuntimeError("C4D MCP 未返回有效会话 ID，无法核对宿主身份")
        if self.session_id is None:
            self.session_id = sid
        elif sid != self.session_id:
            raise RuntimeError(f"C4D 会话已重启（{self.session_id} -> {sid}），中止操作以防串文档")
        self.host_info = info
        return info

    def render_flags(self) -> dict[str, bool]:
        """Read only top-level render busy flags; ignore historical queue bloat."""
        st = self.transport.call_tool("get_render_status", {}, timeout=15.0)
        if not isinstance(st, dict):
            raise RuntimeError(f"get_render_status 返回异常: {type(st).__name__}")
        keys = ("rendering", "interactive_preview", "queue_rendering")
        if any(type(st.get(k)) is not bool for k in keys):
            raise RuntimeError("C4D 渲染占用状态不完整或格式异常，已中止操作")
        return {k: st[k] for k in keys}

    def assert_idle_for_python(self) -> None:
        self.ping()
        flags = self.render_flags()
        if any(flags.values()):
            active = [k for k, v in flags.items() if v]
            raise RuntimeError(
                f"Cinema 4D 正在渲染（{', '.join(active)}），禁止调用 exec_python（会触发 StopAllThreads 中断渲染）。请等待渲染完成。"
            )

    def list_documents(self) -> list[dict[str, Any]]:
        res = self.transport.call_tool("list_documents", {}, timeout=15.0)
        docs = res.get("documents") if isinstance(res, dict) else None
        if not isinstance(docs, list):
            raise RuntimeError(f"list_documents 返回异常: {res}")
        return docs

    def document_settings(self) -> dict[str, Any]:
        res = self.transport.call_tool("get_document_settings", {}, timeout=15.0)
        if not isinstance(res, dict):
            raise RuntimeError(f"get_document_settings 返回异常: {res}")
        return res

    def _find_open_doc(self, file_path: pathlib.Path) -> dict[str, Any] | None:
        target = norm_path(file_path)
        for doc in self.list_documents():
            dpath = doc.get("path") or ""
            dname = doc.get("name") or ""
            if dpath and dname:
                full = norm_path(os.path.join(dpath, dname))
                if full == target:
                    return doc
        return None

    def open_isolated_copy(self, file_path: pathlib.Path) -> dict[str, Any]:
        """Open a translator-owned copy by verified path, recording prior active doc identity."""
        self.assert_idle_for_python()
        file_path = file_path.resolve(strict=True)
        existing = self._find_open_doc(file_path)
        if existing is not None:
            raise RuntimeError(
                f"目标路径已在 C4D 中打开（{file_path}），拒绝重复打开以防触发模态弹窗卡死主线程。"
            )
        before_docs = self.list_documents()
        if before_docs:
            first = before_docs[0]
            self._prior_doc_key = (str(first.get("name") or ""), str(first.get("path") or ""))
        else:
            self._prior_doc_key = None
        opened = self.transport.call_tool(
            "open_document", {"path": str(file_path), "activate": True}, timeout=60.0
        )
        self.owned_doc_path = str(file_path)
        self.owned_doc_name = file_path.name
        return opened if isinstance(opened, dict) else {"opened": opened}

    def close_owned(self, force: bool = True) -> None:
        """Close ONLY the verified translator-owned copy and restore prior doc by identity."""
        if not self.owned_doc_path:
            return
        try:
            found = self._find_open_doc(pathlib.Path(self.owned_doc_path))
            if found is not None:
                self.transport.call_tool(
                    "close_document", {"index": found["index"], "force": force}, timeout=30.0
                )
        finally:
            self.owned_doc_path = None
            self.owned_doc_name = None
            if self._prior_doc_key is not None:
                pname, ppath = self._prior_doc_key
                for d in self.list_documents():
                    if str(d.get("name") or "") == pname and str(d.get("path") or "") == ppath:
                        self.transport.call_tool(
                            "set_active_document", {"index": d["index"]}, timeout=15.0
                        )
                        break
                self._prior_doc_key = None

    def run_host_json(
        self,
        code: str,
        payload: dict[str, Any],
        *,
        expected_doc_path: str | None = None,
        timeout_seconds: float = 45.0,
        max_iterations: int = 10_000_000,
    ) -> dict[str, Any]:
        """Run a fixed host script via exec_python and read structured JSON back from a temp file."""
        self.assert_idle_for_python()
        with tempfile.TemporaryDirectory(prefix="c4d_tr_") as tmpdir:
            in_file = pathlib.Path(tmpdir) / "in.json"
            out_file = pathlib.Path(tmpdir) / "out.json"
            req = {
                "payload": payload,
                "outFile": str(out_file),
                "expectedDocPath": expected_doc_path,
            }
            in_file.write_text(json.dumps(req, ensure_ascii=False), encoding="utf-8")
            bootstrap = (
                f"__C4D_TR_IN__ = {json.dumps(str(in_file))}\n"
                f"__C4D_TR_OUT__ = {json.dumps(str(out_file))}\n"
                + code
            )
            exec_res = self.transport.call_tool(
                "exec_python",
                {
                    "code": bootstrap,
                    "undo": False,
                    "timeout_seconds": timeout_seconds,
                    "max_iterations": max_iterations,
                },
                timeout=timeout_seconds + 20.0,
            )
            if not out_file.is_file():
                raise RuntimeError(f"宿主脚本未写出结果文件。MCP 返回: {exec_res}")
            data = json.loads(out_file.read_text(encoding="utf-8"))
            if not isinstance(data, dict) or not data.get("ok"):
                err = data.get("error") if isinstance(data, dict) else str(data)
                raise RuntimeError(f"宿主脚本执行失败: {err}")
            return data["result"]
