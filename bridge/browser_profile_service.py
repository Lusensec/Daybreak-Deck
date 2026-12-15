"""浏览器 Profile 注册表服务：config/browser_profiles.json 的 CRUD 与磁盘用量统计。

多 profile 支持：
  - shared（默认）：dir = browser-webview2（相对 data/），不可改名/删除
  - 用户 profile：dir = browser-profiles/<id>（相对 data/）

设计对齐 settings_service / menu_service：
  - 相对项目根（frozen → exe 旁；开发 → 仓库根），set_root 供测试隔离
  - 原子写（tempfile.mkstemp + os.replace），损坏/缺失 → seed 默认 shared 条目
  - threading.RLock 串行读写，与 native_browser._LOCK 独立
  - 磁盘用量用 os.walk 累加文件 size（不用 shutil.disk_usage，后者返回分区大小）；
    超时 5s 保护（threading.Timer 中断），超时返回 None
"""
from __future__ import annotations

import json
import os
import re
import shutil
import sys
import tempfile
import threading
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional

# 项目根（bridge/browser_profile_service.py → 上一级；frozen → exe 旁）
if getattr(sys, "frozen", False):
    _ROOT = Path(sys.executable).resolve().parent
else:
    _ROOT = Path(__file__).resolve().parent.parent

_PROFILES_PATH = _ROOT / "config" / "browser_profiles.json"
_DATA_DIR = _ROOT / "data"

# profile ID 校验：小写字母/数字/连字符，1~64 位
_ID_RE = re.compile(r"^[a-z0-9-]{1,64}$")
_RESERVED_IDS = frozenset({"shared"})

# 磁盘用量统计超时（秒）；超大 profile 目录避免阻塞 HTTP 请求
_DISK_MB_TIMEOUT = 5.0


def set_root(root) -> None:
    """覆写项目根（测试用临时目录，避免污染真实 config/ 与 data/）。"""
    global _ROOT, _PROFILES_PATH, _DATA_DIR
    _ROOT = Path(root)
    _PROFILES_PATH = _ROOT / "config" / "browser_profiles.json"
    _DATA_DIR = _ROOT / "data"


class BrowserProfileError(Exception):
    def __init__(self, code: str, message: str = ""):
        self.code = code
        self.message = message
        super().__init__(f"{code}: {message}")


# ---------------------------------------------------------------- 线程锁
# 与 native_browser._LOCK 独立（本服务不涉及 WebView2 UI 线程）
_LOCK = threading.RLock()


# ---------------------------------------------------------------- 原子写
def _atomic_write_json(path: Path, obj) -> None:
    """tempfile.mkstemp + os.replace（与 menu_service / agent_profile_service 一致）。"""
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), prefix=".bprofile_")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(obj, f, ensure_ascii=False, indent=4)
        os.replace(tmp, path)
    except Exception:
        if os.path.exists(tmp):
            os.remove(tmp)
        raise


# ---------------------------------------------------------------- 读
def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="microseconds")


def _seed_profile() -> dict:
    """首次 seed 的 shared 条目。"""
    return {
        "id": "shared",
        "name": "共享 profile（默认）",
        "dir": "browser-webview2",
        "is_shared": True,
        "user_agent": "",
        "created_at": _now(),
        "last_used_at": "",
    }


def _load() -> dict:
    """读注册表；文件不存在或损坏时 seed 默认 shared 条目并立即持久化（不抛）。"""
    with _LOCK:
        try:
            data = json.loads(_PROFILES_PATH.read_text(encoding="utf-8"))
        except (FileNotFoundError, json.JSONDecodeError, OSError):
            data = None
        if not isinstance(data, dict) or not isinstance(data.get("profiles"), list):
            data = {"version": 1, "profiles": [_seed_profile()]}
            _save(data)  # 首次 seed 立即落盘
            return data
        # 确保 shared 条目始终存在（防止用户手动删掉）
        ids = {p.get("id") for p in data["profiles"] if isinstance(p, dict)}
        if "shared" not in ids:
            data["profiles"].insert(0, _seed_profile())
            _save(data)
        return data


def _save(data: dict) -> None:
    with _LOCK:
        _atomic_write_json(_PROFILES_PATH, data)


def _find_profile(profiles: list, profile_id: str) -> Optional[dict]:
    for p in profiles:
        if isinstance(p, dict) and p.get("id") == profile_id:
            return p
    return None


def _check_id(profile_id: str) -> str:
    """校验 profile ID 格式（保留字检查由 create_profile 自行处理）。"""
    text = str(profile_id or "").strip()
    if not _ID_RE.match(text):
        raise BrowserProfileError("PROFILE_BAD_ID", f"非法 profile ID：{profile_id!r}")
    return text


# ---------------------------------------------------------------- 磁盘用量
def _disk_mb(profile_dir: Path) -> Optional[float]:
    """统计目录总大小（MB，1 位小数）；超时 5s 返回 None；目录不存在 → 0.0。"""
    if not profile_dir.is_dir():
        return 0.0

    result: dict = {}

    def _walk():
        total = 0
        for dirpath, _dirnames, filenames in os.walk(profile_dir):
            for fn in filenames:
                fp = os.path.join(dirpath, fn)
                try:
                    total += os.path.getsize(fp)
                except OSError:
                    pass
        result["bytes"] = total

    t = threading.Thread(target=_walk, daemon=True)
    t.start()
    timer = threading.Timer(_DISK_MB_TIMEOUT, lambda: None)
    # Timer 只用于超时后标记；walk 线程是 daemon，超时后直接丢弃结果
    timer.start()
    t.join(timeout=_DISK_MB_TIMEOUT)
    timer.cancel()

    if t.is_alive():
        # 超时：walk 仍在后台跑（daemon 线程，不阻塞进程退出）
        return None
    return round(result.get("bytes", 0) / (1024 * 1024), 1)


# ---------------------------------------------------------------- slug
def _slug(name: str) -> str:
    """名称 → 小写 ASCII slug（非字母数字 → 连字符，折叠连续连字符，去首尾连字符）。"""
    text = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")
    return text or "profile"


# ---------------------------------------------------------------- 公共 API
def list_profiles() -> list[dict]:
    """返回所有 profile 列表，每条附带 disk_mb 字段（os.walk 统计 data/<dir>）。"""
    with _LOCK:
        data = _load()
        profiles = data.get("profiles", [])
    out = []
    for p in profiles:
        if not isinstance(p, dict):
            continue
        dir_rel = str(p.get("dir", ""))
        entry = {
            "id": str(p.get("id", "")),
            "name": str(p.get("name", "")),
            "dir": dir_rel,
            "is_shared": bool(p.get("is_shared", False)),
            "user_agent": str(p.get("user_agent", "")),
            "created_at": str(p.get("created_at", "")),
            "last_used_at": str(p.get("last_used_at", "")),
            "disk_mb": _disk_mb(_DATA_DIR / dir_rel),
            # 扩展白名单（None = 默认全部启用项；list = 白名单；[] = 全关）
            "extensions": p.get("extensions"),
            # 数据目录的绝对路径（便于用户在设置页直接查看/辨别各 profile 的存储位置）
            "dir_abs": str(_DATA_DIR / dir_rel) if dir_rel else "",
        }
        out.append(entry)
    return out


def create_profile(name: str, user_agent: str = "") -> dict:
    """新建 profile；id = slug(name) + '-' + uuid4().hex[:6]。

    同名（不区分大小写）已存在时抛 PROFILE_NAME_EXISTS。
    """
    name = (name or "").strip()
    if not name:
        raise BrowserProfileError("PROFILE_INVALID", "profile 名称不能为空")
    user_agent = (user_agent or "").strip()

    with _LOCK:
        data = _load()
        profiles = data["profiles"]
        # 保留字检查（slug 结果不可等于保留 ID）
        if _slug(name) in _RESERVED_IDS:
            raise BrowserProfileError("PROFILE_BAD_ID", f"'{name}' 的 slug 命中保留 ID，不可用于新建")
        # 重名校验（不区分大小写）
        name_lower = name.lower()
        for p in profiles:
            if isinstance(p, dict) and str(p.get("name", "")).lower() == name_lower:
                raise BrowserProfileError("PROFILE_NAME_EXISTS", f"profile 名称 '{name}' 已存在")
        pid = f"{_slug(name)}-{uuid.uuid4().hex[:6]}"
        now = _now()
        entry = {
            "id": pid,
            "name": name,
            "dir": f"browser-profiles/{pid}",
            "is_shared": False,
            "user_agent": user_agent,
            "created_at": now,
            "last_used_at": "",
        }
        profiles.append(entry)
        data["profiles"] = profiles
        _save(data)
    return entry


def rename_profile(profile_id: str, name: str) -> dict:
    """改名（不改 dir）；shared 不可改名（PROFILE_SHARED_LOCKED）。"""
    pid = _check_id(profile_id)
    name = (name or "").strip()
    if not name:
        raise BrowserProfileError("PROFILE_INVALID", "新名称不能为空")

    with _LOCK:
        data = _load()
        profiles = data["profiles"]
        target = _find_profile(profiles, pid)
        if target is None:
            raise BrowserProfileError("PROFILE_NOT_FOUND", f"profile 不存在：{pid}")
        if target.get("is_shared"):
            raise BrowserProfileError("PROFILE_SHARED_LOCKED", "shared profile 不可改名")
        # 重名校验（排除自身，不区分大小写）
        name_lower = name.lower()
        for p in profiles:
            if p is target:
                continue
            if isinstance(p, dict) and str(p.get("name", "")).lower() == name_lower:
                raise BrowserProfileError("PROFILE_NAME_EXISTS", f"profile 名称 '{name}' 已存在")
        target["name"] = name
        data["profiles"] = profiles
        _save(data)
    return target


def delete_profile(profile_id: str) -> dict:
    """删除目录 + 注册表条目；shared 拒绝；有标签在用则返回 IN_USE（不实际删除）。

    删除后把引用此 profile 的 Agent 的 browser_profile_id 降级为 ""。
    返回 {"ok": True, "affected_agents": [...]} 或 {"ok": False, "error": "PROFILE_IN_USE"}。
    """
    pid = _check_id(profile_id)

    with _LOCK:
        data = _load()
        profiles = data["profiles"]
        target = _find_profile(profiles, pid)
        if target is None:
            raise BrowserProfileError("PROFILE_NOT_FOUND", f"profile 不存在：{pid}")
        if target.get("is_shared"):
            raise BrowserProfileError("PROFILE_SHARED_LOCKED", "shared profile 不可删除")

        # 检查是否有 native_browser 标签正在使用此 profile（延迟导入避免循环引用）
        # 标签 tab_id 形如 "·<profile_id>"（中点 + profile ID）
        try:
            from . import native_browser
            in_use = False
            for session in native_browser.list_sessions():
                tab_id = str(session.get("tab_id", ""))
                # 匹配 "·<pid>" 后缀（中点是 U+00B7，也接受普通点号 "." 做兼容）
                if tab_id.endswith(f"·{pid}") or tab_id.endswith(f".{pid}"):
                    in_use = True
                    break
            if in_use:
                return {"ok": False, "error": "PROFILE_IN_USE"}
        except ImportError:
            # native_browser 不可用（非 Windows / 未初始化）→ 跳过检查
            pass

        # 从注册表移除
        profiles.remove(target)
        data["profiles"] = profiles
        _save(data)

    # 删除目录（data/<dir>）
    dir_rel = str(target.get("dir", ""))
    if dir_rel:
        shutil.rmtree(_DATA_DIR / dir_rel, ignore_errors=True)

    # 降级 Agent 引用：browser_profile_id == pid → ""（延迟导入避免循环引用）
    affected_agents: list[str] = []
    try:
        from . import agent_profile_service
        for agent in agent_profile_service.list_agents():
            agent_id = str(agent.get("id", ""))
            if not agent_id:
                continue
            doc = agent_profile_service.get_agent(agent_id)
            if str(doc.get("browser_profile_id", "")) == pid:
                doc["browser_profile_id"] = ""
                agent_profile_service.save_agent(doc)
                affected_agents.append(agent_id)
    except Exception:
        # agent 操作失败不阻塞 profile 删除主流程
        pass

    return {"ok": True, "affected_agents": affected_agents}


def touch_profile(profile_id: str) -> None:
    """刷新 last_used_at。"""
    pid = _check_id(profile_id)
    with _LOCK:
        data = _load()
        profiles = data["profiles"]
        target = _find_profile(profiles, pid)
        if target is None:
            raise BrowserProfileError("PROFILE_NOT_FOUND", f"profile 不存在：{pid}")
        target["last_used_at"] = _now()
        data["profiles"] = profiles
        _save(data)


def get_profile(profile_id: str) -> Optional[dict]:
    """按 ID 取单条 profile（含 dir / user_agent 等字段）；不存在返回 None。"""
    pid = str(profile_id or "").strip()
    if not pid:
        return None
    with _LOCK:
        data = _load()
    return _find_profile(data.get("profiles", []), pid)


def set_profile_extensions(profile_id: str, ext_ids: Optional[list]) -> None:
    """写 profile 的扩展白名单（内置浏览器扩展按 profile 分配）。

    None = 移除该字段（恢复默认：全部启用扩展）；list = 白名单（[] = 全关）。
    """
    pid = str(profile_id or "").strip()
    if not pid:
        raise BrowserProfileError("PROFILE_BAD_ID", "profile ID 不能为空")
    with _LOCK:
        data = _load()
        entry = _find_profile(data.get("profiles", []), pid)
        if entry is None:
            raise BrowserProfileError("PROFILE_NOT_FOUND", f"profile 不存在：{pid}")
        if ext_ids is None:
            entry.pop("extensions", None)
        else:
            entry["extensions"] = [str(x) for x in ext_ids]
        _save(data)


def profile_dir_for(profile_id: str) -> str:
    """返回 profile 目录的绝对路径（str）。

    shared → data/browser-webview2
    其他   → data/browser-profiles/<id>
    目录不存在时自动创建。
    """
    pid = str(profile_id or "").strip()
    if not pid:
        raise BrowserProfileError("PROFILE_BAD_ID", "profile ID 不能为空")
    with _LOCK:
        data = _load()
        target = _find_profile(data.get("profiles", []), pid)
    if target is None:
        raise BrowserProfileError("PROFILE_NOT_FOUND", f"profile 不存在：{pid}")
    dir_rel = str(target.get("dir", ""))
    if not dir_rel:
        # shared 的 dir 兜底
        dir_rel = "browser-webview2" if target.get("is_shared") else f"browser-profiles/{pid}"
    abs_dir = _DATA_DIR / dir_rel
    abs_dir.mkdir(parents=True, exist_ok=True)
    return str(abs_dir)


def validate_profile_id(profile_id: str) -> bool:
    """检查 profile 是否仍存在（供 Agent 运行时校验，不存在时调用方降级为 shared）。"""
    pid = str(profile_id or "").strip()
    if not pid:
        return False
    with _LOCK:
        data = _load()
    return _find_profile(data.get("profiles", []), pid) is not None
