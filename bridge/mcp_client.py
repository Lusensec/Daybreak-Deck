"""外部 MCP Client：连接用户配置的 MCP 服务并调用其工具。

传输支持：
  - stdio：启动本地子进程，按行收发 JSON-RPC 2.0（适合 npx / uvx / 本地可执行文件）；
  - http：Streamable HTTP，POST JSON-RPC，兼容 JSON 与 text/event-stream 响应。

配置存储：config/mcp_servers.json（本机配置，原子写，不进入工作流数据）：
  {
    "servers": [
      {"id": "fs", "name": "文件系统", "transport": "stdio",
       "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "D:/docs"],
       "env": {}, "timeout": 60},
      {"id": "remote", "name": "远程服务", "transport": "http",
       "url": "https://example.com/mcp", "headers": {}, "timeout": 60}
    ]
  }

生命周期：Agent 运行时按需创建连接，同一运行内复用，结束后统一关闭。
"""
from __future__ import annotations

import json
import os
import queue
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

_PROTOCOL_VERSION = "2024-11-05"
_CLIENT_NAME = "daybreak-deck"
_CLIENT_VERSION = "1.0.0"
_DEFAULT_TIMEOUT = 60.0
_MAX_TIMEOUT = 600.0
_MAX_MSG_CHARS = 4 * 1024 * 1024
_MAX_STDERR_CHARS = 2000
_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")

_PROJECT_ROOT = Path(__file__).resolve().parent.parent
_CONFIG_PATH = _PROJECT_ROOT / "config" / "mcp_servers.json"
_write_guard = threading.Lock()


class McpError(Exception):
    """MCP 连接或调用错误：code 供上层转成 AgentError。"""

    def __init__(self, code: str, message: str = ""):
        self.code = code
        self.message = message
        super().__init__(f"{code}: {message}")


def set_root(root) -> None:
    """覆写项目根（测试用临时目录）。"""
    global _PROJECT_ROOT, _CONFIG_PATH
    _PROJECT_ROOT = Path(root)
    _CONFIG_PATH = _PROJECT_ROOT / "config" / "mcp_servers.json"


def config_path() -> Path:
    return _CONFIG_PATH


# ============================ 配置 CRUD ============================

def _atomic_write(obj) -> None:
    _CONFIG_PATH.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=str(_CONFIG_PATH.parent), prefix=".mcp_")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(obj, f, ensure_ascii=False, indent=4)
        os.replace(tmp, _CONFIG_PATH)
    except Exception:
        if os.path.exists(tmp):
            os.remove(tmp)
        raise


def _raw_servers() -> list:
    try:
        data = json.loads(_CONFIG_PATH.read_text(encoding="utf-8"))
    except (FileNotFoundError, json.JSONDecodeError, OSError):
        return []
    if isinstance(data, dict):
        data = data.get("servers")
    if not isinstance(data, list):
        return []
    return [item for item in data if isinstance(item, dict)]


def _str(value, default: str = "") -> str:
    return str(value).strip() if value is not None else default


def _str_map(value) -> dict:
    if not isinstance(value, dict):
        return {}
    out: dict = {}
    for key, item in value.items():
        name = _str(key)
        if name:
            out[name] = str(item if item is not None else "")
    return out


def _str_list(value) -> list:
    if isinstance(value, str):
        value = [value]
    if not isinstance(value, list):
        return []
    return [str(item) for item in value if str(item or "").strip()]


def _tool_defaults(value) -> dict:
    """工具默认参数：{工具名: {参数名: 值}}，空值视为未配置。"""
    if not isinstance(value, dict):
        return {}
    out: dict = {}
    for key, args in value.items():
        name = _str(key)
        if not name or not isinstance(args, dict):
            continue
        clean = {str(k): v for k, v in args.items()
                 if _str(k) and v not in (None, "")}
        if clean:
            out[name] = clean
    return out


def _clamp_timeout(value) -> float:
    if value in (None, ""):
        return _DEFAULT_TIMEOUT
    try:
        number = float(value)
    except (TypeError, ValueError):
        return _DEFAULT_TIMEOUT
    return max(1.0, min(_MAX_TIMEOUT, number))


def _validate(patch: dict) -> dict:
    if not isinstance(patch, dict):
        raise McpError("MCP_INVALID", "MCP 服务配置必须是对象")
    sid = _str(patch.get("id"))
    if not _ID_RE.match(sid):
        raise McpError("MCP_BAD_ID", f"非法服务 ID：{sid!r}（字母/数字/下划线/短横线）")
    name = _str(patch.get("name")) or sid
    transport = _str(patch.get("transport")).lower() or "stdio"
    if transport not in ("stdio", "http"):
        raise McpError("MCP_INVALID", "transport 必须是 stdio 或 http")
    server = {
        "id": sid,
        "name": name,
        "transport": transport,
        "timeout": _clamp_timeout(patch.get("timeout")),
        "description": _str(patch.get("description")),
        "tool_defaults": _tool_defaults(patch.get("tool_defaults")),
    }
    if transport == "stdio":
        command = _str(patch.get("command"))
        if not command:
            raise McpError("MCP_INVALID", "stdio 服务需要填写启动命令")
        server["command"] = command
        server["args"] = _str_list(patch.get("args"))
        server["env"] = _str_map(patch.get("env"))
    else:
        url = _str(patch.get("url"))
        if not url.lower().startswith(("http://", "https://")):
            raise McpError("MCP_INVALID", "http 服务地址必须以 http:// 或 https:// 开头")
        server["url"] = url
        server["headers"] = _str_map(patch.get("headers"))
    return server


def list_servers() -> list:
    """返回全部 MCP 服务配置（按名称排序）。"""
    servers = [_validate(item) for item in _raw_servers() if _ID_RE.match(_str(item.get("id")))]
    servers.sort(key=lambda item: item["name"].lower())
    return servers


def get_server(server_id) -> dict:
    key = _str(server_id)
    for item in list_servers():
        if item["id"] == key:
            return item
    raise McpError("MCP_NOT_FOUND", f"MCP 服务不存在：{server_id}")


def save_server(patch: dict) -> dict:
    """新增或更新一个服务（同 ID 覆盖）；返回保存后的配置。"""
    server = _validate(patch)
    with _write_guard:
        servers = list_servers()
        replaced = False
        for index, item in enumerate(servers):
            if item["id"] == server["id"]:
                servers[index] = server
                replaced = True
                break
        if not replaced:
            servers.append(server)
        servers.sort(key=lambda item: item["name"].lower())
        _atomic_write({"servers": servers})
    return server


def set_tool_defaults(server_id, tool_name, values) -> dict:
    """保存单个 MCP 工具的参数默认值；空值会移除对应键。"""
    server = get_server(server_id)
    defaults = dict(server.get("tool_defaults") or {})
    clean = {str(k): v for k, v in (values or {}).items()
             if str(k or "").strip() and v not in (None, "")}
    name = _str(tool_name)
    if clean:
        defaults[name] = clean
    else:
        defaults.pop(name, None)
    server["tool_defaults"] = defaults
    return save_server(server)


def delete_server(server_id) -> dict:
    key = _str(server_id)
    with _write_guard:
        servers = [item for item in list_servers() if item["id"] != key]
        _atomic_write({"servers": servers})
    return {"ok": True}


# ============================ stdio 传输 ============================

def _fallback_path_dirs() -> list:
    """兜底 PATH 目录：注册表（机器 + 用户）与常见安装位置现读现拼。

    桥接进程的 PATH 在启动时固定；用户之后安装 Node.js / 更新 PATH 后，
    旧进程仍找不到 npx 等命令。Windows 注册表中的机器/用户 PATH 是当前值，
    据此补查一次，避免误判「命令不存在」。"""
    if os.name != "nt":
        return []
    import winreg
    dirs: list = []
    try:
        with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE,
                            r"SYSTEM\CurrentControlSet\Control\Environment") as k:
            val, _ = winreg.QueryValueEx(k, "Path")
            dirs.extend(str(val).split(os.pathsep))
    except OSError:
        pass
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, "Environment") as k:
            val, _ = winreg.QueryValueEx(k, "Path")
            dirs.extend(str(val).split(os.pathsep))
    except OSError:
        pass
    local = os.environ.get("LOCALAPPDATA") or ""
    appdata = os.environ.get("APPDATA") or ""
    dirs += [
        r"C:\Program Files\nodejs",
        os.path.join(local, "Programs", "npm") if local else "",
        os.path.join(appdata, "npm") if appdata else "",
        os.path.join(local, "pnpm") if local else "",
    ]
    seen: set = set()
    out: list = []
    for d in dirs:
        d = d.strip()
        if d and d.lower() not in seen:
            seen.add(d.lower())
            out.append(d)
    return out


def _build_command(command: str, args: list) -> list:
    """解析命令；Windows 下 .cmd/.bat（如 npx.cmd）需要经 cmd /c 启动。"""
    raw = str(command or "").strip()
    if not raw:
        raise McpError("MCP_INVALID", "stdio 服务缺少启动命令")
    # 进程环境 PATH 可能过期（应用启动早于 Node 安装 / PATH 更新）：
    # 找不到时依次尝试用户配置路径 → 注册表新鲜 PATH + 常见安装位置
    resolved = shutil.which(raw)
    if not resolved:
        from . import settings_service
        user_paths = settings_service.get_all().get("command_env_paths", [])
        if user_paths:
            resolved = shutil.which(raw, path=os.pathsep.join(user_paths))
    if not resolved:
        fallback = os.pathsep.join(_fallback_path_dirs())
        if fallback:
            resolved = shutil.which(raw, path=fallback)
    resolved = resolved or raw
    if os.name == "nt":
        suffix = Path(resolved).suffix.lower()
        if suffix in (".cmd", ".bat"):
            return ["cmd", "/c", resolved, *args]
    if resolved.lower().endswith((".cmd", ".bat")):
        return ["cmd", "/c", resolved, *args]
    return [resolved, *args]


class _StdioTransport:
    def __init__(self, server: dict, timeout: float):
        self.server = server
        self.timeout = timeout
        self.proc = None
        self._queue: queue.Queue = queue.Queue()
        self._write_lock = threading.Lock()
        self._stderr = ""
        self._reader = None
        self._err_reader = None

    def start(self) -> None:
        if self.proc is not None:
            return
        cmd = _build_command(self.server.get("command"), self.server.get("args") or [])
        env = os.environ.copy()
        # 将用户配置的命令搜索路径追加到 PATH，使子进程也能找到相关工具
        from . import settings_service
        user_paths = settings_service.get_all().get("command_env_paths", [])
        if user_paths:
            env["PATH"] = os.pathsep.join(user_paths + [env.get("PATH", "")])
        env.update({str(k): str(v) for k, v in (self.server.get("env") or {}).items()})
        env["PYTHONIOENCODING"] = "utf-8"
        env["PYTHONUTF8"] = "1"
        try:
            self.proc = subprocess.Popen(
                cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                text=True, encoding="utf-8", errors="replace", bufsize=1,
                env=env,
                # Windows 下禁止为子进程分配控制台窗口（避免 stdio MCP 服务弹出黑框）
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                shell=False)
        except OSError as e:
            extra = ""
            if "WinError 2" in str(e) or "ENOENT" in str(e):
                extra = "；命令未找到，请安装 Node.js（含 npx）或改用命令的绝对路径"
            raise McpError("MCP_CONNECT_FAILED", f"启动 MCP 服务失败：{e}{extra}") from None
        self._reader = threading.Thread(target=self._read_stdout, daemon=True)
        self._reader.start()
        self._err_reader = threading.Thread(target=self._read_stderr, daemon=True)
        self._err_reader.start()

    def _read_stdout(self) -> None:
        proc = self.proc
        if proc is None or proc.stdout is None:
            return
        while True:
            try:
                line = proc.stdout.readline()
            except (OSError, ValueError):
                break
            if not line:
                break
            text = line.strip()
            if not text:
                continue
            try:
                message = json.loads(text)
            except json.JSONDecodeError:
                continue
            if isinstance(message, dict):
                if "id" in message and ("result" in message or "error" in message):
                    self._queue.put(message)
                elif "id" in message and isinstance(message.get("method"), str):
                    # 服务端反向请求：首期统一回复 Method not found，避免阻塞
                    self._write({
                        "jsonrpc": "2.0", "id": message["id"],
                        "error": {"code": -32601, "message": "Method not found"},
                    })
        self._queue.put(None)

    def _read_stderr(self) -> None:
        proc = self.proc
        if proc is None or proc.stderr is None:
            return
        while True:
            try:
                line = proc.stderr.readline()
            except (OSError, ValueError):
                break
            if not line:
                break
            self._stderr = (self._stderr + line)[-_MAX_STDERR_CHARS:]

    def _write(self, message: dict) -> None:
        proc = self.proc
        if proc is None or proc.stdin is None:
            raise McpError("MCP_CONNECT_FAILED", "MCP 服务未启动")
        payload = json.dumps(message, ensure_ascii=False) + "\n"
        with self._write_lock:
            try:
                proc.stdin.write(payload)
                proc.stdin.flush()
            except (BrokenPipeError, OSError, ValueError) as e:
                raise McpError("MCP_CONNECT_FAILED", f"MCP 服务连接已断开：{e}") from None

    def request(self, method: str, params: dict, msg_id: int, timeout: float) -> dict:
        self.start()
        self._write({"jsonrpc": "2.0", "id": msg_id, "method": method, "params": params})
        deadline = time.monotonic() + timeout
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise McpError("MCP_TIMEOUT", f"MCP 请求超时：{method}")
            try:
                message = self._queue.get(timeout=remaining)
            except queue.Empty:
                raise McpError("MCP_TIMEOUT", f"MCP 请求超时：{method}") from None
            if message is None:
                detail = (self._stderr or "").strip()
                raise McpError("MCP_CONNECT_FAILED",
                               f"MCP 服务已退出：{detail or '无输出'}")
            if message.get("id") == msg_id:
                return message

    def notify(self, method: str, params: dict) -> None:
        self.start()
        self._write({"jsonrpc": "2.0", "method": method, "params": params})

    def close(self) -> None:
        proc = self.proc
        self.proc = None
        if proc is None:
            return
        try:
            if proc.stdin:
                proc.stdin.close()
        except (OSError, ValueError):
            pass
        try:
            proc.terminate()
            proc.wait(timeout=3)
        except (OSError, subprocess.TimeoutExpired):
            try:
                proc.kill()
            except OSError:
                pass


# ============================ HTTP 传输 ============================

class _HttpTransport:
    def __init__(self, server: dict, timeout: float):
        self.server = server
        self.timeout = timeout
        self.session_id = ""
        self._initialized = False

    def _headers(self) -> dict:
        headers = {"Content-Type": "application/json",
                   "Accept": "application/json, text/event-stream"}
        headers.update({str(k): str(v) for k, v in (self.server.get("headers") or {}).items()})
        if self.session_id:
            headers["Mcp-Session-Id"] = self.session_id
        return headers

    def _post(self, payload: dict, timeout: float, expect_response: bool):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        req = urllib.request.Request(
            self.server["url"], data=body, headers=self._headers(), method="POST")
        try:
            resp = urllib.request.urlopen(req, timeout=timeout)
        except urllib.error.HTTPError as e:
            detail = e.read().decode("utf-8", errors="replace")[:400]
            hint = ""
            if e.code in (401, 403):
                hint = "（鉴权失败：请检查请求头/API Key 是否正确，且已随配置保存）"
            raise McpError("MCP_HTTP_FAILED", f"MCP 服务返回 {e.code}：{detail}{hint}") from None
        except (urllib.error.URLError, OSError) as e:
            raise McpError("MCP_CONNECT_FAILED", f"连接 MCP 服务失败：{e}") from None
        try:
            session = resp.headers.get("Mcp-Session-Id")
            if session:
                self.session_id = session
            if not expect_response:
                return None
            content_type = (resp.headers.get("Content-Type") or "").lower()
            if "text/event-stream" in content_type:
                return _read_sse_response(resp, payload.get("id"), timeout)
            raw = resp.read().decode("utf-8", errors="replace")
            if not raw.strip():
                return None
            try:
                data = json.loads(raw)
            except json.JSONDecodeError:
                raise McpError("MCP_BAD_RESPONSE",
                               f"MCP 服务返回的不是 JSON：{raw[:300]}") from None
            if isinstance(data, list):
                for item in data:
                    if isinstance(item, dict) and item.get("id") == payload.get("id"):
                        return item
                return None
            return data if isinstance(data, dict) else None
        finally:
            try:
                resp.close()
            except Exception:  # noqa: BLE001
                pass

    def request(self, method: str, params: dict, msg_id: int, timeout: float) -> dict:
        message = self._post({"jsonrpc": "2.0", "id": msg_id, "method": method,
                              "params": params}, timeout, True)
        if not isinstance(message, dict):
            raise McpError("MCP_BAD_RESPONSE", f"MCP 未返回响应：{method}")
        if message.get("id") not in (None, msg_id):
            raise McpError("MCP_BAD_RESPONSE", f"MCP 响应 ID 不匹配：{method}")
        return message

    def notify(self, method: str, params: dict) -> None:
        self._post({"jsonrpc": "2.0", "method": method, "params": params},
                   self.timeout, False)

    def close(self) -> None:
        self.session_id = ""
        self._initialized = False


def _read_sse_response(resp, msg_id, timeout: float):
    """读取 SSE 流，返回与 msg_id 匹配的第一条 JSON-RPC 响应。"""
    deadline = time.monotonic() + timeout
    data_lines: list = []
    while time.monotonic() < deadline:
        line = resp.readline()
        if not line:
            break
        text = line.decode("utf-8", errors="replace").rstrip("\r\n")
        if not text:
            if not data_lines:
                continue
            raw = "\n".join(data_lines)
            data_lines = []
            try:
                message = json.loads(raw)
            except json.JSONDecodeError:
                continue
            if isinstance(message, dict) and message.get("id") == msg_id:
                return message
            continue
        if text.startswith(":"):
            continue
        if text.startswith("data:"):
            data_lines.append(text[5:].lstrip())
    raise McpError("MCP_TIMEOUT", "等待 MCP 流式响应超时")


# ============================ 客户端 ============================

class McpClient:
    """一个 MCP 服务连接：initialize → tools/list → tools/call。"""

    def __init__(self, server: dict, timeout: float | None = None):
        self.server = server
        self.timeout = _clamp_timeout(
            timeout if timeout is not None else server.get("timeout"))
        transport = str(server.get("transport") or "stdio").lower()
        if transport == "stdio":
            self._transport = _StdioTransport(server, self.timeout)
        elif transport == "http":
            self._transport = _HttpTransport(server, self.timeout)
        else:
            raise McpError("MCP_INVALID", f"不支持的传输方式：{transport}")
        self._next_id = 1

    def _request(self, method: str, params: dict, timeout: float) -> dict:
        msg_id = self._next_id
        self._next_id += 1
        message = self._transport.request(method, params, msg_id, timeout)
        if "error" in message:
            error = message.get("error") if isinstance(message.get("error"), dict) else {}
            code = error.get("code")
            text = str(error.get("message") or "")
            raise McpError("MCP_RPC_ERROR",
                           f"MCP {method} 失败（{code}）：{text}")
        result = message.get("result")
        return result if isinstance(result, dict) else {"value": result}

    def connect(self) -> dict:
        """初始化握手；重复调用直接返回缓存结果。"""
        if getattr(self, "_initialized", False):
            return self._init_result
        result = self._request("initialize", {
            "protocolVersion": _PROTOCOL_VERSION,
            "capabilities": {},
            "clientInfo": {"name": _CLIENT_NAME, "version": _CLIENT_VERSION},
        }, self.timeout)
        try:
            self._transport.notify("notifications/initialized", {})
        except McpError:
            # 部分服务不要求该通知，忽略失败
            pass
        self._init_result = result
        self._initialized = True
        return result

    def list_tools(self, timeout: float | None = None) -> list:
        self.connect()
        result = self._request("tools/list", {}, timeout or self.timeout)
        tools = result.get("tools") if isinstance(result, dict) else None
        return [item for item in tools if isinstance(item, dict)] if isinstance(tools, list) else []

    def call_tool(self, name: str, arguments: dict, timeout: float | None = None) -> dict:
        self.connect()
        return self._request("tools/call", {
            "name": str(name or ""),
            "arguments": arguments if isinstance(arguments, dict) else {},
        }, timeout or self.timeout)

    def close(self) -> None:
        self._transport.close()


def open_client(server_id, timeout: float | None = None) -> McpClient:
    """按服务 ID 创建客户端（尚未握手，首次调用时自动连接）。"""
    return McpClient(get_server(server_id), timeout=timeout)


def test_server(server_id, timeout: float | None = None) -> dict:
    """连接服务并列出工具，供前端“测试连接”使用。"""
    client = open_client(server_id, timeout=timeout)
    try:
        tools = client.list_tools(timeout=timeout or client.timeout)
    finally:
        client.close()
    return {
        "server_id": str(server_id),
        "tools": tool_summaries(tools),
        "count": len(tools),
    }


def test_config(server, timeout: float | None = None) -> dict:
    """按“未保存的表单配置”直接连接测试（不写入 mcp_servers.json）。

    前端编辑中的请求头/密钥此时尚未落盘，若按服务 ID 测试会用到旧配置，
    出现「明明填了 Authorization 仍 401」的误判。
    """
    config = dict(server or {})
    if not _ID_RE.match(_str(config.get("id"))):
        # 测试不落盘：ID 仅用于构造配置，缺省时给临时值
        config["id"] = "test"
    config = _validate(config)
    client = McpClient(config, timeout=timeout)
    try:
        tools = client.list_tools(timeout=timeout or client.timeout)
    finally:
        client.close()
    return {
        "server_id": config["id"],
        "tools": tool_summaries(tools),
        "count": len(tools),
    }


def tool_summaries(tools: list) -> list:
    """把 MCP tools/list 结果压缩为前端需要的字段。"""
    out = []
    for item in tools:
        if not isinstance(item, dict):
            continue
        name = str(item.get("name") or "").strip()
        if not name:
            continue
        schema = item.get("inputSchema")
        out.append({
            "name": name,
            "description": str(item.get("description") or ""),
            "input_schema": schema if isinstance(schema, dict) else {"type": "object"},
        })
    out.sort(key=lambda x: x["name"])
    return out
