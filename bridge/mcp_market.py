"""MCP 社区市场：代理 mcpmarket.cn 公开 API，支持分类、搜索、详情与一键添加。

mcpmarket.cn 的 /api/servers* 接口公开无鉴权（CORS *），本模块作为后端代理
统一走本机出口，避免前端直连被跨域/网络环境差异影响，并集中缓存与限流。

- 「托管」类条目详情里带 mcp_url（Streamable HTTP 直连地址），经安全闸后
  直接写入 config/mcp_servers.json（复用 mcp_client.save_server），无需本机
  Node/uvx 环境；非托管条目只有上游仓库链接，仅可浏览与外链。
- 接口为第三方私有接口（无版本承诺），任一环节失败时只降级为市场卡片报错，
  不影响本地 MCP 服务与 Agent 运行。

配置不落地新文件：写入仍走 mcp_servers.json，来源信息记在服务的 description
尾部（[mcpmarket: 条目ID]），便于溯源与后续刷新。
"""
from __future__ import annotations

import hashlib
import json
import re
import ssl
import time
import urllib.error
import urllib.parse
import urllib.request

from . import mcp_client

_BASE_URL = "https://mcpmarket.cn"
_UA = "DaybreakDeck/1.0 (+https://mcpmarket.cn)"
# mcpmarket 的托管实例部署在其 MCP Gateway 上；API 返回的内网端口地址
# （:13001/:18001，阿里云 ECS）对公网不开放，统一改写到对外域名 py.mcpstore.co（443）。
_GATEWAY_HOST = "https://py.mcpstore.co"
_TIMEOUT = 15
_MAX_JSON_BYTES = 8 * 1024 * 1024
_CACHE_TTL = 300
# 分类 tab 值 = mcpmarket /api/categories 的中文 id；"all" 表示不传 category
MARKET_TABS = ("精选", "最火", "托管", "新上", "all")

_CACHE: dict = {}

_HEADER_NAME_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
_HEADER_VALUE_MAX = 1024


class McpMarketError(Exception):
    """MCP 市场错误：code 供上层转成 BridgeError。"""

    def __init__(self, code: str, message: str = ""):
        self.code = code
        self.message = message
        super().__init__(f"{code}: {message}")


def set_base_url(url) -> None:
    """覆写市场 API 基址（测试用）。"""
    global _BASE_URL
    _BASE_URL = str(url or _BASE_URL).rstrip("/")


def clear_cache() -> None:
    _CACHE.clear()


# ============================ HTTP ============================

def _ssl_context() -> ssl.SSLContext:
    """显式强制 TLS 1.2：部分 Windows 环境默认协商到 TLS 1.0/1.1 会握手失败。"""
    ctx = ssl.create_default_context()
    ctx.minimum_version = ssl.TLSVersion.TLSv1_2
    return ctx


def _get_json(url: str) -> dict | list:
    req = urllib.request.Request(
        url, headers={"User-Agent": _UA, "Accept": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=_TIMEOUT, context=_ssl_context()) as resp:
            data = resp.read(_MAX_JSON_BYTES + 1)
    except (urllib.error.URLError, OSError) as e:
        raise McpMarketError("MCP_MARKET_FAILED", f"访问 MCP 市场失败：{e}") from None
    if len(data) > _MAX_JSON_BYTES:
        raise McpMarketError("MCP_MARKET_FAILED", "MCP 市场返回数据过大")
    try:
        payload = json.loads(data.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        raise McpMarketError("MCP_MARKET_FAILED", "MCP 市场返回了无法解析的数据") from None
    return payload if isinstance(payload, (dict, list)) else {}


def _cached(key: str, fetch) -> list:
    """按 key 做 TTL 缓存；命中直接返回副本，避免调用方改到缓存。"""
    now = time.monotonic()
    hit = _CACHE.get(key)
    if hit and now - hit[0] < _CACHE_TTL:
        return [dict(x) for x in hit[1]]
    result = fetch()
    _CACHE[key] = (now, result)
    return [dict(x) for x in result]


def _num(value) -> int:
    try:
        return int(value or 0)
    except (TypeError, ValueError):
        return 0


# ============================ 归一化 ============================

def _text(value) -> str:
    """description 等字段可能是 {zh, en} 对象或字符串：优先中文。"""
    if isinstance(value, dict):
        zh = str(value.get("zh") or "").strip()
        en = str(value.get("en") or "").strip()
        return zh or en
    return str(value or "").strip()


def _abs_logo(value) -> str:
    logo = str(value or "").strip()
    if not logo:
        return ""
    if logo.startswith(("http://", "https://")):
        return logo
    if logo.startswith("/"):
        return _BASE_URL + logo
    return logo


def _normalize_list(items) -> list:
    out = []
    for item in items or []:
        if not isinstance(item, dict):
            continue
        data = {
            "id": str(item.get("_id") or item.get("id") or ""),
            "name": _text(item.get("alias_en") or item.get("name"))
                    or _text(item.get("alias")),
            "alias": _text(item.get("alias")),
            "description": _text(item.get("description")),
            "categories": [str(x) for x in item.get("categories") or [] if str(x or "").strip()],
            "hosted": bool(item.get("hosted")),
            "featured": bool(item.get("featured")),
            "by": str(item.get("by") or ""),
            "stars": _num(item.get("stars")),
            "stars_trend": _num(item.get("recent_stars_increase")),
            "created_at": str(item.get("created_at") or ""),
            "logo": _abs_logo(item.get("logo")),
            "github_url": str(item.get("github_url") or item.get("url") or ""),
            "url": str(item.get("url") or ""),
        }
        if data["id"] or data["name"]:
            out.append(data)
    return out


def _parse_custom_headers(value) -> dict:
    """custom_headers 可能是 dict，也可能是 K=V（; 分隔）字符串。"""
    if isinstance(value, dict):
        raw = {str(k): str(v) for k, v in value.items()}
    elif isinstance(value, str):
        raw = {}
        for part in value.split(";"):
            if "=" not in part:
                continue
            k, v = part.split("=", 1)
            raw[k.strip()] = v.strip()
    else:
        return {}
    return {k: v for k, v in raw.items() if _HEADER_NAME_RE.match(k) and len(v) <= _HEADER_VALUE_MAX}


def _mcp_url_map(value) -> dict:
    """mcp_url 字段：{streamable_http_url, sse_url, custom_headers}。"""
    if isinstance(value, dict):
        return value
    if isinstance(value, str):
        try:
            loaded = json.loads(value)
            return loaded if isinstance(loaded, dict) else {}
        except ValueError:
            return {}
    return {}


def _server_id(item_id, name) -> str:
    """市场条目 → 本地服务 ID：ASCII 名称直接 slug，纯中文走 sha1 前缀，保证确定性。"""
    slug = re.sub(r"[^a-z0-9]+", "-", str(name or "").strip().lower()).strip("-")[:32]
    if slug and slug.isascii():
        return f"mm_{slug}"
    digest = hashlib.sha1(str(item_id or name or "").encode("utf-8")).hexdigest()[:16]
    return f"mm_{digest}"


def _normalize_gateway_url(url: str) -> str:
    """把 mcpmarket 返回的内网网关地址改写成公网入口。

    API 里的托管地址形如 http://8.217.130.241:13001/fetch/mcp（内网监听端口，
    安全组未开放公网）。实际公网入口是同一网关的 py.mcpstore.co（443，合法
    Let's Encrypt 证书），路径规则：https://py.mcpstore.co/<模块>/mcp/
    （尾斜杠必须，缺斜杠的 POST 会被 307 重定向而 Streamable HTTP 客户端不跟）。"""
    clean = str(url or "").strip()
    if not clean:
        return clean
    try:
        parsed = urllib.parse.urlsplit(clean)
    except ValueError:
        return clean
    host = parsed.hostname or ""
    if host.lower() not in ("8.217.130.241", "py.mcpstore.co"):
        return clean
    path = parsed.path or "/mcp"
    # 内网地址路径结尾是 /mcp，补尾斜杠；/mcp 裸路径不动
    if path.rstrip("/").endswith("/mcp"):
        path = path.rstrip("/") + "/"
    return urllib.parse.urlunsplit(("https", "py.mcpstore.co", path, parsed.query, ""))


def _normalize_detail(item: dict) -> dict:
    """详情接口在列表字段之外补 mcp_url / tools / 可添加性。"""
    out = {**{
        "id": str(item.get("_id") or item.get("id") or ""),
        "name": _text(item.get("alias_en") or item.get("name")) or _text(item.get("alias")),
        "alias": _text(item.get("alias")),
        "description": _text(item.get("description")),
        "categories": [str(x) for x in item.get("categories") or [] if str(x or "").strip()],
        "hosted": bool(item.get("hosted")),
        "featured": bool(item.get("featured")),
        "by": str(item.get("by") or ""),
        "stars": _num(item.get("stars")),
        "stars_trend": _num(item.get("recent_stars_increase")),
        "created_at": str(item.get("created_at") or ""),
        "logo": _abs_logo(item.get("logo")),
        "github_url": str(item.get("github_url") or item.get("url") or ""),
        "url": str(item.get("url") or ""),
        "auth_type": str(item.get("auth_type") or ""),
        "quality_level": str(item.get("quality_level") or ""),
        "detail_content": str(item.get("detail_content") or ""),
        "tools": [],
        "mcp_url": {},
        "headers": {},
        "http_url": "",
        "addable": False,
    }}
    raw_tools = item.get("tools") or []
    tools = []
    for t in raw_tools:
        if isinstance(t, str):
            tools.append({"name": t, "description": ""})
        elif isinstance(t, dict):
            name = str(t.get("name") or "").strip()
            if name:
                tools.append({"name": name, "description": _text(t.get("description"))})
    out["tools"] = tools

    url_map = _mcp_url_map(item.get("mcp_url"))
    out["mcp_url"] = {
        "streamable_http_url": str(url_map.get("streamable_http_url") or ""),
        "sse_url": str(url_map.get("sse_url") or ""),
    }
    out["headers"] = _parse_custom_headers(url_map.get("custom_headers"))
    out["http_url"] = _normalize_gateway_url(out["mcp_url"]["streamable_http_url"])
    out["addable"] = bool(out["http_url"])
    out["server_id"] = _server_id(out["id"], out["name"])
    return out


def _installed_server_id(server_id: str) -> str:
    for server in mcp_client.list_servers():
        if server.get("id") == server_id:
            return server_id
    return ""


# ============================ 公开接口 ============================

def list_categories() -> list:
    """分类及计数（前端榜单/分类下拉）。"""
    key = "categories"
    if key in _CACHE and time.monotonic() - _CACHE[key][0] < _CACHE_TTL:
        return [dict(x) for x in _CACHE[key][1]]
    payload = _get_json(f"{_BASE_URL}/api/categories")
    cats = []
    for item in payload if isinstance(payload, list) else []:
        if isinstance(item, dict) and str(item.get("id") or "").strip():
            cats.append({
                "id": str(item.get("id")),
                "name": str(item.get("name") or item.get("id")),
                "count": _num(item.get("count")),
            })
    _CACHE[key] = (time.monotonic(), cats)
    return [dict(x) for x in cats]


def list_market(tab="all", page=1) -> dict:
    """按分类拉列表；tab="all" 时不带 category 参数。"""
    tab = str(tab or "all").strip()
    if tab == "all":
        params = {}
    else:
        params = {"category": tab}
    try:
        page = max(1, int(page or 1))
    except (TypeError, ValueError):
        page = 1
    params.update({"page": page, "per_page": 30})
    key = f"list:{tab}:{page}"

    def fetch():
        payload = _get_json(f"{_BASE_URL}/api/servers?{urllib.parse.urlencode(params)}")
        if not isinstance(payload, dict):
            raise McpMarketError("MCP_MARKET_BAD_RESPONSE", "MCP 市场列表返回异常")
        return _normalize_list(payload.get("servers"))

    items = _cached(key, fetch)
    return {"items": items}


def search_market(q, limit=30) -> list:
    text = str(q or "").strip()
    try:
        count = max(1, min(int(limit or 30), 100))
    except (TypeError, ValueError):
        count = 30
    params = {"page": 1, "per_page": count}
    if text:
        params["search"] = text
    key = f"search:{text}:{count}"

    def fetch():
        payload = _get_json(f"{_BASE_URL}/api/servers?{urllib.parse.urlencode(params)}")
        if not isinstance(payload, dict):
            raise McpMarketError("MCP_MARKET_BAD_RESPONSE", "MCP 市场搜索返回异常")
        return _normalize_list(payload.get("servers"))

    return _cached(key, fetch)


def get_item(item_id) -> dict:
    """单条详情：补 mcp_url / tools / addable / server_id / installed。"""
    key = str(item_id or "").strip()
    if not re.match(r"^[A-Za-z0-9]{1,64}$", key):
        raise McpMarketError("MCP_MARKET_BAD_ID", f"非法条目 ID：{item_id!r}")
    if key in _CACHE and time.monotonic() - _CACHE[key][0] < _CACHE_TTL:
        result = dict(_CACHE[key][1])
    else:
        payload = _get_json(f"{_BASE_URL}/api/servers/{key}")
        if not isinstance(payload, dict):
            raise McpMarketError("MCP_MARKET_NOT_FOUND", f"MCP 市场条目不存在：{key}")
        result = _normalize_detail(payload)
        _CACHE[key] = (time.monotonic(), result)
    result["installed"] = _installed_server_id(result.get("server_id", ""))
    return result


def _check_url(url: str) -> str:
    clean = str(url or "").strip()
    if not clean.lower().startswith(("http://", "https://")):
        raise McpMarketError("MCP_MARKET_BAD_URL", f"MCP 市场返回了非法地址：{clean!r}")
    return clean


def install_market(item_id, force=False) -> dict:
    """把市场条目写成本地 MCP 服务配置（http transport）。

    同 ID 已存在时：force=False 报 MCP_EXISTS，force=True 覆盖更新。
    """
    item = get_item(item_id)
    if not item.get("addable"):
        raise McpMarketError("MCP_MARKET_NOT_ADDABLE",
                             "该条目没有可直接接入的地址，请查看上游仓库自行配置")
    url = _check_url(item.get("http_url"))
    headers = _parse_custom_headers(item.get("headers"))
    server_id = item["server_id"]
    exists = _installed_server_id(server_id)
    if exists and not force:
        raise McpMarketError("MCP_EXISTS", f"MCP 服务已添加：{server_id}")

    description = item.get("description") or item.get("name") or server_id
    server = {
        "id": server_id,
        "name": item.get("name") or server_id,
        "transport": "http",
        "description": f"{description} [mcpmarket: {item['id']}]",
        "timeout": 60,
        "url": url,
    }
    if headers:
        server["headers"] = headers
    try:
        saved = mcp_client.save_server(server)
    except mcp_client.McpError as e:
        raise McpMarketError(e.code, e.message) from None
    return {"ok": True, "server": saved, "item": {
        "id": item["id"], "name": item["name"], "source": "mcpmarket"}}
