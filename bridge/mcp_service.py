"""浏览器控制 MCP：把内置 WebView2 自动化能力以 MCP 工具形式暴露给外部 AI 模型。

传输：HTTP JSON-RPC 2.0（bridge/server.py 的 POST /api/mcp，复用 token 鉴权）。
支持方法：initialize / notifications/initialized / ping / tools/list / tools/call。

会话选择：
  - 工具参数传 tab_id 时精确操作该标签（可经 browser_list_tabs 查询标签）；
  - 省略时一律使用专属隐藏会话 mcp::default，不触碰任何用户可见标签
    （防止外部调用误接管用户手动打开的页面）。

所有工具复用 bridge.browser_automation，错误以 MCP `isError: true` 返回，
消息中保留原错误码，便于 AI 客户端纠正参数。
"""
from __future__ import annotations

import json
import sys
import time
import uuid
from pathlib import Path
from typing import Any, Callable

_PROTOCOL_VERSION = "2024-11-05"
_SERVER_NAME = "daybreak-browser"
_SERVER_VERSION = "1.0.0"
_DEFAULT_TAB = "mcp::default"
_MAX_SCREENSHOT_NAME = 80

if getattr(sys, "frozen", False):
    _PROJECT_ROOT = Path(sys.executable).resolve().parent
else:
    _PROJECT_ROOT = Path(__file__).resolve().parent.parent


def set_root(root) -> None:
    """覆写项目根（测试用临时目录）。"""
    global _PROJECT_ROOT
    _PROJECT_ROOT = Path(root)


def _browser():
    """延迟导入：非 Windows 环境导入 browser_automation 也不应影响 MCP 其余方法。"""
    from . import browser_automation

    return browser_automation


def _native():
    from . import native_browser

    return native_browser


def _str_arg(args: dict, key: str, default: str = "") -> str:
    value = args.get(key, default)
    return value if isinstance(value, str) else str(value or "")


def _required(args: dict, key: str) -> str:
    value = _str_arg(args, key).strip()
    if not value:
        raise ValueError(f"缺少必填参数 {key}")
    return value


def _timeout(args: dict, default: float = 30.0) -> float:
    raw = args.get("timeout", default)
    try:
        value = float(raw)
    except (TypeError, ValueError):
        value = default
    return value if value > 0 else default


def _tab_id(args: dict) -> str:
    """目标标签：显式 tab_id 优先；省略时恒用专属隐藏会话 mcp::default。

    不再回退到当前可见标签（native_browser.active_tab_id）——那是用户可能
    正在手动浏览的页面，外部调用接管它会覆盖/丢失用户网页。要操作指定
    标签，调用方先 browser_list_tabs 取 tab_id 再显式传入。
    """
    return _str_arg(args, "tab_id").strip() or _DEFAULT_TAB


def _tool_open(args: dict) -> dict:
    url = _required(args, "url")
    tab_id = _tab_id(args)
    ba = _browser()
    # preserve_visible：已有会话（尤其是用户正在看的标签）不重置为隐藏
    info = ba.navigate(tab_id, url, timeout=_timeout(args), preserve_visible=True)
    if not isinstance(info, dict):
        info = {}
    return {"tab_id": tab_id, "url": str(info.get("url") or url), "title": str(info.get("title") or "")}


def _tool_state(args: dict) -> dict:
    tab_id = _tab_id(args)
    nb = _native()
    if not nb.has_session(tab_id):
        return {"tab_id": tab_id, "url": "", "title": "", "exists": False}
    info = _browser().get_page_info(tab_id)
    if not isinstance(info, dict):
        info = {}
    return {
        "tab_id": tab_id,
        "url": str(info.get("url") or ""),
        "title": str(info.get("title") or ""),
        "exists": True,
    }


def _tool_list_tabs(_args: dict) -> dict:
    try:
        tabs = _native().list_sessions()
    except Exception:  # noqa: BLE001 —— 非 Windows/未就绪统一返回空表
        tabs = []
    return {"tabs": tabs}


def _tool_wait(args: dict) -> dict:
    selector = _required(args, "selector")
    visible = args.get("visible")
    visible = True if visible is None else bool(visible)
    return _browser().wait_element(
        _tab_id(args), selector, timeout=_timeout(args), visible=visible)


def _tool_click(args: dict) -> dict:
    selector = _required(args, "selector")
    return _browser().click(
        _tab_id(args), selector, use_cdp=bool(args.get("use_cdp", False)),
        timeout=_timeout(args))


def _tool_input(args: dict) -> dict:
    selector = _required(args, "selector")
    text = _str_arg(args, "text")
    return _browser().type_text(_tab_id(args), selector, text, timeout=_timeout(args))


def _tool_extract(args: dict) -> dict:
    selector = _required(args, "selector")
    mode = _str_arg(args, "mode", "text").strip().lower() or "text"
    attr = _str_arg(args, "attr")
    return _browser().extract(_tab_id(args), selector, mode=mode, attr=attr,
                              timeout=_timeout(args))


def _tool_js(args: dict) -> dict:
    script = _required(args, "script")
    return {"result": _browser().eval_js(_tab_id(args), script, timeout=_timeout(args))}


def _tool_screenshot(args: dict) -> dict:
    directory = _PROJECT_ROOT / "data" / "mcp" / "screenshots"
    directory.mkdir(parents=True, exist_ok=True)
    name = f"{time.strftime('%Y%m%d-%H%M%S')}-{uuid.uuid4().hex[:6]}.png"
    target = directory / name[:_MAX_SCREENSHOT_NAME]
    tab_id = _tab_id(args)
    _browser().screenshot(
        tab_id, str(target), timeout=_timeout(args),
        full_page=bool(args.get("full_page", False)))
    return {"tab_id": tab_id, "path": str(target), "filename": name}


_TOOLS: list[dict] = [
    {
        "name": "browser_open",
        "description": "在内置浏览器中打开网址并等待页面加载完成；省略 tab_id 时操作专属隐藏会话 mcp::default，不影响用户可见标签。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "url": {"type": "string", "description": "要打开的网址（http/https）"},
                "tab_id": {"type": "string", "description": "浏览器标签标识；省略则使用专属会话 mcp::default，要操作指定标签请经 browser_list_tabs 取 tab_id 后显式传入"},
                "timeout": {"type": "number", "description": "加载超时秒数，默认 30"},
            },
            "required": ["url"],
        },
    },
    {
        "name": "browser_state",
        "description": "读取内置浏览器当前页面的 URL 与标题。",
        "inputSchema": {
            "type": "object",
            "properties": {"tab_id": {"type": "string", "description": "浏览器标签标识；省略则使用专属会话 mcp::default"}},
        },
    },
    {
        "name": "browser_list_tabs",
        "description": "列出当前已创建的内置浏览器标签（tab_id / url / 是否可见）。",
        "inputSchema": {"type": "object", "properties": {}},
    },
    {
        "name": "browser_wait",
        "description": "等待 CSS 选择器命中的元素出现（可选要求可见）。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "selector": {"type": "string", "description": "CSS 选择器"},
                "visible": {"type": "boolean", "description": "是否要求元素可见，默认 true"},
                "timeout": {"type": "number", "description": "超时秒数，默认 30"},
                "tab_id": {"type": "string", "description": "浏览器标签标识；省略则使用专属会话 mcp::default"},
            },
            "required": ["selector"],
        },
    },
    {
        "name": "browser_click",
        "description": "点击 CSS 选择器命中的元素；use_cdp=true 时发送真实鼠标事件。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "selector": {"type": "string", "description": "CSS 选择器"},
                "use_cdp": {"type": "boolean", "description": "是否使用 CDP 真实鼠标点击，默认 false"},
                "timeout": {"type": "number"},
                "tab_id": {"type": "string", "description": "浏览器标签标识；省略则使用专属会话 mcp::default"},
            },
            "required": ["selector"],
        },
    },
    {
        "name": "browser_input",
        "description": "聚焦输入框、清空后输入文本。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "selector": {"type": "string", "description": "CSS 选择器"},
                "text": {"type": "string", "description": "要输入的文本"},
                "timeout": {"type": "number"},
                "tab_id": {"type": "string", "description": "浏览器标签标识；省略则使用专属会话 mcp::default"},
            },
            "required": ["selector", "text"],
        },
    },
    {
        "name": "browser_extract",
        "description": "提取元素文本 / 属性 / 内部 HTML。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "selector": {"type": "string", "description": "CSS 选择器"},
                "mode": {"type": "string", "enum": ["text", "attr", "html"], "description": "提取方式，默认 text"},
                "attr": {"type": "string", "description": "mode=attr 时的属性名"},
                "timeout": {"type": "number"},
                "tab_id": {"type": "string", "description": "浏览器标签标识；省略则使用专属会话 mcp::default"},
            },
            "required": ["selector"],
        },
    },
    {
        "name": "browser_js",
        "description": "在页面主框架执行 JavaScript 并返回结果。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "script": {"type": "string", "description": "要执行的 JS 脚本"},
                "timeout": {"type": "number"},
                "tab_id": {"type": "string", "description": "浏览器标签标识；省略则使用专属会话 mcp::default"},
            },
            "required": ["script"],
        },
    },
    {
        "name": "browser_screenshot",
        "description": "截取当前页面并保存到 data/mcp/screenshots/，返回文件路径。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "full_page": {"type": "boolean", "description": "是否截取整页，默认 false"},
                "timeout": {"type": "number"},
                "tab_id": {"type": "string", "description": "浏览器标签标识；省略则使用专属会话 mcp::default"},
            },
        },
    },
]

_HANDLERS: dict[str, Callable[[dict], dict]] = {
    "browser_open": _tool_open,
    "browser_state": _tool_state,
    "browser_list_tabs": _tool_list_tabs,
    "browser_wait": _tool_wait,
    "browser_click": _tool_click,
    "browser_input": _tool_input,
    "browser_extract": _tool_extract,
    "browser_js": _tool_js,
    "browser_screenshot": _tool_screenshot,
}


def tool_names() -> list[str]:
    return [t["name"] for t in _TOOLS]


def server_info() -> dict:
    return {
        "name": _SERVER_NAME,
        "version": _SERVER_VERSION,
        "protocolVersion": _PROTOCOL_VERSION,
        "tool_count": len(_TOOLS),
        "tools": tool_names(),
    }


def _error(msg_id: Any, code: int, message: str) -> dict:
    return {"jsonrpc": "2.0", "id": msg_id, "error": {"code": code, "message": message}}


def _result(msg_id: Any, result: Any) -> dict:
    return {"jsonrpc": "2.0", "id": msg_id, "result": result}


def _call_tool(params: dict) -> dict:
    name = str(params.get("name") or "")
    args = params.get("arguments")
    if not isinstance(args, dict):
        args = {}
    handler = _HANDLERS.get(name)
    if handler is None:
        return {
            "content": [{"type": "text", "text": f"未知工具：{name or '(空)'}"}],
            "isError": True,
        }
    try:
        value = handler(args)
        text = json.dumps(value, ensure_ascii=False, default=str)
        return {"content": [{"type": "text", "text": text}], "isError": False}
    except Exception as e:  # noqa: BLE001 —— MCP 约定：工具错误放在 result.isError
        code = str(getattr(e, "code", "") or "")
        message = str(getattr(e, "message", "") or e)
        text = f"{code}: {message}" if code else message
        return {"content": [{"type": "text", "text": text}], "isError": True}


def handle_message(msg: Any) -> dict | None:
    """处理一条 JSON-RPC 消息；通知类消息返回 None（HTTP 层回 202）。"""
    if not isinstance(msg, dict):
        return _error(None, -32600, "Invalid Request")
    has_id = "id" in msg
    msg_id = msg.get("id")
    method = msg.get("method")
    if not isinstance(method, str) or not method:
        if not has_id:
            return None
        return _error(msg_id, -32600, "Invalid Request")
    if not has_id:
        return None  # notifications/initialized 等通知无需响应
    if method == "initialize":
        return _result(msg_id, {
            "protocolVersion": _PROTOCOL_VERSION,
            "capabilities": {"tools": {"listChanged": False}},
            "serverInfo": {"name": _SERVER_NAME, "version": _SERVER_VERSION},
        })
    if method == "ping":
        return _result(msg_id, {})
    if method == "tools/list":
        return _result(msg_id, {"tools": _TOOLS})
    if method == "tools/call":
        params = msg.get("params")
        if not isinstance(params, dict):
            return _error(msg_id, -32602, "params 必须是对象")
        return _result(msg_id, _call_tool(params))
    if method == "notifications/initialized":
        return _result(msg_id, {})
    return _error(msg_id, -32601, f"Method not found: {method}")
