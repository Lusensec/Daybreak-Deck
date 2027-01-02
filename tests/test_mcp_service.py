"""tests/test_mcp_service.py：浏览器控制 MCP 的 JSON-RPC 协议与工具分发（不创建真实 WebView2）。"""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from bridge import mcp_service  # noqa: E402


class _FakeNative:
    def __init__(self, active="tab-1", sessions=None):
        self._active = active
        self._sessions = sessions or []

    def active_tab_id(self):
        return self._active

    def has_session(self, _tab_id):
        return True

    def list_sessions(self):
        return self._sessions


class _FakeBrowser:
    def __init__(self):
        self.calls = []

    def eval_js(self, tab_id, script, timeout=30):
        self.calls.append(("eval_js", tab_id, script, timeout))
        return {"ok": True, "script": script}

    def navigate(self, tab_id, url, timeout=30, preserve_visible=False):
        self.calls.append(("navigate", tab_id, url, timeout, preserve_visible))
        return {"url": url, "title": "Example"}

    def screenshot(self, tab_id, path, timeout=30, full_page=False):
        self.calls.append(("screenshot", tab_id, path, full_page))
        Path(path).write_bytes(b"png")
        return {"path": path}


def _msg(method, params=None, msg_id=1):
    body = {"jsonrpc": "2.0", "id": msg_id, "method": method}
    if params is not None:
        body["params"] = params
    return body


def test_initialize_and_ping():
    init = mcp_service.handle_message(_msg("initialize", {"protocolVersion": "2024-11-05"}))
    assert init["result"]["protocolVersion"] == "2024-11-05"
    assert init["result"]["capabilities"]["tools"] is not None
    assert init["result"]["serverInfo"]["name"] == "daybreak-browser"

    assert mcp_service.handle_message(_msg("ping"))["result"] == {}


def test_notification_returns_none():
    assert mcp_service.handle_message({"jsonrpc": "2.0", "method": "notifications/initialized"}) is None


def test_tools_list():
    result = mcp_service.handle_message(_msg("tools/list"))
    names = [t["name"] for t in result["result"]["tools"]]
    assert "browser_open" in names
    assert "browser_js" in names
    assert "browser_screenshot" in names
    assert len(names) == len(set(names))


def test_unknown_method():
    result = mcp_service.handle_message(_msg("no/such", msg_id=7))
    assert result["error"]["code"] == -32601
    assert result["id"] == 7


def test_unknown_tool_is_error_result():
    result = mcp_service.handle_message(
        _msg("tools/call", {"name": "nope", "arguments": {}}))
    assert result["result"]["isError"] is True


def test_tools_call_browser_js(monkeypatch):
    fake = _FakeBrowser()
    monkeypatch.setattr(mcp_service, "_native", lambda: _FakeNative())
    monkeypatch.setattr(mcp_service, "_browser", lambda: fake)
    result = mcp_service.handle_message(_msg("tools/call", {
        "name": "browser_js",
        "arguments": {"script": "document.title"},
    }))
    payload = json.loads(result["result"]["content"][0]["text"])
    assert payload["result"]["ok"] is True
    assert fake.calls[0][0] == "eval_js"
    # 回退逻辑已移除：省略 tab_id 恒落专属隐藏会话，不碰可见标签 tab-1
    assert fake.calls[0][1] == "mcp::default"


def test_browser_open_preserves_visible_tab(monkeypatch):
    fake = _FakeBrowser()
    monkeypatch.setattr(mcp_service, "_native", lambda: _FakeNative())
    monkeypatch.setattr(mcp_service, "_browser", lambda: fake)
    result = mcp_service.handle_message(_msg("tools/call", {
        "name": "browser_open",
        "arguments": {"url": "https://example.com"},
    }))
    assert result["result"]["isError"] is False
    assert fake.calls[0][0] == "navigate"
    # 省略 tab_id → 专属会话 mcp::default（不再回退当前可见标签 tab-1）
    assert fake.calls[0][1] == "mcp::default"
    assert fake.calls[0][4] is True  # preserve_visible


def test_omitted_tab_id_never_touches_visible_tab(monkeypatch):
    """回退移除的回归保护：存在可见用户标签（tab-1）时，省略 tab_id 的调用
    一律落专属会话 mcp::default，绝不落在用户标签上。"""
    fake = _FakeBrowser()
    monkeypatch.setattr(mcp_service, "_native", lambda: _FakeNative(active="tab-1"))
    monkeypatch.setattr(mcp_service, "_browser", lambda: fake)
    for tool, args in (
        ("browser_open", {"url": "https://a.example"}),
        ("browser_js", {"script": "1"}),
    ):
        result = mcp_service.handle_message(
            _msg("tools/call", {"name": tool, "arguments": args}))
        assert result["result"]["isError"] is False, tool
    # 两次调用的目标均为 mcp::default，无任何调用触碰 tab-1
    for call in fake.calls:
        assert call[1] == "mcp::default"


def test_screenshot_path_under_project_root(monkeypatch, tmp_path):
    mcp_service.set_root(tmp_path)
    try:
        fake = _FakeBrowser()
        monkeypatch.setattr(mcp_service, "_native", lambda: _FakeNative())
        monkeypatch.setattr(mcp_service, "_browser", lambda: fake)
        result = mcp_service.handle_message(_msg("tools/call", {
            "name": "browser_screenshot",
            "arguments": {"full_page": True},
        }))
        payload = json.loads(result["result"]["content"][0]["text"])
        path = Path(payload["path"])
        assert path.is_file()
        assert "data" in path.parts and "mcp" in path.parts
        assert fake.calls[0][3] is True
    finally:
        mcp_service.set_root(Path(__file__).resolve().parent.parent)


def test_tool_exception_maps_to_is_error(monkeypatch):
    class _Boom:
        def eval_js(self, *_a, **_k):
            raise _BoomError()

    class _BoomError(Exception):
        code = "JS_ERROR"
        message = "脚本执行失败"

    monkeypatch.setattr(mcp_service, "_native", lambda: _FakeNative())
    monkeypatch.setattr(mcp_service, "_browser", lambda: _Boom())
    result = mcp_service.handle_message(_msg("tools/call", {
        "name": "browser_js",
        "arguments": {"script": "boom"},
    }))
    body = result["result"]
    assert body["isError"] is True
    assert "JS_ERROR" in body["content"][0]["text"]
