"""MCP Client 测试：配置校验、stdio 子进程、Streamable HTTP 握手。"""
import json
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from bridge import mcp_client
from bridge.mcp_client import McpClient, McpError


@pytest.fixture()
def mcp_root(tmp_path, monkeypatch):
    monkeypatch.setattr(mcp_client, "_PROJECT_ROOT", tmp_path)
    monkeypatch.setattr(mcp_client, "_CONFIG_PATH", tmp_path / "config" / "mcp_servers.json")
    return tmp_path


# ============================ 配置 ============================

def test_server_crud(mcp_root):
    saved = mcp_client.save_server({
        "id": "fs", "name": "文件系统", "transport": "stdio",
        "command": "npx", "args": ["-y", "server-filesystem", "D:/docs"],
        "env": {"TOKEN": "x"}, "timeout": 9999,
    })
    assert saved["timeout"] == 600
    assert mcp_client.get_server("fs")["args"][0] == "-y"
    mcp_client.save_server({
        "id": "remote", "name": "远程", "transport": "http",
        "url": "https://example.com/mcp", "headers": {"Authorization": "Bearer t"},
    })
    names = [s["id"] for s in mcp_client.list_servers()]
    assert names == ["fs", "remote"]  # 按名称排序：文件系统 < 远程
    mcp_client.delete_server("fs")
    assert [s["id"] for s in mcp_client.list_servers()] == ["remote"]


def test_tool_defaults_crud(mcp_root):
    mcp_client.save_server({
        "id": "fs", "name": "fs", "transport": "stdio", "command": "npx",
        "tool_defaults": {"echo": {"text": "默认", "empty": ""}},
    })
    assert mcp_client.get_server("fs")["tool_defaults"] == {"echo": {"text": "默认"}}

    mcp_client.set_tool_defaults("fs", "echo", {"text": "新值"})
    assert mcp_client.get_server("fs")["tool_defaults"]["echo"]["text"] == "新值"

    mcp_client.set_tool_defaults("fs", "echo", {})
    assert "echo" not in mcp_client.get_server("fs")["tool_defaults"]


def test_server_validation(mcp_root):
    with pytest.raises(McpError) as exc:
        mcp_client.save_server({"id": "bad id", "name": "x", "transport": "stdio"})
    assert exc.value.code == "MCP_BAD_ID"
    with pytest.raises(McpError) as exc:
        mcp_client.save_server({"id": "a", "name": "x", "transport": "stdio"})
    assert exc.value.code == "MCP_INVALID"
    with pytest.raises(McpError) as exc:
        mcp_client.save_server({"id": "a", "name": "x", "transport": "http",
                                "url": "ftp://x"})
    assert exc.value.code == "MCP_INVALID"
    with pytest.raises(McpError) as exc:
        mcp_client.get_server("missing")
    assert exc.value.code == "MCP_NOT_FOUND"


# ============================ stdio ============================

_FAKE_SERVER = r'''
import json
import sys

TOOLS = [{
    "name": "echo",
    "description": "回显文本",
    "inputSchema": {"type": "object",
                    "properties": {"text": {"type": "string"}},
                    "required": ["text"]},
}]

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    msg = json.loads(line)
    if "id" not in msg:
        continue
    method = msg.get("method")
    if method == "initialize":
        result = {"protocolVersion": "2024-11-05", "capabilities": {"tools": {}},
                  "serverInfo": {"name": "fake", "version": "1"}}
    elif method == "tools/list":
        result = {"tools": TOOLS}
    elif method == "tools/call":
        params = msg.get("params") or {}
        args = params.get("arguments") or {}
        result = {"content": [{"type": "text", "text": "echo:" + str(args.get("text", ""))}],
                  "isError": False}
    else:
        result = {}
    print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": result}), flush=True)
'''


def test_stdio_client(tmp_path):
    script = tmp_path / "fake_mcp.py"
    script.write_text(_FAKE_SERVER, encoding="utf-8")
    server = {
        "id": "fake", "name": "fake", "transport": "stdio",
        "command": sys.executable, "args": [str(script)], "env": {}, "timeout": 10,
    }
    client = McpClient(server, timeout=10)
    try:
        tools = client.list_tools()
        assert [t["name"] for t in tools] == ["echo"]
        result = client.call_tool("echo", {"text": "hi"})
        assert result["content"][0]["text"] == "echo:hi"
    finally:
        client.close()


def test_stdio_command_missing():
    client = McpClient({
        "id": "bad", "name": "bad", "transport": "stdio",
        "command": "definitely-not-a-command-xyz", "args": [], "env": {}, "timeout": 5,
    })
    try:
        with pytest.raises(McpError) as exc:
            client.list_tools()
        assert exc.value.code == "MCP_CONNECT_FAILED"
    finally:
        client.close()


@pytest.mark.skipif(__import__("os").name != "nt", reason="Windows PATH 兜底")
def test_build_command_fallback_path(monkeypatch):
    """进程 PATH 里没有 npx（应用启动早于 Node 安装）时，注册表/常见位置兜底可解析。"""
    import os
    import shutil
    if os.name != "nt" or not shutil.which("npx"):
        pytest.skip("本机无 npx，无法验证兜底")
    real_which = shutil.which
    def fake_which(name, path=None):
        # 模拟进程环境 PATH 中查不到；带 path 参数的兜底查询正常执行
        if path is None:
            return None
        return real_which(name, path=path)
    monkeypatch.setattr(shutil, "which", fake_which)
    cmd = mcp_client._build_command("npx", ["-y", "pkg"])
    assert cmd[0] != "npx", "应从兜底 PATH 解析出实际路径（或经 cmd 转发）"


@pytest.mark.skipif(__import__("os").name != "nt", reason="Windows PATH 兜底")
def test_fallback_path_dirs_contains_node(monkeypatch):
    import os
    if os.name != "nt":
        pytest.skip()
    dirs = mcp_client._fallback_path_dirs()
    assert any("nodejs" in d for d in dirs), dirs


# ============================ HTTP ============================

class _McpHandler(BaseHTTPRequestHandler):
    session_seen: list = []
    auth_seen: list = []

    def log_message(self, *_args):  # noqa: D401 —— 静默测试日志
        return

    def do_POST(self):  # noqa: N802
        length = int(self.headers.get("Content-Length") or 0)
        msg = json.loads(self.rfile.read(length).decode("utf-8"))
        _McpHandler.auth_seen.append(self.headers.get("Authorization") or "")
        if "id" not in msg:
            self.send_response(202)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        method = msg.get("method")
        if method == "initialize":
            result = {"protocolVersion": "2024-11-05", "capabilities": {"tools": {}},
                      "serverInfo": {"name": "http-fake", "version": "1"}}
            body = {"jsonrpc": "2.0", "id": msg["id"], "result": result}
            raw = json.dumps(body).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Mcp-Session-Id", "sess-123")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)
            return
        _McpHandler.session_seen.append(self.headers.get("Mcp-Session-Id") or "")
        if method == "tools/list":
            result = {"tools": [{"name": "http_echo", "description": "",
                                 "inputSchema": {"type": "object", "properties": {}}}]}
        elif method == "tools/call":
            result = {"content": [{"type": "text", "text": "ok"}], "isError": False}
        else:
            result = {}
        raw = json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": result}).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)


def test_http_client_session():
    _McpHandler.session_seen = []
    srv = ThreadingHTTPServer(("127.0.0.1", 0), _McpHandler)
    thread = threading.Thread(target=srv.serve_forever, daemon=True)
    thread.start()
    port = srv.server_address[1]
    client = McpClient({
        "id": "remote", "name": "remote", "transport": "http",
        "url": f"http://127.0.0.1:{port}/mcp", "headers": {}, "timeout": 10,
    }, timeout=10)
    try:
        tools = client.list_tools()
        assert [t["name"] for t in tools] == ["http_echo"]
        assert client.call_tool("http_echo", {})["content"][0]["text"] == "ok"
        assert _McpHandler.session_seen == ["sess-123", "sess-123"]
    finally:
        client.close()
        srv.shutdown()
        srv.server_close()


def test_config_uses_unsaved_headers(mcp_root):
    """测试连接必须使用表单当前配置（含未保存的 Authorization），且不落盘。"""
    _McpHandler.auth_seen = []
    srv = ThreadingHTTPServer(("127.0.0.1", 0), _McpHandler)
    thread = threading.Thread(target=srv.serve_forever, daemon=True)
    thread.start()
    port = srv.server_address[1]
    try:
        result = mcp_client.test_config({
            "id": "draft", "name": "draft", "transport": "http",
            "url": f"http://127.0.0.1:{port}/mcp",
            "headers": {"Authorization": "Bearer ntn_unsaved"}, "timeout": 10,
        })
        assert result["count"] == 1
        assert _McpHandler.auth_seen[0] == "Bearer ntn_unsaved"
        assert not (mcp_root / "config" / "mcp_servers.json").exists()
    finally:
        srv.shutdown()
        srv.server_close()
