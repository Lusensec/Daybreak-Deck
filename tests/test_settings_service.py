"""tests/test_settings_service.py：v2.0.15 通用设置 service（config/settings.json 原子读写）。

覆盖：
  1. 缺文件 → 全默认（close_to_tray=False）
  2. set 合法布尔 → 原子落盘 + 返回全量
  3. set 非布尔 / 未知键 / 空 payload → SettingsError 且不写盘
  4. 损坏 JSON → 读默认（不抛）
  5. 主程序 resolve_close_action 判定（关窗动作纯函数）
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import pytest  # noqa: E402

from bridge import settings_service  # noqa: E402
from bridge.main import resolve_close_action  # noqa: E402


@pytest.fixture
def iso_root(tmp_path, monkeypatch):
    settings_service.set_root(tmp_path)
    yield tmp_path
    settings_service.set_root(Path(__file__).resolve().parent.parent / "bridge" / "..")


def test_missing_file_defaults(iso_root):
    assert settings_service.get_all() == {
        "close_to_tray": False,
        "browser_devtools": False,
        "browser_home_url": "https://cn.bing.com/",
        "agent_collapse_process": True,
        "network_share": False,
        "command_env_paths": [],
        "proxy": {
            "protocol": "http", "host": "",
            "port": 0, "username": "", "password": "",
            "scope": "auto", "domains": [],
        },
    }


def test_set_bool_roundtrip(iso_root):
    r = settings_service.set({"close_to_tray": True})
    assert r["close_to_tray"] is True
    assert settings_service.get_all()["close_to_tray"] is True
    # 原子写：文件是合法 JSON
    raw = json.loads((iso_root / "config" / "settings.json").read_text(encoding="utf-8"))
    assert raw["close_to_tray"] is True


def test_set_devtools_roundtrip(iso_root):
    """browser_devtools 与 close_to_tray 同为布尔键，可独立读写。"""
    r = settings_service.set({"browser_devtools": True})
    assert r["browser_devtools"] is True
    assert r["close_to_tray"] is False
    assert settings_service.get_all()["browser_devtools"] is True


def test_set_home_url_roundtrip(iso_root):
    """browser_home_url 为非空字符串键，写入前去首尾空白。"""
    r = settings_service.set({"browser_home_url": "  https://example.com/  "})
    assert r["browser_home_url"] == "https://example.com/"
    assert settings_service.get_all()["browser_home_url"] == "https://example.com/"
    # 空字符串 / 非字符串拒绝
    with pytest.raises(settings_service.SettingsError):
        settings_service.set({"browser_home_url": "   "})
    with pytest.raises(settings_service.SettingsError):
        settings_service.set({"browser_home_url": 123})


def test_set_agent_collapse_process_default_true(iso_root):
    """agent_collapse_process 默认值为 True（折叠），未写盘时即取默认。"""
    assert settings_service.get_all()["agent_collapse_process"] is True


def test_set_agent_collapse_process_roundtrip(iso_root):
    """设为 False 后 get_all 返回 False，且落盘文件 JSON 含该键为 false。"""
    r = settings_service.set({"agent_collapse_process": False})
    assert r["agent_collapse_process"] is False
    assert settings_service.get_all()["agent_collapse_process"] is False
    raw = json.loads((iso_root / "config" / "settings.json").read_text(encoding="utf-8"))
    assert raw["agent_collapse_process"] is False


def test_set_rejects_invalid(iso_root):
    with pytest.raises(settings_service.SettingsError) as e1:
        settings_service.set({"close_to_tray": "true"})  # 字符串噪声拒绝
    assert e1.value.code == "SETTINGS_INVALID"
    with pytest.raises(settings_service.SettingsError) as e2:
        settings_service.set({"no_such_key": 1})
    assert e2.value.code == "SETTINGS_KEY_INVALID"
    with pytest.raises(settings_service.SettingsError):
        settings_service.set({})
    # 拒绝路径未写盘
    assert not (iso_root / "config" / "settings.json").exists()


def test_corrupt_file_falls_back_to_defaults(iso_root):
    p = iso_root / "config" / "settings.json"
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text("{not json", encoding="utf-8")
    assert settings_service.get_all() == {
        "close_to_tray": False,
        "browser_devtools": False,
        "browser_home_url": "https://cn.bing.com/",
        "agent_collapse_process": True,
        "network_share": False,
        "command_env_paths": [],
        "proxy": {
            "protocol": "http", "host": "",
            "port": 0, "username": "", "password": "",
            "scope": "auto", "domains": [],
        },
    }
    # 损坏文件仍可被 set 覆盖修复
    assert settings_service.set({"close_to_tray": True})["close_to_tray"] is True


def test_set_command_env_paths_roundtrip(iso_root):
    """command_env_paths 为字符串列表键，写入后各元素去首尾空白。"""
    r = settings_service.set({"command_env_paths": ["  C:/Program Files/nodejs  ", "D:/tools/python"]})
    assert r["command_env_paths"] == ["C:/Program Files/nodejs", "D:/tools/python"]
    assert settings_service.get_all()["command_env_paths"] == ["C:/Program Files/nodejs", "D:/tools/python"]
    # 拒绝非列表 / 含空字符串
    with pytest.raises(settings_service.SettingsError):
        settings_service.set({"command_env_paths": "C:/Program Files/nodejs"})
    with pytest.raises(settings_service.SettingsError):
        settings_service.set({"command_env_paths": ["C:/ok", "   "]})


def test_resolve_close_action_matrix():
    """关窗动作判定（v2.0.15 核心语义）。"""
    assert resolve_close_action(True, True) == "minimize"   # 开启 + 有窗口 → 最小化驻留
    assert resolve_close_action(True, False) == "quit"      # 开启但无窗口（服务形态）→ 退出
    assert resolve_close_action(False, True) == "quit"     # 未开启（默认）→ 退出（旧语义）
    assert resolve_close_action(False, False) == "quit"


# ============================ 请求代理（proxy） ============================

def _proxy(**kw) -> dict:
    base = {"protocol": "http", "host": "",
            "port": 0, "username": "", "password": "",
            "scope": "auto", "domains": []}
    base.update(kw)
    return base


def _balanced_parens(script: str) -> bool:
    """括号配平检查（忽略双引号字符串内容）——PAC 语法错误会让 Chromium 静默直连。"""
    depth = 0
    in_str = False
    i = 0
    while i < len(script):
        ch = script[i]
        if in_str:
            if ch == "\\":
                i += 2
                continue
            if ch == '"':
                in_str = False
        elif ch == '"':
            in_str = True
        elif ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
            if depth < 0:
                return False
        i += 1
    return depth == 0 and not in_str


def test_proxy_default_spec_none(iso_root):
    """未配置（host 空）时 proxy_spec() 返回 None；proxy_config 暴露默认块。"""
    assert settings_service.get_all()["proxy"] == _proxy()
    assert settings_service.proxy_spec() is None


def test_proxy_http_roundtrip(iso_root):
    r = settings_service.set({"proxy": _proxy(host="127.0.0.1", port=7890)})
    assert r["proxy"] == _proxy(host="127.0.0.1", port=7890)
    spec = settings_service.proxy_spec()
    assert spec["protocol"] == "http" and spec["host"] == "127.0.0.1" and spec["port"] == 7890
    assert settings_service.proxy_http_url(spec) == "http://127.0.0.1:7890"


def test_proxy_http_url_with_credentials(iso_root):
    settings_service.set({
        "proxy": _proxy(host="proxy.example", port=8443,
                        username="alice", password="s3cret"),
    })
    spec = settings_service.proxy_spec()
    assert settings_service.proxy_http_url(spec) == "http://alice:s3cret@proxy.example:8443"


def test_proxy_socks5_spec(iso_root):
    """socks5：spec 协议为 socks5（浏览器走 PAC SOCKS5；http_request 需 PySocks）。"""
    settings_service.set({"proxy": _proxy(protocol="socks5", host="10.0.0.5", port=1080)})
    spec = settings_service.proxy_spec()
    assert spec["protocol"] == "socks5"
    assert spec["host"] == "10.0.0.5" and spec["port"] == 1080


def test_proxy_empty_host_allowed_and_spec_none(iso_root):
    """host 留空可保存（视为未配置），proxy_spec() 返 None。"""
    settings_service.set({"proxy": _proxy(port=7890)})  # 无 host
    assert settings_service.proxy_spec() is None


def test_proxy_host_requires_valid_port(iso_root):
    with pytest.raises(settings_service.SettingsError):
        settings_service.set({"proxy": _proxy(host="1.2.3.4")})            # 缺 port
    with pytest.raises(settings_service.SettingsError):
        settings_service.set({"proxy": _proxy(host="1.2.3.4", port=99999)})  # 端口越界
    with pytest.raises(settings_service.SettingsError):
        settings_service.set({"proxy": _proxy(host="1.2.3.4", port=0)})     # 端口 0


def test_proxy_rejects_invalid_protocol(iso_root):
    for bad in ("ftp", "https", "socks4"):
        with pytest.raises(settings_service.SettingsError):
            settings_service.set({"proxy": _proxy(protocol=bad, host="1.2.3.4", port=80)})


def test_proxy_rejects_non_dict(iso_root):
    with pytest.raises(settings_service.SettingsError):
        settings_service.set({"proxy": "http://x"})


def test_pac_script_auto_is_syntactically_balanced(iso_root):
    """auto 分支的括号必须配平（PAC 语法错误会让 Chromium 静默回落直连）。"""
    settings_service.set({"proxy": _proxy(host="127.0.0.1", port=7897)})
    pac = settings_service.proxy_pac_script()
    assert _balanced_parens(pac), pac
    assert 'if (!host ||' in pac
    assert 'dnsDomainIs(host, ".cn")) {' in pac


def test_pac_script_list_is_syntactically_balanced(iso_root):
    settings_service.set({"proxy": _proxy(host="127.0.0.1", port=7897, scope="list",
                                          domains=["*.google.com", "openai.com"])})
    pac = settings_service.proxy_pac_script()
    assert _balanced_parens(pac), pac


def test_pac_script_all_direct_when_unconfigured(iso_root):
    """未配置代理 → PAC 恒返回 DIRECT（浏览器保持直连）。"""
    pac = settings_service.proxy_pac_script()
    assert "FindProxyForURL" in pac
    assert pac.count("DIRECT") == 1
    assert "PROXY" not in pac and "SOCKS5" not in pac


def test_pac_script_http_routes_foreign_through_proxy(iso_root):
    """http 代理 → 国内/内网直连，其余 PROXY，并带 DIRECT 兜底。"""
    settings_service.set({"proxy": _proxy(host="127.0.0.1", port=7897)})
    pac = settings_service.proxy_pac_script()
    assert "PROXY 127.0.0.1:7897; DIRECT" in pac
    assert 'dnsDomainIs(host, ".cn")' in pac
    assert 'shExpMatch(host, "192.168.*")' in pac
    assert "dnsResolve" not in pac  # 不做本地 DNS 解析


def test_pac_script_socks5_scheme(iso_root):
    settings_service.set({"proxy": _proxy(protocol="socks5", host="10.0.0.5", port=1080)})
    pac = settings_service.proxy_pac_script()
    assert "SOCKS5 10.0.0.5:1080; DIRECT" in pac
    assert "PROXY" not in pac


def test_pac_script_has_no_credentials(iso_root):
    """PAC 返回串放不下账号密码（浏览器侧限制，需明确不泄漏到脚本里）。"""
    settings_service.set({"proxy": _proxy(host="proxy.example", port=8443,
                                          username="alice", password="s3cret")})
    pac = settings_service.proxy_pac_script()
    assert "alice" not in pac and "s3cret" not in pac
    assert "PROXY proxy.example:8443; DIRECT" in pac


def test_pac_script_list_scope_only_matches_domains(iso_root):
    """仅指定域名：命中列表走代理，其余显式 DIRECT；裸域名同时覆盖子域。"""
    settings_service.set({"proxy": _proxy(host="127.0.0.1", port=7897,
                                          scope="list",
                                          domains=["*.google.com", "openai.com"])})
    pac = settings_service.proxy_pac_script()
    assert 'shExpMatch(host, "*.google.com")' in pac
    assert '(host == "openai.com" || dnsDomainIs(host, ".openai.com"))' in pac
    # 多条规则之间必须用 || 连接（否则只剩最后一条生效）
    assert '" ||' in pac
    assert "PROXY 127.0.0.1:7897; DIRECT" in pac
    assert 'return "DIRECT";' in pac


def test_pac_script_list_scope_empty_domains_all_direct(iso_root):
    settings_service.set({"proxy": _proxy(host="127.0.0.1", port=7897, scope="list")})
    pac = settings_service.proxy_pac_script()
    assert "PROXY" not in pac
    assert pac.count("DIRECT") == 1


def test_proxy_scope_rejects_invalid(iso_root):
    with pytest.raises(settings_service.SettingsError):
        settings_service.set({"proxy": _proxy(scope="weird")})
    with pytest.raises(settings_service.SettingsError):
        settings_service.set({"proxy": _proxy(domains="google.com")})


def test_proxy_domains_normalized(iso_root):
    settings_service.set({"proxy": _proxy(domains=[" Google.com ", "", "google.com",
                                                   "*.OPENAI.com"])})
    assert settings_service.get_all()["proxy"]["domains"] == [
        "google.com", "*.openai.com"]


def test_host_routed_by_spec_auto(iso_root):
    spec = _proxy(host="127.0.0.1", port=7897)
    assert settings_service.host_routed_by_spec(spec, "www.google.com") is True
    assert settings_service.host_routed_by_spec(spec, "www.baidu.com.cn") is False
    assert settings_service.host_routed_by_spec(spec, "localhost") is False
    assert settings_service.host_routed_by_spec(spec, "192.168.1.10") is False
    assert settings_service.host_routed_by_spec(spec, "intranet.local") is False
    assert settings_service.host_routed_by_spec(None, "www.google.com") is False


def test_host_routed_by_spec_list(iso_root):
    spec = _proxy(host="127.0.0.1", port=7897, scope="list",
                  domains=["*.google.com", "openai.com"])
    assert settings_service.host_routed_by_spec(spec, "www.google.com") is True
    assert settings_service.host_routed_by_spec(spec, "api.openai.com") is True
    assert settings_service.host_routed_by_spec(spec, "openai.com") is True
    assert settings_service.host_routed_by_spec(spec, "www.baidu.com") is False
    # 空列表 = 全直连
    empty = _proxy(host="127.0.0.1", port=7897, scope="list")
    assert settings_service.host_routed_by_spec(empty, "www.google.com") is False
