"""Daybreak Deck —— 内置桥接服务（v2.1.4：stdlib HTTP + SSE，不再依赖 FastAPI/uvicorn/WebSocket）。

为什么换掉 FastAPI + uvicorn + websockets：
  功能面瘦身后（v2.1.3 删掉 5 个面板）桥接只剩 ~39 条本机命令，仍是「单进程、单客户端、
  127.0.0.1、请求-响应 + 少量事件推送」的极简模型。为这点负载常驻一整套 ASGI 栈代价过高：
  fastapi/starlette/pydantic(+core)/uvicorn/websockets/anyio/watchfiles/httptools/h11/click
  在安装包内合计约 12–14MB，且启动时多出 uvicorn 初始化 + 端口就绪轮询。
  改用标准库后：零第三方依赖、冷启动更快、体积直接省下这一整块。

协议（保持与旧 WS 一致的信封，前端几乎零改动）：
  POST /api/rpc        {"id","type","payload"}  → {"v":1,"id","type":"ack|err","payload":{...}}
  GET  /api/events     SSE 长连接，每帧 "data: {<事件信封>}\\n\\n"（含心跳注释行保活）
  GET  /api/token      仅回环来源可取 token（本地桌面应用，供前端 X-Bridge-Token 使用）
  POST /api/lan/login  {"code": "<局域网访问口令>"} → {"token": "..."}；局域网设备换 token 用
  GET  /api/ping       自检
  GET  /*              web/dist 静态资源 + SPA 兜底（未知路径回 index.html 交给 react-router）

局域网访问（network_share 开启、监听 0.0.0.0 时）：
  非回环来源拿不到 token —— /api/token 直接 401，必须先 POST /api/lan/login 带口令。
  口令存 config/bridge_secrets.json（lan_access_code），由设置页生成/展示；
  回环来源（127.0.0.1 / ::1）不受影响，仍是「打开即用」的零摩擦路径。

线程模型：
  ThreadingHTTPServer（每请求一线程，daemon_threads）
    ├─ /api/rpc → BridgeBus.call()：run_coroutine_threadsafe 到常驻 asyncio loop 线程，
    │             同步等待结果（handler 内部 IO 走 asyncio.to_thread，不占 loop）
    └─ /api/events → 每连接一个 queue.Queue，broadcast() 只做 put_nowait（不阻塞）
"""
from __future__ import annotations

import asyncio
import concurrent.futures
import ipaddress
import json
import logging
import queue
import re
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Callable, Dict, Optional
from urllib.parse import parse_qs, unquote, urlparse

MAX_BODY_BYTES = 8 * 1024 * 1024  # 请求体上限（工具网格/菜单树等大对象留足余量）
CALL_TIMEOUT_S = 600.0            # 单条命令兜底超时（前端另有自己的预算，这里只防线程永久挂住）
# 长耗时命令单独放宽：只为防线程永久挂住，必须大于「Agent 自身预算 + 审批等待」与前端等待上限，
# 否则桥接会先于前端切断，表现为对话跑到一半被中断
COMMAND_TIMEOUTS = {
    "agent.chat": 3600.0,
}
SSE_HEARTBEAT_S = 15.0            # SSE 心跳（防中间层/浏览器判定空闲断连）

_log = logging.getLogger("daybreak.bridge")

# 工具图标文件名白名单：uuid + 图片扩展名（只允许裸文件名，防目录穿越）
_ICON_NAME_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}\.(?:png|jpe?g|webp|gif|bmp|ico)$", re.IGNORECASE)

# 错误码（与旧 ws.py 保持一致，前端已有映射文案）
E_TOKEN_INVALID = "TOKEN_INVALID"
E_FRAME_TOO_LARGE = "FRAME_TOO_LARGE"
E_INTERNAL = "INTERNAL"
E_NOT_FOUND = "NOT_FOUND"
E_BUSY = "BRIDGE_BUSY"
E_TIMEOUT = "COMMAND_TIMEOUT"
# 局域网访问：非回环来源不得直接取 token，必须先经 /api/lan/login 换口令
E_LAN_LOGIN_REQUIRED = "LAN_LOGIN_REQUIRED"
E_LAN_CODE_INVALID = "LAN_CODE_INVALID"
E_LAN_THROTTLED = "LAN_THROTTLED"

# 局域网口令错误重试节流：同一来源连续失败达阈值后冷却，防口令爆破
_LAN_MAX_FAILS = 8
_LAN_FAIL_WINDOW_S = 300.0
_LAN_FAILS: Dict[str, list] = {}
_LAN_LOCK = threading.Lock()

# 浮动子窗口「拖动 bootstrap」内联脚本：float_service 创建的独立窗口加载的 SPA 在
# React 启动完成前（JS 冷启动 / 懒加载 chunk / 桥接 SSE 握手期）标题栏没有任何拖动
# 能力（FloatShell 的拖动逻辑挂在 React 组件上，float.move 还要等桥接上线），表现为
# 「加载中拖不动子窗口」。这里在 ?float=1 的 index.html 里注入一段不依赖 React 的
# 临时拖动条：顶部 38px（--top-row-h）透明热区，原生 fetch 走 /api/token + /api/rpc
# 发 float.drag_begin / float.move（逻辑与 FloatShell.onHeadPointerDown 同源：
# 同步兜底偏移首帧即动，后台校准覆盖），React 渲染出 .float-shell__head 后自动移除
# 交还既有前端拖动。注入失败不影响窗口本身（退化为加载完成后可拖）。
_FLOAT_DRAG_BOOTSTRAP = b"""<script>
(function () {
  try {
    var q = new URLSearchParams(location.search);
    if (q.get("float") !== "1" || !q.get("key")) return; // float windows only
    var key = q.get("key");
    var strip = null;
    var token = "";
    var HEAD_H = 38;
    function rpc(type, payload) {
      var c = new AbortController();
      var to = setTimeout(function () { c.abort(); }, 5000);
      return fetch("/api/rpc", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Bridge-Token": token },
        body: JSON.stringify({ v: 1, id: "fb" + Date.now() + Math.random().toString(36).slice(2, 8), type: type, payload: payload || {} }),
        signal: c.signal,
      })
        .then(function (r) { return r.json(); })
        .catch(function () { return null; })
        .finally(function () { clearTimeout(to); });
    }
    function ensureToken(cb) {
      if (token) { cb(); return; }
      fetch("/api/token", { cache: "no-store" })
        .then(function (r) { return r.json(); })
        .then(function (j) { token = (j && j.token) || ""; cb(); })
        .catch(function () { cb(); });
    }
    function onDown(e) {
      if (e.pointerType === "mouse" && e.button !== 0) return;
      if (e.target !== strip) return;
      var sx = e.screenX, sy = e.screenY, cx = e.clientX, cy = e.clientY;
      var offX = cx, offY = cy; // sync fallback offset (win origin ~= screenX-clientX); float.drag_begin calibrates later
      var latest = { x: sx, y: sy };
      var started = false, inFlight = 0, pending = null;
      try { strip.setPointerCapture(e.pointerId); } catch (_) { /* legacy */ }
      function flush() {
        if (!started || inFlight > 0 || !token) return;
        var p = pending; pending = null;
        if (!p) return;
        inFlight += 1;
        rpc("float.move", { key: key, x: Math.round(p.x - offX), y: Math.round(p.y - offY) })
          .then(function () { inFlight -= 1; if (pending) flush(); });
      }
      ensureToken(function () { /* warm up token before drag starts */ });
      var onMove = function (ev) {
        latest = { x: ev.screenX, y: ev.screenY };
        if (!started) {
          if (Math.hypot(latest.x - sx, latest.y - sy) < 3) return;
          started = true;
          pending = { x: latest.x, y: latest.y };
          ensureToken(function () {
            rpc("float.drag_begin", { key: key, sx: sx, sy: sy, ratio: cx / Math.max(1, window.innerWidth), title_h: cy })
              .then(function (m) {
                var rect = (m && m.payload) ? (m.payload.rect || m.payload) : null;
                var rx = Number(rect && rect.x), ry = Number(rect && rect.y);
                if (Number.isFinite(rx)) offX = sx - rx;
                if (Number.isFinite(ry)) offY = sy - ry;
                flush();
              });
            flush();
          });
          return;
        }
        pending = { x: latest.x, y: latest.y };
        requestAnimationFrame(flush);
      };
      var onUp = function (ev) {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
        try { strip.releasePointerCapture(ev.pointerId); } catch (_) { /* ignore */ }
        if (started) {
          pending = { x: ev.screenX, y: ev.screenY };
          flush(); // final frame: window lands exactly where the cursor was released
        }
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    }
    function mount() {
      // React head rendered AND FloatShell drag ready (fast RPC path wired) -> hand back
      // and drop the temp strip. Waiting for the ready flag avoids a dead zone where the
      // head exists but bridge SSE is not online yet (sendCommand would block on it).
      if (document.querySelector(".float-shell__head") && window.__floatDragReady) {
        if (strip) { strip.remove(); strip = null; }
        return;
      }
      if (!strip && document.body) {
        strip = document.createElement("div");
        strip.style.cssText = "position:fixed;top:0;left:0;right:0;height:" + HEAD_H + "px;z-index:2147483647;cursor:move;touch-action:none;";
        strip.addEventListener("pointerdown", onDown);
        document.body.appendChild(strip);
      }
      setTimeout(mount, 60);
    }
    mount();
  } catch (_) { /* bootstrap failed -> fall back to frontend drag after load */ }
})();
</script>
"""

# 高频/长事务窗口几何命令：不参与串行锁（顶栏拖拽 60fps 连发，排队会让拖动变卡；
# 浮动窗口创建/拖动会阻塞到用户松手，绝不能占住全局写锁）
UNTETHERED_COMMANDS = frozenset({
    "window.move", "window.get_rect", "window.maximize", "window.minimize",
    "window.set_background", "window.drag",
    "float.create", "float.move", "float.maximize", "float.drag_begin", "float.resize", "float.focus", "float.minimize",
    "browser.attach_float", "browser.set_float_rect",
    # 工作流运行只启动后台线程并立即返回，不能占住串行锁
    "workflow.run", "workflow.cancel", "workflow.status",
    # 暂停/恢复 RPC 必须在运行中立即生效（不排队等待全局写锁）
    "workflow.pause", "workflow.resume",
    # 工作流画布 Agent 对话可能持续数十秒，不能阻塞菜单/工作流保存
    # （画布语境现由 agent.chat 承载，见下行）
    "agent.chat",
    # 断点续跑（「继续」）与 agent.chat 同属长事务，不占串行锁
    "agent.chat.resume",
    # 审批 RPC 必须能在 agent.chat 等待用户确认时立即执行
    "agent.chat.approve",
    # 反问 RPC 必须能在 agent.chat 等待用户作答时立即执行
    "agent.ask_user.resolve",
    # 只读快命令：在途对话快照（读锁快照即返回），免全局写锁排队
    "agent.running.list",
    # 只读快命令：运行中工作流快照（读 _runs 注册表即返回），前端重建工作流黄点
    "workflow.running.list",
    # 拉取上游 /models 最长等待 20 秒，不应阻塞其他设置与菜单操作
    "llm.remote_models",
    # Gitee 备份上传/列目录/还原可能耗时数十秒，不占全局串行锁
    "backup.run_now", "backup.list", "backup.restore",
})


class BridgeError(Exception):
    """业务层错误，携带错误码，由 server 层映射为 err 响应。"""

    def __init__(self, code: str, message: str = ""):
        self.code = code
        self.message = message
        super().__init__(f"{code}: {message}")


class BridgeBus:
    """命令注册表 + 事件广播（进程内单例，由 main.py 持有）。"""

    def __init__(self) -> None:
        self._handlers: Dict[str, Callable] = {}
        self._loop: Optional[asyncio.AbstractEventLoop] = None
        self._loop_thread: Optional[threading.Thread] = None
        self._subs: "set[queue.Queue]" = set()
        self._subs_lock = threading.Lock()
        # 写操作（菜单/设置/快捷键）串行化：旧架构靠「单连接 FIFO」天然串行，
        # 换 HTTP 后每请求独立线程，必须显式加锁否则 config.json 并发写会互相覆盖。
        self._serial = threading.RLock()
        # 超时回调：命令在桥接层触发兜底超时时，通知业务侧真正中止后台任务
        self._timeout_hooks: Dict[str, Callable] = {}

    # ---- 注册 / 生命周期 ----
    def register(self, type_name: str, handler: Callable) -> None:
        """handler(payload, _ws) -> dict（async）。第二参数为兼容旧签名保留，恒为 None。"""
        self._handlers[type_name] = handler

    def set_timeout_hook(self, type_name: str, fn: Callable) -> None:
        """注册命令超时回调：fn(payload)，在 HTTP 线程同步执行，内部异常被忽略。"""
        self._timeout_hooks[type_name] = fn

    def _fire_timeout_hook(self, type_name: str, payload: dict) -> None:
        fn = self._timeout_hooks.get(type_name)
        if fn is None:
            return
        try:
            fn(payload or {})
        except Exception:  # noqa: BLE001 —— 超时收尾失败不能盖住原始超时错误
            pass

    def has(self, type_name: str) -> bool:
        return type_name in self._handlers

    def start_loop(self) -> None:
        """起常驻 asyncio loop 线程（handler 全是 async，需要事件循环跑 to_thread）。"""
        if self._loop_thread is not None and self._loop_thread.is_alive():
            return
        loop = asyncio.new_event_loop()

        def _run() -> None:
            asyncio.set_event_loop(loop)
            loop.run_forever()

        t = threading.Thread(target=_run, name="bridge-loop", daemon=True)
        t.start()
        self._loop = loop
        self._loop_thread = t

    # ---- 请求-响应（同步，供 HTTP 线程调用）----
    def call(self, type_name: str, payload: dict,
             timeout: Optional[float] = None) -> dict:
        handler = self._handlers.get(type_name)
        if handler is None:
            raise BridgeError(E_NOT_FOUND, f"unknown type {type_name}")
        self.start_loop()
        coro = handler(payload if isinstance(payload, dict) else {}, None)
        if timeout is None:
            timeout = COMMAND_TIMEOUTS.get(type_name, CALL_TIMEOUT_S)
        if type_name in UNTETHERED_COMMANDS:
            return self._await(coro, timeout, type_name, payload)
        with self._serial:
            return self._await(coro, timeout, type_name, payload)

    def _await(self, coro, timeout: float, type_name: str = "",
               payload: Optional[dict] = None) -> dict:
        fut = asyncio.run_coroutine_threadsafe(coro, self._loop)  # type: ignore[arg-type]
        try:
            result = fut.result(timeout)
        # Python 3.10 的 concurrent.futures.TimeoutError 与内建 TimeoutError 不是同一个类，
        # 只写 TimeoutError 会漏捕并冒泡成空消息的 INTERNAL（前端只显示「INTERNAL」）
        except (TimeoutError, concurrent.futures.TimeoutError):
            fut.cancel()
            self._fire_timeout_hook(type_name, payload or {})
            raise BridgeError(
                E_TIMEOUT, f"命令执行超时：等待 {timeout:.0f} 秒仍未完成") from None
        return result if isinstance(result, dict) else {}

    # ---- 事件广播（SSE）----
    def subscribe(self) -> "queue.Queue":
        q: "queue.Queue" = queue.Queue(maxsize=256)
        with self._subs_lock:
            self._subs.add(q)
        return q

    def unsubscribe(self, q: "queue.Queue") -> None:
        with self._subs_lock:
            self._subs.discard(q)

    async def broadcast(self, event: str, payload: dict) -> None:
        self.emit(event, payload)

    def emit(self, event: str, payload: dict) -> None:
        """同步广播（线程安全）：供 UI 线程回调（如浮动窗口关闭）直接调用，
        无需回到 asyncio loop 里 await。"""
        frame = {"v": 1, "type": event, "payload": payload}
        with self._subs_lock:
            targets = list(self._subs)
        for q in targets:
            try:
                q.put_nowait(frame)
            except queue.Full:
                # 慢客户端（或已断开）→ 丢弃该帧，绝不阻塞调用方
                pass


# ---------------------------------------------------------------------------
# HTTP 层
# ---------------------------------------------------------------------------

class _Handler(BaseHTTPRequestHandler):
    server_version = "DaybreakDeck/3.1.23"
    protocol_version = "HTTP/1.1"

    # 由 factory 注入
    bus: BridgeBus = None        # type: ignore[assignment]
    dist: Optional[Path] = None
    token_getter: Callable[[], str] = staticmethod(lambda: "")
    token_check: Callable[[str], bool] = staticmethod(lambda _t: False)
    # 局域网访问口令校验（未注入 → 非回环来源一律无法登录）
    lan_code_check: Callable[[str], bool] = staticmethod(lambda _c: False)

    # ---- 日志：静音（避免每个请求一行 stderr 污染 daybreak.log）----
    def log_message(self, fmt: str, *args: Any) -> None:  # noqa: A003
        return

    # ---- 通用响应 ----
    def _send_json(self, obj: Any, status: int = 200) -> None:
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self._cors()
        self.end_headers()
        self.wfile.write(body)

    def _cors_origin(self) -> str:
        """跨源放行的 Origin：只认「桥接自身源」与 dev 的 vite 5173。
        此前无条件下发 Access-Control-Allow-Origin: *，配合免鉴权的 /api/token，
        等于任意网页都能从用户浏览器打本机桥接；收敛后非白名单源读不到响应。
        注：同源请求（含局域网页面访问本机 LAN IP）本就不需要 CORS 头，此处兜底
        把自身 Host 也列进来，避免个别客户端对同源 POST 也校验 ACAO。"""
        origin = self.headers.get("Origin")
        if not origin:
            return ""
        port = getattr(self.server, "server_port", 0) or 0
        host = self.headers.get("Host") or ""
        allowed = {
            f"http://127.0.0.1:{port}", f"http://localhost:{port}",
            "http://localhost:5173", "http://127.0.0.1:5173", "http://[::1]:5173",
        }
        if host:
            allowed.add(f"http://{host}")
        return origin if origin in allowed else ""

    def _cors(self) -> None:
        origin = self._cors_origin()
        if not origin:
            return  # 同源请求无需 CORS 头（桌面壳/同源 fetch 不发 Origin）
        self.send_header("Access-Control-Allow-Origin", origin)
        self.send_header("Access-Control-Allow-Headers", "Content-Type, X-Bridge-Token")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Vary", "Origin")

    def _is_loopback_peer(self) -> bool:
        """请求是否来自回环地址（桌面壳 / 本机浏览器 / dev vite）。
        非回环 = 局域网设备：token 不直接下发，须先经 /api/lan/login 换口令。"""
        try:
            ip = ipaddress.ip_address(str((self.client_address or ("",))[0] or ""))
        except ValueError:
            return False
        if ip.version == 6 and ip.ipv4_mapped is not None:
            ip = ip.ipv4_mapped
        return ip.is_loopback

    def _authed(self) -> bool:
        tok = self.headers.get("X-Bridge-Token") or self._query_token() or ""
        return bool(tok) and self.token_check(tok)

    def _query_token(self) -> str:
        qs = urlparse(self.path).query
        for part in qs.split("&"):
            if part.startswith("token="):
                return part[6:]
        return ""

    # ---- OPTIONS（dev 预检）----
    def do_OPTIONS(self) -> None:  # noqa: N802
        self.send_response(204)
        self._cors()
        self.send_header("Content-Length", "0")
        self.end_headers()

    # ---- RPC ----
    def do_POST(self) -> None:  # noqa: N802
        path = urlparse(self.path).path
        if path == "/api/mcp":
            self._serve_mcp()
            return
        if path == "/api/agent/upload":
            self._serve_agent_upload()
            return
        if path == "/api/lan/login":
            self._serve_lan_login()
            return
        if path != "/api/rpc":
            self._send_json({"ok": False, "code": E_NOT_FOUND}, status=404)
            return
        if not self._authed():
            self._send_json({"v": 1, "type": "err", "payload": {"code": E_TOKEN_INVALID}}, status=401)
            return
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        if length <= 0 or length > MAX_BODY_BYTES:
            self._send_json({"v": 1, "type": "err",
                             "payload": {"code": E_FRAME_TOO_LARGE}}, status=413)
            return
        raw = self.rfile.read(length)
        try:
            msg = json.loads(raw.decode("utf-8"))
        except Exception:
            self._send_json({"v": 1, "type": "err", "payload": {"code": E_INTERNAL, "message": "bad json"}},
                            status=400)
            return
        req_id = msg.get("id") or str(uuid.uuid4())
        mtype = str(msg.get("type") or "")
        payload = msg.get("payload") or {}
        try:
            result = self.bus.call(mtype, payload)
            self._send_json({"v": 1, "id": req_id, "type": "ack", "payload": result})
        except BridgeError as e:
            self._send_json({"v": 1, "id": req_id, "type": "err",
                             "payload": {"code": e.code, "message": e.message}})
        except Exception as e:  # noqa: BLE001 —— 任何 handler 异常都回结构化错误
            # 记录 traceback：此前静默吞掉会让「空消息 INTERNAL」无法定位
            _log.warning("RPC %s 处理失败", mtype, exc_info=True)
            self._send_json({"v": 1, "id": req_id, "type": "err",
                             "payload": {"code": E_INTERNAL,
                                         # 异常 str 可能为空（如 TimeoutError()），兜底类名
                                         "message": str(e) or e.__class__.__name__}})

    # ---- 局域网访问口令登录 ----
    def _serve_lan_login(self) -> None:
        """POST /api/lan/login {"code": "..."} → {"token": "..."}。

        局域网设备（非回环来源）换取 token 的唯一入口：/api/token 对非回环来源不再
        下发 token，必须先在这里用口令换。口令错 → 401（不回显原因）；
        同一来源连续失败 _LAN_MAX_FAILS 次后冷却 _LAN_FAIL_WINDOW_S 秒（429）。
        """
        peer = str((self.client_address or ("",))[0] or "")
        now = time.time()
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        with _LAN_LOCK:
            rec = _LAN_FAILS.get(peer)
            if rec and rec[1] > now and rec[0] >= _LAN_MAX_FAILS:
                if length > 0:
                    self.rfile.read(length)  # 排空请求体，避免 keep-alive 连接串包
                self._send_json({"ok": False, "code": E_LAN_THROTTLED}, status=429)
                return
            if rec and rec[1] <= now:
                _LAN_FAILS.pop(peer, None)
        if length <= 0 or length > 4096:
            self._send_json({"ok": False, "code": E_INTERNAL,
                             "message": "empty or oversized body"}, status=413)
            return
        raw = self.rfile.read(length)
        try:
            msg = json.loads(raw.decode("utf-8"))
        except Exception:
            self._send_json({"ok": False, "code": E_INTERNAL, "message": "bad json"},
                            status=400)
            return
        code = str((msg or {}).get("code") or "").strip()
        try:
            ok = bool(self.lan_code_check(code))
        except Exception:
            ok = False
        if not ok:
            with _LAN_LOCK:
                rec = _LAN_FAILS.get(peer)
                if rec and rec[1] > now:
                    rec[0] += 1
                else:
                    _LAN_FAILS[peer] = [1, now + _LAN_FAIL_WINDOW_S]
            self._send_json({"ok": False, "code": E_LAN_CODE_INVALID}, status=401)
            return
        with _LAN_LOCK:
            _LAN_FAILS.pop(peer, None)
        self._send_json({"token": self.token_getter()})

    # ---- 画布 Agent 附件上传 ----
    def _serve_agent_upload(self) -> None:
        """POST /api/agent/upload：原始字节 body，文件名走 query 参数 name。

        与 /api/rpc 的 JSON 信封不同，这里直接传文件二进制（前端 fetch body: File）；
        文件名放 query 是浏览器 multipart 之外的零依赖方案，服务端仍按白名单清洗。
        """
        from . import upload_service

        if not self._authed():
            self._send_json({"ok": False, "code": E_TOKEN_INVALID}, status=401)
            return
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        if length <= 0 or length > upload_service.MAX_UPLOAD_BYTES:
            self._send_json({"ok": False, "code": "UPLOAD_TOO_LARGE",
                             "message": "empty or oversized body"}, status=413)
            return
        raw = self.rfile.read(length)
        name = (parse_qs(urlparse(self.path).query).get("name") or [""])[0]
        mime = self.headers.get("Content-Type") or ""
        try:
            saved = upload_service.save_agent_upload(name, raw, mime)
        except upload_service.UploadError as e:
            status = 413 if e.code == "UPLOAD_TOO_LARGE" else 400
            self._send_json({"ok": False, "code": e.code, "message": e.message}, status=status)
            return
        except Exception as e:  # noqa: BLE001 —— 落盘异常同样回结构化错误
            self._send_json({"ok": False, "code": E_INTERNAL, "message": str(e)}, status=500)
            return
        self._send_json({"ok": True, "file": saved})

    # ---- MCP（浏览器控制，JSON-RPC 2.0 over HTTP）----
    def _send_empty(self, status: int) -> None:
        self.send_response(status)
        self._cors()
        self.send_header("Content-Length", "0")
        self.end_headers()

    def _serve_mcp(self) -> None:
        """POST /api/mcp：MCP 客户端请求入口（支持单条与批量 JSON-RPC）。"""
        if not self._authed():
            self._send_json(
                {"jsonrpc": "2.0", "id": None,
                 "error": {"code": -32001, "message": E_TOKEN_INVALID}},
                status=401)
            return
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        if length <= 0 or length > MAX_BODY_BYTES:
            self._send_json(
                {"jsonrpc": "2.0", "id": None,
                 "error": {"code": -32600, "message": "empty or oversized body"}},
                status=413)
            return
        raw = self.rfile.read(length)
        try:
            msg = json.loads(raw.decode("utf-8"))
        except Exception:
            self._send_json(
                {"jsonrpc": "2.0", "id": None,
                 "error": {"code": -32700, "message": "parse error"}},
                status=400)
            return
        from . import mcp_service

        try:
            if isinstance(msg, list):
                results = [mcp_service.handle_message(item) for item in msg]
                results = [r for r in results if r is not None]
                if not results:
                    self._send_empty(202)
                    return
                self._send_json(results)
                return
            result = mcp_service.handle_message(msg)
            if result is None:
                self._send_empty(202)
                return
            self._send_json(result)
        except Exception as e:  # noqa: BLE001 —— MCP 内部异常同样返回 JSON-RPC error
            msg_id = msg.get("id") if isinstance(msg, dict) else None
            self._send_json(
                {"jsonrpc": "2.0", "id": msg_id,
                 "error": {"code": -32603, "message": str(e)}})

    # ---- 事件流（SSE）----
    def _serve_events(self) -> None:
        if not self._authed():
            self._send_json({"ok": False, "code": E_TOKEN_INVALID}, status=401)
            return
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-cache, no-transform")
        self.send_header("X-Accel-Buffering", "no")
        self._cors()
        self.send_header("Connection", "keep-alive")
        self.end_headers()
        q = self.bus.subscribe()
        try:
            self.wfile.write(b"retry: 1000\n\n")
            self.wfile.flush()
            while True:
                try:
                    frame = q.get(timeout=SSE_HEARTBEAT_S)
                    data = json.dumps(frame, ensure_ascii=False)
                    self.wfile.write(f"data: {data}\n\n".encode("utf-8"))
                except queue.Empty:
                    self.wfile.write(b": ping\n\n")
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass
        finally:
            self.bus.unsubscribe(q)

    # ---- GET ----
    def do_GET(self) -> None:  # noqa: N802
        parsed = urlparse(self.path)
        path = parsed.path
        # 浮窗请求带 ?float=1：index.html 注入「拖动 bootstrap」内联脚本（见 _FLOAT_DRAG_BOOTSTRAP），
        # React 启动前标题栏即可拖动
        is_float = "float=1" in parsed.query
        if path == "/api/events":
            self._serve_events()
            return
        if path == "/api/ping":
            self._send_json({"ok": True})
            return
        if path == "/api/mcp":
            from . import mcp_service

            if not self._authed():
                self._send_json({"ok": False, "code": E_TOKEN_INVALID}, status=401)
                return
            self._send_json({"ok": True, **mcp_service.server_info()})
            return
        if path == "/api/token":
            if self._is_loopback_peer():
                self._send_json({"token": self.token_getter()})
            else:
                # 局域网设备不得直接取 token：先经 /api/lan/login 用口令换
                self._send_json({"ok": False, "code": E_LAN_LOGIN_REQUIRED}, status=401)
            return
        if path == "/proxy.pac":
            self._serve_pac()
            return
        if path == "/api/plugin-template.zip":
            self._serve_plugin_template()
            return
        if path == "/api/skill-template.zip":
            self._serve_skill_template()
            return
        if path.startswith("/api/tool-icon/"):
            self._serve_tool_icon(unquote(path[len("/api/tool-icon/"):]))
            return
        if path.startswith("/api/local-file"):
            self._serve_local_file()
            return
        if path.startswith("/api/"):
            self._send_json({"ok": False, "code": E_NOT_FOUND}, status=404)
            return
        self._serve_static(path, is_float=is_float)

    def _serve_pac(self) -> None:
        """内置浏览器 PAC 脚本（--proxy-pac-url 取用）：仅「走代理的域名」命中项走代理，其余直连。

        - 免 token：浏览器进程拿不到 token，且内容仅含代理地址；
        - 仅允许本机取：network_share 监听到 0.0.0.0 时不向局域网暴露代理地址；
        - no-store：改代理地址后 Chromium 重取能立刻拿到新值（不保证立即重取）。"""
        peer = self.client_address[0] if self.client_address else ""
        if peer not in ("127.0.0.1", "::1", "::ffff:127.0.0.1"):
            self._send_json({"ok": False, "code": E_NOT_FOUND}, status=404)
            return
        try:
            from . import settings_service

            body = settings_service.proxy_pac_script().encode("utf-8")
        except Exception:
            self._send_json({"ok": False, "code": "PAC_FAILED"}, status=500)
            return
        self.send_response(200)
        self.send_header("Content-Type", "application/x-ns-proxy-autoconfig")
        self.send_header("Cache-Control", "no-store, max-age=0")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _serve_plugin_template(self) -> None:
        """直接下载本地生成的插件模板 zip（根目录含 SKILL.md）。"""
        try:
            from . import plugin_service

            body = plugin_service.template_zip_bytes()
        except Exception:
            self._send_json({"ok": False, "code": "PLUGIN_TEMPLATE_FAILED"}, status=500)
            return
        self.send_response(200)
        self.send_header("Content-Type", "application/zip")
        self.send_header("Content-Length", str(len(body)))
        self.send_header(
            "Content-Disposition", 'attachment; filename="daybreak-deck-plugin-template.zip"')
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.wfile.write(body)

    def _serve_skill_template(self) -> None:
        """下载 Skill 模板 zip（根目录含 SKILL.md）。"""
        try:
            from . import skill_service

            body = skill_service.template_zip_bytes()
        except Exception:
            self._send_json({"ok": False, "code": "SKILL_TEMPLATE_FAILED"}, status=500)
            return
        self.send_response(200)
        self.send_header("Content-Type", "application/zip")
        self.send_header("Content-Length", str(len(body)))
        self.send_header(
            "Content-Disposition", 'attachment; filename="daybreak-deck-skill-template.zip"')
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.wfile.write(body)

    def _serve_tool_icon(self, name: str) -> None:
        """工具级图标图片：只读 data/tool-icons 下的白名单文件名。

        免 token：服务仅监听 127.0.0.1，文件名是随机 uuid，内容是用户自选的小图标；
        与 web/dist 静态资源同级别（不暴露额外敏感面）。
        """
        if not _ICON_NAME_RE.match(name):
            self._send_json({"ok": False, "code": E_NOT_FOUND}, status=404)
            return
        try:
            from .menu_service import icon_dir

            base = icon_dir().resolve()
            target = (base / name).resolve()
            target.relative_to(base)  # 防目录穿越（双保险）
        except Exception:
            self._send_json({"ok": False, "code": E_NOT_FOUND}, status=404)
            return
        if not target.is_file():
            self._send_json({"ok": False, "code": E_NOT_FOUND}, status=404)
            return
        try:
            body = target.read_bytes()
        except OSError:
            self._send_json({"ok": False, "message": "read error"}, status=500)
            return
        self.send_response(200)
        self.send_header("Content-Type", self._guess_type(target))
        self.send_header("Content-Length", str(len(body)))
        # 文件名含随机 uuid，替换图标即换名 → 内容不会变，可长缓存
        self.send_header("Cache-Control", "public, max-age=31536000, immutable")
        self._cors()
        self.end_headers()
        self.wfile.write(body)

    # 运行结果媒体预览：只读白名单扩展名；<img>/<video> 无法带请求头，走 ?token= 鉴权
    _LOCAL_MEDIA_EXTS = frozenset({
        ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp",
        ".mp4", ".webm", ".ogg", ".m4v",
        ".mp3", ".wav", ".m4a", ".aac", ".flac",
    })

    def _serve_local_file(self) -> None:
        if not self._authed():
            self._send_json({"ok": False, "code": E_TOKEN_INVALID}, status=403)
            return
        raw = (parse_qs(urlparse(self.path).query).get("path") or [""])[0]
        if not raw:
            self._send_json({"ok": False, "code": E_NOT_FOUND}, status=404)
            return
        try:
            target = Path(raw).expanduser()
            if not target.is_absolute():
                from . import workflow_service

                target = workflow_service.project_root() / target
            target = target.resolve()
        except (OSError, RuntimeError, ValueError):
            self._send_json({"ok": False, "code": E_NOT_FOUND}, status=404)
            return
        if target.suffix.lower() not in self._LOCAL_MEDIA_EXTS or not target.is_file():
            self._send_json({"ok": False, "code": E_NOT_FOUND}, status=404)
            return
        try:
            size = target.stat().st_size
        except OSError:
            self._send_json({"ok": False, "message": "read error"}, status=500)
            return

        # 视频/音频拖动进度依赖 Range：解析单段 bytes=start-end，按需返回 206
        start, end, partial = 0, size - 1, False
        range_header = self.headers.get("Range") or ""
        if range_header.startswith("bytes=") and size > 0:
            spec = range_header[6:].split(",", 1)[0].strip()
            first, _, last = spec.partition("-")
            try:
                if first:
                    start = int(first)
                    end = int(last) if last else size - 1
                elif last:
                    start = max(0, size - int(last))
                    end = size - 1
                else:
                    start = 0
            except ValueError:
                start, end = 0, size - 1
            if start >= size or start > end:
                self.send_response(416)
                self.send_header("Content-Range", f"bytes */{size}")
                self.send_header("Content-Length", "0")
                self._cors()
                self.end_headers()
                return
            end = min(end, size - 1)
            partial = True

        length = max(0, end - start + 1) if size else 0
        self.send_response(206 if partial else 200)
        self.send_header("Content-Type", self._guess_type(target))
        self.send_header("Content-Length", str(length))
        self.send_header("Accept-Ranges", "bytes")
        if partial:
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        self.send_header("Cache-Control", "no-cache")
        self._cors()
        self.end_headers()
        if not length:
            return
        try:
            with target.open("rb") as fh:
                fh.seek(start)
                remaining = length
                while remaining > 0:
                    chunk = fh.read(min(64 * 1024, remaining))
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    remaining -= len(chunk)
        except OSError:
            return  # 头已发出，客户端断开时只能结束本次响应

    def _serve_static(self, path: str, is_float: bool = False) -> None:
        dist = self.dist
        if dist is None:
            self._send_json({"ok": False, "message": "web/dist not found"}, status=404)
            return
        rel = path.lstrip("/") or "index.html"
        target = (dist / rel).resolve()
        try:
            target.relative_to(dist.resolve())  # 防目录穿越
        except ValueError:
            self._send_json({"ok": False, "code": E_NOT_FOUND}, status=404)
            return
        if target.is_dir():
            target = target / "index.html"
        if not target.is_file():
            # 带扩展名的资源（/assets/*.js、*.css、*.png 等）缺失时直接 404：
            # 若回落 index.html，动态 import() 会拿到 text/html 而解析失败 → 前端白屏。
            # 仅对无扩展名的 SPA 前端路由（/tools/xxx、/agents/:id 等）回落 index.html。
            last_segment = rel.rstrip("/").rsplit("/", 1)[-1]
            if "." in last_segment:
                self._send_json({"ok": False, "code": E_NOT_FOUND, "message": "not found"}, status=404)
                return
            target = dist / "index.html"  # SPA 兜底（/tools/xxx 等前端路由）
        if not target.is_file():
            self._send_json({"ok": False, "message": "index.html missing"}, status=404)
            return

        ctype = self._guess_type(target)
        try:
            body = target.read_bytes()
        except OSError:
            self._send_json({"ok": False, "message": "read error"}, status=500)
            return
        # 浮窗 index.html 注入拖动 bootstrap（仅 SPA 兜底/根路径的 index.html；hash 资源不受影响）
        if is_float and target.name == "index.html":
            if b"</head>" in body:
                body = body.replace(b"</head>", _FLOAT_DRAG_BOOTSTRAP + b"</head>", 1)
            elif b"</body>" in body:
                body = body.replace(b"</body>", _FLOAT_DRAG_BOOTSTRAP + b"</body>", 1)
            else:
                body = body + _FLOAT_DRAG_BOOTSTRAP
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        # 资源名带内容哈希 → 长缓存；index.html 必须每次校验（否则升级后仍跑旧壳）
        if "/assets/" in path:
            self.send_header("Cache-Control", "public, max-age=31536000, immutable")
        else:
            self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.wfile.write(body)

    @staticmethod
    def _guess_type(path: Path) -> str:
        import mimetypes

        ctype, _ = mimetypes.guess_type(str(path))
        if ctype is None:
            ctype = "application/octet-stream"
        if ctype.startswith("text/") or ctype in ("application/javascript", "application/json"):
            ctype += "; charset=utf-8"
        return ctype


def make_server(dist: Optional[Path], port: int, bus: BridgeBus,
                token_getter: Callable[[], str],
                token_check: Callable[[str], bool],
                host: str = "127.0.0.1",
                lan_code_check: Optional[Callable[[str], bool]] = None) -> ThreadingHTTPServer:
    """构建并返回（未启动的）HTTP 服务；调用方负责 serve_forever 线程。

    host：绑定地址。默认 "127.0.0.1"（仅本机，安全）；置 "0.0.0.0" 时监听全部网卡，
    供局域网设备以浏览器访问同一套前端与后端（narrow network share）。
    lan_code_check：局域网访问口令校验；缺省（None）时非回环来源一律无法登录。
    """

    class Handler(_Handler):
        pass

    Handler.bus = bus
    Handler.dist = dist
    Handler.token_getter = staticmethod(token_getter)
    Handler.token_check = staticmethod(token_check)
    Handler.lan_code_check = staticmethod(lan_code_check or (lambda _c: False))
    srv = ThreadingHTTPServer((host, port), Handler)
    srv.daemon_threads = True
    return srv


def serve_in_thread(srv: ThreadingHTTPServer) -> threading.Thread:
    t = threading.Thread(target=srv.serve_forever, name="bridge-http", daemon=True)
    t.start()
    return t


def wait_ready(port: int, timeout: float = 5.0) -> bool:
    """轮询 /api/ping 确认服务已就绪（替代旧版 uvicorn server.started 判定）。"""
    import socket

    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=0.3):
                return True
        except OSError:
            time.sleep(0.02)
    return False
