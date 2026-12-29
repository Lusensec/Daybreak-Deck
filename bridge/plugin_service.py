"""本地插件 service：插件库存储、清单校验、zip/文件夹导入、Python/HTTP 执行。

首期范围：
  - 只管理本地插件，不接在线市场。
  - 一个插件可包含多个工具（tools），一个工具声明 inputs / outputs。
  - 导入支持 .zip 插件包和本地文件夹，统一落到 data/plugins/<id>/。
  - 运行时：
      python → 启动本机 Python 子进程，stdin 传 JSON，stdout 必须返回 JSON 对象；
      http   → 由桥接层按清单模板发送请求，避免前端跨域。
  - 安全：限制超时、禁止 shell、隔离工作目录；Python 插件以当前用户权限运行。

清单 plugin.json（schema_version = 1）：
  {
    "schema_version": 1,
    "id": "url-reader", "name": "链接读取", "version": "1.0.0",
    "description": "...", "author": "...", "category": "...", "icon": "icon.png",
    "runtime": "python",
    "python": {"entry": "main.py", "timeout": 60},
    "http": {"base_url": "https://api.example.com", "headers": {}},
    "tools": [{
      "name": "read_url", "label": "读取链接", "description": "...",
      "timeout": 30,
      "inputs": [{"name": "url", "label": "链接", "type": "string",
                  "required": true, "default": "", "description": ""}],
      "outputs": [{"name": "title", "label": "标题", "type": "string"}],
      "http": {"method": "POST", "path": "/read", "body": {"url": "${inputs.url}"}}
    }]
  }
"""
from __future__ import annotations

import io
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
import uuid
import zipfile
from pathlib import Path

from . import workflow_service

_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
_RUNTIMES = ("python", "http")
_MAX_ZIP_BYTES = 50 * 1024 * 1024
_MAX_EXTRACT_BYTES = 200 * 1024 * 1024
_MAX_ZIP_ENTRIES = 5000
_DEFAULT_TIMEOUT = 60.0
_MAX_TIMEOUT = 600.0
_INPUT_VAR_RE = re.compile(r"\$\{inputs\.([A-Za-z0-9_-]+)\}")


class PluginError(Exception):
    def __init__(self, code: str, message: str = ""):
        self.code = code
        self.message = message
        super().__init__(f"{code}: {message}")


# ============================ 路径 ============================

def plugins_dir() -> Path:
    """插件库根目录：<项目根>/data/plugins。"""
    return workflow_service.project_root() / "data" / "plugins"


def _plugin_dir(plugin_id) -> Path:
    key = str(plugin_id or "").strip()
    if not _ID_RE.match(key):
        raise PluginError("PLUGIN_BAD_ID", f"非法插件 ID：{plugin_id!r}")
    return plugins_dir() / key


def _safe_child(base: Path, rel: str) -> Path:
    """校验相对路径不越出 base（防 ../ 与绝对路径）。"""
    text = str(rel or "").strip()
    if not text:
        raise PluginError("PLUGIN_INVALID", "插件清单中的路径不能为空")
    p = Path(text)
    if p.is_absolute():
        raise PluginError("PLUGIN_INVALID", f"插件清单路径必须是相对路径：{text}")
    target = (base / p).resolve()
    root = base.resolve()
    if target != root and root not in target.parents:
        raise PluginError("PLUGIN_INVALID", f"插件清单路径越界：{text}")
    return target


# ============================ 清单校验 ============================

def _str(value, default="") -> str:
    return str(value).strip() if value is not None else default


def _schema_io(raw, kind: str) -> list:
    """校验工具 inputs / outputs 列表。"""
    if raw is None:
        raw = []
    if not isinstance(raw, list):
        raise PluginError("PLUGIN_INVALID", f"{kind} 必须是数组")
    out = []
    seen = set()
    for item in raw:
        if not isinstance(item, dict):
            raise PluginError("PLUGIN_INVALID", f"{kind} 项必须是对象")
        name = _str(item.get("name"))
        if not _ID_RE.match(name):
            raise PluginError("PLUGIN_INVALID", f"{kind} 字段名非法：{name!r}")
        if name in seen:
            raise PluginError("PLUGIN_INVALID", f"{kind} 字段名重复：{name}")
        seen.add(name)
        entry = {
            "name": name,
            "label": _str(item.get("label")) or name,
            "type": _str(item.get("type")) or "string",
            "description": _str(item.get("description")),
        }
        if kind == "inputs":
            entry["required"] = bool(item.get("required", False))
            if "default" in item:
                entry["default"] = item.get("default")
            if isinstance(item.get("options"), list):
                entry["options"] = item["options"]
        out.append(entry)
    return out


def _validate_manifest(raw: dict, base_dir: Path) -> dict:
    if not isinstance(raw, dict):
        raise PluginError("PLUGIN_INVALID", "plugin.json 必须是 JSON 对象")
    schema = raw.get("schema_version", 1)
    if schema != 1:
        raise PluginError("PLUGIN_INVALID", f"不支持的 schema_version：{schema}")
    pid = _str(raw.get("id"))
    if not _ID_RE.match(pid):
        raise PluginError("PLUGIN_INVALID", f"插件 id 非法：{pid!r}")
    name = _str(raw.get("name"))
    if not name:
        raise PluginError("PLUGIN_INVALID", "插件 name 不能为空")
    runtime = _str(raw.get("runtime")).lower()
    if runtime not in _RUNTIMES:
        raise PluginError("PLUGIN_INVALID", "runtime 必须是 python 或 http")

    icon = _str(raw.get("icon"))
    icon_path = ""
    if icon:
        p = _safe_child(base_dir, icon)
        if p.is_file():
            icon_path = str(p)
        else:
            raise PluginError("PLUGIN_INVALID", f"插件图标不存在：{icon}")

    manifest = {
        "schema_version": 1,
        "id": pid,
        "name": name,
        "version": _str(raw.get("version")) or "1.0.0",
        "description": _str(raw.get("description")),
        "author": _str(raw.get("author")) or "本地用户",
        "category": _str(raw.get("category")) or "未分类",
        "icon": icon,
        "icon_path": icon_path,
        "runtime": runtime,
        "tools": [],
    }

    if runtime == "python":
        cfg = raw.get("python") if isinstance(raw.get("python"), dict) else {}
        entry = _str(cfg.get("entry"))
        if not entry:
            raise PluginError("PLUGIN_INVALID", "Python 插件缺少 python.entry")
        entry_path = _safe_child(base_dir, entry)
        if not entry_path.is_file():
            raise PluginError("PLUGIN_INVALID", f"Python 入口文件不存在：{entry}")
        manifest["python"] = {
            "entry": entry,
            "timeout": _clamp_timeout(cfg.get("timeout")),
        }
    else:
        cfg = raw.get("http") if isinstance(raw.get("http"), dict) else {}
        base_url = _str(cfg.get("base_url"))
        if not base_url:
            raise PluginError("PLUGIN_INVALID", "HTTP 插件缺少 http.base_url")
        manifest["http"] = {
            "base_url": base_url,
            "headers": cfg.get("headers") if isinstance(cfg.get("headers"), dict) else {},
            "timeout": _clamp_timeout(cfg.get("timeout")),
        }

    tools_raw = raw.get("tools")
    if not isinstance(tools_raw, list) or not tools_raw:
        raise PluginError("PLUGIN_INVALID", "插件至少需要一个工具（tools）")
    seen_tools = set()
    for item in tools_raw:
        if not isinstance(item, dict):
            raise PluginError("PLUGIN_INVALID", "tools 项必须是对象")
        tname = _str(item.get("name"))
        if not _ID_RE.match(tname):
            raise PluginError("PLUGIN_INVALID", f"工具名非法：{tname!r}")
        if tname in seen_tools:
            raise PluginError("PLUGIN_INVALID", f"工具名重复：{tname}")
        seen_tools.add(tname)
        tool = {
            "name": tname,
            "label": _str(item.get("label")) or tname,
            "description": _str(item.get("description")),
            "timeout": _clamp_timeout(item.get("timeout")),
            "inputs": _schema_io(item.get("inputs"), "inputs"),
            "outputs": _schema_io(item.get("outputs"), "outputs"),
        }
        if runtime == "http":
            h = item.get("http") if isinstance(item.get("http"), dict) else None
            if not h:
                raise PluginError("PLUGIN_INVALID", f"HTTP 工具缺少 http 配置：{tname}")
            tool["http"] = {
                "method": _str(h.get("method")).upper() or "POST",
                "path": _str(h.get("path")),
                "headers": h.get("headers") if isinstance(h.get("headers"), dict) else {},
                "body": h.get("body"),
                "query": h.get("query") if isinstance(h.get("query"), dict) else {},
            }
        manifest["tools"].append(tool)
    return manifest


def _kill_process(proc) -> None:
    try:
        if os.name == "nt":
            subprocess.run(
                ["taskkill", "/PID", str(proc.pid), "/T", "/F"],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                timeout=5,
            )
        else:
            proc.kill()
    except Exception:  # noqa: BLE001
        try:
            proc.kill()
        except Exception:  # noqa: BLE001
            pass
    try:
        proc.wait(timeout=5)
    except Exception:  # noqa: BLE001
        pass


def _required_inputs(tool: dict, inputs: dict) -> None:
    missing = []
    for spec in tool.get("inputs") or []:
        if not isinstance(spec, dict) or not spec.get("required"):
            continue
        name = str(spec.get("name") or "").strip()
        value = inputs.get(name)
        empty = value is None or value == "" or (
            isinstance(value, (list, dict)) and len(value) == 0)
        if empty:
            missing.append(str(spec.get("label") or name))
    if missing:
        raise PluginError(
            "PLUGIN_INPUT_REQUIRED", "缺少必填输入：" + "、".join(missing))


def _clamp_timeout(value) -> float:
    if value in (None, ""):
        return _DEFAULT_TIMEOUT
    try:
        number = float(value)
    except (TypeError, ValueError):
        return _DEFAULT_TIMEOUT
    return max(1.0, min(_MAX_TIMEOUT, number))


def _load_manifest(plugin_dir: Path) -> dict:
    path = plugin_dir / "plugin.json"
    if not path.is_file():
        raise PluginError("PLUGIN_INVALID", "插件目录缺少 plugin.json")
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as e:
        raise PluginError("PLUGIN_INVALID", f"plugin.json 解析失败：{e}") from None
    return _validate_manifest(raw, plugin_dir)


def _summary(manifest: dict, updated_at: str = "") -> dict:
    return {
        "id": manifest["id"],
        "name": manifest["name"],
        "version": manifest["version"],
        "description": manifest["description"],
        "author": manifest["author"],
        "category": manifest["category"],
        "icon_path": manifest.get("icon_path") or "",
        "runtime": manifest["runtime"],
        "tools": manifest["tools"],
        "updated_at": updated_at,
    }


# ============================ 查询 / 删除 ============================

def list_plugins() -> list:
    """已安装插件摘要列表（按更新时间倒序，损坏插件跳过）。"""
    root = plugins_dir()
    if not root.is_dir():
        return []
    out = []
    all_defaults = _read_defaults_all()
    for d in root.iterdir():
        if not d.is_dir() or d.name.startswith(".") or not _ID_RE.match(d.name):
            continue
        try:
            manifest = _load_manifest(d)
        except PluginError:
            continue
        stamp = ""
        p = d / "plugin.json"
        try:
            stamp = time.strftime("%Y-%m-%dT%H:%M:%S", time.localtime(p.stat().st_mtime))
        except OSError:
            pass
        summary = _summary(manifest, stamp)
        summary["defaults"] = _sanitize_defaults(
            manifest, all_defaults.get(manifest["id"]) or {})
        out.append(summary)
    out.sort(key=lambda x: x["updated_at"], reverse=True)
    return out


def get_plugin(plugin_id) -> dict:
    """读取插件完整清单（不存在抛 PLUGIN_NOT_FOUND）。"""
    d = _plugin_dir(plugin_id)
    if not d.is_dir():
        raise PluginError("PLUGIN_NOT_FOUND", f"插件不存在：{plugin_id}")
    return _load_manifest(d)


def plugin_tool(plugin_id, tool_name) -> dict:
    manifest = get_plugin(plugin_id)
    for tool in manifest["tools"]:
        if tool["name"] == str(tool_name or "").strip():
            return tool
    raise PluginError("PLUGIN_TOOL_NOT_FOUND",
                     f"插件 {plugin_id} 中不存在工具：{tool_name}")


# ============================ 工具默认参数 ============================

_defaults_lock = threading.Lock()


def _defaults_path() -> Path:
    return workflow_service.project_root() / "data" / "plugin-config.json"


def _read_defaults_all() -> dict:
    try:
        data = json.loads(_defaults_path().read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {}
    if not isinstance(data, dict):
        return {}
    out: dict = {}
    for pid, tools in data.items():
        if not isinstance(pid, str) or not isinstance(tools, dict):
            continue
        clean_tools: dict = {}
        for tool_name, values in tools.items():
            if isinstance(tool_name, str) and isinstance(values, dict):
                clean_tools[tool_name] = values
        if clean_tools:
            out[pid] = clean_tools
    return out


def _write_defaults_all(obj: dict) -> None:
    path = _defaults_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), prefix=".plugin_cfg_")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(obj, f, ensure_ascii=False, indent=4)
        os.replace(tmp, path)
    except Exception:
        if os.path.exists(tmp):
            os.remove(tmp)
        raise


def _is_empty_value(value) -> bool:
    return value is None or value == "" or (
        isinstance(value, (list, dict)) and not value)


def _coerce_tool_values(tool: dict, values) -> dict:
    """按工具 inputs 声明过滤键并收敛类型，空值视为未配置。"""
    if not isinstance(values, dict):
        return {}
    specs = {s["name"]: s for s in tool.get("inputs") or [] if isinstance(s, dict)}
    out: dict = {}
    for name, raw in values.items():
        spec = specs.get(str(name))
        if spec is None or _is_empty_value(raw):
            continue
        itype = str(spec.get("type") or "string").strip().lower()
        value = raw
        if itype == "boolean":
            value = (value.strip().lower() in ("true", "1", "yes", "on")
                     if isinstance(value, str) else bool(value))
        elif itype in ("integer", "number"):
            try:
                value = int(float(value)) if itype == "integer" else float(value)
            except (TypeError, ValueError):
                continue
        elif itype in ("string", "enum", "text"):
            value = str(value)
        out[str(name)] = value
    return out


def _sanitize_defaults(manifest: dict, stored: dict) -> dict:
    """只保留清单中仍存在的工具/字段，避免插件升级后残留脏数据。"""
    out: dict = {}
    if not isinstance(stored, dict):
        return out
    for tool in manifest.get("tools") or []:
        values = _coerce_tool_values(tool, stored.get(tool["name"]))
        if values:
            out[tool["name"]] = values
    return out


def get_defaults(plugin_id) -> dict:
    """读取插件的工具默认参数（按工具名分组）。"""
    manifest = get_plugin(plugin_id)
    return _sanitize_defaults(
        manifest, _read_defaults_all().get(manifest["id"]) or {})


def tool_defaults(plugin_id, tool_name) -> dict:
    """读取单个工具的默认参数。"""
    try:
        tool = plugin_tool(plugin_id, tool_name)
    except PluginError:
        return {}
    values = (_read_defaults_all().get(str(plugin_id or "").strip()) or {})
    return _coerce_tool_values(tool, values.get(tool["name"]))


def save_defaults(plugin_id, defaults) -> dict:
    """整体保存一个插件的工具默认参数，空值字段会被移除。"""
    manifest = get_plugin(plugin_id)
    if not isinstance(defaults, dict):
        raise PluginError("PLUGIN_INVALID", "默认参数必须是对象")
    pid = manifest["id"]
    clean: dict = {}
    for tool in manifest["tools"]:
        values = _coerce_tool_values(tool, defaults.get(tool["name"]))
        if values:
            clean[tool["name"]] = values
    with _defaults_lock:
        all_defaults = _read_defaults_all()
        if clean:
            all_defaults[pid] = clean
        else:
            all_defaults.pop(pid, None)
        _write_defaults_all(all_defaults)
    return get_defaults(pid)


def apply_defaults(plugin_id, tool_name, inputs) -> dict:
    """合并默认参数：只补充缺失/空值，显式传入的值优先。"""
    merged = dict(inputs) if isinstance(inputs, dict) else {}
    for name, value in tool_defaults(plugin_id, tool_name).items():
        if _is_empty_value(merged.get(name)):
            merged[name] = value
    return merged


def delete_plugin(plugin_id) -> dict:
    key = str(plugin_id or "").strip()
    d = _plugin_dir(key)
    if d.is_dir():
        shutil.rmtree(d, ignore_errors=True)
    with _defaults_lock:
        all_defaults = _read_defaults_all()
        if key in all_defaults:
            all_defaults.pop(key, None)
            _write_defaults_all(all_defaults)
    return {"ok": True}


# ============================ 导入 ============================

def _find_manifest_root(base: Path) -> Path:
    if (base / "plugin.json").is_file():
        return base
    hits = [d for d in base.iterdir() if d.is_dir() and (d / "plugin.json").is_file()]
    if len(hits) == 1:
        return hits[0]
    if len(hits) > 1:
        raise PluginError("PLUGIN_INVALID", "压缩包内包含多个插件，请一次只导入一个")
    raise PluginError("PLUGIN_INVALID", "未找到 plugin.json")


def _extract_zip(zip_path: Path, dest: Path) -> None:
    try:
        size = zip_path.stat().st_size
    except OSError as e:
        raise PluginError("PLUGIN_IMPORT_FAILED", f"无法读取插件包：{e}") from None
    if size > _MAX_ZIP_BYTES:
        raise PluginError("PLUGIN_IMPORT_FAILED", "插件包超过 50MB 限制")
    try:
        with zipfile.ZipFile(zip_path) as zf:
            infos = zf.infolist()
            if len(infos) > _MAX_ZIP_ENTRIES:
                raise PluginError("PLUGIN_IMPORT_FAILED", "插件包文件数量过多")
            total = sum(i.file_size for i in infos)
            if total > _MAX_EXTRACT_BYTES:
                raise PluginError("PLUGIN_IMPORT_FAILED", "插件包解压后超过 200MB 限制")
            for info in infos:
                target = (dest / info.filename).resolve()
                root = dest.resolve()
                if target != root and root not in target.parents:
                    raise PluginError("PLUGIN_IMPORT_FAILED",
                                      f"插件包包含非法路径：{info.filename}")
            zf.extractall(dest)
    except zipfile.BadZipFile:
        raise PluginError("PLUGIN_IMPORT_FAILED", "不是有效的 zip 文件") from None


def import_plugin(path) -> dict:
    """导入插件（zip 包或文件夹），同 ID 覆盖升级。"""
    src = Path(str(path or "")).expanduser()
    if not src.exists():
        raise PluginError("PLUGIN_IMPORT_FAILED", f"路径不存在：{path}")
    root = plugins_dir()
    root.mkdir(parents=True, exist_ok=True)
    staging = root / f".import-{uuid.uuid4().hex}"
    staging.mkdir(parents=True, exist_ok=True)
    try:
        work = staging / "src"
        if src.is_dir():
            shutil.copytree(src, work)
        elif src.suffix.lower() == ".zip":
            work.mkdir(parents=True, exist_ok=True)
            _extract_zip(src, work)
        else:
            raise PluginError("PLUGIN_IMPORT_FAILED", "仅支持 .zip 插件包或插件文件夹")
        manifest = _load_manifest(_find_manifest_root(work))
        pid = manifest["id"]
        target = root / pid
        backup = None
        if target.exists():
            backup = root / f".old-{pid}-{uuid.uuid4().hex}"
            os.replace(target, backup)
        try:
            os.replace(_find_manifest_root(work), target)
        except OSError:
            if backup and backup.exists() and not target.exists():
                os.replace(backup, target)
            raise
        if backup and backup.exists():
            shutil.rmtree(backup, ignore_errors=True)
        stamp = time.strftime("%Y-%m-%dT%H:%M:%S", time.localtime())
        return {"ok": True, "plugin": _summary(_load_manifest(target), stamp)}
    except PluginError:
        raise
    except OSError as e:
        raise PluginError("PLUGIN_IMPORT_FAILED", f"导入失败：{e}") from None
    finally:
        shutil.rmtree(staging, ignore_errors=True)


# ============================ 创建 / 模板 ============================

_TEMPLATE_TOOLS = [{
    "name": "echo",
    "label": "回声",
    "description": "原样返回输入文本",
    "inputs": [{"name": "text", "label": "文本", "type": "string", "required": True}],
    "outputs": [{"name": "echo", "label": "回声", "type": "string"}],
}, {
    "name": "greet",
    "label": "打招呼",
    "description": "根据名字生成问候语",
    "inputs": [{"name": "name", "label": "名字", "type": "string", "required": True}],
    "outputs": [{"name": "greeting", "label": "问候语", "type": "string"}],
}]

_TEMPLATE_MAIN = '''"""示例插件：stdin 读取 JSON，stdout 输出 JSON。"""
import json
import sys


def main():
    req = json.load(sys.stdin)
    inputs = req.get("inputs", {})
    tool = req.get("tool", "")
    if tool == "greet":
        result = {"greeting": "你好，" + str(inputs.get("name", ""))}
    else:
        result = {"echo": str(inputs.get("text", ""))}
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    main()
'''

_TEMPLATE_SELFTEST = '''"""自测脚本：直接运行示例工具，验证 stdin/stdout JSON 契约。

用法：python selftest.py
"""
import json
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent


def run(tool: str, inputs: dict) -> bool:
    payload = json.dumps({"plugin_id": "example-plugin", "tool": tool,
                          "inputs": inputs}, ensure_ascii=False)
    proc = subprocess.run(
        [sys.executable, "main.py"], input=payload, text=True,
        capture_output=True, cwd=HERE, encoding="utf-8")
    print(f"[{tool}] exit={proc.returncode}")
    print("stdout:", proc.stdout.strip())
    if proc.stderr.strip():
        print("stderr:", proc.stderr.strip(), file=sys.stderr)
    return proc.returncode == 0


def main():
    ok = run("echo", {"text": "hello"}) and run("greet", {"name": "破晓"})
    print("SELFTEST", "PASS" if ok else "FAIL")
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
'''

_TEMPLATE_README = """# Daybreak Deck 插件模板 / Skill

这是「Daybreak Deck」的本地插件模板，同时也可以直接作为 Agent Skill 使用。

## 作为 Skill 安装

解压后得到 `daybreak-deck-plugin/` 目录，把它放进对应 Agent 的技能目录：

- Claude Code：`~/.claude/skills/daybreak-deck-plugin/`
- Trae CN：`~/.trae-cn/skills/daybreak-deck-plugin/`
- Trae 项目级：`<项目>/.trae/skills/daybreak-deck-plugin/`

`SKILL.md` 自带 YAML frontmatter（`name` / `description`），无需再改。

## 作为插件模板

模板包含两个工具：

- `echo`：原样返回 `text`
- `greet`：根据 `name` 生成问候语

目录：

- `plugin.json`：插件清单
- `main.py`：Python 入口（stdin 读 JSON，stdout 写 JSON）
- `SKILL.md`：给 AI 的开发说明
- `selftest.py`：本地自测脚本

开发与导入：

1. 修改 `plugin.json` 与 `main.py`；
2. 运行 `python selftest.py` 自测；
3. 把 `plugin.json`、`main.py` 等文件直接压缩成 zip（根目录就是这些文件，不要再套一层文件夹）；
4. 在应用里打开「添加节点 → 首选节点 → 插件 → 导入 zip 包」；
5. 也可以直接导入解压后的插件文件夹，便于调试。

插件以当前用户权限运行，请只导入可信来源的插件。
"""

_TEMPLATE_SKILL = """---
name: daybreak-deck-plugin
description: Build, test, and package local plugins for Daybreak Deck. Use when the user asks to create or modify a Daybreak plugin, a plugin.json tool, or a plugin zip; covers the stdin/stdout JSON contract, multi-tool manifests, media inputs, selftest, and import steps.
---

# Daybreak Deck 插件开发 Skill

你正在开发一个「Daybreak Deck」本地插件。请严格按本文件实现，最终产出一个 zip 包交给用户导入。

## 0. 这个目录的两种用法

- **作为 Agent Skill**：把整个 `daybreak-deck-plugin/` 目录放入 Agent 的技能目录即可直接使用，例如：
  - Claude Code：`~/.claude/skills/daybreak-deck-plugin/`
  - Trae CN：`~/.trae-cn/skills/daybreak-deck-plugin/`
  - Trae 项目级：`<项目>/.trae/skills/daybreak-deck-plugin/`
- **作为插件模板**：修改本目录后，把 `plugin.json`、`main.py` 等文件直接压缩成 zip（`plugin.json` 在 zip 根目录），在应用里通过「导入 zip 包」安装。

## 1. 交付物结构

交给「Daybreak Deck」的插件 zip 根目录必须直接包含 `plugin.json`，不要额外套一层文件夹：

```
plugin.json        # 必须
main.py            # Python 运行时必须
README.md          # 可选
icon.png           # 可选，plugin.json 的 icon 引用
其他依赖文件        # 可选
```

## 2. plugin.json 清单

```json
{
  "schema_version": 1,
  "id": "my-plugin",
  "name": "插件名称",
  "version": "1.0.0",
  "description": "插件说明",
  "author": "作者",
  "category": "分类",
  "icon": "icon.png",
  "runtime": "python",
  "python": { "entry": "main.py" },
  "tools": [
    {
      "name": "run",
      "label": "运行",
      "description": "工具说明",
      "inputs": [
        { "name": "text", "label": "文本", "type": "string", "required": true }
      ],
      "outputs": [
        { "name": "result", "label": "结果", "type": "string" }
      ]
    }
  ]
}
```

规则：

- `id` / 工具 `name` / 字段 `name` 只能包含字母、数字、下划线、短横线，长度 1-64。
- 一个插件可以声明多个 `tools`。
- 每个工具必须声明 `outputs`；输出字段会出现在下游变量选择器中。
- 输入字段类型可用：`string`、`number`、`integer`、`boolean`、`enum`、`object`、`array`、`file:image`、`file:audio`、`file:video`、`file:document`。
- `enum` 可额外提供 `options: ["a", "b"]`。
- 必填字段设置 `required: true`。

## 3. Python 运行契约

应用会启动：

```bash
python main.py
```

并通过 stdin 传入一个 JSON：

```json
{ "plugin_id": "my-plugin", "tool": "run", "inputs": { "text": "你好" } }
```

`main.py` 必须向 stdout 输出**一个 JSON 对象**，键与工具的 `outputs` 对应：

```json
{ "result": "你好" }
```

约定：

- 日志写 stderr，不要污染 stdout。
- 退出码非 0 视为执行失败，应用会展示 stderr。
- 工作目录是插件目录，读取资源请使用相对当前文件的路径。
- 默认超时 60 秒，可在 `plugin.json` 的 `python.timeout` 或工具 `timeout` 调整（1-600 秒）。
- 只使用 Python 标准库；如需第三方库，请在 README 中说明安装方式。

## 4. 开发步骤

1. 按需求修改 `plugin.json` 的 `tools`，定义输入/输出。
2. 在 `main.py` 中根据 `tool` 分支实现逻辑。
3. 运行 `python selftest.py` 验证契约；也可以手动执行：
   `echo '{"tool":"echo","inputs":{"text":"hi"}}' | python main.py`
4. 把根目录文件压缩成 zip（`plugin.json` 在 zip 根目录）。
5. 告诉用户：在应用里「添加节点 → 首选节点 → 插件 → 导入 zip 包」。

## 5. 示例

`echo` 工具：

- 输入：`{"text": "hello"}`
- 输出：`{"echo": "hello"}`

`greet` 工具：

- 输入：`{"name": "破晓"}`
- 输出：`{"greeting": "你好，破晓"}`

请保证所有输出字段都有值且类型与 `outputs` 声明一致。
"""


def template_zip_bytes() -> bytes:
    """生成可直接下载的插件模板 zip（根目录含 SKILL.md / plugin.json / main.py）。"""
    manifest = {
        "schema_version": 1,
        "id": "example-plugin",
        "name": "示例插件",
        "version": "1.0.0",
        "description": "包含回声与打招呼两个工具的示例插件",
        "author": "本地用户",
        "category": "示例",
        "runtime": "python",
        "python": {"entry": "main.py"},
        "tools": _TEMPLATE_TOOLS,
    }
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        # 顶层目录 = skill 目录，解压后可直接放入 ~/.claude/skills 或 ~/.trae-cn/skills
        root = "daybreak-deck-plugin/"
        zf.writestr(root + "SKILL.md", _TEMPLATE_SKILL)
        zf.writestr(root + "plugin.json", json.dumps(manifest, ensure_ascii=False, indent=2))
        zf.writestr(root + "main.py", _TEMPLATE_MAIN)
        zf.writestr(root + "README.md", _TEMPLATE_README)
        zf.writestr(root + "selftest.py", _TEMPLATE_SELFTEST)
    return buf.getvalue()


# ============================ 执行 ============================

def _render(value, inputs: dict):
    """替换 HTTP 模板里的 ${inputs.name}（递归 dict/list/str）。"""
    if isinstance(value, str):
        return _INPUT_VAR_RE.sub(
            lambda m: str(inputs.get(m.group(1), "") if inputs.get(m.group(1)) is not None else ""),
            value)
    if isinstance(value, dict):
        return {str(k): _render(v, inputs) for k, v in value.items()}
    if isinstance(value, list):
        return [_render(v, inputs) for v in value]
    return value


def _python_cmd() -> list:
    if not getattr(sys, "frozen", False):
        return [sys.executable]
    override = os.environ.get("DAYBREAK_PYTHON", "").strip()
    if override and Path(override).is_file():
        return [override]
    for name in ("python", "python3"):
        found = shutil.which(name)
        if found:
            return [found]
    launcher = shutil.which("py")
    if launcher:
        return [launcher, "-3"]
    raise PluginError("PLUGIN_NO_PYTHON",
                      "未找到可用的 Python 解释器，请安装 Python 3 或设置 DAYBREAK_PYTHON")


def _run_python(manifest: dict, tool: dict, inputs: dict, timeout: float,
                cancel_event) -> dict:
    plugin_dir = _plugin_dir(manifest["id"])
    entry = _safe_child(plugin_dir, manifest["python"]["entry"])
    if not entry.is_file():
        raise PluginError("PLUGIN_INVALID", f"Python 入口文件不存在：{entry}")
    payload = json.dumps(
        {"plugin_id": manifest["id"], "tool": tool["name"], "inputs": inputs},
        ensure_ascii=False)
    env = os.environ.copy()
    env["PYTHONIOENCODING"] = "utf-8"
    env["PYTHONUTF8"] = "1"
    cmd = _python_cmd() + [str(entry)]
    with tempfile.TemporaryFile(mode="w+", encoding="utf-8", errors="replace") as out_f, \
            tempfile.TemporaryFile(mode="w+", encoding="utf-8", errors="replace") as err_f:
        try:
            proc = subprocess.Popen(
                cmd, cwd=str(plugin_dir), stdin=subprocess.PIPE, stdout=out_f, stderr=err_f,
                text=True, encoding="utf-8", errors="replace", env=env,
                # Windows 下禁止为子进程分配控制台窗口（否则打包版运行 Python 插件会弹黑框）
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                shell=False)
        except OSError as e:
            raise PluginError("PLUGIN_RUN_FAILED", f"启动 Python 插件失败：{e}") from None
        try:
            def _feed_stdin() -> None:
                try:
                    proc.stdin.write(payload)
                    proc.stdin.close()
                except (BrokenPipeError, OSError, ValueError):
                    pass

            threading.Thread(target=_feed_stdin, daemon=True).start()
            deadline = time.monotonic() + timeout
            while True:
                code = proc.poll()
                if code is not None:
                    break
                if cancel_event is not None and cancel_event.is_set():
                    _kill_process(proc)
                    raise PluginError("NODE_CANCELLED", "插件执行已取消")
                if time.monotonic() > deadline:
                    _kill_process(proc)
                    raise PluginError("PLUGIN_TIMEOUT", f"插件执行超时（{int(timeout)} 秒）")
                time.sleep(0.05)
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait(timeout=5)
        out_f.seek(0)
        err_f.seek(0)
        stdout = out_f.read().strip()
        stderr = err_f.read().strip()
        if code != 0:
            detail = (stderr or stdout or "无输出")[-800:]
            raise PluginError("PLUGIN_RUN_FAILED",
                              f"Python 插件退出码 {code}：{detail}")
    if not stdout:
        raise PluginError("PLUGIN_BAD_RESPONSE", "Python 插件没有输出 JSON")
    try:
        result = json.loads(stdout)
    except json.JSONDecodeError:
        raise PluginError("PLUGIN_BAD_RESPONSE",
                          f"Python 插件输出不是合法 JSON：{stdout[:300]}") from None
    if not isinstance(result, dict):
        raise PluginError("PLUGIN_BAD_RESPONSE", "Python 插件必须输出 JSON 对象")
    return result


def _run_http(manifest: dict, tool: dict, inputs: dict, timeout: float) -> dict:
    cfg = manifest["http"]
    h = tool["http"]
    url = cfg["base_url"].rstrip("/")
    path = str(h.get("path") or "")
    if path:
        url += "/" + path.lstrip("/")
    method = str(h.get("method") or "POST").upper()
    query = _render(h.get("query") or {}, inputs)
    if query:
        from urllib.parse import urlencode
        url += ("&" if "?" in url else "?") + urlencode(query)
    headers = {"Accept": "application/json"}
    headers.update({str(k): str(v) for k, v in (cfg.get("headers") or {}).items()})
    headers.update({str(k): str(v) for k, v in (h.get("headers") or {}).items()})
    headers = {k: v for k, v in _render(headers, inputs).items()}
    body = None
    if method not in ("GET", "HEAD", "DELETE") or h.get("body") is not None:
        rendered = _render(h.get("body"), inputs)
        if rendered is not None:
            body = json.dumps(rendered, ensure_ascii=False).encode("utf-8")
            headers.setdefault("Content-Type", "application/json")
    req = urllib.request.Request(url, data=body, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            status = resp.status
    except urllib.error.HTTPError as e:
        detail = e.read().decode("utf-8", errors="replace")[:500]
        raise PluginError("PLUGIN_HTTP_FAILED",
                          f"HTTP 插件返回 {e.code}：{detail}") from None
    except (urllib.error.URLError, OSError) as e:
        raise PluginError("PLUGIN_HTTP_FAILED", f"HTTP 插件请求失败：{e}") from None
    if not raw.strip():
        return {"status": status}
    try:
        result = json.loads(raw)
    except json.JSONDecodeError:
        raise PluginError("PLUGIN_BAD_RESPONSE",
                          f"HTTP 插件返回的不是 JSON：{raw[:300]}") from None
    if isinstance(result, dict):
        return result
    return {"result": result}


def run_plugin(plugin_id, tool_name, inputs=None, timeout=None, cancel_event=None) -> dict:
    """执行插件工具，返回输出对象（键与清单 outputs 对应）。"""
    manifest = get_plugin(plugin_id)
    tool = next((t for t in manifest["tools"]
                 if t["name"] == str(tool_name or "").strip()), None)
    if tool is None:
        raise PluginError("PLUGIN_TOOL_NOT_FOUND",
                          f"插件 {plugin_id} 中不存在工具：{tool_name}")
    clean_inputs = apply_defaults(plugin_id, tool["name"], inputs)
    _required_inputs(tool, clean_inputs)
    runtime = manifest.get(manifest.get("runtime") or "python") or {}
    candidates = [timeout, tool.get("timeout"), runtime.get("timeout")]
    numeric = []
    for value in candidates:
        if value in (None, ""):
            continue
        try:
            numeric.append(float(value))
        except (TypeError, ValueError):
            continue
    limit = _clamp_timeout(min(numeric) if numeric else None)
    if manifest["runtime"] == "python":
        return _run_python(manifest, tool, clean_inputs, limit, cancel_event)
    return _run_http(manifest, tool, clean_inputs, limit)
