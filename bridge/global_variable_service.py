"""全局变量 service：config/global_variables.json（跨工作流共享的固定配置，原子写）。

变量对象：
  {"name": "api_base", "type": "string", "value": "https://api.example.com",
   "description": "接口根地址"}
  - name 必填且作用域内唯一：仅中英文、数字、下划线、短横线，1-64 位，
    不得包含 "." 与空白
  - type 必填，沿用工作流变量类型（string / integer / number / boolean / time /
    object / array / file* / array<...>）
  - value 必填并统一按字符串保存；object / array 必须是合法 JSON 文本
  - description 可选

设计对齐 settings_service / subagent_service：
  - 相对项目根（frozen → exe 旁；开发 → 仓库根），set_root 供测试隔离
  - 原子写（临时文件 + os.replace）；文件缺失/损坏/读失败 → 空列表（不抛）
  - 读无缓存：每次读盘，保证多进程/多端改动能即时看到
"""
from __future__ import annotations

import json
import os
import re
import sys
import tempfile
import threading
from pathlib import Path

# 项目根（bridge/global_variable_service.py → 上一级；frozen → exe 旁）
if getattr(sys, "frozen", False):
    _PROJECT_ROOT = Path(sys.executable).resolve().parent
else:
    _PROJECT_ROOT = Path(__file__).resolve().parent.parent
_CONFIG_PATH = _PROJECT_ROOT / "config" / "global_variables.json"
_write_guard = threading.Lock()

# 名称规则：首字符为中英文/下划线，其后允许数字与短横线
_VAR_NAME_RE = re.compile(r"^[A-Za-z_\u4e00-\u9fa5][A-Za-z0-9_\u4e00-\u9fa5-]{0,63}$")


class GlobalVariableError(Exception):
    """全局变量配置错误：code 供上层转成 BridgeError。"""

    def __init__(self, code: str, message: str = ""):
        self.code = code
        self.message = message
        super().__init__(f"{code}: {message}")


def set_root(root) -> None:
    """覆写项目根（测试用临时目录，避免污染真实 config/）。"""
    global _PROJECT_ROOT, _CONFIG_PATH
    _PROJECT_ROOT = Path(root)
    _CONFIG_PATH = _PROJECT_ROOT / "config" / "global_variables.json"


# ============================ 校验与归一化 ============================

def _value_text(value) -> str:
    """变量值统一转字符串：容器走 JSON，None 视为空串。"""
    if value is None:
        return ""
    if isinstance(value, str):
        return value
    if isinstance(value, (dict, list)):
        return json.dumps(value, ensure_ascii=False)
    return str(value)


def _json_problem(vtype: str, text: str):
    """object / array 的 JSON 合法性检查；返回错误描述，合法时返回 None。"""
    t = (vtype or "").strip().lower()
    is_array = t.startswith("array")
    if t != "object" and not is_array:
        return None
    try:
        parsed = json.loads(text)
    except (TypeError, ValueError):
        return "数组类型的值必须是合法 JSON" if is_array else "对象类型的值必须是合法 JSON"
    if is_array and not isinstance(parsed, list):
        return "array 类型的值必须是 JSON 数组"
    if t == "object" and not isinstance(parsed, dict):
        return "object 类型的值必须是 JSON 对象"
    return None


def _normalize_item(item, index: int) -> dict:
    """校验并归一化单个变量（非法抛 GlobalVariableError）。"""
    if not isinstance(item, dict):
        raise GlobalVariableError(
            "GLOBAL_VARIABLE_INVALID", f"第 {index + 1} 个变量必须是对象")
    name = str(item.get("name") or "").strip()
    if not name:
        raise GlobalVariableError("GLOBAL_VARIABLE_INVALID", "变量名不能为空")
    if not _VAR_NAME_RE.match(name):
        raise GlobalVariableError(
            "GLOBAL_VARIABLE_INVALID",
            f"变量名非法：{name!r}（仅中英文/数字/下划线/短横线，1-64 位，"
            f"且不得包含 . 与空白）")
    vtype = str(item.get("type") or "").strip()
    if not vtype:
        raise GlobalVariableError(
            "GLOBAL_VARIABLE_INVALID", f"变量 {name} 缺少类型")
    value = _value_text(item.get("value"))
    problem = _json_problem(vtype, value)
    if problem:
        raise GlobalVariableError(
            "GLOBAL_VARIABLE_INVALID", f"变量 {name} 的{problem}")
    return {
        "name": name,
        "type": vtype,
        "value": value,
        "description": str(item.get("description") or "").strip(),
    }


# ============================ 配置读写 ============================

def _atomic_write(obj) -> None:
    _CONFIG_PATH.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=str(_CONFIG_PATH.parent), prefix=".globals_")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(obj, f, ensure_ascii=False, indent=4)
        os.replace(tmp, _CONFIG_PATH)
    except Exception:
        if os.path.exists(tmp):
            os.remove(tmp)
        raise


def _raw_variables() -> list:
    """读盘（缺失/损坏/读失败 → []；调用方逐项校验）。"""
    try:
        data = json.loads(_CONFIG_PATH.read_text(encoding="utf-8"))
    except (FileNotFoundError, json.JSONDecodeError, OSError):
        return []
    if isinstance(data, dict):
        data = data.get("variables")
    if not isinstance(data, list):
        return []
    return [item for item in data if isinstance(item, dict)]


def list_variables() -> list:
    """返回全部全局变量（非法项跳过）。每次读盘，不使用缓存。"""
    out = []
    for index, item in enumerate(_raw_variables()):
        try:
            out.append(_normalize_item(item, index))
        except GlobalVariableError:
            continue
    return out


def save_variables(variables) -> list:
    """整体替换全局变量：校验全部通过后原子写，返回保存后的列表。"""
    if not isinstance(variables, list):
        raise GlobalVariableError(
            "GLOBAL_VARIABLE_INVALID", "variables 必须是数组")
    items: list = []
    seen: set[str] = set()
    for index, item in enumerate(variables):
        var = _normalize_item(item, index)
        if var["name"] in seen:
            raise GlobalVariableError(
                "GLOBAL_VARIABLE_INVALID", f"变量名重复：{var['name']}")
        seen.add(var["name"])
        items.append(var)
    with _write_guard:
        try:
            _atomic_write({"version": 1, "variables": items})
        except OSError as e:
            raise GlobalVariableError(
                "GLOBAL_VARIABLE_WRITE_FAILED", f"写入全局变量失败：{e}")
    return items
