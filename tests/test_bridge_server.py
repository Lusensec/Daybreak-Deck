"""tests/test_bridge_server.py：桥接服务层（v2.1.4 stdlib HTTP + SSE）回归。

覆盖：
  - BridgeBus：注册 / 同步调用 / 未知命令 / 业务错误传播 / 事件广播到订阅队列
  - HTTP 层：/api/ping、/api/token、/api/rpc（token 鉴权 + ack/err 信封）
  - 静态托管：index.html + SPA 兜底（未知前端路由回 index.html）

背景：v2.1.4 把 FastAPI + uvicorn + WebSocket 整套换成标准库实现，这层协议必须锁住，
      否则前端 sendCommand 会在无真机打包的情况下静默崩掉。
"""
from __future__ import annotations

import json
import socket
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path
from urllib.parse import quote, urlparse

import pytest

from bridge.server import BridgeBus, BridgeError, make_server, serve_in_thread

TOKEN = "t0ken-for-test"


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


# --------------------------------------------------------------------------- bus

def test_bus_registers_and_calls_handler():
    bus = BridgeBus()

    async def handler(payload, _ws):
        return {"got": payload.get("x")}

    bus.register("t.echo", handler)
    assert bus.call("t.echo", {"x": 1}) == {"got": 1}


def test_bus_unknown_command_raises_not_found():
    bus = BridgeBus()
    with pytest.raises(BridgeError) as ei:
        bus.call("nope.not.here", {})
    assert ei.value.code == "NOT_FOUND"


def test_bus_propagates_business_error():
    bus = BridgeBus()

    async def boom(_p, _ws):
        raise BridgeError("MENU_NOT_FOUND", "菜单不存在")

    bus.register("t.boom", boom)
    with pytest.raises(BridgeError) as ei:
        bus.call("t.boom", {})
    assert ei.value.code == "MENU_NOT_FOUND"


def test_bus_broadcast_reaches_subscribers():
    import asyncio

    bus = BridgeBus()
    q = bus.subscribe()
    asyncio.run(bus.broadcast("menu.changed", {"menus": []}))
    frame = q.get_nowait()
    assert frame["type"] == "menu.changed"
    assert frame["payload"] == {"menus": []}
    bus.unsubscribe(q)
    asyncio.run(bus.broadcast("menu.changed", {"menus": [1]}))
    assert q.qsize() == 0  # 退订后不再收到


def test_bus_timeout_returns_command_timeout_and_fires_hook():
    """桥接兜底超时：Python 3.10 的 concurrent.futures.TimeoutError 也必须被捕获。"""
    import asyncio

    bus = BridgeBus()
    fired: list[dict] = []

    async def slow(payload, _ws):
        await asyncio.sleep(5)
        return {}

    bus.register("t.slow", slow)
    bus.set_timeout_hook("t.slow", lambda p: fired.append(dict(p)))

    with pytest.raises(BridgeError) as ei:
        bus.call("t.slow", {"x": 1}, timeout=0.1)
    assert ei.value.code == "COMMAND_TIMEOUT"
    assert ei.value.message  # 非空，前端可读
    assert fired == [{"x": 1}]  # 业务侧收到超时通知（用于真正中止后台任务）


def test_http_rpc_internal_message_never_empty(server: str):
    """空 str 的异常（如 TimeoutError()）也必须回可读 message，不能只回 INTERNAL。"""
    import concurrent.futures

    bus = _server_bus[0]

    async def blank(_p, _ws):
        raise concurrent.futures.TimeoutError()

    bus.register("t.blank", blank)
    status, body = _rpc(server, "t.blank", {})
    assert status == 200
    assert body["payload"]["code"] == "INTERNAL"
    assert body["payload"]["message"] == "TimeoutError"


# --------------------------------------------------------------------------- http

@pytest.fixture()
def server(tmp_path: Path):
    dist = tmp_path / "dist"
    (dist / "assets").mkdir(parents=True)
    (dist / "index.html").write_text("<html><head></head><body>shell</body></html>", encoding="utf-8")
    (dist / "assets" / "app-abc123.js").write_text("console.log(1)", encoding="utf-8")

    bus = BridgeBus()

    async def echo(payload, _ws):
        return {"echo": payload}

    async def fail(_p, _ws):
        raise BridgeError("MENU_NOT_FOUND", "菜单不存在")

    bus.register("echo", echo)
    bus.register("t.fail", fail)

    port = _free_port()
    srv = make_server(dist, port, bus, lambda: TOKEN, lambda t: t == TOKEN)
    serve_in_thread(srv)
    _server_bus[:] = [bus]  # 供 SSE 用例跨 fixture 触发广播
    try:
        yield f"http://127.0.0.1:{port}"
    finally:
        srv.shutdown()
        srv.server_close()


def _rpc(base: str, cmd: str, payload: dict, token: str | None = TOKEN):
    body = json.dumps({"v": 1, "id": "t1", "type": cmd, "payload": payload}).encode()
    req = urllib.request.Request(f"{base}/api/rpc", data=body, method="POST")
    req.add_header("Content-Type", "application/json")
    if token:
        req.add_header("X-Bridge-Token", token)
    try:
        with urllib.request.urlopen(req, timeout=5) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read().decode("utf-8") or "{}")


def test_http_ping_and_token(server: str):
    with urllib.request.urlopen(f"{server}/api/ping", timeout=5) as r:
        assert json.loads(r.read().decode())["ok"] is True
    with urllib.request.urlopen(f"{server}/api/token", timeout=5) as r:
        assert json.loads(r.read().decode())["token"] == TOKEN


def test_proxy_pac_served(server: str):
    """内置浏览器的 PAC 路由：免 token、正确 MIME、no-store、含 FindProxyForURL。"""
    with urllib.request.urlopen(f"{server}/proxy.pac", timeout=5) as r:
        assert r.status == 200
        assert "application/x-ns-proxy-autoconfig" in (r.headers.get("Content-Type") or "")
        assert "no-store" in (r.headers.get("Cache-Control") or "")
        assert "FindProxyForURL" in r.read().decode("utf-8")


def test_http_rpc_ack_envelope(server: str):
    status, body = _rpc(server, "echo", {"msg": "hi"})
    assert status == 200
    assert body["id"] == "t1" and body["type"] == "ack"
    assert body["payload"]["echo"]["msg"] == "hi"


def test_http_rpc_requires_token(server: str):
    status, _ = _rpc(server, "echo", {}, token=None)
    assert status == 401
    status, _ = _rpc(server, "echo", {}, token="wrong")
    assert status == 401


def test_http_rpc_business_error_is_err_envelope(server: str):
    status, body = _rpc(server, "t.fail", {})
    assert status == 200
    assert body["type"] == "err" and body["payload"]["code"] == "MENU_NOT_FOUND"


def test_http_rpc_unknown_command(server: str):
    status, body = _rpc(server, "no.such", {})
    assert status == 200
    assert body["payload"]["code"] == "NOT_FOUND"


def test_static_assets_and_spa_fallback(server: str):
    with urllib.request.urlopen(f"{server}/", timeout=5) as r:
        assert b"shell" in r.read()
        assert r.headers.get("Cache-Control") == "no-cache"
    # 带内容哈希的 assets 走长缓存
    with urllib.request.urlopen(f"{server}/assets/app-abc123.js", timeout=5) as r:
        assert "immutable" in (r.headers.get("Cache-Control") or "")
    # SPA 兜底：前端路由（不存在于磁盘）回 index.html
    with urllib.request.urlopen(f"{server}/tools/whatever", timeout=5) as r:
        assert b"shell" in r.read()


def test_missing_asset_returns_404_not_index(server: str):
    """缺失的带扩展名资源（如懒加载 chunk）应 404，而非回落 index.html（text/html 会让 import() 失败致白屏）。"""
    with pytest.raises(urllib.error.HTTPError) as ei:
        urllib.request.urlopen(f"{server}/assets/missing-xyz.js", timeout=5)
    assert ei.value.code == 404


def test_static_blocks_path_traversal(server: str):
    with pytest.raises(urllib.error.HTTPError) as ei:
        urllib.request.urlopen(f"{server}/../bridge/main.py", timeout=5)
    assert ei.value.code in (400, 404)


def test_float_index_html_injects_drag_bootstrap(server: str):
    """?float=1 的 SPA 路由在 index.html 注入「拖动 bootstrap」；主窗与 hash 资源不注入。"""
    with urllib.request.urlopen(f"{server}/agents/a1?float=1&key=agent%3A%3Aa1", timeout=5) as r:
        body = r.read()
        # 内联拖动脚本注入在 </head> 前（不依赖 React，首帧即可拖标题栏）
        assert b"float-shell__head" in body and b"float.move" in body
        assert body.index(b"float.move") < body.index(b"</head>")
    # 主窗口（无 float 参数）不注入
    with urllib.request.urlopen(f"{server}/", timeout=5) as r:
        assert b"float-shell__head" not in r.read()
    # 带扩展名的 hash 资源不受影响
    with urllib.request.urlopen(f"{server}/assets/app-abc123.js", timeout=5) as r:
        assert b"float-shell__head" not in r.read()


def test_local_file_serves_media_with_range(server: str, tmp_path: Path):
    """/api/local-file：token 鉴权、媒体白名单、Range 206 分块返回。"""
    media = tmp_path / "clip.mp4"
    payload = bytes(range(256)) * 4
    media.write_bytes(payload)
    url = f"{server}/api/local-file?path={quote(str(media))}&token={TOKEN}"

    with urllib.request.urlopen(url, timeout=5) as r:
        assert r.status == 200
        assert r.headers.get("Accept-Ranges") == "bytes"
        assert r.read() == payload

    req = urllib.request.Request(url)
    req.add_header("Range", "bytes=10-19")
    with urllib.request.urlopen(req, timeout=5) as r:
        assert r.status == 206
        assert r.headers.get("Content-Range") == f"bytes 10-19/{len(payload)}"
        assert r.read() == payload[10:20]

    with pytest.raises(urllib.error.HTTPError) as ei:
        urllib.request.urlopen(
            f"{server}/api/local-file?path={quote(str(media))}&token=bad", timeout=5)
    assert ei.value.code == 403

    text = tmp_path / "note.txt"
    text.write_text("x", encoding="utf-8")
    with pytest.raises(urllib.error.HTTPError) as ei:
        urllib.request.urlopen(
            f"{server}/api/local-file?path={quote(str(text))}&token={TOKEN}", timeout=5)
    assert ei.value.code == 404


def test_sse_stream_pushes_broadcast(server: str):
    """SSE 长连接：订阅后 broadcast 的帧应以 `data: {...}` 送达。"""
    got: list[dict] = []
    ready = threading.Event()

    def reader() -> None:
        req = urllib.request.Request(f"{server}/api/events?token={TOKEN}")
        with urllib.request.urlopen(req, timeout=10) as resp:
            ready.set()
            for raw in resp:
                line = raw.decode("utf-8").strip()
                if line.startswith("data: "):
                    got.append(json.loads(line[6:]))
                    return

    t = threading.Thread(target=reader, daemon=True)
    t.start()
    assert ready.wait(5), "SSE 未建立"

    # 通过 RPC 触发一次广播（echo handler 不广播，这里直接拿 bus 引用）
    # → 用 /api/rpc 无副作用：改从 bus 侧触发（同一 server 实例）
    srv_bus = _server_bus[0]
    import asyncio

    asyncio.run(srv_bus.broadcast("menu.changed", {"n": 1}))
    t.join(5)
    assert got and got[0]["type"] == "menu.changed" and got[0]["payload"] == {"n": 1}


_server_bus: list[BridgeBus] = []


# ---------------------------------------------------------------------------
# v3.2.9 局域网访问口令：非回环来源不得直接取 token，须先经 /api/lan/login 换口令
# ---------------------------------------------------------------------------

LAN_CODE = "lan-code-for-test"


def _lan_login(base: str, code: str):
    body = json.dumps({"code": code}).encode()
    req = urllib.request.Request(f"{base}/api/lan/login", data=body, method="POST")
    req.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(req, timeout=5) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read().decode("utf-8") or "{}")


@pytest.fixture()
def lan_server(tmp_path: Path):
    """带局域网口令校验的独立服务（绑定 127.0.0.1，仅本机可达；校验逻辑与真机一致）。"""
    import bridge.server as srv_mod

    srv_mod._LAN_FAILS.clear()  # 节流计数按来源 IP 全局共享，先清掉避免用例互相污染
    dist = tmp_path / "dist"
    dist.mkdir()
    (dist / "index.html").write_text("<html>shell</html>", encoding="utf-8")
    bus = BridgeBus()

    async def echo(payload, _ws):
        return {"echo": payload}

    bus.register("echo", echo)
    port = _free_port()
    srv = make_server(dist, port, bus, lambda: TOKEN, lambda t: t == TOKEN,
                      lan_code_check=lambda c: c == LAN_CODE)
    serve_in_thread(srv)
    try:
        yield f"http://127.0.0.1:{port}"
    finally:
        srv.shutdown()
        srv.server_close()


def test_loopback_peer_detection():
    """来源判定：回环放行、非回环拒绝；IPv4-mapped IPv6 与非法值都要安全处理。"""
    from bridge.server import _Handler

    def peer(ip: str) -> bool:
        class _Fake:
            client_address = (ip, 12345)

        return _Handler._is_loopback_peer(_Fake())

    assert peer("127.0.0.1") is True
    assert peer("::1") is True
    assert peer("::ffff:127.0.0.1") is True
    assert peer("192.168.1.23") is False
    assert peer("not-an-ip") is False


def test_api_token_denied_for_non_loopback(server: str, monkeypatch):
    """非回环来源 /api/token 返回 401 + LAN_LOGIN_REQUIRED（不再下发 token）。"""
    import bridge.server as srv_mod

    monkeypatch.setattr(srv_mod._Handler, "_is_loopback_peer", lambda self: False)
    with pytest.raises(urllib.error.HTTPError) as ei:
        urllib.request.urlopen(f"{server}/api/token", timeout=5)
    assert ei.value.code == 401
    assert json.loads(ei.value.read().decode("utf-8"))["code"] == "LAN_LOGIN_REQUIRED"


def test_lan_login_exchanges_code_for_token(lan_server: str):
    """口令换 token：换到的 token 能直接调 RPC。"""
    status, body = _lan_login(lan_server, LAN_CODE)
    assert status == 200 and body["token"] == TOKEN
    s, b = _rpc(lan_server, "echo", {"x": 1}, token=body["token"])
    assert s == 200 and b["payload"]["echo"]["x"] == 1


def test_lan_login_rejects_wrong_code(lan_server: str):
    status, body = _lan_login(lan_server, "wrong-code")
    assert status == 401 and body["code"] == "LAN_CODE_INVALID"


def test_lan_login_throttles_repeated_failures(lan_server: str):
    """同一来源连续失败达阈值 → 429 冷却（防口令爆破）。"""
    import bridge.server as srv_mod

    peer = "127.0.0.1"
    saved = srv_mod._LAN_FAILS.pop(peer, None)
    try:
        srv_mod._LAN_FAILS[peer] = [srv_mod._LAN_MAX_FAILS, time.time() + 300]
        status, body = _lan_login(lan_server, "whatever")
        assert status == 429 and body["code"] == "LAN_THROTTLED"
    finally:
        srv_mod._LAN_FAILS.pop(peer, None)
        if saved is not None:
            srv_mod._LAN_FAILS[peer] = saved


def test_cors_allowlist(server: str):
    """CORS 收敛：陌生 Origin 拿不到 ACAO（防任意网页读桥接响应）；自身源/dev 源放行。"""
    port = int(urlparse(server).port)
    # 自身源（同源 POST 也会带 Origin）→ 回显
    req = urllib.request.Request(f"{server}/api/ping")
    req.add_header("Origin", f"http://127.0.0.1:{port}")
    with urllib.request.urlopen(req, timeout=5) as r:
        assert r.headers.get("Access-Control-Allow-Origin") == f"http://127.0.0.1:{port}"
    # 陌生 Origin → 不下发 ACAO
    req = urllib.request.Request(f"{server}/api/ping")
    req.add_header("Origin", "https://evil.example")
    with urllib.request.urlopen(req, timeout=5) as r:
        assert r.headers.get("Access-Control-Allow-Origin") is None
    # 无 Origin（非浏览器客户端）→ 不需要 CORS 头
    with urllib.request.urlopen(f"{server}/api/ping", timeout=5) as r:
        assert r.headers.get("Access-Control-Allow-Origin") is None


def test_api_mcp_info_requires_token(server: str):
    """/api/mcp 的 GET 信息接口也要鉴权（此前免鉴权白送工具清单）。"""
    with pytest.raises(urllib.error.HTTPError) as ei:
        urllib.request.urlopen(f"{server}/api/mcp", timeout=5)
    assert ei.value.code == 401
    req = urllib.request.Request(f"{server}/api/mcp")
    req.add_header("X-Bridge-Token", TOKEN)
    with urllib.request.urlopen(req, timeout=5) as r:
        assert json.loads(r.read().decode("utf-8"))["ok"] is True
