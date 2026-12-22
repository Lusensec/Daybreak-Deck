"""通用设置 service：config/settings.json（桥接侧前后端共享的用户偏好，原子写）。

当前键：
  close_to_tray  「关闭后进入最小化」——开启时 顶栏关闭(X) / Alt+F4 → 窗口最小化并驻留托盘
                 （进程常驻，托盘菜单可重新唤回），而非退出进程。默认 False（关闭=退出，旧语义）。
  browser_devtools 「允许调试内置浏览器网页」——开启时原生 WebView2 的 AreDevToolsEnabled
                 为 True，且目标网页右键菜单追加「调试页面…」（打开 DevTools 窗口）。
                 默认 False；仅 Windows 窗口模式（原生 WebView2）生效。
  browser_home_url 「默认浏览器首页」——内置浏览器固定「首页」标签打开的网址。
                 默认 https://cn.bing.com/；保存后立即生效。
  agent_collapse_process 「Agent 运行结束后折叠思考与运行过程」——Agent 对话成功后前端折叠
                 该助手消息时间线中的思考块与工具明细行，只留最终正文。默认 True（折叠）。
  network_share 「允许局域网设备访问」——开启时内置 HTTP 服务绑定 0.0.0.0（监听全部网卡），
                 局域网其他设备可用浏览器直接访问 http://<本机IP>:端口/ 使用同一套前端与后端；
                 关闭时仅绑定 127.0.0.1（默认，安全）。鉴权仍走 X-Bridge-Token（机制不变）。
                 切换即时生效（重启 HTTP 服务，端口不变，窗口/SSE/广播不受影响）。
  command_env_paths 「命令搜索路径」——用户自定义的命令搜索目录列表（如 Node.js / Python 安装目录）。
                 MCP stdio 启动命令与 Agent 内置 run_command 工具查找命令时，
                 会将这些目录追加到 PATH 中搜索。默认空列表（仅用系统环境变量）。

设计对齐 shortcut_service / menu_service：
  - 相对项目根（frozen → exe 旁；开发 → 仓库根），set_root 供测试隔离
  - 原子写（临时文件 + os.replace），损坏/缺失 → 默认值（不抛）
  - 读无缓存：文件极小（<200B），每次读盘保证多进程/多端改动能即时看到
"""
from __future__ import annotations

import fnmatch
import ipaddress
import json
import os
import sys
import tempfile
import threading
from pathlib import Path
from typing import Any, Dict, Optional

# 项目根（bridge/settings_service.py → 上一级；frozen → exe 旁）
if getattr(sys, "frozen", False):
    _PROJECT_ROOT = Path(sys.executable).resolve().parent
else:
    _PROJECT_ROOT = Path(__file__).resolve().parent.parent
_SETTINGS_PATH = _PROJECT_ROOT / "config" / "settings.json"

# 默认值（新增键在此扩展）
_DEFAULTS: Dict[str, Any] = {
    "close_to_tray": False,
    "browser_devtools": False,
    "browser_home_url": "https://cn.bing.com/",
    "agent_collapse_process": True,
    "network_share": False,
    "command_env_paths": [],
    # 代理（访问国外站点 / 境外 LLM API / Agent 浏览器）：仅存代理服务器地址，无 enabled 开关；
    #   host 非空即"已配置"，由 Agent http_request 与内置浏览器 PAC 直接取用。
    #   protocol: http（HTTP CONNECT，可同时代理 http/https 出站）| socks5
    "proxy": {
        "protocol": "http",
        "host": "",
        "port": 0,
        "username": "",
        "password": "",
        # 生效范围：auto=国内域名直连、其余走代理；list=仅 domains 命中项走代理
        "scope": "auto",
        # 走代理的域名（支持 *. 通配与裸域名匹配其子域），如 ["*.google.com", "openai.com"]
        "domains": [],
    },
}

_PROXY_PROTOCOLS = ("http", "socks5")
# 生效范围：auto=国内直连、其余走代理；list=仅 domains 命中的走代理
_PROXY_SCOPES = ("auto", "list")


def _coerce_proxy(value: Any) -> Dict[str, Any]:
    """校验 proxy 嵌套 dict（缺字段补默认；只存地址，不含 enabled）。

    填写了 host 就必须给出 1-65535 的端口；host 留空视为未配置（允许保存）。
    scope=auto 时按国内域名直连、其余走代理；scope=list 时只对 domains 命中项走代理。
    """
    base = dict(_DEFAULTS["proxy"])
    if isinstance(value, dict):
        base.update({k: value.get(k, base[k]) for k in base})
    elif value is None:
        pass
    else:
        raise SettingsError("SETTINGS_INVALID", "proxy 需要对象")
    proto = str(base.get("protocol") or "http").lower()
    if proto not in _PROXY_PROTOCOLS:
        raise SettingsError("SETTINGS_INVALID", f"proxy.protocol 需为 {'/'.join(_PROXY_PROTOCOLS)}")
    scope = str(base.get("scope") or "auto").lower()
    if scope not in _PROXY_SCOPES:
        raise SettingsError("SETTINGS_INVALID", f"proxy.scope 需为 {'/'.join(_PROXY_SCOPES)}")
    try:
        port = int(base.get("port") or 0)
    except (TypeError, ValueError):
        raise SettingsError("SETTINGS_INVALID", "proxy.port 需为整数")
    raw_domains = base.get("domains")
    if raw_domains is None:
        raw_domains = []
    if not isinstance(raw_domains, list):
        raise SettingsError("SETTINGS_INVALID", "proxy.domains 需为字符串数组")
    domains: list[str] = []
    for item in raw_domains:
        text = str(item or "").strip().lower()
        if text and text not in domains:
            domains.append(text)
    base["protocol"] = proto
    base["scope"] = scope
    base["domains"] = domains
    base["port"] = port
    base["host"] = str(base.get("host") or "").strip()
    base["username"] = str(base.get("username") or "").strip()
    base["password"] = str(base.get("password") or "")
    if base["host"] and not (1 <= port <= 65535):
        raise SettingsError("SETTINGS_INVALID", "填写代理主机需同时给出 1-65535 的端口")
    return base


def set_root(root) -> None:
    """覆写项目根（测试用临时目录，避免污染真实 config/）。"""
    global _PROJECT_ROOT, _SETTINGS_PATH
    _PROJECT_ROOT = Path(root)
    _SETTINGS_PATH = _PROJECT_ROOT / "config" / "settings.json"


class SettingsError(Exception):
    def __init__(self, code: str, message: str = ""):
        self.code = code
        self.message = message
        super().__init__(f"{code}: {message}")


def _atomic_write(path: Path, obj) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), prefix=".settings_")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(obj, f, ensure_ascii=False, indent=4)
        os.replace(tmp, path)
    except Exception:
        if os.path.exists(tmp):
            os.remove(tmp)
        raise


def _raw() -> dict:
    """读盘（缺失/损坏 → {}；调用方叠加默认值）。"""
    try:
        data = json.loads(_SETTINGS_PATH.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (FileNotFoundError, json.JSONDecodeError, OSError):
        return {}


def get_all() -> dict:
    """全部设置（叠加默认值；文件缺失 = 全默认）。"""
    out = dict(_DEFAULTS)
    out.update(_raw())
    return out


def _coerce(key: str, value: Any) -> Any:
    """按默认值类型做轻量校验（bool 键只接受真实 bool，拒绝字符串 "false" 类噪声）。"""
    if key not in _DEFAULTS:
        raise SettingsError("SETTINGS_KEY_INVALID", f"未知设置项 {key}")
    default = _DEFAULTS[key]
    if isinstance(default, dict):
        return _coerce_proxy(value)
    if isinstance(default, bool):
        if not isinstance(value, bool):
            raise SettingsError("SETTINGS_INVALID", f"设置项 {key} 需要布尔值")
        return value
    if isinstance(default, str):
        if not isinstance(value, str) or not value.strip():
            raise SettingsError("SETTINGS_INVALID", f"设置项 {key} 需要非空字符串")
        return value.strip()
    if isinstance(default, list):
        if not isinstance(value, list):
            raise SettingsError("SETTINGS_INVALID", f"设置项 {key} 需要列表")
        for i, item in enumerate(value):
            if not isinstance(item, str) or not item.strip():
                raise SettingsError("SETTINGS_INVALID", f"设置项 {key}[{i}] 需要非空字符串")
        return [item.strip() for item in value]
    return value


def set(patch: dict) -> dict:
    """读-改-写（原子）；未知键/类型错抛 SettingsError。返回写入后的全量。"""
    if not isinstance(patch, dict) or not patch:
        raise SettingsError("SETTINGS_INVALID", "payload 必须为非空对象")
    with _write_guard:
        data = dict(_DEFAULTS)
        data.update(_raw())
        for k, v in patch.items():
            data[k] = _coerce(str(k), v)
        _atomic_write(_SETTINGS_PATH, data)
        return data


# 读-改-写串行锁（跨连接并发 settings.set 不互吃写一半的文件）
_write_guard = threading.Lock()


# ---------------------------------------------------------------- 代理
def proxy_config() -> Dict[str, Any]:
    """归一化的代理地址配置（叠加默认；host 为空 = 未配置，字段仍在）。"""
    p = get_all().get("proxy")
    return _coerce_proxy(p) if p is not None else dict(_DEFAULTS["proxy"])


def proxy_spec() -> Optional[Dict[str, Any]]:
    """有效代理规格：已配置（host 非空）返回 dict，未配置返回 None。"""
    p = proxy_config()
    if not p.get("host"):
        return None
    return p


def _cred(host: str, port: int, username: str, password: str) -> str:
    cred = f"{username}:{password}@" if username else ""
    return f"{cred}{host}:{port}"


def proxy_http_url(spec: Dict[str, Any]) -> str:
    """http/https 型代理 URL（供 urllib ProxyHandler）：http://[cred@]host:port。

    仅用于 protocol=http 的 spec；socks5 由 Agent 侧经 PySocks 处理。"""
    host = str(spec.get("host") or "").strip()
    port = int(spec.get("port") or 0)
    return f"http://{_cred(host, port, str(spec.get('username') or ''), str(spec.get('password') or ''))}"


def proxy_pac_script() -> str:
    """生成 PAC 脚本（内置浏览器 --proxy-pac-url 取用）。

    - 未配置代理 → 全 DIRECT（浏览器保持直连，不报错）；
    - scope=auto：国内域名（.cn）与内网/本机直连，其余走代理；
    - scope=list：仅 domains 命中项走代理，其余直连（列表为空 = 全直连）；
    - 末尾附 `; DIRECT` 兜底：代理不可用时 Chromium 自动回落直连，避免整页白屏；
    - 只做字符串匹配（不调用 dnsResolve），不引入本地 DNS 解析；
    - PAC 返回串放不下用户名/密码 → 认证代理不支持（浏览器侧限制）。"""
    spec = proxy_spec()
    if not spec:
        return 'function FindProxyForURL(url, host) { return "DIRECT"; }'
    host = str(spec.get("host") or "").strip()
    port = int(spec.get("port") or 0)
    scheme = ("SOCKS5" if str(spec.get("protocol") or "http").lower() == "socks5"
              else "PROXY")
    route = f"{scheme} {host}:{port}; DIRECT"
    # 本机/内网恒直连（两种范围都适用）。注意：这里只给出"条件主体"，
    # 外层括号由下面的 f-string 统一包围，避免出现 `...)) || x)` 这类语法错误
    # （PAC 有语法错误时 Chromium 会静默回落 DIRECT，浏览器就不走代理了）。
    local = """!host ||
      isPlainHostName(host) ||
      host == "localhost" ||
      dnsDomainIs(host, ".local") ||
      shExpMatch(host, "10.*") ||
      shExpMatch(host, "127.*") ||
      shExpMatch(host, "192.168.*") ||
      shExpMatch(host, "172.1[6-9].*") ||
      shExpMatch(host, "172.2[0-9].*") ||
      shExpMatch(host, "172.3[0-1].*")"""
    if str(spec.get("scope") or "auto") == "list":
        conds = [_pac_domain_condition(str(d)) for d in (spec.get("domains") or [])]
        conds = [c for c in conds if c]
        if not conds:
            return ('function FindProxyForURL(url, host) { return "DIRECT"; }')
        match = " ||\n      ".join(conds)
        return f"""function FindProxyForURL(url, host) {{
  if ({local}) {{
    return "DIRECT";
  }}
  if ({match}) {{
    return "{route}";
  }}
  return "DIRECT";
}}"""
    return f"""function FindProxyForURL(url, host) {{
  if ({local} ||
      dnsDomainIs(host, ".cn")) {{
    return "DIRECT";
  }}
  return "{route}";
}}"""


def _pac_domain_condition(pattern: str) -> str:
    """把一条域名规则转成 PAC 条件表达式。

    - `*.example.com` → 所有子域（shExpMatch）
    - `example.com`   → 自身 + 所有子域
    """
    text = str(pattern or "").strip().lower()
    if not text:
        return ""
    if any(ch in text for ch in "*?[]"):
        return f'shExpMatch(host, "{text}")'
    return f'(host == "{text}" || dnsDomainIs(host, ".{text}"))'


def _domain_matches(host: str, pattern: str) -> bool:
    """Python 侧域名匹配（与 PAC 规则一致）：裸域名匹配自身与子域，含通配符按 fnmatch。"""
    h = str(host or "").strip().lower().rstrip(".")
    p = str(pattern or "").strip().lower().rstrip(".")
    if not h or not p:
        return False
    if any(ch in p for ch in "*?[]"):
        return fnmatch.fnmatchcase(h, p) or fnmatch.fnmatchcase(h, p.lstrip("*."))
    return h == p or h.endswith("." + p)


def proxy_host_routed(host: str) -> bool:
    """该目标 host 是否应走代理（浏览器与 http_request 共用同一套判定）。

    - 未配置代理 → False；
    - scope=auto：本机/内网/.cn 直连，其余 True；
    - scope=list：命中 domains 才 True（列表为空 → 全直连）。"""
    return host_routed_by_spec(proxy_spec(), host)


def host_routed_by_spec(spec: Optional[Dict[str, Any]], host: str) -> bool:
    """按给定代理规格判定目标 host 是否需要走代理（不重新读配置，便于测试与复用）。"""
    if not spec:
        return False
    h = str(host or "").strip().lower().rstrip(".")
    if not h or h == "localhost" or h.endswith(".local"):
        return False
    try:
        ip = ipaddress.ip_address(h)
        if ip.is_private or ip.is_loopback or ip.is_link_local:
            return False
    except ValueError:
        pass
    if str(spec.get("scope") or "auto") == "list":
        return any(_domain_matches(h, d) for d in (spec.get("domains") or []))
    return not h.endswith(".cn")
