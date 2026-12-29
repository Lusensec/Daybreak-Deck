"""本机子 Agent 配置：config/subagents.json。

子 Agent 是可复用的「独立执行单元」：主 Agent 通过 subagent:<id> 工具把任务
交给它，子 Agent 使用自己的提示词、模型、工具白名单与限制运行，最终只把
结果返回给主 Agent。

配置只保存在本机，不写入工作流数据；工作流节点保存子 Agent 的 ID 引用。
"""
from __future__ import annotations

import json
import os
import re
import tempfile
import threading
from pathlib import Path

_DEFAULT_MAX_STEPS = 20
_DEFAULT_TIMEOUT = 300.0
_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")

_PROJECT_ROOT = Path(__file__).resolve().parent.parent
_CONFIG_PATH = _PROJECT_ROOT / "config" / "subagents.json"
_write_guard = threading.Lock()


class SubagentError(Exception):
    """子 Agent 配置错误：code 供上层转成 BridgeError。"""

    def __init__(self, code: str, message: str = ""):
        self.code = code
        self.message = message
        super().__init__(f"{code}: {message}")


def set_root(root) -> None:
    """覆写项目根（测试用临时目录）。"""
    global _PROJECT_ROOT, _CONFIG_PATH
    _PROJECT_ROOT = Path(root)
    _CONFIG_PATH = _PROJECT_ROOT / "config" / "subagents.json"


def config_path() -> Path:
    return _CONFIG_PATH


# ============================ 基础解析 ============================

def _str(value, default: str = "") -> str:
    return str(value).strip() if value is not None else default


def _str_list(value) -> list:
    if isinstance(value, str):
        value = [value]
    if not isinstance(value, list):
        return []
    return [str(item).strip() for item in value if str(item or "").strip()]


def _str_map(value) -> dict:
    if not isinstance(value, dict):
        return {}
    return {str(k).strip(): v for k, v in value.items() if str(k or "").strip()}


def _optional_float(value):
    if value in (None, ""):
        return None
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def _optional_int(value):
    if value in (None, ""):
        return None
    try:
        return int(float(value))
    except (TypeError, ValueError):
        return None


def _clamp_steps(value) -> int:
    number = _optional_int(value)
    if number is None:
        return _DEFAULT_MAX_STEPS
    return max(1, number)


def _clamp_timeout(value) -> float:
    number = _optional_float(value)
    if number is None:
        return _DEFAULT_TIMEOUT
    return max(1.0, number)


def _tool_params(value) -> dict:
    """工具默认参数：{token: {字段: 值}}，空值视为未配置。"""
    if not isinstance(value, dict):
        return {}
    out: dict = {}
    for key, args in value.items():
        token = _str(key)
        if not token or not isinstance(args, dict):
            continue
        clean = {str(k): v for k, v in args.items()
                 if _str(k) and v not in (None, "")}
        if clean:
            out[token] = clean
    return out


def _validate(patch) -> dict:
    if not isinstance(patch, dict):
        raise SubagentError("SUBAGENT_INVALID", "子 Agent 配置必须是对象")
    sid = _str(patch.get("id"))
    if not _ID_RE.match(sid):
        raise SubagentError(
            "SUBAGENT_BAD_ID",
            f"非法子 Agent ID：{sid!r}（字母/数字/下划线/短横线，1-64 位）",
        )
    mode = _str(patch.get("tools_mode")).lower() or "inherit"
    if mode not in ("inherit", "custom"):
        raise SubagentError("SUBAGENT_INVALID", "tools_mode 必须是 inherit 或 custom")
    temperature = _optional_float(patch.get("temperature"))
    if temperature is not None:
        temperature = max(0.0, min(2.0, temperature))
    max_tokens = _optional_int(patch.get("max_tokens"))
    if max_tokens is not None:
        max_tokens = max(1, max_tokens)
    max_input_tokens = _optional_int(patch.get("max_input_tokens"))
    if max_input_tokens is not None:
        max_input_tokens = max(0, max_input_tokens)
    return {
        "id": sid,
        "name": _str(patch.get("name")) or sid,
        "description": _str(patch.get("description")),
        "system_prompt": _str(patch.get("system_prompt")),
        "prompt": _str(patch.get("prompt")),
        "model": _str(patch.get("model")),
        "base_url": _str(patch.get("base_url")),
        "api_key": _str(patch.get("api_key")),
        "temperature": temperature,
        "max_input_tokens": max_input_tokens,
        "max_tokens": max_tokens,
        "reasoning_effort": _str(patch.get("reasoning_effort")),
        "max_steps": _clamp_steps(patch.get("max_steps")),
        "timeout": _clamp_timeout(patch.get("timeout")),
        "tools_mode": mode,
        "tools": _str_list(patch.get("tools")),
        "tool_params": _tool_params(patch.get("tool_params")),
        "knowledge": _str_list(patch.get("knowledge")),
        "knowledge_bases": _str_list(patch.get("knowledge_bases")),
        "skills": _str_list(patch.get("skills")),
        "workspace": _str(patch.get("workspace")),
        # 绑定的全局 Agent（agentref）：执行时以该全局 Agent 的独立会话/工作区/档案生效
        "ref_agent": _str(patch.get("ref_agent")),
    }


# ============================ 配置 CRUD ============================

def _atomic_write(obj) -> None:
    _CONFIG_PATH.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=str(_CONFIG_PATH.parent), prefix=".subagents_")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(obj, f, ensure_ascii=False, indent=4)
        os.replace(tmp, _CONFIG_PATH)
    except Exception:
        if os.path.exists(tmp):
            os.remove(tmp)
        raise


def _raw_subagents() -> list:
    try:
        data = json.loads(_CONFIG_PATH.read_text(encoding="utf-8"))
    except (FileNotFoundError, json.JSONDecodeError, OSError):
        return []
    if isinstance(data, dict):
        data = data.get("subagents")
    if not isinstance(data, list):
        return []
    return [item for item in data if isinstance(item, dict)]


def list_subagents() -> list:
    """返回全部子 Agent 配置（按名称排序；非法项跳过）。"""
    out = []
    for item in _raw_subagents():
        try:
            out.append(_validate(item))
        except SubagentError:
            continue
    out.sort(key=lambda item: item["name"].lower())
    return out


def get_subagent(subagent_id) -> dict:
    key = _str(subagent_id)
    for item in list_subagents():
        if item["id"] == key:
            return item
    raise SubagentError("SUBAGENT_NOT_FOUND", f"子 Agent 不存在：{subagent_id}")


def save_subagent(patch) -> dict:
    """新增或更新一个子 Agent（同 ID 覆盖）；返回保存后的配置。"""
    subagent = _validate(patch)
    with _write_guard:
        items = list_subagents()
        replaced = False
        for index, item in enumerate(items):
            if item["id"] == subagent["id"]:
                items[index] = subagent
                replaced = True
                break
        if not replaced:
            items.append(subagent)
        items.sort(key=lambda item: item["name"].lower())
        _atomic_write({"version": 1, "subagents": items})
    return subagent


def delete_subagent(subagent_id) -> dict:
    key = _str(subagent_id)
    with _write_guard:
        items = [item for item in list_subagents() if item["id"] != key]
        _atomic_write({"version": 1, "subagents": items})
    return {"ok": True}
