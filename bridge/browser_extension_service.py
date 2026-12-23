"""内置浏览器扩展（Chrome/Edge 兼容 unpacked / CRX）注册表服务。

扩展加载由 native_browser 在宿主就绪后经 WebView2 Profile.AddBrowserExtensionAsync
注入（v3.2.21 起；此前引用的 LoadExtensionPath 在当前 SDK 中不存在）：

- 注册表：config/browser_extensions.json（frozen → exe 旁；开发 → 仓库根），
  与 settings_service / browser_profile_service 同构（原子写、损坏即 seed）
- 来源：
  - unpacked：用户提供的已解压扩展目录（含 manifest.json），原地引用
  - crx：.crx 文件自动解包到 data/extensions/<slug>/（CRX = 16B 头 + zip）
- 按 Profile 分配：browser_profiles.json 的 profile 条目可带 extensions 白名单
  （null/缺省 = 全部启用项；[] = 全关），extension_dirs_for_tab 统一解析

安全边界：扩展为第三方代码（content script 可改页面 DOM、读本 user data
folder 的 cookie/localStorage）；Agent 专属标签（浏览器::Agent-*）默认不加载
扩展，保证 Agent 工具（browser_js / browser_click）的选择器稳定性。
"""
import io
import json
import os
import re
import struct
import sys
import tempfile
import threading
import zipfile
from datetime import datetime, timezone
from pathlib import Path

from . import browser_profile_service

# 项目根（frozen → exe 旁；开发 → 仓库根），与 browser_profile_service 同源
if getattr(sys, "frozen", False):
    _ROOT = Path(sys.executable).resolve().parent
else:
    _ROOT = Path(__file__).resolve().parent.parent

_PATH = _ROOT / "config" / "browser_extensions.json"
# CRX 解包落地目录（data/extensions/<slug>/）
_CRX_DEST = _ROOT / "data" / "extensions"

_ID_RE = re.compile(r"^[a-z0-9-]{1,64}$")
_LOCK = threading.RLock()


class BrowserExtensionError(Exception):
    def __init__(self, code: str, message: str = ""):
        self.code = code
        self.message = message
        super().__init__(f"{code}: {message}")


def set_root(root) -> None:
    """覆写项目根（测试用临时目录，避免污染真实 config/ 与 data/）。"""
    global _ROOT, _PATH, _CRX_DEST
    _ROOT = Path(root)
    _PATH = _ROOT / "config" / "browser_extensions.json"
    _CRX_DEST = _ROOT / "data" / "extensions"


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="microseconds")


def _atomic_write_json(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), prefix=".ext_")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, indent=2)
        os.replace(tmp, path)
    except Exception:
        if os.path.exists(tmp):
            try:
                os.remove(tmp)
            except OSError:
                pass
        raise


def _load() -> dict:
    """读注册表；文件不存在或损坏时 seed 空列表并立即持久化（不抛）。"""
    with _LOCK:
        try:
            data = json.loads(_PATH.read_text(encoding="utf-8"))
        except (FileNotFoundError, json.JSONDecodeError, OSError):
            data = None
        if not isinstance(data, dict) or not isinstance(data.get("extensions"), list):
            data = {"version": 1, "extensions": []}
            try:
                _atomic_write_json(_PATH, data)
            except Exception:
                pass
    return data


def _save(data: dict) -> None:
    with _LOCK:
        _atomic_write_json(_PATH, data)


def _find(exts: list, ext_id: str) -> dict | None:
    for e in exts:
        if isinstance(e, dict) and e.get("id") == ext_id:
            return e
    return None


def _slug(name: str) -> str:
    text = re.sub(r"[^a-z0-9]+", "-", str(name).lower()).strip("-")
    return (text or "extension")[:48]


def _manifest(path: Path) -> tuple[str, str]:
    """读扩展目录的 manifest.json → (名称, 版本)；缺失/损坏抛 EXTENSION_INVALID。"""
    m = path / "manifest.json"
    if not m.is_file():
        raise BrowserExtensionError(
            "EXTENSION_INVALID", f"不是有效扩展目录（缺少 manifest.json）：{path}")
    try:
        data = json.loads(m.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as e:
        raise BrowserExtensionError("EXTENSION_INVALID", f"manifest.json 无法解析：{e}")
    name = str(data.get("name") or path.name).strip()
    version = str(data.get("version") or "")
    return name[:64] or path.name, version[:32]


# ---------------------------------------------------------------- 公共 API
def list_extensions() -> list[dict]:
    """返回全部扩展条目（含启用状态与来源）。"""
    data = _load()
    out = []
    for e in data["extensions"]:
        if not isinstance(e, dict):
            continue
        out.append({
            "id": str(e.get("id", "")),
            "name": str(e.get("name", "")),
            "version": str(e.get("version", "")),
            "path": str(e.get("path", "")),
            "source": str(e.get("source", "unpacked")),
            "enabled": bool(e.get("enabled", True)),
            "created_at": str(e.get("created_at", "")),
        })
    return out


def add_unpacked(path: str) -> dict:
    """登记已解压扩展目录（原地引用，Chrome「加载已解压的扩展」语义）。"""
    p = Path(str(path or "")).expanduser()
    if not p.is_absolute():
        p = Path.cwd() / p
    p = p.resolve()
    if not p.is_dir():
        raise BrowserExtensionError("EXTENSION_INVALID", f"目录不存在：{p}")
    name, version = _manifest(p)
    ext_id = _slug(p.name)
    with _LOCK:
        data = _load()
        for e in data["extensions"]:
            if not isinstance(e, dict):
                continue
            if e.get("path") == str(p):
                raise BrowserExtensionError("EXTENSION_EXISTS", f"该扩展已登记：{e.get('id')}")
            if e.get("id") == ext_id:
                ext_id = f"{ext_id}-{len(data['extensions']) + 1}"
        entry = {
            "id": ext_id, "name": name, "version": version,
            "path": str(p), "source": "unpacked",
            "enabled": True, "created_at": _now(),
        }
        data["extensions"].append(entry)
        _save(data)
    return entry


def _unpack_crx(src: Path) -> Path:
    """CRX → data/extensions/<slug>/（剥 16B 头解 zip；防 zip-slip 越界写）。"""
    raw = src.read_bytes()
    if len(raw) < 16:
        raise BrowserExtensionError("CRX_INVALID", "文件过小，不是有效 CRX")
    if raw[0] not in (0x05, 0x06):
        raise BrowserExtensionError("CRX_INVALID", "不支持的 CRX 版本（需 3/4/5）")
    zip_len = struct.unpack(">I", raw[8:12])[0]
    zip_data = raw[16:16 + zip_len]
    dest = _CRX_DEST / f"{_slug(src.stem)}-{datetime.now().strftime('%m%d%H%M%S')}"
    dest.mkdir(parents=True, exist_ok=True)
    root = dest.resolve()
    with zipfile.ZipFile(io.BytesIO(zip_data)) as z:
        for m in z.namelist():
            target = (dest / m).resolve()
            if root not in target.parents and target != root:
                continue  # 越界条目丢弃（zip-slip 防护）
            z.extract(m, dest)
    return dest


def add_from_crx(crx_path: str) -> dict:
    """登记 .crx 文件：自动解包到 data/extensions/ 后按 unpacked 目录登记。"""
    p = Path(str(crx_path or "")).expanduser()
    if not p.is_absolute():
        p = Path.cwd() / p
    p = p.resolve()
    if not p.is_file() or p.suffix.lower() != ".crx":
        raise BrowserExtensionError("CRX_INVALID", f"不是 .crx 文件：{p}")
    dest = _unpack_crx(p)
    return add_unpacked(str(dest))


def remove(ext_id: str) -> dict:
    with _LOCK:
        data = _load()
        target = _find(data["extensions"], ext_id)
        if target is None:
            raise BrowserExtensionError("EXTENSION_NOT_FOUND", ext_id)
        data["extensions"] = [e for e in data["extensions"] if e.get("id") != ext_id]
        _save(data)
    return {"id": ext_id}


def set_enabled(ext_id: str, enabled: bool) -> dict:
    with _LOCK:
        data = _load()
        target = _find(data["extensions"], ext_id)
        if target is None:
            raise BrowserExtensionError("EXTENSION_NOT_FOUND", ext_id)
        target["enabled"] = bool(enabled)
        _save(data)
    return {"id": ext_id, "enabled": bool(enabled)}


def assign_profile(profile_id: str, ext_ids: list | None) -> dict:
    """写 profile 的扩展白名单：None = 恢复默认（全部启用项）；list = 仅白名单内（[] = 全关）。

    落在 browser_profiles.json 的 profile 条目 extensions 字段。"""
    if str(profile_id or "").strip() == "shared":
        raise BrowserExtensionError("PROFILE_NOT_FOUND", "shared 为默认 profile，不单独分配扩展")
    known = {e.get("id") for e in _load()["extensions"] if isinstance(e, dict)}
    if ext_ids is not None:
        bad = [x for x in (str(t) for t in ext_ids) if x not in known]
        if bad:
            raise BrowserExtensionError("EXTENSION_NOT_FOUND", f"未知扩展：{','.join(bad)}")
    browser_profile_service.set_profile_extensions(str(profile_id), ext_ids)
    p = browser_profile_service.get_profile(str(profile_id))
    return {"profile_id": str(profile_id), "extensions": (p or {}).get("extensions")}


def extension_dirs_for_tab(tab_id: str) -> list:
    """该标签原生浏览器应加载的扩展目录（LoadExtensionPath 入参；空 = 不加载）。

    规则：
    - Agent 专属标签（浏览器::Agent-*）恒不加载：扩展会改造 DOM，破坏 Agent
      browser_js / browser_click 的选择器稳定性
    - 无 profile 后缀 / shared → 全部启用项
    - 有 profile 后缀 → 该 profile 的 extensions 白名单（缺省/None = 全部启用项；
      [] = 全关），与启用项求交集
    目录缺失（被外部删除）的条目跳过，不影响其余扩展。
    """
    tid = str(tab_id or "")
    if tid.startswith("浏览器::Agent-"):
        return []
    enabled = [e for e in _load()["extensions"]
               if isinstance(e, dict) and e.get("enabled") and str(e.get("path", ""))]
    pid = tid.rsplit("·", 1)[-1].strip() if "·" in tid else ""
    if not pid or pid == "shared":
        exts = enabled
    else:
        prof = browser_profile_service.get_profile(pid)
        assigned = prof.get("extensions") if prof else None
        if assigned is None:
            exts = enabled
        else:
            keep = set(assigned)
            exts = [e for e in enabled if e.get("id") in keep]
    dirs = []
    for e in exts:
        d = Path(str(e.get("path", "")))
        if d.is_dir():
            dirs.append(str(d))
    return dirs
