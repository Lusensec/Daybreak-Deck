"""工作流浏览器自动化：直接驱动内置原生 WebView2（仅标准库 + pythonnet）。

设计要点：
- CoreWebView2 只能在 UI 线程调用。`ExecuteScriptAsync` / `CallDevToolsProtocolMethodAsync`
  返回 .NET `Task`，完成回调也回到 UI 线程。因此采用「UI 线程发起、调用线程等待」：
  在 `_ui(form, fn)` 的 fn 里只取 Task 句柄，绝不在 fn 内等待，否则与 UI 线程互等死锁。
- 所有公开函数在非 Windows 抛 `BROWSER_UNSUPPORTED`（与 native_browser 保持一致），
  错误信息尽量带上 tab_id / selector，便于工作流日志定位。
- 等待/轮询期间不持任何锁。
"""

from __future__ import annotations

import base64
import json
import re
import sys
import time
from pathlib import Path
from typing import Any, Callable, Optional

from . import native_browser


class BrowserAutomationError(Exception):
    """浏览器自动化失败，携带错误码供工作流日志与前端映射。"""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


# ---- 基础工具 ----

def _require_supported() -> None:
    if sys.platform != "win32":
        raise BrowserAutomationError("BROWSER_UNSUPPORTED", "浏览器自动化仅支持 Windows")


def _native_error(err: Exception) -> BrowserAutomationError:
    return BrowserAutomationError(
        getattr(err, "code", "BROWSER_ERROR"),
        getattr(err, "message", str(err)),
    )


def _is_fatal_browser_error(err: BrowserAutomationError) -> bool:
    """会话/参数类错误重试没有意义，直接向上抛出。"""
    code = str(getattr(err, "code", "") or "")
    return code in (
        "BROWSER_NO_TAB", "BROWSER_UNSUPPORTED",
        "BROWSER_UI_TIMEOUT", "BROWSER_UI_INVOKE_FAILED",
    ) or code.startswith("BAD_")


def _ms(timeout: float) -> int:
    """秒 → 毫秒；非法超时统一抛 BAD_TIMEOUT。"""
    try:
        seconds = float(timeout)
    except (TypeError, ValueError):
        raise BrowserAutomationError("BAD_TIMEOUT", f"超时参数无效: {timeout!r}") from None
    if seconds <= 0:
        raise BrowserAutomationError("BAD_TIMEOUT", f"超时参数必须大于 0: {timeout!r}")
    return int(seconds * 1000)


def _js_literal(value: Any) -> str:
    """把任意字符串安全嵌入 JS（转义引号 / 反斜杠 / 换行 / 中文）。"""
    return json.dumps(value if isinstance(value, str) else str(value), ensure_ascii=False)


_SELECTOR_MAX_LEN = 200
_SELECTOR_PAIRS = {"(": ")", "[": "]", "{": "}"}
_SELECTOR_CLOSERS = {")", "]", "}"}
_EXTRACT_WAIT_CAP = 10.0
# browser_upload_file 的 JS 降级（DataTransfer）体积上限：脚本内嵌 base64（约 1.33x 膨胀），
# 超过此值 JS 脚本过大易被 WebView2 拒绝，改由 CDP DOM.setFileInputFiles（传路径）承载大文件
_UPLOAD_JS_MAX_BYTES = 1_000_000


def _validate_selector(selector: Any, tab_id: str) -> str:
    """校验 CSS 选择器，对畸形/过复杂选择器快速失败，避免 querySelector 抛异常或长时间空轮询。

    纯逻辑检查，不做任何原生调用；可跨平台直接测试。命中即抛 BAD_SELECTOR（fatal），
    让 Agent 收到明确错误观察并重新构造选择器。
    """
    sel = str(selector or "").strip()
    if not sel:
        raise BrowserAutomationError("BAD_SELECTOR", f"选择器为空 (tab={tab_id})")
    if len(sel) > _SELECTOR_MAX_LEN:
        raise BrowserAutomationError(
            "BAD_SELECTOR",
            f"选择器过长（{len(sel)} 字符，上限 {_SELECTOR_MAX_LEN}），请简化 (tab={tab_id}, selector={sel})",
        )
    # 括号 / 方括号 / 花括号配平检查：不配平的选择器令 querySelector 抛语法异常
    depth = 0
    for ch in sel:
        if ch in _SELECTOR_PAIRS:
            depth += 1
        elif ch in _SELECTOR_CLOSERS:
            depth -= 1
            if depth < 0:
                break
    if depth != 0:
        raise BrowserAutomationError(
            "BAD_SELECTOR",
            f"选择器括号不配平，请检查 (tab={tab_id}, selector={sel})",
        )
    # 模型常把属性选择器里的引号过度转义成 \" 传给工具，导致 querySelector 匹配失败或异常
    if '\\"' in sel or "\\'" in sel:
        raise BrowserAutomationError(
            "BAD_SELECTOR",
            f"选择器包含反斜杠转义引号，请改用普通引号（如 a[href='x']）(tab={tab_id}, selector={sel})",
        )
    return sel


# ---- Task 等待：UI 线程发起，调用线程阻塞 ----

def _wait_task(task, timeout_ms: int) -> bool:
    """等待 Task 完成，返回是否已完成。

    pythonnet 对 `Task.Wait(int)` / `IsCompleted` 的重载解析在不同版本下可能不同：
    优先 `Wait(ms)`；若抛异常（含任务自身失败导致的 AggregateException）或不可用，
    退化为轮询 `IsCompleted`。
    """
    try:
        task.Wait(int(timeout_ms))
    except Exception:
        # 任务已完成但带异常时 .NET 抛 AggregateException；真正错误交给 _task_result 重新抛出
        pass
    try:
        if bool(task.IsCompleted):
            return True
    except Exception:
        pass
    # 降级：轮询 IsCompleted
    deadline = time.monotonic() + max(0, int(timeout_ms)) / 1000.0
    while time.monotonic() < deadline:
        try:
            if bool(task.IsCompleted):
                return True
        except Exception:
            break
        time.sleep(0.02)
    try:
        return bool(task.IsCompleted)
    except Exception:
        return False


def _task_result(task) -> Any:
    """取 Task 结果；优先 GetAwaiter().GetResult()，失败降级 Result 属性。"""
    try:
        awaiter = task.GetAwaiter()
        return awaiter.GetResult()
    except Exception as awaiter_error:
        try:
            return task.Result
        except Exception:
            raise BrowserAutomationError(
                "BROWSER_TASK_FAILED", f"浏览器异步操作失败：{awaiter_error}"
            ) from awaiter_error


def _wait_task_cancellable(task, timeout_ms: int, cancel_event, tab_id: str) -> bool:
    """带取消检查的 Task 等待：取消时立即抛 NODE_CANCELLED。"""
    deadline = time.monotonic() + max(0, int(timeout_ms)) / 1000.0
    while True:
        _cancelled(cancel_event, tab_id)
        try:
            if bool(task.IsCompleted):
                return True
        except Exception:
            return False
        if time.monotonic() >= deadline:
            return False
        time.sleep(0.05)


def _invoke_and_wait(form, start_fn: Callable[[], Any], timeout_ms: int,
                     cancel_event=None, tab_id: str = "") -> Any:
    """在 UI 线程调用 start_fn 取得 Task，再到调用线程等待结果（禁止在 fn 内等待）。"""
    _cancelled(cancel_event, tab_id)
    holder: dict = {}
    try:
        native_browser._ui(form, lambda: holder.__setitem__("task", start_fn()))
    except native_browser.NativeBrowserError as e:
        raise _native_error(e) from e
    except Exception as e:
        raise BrowserAutomationError("BROWSER_INVOKE_FAILED", f"浏览器调用失败：{e}") from e
    task = holder.get("task")
    if task is None:
        raise BrowserAutomationError("BROWSER_INVOKE_FAILED", "未取得浏览器异步任务")
    if cancel_event is None:
        completed = _wait_task(task, timeout_ms)
    else:
        completed = _wait_task_cancellable(task, timeout_ms, cancel_event, tab_id)
    if not completed:
        raise BrowserAutomationError("TIMEOUT", f"浏览器操作超时（{timeout_ms} ms）")
    return _task_result(task)


# ---- 会话与原生对象 ----

def _session(tab_id: str):
    """返回 (form, core)；宿主不存在/未就绪时抛出带 native 错误码的自动化错误。"""
    try:
        form = native_browser._require_form()
        host = native_browser._get_host(tab_id)
        core = native_browser.core_for(tab_id)
    except native_browser.NativeBrowserError as e:
        raise _native_error(e) from None
    return (host.form or form), core


def _wait_core(tab_id: str, timeout: float = 30.0):
    """等待 WebView2 初始化完成（隐藏会话创建是异步的）。"""
    deadline = time.monotonic() + float(timeout)
    while True:
        try:
            return native_browser.core_for(tab_id)
        except native_browser.NativeBrowserError as e:
            if e.code in (
                "BROWSER_UNSUPPORTED",
                "BROWSER_UI_TIMEOUT",
                "BROWSER_UI_INVOKE_FAILED",
            ):
                raise _native_error(e) from None
            if time.monotonic() >= deadline:
                raise BrowserAutomationError(
                    "SESSION_NOT_READY", f"浏览器会话未就绪 (tab={tab_id})"
                ) from None
        time.sleep(0.1)


def ensure_session(tab_id: str, url: str = "about:blank") -> dict:
    """确保会话存在（默认隐藏），已有则复用并保留页面状态。"""
    _require_supported()
    try:
        native_browser.create_hidden_session(tab_id, url or "about:blank")
    except native_browser.NativeBrowserError as e:
        raise _native_error(e) from None
    _wait_core(tab_id)
    return {"tab_id": tab_id}


def show_session(tab_id: str, rect: dict) -> dict:
    _require_supported()
    try:
        native_browser.show_session(tab_id, rect)
    except native_browser.NativeBrowserError as e:
        raise _native_error(e) from None
    return {"tab_id": tab_id}


def hide_session(tab_id: str) -> dict:
    _require_supported()
    try:
        native_browser.hide_session(tab_id)
    except native_browser.NativeBrowserError as e:
        raise _native_error(e) from None
    return {"tab_id": tab_id}


def release_session(tab_id: str) -> dict:
    _require_supported()
    try:
        native_browser.release_session(tab_id)
    except native_browser.NativeBrowserError as e:
        raise _native_error(e) from None
    return {"tab_id": tab_id}


# ---- JS / CDP ----

def _parse_js_result(raw: Any) -> Any:
    """ExecuteScriptAsync 返回 JSON 字符串；空或 null/undefined 视为 None。"""
    if raw is None:
        return None
    text = str(raw).strip()
    if not text or text in ("null", "undefined"):
        return None
    try:
        return json.loads(text)
    except Exception:
        # 非 JSON 返回值通常是脚本异常信息，尽量抛可读错误
        raise BrowserAutomationError("JS_ERROR", f"脚本返回值无法解析: {text[:200]}") from None


def eval_js(tab_id: str, script: str, timeout: float = 30) -> Any:
    """在页面主框架执行 JS，返回 JSON 可序列化的 Python 值。"""
    _require_supported()
    _ms(timeout)
    if not script or not str(script).strip():
        raise BrowserAutomationError("BAD_SCRIPT", f"脚本为空 (tab={tab_id})")
    form, core = _session(tab_id)
    raw = _invoke_and_wait(
        form, lambda: core.ExecuteScriptAsync(str(script)), _ms(timeout)
    )
    return _parse_js_result(raw)


def call_cdp(tab_id: str, method: str, params: Optional[dict] = None,
             timeout: float = 30, cancel_event=None) -> Any:
    """调用 DevTools Protocol 方法，返回解析后的 JSON 结果。"""
    _require_supported()
    _ms(timeout)
    _cancelled(cancel_event, tab_id)
    if not method or not str(method).strip():
        raise BrowserAutomationError("BAD_CDP_METHOD", f"CDP 方法名为空 (tab={tab_id})")
    try:
        payload = json.dumps(params or {}, ensure_ascii=False)
    except (TypeError, ValueError) as e:
        raise BrowserAutomationError("BAD_CDP_PARAMS", f"CDP 参数无法序列化: {e}") from None
    form, core = _session(tab_id)
    raw = _invoke_and_wait(
        form,
        lambda: core.CallDevToolsProtocolMethodAsync(str(method), payload),
        _ms(timeout),
        cancel_event=cancel_event,
        tab_id=tab_id,
    )
    if raw is None:
        return None
    text = str(raw).strip()
    if not text:
        return None
    try:
        return json.loads(text)
    except Exception:
        raise BrowserAutomationError("CDP_ERROR", f"CDP 返回值无法解析: {text[:200]}") from None


# ---- 代理（CDP Network.setProxy：按 tab 热切，供 Agent 级代理用） ----

def set_proxy(tab_id: str, spec: dict) -> None:
    """对该 tab（= 某 Agent 的浏览器）设置代理，http 或 socks5。

    spec = {"protocol": "http"|"socks5", "host", "port", "username", "password"}。
    走 CDP Network.setProxy，对该 tab 即时生效、无需重建标签；
    具体字段/支持度以 WebView2 实际 CDP 版本为准（需真机验证）。"""
    host = str((spec or {}).get("host") or "")
    if not host:
        raise BrowserAutomationError("BAD_PROXY", "代理未配置主机")
    port = int((spec or {}).get("port") or 0)
    if port <= 0 or port > 65535:
        raise BrowserAutomationError("BAD_PROXY", "代理端口非法")
    proto = str((spec or {}).get("protocol") or "http").lower()
    user = str((spec or {}).get("username") or "")
    pwd = str((spec or {}).get("password") or "")
    proxy: dict = {"host": host, "port": port}
    if proto in ("socks5", "socks4"):
        proxy["socksProxy"] = "socks5"
    if user:
        proxy["username"] = user
        proxy["password"] = pwd
    call_cdp(tab_id, "Network.setProxy", {"proxy": proxy})


def clear_proxy(tab_id: str) -> None:
    """清除该 tab 的代理（CDP Network.setProxy 置空 host → 直连）。"""
    call_cdp(tab_id, "Network.setProxy", {"proxy": {"host": ""}})


# ---- 导航 ----

def get_page_info(tab_id: str) -> dict:
    _require_supported()
    form, core = _session(tab_id)
    holder: dict = {}

    def _do():
        try:
            holder["url"] = core.Source or ""
            holder["title"] = core.DocumentTitle or ""
        except Exception:
            pass

    native_browser._ui(form, _do)
    title = holder.get("title") or ""
    if not title:
        try:
            title = eval_js(tab_id, "document.title", timeout=10) or ""
        except BrowserAutomationError:
            title = ""
    return {"url": holder.get("url") or "", "title": title}


def _cancelled(cancel_event, tab_id: str) -> bool:
    """取消信号检查；已置位时抛 NODE_CANCELLED。"""
    if cancel_event is not None and cancel_event.is_set():
        raise BrowserAutomationError(
            "NODE_CANCELLED", f"浏览器操作已取消 (tab={tab_id})")
    return False


# ---- HTTP 错误页识别 ----
# 站点（如必应）在请求头过长/限流时会返回 400 等错误页；navigate 只等 readyState=complete
# 会把这类错误页当成功，导致 Agent 随后对不存在的元素空等。这里做内容级识别。
_HTTP_ERROR_BODY_RE = re.compile(
    r"(?i)(?:"
    r"http error \d{3}\b|"
    r"request header field is too long|"
    r"this site can.?t be reached|"
    r"this page isn.?t working|"
    r"\berr_(?:connection|name_not_resolved|timed_out|internet_disconnected|ssl|"
    r"address_unreachable|cert|empty_response|aborted|network_changed|"
    r"proxy_connection_failed)\w*"
    r")"
)
_HTTP_ERROR_TITLES = {
    "bad request", "forbidden", "not found", "unauthorized",
    "internal server error", "service unavailable", "bad gateway",
    "gateway timeout", "too many requests", "method not allowed",
}
_HTTP_ERROR_TITLE_CODE_RE = re.compile(r"^\s*(\d{3})\s*(?:[-–:]\s*)?(.*)$")
_HTTP_ERROR_CODES = {
    "400", "401", "403", "404", "405", "408", "410", "429", "500", "502", "503", "504",
}


def _detect_http_error(title: str, text: str) -> str:
    """内容级识别 HTTP/浏览器错误页，命中返回可读片段，否则返回空串。"""
    t = (title or "").strip()
    body = (text or "").strip()
    if _HTTP_ERROR_BODY_RE.search(body[:1000]):
        return body[:200].replace("\n", " ")
    low = t.lower()
    if low in _HTTP_ERROR_TITLES:
        return t + (f" · {body[:120]}".replace("\n", " ") if body else "")
    code = _HTTP_ERROR_TITLE_CODE_RE.match(t)
    # 仅当正文很短时才采信“标题以状态码开头”，避免误伤标题含数字的正常长文
    if code and code.group(1) in _HTTP_ERROR_CODES and len(body) < 2000:
        return t + (f" · {body[:120]}".replace("\n", " ") if body else "")
    return ""


def _raise_on_http_error(tab_id: str, url: str, info: dict, timeout: float) -> None:
    """导航完成后检查是否为错误页，是则抛 NAV_HTTP_ERROR 让上层立即感知失败。"""
    title = str((info or {}).get("title") or "")
    text = ""
    try:
        raw = eval_js(
            tab_id,
            "(() => { const b = document.body; return b ? b.innerText.slice(0, 800) : ''; })()",
            timeout=max(0.2, timeout),
        )
        text = raw if isinstance(raw, str) else ""
    except BrowserAutomationError:
        text = ""
    detail = _detect_http_error(title, text)
    if detail:
        raise BrowserAutomationError(
            "NAV_HTTP_ERROR",
            f"页面加载到错误页：{detail} (tab={tab_id}, url={url})",
        )


def navigate(tab_id: str, url: str, timeout: float = 30, cancel_event=None,
             preserve_visible: bool = False) -> dict:
    """导航到 URL 并轮询等待 document.readyState == complete。

    preserve_visible=True 且会话已存在时跳过 ensure_session，避免把用户正在
    查看的可见标签重置为隐藏（MCP 默认操作当前可见浏览器）。
    """
    _require_supported()
    if not url:
        raise BrowserAutomationError("BAD_URL", f"链接地址为空 (tab={tab_id})")
    _ms(timeout)
    if not (preserve_visible and native_browser.has_session(tab_id)):
        ensure_session(tab_id, url)
    form, core = _session(tab_id)
    try:
        native_browser._ui(form, lambda: core.Navigate(str(url)))
    except Exception as e:
        raise BrowserAutomationError(
            "NAV_FAILED", f"导航失败 (tab={tab_id}, url={url}): {e}"
        ) from e

    deadline = time.monotonic() + float(timeout)
    while True:
        _cancelled(cancel_event, tab_id)
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            break
        state = None
        try:
            state = eval_js(tab_id, "document.readyState", timeout=max(0.2, min(5.0, remaining)))
        except BrowserAutomationError as e:
            if _is_fatal_browser_error(e):
                raise
            state = None
        holder: dict = {}
        try:
            native_browser._ui(form, lambda: holder.__setitem__("src", core.Source or ""))
        except Exception:
            pass
        if state == "complete" and holder.get("src"):
            info = get_page_info(tab_id)
            # 错误页（如必应 400 请求头过长）也算加载完成，必须显式识别，避免上层空等元素
            _raise_on_http_error(
                tab_id, url, info, timeout=max(0.2, deadline - time.monotonic()))
            return info
        time.sleep(0.2)
    raise BrowserAutomationError(
        "NAV_TIMEOUT", f"页面加载超时 (tab={tab_id}, url={url}, {timeout}s)"
    )


# ---- 元素操作 ----

# 选择器失配时的页面诊断脚本：模型看不见截图，readyState/iframe 数/相似候选节点
# 是它「看见页面现状」的主要通道，据此决定换选择器 / 滚视口 / 进 iframe
_DIAGNOSTIC_SCRIPT = (
    "(() => { const sel = %s; "
    "const m = sel.match(/[#.]([A-Za-z0-9_-]+)/g); "
    "const key = m && m.length ? m[m.length - 1].slice(1) : ''; "
    "const out = { ready: document.readyState, "
    "iframes: document.querySelectorAll('iframe').length, hits: 0, candidates: [] }; "
    "if (key) { let els = []; "
    "try { els = Array.from(document.querySelectorAll('.' + key)); } "
    "catch (e) { try { els = Array.from(document.querySelectorAll('[class*=' + JSON.stringify(key) + ']')); } catch (e2) { els = []; } } "
    "let scanned = 0; "
    "for (const el of els) { scanned++; "
    "if (out.candidates.length < 3) { "
    "const r = el.getBoundingClientRect(); "
    "out.candidates.push({ tag: el.tagName.toLowerCase(), "
    "cls: String(el.className || '').trim().split(/\\s+/).filter(Boolean).slice(0, 3).join('.'), "
    "w: Math.round(r.width), h: Math.round(r.height), "
    "inViewport: r.width > 0 && r.height > 0 && r.top < window.innerHeight && r.left < window.innerWidth }); } "
    "if (scanned > 500) break; } out.hits = scanned; } "
    "return out; })()"
)


def _diagnose_selector(tab_id: str, selector: str, last_seen: str) -> str:
    """选择器等待超时时采集页面诊断（只读、5s 有界、失败静默）；返回可拼接进报错的提示段。"""
    hints: list = []
    try:
        info = eval_js(tab_id, _DIAGNOSTIC_SCRIPT % _js_literal(selector), timeout=5)
    except Exception:  # noqa: BLE001 —— 诊断失败不影响原始超时错误
        info = None
    if isinstance(info, dict):
        if str(info.get("ready") or "") == "loading":
            hints.append("页面仍在加载 (readyState=loading)")
        try:
            n_iframes = int(info.get("iframes") or 0)
        except (TypeError, ValueError):
            n_iframes = 0
        if n_iframes:
            hints.append(f"页面有 {n_iframes} 个 iframe：目标在 iframe 内时顶层选择器选不到，"
                         "改用 browser_extract(in_iframes=true) 或先确认登录态")
        candidates = [c for c in (info.get("candidates") or []) if isinstance(c, dict)][:3]
        try:
            hits = int(info.get("hits") or 0)
        except (TypeError, ValueError):
            hits = 0
        if candidates:
            parts = []
            for c in candidates:
                label = f"<{c.get('tag', '?')} {str(c.get('cls') or '').strip()}>".rstrip()
                extra = "" if c.get("inViewport") else "，视口外/零尺寸"
                parts.append(f"{label}（{c.get('w', 0)}×{c.get('h', 0)}{extra}）")
            hints.append(f"按关键类名宽松匹配到 {hits} 个候选节点：{' / '.join(parts)}")
        elif hits > 0:
            hints.append(f"相似节点 {hits} 个但全部在视口外或零尺寸：先滚动到视口内再等待/点击")
    if last_seen == "invisible":
        hints.append("元素已找到但不可见（隐藏/零尺寸/offsetParent 为空）：先 scrollIntoView 或等待懒加载")
    if not hints:
        hints.append("未找到任何相似候选：选择器可能有误，或用 browser_js 枚举 document.body 实际 DOM 再定选择器")
    return " 诊断：" + "；".join(hints[:3]) + "。"


def wait_element(
    tab_id: str,
    selector: str,
    timeout: float = 30,
    visible: bool = True,
    interval: float = 0.2,
    cancel_event=None,
) -> dict:
    """轮询等待选择器命中（可选要求可见）。超时抛 ELEMENT_TIMEOUT（附带页面诊断）。"""
    _require_supported()
    if not selector or not str(selector).strip():
        raise BrowserAutomationError("BAD_SELECTOR", f"选择器为空 (tab={tab_id})")
    _ms(timeout)
    sel = _js_literal(selector)
    script = (
        "(() => { const el = document.querySelector(%s); if (!el) return null; "
        "const r = el.getBoundingClientRect(); "
        "const st = window.getComputedStyle(el); "
        "const vis = (el.offsetParent !== null || el.getClientRects().length > 0) "
        "&& st.visibility !== 'hidden' && st.display !== 'none' "
        "&& (r.width > 0 || r.height > 0); "
        "return {found: true, visible: vis}; })()" % sel
    )
    deadline = time.monotonic() + float(timeout)
    last_seen = "absent"  # absent：未命中；invisible：命中但不可见（超时提示用）
    while True:
        _cancelled(cancel_event, tab_id)
        result = None
        try:
            remaining = max(0.2, min(5.0, deadline - time.monotonic()))
            result = eval_js(tab_id, script, timeout=remaining)
        except BrowserAutomationError as e:
            if _is_fatal_browser_error(e):
                raise
            result = None
        if isinstance(result, dict) and result.get("found"):
            if not visible or result.get("visible"):
                return {"found": True, "visible": bool(result.get("visible"))}
            last_seen = "invisible"
        if time.monotonic() >= deadline:
            break
        time.sleep(interval)
    raise BrowserAutomationError(
        "ELEMENT_TIMEOUT",
        f"等待元素超时 (tab={tab_id}, selector={selector}, {timeout}s)。"
        "请勿用相同选择器原样重试：结合下方诊断更换选择器、调整 timeout 或调整操作路径。"
        + _diagnose_selector(tab_id, selector, last_seen),
    )


def click(
    tab_id: str,
    selector: str,
    use_cdp: bool = False,
    timeout: float = 30,
    cancel_event=None,
    xy: tuple | None = None,
) -> dict:
    """点击元素：默认 JS element.click()；use_cdp=True 用真实鼠标事件；
    xy=(x, y) 时按视口 CSS 像素坐标直接 CDP 点击（绕过选择器，适合动态 UI）。"""
    _require_supported()
    _ms(timeout)
    deadline = time.monotonic() + float(timeout)

    def _left() -> float:
        return max(0.2, deadline - time.monotonic())

    if xy is not None:
        x, y = float(xy[0]), float(xy[1])
        _cancelled(cancel_event, tab_id)
        # 先告知光标位置，再按下/释放；部分框架依赖 mousemove 更新内部指针状态
        call_cdp(
            tab_id,
            "Input.dispatchMouseEvent",
            {
                "type": "mouseMoved",
                "x": x,
                "y": y,
                "button": "left",
            },
            timeout=_left(),
        )
        for event_type in ("mousePressed", "mouseReleased"):
            call_cdp(
                tab_id,
                "Input.dispatchMouseEvent",
                {
                    "type": event_type,
                    "x": x,
                    "y": y,
                    "button": "left",
                    "clickCount": 1,
                },
                timeout=_left(),
            )
        _cancelled(cancel_event, tab_id)
        return {"clicked": True, "mode": "cdp", "x": x, "y": y}

    wait_element(tab_id, selector, timeout=timeout, visible=True,
                 cancel_event=cancel_event)
    sel = _js_literal(selector)
    if not use_cdp:
        script = (
            "(() => { const el = document.querySelector(%s); if (!el) return false; "
            "el.click(); return true; })()" % sel
        )
        if not eval_js(tab_id, script, timeout=_left()):
            raise BrowserAutomationError(
                "CLICK_FAILED", f"点击失败 (tab={tab_id}, selector={selector})"
            )
        return {"clicked": True, "mode": "js"}

    rect_script = (
        "(() => { const el = document.querySelector(%s); if (!el) return null; "
        "el.scrollIntoView({block: 'center', inline: 'center', behavior: 'instant'}); "
        "const r = el.getBoundingClientRect(); "
        "return {x: r.left + r.width / 2, y: r.top + r.height / 2}; })()" % sel
    )
    rect = eval_js(tab_id, rect_script, timeout=_left())
    if not isinstance(rect, dict):
        raise BrowserAutomationError(
            "CLICK_FAILED", f"未取得元素坐标 (tab={tab_id}, selector={selector})"
        )
    x, y = float(rect.get("x", 0)), float(rect.get("y", 0))
    # 先告知光标位置，再按下/释放
    call_cdp(
        tab_id,
        "Input.dispatchMouseEvent",
        {
            "type": "mouseMoved",
            "x": x,
            "y": y,
            "button": "left",
        },
        timeout=_left(),
    )
    for event_type in ("mousePressed", "mouseReleased"):
        call_cdp(
            tab_id,
            "Input.dispatchMouseEvent",
            {
                "type": event_type,
                "x": x,
                "y": y,
                "button": "left",
                "clickCount": 1,
            },
            timeout=_left(),
        )
    return {"clicked": True, "mode": "cdp", "x": x, "y": y}


def type_text(
    tab_id: str, selector: str, text: str, timeout: float = 30, cancel_event=None
) -> dict:
    """聚焦并清空元素后输入文本；优先 CDP insertText，失败降级为 JS 赋值。"""
    _require_supported()
    _ms(timeout)
    deadline = time.monotonic() + float(timeout)

    def _left() -> float:
        return max(0.2, deadline - time.monotonic())

    wait_element(tab_id, selector, timeout=timeout, visible=True,
                 cancel_event=cancel_event)
    sel = _js_literal(selector)
    focus_script = (
        "(() => { const el = document.querySelector(%s); if (!el) return false; "
        "el.focus(); try { el.value = ''; } catch (e) {} "
        "try { el.dispatchEvent(new Event('input', {bubbles: true})); } catch (e) {} "
        "return true; })()" % sel
    )
    if not eval_js(tab_id, focus_script, timeout=_left()):
        raise BrowserAutomationError(
            "TYPE_FAILED", f"无法聚焦输入元素 (tab={tab_id}, selector={selector})"
        )
    value = text if isinstance(text, str) else str(text)
    try:
        call_cdp(tab_id, "Input.insertText", {"text": value}, timeout=_left())
        return {"typed": True, "mode": "cdp", "length": len(value)}
    except BrowserAutomationError:
        # 降级：部分页面 insertText 无效，直接设置 value 并派发事件
        fallback = (
            "(() => { const el = document.querySelector(%s); if (!el) return false; "
            "el.value = %s; "
            "el.dispatchEvent(new Event('input', {bubbles: true})); "
            "el.dispatchEvent(new Event('change', {bubbles: true})); "
            "return true; })()" % (sel, _js_literal(value))
        )
        if not eval_js(tab_id, fallback, timeout=_left()):
            raise BrowserAutomationError(
                "TYPE_FAILED", f"输入失败 (tab={tab_id}, selector={selector})"
            ) from None
        return {"typed": True, "mode": "js", "length": len(value)}


def extract(
    tab_id: str, selector: str, mode: str = "text", attr: str = "", timeout: float = 30,
    in_iframes: bool = False,
) -> dict:
    """提取元素文本 / 属性 / 内部 HTML 与包围盒，返回 {"value", "rect"}。

    in_iframes=True 时顶层未命中会继续在各同源 iframe 内查找（跨源 iframe 跳过）；
    rect 为视口 CSS 像素包围盒，可直接作为 browser_click 的 x/y 坐标点击入参。"""
    _require_supported()
    selector = _validate_selector(selector, tab_id)
    if mode not in ("text", "attr", "html"):
        raise BrowserAutomationError(
            "BAD_MODE", f"提取模式无效: {mode!r} (tab={tab_id})"
        )
    if mode == "attr" and not attr:
        raise BrowserAutomationError(
            "BAD_ATTR", f"属性提取需要指定属性名 (tab={tab_id}, selector={selector})"
        )
    _ms(timeout)
    deadline = time.monotonic() + float(timeout)
    # 读取型操作：为元素出现设一个有界等待，避免非匹配选择器在剩余全部时间内空轮询挂起
    wait_element(tab_id, selector, timeout=min(float(timeout), _EXTRACT_WAIT_CAP),
                 visible=False)
    sel = _js_literal(selector)
    attr_lit = _js_literal(attr)

    def _expr(var: str) -> str:
        if mode == "html":
            return f"{var}.innerHTML"
        if mode == "attr":
            return f"{var}.getAttribute({attr_lit})"
        return f"{var}.textContent"

    if in_iframes:
        script = (
            "(() => { const el = document.querySelector(%s); "
            "if (el) return %s; "
            "for (const f of Array.from(document.querySelectorAll('iframe'))) { "
            "try { const d = f.contentDocument; if (!d) continue; "
            "const fEl = d.querySelector(%s); if (fEl) return %s; } catch (err) { /* 跨源跳过 */ } } "
            "return null; })()"
            % (sel, _expr("el"), sel, _expr("fEl"))
        )
    else:
        script = (
            "(() => { const el = document.querySelector(%s); if (!el) return null; "
            "return %s; })()" % (sel, _expr("el"))
        )
    result = {"value": eval_js(
        tab_id, script, timeout=max(0.2, deadline - time.monotonic()))}
    # 包围盒（视口坐标）：模型拿到后可直接 browser_click(x, y) 坐标点击；
    # 页面滚动后视口坐标会失效，建议点击前即时提取
    rect_script = (
        "(() => { const el = document.querySelector(%s); if (!el) return null; "
        "const r = el.getBoundingClientRect(); "
        "return {x: Math.round(r.left), y: Math.round(r.top), "
        "width: Math.round(r.width), height: Math.round(r.height)}; })()" % sel)
    rect = eval_js(tab_id, rect_script,
                   timeout=max(0.2, deadline - time.monotonic()))
    if isinstance(rect, dict) and rect:
        result["rect"] = rect
    return result


def pick_elements(tab_id: str, query: str = "", limit: int = 50,
                  timeout: float = 30) -> list:
    """枚举当前视口内可点击元素（编号 + 文本/类名 + 中心坐标），供"按编号选、按坐标点"。

    query：可选关键词，按 文本/alt/aria-label/title/类名 过滤（不区分大小写）；
    留空返回视口内前 limit 个可点击元素。x/y 为元素中心（视口 CSS 像素），
    可直接作为 click(xy) / Agent 工具 browser_click 的 x/y。不含跨源 iframe。
    """
    _require_supported()
    _ms(timeout)
    limit = max(1, min(int(limit), 200))
    selector = ("a, button, input, img, [role='button'], [role='link'], "
                "[onclick], [tabindex='0']")
    script = (
        "(() => { const q = %s; const ql = q.trim().toLowerCase(); "
        "const nodes = Array.from(document.querySelectorAll(%s)); "
        "const out = []; const seen = new Set(); "
        "for (const el of nodes) { if (out.length >= %d) break; "
        "const r = el.getBoundingClientRect(); "
        "if (r.width < 4 || r.height < 4) continue; "
        "if (r.bottom < 0 || r.top > window.innerHeight || r.right < 0 || r.left > window.innerWidth) continue; "
        "const cx = r.left + r.width / 2, cy = r.top + r.height / 2; "
        "const top = document.elementFromPoint(cx, cy); "
        "if (top && top !== el && !el.contains(top)) continue; "
        "const sig = el.tagName + '|' + Math.round(r.left) + '|' + Math.round(r.top); "
        "if (seen.has(sig)) continue; seen.add(sig); "
        "const text = (el.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 40); "
        "const alt = el.getAttribute('alt') || ''; "
        "const label = el.getAttribute('aria-label') || el.getAttribute('title') || ''; "
        "const cls = String(el.className && el.className.baseVal !== undefined "
        "? el.className.baseVal : (el.className || '')).split(/\\s+/).filter(Boolean).slice(0, 2).join('.'); "
        "const blob = (el.tagName + ' ' + text + ' ' + alt + ' ' + label + ' ' + cls).toLowerCase(); "
        "if (ql && blob.indexOf(ql) < 0) continue; "
        "out.push({i: out.length + 1, tag: el.tagName.toLowerCase(), "
        "text: text || alt || label, cls: cls, "
        "x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), "
        "w: Math.round(r.width), h: Math.round(r.height)}); } "
        "return out; })()"
    ) % (_js_literal(str(query)), _js_literal(selector), limit)
    result = eval_js(tab_id, script, timeout=timeout)
    items = result if isinstance(result, list) else []
    return [it for it in items if isinstance(it, dict)][:limit]


def upload_file(
    tab_id: str, selector: str, path: str, timeout: float = 30, cancel_event=None,
) -> dict:
    """向页面里的 <input type="file">（可隐藏）注入本地文件。

    不依赖任何「上传按钮」：直接给 input.files 赋值并派发 change，通用覆盖
    隐藏 file input / 拖拽上传组件。path 须为浏览器进程可读的本地路径（建议绝对路径）。

    两级容错：
      1) 首选 CDP DOM.setFileInputFiles（官方上传 API，传路径不传字节，大文件友好）；
      2) CDP DOM 域被拒（部分 WebView2 运行时不支持 / 参数 E_INVALIDARG）时，自动降级
         到 eval_js + DataTransfer/File（不依赖 DOM 域，但脚本携带 base64，有体积上限）。
    """
    _require_supported()
    _ms(timeout)
    _cancelled(cancel_event, tab_id)
    selector = str(selector or "").strip()
    if not selector:
        raise BrowserAutomationError("UPLOAD_BAD_SELECTOR",
                                     f"file input 选择器为空 (tab={tab_id})")
    file_path = str(path or "").strip()
    if not file_path:
        raise BrowserAutomationError("UPLOAD_BAD_PATH",
                                     f"文件路径为空 (tab={tab_id})")
    if not Path(file_path).is_file():
        raise BrowserAutomationError(
            "UPLOAD_FILE_NOT_FOUND", f"文件不存在或不可读：{file_path}")

    deadline = time.monotonic() + float(timeout)
    def _left() -> float:
        return max(1.0, deadline - time.monotonic())

    # ---- 路径 1（首选）：CDP DOM.setFileInputFiles ----
    cdp_error: Optional[str] = None
    try:
        call_cdp(tab_id, "DOM.enable", {}, timeout=_left(), cancel_event=cancel_event)
        root = call_cdp(tab_id, "DOM.getDocument", {"depth": 0},
                         timeout=_left(), cancel_event=cancel_event) or {}
        root_id = (root.get("root") or {}).get("nodeId")
        found = call_cdp(tab_id, "DOM.querySelector",
                         {"nodeId": root_id, "query": selector},
                         timeout=_left(), cancel_event=cancel_event) or {}
        node_id = found.get("nodeId")
        if not node_id:
            # CDP 侧未命中：交给 JS 兜底再试（JS querySelector 覆盖更广），失败再定论
            cdp_error = "selector_not_found_in_dom"
        else:
            call_cdp(tab_id, "DOM.setFileInputFiles",
                     {"files": [file_path], "nodeId": node_id},
                     timeout=_left(), cancel_event=cancel_event)
            return {"ok": True, "selector": selector, "path": file_path,
                    "nodeId": node_id, "mode": "cdp",
                    "note": "文件已通过 CDP 注入该 file input 并触发 change"}
    except BrowserAutomationError as e:
        cdp_error = f"{e.code}: {e.message}"

    # ---- 路径 2（降级）：eval_js + DataTransfer + File（不依赖 DOM 域 CDP）----
    data = Path(file_path).read_bytes()
    if len(data) > _UPLOAD_JS_MAX_BYTES:
        raise BrowserAutomationError(
            "UPLOAD_JS_TOO_LARGE",
            f"CDP 上传失败（{cdp_error}），且文件 {len(data)} 字节超过 JS 降级上限 "
            f"{_UPLOAD_JS_MAX_BYTES}（脚本携带 base64）；请升级支持 DOM 域的 WebView2 运行时")
    b64 = base64.b64encode(data).decode("ascii")
    file_name = Path(file_path).name
    script = (
        "(() => { const sel = " + _js_literal(selector) + "; "
        "const input = document.querySelector(sel); "
        "if (!input) return {ok:false, reason:'selector_not_found'}; "
        "const bin = atob(" + _js_literal(b64) + "); "
        "const bytes = new Uint8Array(bin.length); "
        "for (let i=0;i<bin.length;i++) bytes[i]=bin.charCodeAt(i); "
        "const dt = new DataTransfer(); "
        "dt.items.add(new File([bytes], " + _js_literal(file_name) + ")); "
        "input.files = dt.files; "
        "input.dispatchEvent(new Event('change', {bubbles:true})); "
        "return {ok:true, name: " + _js_literal(file_name) + ", size: bytes.length}; })()"
    )
    try:
        result = eval_js(tab_id, script, timeout=_left())
    except BrowserAutomationError as e:
        raise BrowserAutomationError(
            "UPLOAD_JS_FAILED",
            f"CDP 与 JS 两条上传路径均失败（CDP：{cdp_error}；JS：{e.code}: {e.message}）") from None
    r = result if isinstance(result, dict) else {}
    if not r.get("ok"):
        raise BrowserAutomationError(
            "UPLOAD_SELECTOR_NOT_FOUND",
            f"未找到 <input type=file>（selector={selector}）：CDP 侧 {cdp_error}，"
            "JS 侧也未命中；请确认选择器指向真实的 file input（隐藏 input 也可以）")
    return {"ok": True, "selector": selector, "path": file_path,
            "size": int(r.get("size") or len(data)), "mode": "js_datatransfer",
            "note": ("CDP DOM 域不可用，已用 JS DataTransfer 兜底注入"
                     f"（CDP 失败原因：{cdp_error}）")}


# ---------------------------------------------------------------- 剪贴板注入
def _build_cf_html_block(html: str, plain: str) -> bytes:
    """构造 Windows 富文本剪贴板 CF_HTML 数据块（HTML Format）。

    布局（小端）：[4B 头长][HTML 头][HTML 内容][NUL][纯文本回退][NUL NUL]。
    """
    import struct
    header = b"HTML\0\0\0"
    header += b"Context: 000000e7\0"
    header += b"Start HTML Tag: HTML\0"
    header += b"\0"
    body = html.encode("utf-8") + b"\0" + (plain or "").encode("utf-8") + b"\0\0"
    return struct.pack("<I", len(header)) + header + body


def _win_write_clipboard(text: str, html: str) -> None:
    """把 text（纯文本）+ html（富文本）写进 Windows 系统剪贴板（Win32 API）。

    不走 navigator.clipboard（自动化无用户手势会被拒），直接系统级写入，
    使后续 Ctrl+V 粘贴能取到纯文本与富文本两种格式。
    """
    import ctypes
    user32 = ctypes.windll.user32
    kernel32 = ctypes.windll.kernel32
    kernel32.GlobalAlloc.restype = ctypes.c_void_p
    kernel32.GlobalAlloc.argtypes = [ctypes.c_uint, ctypes.c_size_t]
    user32.SetClipboardData.restype = ctypes.c_void_p
    user32.SetClipboardData.argtypes = [ctypes.c_uint, ctypes.c_void_p]
    user32.RegisterClipboardFormatW.restype = ctypes.c_int

    GMEM_MOVEABLE = 0x0002
    CF_UNICODETEXT = 13

    if not user32.OpenClipboard(0):
        raise BrowserAutomationError(
            "CLIPBOARD_OPEN_FAILED", "无法打开系统剪贴板（可能被其他程序占用）")
    try:
        user32.EmptyClipboard()
        if html:
            block = _build_cf_html_block(html, text)
            h = kernel32.GlobalAlloc(GMEM_MOVEABLE, len(block))
            if not h:
                raise BrowserAutomationError("CLIPBOARD_ALLOC_FAILED", "剪贴板内存分配失败")
            ctypes.memmove(h, block, len(block))
            fmt = user32.RegisterClipboardFormatW("HTML Format")
            if fmt and user32.SetClipboardData(fmt, h) is None:
                kernel32.GlobalFree(h)
                raise BrowserAutomationError("CLIPBOARD_SET_FAILED", "写入 HTML 剪贴板失败")
        if text:
            wbytes = text.encode("utf-16-le") + b"\x00\x00"
            h = kernel32.GlobalAlloc(GMEM_MOVEABLE, len(wbytes))
            if not h:
                raise BrowserAutomationError("CLIPBOARD_ALLOC_FAILED", "剪贴板内存分配失败")
            ctypes.memmove(h, wbytes, len(wbytes))
            if user32.SetClipboardData(CF_UNICODETEXT, h) is None:
                kernel32.GlobalFree(h)
                raise BrowserAutomationError("CLIPBOARD_SET_FAILED", "写入文本剪贴板失败")
    finally:
        user32.CloseClipboard()


def set_clipboard(
    tab_id: str,
    text: str = "",
    html: str = "",
    focus_selector: str = "",
    paste: bool = True,
    timeout: float = 30,
    cancel_event=None,
) -> dict:
    """把内容写入系统剪贴板（纯文本 + 富文本 HTML）并模拟 Ctrl+V 粘贴。

    通用富文本注入：不依赖特定编辑器，只要目标支持粘贴即可。
      - text：写入 CF_UNICODETEXT（纯文本回退）
      - html：写入 CF_HTML（富文本；不传则只写纯文本）
      - focus_selector：粘贴前聚焦/点击该元素（CSS 选择器）
      - paste：True 时用 CDP Input.dispatchKeyEvent 模拟 Ctrl+V
    """
    _require_supported()
    _ms(timeout)
    _cancelled(cancel_event, tab_id)
    text = str(text or "")
    html = str(html or "")
    if not text and not html:
        raise BrowserAutomationError("CLIPBOARD_EMPTY", "text 与 html 均为空")

    # 1) Win32 写系统剪贴板
    _win_write_clipboard(text, html)

    deadline = time.monotonic() + float(timeout)
    def _left() -> float:
        return max(1.0, deadline - time.monotonic())

    # 2) 可选：聚焦目标元素（contenteditable 需先 focus 才能收到粘贴）
    if focus_selector:
        focus_script = (
            "(() => { const el = document.querySelector("
            + _js_literal(focus_selector) + "); "
            "if (el) { el.focus(); if (el.click) try { el.click(); } catch (e) {} } "
            "return !!el; })()"
        )
        eval_js(tab_id, focus_script, timeout=_left())

    # 3) 模拟 Ctrl+V（CDP 真实按键，页面执行真实粘贴，从剪贴板取富文本/文本）
    did_paste = False
    if paste:
        call_cdp(tab_id, "Input.dispatchKeyEvent", {
            "type": "keyDown", "modifiers": 2, "key": "v", "code": "KeyV",
            "windowsVirtualKeyCode": 86, "nativeVirtualKeyCode": 86,
        }, timeout=_left(), cancel_event=cancel_event)
        call_cdp(tab_id, "Input.dispatchKeyEvent", {
            "type": "keyUp", "modifiers": 2, "key": "v", "code": "KeyV",
            "windowsVirtualKeyCode": 86, "nativeVirtualKeyCode": 86,
        }, timeout=_left(), cancel_event=cancel_event)
        did_paste = True

    return {"ok": True, "pasted": did_paste,
            "text_bytes": len(text.encode("utf-8")), "html_bytes": len(html.encode("utf-8"))}


def screenshot(
    tab_id: str, path: str, timeout: float = 30, full_page: bool = True,
    cancel_event=None,
) -> dict:
    """截图并写入 PNG 文件，父目录自动创建；full_page 控制是否捕获视口外内容。"""
    _require_supported()
    _cancelled(cancel_event, tab_id)
    if not path or not str(path).strip():
        raise BrowserAutomationError("BAD_PATH", f"截图路径为空 (tab={tab_id})")
    _ms(timeout)
    result = call_cdp(
        tab_id,
        "Page.captureScreenshot",
        {"format": "png", "captureBeyondViewport": bool(full_page)},
        timeout=timeout,
        cancel_event=cancel_event,
    )
    _cancelled(cancel_event, tab_id)
    data = result.get("data") if isinstance(result, dict) else None
    if not data:
        raise BrowserAutomationError(
            "SCREENSHOT_FAILED", f"截图数据为空 (tab={tab_id})"
        )
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(base64.b64decode(data))
    return {"path": str(target)}
