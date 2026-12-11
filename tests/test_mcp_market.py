"""tests/test_mcp_market.py：MCP 市场（mcpmarket.cn）归一化、安全闸与一键添加。"""
from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from bridge import mcp_client  # noqa: E402
from bridge import mcp_market as mm  # noqa: E402

_REPO_ROOT = Path(__file__).resolve().parent.parent

_DETAIL = {
    "_id": "69664ed7aa5ba16728cbebaa",
    "alias": "Bing必应搜索",
    "alias_en": "Bing Dearch",
    "by": "yan5236",
    "categories": ["搜索"],
    "created_at": "2026-01-13T21:55:35Z",
    "description": {"en": "Bing search for AI", "zh": "必应中文搜索，免 API Key"},
    "featured": False,
    "hosted": True,
    "stars": 120,
    "recent_stars_increase": 9,
    "logo": "/static/logo_cache/bing.png",
    "github_url": "https://github.com/yan5236/bing-cn-mcp-server",
    "url": "https://github.com/yan5236/bing-cn-mcp-server",
    "auth_type": None,
    "mcp_url": {
        "sse_url": "http://8.217.130.241:13001/bing-cn-search/sse",
        "streamable_http_url": "http://8.217.130.241:13001/bing-cn-search/mcp",
        "custom_headers": "",
    },
    "mcp_config": None,
    "tools": [{"name": "search", "description": "搜索必应"}],
    "detail_content": "# 必应中文搜索 MCP 服务器",
}

_LIST = {"servers": [
    {
        "_id": "67f018a890965e7bf66b06b9",
        "alias": "Github",
        "alias_en": "Github",
        "by": "github",
        "categories": ["开发"],
        "created_at": "2025-03-04T16:42:04Z",
        "description": {"en": "GitHub MCP", "zh": "GitHub MCP 服务"},
        "featured": True,
        "has_instance": False,
        "hosted": True,
        "logo": "/static/logo_cache/github.png",
        "name": "github",
        "recent_stars_increase": 38,
        "stars": 35138,
        "url": "https://github.com/github/github-mcp-server",
    },
]}

_CATEGORIES = [
    {"count": 89499, "id": "全部", "name": "全部"},
    {"count": 96, "id": "托管", "name": "托管"},
]


def _fake_network(url):
    """按 URL 路由到 fixture，记录调用次数。"""
    _fake_network.calls.append(url)
    if url.startswith(mm._BASE_URL + "/api/servers/"):
        return dict(_DETAIL)
    if "/api/categories" in url:
        return list(_CATEGORIES)
    return json.loads(json.dumps(_LIST))


_fake_network.calls = []


@pytest.fixture
def iso_market(tmp_path):
    mcp_client.set_root(tmp_path)
    mm._CACHE.clear()
    mm.set_base_url("https://mcpmarket.cn")
    monkey = pytest.MonkeyPatch()
    monkey.setattr(mm, "_get_json", _fake_network)
    yield tmp_path
    monkey.undo()
    mm._CACHE.clear()
    mcp_client.set_root(_REPO_ROOT)


def test_normalize_list_prefers_chinese_and_abs_logo(iso_market):
    items = mm.list_market("最火")["items"]
    assert len(items) == 1
    item = items[0]
    assert item["name"] == "Github"
    assert item["description"] == "GitHub MCP 服务"
    assert item["logo"] == "https://mcpmarket.cn/static/logo_cache/github.png"
    assert item["stars"] == 35138
    assert item["stars_trend"] == 38
    assert item["hosted"] is True


def test_normalize_detail_addable_and_server_id(iso_market):
    item = mm.get_item("69664ed7aa5ba16728cbebaa")
    assert item["addable"] is True
    # 内网网关地址被改写到公网入口（尾斜杠补全）
    assert item["http_url"] == "https://py.mcpstore.co/bing-cn-search/mcp/"
    assert item["tools"] == [{"name": "search", "description": "搜索必应"}]
    assert item["server_id"].startswith("mm_")
    assert item["installed"] == ""


def test_gateway_url_rewrite_rules():
    assert mm._normalize_gateway_url("http://8.217.130.241:13001/fetch/mcp") \
        == "https://py.mcpstore.co/fetch/mcp/"
    assert mm._normalize_gateway_url("https://py.mcpstore.co/fetch/mcp") \
        == "https://py.mcpstore.co/fetch/mcp/"
    # 非网关地址（如第三方托管）原样返回
    assert mm._normalize_gateway_url("https://mcp.tikhub.io/xiaohongshu/mcp") \
        == "https://mcp.tikhub.io/xiaohongshu/mcp"
    assert mm._normalize_gateway_url("") == ""


def test_server_id_deterministic_and_cjk_fallback():
    assert mm._server_id("abc123", "fetch") == "mm_fetch"
    first = mm._server_id("abc123", "必应搜索")
    second = mm._server_id("abc123", "必应搜索")
    assert first == second
    assert first.startswith("mm_")
    assert mcp_client._ID_RE.match(first)


def test_headers_parsed_from_string_and_dict():
    assert mm._parse_custom_headers("K1=v1; K2=v2") == {"K1": "v1", "K2": "v2"}
    assert mm._parse_custom_headers({"x-api-key": "k"}) == {"x-api-key": "k"}
    # 非法 header 名被过滤
    assert mm._parse_custom_headers({"bad name": "v"}) == {}


def test_install_writes_mcp_server(iso_market):
    result = mm.install_market("69664ed7aa5ba16728cbebaa")
    assert result["ok"] is True
    server = result["server"]
    assert server["transport"] == "http"
    assert server["url"] == "https://py.mcpstore.co/bing-cn-search/mcp/"
    assert "mcpmarket" in server["description"]
    raw = json.loads(mcp_client._CONFIG_PATH.read_text(encoding="utf-8"))
    assert raw["servers"][0]["id"] == server["id"]


def test_install_requires_force_to_overwrite(iso_market):
    mm.install_market("69664ed7aa5ba16728cbebaa")
    with pytest.raises(mm.McpMarketError) as exc:
        mm.install_market("69664ed7aa5ba16728cbebaa")
    assert exc.value.code == "MCP_EXISTS"
    assert mm.install_market("69664ed7aa5ba16728cbebaa", force=True)["ok"] is True


def test_install_rejects_missing_url(iso_market, monkeypatch):
    detail = json.loads(json.dumps(_DETAIL))
    detail["mcp_url"] = {}

    def net(url):
        if url.startswith(mm._BASE_URL + "/api/servers/"):
            return detail
        return json.loads(json.dumps(_LIST))

    monkeypatch.setattr(mm, "_get_json", net)
    with pytest.raises(mm.McpMarketError) as exc:
        mm.install_market("69664ed7aa5ba16728cbebaa")
    assert exc.value.code == "MCP_MARKET_NOT_ADDABLE"


def test_install_rejects_bad_url_scheme(iso_market, monkeypatch):
    detail = json.loads(json.dumps(_DETAIL))
    detail["mcp_url"] = {"streamable_http_url": "file:///etc/passwd"}

    def net(url):
        if url.startswith(mm._BASE_URL + "/api/servers/"):
            return detail
        return json.loads(json.dumps(_LIST))

    monkeypatch.setattr(mm, "_get_json", net)
    with pytest.raises(mm.McpMarketError) as exc:
        mm.install_market("69664ed7aa5ba16728cbebaa")
    assert exc.value.code == "MCP_MARKET_BAD_URL"


def test_list_uses_cache(iso_market):
    _fake_network.calls.clear()
    mm.list_market("最火")
    mm.list_market("最火")
    list_hits = [u for u in _fake_network.calls if "api/servers" in u]
    assert len(list_hits) == 1


def test_categories_cached(iso_market):
    _fake_network.calls.clear()
    cats = mm.list_categories()
    mm.list_categories()
    assert cats[0]["id"] == "全部"
    cat_hits = [u for u in _fake_network.calls if "categories" in u]
    assert len(cat_hits) == 1
