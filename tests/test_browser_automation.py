"""bridge.browser_automation —— 纯逻辑测试（不创建真实 WebView2）。"""
import json
import sys
import threading

import pytest

from bridge import browser_automation as ba
from bridge import native_browser as nb


class _FakeTask:
    """模拟 .NET Task 的最小接口，用于验证等待与取结果逻辑。"""

    def __init__(self, result="ok", completed=True, error=None):
        self.result = result
        self.completed = completed
        self.error = error

    def Wait(self, _timeout_ms):  # noqa: N802 - 模拟 .NET 命名
        return self.completed

    @property
    def IsCompleted(self):  # noqa: N802
        return self.completed

    def GetAwaiter(self):  # noqa: N802
        return self

    def GetResult(self):  # noqa: N802
        if self.error:
            raise RuntimeError(self.error)
        return self.result


def test_error_fields():
    err = ba.BrowserAutomationError("E_CODE", "boom")
    assert err.code == "E_CODE"
    assert err.message == "boom"
    assert str(err) == "boom"


@pytest.mark.parametrize("value", ["a[title='x']", 'he said "hi"', "a\\b\n换行", "中文选择器"])
def test_js_literal_roundtrip(value):
    literal = ba._js_literal(value)
    assert literal.startswith('"') and literal.endswith('"')
    assert json.loads(literal) == value


def test_js_literal_escapes_embedded_quotes():
    literal = ba._js_literal('a[data-x="1"]')
    assert '\\"' in literal


@pytest.mark.parametrize(
    "sel",
    [
        "#a",
        "a[href='x']",
        'a[data-x="1"]',
        "a[href*=\"works-overall\"], a[href*=\"analysis\"]",
        ".recent-works-wrap table tr",
    ],
)
def test_validate_selector_accepts_valid(sel):
    assert ba._validate_selector(sel, "t1") == sel.strip()


@pytest.mark.parametrize(
    "sel,reason",
    [
        ("", "empty"),
        ("   ", "blank"),
        ("a[href=", "unbalanced-open"),
        ("a]", "unbalanced-close"),
        (r'a[href*=\"x\"]', "escaped-quote"),
        ("a" * 250, "too-long"),
    ],
)
def test_validate_selector_rejects_malformed(sel, reason):
    with pytest.raises(ba.BrowserAutomationError) as e:
        ba._validate_selector(sel, "t1")
    assert e.value.code == "BAD_SELECTOR"


def test_extract_caps_wait_to_extract_cap(monkeypatch):
    """extract 内部对元素出现的等待被钳到 _EXTRACT_WAIT_CAP，不再吃满整个 timeout。"""
    captured = {}

    def _fake_wait(tab_id, selector, timeout=30, visible=True, **_kw):
        captured["wait_timeout"] = timeout
        return {"found": True, "visible": True}

    def _fake_eval(tab_id, script, timeout=30):
        return "v"

    monkeypatch.setattr(ba, "_require_supported", lambda: None)
    monkeypatch.setattr(ba, "wait_element", _fake_wait)
    monkeypatch.setattr(ba, "eval_js", _fake_eval)
    ba.extract("t1", "#a", timeout=300)
    assert captured["wait_timeout"] == ba._EXTRACT_WAIT_CAP


def test_extract_rejects_malformed_selector_before_wait(monkeypatch):
    """畸形选择器在进入 wait 之前即快速失败。"""
    calls = []
    monkeypatch.setattr(ba, "_require_supported", lambda: None)
    monkeypatch.setattr(ba, "wait_element", lambda *a, **k: calls.append(1))
    with pytest.raises(ba.BrowserAutomationError) as e:
        ba.extract("t1", r'a[href*=\"x\"]', timeout=30)
    assert e.value.code == "BAD_SELECTOR"
    assert not calls


@pytest.mark.parametrize(
    "title,text,expect",
    [
        ("Bad Request", "HTTP Error 400. A request header field is too long.", True),
        ("cn.bing.com", "HTTP Error 400. A request header field is too long.", True),
        ("", "HTTP Error 400. A request header field is too long.", True),
        ("", "This site can't be reached", True),
        ("", "ERR_CONNECTION_RESET", True),
        ("Not Found", "", True),
        ("", "正常页面内容，搜索结果若干条", False),
        ("Bing", "Search results about python", False),
    ],
)
def test_detect_http_error(title, text, expect):
    assert bool(ba._detect_http_error(title, text)) is expect


def test_detect_http_error_rejects_numbered_title_with_long_body():
    """标题以状态码开头但正文很长（正常文章）时不误判。"""
    assert ba._detect_http_error("404 Not Found: A History", "x" * 3000) == ""


def test_raise_on_http_error_raises_nav_http_error(monkeypatch):
    monkeypatch.setattr(ba, "eval_js", lambda *a, **k: "HTTP Error 400. A request header field is too long.")
    with pytest.raises(ba.BrowserAutomationError) as e:
        ba._raise_on_http_error(
            "t1", "https://cn.bing.com/search?q=x",
            {"title": "Bad Request"}, 5)
    assert e.value.code == "NAV_HTTP_ERROR"
    assert "400" in e.value.message


def test_raise_on_http_error_passes_normal_page(monkeypatch):
    monkeypatch.setattr(ba, "eval_js", lambda *a, **k: "正常页面内容")
    ba._raise_on_http_error("t1", "https://example.com", {"title": "Example"}, 5)



@pytest.mark.parametrize(
    "raw,expected",
    [
        (None, None),
        ("", None),
        ("null", None),
        ("undefined", None),
        ("1", 1),
        ('{"a": 1}', {"a": 1}),
        ('"hi"', "hi"),
        ("false", False),
    ],
)
def test_parse_js_result(raw, expected):
    assert ba._parse_js_result(raw) == expected


def test_parse_js_result_invalid_raises():
    with pytest.raises(ba.BrowserAutomationError) as e:
        ba._parse_js_result("SyntaxError: unexpected token")
    assert e.value.code == "JS_ERROR"


@pytest.mark.parametrize("bad", [0, -1, "abc", None, {}])
def test_ms_invalid_timeout(bad):
    with pytest.raises(ba.BrowserAutomationError) as e:
        ba._ms(bad)
    assert e.value.code == "BAD_TIMEOUT"


def test_ms_converts_seconds_to_milliseconds():
    assert ba._ms(1.5) == 1500
    assert ba._ms(30) == 30000


def test_invoke_and_wait_returns_task_result(monkeypatch):
    monkeypatch.setattr(ba.native_browser, "_ui", lambda form, fn: fn())
    task = _FakeTask(result='{"a": 1}')
    assert ba._invoke_and_wait(object(), lambda: task, 1000) == '{"a": 1}'


def test_invoke_and_wait_timeout(monkeypatch):
    monkeypatch.setattr(ba.native_browser, "_ui", lambda form, fn: fn())
    task = _FakeTask(completed=False)
    with pytest.raises(ba.BrowserAutomationError) as e:
        ba._invoke_and_wait(object(), lambda: task, 10)
    assert e.value.code == "TIMEOUT"


def test_invoke_and_wait_task_error(monkeypatch):
    monkeypatch.setattr(ba.native_browser, "_ui", lambda form, fn: fn())
    task = _FakeTask(error="boom")
    with pytest.raises(ba.BrowserAutomationError) as e:
        ba._invoke_and_wait(object(), lambda: task, 1000)
    assert e.value.code == "BROWSER_TASK_FAILED"
    assert "boom" in e.value.message


def test_invoke_and_wait_cancel_event_raises(monkeypatch):
    monkeypatch.setattr(ba.native_browser, "_ui", lambda form, fn: fn())
    task = _FakeTask(completed=False)
    cancel_event = threading.Event()
    cancel_event.set()
    with pytest.raises(ba.BrowserAutomationError) as e:
        ba._invoke_and_wait(
            object(), lambda: task, 1000,
            cancel_event=cancel_event, tab_id="t1")
    assert e.value.code == "NODE_CANCELLED"
    assert "t1" in e.value.message


@pytest.mark.skipif(sys.platform != "win32", reason="验证 Windows 原生 UI 调度超时")
def test_ui_times_out_when_ui_thread_stalls(monkeypatch):
    import types

    fake_system = types.ModuleType("System")
    fake_system.Action = lambda fn: fn
    monkeypatch.setitem(sys.modules, "System", fake_system)

    class _StalledForm:
        InvokeRequired = True

        def BeginInvoke(self, _action):
            return None

    with pytest.raises(nb.NativeBrowserError) as e:
        nb._ui(_StalledForm(), lambda: None, timeout=0.05)
    assert e.value.code == "BROWSER_UI_TIMEOUT"


def test_unsupported_on_non_windows(monkeypatch):
    monkeypatch.setattr(sys, "platform", "linux")
    calls = [
        lambda: ba.eval_js("t1", "1"),
        lambda: ba.call_cdp("t1", "Page.enable"),
        lambda: ba.ensure_session("t1"),
        lambda: ba.show_session("t1", {"x": 0, "y": 0, "width": 10, "height": 10}),
        lambda: ba.hide_session("t1"),
        lambda: ba.release_session("t1"),
        lambda: ba.navigate("t1", "https://example.com"),
        lambda: ba.wait_element("t1", "#a"),
        lambda: ba.click("t1", "#a"),
        lambda: ba.type_text("t1", "#a", "x"),
        lambda: ba.extract("t1", "#a"),
        lambda: ba.screenshot("t1", "a.png"),
        lambda: ba.get_page_info("t1"),
    ]
    for call in calls:
        with pytest.raises(ba.BrowserAutomationError) as e:
            call()
        assert e.value.code == "BROWSER_UNSUPPORTED"


def test_native_session_api_unsupported_on_non_windows(monkeypatch):
    monkeypatch.setattr(sys, "platform", "linux")
    rect = {"x": 0, "y": 0, "width": 100, "height": 100}
    calls = [
        lambda: nb._get_host("t1"),
        lambda: nb.core_for("t1"),
        lambda: nb.create_hidden_session("t1"),
        lambda: nb.show_session("t1", rect),
        lambda: nb.hide_session("t1"),
        lambda: nb.release_session("t1"),
    ]
    for call in calls:
        with pytest.raises(nb.NativeBrowserError) as e:
            call()
        assert e.value.code == "BROWSER_UNSUPPORTED"


@pytest.mark.skipif(sys.platform != "win32", reason="参数校验在原生调用之前，仅 Windows 走到该分支")
def test_argument_validation_before_native_calls():
    with pytest.raises(ba.BrowserAutomationError) as e1:
        ba.eval_js("t1", "   ")
    assert e1.value.code == "BAD_SCRIPT"

    with pytest.raises(ba.BrowserAutomationError) as e2:
        ba.call_cdp("t1", "")
    assert e2.value.code == "BAD_CDP_METHOD"

    with pytest.raises(ba.BrowserAutomationError) as e3:
        ba.wait_element("t1", "")
    assert e3.value.code == "BAD_SELECTOR"

    with pytest.raises(ba.BrowserAutomationError) as e4:
        ba.extract("t1", "#a", mode="unknown")
    assert e4.value.code == "BAD_MODE"

    with pytest.raises(ba.BrowserAutomationError) as e5:
        ba.extract("t1", "#a", mode="attr", attr="")
    assert e5.value.code == "BAD_ATTR"

    with pytest.raises(ba.BrowserAutomationError) as e6:
        ba.screenshot("t1", "")
    assert e6.value.code == "BAD_PATH"

    with pytest.raises(ba.BrowserAutomationError) as e7:
        ba.navigate("t1", "")
    assert e7.value.code == "BAD_URL"


@pytest.mark.skipif(sys.platform != "win32", reason="仅 Windows 具备原生窗口路径")
def test_create_hidden_session_without_window_raises():
    with pytest.raises(nb.NativeBrowserError) as e:
        nb.create_hidden_session("__test_hidden__")
    assert e.value.code in ("BROWSER_NO_WINDOW", "BROWSER_UNSUPPORTED")


def test_screenshot_passes_full_page_flag(monkeypatch, tmp_path):
    monkeypatch.setattr(ba, "_require_supported", lambda: None)
    captured = {}

    def _cdp(tab_id, method, params=None, timeout=30, cancel_event=None):
        captured.update(method=method, params=params, cancel_event=cancel_event)
        return {"data": "aGVsbG8="}

    monkeypatch.setattr(ba, "call_cdp", _cdp)
    target = tmp_path / "shot.png"
    ba.screenshot("t1", str(target), timeout=5, full_page=False)
    assert captured["method"] == "Page.captureScreenshot"
    assert captured["params"]["captureBeyondViewport"] is False
    assert captured["cancel_event"] is None
    assert target.read_bytes() == b"hello"

    token = threading.Event()
    ba.screenshot("t1", str(target), timeout=5, full_page=True, cancel_event=token)
    assert captured["params"]["captureBeyondViewport"] is True
    assert captured["cancel_event"] is token


def test_upload_file_cdp_sequence(monkeypatch, tmp_path):
    """upload_file：DOM.enable → getDocument → querySelector → setFileInputFiles 顺序，
    并校验 files 传本地路径、nodeId 从 querySelector 结果透传。"""
    monkeypatch.setattr(ba, "_require_supported", lambda: None)
    calls = []
    file = tmp_path / "a.txt"
    file.write_text("hi", encoding="utf-8")

    def _cdp(tab_id, method, params=None, timeout=30, cancel_event=None):
        calls.append(method)
        if method == "DOM.getDocument":
            return {"root": {"nodeId": 1}}
        if method == "DOM.querySelector":
            return {"nodeId": 42}
        return {}

    monkeypatch.setattr(ba, "call_cdp", _cdp)
    out = ba.upload_file("t1", "input[type=file]", str(file), timeout=5)
    assert calls == ["DOM.enable", "DOM.getDocument", "DOM.querySelector",
                     "DOM.setFileInputFiles"]
    assert out["ok"] is True and out["nodeId"] == 42
    # setFileInputFiles 收到的 files 是本地绝对路径
    set_files = [m for m in calls if m == "DOM.setFileInputFiles"]
    assert set_files and out["path"] == str(file)


def test_upload_file_missing_file_raises(monkeypatch, tmp_path):
    monkeypatch.setattr(ba, "_require_supported", lambda: None)
    with pytest.raises(ba.BrowserAutomationError) as e:
        ba.upload_file("t1", "input", str(tmp_path / "nope.bin"), timeout=5)
    assert e.value.code == "UPLOAD_FILE_NOT_FOUND"


def test_upload_file_selector_not_found(monkeypatch, tmp_path):
    file = tmp_path / "a.txt"
    file.write_text("hi", encoding="utf-8")
    monkeypatch.setattr(ba, "_require_supported", lambda: None)

    def _cdp(tab_id, method, params=None, timeout=30, cancel_event=None):
        if method == "DOM.getDocument":
            return {"root": {"nodeId": 1}}
        if method == "DOM.querySelector":
            return {"nodeId": 0}  # 未命中
        return {}

    monkeypatch.setattr(ba, "call_cdp", _cdp)

    def _js(tab_id, script, timeout=30):
        return {"ok": False, "reason": "selector_not_found"}

    monkeypatch.setattr(ba, "eval_js", _js)
    with pytest.raises(ba.BrowserAutomationError) as e:
        ba.upload_file("t1", "input[type=file]", str(file), timeout=5)
    assert e.value.code == "UPLOAD_SELECTOR_NOT_FOUND"


def test_upload_file_cdp_fails_falls_back_to_js(monkeypatch, tmp_path):
    """CDP DOM.setFileInputFiles 抛 0x80070057 类错误 → 自动降级 JS DataTransfer。"""
    file = tmp_path / "a.txt"
    file.write_text("hi", encoding="utf-8")
    monkeypatch.setattr(ba, "_require_supported", lambda: None)

    def _cdp_fail(tab_id, method, params=None, timeout=30, cancel_event=None):
        if method == "DOM.getDocument":
            return {"root": {"nodeId": 1}}
        if method == "DOM.querySelector":
            return {"nodeId": 42}
        if method == "DOM.setFileInputFiles":
            raise ba.BrowserAutomationError("CDP_ERROR", "E_INVALIDARG: 值不在预期的范围内")
        return {}

    monkeypatch.setattr(ba, "call_cdp", _cdp_fail)
    captured = {}

    def _js(tab_id, script, timeout=30):
        captured["has_datatransfer"] = "DataTransfer" in script
        captured["has_base64"] = "atob(" in script
        return {"ok": True, "name": "a.txt", "size": 2}

    monkeypatch.setattr(ba, "eval_js", _js)
    out = ba.upload_file("t1", "input[type=file]", str(file), timeout=5)
    assert out["ok"] is True and out["mode"] == "js_datatransfer"
    assert captured["has_datatransfer"] and captured["has_base64"]


def test_upload_file_both_paths_fail_reports_both(monkeypatch, tmp_path):
    """CDP 失败 + JS 也抛错 → 汇总两条路径的失败原因。"""
    file = tmp_path / "a.txt"
    file.write_text("hi", encoding="utf-8")
    monkeypatch.setattr(ba, "_require_supported", lambda: None)

    def _cdp_fail(tab_id, method, params=None, timeout=30, cancel_event=None):
        if method == "DOM.getDocument":
            return {"root": {"nodeId": 1}}
        if method == "DOM.querySelector":
            return {"nodeId": 42}
        raise ba.BrowserAutomationError("CDP_ERROR", "DOM 域不支持")

    monkeypatch.setattr(ba, "call_cdp", _cdp_fail)
    monkeypatch.setattr(
        ba, "eval_js",
        lambda *a, **k: (_ for _ in ()).throw(
            ba.BrowserAutomationError("JS_ERROR", "脚本异常")))
    with pytest.raises(ba.BrowserAutomationError) as e:
        ba.upload_file("t1", "input[type=file]", str(file), timeout=5)
    assert e.value.code == "UPLOAD_JS_FAILED"
    assert "CDP" in e.value.message and "JS" in e.value.message


def test_set_clipboard_cdp_paste_sequence(monkeypatch):
    """set_clipboard：写剪贴板（Win32）→ 可选聚焦 → CDP Ctrl+V（keyDown+keyUp）。"""
    monkeypatch.setattr(ba, "_require_supported", lambda: None)
    written = {}
    monkeypatch.setattr(ba, "_win_write_clipboard",
                        lambda text, html: written.update(text=text, html=html))
    monkeypatch.setattr(ba, "eval_js", lambda *_a, **_kw: True)
    calls = []

    def _cdp(tab_id, method, params=None, timeout=30, cancel_event=None):
        calls.append(method)
        return {}

    monkeypatch.setattr(ba, "call_cdp", _cdp)
    out = ba.set_clipboard("t1", text="hi", html="<b>hi</b>",
                           focus_selector="#box", paste=True, timeout=5)
    assert written["text"] == "hi" and written["html"] == "<b>hi</b>"
    assert out["ok"] is True and out["pasted"] is True
    assert calls == ["Input.dispatchKeyEvent", "Input.dispatchKeyEvent"]


def test_set_clipboard_no_paste_skips_cdp(monkeypatch):
    monkeypatch.setattr(ba, "_require_supported", lambda: None)
    monkeypatch.setattr(ba, "_win_write_clipboard", lambda *_a, **_kw: None)
    calls = []
    monkeypatch.setattr(ba, "call_cdp", lambda *a, **k: calls.append(a[1]))
    out = ba.set_clipboard("t1", text="x", paste=False, timeout=5)
    assert out["pasted"] is False and calls == []


def test_set_clipboard_empty_raises(monkeypatch):
    monkeypatch.setattr(ba, "_require_supported", lambda: None)
    with pytest.raises(ba.BrowserAutomationError) as e:
        ba.set_clipboard("t1", text="", html="", timeout=5)
    assert e.value.code == "CLIPBOARD_EMPTY"


def test_win_write_clipboard_uses_global_lock(monkeypatch):
    """_win_write_clipboard（v3.2.16 崩溃修复回归）：GlobalAlloc(GMEM_MOVEABLE)
    返回的是内存句柄，数据写入必须经 GlobalLock 取指针 → memmove → GlobalUnlock；
    直接对句柄地址 memmove 会破坏堆，触发 0xc0000374（STATUS_HEAP_CORRUPTION）。"""
    import ctypes
    if sys.platform != "win32":
        pytest.skip("Windows only")

    calls = {"lock": [], "unlock": []}
    set_calls = []
    fake_handle = 0x1000
    buf = ctypes.create_string_buffer(512)  # 模拟 GlobalLock 返回的可写数据指针

    class _FakeUser32:
        @staticmethod
        def OpenClipboard(_hwnd):
            return 1

        @staticmethod
        def EmptyClipboard():
            return None

        @staticmethod
        def CloseClipboard():
            return None

        @staticmethod
        def RegisterClipboardFormatW(_name):
            return 0x01C9

        @staticmethod
        def SetClipboardData(fmt, h):
            set_calls.append((fmt, h))
            return h

    class _FakeKernel32:
        @staticmethod
        def GlobalAlloc(_flags, _size):
            return fake_handle

        @staticmethod
        def GlobalLock(h):
            calls["lock"].append(h)
            return ctypes.addressof(buf)

        @staticmethod
        def GlobalUnlock(h):
            calls["unlock"].append(h)

        @staticmethod
        def GlobalFree(_h):
            return None

    # _win_write_clipboard 内部是 `import ctypes; ctypes.windll.user32 / kernel32`，
    # patch 真实的 ctypes 模块属性（函数结束自动还原）
    class _FakeWindll:
        user32 = _FakeUser32
        kernel32 = _FakeKernel32

    monkeypatch.setattr(ctypes, "windll", _FakeWindll())

    ba._win_write_clipboard("hi", "")

    # 关键断言：发生过 GlobalLock/GlobalUnlock，且 SetClipboardData 拿到的是句柄本身
    assert calls["lock"] == [fake_handle]
    assert calls["unlock"] == [fake_handle]
    assert len(set_calls) == 1
    fmt, h = set_calls[0]
    assert fmt == 13  # CF_UNICODETEXT
    assert h == fake_handle
    # 数据确实写进了 GlobalLock 返回的内存
    assert buf.raw[:4].decode("utf-16-le") == "hi"


def test_build_cf_html_block_layout():
    """CF_HTML 块：首 4B 小端 = 头长，头含 HTML/Context/StartHTMLTag。"""
    block = ba._build_cf_html_block("<p>hi</p>", "hi")
    import struct
    header_len = struct.unpack_from("<I", block, 0)[0]
    header = block[4:4 + header_len]
    assert header.startswith(b"HTML\0\0\0")
    assert b"Context: 000000e7" in header
    assert b"Start HTML Tag: HTML" in header
    assert b"<p>hi</p>" in block


def test_wait_element_cancel_event_raises_immediately(monkeypatch):
    monkeypatch.setattr(ba, "_require_supported", lambda: None)
    monkeypatch.setattr(ba, "eval_js", lambda *_a, **_kw: None)
    cancel_event = threading.Event()
    cancel_event.set()
    with pytest.raises(ba.BrowserAutomationError) as e:
        ba.wait_element("t1", "#a", timeout=5, cancel_event=cancel_event)
    assert e.value.code == "NODE_CANCELLED"
    assert "t1" in e.value.message


# ============================ 选择器诊断 / 坐标点击 / iframe 提取 ============================

def test_wait_element_timeout_includes_diagnostics(monkeypatch):
    """ELEMENT_TIMEOUT 报错附带页面诊断（readyState / iframe 数 / 候选节点）。"""
    calls = {"poll": 0}

    def _fake_eval(tab_id, script, timeout=30):
        if "readyState" in script:  # 诊断脚本
            return {
                "ready": "complete",
                "iframes": 2,
                "hits": 5,
                "candidates": [{
                    "tag": "img", "cls": "item-thumb", "w": 96, "h": 96,
                    "inViewport": False,
                }],
            }
        calls["poll"] += 1
        return None  # 轮询始终未命中 → 走超时

    monkeypatch.setattr(ba, "_require_supported", lambda: None)
    monkeypatch.setattr(ba, "eval_js", _fake_eval)
    with pytest.raises(ba.BrowserAutomationError) as ei:
        ba.wait_element("t1", ".img-container", timeout=1, interval=0.1)
    msg = ei.value.message
    assert ei.value.code == "ELEMENT_TIMEOUT"
    assert "诊断" in msg
    assert "iframe" in msg          # iframe 数提示
    assert "item-thumb" in msg     # 候选节点
    assert "视口外" in msg or "零尺寸" in msg  # 候选不可见的定性提示


def test_wait_element_timeout_distinguishes_invisible(monkeypatch):
    """命中但不可见 → 超时提示「已找到但不可见」而非「未找到」。"""
    monkeypatch.setattr(ba, "_require_supported", lambda: None)
    # 轮询脚本（含 getComputedStyle）返回命中但不可见；诊断脚本返回 None（静默）
    monkeypatch.setattr(
        ba, "eval_js",
        lambda *_a, **_kw: (
            {"found": True, "visible": False}
            if "getComputedStyle" in _a[1] else None))
    with pytest.raises(ba.BrowserAutomationError) as ei:
        ba.wait_element("t1", "#ghost", timeout=1, interval=0.1)
    assert "已找到但不可见" in ei.value.message


def test_click_xy_dispatches_cdp_at_coordinates(monkeypatch):
    """xy 坐标点击：不发选择器查询，直接 CDP 鼠标事件打坐标。"""
    captured = []

    def _fake_cdp(tab_id, method, params=None, timeout=30, **_kw):
        captured.append((method, params))
        return {}

    monkeypatch.setattr(ba, "_require_supported", lambda: None)
    monkeypatch.setattr(ba, "call_cdp", _fake_cdp)

    out = ba.click("t1", "", xy=(10.0, 20.5))
    assert out == {"clicked": True, "mode": "cdp", "x": 10.0, "y": 20.5}
    # 先 mouseMoved 告知光标位置（部分框架依赖 mousemove 更新指针状态），再按下/释放
    assert [p["type"] for _, p in captured] == [
        "mouseMoved", "mousePressed", "mouseReleased"]
    assert all(m == "Input.dispatchMouseEvent" for m, _ in captured)
    assert all(p["x"] == 10.0 and p["y"] == 20.5 for _, p in captured)


def test_extract_returns_rect_and_supports_iframes(monkeypatch):
    """extract 返回包围盒 rect；in_iframes=True 时脚本带 iframe 回退查找。"""
    scripts = []

    def _fake_eval(tab_id, script, timeout=30):
        scripts.append(script)
        if "getBoundingClientRect" in script:  # 包围盒脚本
            return {"x": 5, "y": 6, "width": 100, "height": 40}
        return "hello"  # 值提取脚本

    monkeypatch.setattr(ba, "_require_supported", lambda: None)
    monkeypatch.setattr(ba, "wait_element", lambda *_a, **_kw: {"found": True})
    monkeypatch.setattr(ba, "eval_js", _fake_eval)

    out = ba.extract("t1", "#a", in_iframes=True)
    assert out["value"] == "hello"
    assert out["rect"] == {"x": 5, "y": 6, "width": 100, "height": 40}
    # 顶层未命中 → 进入 iframe 查找的脚本确实被执行过
    assert any("contentDocument" in s for s in scripts)

    scripts.clear()
    out2 = ba.extract("t1", "#a")
    assert not any("contentDocument" in s for s in scripts)  # 默认不开 iframe
    assert out2["value"] == "hello"


def test_pick_elements_returns_viewport_items(monkeypatch):
    """pick_elements：视口内可点击元素编号清单；query/limit 透传进脚本。"""
    scripts = []

    def _fake_eval(tab_id, script, timeout=30):
        scripts.append(script)
        return [
            {"i": 1, "tag": "a", "text": "图文", "cls": "tab-item",
             "x": 100, "y": 200, "w": 40, "h": 24},
        ]

    monkeypatch.setattr(ba, "_require_supported", lambda: None)
    monkeypatch.setattr(ba, "eval_js", _fake_eval)
    out = ba.pick_elements("t1", "图文", limit=30)
    assert out[0]["i"] == 1 and out[0]["x"] == 100
    # query 与 limit 确实进入脚本（过滤与上限生效）
    assert "图文" in scripts[0]
    assert "30" in scripts[0]
    # 返回非 list 时兜底为空
    monkeypatch.setattr(ba, "eval_js", lambda *_a, **_kw: None)
    assert ba.pick_elements("t1") == []

