"""AI 模型配置 service：config/llm.json（本机配置，原子写，不写入 config.json）。

新数据格式（多模型）：
  {
    "enabled": false,
    "active_id": "deepseek",
    "models": [
      {
        "id": "deepseek",
        "name": "DeepSeek",
        "provider": "deepseek",
        "base_url": "https://api.deepseek.com/v1",
        "api_key": "",
        "model": "deepseek-chat",
        "temperature": 0.7,
        "max_tokens": 4096,
        "system_prompt": ""
      },
      ...
    ]
  }

旧格式（自动迁移）：
  {
    "enabled": false,
    "provider": "deepseek",
    "base_url": "...",
    "api_key": "...",
    "model": "...",
    ...
  }

get_config() 返回 *当前激活模型* 的扁平配置（与旧格式兼容，供其他 service 直接读字段）。
"""
from __future__ import annotations

import base64
import json
import mimetypes
import os
import queue
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
import uuid
from pathlib import Path
from typing import Any, Dict, List

from . import otel_tracing

# 项目根（bridge/llm_service.py → 上一级；frozen → exe 旁）
if getattr(sys, "frozen", False):
    _PROJECT_ROOT = Path(sys.executable).resolve().parent
else:
    _PROJECT_ROOT = Path(__file__).resolve().parent.parent
_CONFIG_PATH = _PROJECT_ROOT / "config" / "llm.json"

_MODEL_FIELD_DEFAULTS: Dict[str, Any] = {
    "base_url": "",
    "api_key": "",
    "model": "",
    "display_name": "",
    "vendor_name": "",
    # 归属的供应商 ID（指向顶层 vendors 集合；空 = 未归属，前端按 Base URL 兜底分组）
    "vendor_id": "",
    "temperature": 0.7,
    "max_tokens": 4096,
    "max_input_tokens": 0,
    "reasoning_effort": "",
    # 该模型可选用的思考档位（如 low / medium / high）；空列表表示不限制
    "reasoning_efforts": [],
    "protocol": "chat_completions",
    # 该模型是否支持图片输入（视觉理解）；勾选后 Agent 对话才能附加图片
    "vision": False,
    "system_prompt": "",
}

# 目前实际实现的两种 OpenAI 系协议；不展示无法工作的占位协议
_API_PROTOCOLS = ("chat_completions", "responses")

# 供应商实体字段（顶层 vendors 集合；供应商可 0 个模型独立存在）
_VENDOR_FIELD_DEFAULTS: Dict[str, Any] = {
    "name": "",
    "provider": "custom",
    "protocol": "chat_completions",
    "base_url": "",
    "api_key": "",
}

# 内置提供商模板（仅用于旧格式迁移起点；不再自动注入配置、不可再删除保护的默认卡片）
_BUILTIN: List[Dict[str, Any]] = [
    {
        "id": "deepseek",
        "name": "DeepSeek",
        "provider": "deepseek",
        "base_url": "https://api.deepseek.com/v1",
        "api_key": "",
        "model": "deepseek-chat",
        "display_name": "",
        "temperature": 0.7,
        "max_tokens": 4096,
        "max_input_tokens": 0,
        "reasoning_effort": "",
        "reasoning_efforts": [],
        "protocol": "chat_completions",
        "system_prompt": "",
    },
    {
        "id": "openai",
        "name": "OpenAI",
        "provider": "openai",
        "base_url": "https://api.openai.com/v1",
        "api_key": "",
        "model": "gpt-4o",
        "display_name": "",
        "temperature": 0.7,
        "max_tokens": 4096,
        "max_input_tokens": 0,
        "reasoning_effort": "",
        "reasoning_efforts": [],
        "protocol": "chat_completions",
        "system_prompt": "",
    },
]

_BUILTIN_IDS = frozenset(m["id"] for m in _BUILTIN)

_WRITE_GUARD = threading.Lock()


class LLMError(Exception):
    def __init__(self, code: str, message: str = "",
                 http_status: int | None = None):
        self.code = code
        self.message = message
        # HTTP 状态码（LLM_HTTP_ERROR 时携带，供上层区分 4xx 配置错与 429/5xx 瞬态错）
        self.http_status = http_status
        super().__init__(f"{code}: {message}")


def set_root(root) -> None:
    """覆写项目根（测试用临时目录）。"""
    global _PROJECT_ROOT, _CONFIG_PATH
    _PROJECT_ROOT = Path(root)
    _CONFIG_PATH = _PROJECT_ROOT / "config" / "llm.json"


def config_path() -> Path:
    return _CONFIG_PATH


def _atomic_write(path: Path, obj) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), prefix=".llm_")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(obj, f, ensure_ascii=False, indent=4)
        os.replace(tmp, path)
    except Exception:
        if os.path.exists(tmp):
            os.remove(tmp)
        raise


def _raw() -> dict:
    try:
        data = json.loads(_CONFIG_PATH.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (FileNotFoundError, json.JSONDecodeError, OSError):
        return {}


def _migrate(old: dict) -> dict:
    """旧格式（扁平）→ 新格式（models 列表）。只迁移旧配置实际使用的模型条目，不再注入默认内置卡片。"""
    provider = str(old.get("provider") or "deepseek").strip() or "deepseek"
    if provider not in _BUILTIN_IDS:
        provider = "custom"
    # 取内置或自定义模板（内置模板仅作迁移起点，不自动追加其他默认条目）
    if provider in _BUILTIN_IDS:
        template = dict(next(m for m in _BUILTIN if m["id"] == provider))
    else:
        template = {
            "id": "custom_default",
            "name": old.get("model") or "Custom Model",
            "provider": "custom",
            **_MODEL_FIELD_DEFAULTS,
        }
    # 用旧字段覆盖（含后续版本新增的可选字段）
    for key in _MODEL_FIELD_DEFAULTS:
        if key in old:
            template[key] = old[key]
    return {
        "enabled": old.get("enabled", True),
        "active_id": template["id"],
        "vendors": [],
        "models": [template],
    }


def _load_all() -> dict:
    """读取完整配置（新格式），自动迁移旧格式。"""
    raw = _raw()
    if "models" in raw and isinstance(raw.get("models"), list):
        data = dict(raw)
        # 不再自动补内置默认条目；模型列表可以为空
        if "active_id" not in data:
            data["active_id"] = data["models"][0]["id"] if data["models"] else ""
        if "enabled" not in data:
            data["enabled"] = True
        # 旧版本配置：只补内存默认值，保存时自然落盘，不做强制迁移
        for m in data["models"]:
            if not isinstance(m, dict):
                continue
            for key, default in _MODEL_FIELD_DEFAULTS.items():
                m.setdefault(key, list(default) if isinstance(default, list) else default)
            m["display_name"] = str(m.get("display_name") or "")
            if m.get("protocol") not in _API_PROTOCOLS:
                m["protocol"] = "chat_completions"
        # vendors 集合（独立供应商实体；补默认值 + 清理非 dict 条目）
        vendors = data.get("vendors")
        if not isinstance(vendors, list):
            vendors = []
            data["vendors"] = vendors
        for v in list(vendors):
            if not isinstance(v, dict):
                vendors.remove(v)
                continue
            v["id"] = str(v.get("id") or uuid.uuid4().hex[:12])
            for key, default in _VENDOR_FIELD_DEFAULTS.items():
                v.setdefault(key, default)
            v["name"] = str(v.get("name") or "")
            if str(v.get("provider") or "custom") not in ("deepseek", "openai", "custom"):
                v["provider"] = "custom"
            if str(v.get("protocol") or "") not in _API_PROTOCOLS:
                v["protocol"] = "chat_completions"
        return data
    # 旧格式迁移
    if not raw:
        # 无任何配置：空模型列表，不预置默认供应商/模型
        return {
            "enabled": True,
            "active_id": "",
            "vendors": [],
            "models": [],
        }
    return _migrate(raw)


def _save_all(data: dict) -> None:
    _atomic_write(_CONFIG_PATH, data)


def _find_model(data: dict, model_id: str) -> dict | None:
    for m in data.get("models") or []:
        if isinstance(m, dict) and m.get("id") == model_id:
            return m
    return None


def _find_vendor(data: dict, vendor_id: str) -> dict | None:
    for v in data.get("vendors") or []:
        if isinstance(v, dict) and str(v.get("id") or "") == vendor_id:
            return v
    return None


def _coerce_vendor(key: str, value: Any) -> Any:
    """校验/收敛供应商字段；name 截断 80 字符，其余走模型字段同款校验。"""
    if key not in _VENDOR_FIELD_DEFAULTS:
        raise LLMError("LLM_INVALID", f"未知供应商配置项 {key}")
    if key == "name":
        return str(value or "").strip()[:80]
    return _coerce(key, str(value))


def _get_active(data: dict) -> dict:
    active_id = str(data.get("active_id") or "")
    m = _find_model(data, active_id)
    if m:
        return m
    # 回退到第一个
    models = data.get("models") or []
    if models:
        return models[0]
    # 无模型条目：返回空配置（model 为空），调用方按 LLM_NO_MODEL 处理
    return {**_MODEL_FIELD_DEFAULTS, "id": "", "name": "", "provider": "custom"}


# ── 公开 API（保持旧接口兼容）─────────────────────────────────────────

def get_config() -> dict:
    """返回 *当前激活模型* 的扁平配置（与旧格式一致）。"""
    data = _load_all()
    m = _get_active(data)
    out: Dict[str, Any] = {k: m.get(k, _MODEL_FIELD_DEFAULTS.get(k, "")) for k in _MODEL_FIELD_DEFAULTS}
    out["enabled"] = data.get("enabled", True)
    out["provider"] = m.get("provider") or "custom"
    out["id"] = m.get("id", "")
    out["name"] = m.get("name", "")
    out["display_name"] = str(m.get("display_name") or "")
    out["model_display"] = str(m.get("display_name") or m.get("model") or "")
    return out


def get_model_config(model_id: str = "") -> dict:
    """按模型 ID 返回扁平配置；ID 为空/不存在时返回当前激活模型配置。"""
    mid = str(model_id or "").strip()
    if not mid:
        return get_config()
    for m in _load_all().get("models") or []:
        if str(m.get("id") or "") == mid:
            out: Dict[str, Any] = {
                k: m.get(k, _MODEL_FIELD_DEFAULTS.get(k, ""))
                for k in _MODEL_FIELD_DEFAULTS
            }
            out["enabled"] = True
            out["provider"] = m.get("provider", "custom")
            out["id"] = str(m.get("id") or "")
            out["name"] = str(m.get("name") or "")
            out["display_name"] = str(m.get("display_name") or "")
            out["model_display"] = str(m.get("display_name") or m.get("model") or "")
            return out
    # 未找到该条目：退回当前激活配置（对话仍可用，不因切换失效）
    return get_config()


# Agent 单条用户消息的字符上限推导：
#  - 模型 max_input_tokens > 0：允许用户输入占用上下文比例 _MESSAGE_MAX_CHARS_RATIO
#    （1 字符 ≈ 1 token 保守估算，剩余一半留给系统提示 / 工具 schema / 历史 / 工具结果）
#  - 未配置（0 / 缺失 / 非法）：保守回退 _MESSAGE_MAX_CHARS_FALLBACK
_MESSAGE_MAX_CHARS_FALLBACK = 8000
_MESSAGE_MAX_CHARS_RATIO = 0.5


def message_char_limit(max_input_tokens) -> int:
    """按模型 max_input_tokens 推导 Agent 单条用户消息的字符上限。

    max_input_tokens > 0 → max(8000, int(max_input_tokens * 0.5))；
    未配置（0/缺失/非法）→ 回退 8000。"""
    try:
        tokens = int(float(max_input_tokens or 0))
    except (TypeError, ValueError):
        tokens = 0
    if tokens <= 0:
        return _MESSAGE_MAX_CHARS_FALLBACK
    return max(_MESSAGE_MAX_CHARS_FALLBACK, int(tokens * _MESSAGE_MAX_CHARS_RATIO))


def _coerce(key: str, value: Any) -> Any:
    if key not in _MODEL_FIELD_DEFAULTS and key not in ("name", "id", "provider"):
        raise LLMError("LLM_KEY_INVALID", f"未知配置项 {key}")
    default = _MODEL_FIELD_DEFAULTS.get(key, "")
    if isinstance(default, bool):
        if not isinstance(value, bool):
            raise LLMError("LLM_INVALID", f"配置项 {key} 需要布尔值")
        return value
    if isinstance(default, (int, float)) and not isinstance(default, bool):
        if isinstance(value, bool):
            raise LLMError("LLM_INVALID", f"配置项 {key} 需要数字")
        try:
            number = float(value)
        except (TypeError, ValueError):
            raise LLMError("LLM_INVALID", f"配置项 {key} 需要数字") from None
        if key == "temperature":
            if not 0 <= number <= 2:
                raise LLMError("LLM_INVALID", "temperature 必须在 0 ~ 2 之间")
            return round(number, 2)
        if key == "max_tokens":
            if number < 1:
                raise LLMError("LLM_INVALID", "max_tokens 必须大于等于 1")
            return int(number)
        if key == "max_input_tokens":
            if number < 0:
                raise LLMError("LLM_INVALID", "max_input_tokens 不能小于 0")
            return int(number)
        return number
    if key == "reasoning_efforts":
        if not isinstance(value, (list, tuple)):
            raise LLMError("LLM_INVALID", "reasoning_efforts 需要数组")
        levels: List[str] = []
        for item in value:
            level = _reasoning_effort(item)
            if level and level not in levels:
                levels.append(level)
        return levels
    if not isinstance(value, str):
        raise LLMError("LLM_INVALID", f"配置项 {key} 需要字符串")
    text = value.strip()
    if key == "provider" and text not in ("deepseek", "openai", "custom"):
        raise LLMError("LLM_INVALID", "provider 必须是 deepseek / openai / custom 之一")
    if key == "protocol" and text not in _API_PROTOCOLS:
        raise LLMError("LLM_INVALID", "protocol 必须是 chat_completions / responses 之一")
    if key == "reasoning_effort":
        return _reasoning_effort(text)
    if key == "base_url":
        if text and not text.lower().startswith(("http://", "https://")):
            raise LLMError("LLM_INVALID", "base_url 必须以 http:// 或 https:// 开头")
        return text.rstrip("/") if text else text
    if key == "model" and not text:
        raise LLMError("LLM_INVALID", "model 不能为空")
    if key in ("display_name", "vendor_name"):
        return text[:80]
    return value if key == "system_prompt" else text


def save_config(patch: dict) -> dict:
    """更新 *当前激活模型* 的配置（兼容旧接口，返回扁平配置）。
    支持全局字段 enabled 单独处理。"""
    if not isinstance(patch, dict) or not patch:
        raise LLMError("LLM_INVALID", "config 必须为非空对象")
    with _WRITE_GUARD:
        data = _load_all()
        if not data.get("models"):
            # 无模型条目：创建自定义条目承接保存（不再预置内置模型）
            m = {**_MODEL_FIELD_DEFAULTS, "id": "custom_default", "name": "Custom Model", "provider": "custom"}
            data["models"].append(m)
            data["active_id"] = m["id"]
        else:
            m = _get_active(data)
        for k, v in patch.items():
            if k == "enabled":
                data["enabled"] = bool(v)
            else:
                m[str(k)] = _coerce(str(k), v)
        _save_all(data)
    return get_config()


# ── 多模型 API ──────────────────────────────────────────────────────

def list_all() -> dict:
    """返回所有模型 + 供应商集合 + 全局设置。"""
    data = _load_all()
    return {
        "enabled": data.get("enabled", True),
        "active_id": data.get("active_id", ""),
        "vendors": [dict(v) for v in data.get("vendors") or [] if isinstance(v, dict)],
        "models": [dict(m) for m in data.get("models") or [] if isinstance(m, dict)],
    }


def _construct_model(entry: dict) -> tuple[str, dict]:
    """由前端传入的字段构造一个完整模型条目；返回 (model_id, new_model)。

    字段缺省值与 add_model 保持一致；_coerce 校验失败会抛 LLMError。
    """
    if not isinstance(entry, dict):
        raise LLMError("LLM_INVALID", "model 必须为对象")
    model_id = str(entry.get("id") or uuid.uuid4().hex[:12])
    name = str(entry.get("name") or "Custom Model").strip() or "Custom Model"
    provider = str(entry.get("provider") or "custom").strip()
    new_model = {
        "id": model_id,
        "name": name,
        "provider": provider,
        "base_url": _coerce("base_url", str(entry.get("base_url") or "")),
        "api_key": _coerce("api_key", str(entry.get("api_key") or "")),
        "model": _coerce("model", str(entry.get("model") or name)),
        "display_name": _coerce("display_name", str(entry.get("display_name") or "")),
        "vendor_name": _coerce("vendor_name", str(entry.get("vendor_name") or "")),
        # 归属供应商（可选）；供应商删除后此值会被后端清空，模型本身保留
        "vendor_id": str(entry.get("vendor_id") or "").strip(),
        "temperature": _coerce("temperature", entry.get("temperature", 0.7)),
        "max_tokens": _coerce("max_tokens", entry.get("max_tokens", 4096)),
        "max_input_tokens": _coerce("max_input_tokens", entry.get("max_input_tokens", 0)),
        "reasoning_effort": _coerce("reasoning_effort", str(entry.get("reasoning_effort") or "")),
        "reasoning_efforts": _coerce("reasoning_efforts", entry.get("reasoning_efforts") or []),
        "protocol": _coerce("protocol", str(entry.get("protocol") or "chat_completions")),
        "vision": _coerce("vision", entry.get("vision", False)),
        "system_prompt": _coerce("system_prompt", str(entry.get("system_prompt") or "")),
    }
    return model_id, new_model


def add_model(entry: dict) -> dict:
    """新增一个模型条目，返回完整模型列表。"""
    model_id, new_model = _construct_model(entry)
    with _WRITE_GUARD:
        data = _load_all()
        # 检查 ID 不重复
        if _find_model(data, model_id):
            raise LLMError("LLM_ID_EXISTS", f"模型 ID {model_id} 已存在")
        data["models"].append(new_model)
        _save_all(data)
    return list_all()


def add_models_batch(entries: list) -> dict:
    """批量新增模型条目（原子写一次），返回 {"added": n, **list_all()}。

    用于「获取模型」弹框中勾选多个上游模型后一次性入库；
    已存在的 (base_url, model) 会被跳过，避免产生重复卡片。
    """
    if not isinstance(entries, (list, tuple)) or not entries:
        raise LLMError("LLM_INVALID", "models 必须为非空数组")
    with _WRITE_GUARD:
        data = _load_all()
        existing_ids = {str(m.get("id")) for m in data["models"]}
        seen_keys = {
            (str(m.get("base_url") or "").rstrip("/"), str(m.get("model") or ""))
            for m in data["models"]
        }
        added = 0
        for entry in entries:
            model_id, new_model = _construct_model(entry)
            key = (str(new_model.get("base_url") or "").rstrip("/"), str(new_model.get("model") or ""))
            if model_id in existing_ids or key in seen_keys:
                continue
            data["models"].append(new_model)
            existing_ids.add(model_id)
            seen_keys.add(key)
            added += 1
        _save_all(data)
    out = list_all()
    out["added"] = added
    return out


def vendor_add(entry: dict) -> dict:
    """新增一个供应商卡片（可 0 个模型），返回完整模型 + 供应商列表。"""
    if not isinstance(entry, dict):
        raise LLMError("LLM_INVALID", "vendor 必须为对象")
    vendor_id = str(entry.get("id") or uuid.uuid4().hex[:12]).strip()
    with _WRITE_GUARD:
        data = _load_all()
        if _find_vendor(data, vendor_id):
            raise LLMError("LLM_ID_EXISTS", f"供应商 ID {vendor_id} 已存在")
        vendors = data.setdefault("vendors", [])
        vendors.append({
            "id": vendor_id,
            "name": _coerce_vendor("name", str(entry.get("name") or "")),
            "provider": _coerce_vendor("provider", str(entry.get("provider") or "custom")),
            "protocol": _coerce_vendor("protocol", str(entry.get("protocol") or "chat_completions")),
            "base_url": _coerce_vendor("base_url", str(entry.get("base_url") or "")),
            "api_key": _coerce_vendor("api_key", str(entry.get("api_key") or "")),
        })
        _save_all(data)
    return list_all()


def vendor_update(vendor_id: str, patch: dict) -> dict:
    """更新供应商字段；连接字段（Base URL/API Key/服务商/协议）同步下推给其下模型，
    保证 get_config（按激活模型取连接参数）行为一致。"""
    if not isinstance(patch, dict) or not patch:
        raise LLMError("LLM_INVALID", "patch 必须为非空对象")
    with _WRITE_GUARD:
        data = _load_all()
        v = _find_vendor(data, vendor_id)
        if not v:
            raise LLMError("VENDOR_NOT_FOUND", f"供应商 {vendor_id} 不存在")
        for k, val in patch.items():
            v[str(k)] = _coerce_vendor(str(k), val)
        # 连接字段下推给该供应商下的模型
        for m in data.get("models") or []:
            if isinstance(m, dict) and str(m.get("vendor_id") or "") == vendor_id:
                for k in ("provider", "base_url", "api_key", "protocol"):
                    m[k] = v.get(k, _MODEL_FIELD_DEFAULTS.get(k, ""))
        _save_all(data)
    return list_all()


def vendor_remove(vendor_id: str) -> dict:
    """删除供应商卡片；其下模型保留，vendor_id 清空后回落 Base URL 兜底分组。"""
    with _WRITE_GUARD:
        data = _load_all()
        if not _find_vendor(data, vendor_id):
            raise LLMError("VENDOR_NOT_FOUND", f"供应商 {vendor_id} 不存在")
        data["vendors"] = [
            v for v in data.get("vendors") or [] if str(v.get("id") or "") != vendor_id
        ]
        for m in data.get("models") or []:
            if isinstance(m, dict) and str(m.get("vendor_id") or "") == vendor_id:
                m["vendor_id"] = ""
        _save_all(data)
    return list_all()


def update_model(model_id: str, patch: dict) -> dict:
    """更新指定模型的配置，返回完整模型列表。"""
    if not isinstance(patch, dict) or not patch:
        raise LLMError("LLM_INVALID", "patch 必须为非空对象")
    with _WRITE_GUARD:
        data = _load_all()
        m = _find_model(data, model_id)
        if not m:
            raise LLMError("LLM_NOT_FOUND", f"模型 {model_id} 不存在")
        for k, v in patch.items():
            m[str(k)] = _coerce(str(k), v)
        _save_all(data)
    return list_all()


def remove_model(model_id: str) -> dict:
    """删除指定模型（含原内置 deepseek / openai 条目，均可删除），返回完整模型列表。"""
    with _WRITE_GUARD:
        data = _load_all()
        if not _find_model(data, model_id):
            raise LLMError("LLM_NOT_FOUND", f"模型 {model_id} 不存在")
        data["models"] = [m for m in data.get("models") or [] if m.get("id") != model_id]
        # 如果删除的是激活模型，切到第一个（列表为空则清空激活）
        if data.get("active_id") == model_id:
            data["active_id"] = data["models"][0]["id"] if data["models"] else ""
        _save_all(data)
    return list_all()


def set_active(model_id: str) -> dict:
    """设置激活模型，返回完整模型列表。"""
    with _WRITE_GUARD:
        data = _load_all()
        if not _find_model(data, model_id):
            raise LLMError("LLM_NOT_FOUND", f"模型 {model_id} 不存在")
        data["active_id"] = model_id
        _save_all(data)
    return list_all()


def list_remote_models(override: dict | None = None) -> dict:
    """从 Base URL 上游 GET /models 获取可用模型 ID 列表。

    可传正在编辑、尚未保存的 base_url/api_key；不读取或返回密钥。
    """
    cfg = get_config()
    override = override if isinstance(override, dict) else {}

    def _value(key: str) -> str:
        # None 表示未提供；显式空字符串必须尊重用户正在清空的输入，不能回退旧值
        value = override.get(key) if override.get(key) is not None else cfg.get(key)
        return str(value or "").strip()

    base_url = _value("base_url")
    api_key = _value("api_key")
    if not base_url:
        raise LLMError("LLM_NO_BASE_URL", "请先填写 Base URL")
    if not api_key:
        raise LLMError("LLM_NO_API_KEY", "请先填写 API Key")
    root = _api_root(base_url)
    parsed = _request_json("GET", f"{root}/models", api_key, 20.0)
    raw_items = parsed.get("data") if isinstance(parsed, dict) else None
    if not isinstance(raw_items, list):
        raise LLMError("LLM_BAD_RESPONSE", "上游 /models 未返回 data 列表")
    models: list[str] = []
    seen: set[str] = set()
    for item in raw_items:
        mid = ""
        if isinstance(item, dict):
            mid = str(item.get("id") or item.get("model") or "").strip()
        elif isinstance(item, str):
            mid = item.strip()
        if mid and mid not in seen:
            seen.add(mid)
            models.append(mid)
    models.sort()
    return {"models": models, "count": len(models)}


def test_connection(override: dict | None = None) -> dict:
    """用当前（或临时覆盖）配置做一次最小对话请求，返回耗时与回复。

    网络/鉴权错误统一抛 LLMError，便于 RPC 层回传 code + message。
    """
    cfg = get_config()
    if isinstance(override, dict):
        for k, v in override.items():
            # enabled 是全局开关，不属于模型字段，测试连接时忽略
            if k == "enabled":
                continue
            if k in _MODEL_FIELD_DEFAULTS or k == "provider":
                cfg[k] = _coerce(k, v)
    api_key = str(cfg.get("api_key") or "").strip()
    if not api_key:
        raise LLMError("LLM_NO_API_KEY", "请先填写 API Key")
    model = str(cfg.get("model") or "").strip()
    if not model:
        raise LLMError("LLM_NO_MODEL", "请先填写模型名")
    root = _api_root(str(cfg.get("base_url") or ""))
    effort = _reasoning_effort(cfg.get("reasoning_effort"))
    protocol = _protocol(cfg.get("protocol"))
    started = time.perf_counter()
    if protocol == "responses":
        result = _responses_call(
            root, api_key, model, [{"role": "user", "content": "ping"}],
            temperature=0, max_output_tokens=1, effort=effort,
            timeout=20.0, stream=False,
        )
        reply = str(result.get("content") or "")
    else:
        body = {
            "model": model,
            "messages": [{"role": "user", "content": "ping"}],
            "temperature": 0,
            "max_tokens": 1,
            "stream": False,
        }
        if effort:
            body["reasoning_effort"] = effort
        parsed = _request_json(
            "POST", f"{root}/chat/completions", api_key, 20.0, body)
        choices = parsed.get("choices")
        if not isinstance(choices, list) or not choices:
            err = parsed.get("error")
            detail = err.get("message") if isinstance(err, dict) else str(parsed)[:300]
            raise LLMError("LLM_BAD_RESPONSE", f"模型返回异常：{detail}")
        message = choices[0].get("message") if isinstance(choices[0], dict) else None
        reply = str(message.get("content") or "") if isinstance(message, dict) else ""
    latency_ms = int((time.perf_counter() - started) * 1000)
    return {"ok": True, "latency_ms": latency_ms, "model": model, "reply": reply}


_IMAGE_EXTS = {"png", "jpg", "jpeg", "gif", "webp", "bmp"}
_TEXT_EXTS = {
    "txt", "md", "markdown", "csv", "json", "xml", "yaml", "yml", "log", "html", "htm",
    "ini", "toml", "py", "js", "ts", "tsx", "jsx", "java", "go", "rs", "c", "cpp", "h",
    "hpp", "cs", "php", "rb", "sh", "bat", "ps1", "sql",
}
_AUDIO_EXTS = {"wav", "mp3"}
_VIDEO_EXTS = {"mp4", "mov", "avi", "mkv", "webm", "flv", "wmv"}
_FILE_TYPE_KIND = {
    "file:image": "image",
    "file:audio": "audio",
    "file:video": "video",
    "file:pdf": "file",
    "file:document": "file",
    "file:excel": "file",
    "file:ppt": "file",
    "file:txt": "text",
    "file:csv": "text",
    "file:json": "text",
}


def _attachment_ext(value: str) -> str:
    """取附件扩展名：支持 data URL、URL（忽略 query/hash）与本地路径。"""
    raw = str(value or "").strip()
    if raw.startswith("data:"):
        mime = raw[5:].split(",", 1)[0].split(";")[0].strip()
        return (mimetypes.guess_extension(mime) or "").lstrip(".").lower()
    cleaned = raw.split("?", 1)[0].split("#", 1)[0]
    return Path(cleaned).suffix.lstrip(".").lower()


def _attachment_kind(att: dict) -> str:
    """附件类型：图片 / 文本 / 音频 / 视频 / 其他文件。"""
    raw_type = str(att.get("type") or "").strip().lower()
    if raw_type in _FILE_TYPE_KIND:
        return _FILE_TYPE_KIND[raw_type]
    ext = _attachment_ext(str(att.get("value") or ""))
    if ext in _IMAGE_EXTS:
        return "image"
    if ext in _AUDIO_EXTS:
        return "audio"
    if ext in _VIDEO_EXTS:
        return "video"
    if ext in _TEXT_EXTS:
        return "text"
    return "file"


def _attachment_mime(value: str, name: str = "") -> str:
    if value.startswith("data:"):
        mime = value[5:].split(",", 1)[0].split(";")[0].strip()
        if mime:
            return mime
    target = value.split("?", 1)[0].split("#", 1)[0] if value.startswith(("http://", "https://")) else value
    mime, _ = mimetypes.guess_type(name or target)
    return mime or "application/octet-stream"


def _attachment_name(att: dict, value: str) -> str:
    name = str(att.get("name") or "").strip()
    if not value.startswith("data:"):
        base = Path(value.split("?", 1)[0].split("#", 1)[0]).name
        if base:
            name = name or base
            if "." in base:
                return base
    if not name:
        name = "attachment"
    if "." not in name:
        ext = mimetypes.guess_extension(_attachment_mime(value, name)) or ""
        name += ext
    return name


def _llm_open(target, timeout: float):
    """LLM 出站请求统一出口。

    LLM 代理本次暂不做（后续按需再上），始终走直连 urllib.request.urlopen
    （保留模块级函数接缝，便于测试 mock）。返回对象支持 with 上下文。
    """
    return urllib.request.urlopen(target, timeout=timeout)


# 流式响应空闲超时：连续 N 秒没收到「有效内容增量」（正文 / 思考 / 工具调用分片）
# 即判定上游挂起并中止。SSE 心跳（注释行 / 空行 / event: 行）不算进度，避免服务商
# 周期性心跳让 socket 读超时无限续命；可用环境变量覆盖，实际生效值不超过本次调用总超时。
_STREAM_IDLE_TIMEOUT_DEFAULT = 300.0


def _stream_idle_timeout(total_timeout: float) -> float:
    """本次流式调用的空闲超时：默认 300s（可环境变量覆盖），不超过总超时。"""
    raw = os.environ.get("DAYBREAK_LLM_STREAM_IDLE_TIMEOUT", "").strip()
    try:
        limit = float(raw) if raw else _STREAM_IDLE_TIMEOUT_DEFAULT
    except ValueError:
        limit = _STREAM_IDLE_TIMEOUT_DEFAULT
    if limit <= 0:
        limit = _STREAM_IDLE_TIMEOUT_DEFAULT
    total = max(1.0, float(total_timeout or 0))
    return max(1.0, min(total, limit))


class _StreamLines:
    """流式响应行读取器：后台线程读 + 队列轮询，支持取消与空闲超时。

    阻塞的 socket read 放在后台线程，主线程用带短超时的 queue.get 等待：
      - cancel_event 置位：最多 _POLL 秒内抛出 LLM_CANCELLED；
      - 连续 idle_timeout 秒没有调用 touch()（有效内容增量）：抛出
        LLM_STREAM_IDLE_TIMEOUT。心跳 / 空行不调用 touch，无法为挂起续命。
    """

    _POLL = 0.2

    def __init__(self, resp, idle_timeout: float, cancel_event=None):
        self._resp = resp
        self._idle_timeout = max(1.0, float(idle_timeout))
        self._cancel_event = cancel_event
        self._queue: "queue.Queue" = queue.Queue(maxsize=1024)
        self._stopped = threading.Event()
        self._last_progress = time.monotonic()
        self._thread = threading.Thread(target=self._pump, daemon=True)
        self._thread.start()

    def _put(self, item) -> bool:
        while not self._stopped.is_set():
            try:
                self._queue.put(item, timeout=self._POLL)
                return True
            except queue.Full:
                continue
        return False

    def _pump(self) -> None:
        try:
            for raw_line in self._resp:
                if self._stopped.is_set():
                    return
                if not self._put(("line", raw_line)):
                    return
        except Exception as exc:  # noqa: BLE001 —— 读取异常转交主线程统一处理
            if not self._stopped.is_set():
                self._put(("error", exc))
        else:
            self._put(("eof", None))

    def touch(self) -> None:
        """收到有效内容增量时调用，重置空闲计时。"""
        self._last_progress = time.monotonic()

    def _idle_error(self) -> LLMError:
        return LLMError(
            "LLM_STREAM_IDLE_TIMEOUT",
            f"模型流式响应 {int(round(self._idle_timeout))} 秒无有效输出，"
            "判定上游挂起，已中止本次生成")

    def readline(self):
        """读下一行原始数据；流结束返回 None。取消 / 空闲超时抛 LLMError。"""
        while True:
            if self._cancel_event is not None and self._cancel_event.is_set():
                raise LLMError("LLM_CANCELLED", "[cancelled] model call stopped")
            idle_left = self._last_progress + self._idle_timeout - time.monotonic()
            if idle_left <= 0:
                raise self._idle_error()
            try:
                kind, payload = self._queue.get(timeout=min(self._POLL, idle_left))
            except queue.Empty:
                continue
            if kind == "line":
                return payload
            if kind == "error":
                if isinstance(payload, TimeoutError):
                    raise self._idle_error() from None
                raise payload
            return None

    def close(self) -> None:
        self._stopped.set()
        try:
            self._resp.close()
        except Exception:  # noqa: BLE001 —— 关闭失败不影响主流程
            pass

    def __iter__(self):
        try:
            while True:
                raw_line = self.readline()
                if raw_line is None:
                    return
                yield raw_line
        finally:
            self.close()


def _load_attachment_bytes(value: str, timeout: float) -> bytes:
    if value.startswith("data:"):
        try:
            return base64.b64decode(value.split(",", 1)[1])
        except (IndexError, ValueError):
            raise LLMError("LLM_ATTACHMENT_INVALID", "附件 data URL 解析失败") from None
    if value.startswith(("http://", "https://")):
        try:
            with _llm_open(value, timeout) as resp:
                return resp.read()
        except (urllib.error.URLError, OSError) as e:
            raise LLMError("LLM_ATTACHMENT_FETCH_FAILED", f"附件下载失败：{e}") from None
    path = Path(value)
    if not path.is_file():
        raise LLMError("LLM_ATTACHMENT_NOT_FOUND", f"附件不存在：{value}")
    try:
        return path.read_bytes()
    except OSError as e:
        raise LLMError("LLM_ATTACHMENT_READ_FAILED", f"附件读取失败：{e}") from None


def _load_attachment_text(value: str, timeout: float) -> str:
    if value.startswith("data:"):
        return _load_attachment_bytes(value, timeout).decode("utf-8", errors="replace")
    if value.startswith(("http://", "https://")):
        return _load_attachment_bytes(value, timeout).decode("utf-8", errors="replace")
    try:
        return Path(value).read_text(encoding="utf-8", errors="replace")
    except OSError as e:
        raise LLMError("LLM_ATTACHMENT_READ_FAILED", f"附件读取失败：{e}") from None


def _attachment_parts(att: dict, timeout: float) -> list[dict]:
    """把单个附件转换为 OpenAI 兼容的 content 片段。"""
    value = str(att.get("value") or "").strip()
    if not value:
        return []
    kind = _attachment_kind(att)
    name = _attachment_name(att, value)
    if kind == "image":
        if value.startswith(("http://", "https://", "data:")):
            return [{"type": "image_url", "image_url": {"url": value}}]
        data = _load_attachment_bytes(value, timeout)
        mime = _attachment_mime(value, name)
        b64 = base64.b64encode(data).decode("ascii")
        return [{"type": "image_url", "image_url": {"url": f"data:{mime};base64,{b64}"}}]
    if kind == "text":
        text = _load_attachment_text(value, timeout)
        return [{"type": "text", "text": f"【附件：{name}】\n{text}"}]
    if kind == "audio":
        ext = _attachment_ext(value)
        if ext not in _AUDIO_EXTS:
            raise LLMError("LLM_ATTACHMENT_UNSUPPORTED", f"音频附件仅支持 wav/mp3：{name}")
        data = _load_attachment_bytes(value, timeout)
        b64 = base64.b64encode(data).decode("ascii")
        return [{"type": "input_audio", "input_audio": {"data": b64, "format": ext}}]
    if kind == "video":
        raise LLMError("LLM_ATTACHMENT_UNSUPPORTED",
                       f"当前接口不支持视频附件：{name}（请使用视频理解专用模型）")
    data = _load_attachment_bytes(value, timeout)
    mime = _attachment_mime(value, name)
    b64 = base64.b64encode(data).decode("ascii")
    return [{"type": "file", "file": {"filename": name, "file_data": f"data:{mime};base64,{b64}"}}]


def build_user_content(
    text: str,
    attachments: list[dict] | None = None,
    timeout: float = 60.0,
):
    """把当前轮文本与附件构造成 chat messages 的 content。

    无有效附件时返回纯字符串 text；有附件时返回 [{type: "text", ...}, ...] 列表。
    """
    prompt = str(text or "").strip()
    atts = [a for a in (attachments or [])
            if isinstance(a, dict) and str(a.get("value") or "").strip()]
    if not atts:
        return prompt
    parts: list[dict] = []
    if prompt:
        parts.append({"type": "text", "text": prompt})
    for att in atts:
        parts.extend(_attachment_parts(att, timeout))
    # 附件片段全部为空时回退为纯文本，保持旧行为
    return parts or prompt


def _optional_positive_int(key: str, value) -> int | None:
    """可选的整数参数：空值返回 None，0 视为不限制，负数报错。"""
    if value in (None, ""):
        return None
    try:
        number = int(float(value))
    except (TypeError, ValueError):
        raise LLMError("LLM_INVALID", f"{key} 必须为整数") from None
    if number < 0:
        raise LLMError("LLM_INVALID", f"{key} 不能小于 0")
    return number or None


_REASONING_EFFORTS = ("none", "minimal", "low", "medium", "high", "xhigh", "max")


def _reasoning_effort(value) -> str:
    """思考等级：留空表示不发送，由模型默认策略决定。"""
    text = str(value or "").strip().lower()
    if not text:
        return ""
    if text not in _REASONING_EFFORTS:
        raise LLMError("LLM_INVALID",
                       "reasoning_effort 必须是 none / minimal / low / medium / "
                       "high / xhigh / max 之一")
    return text


def _protocol(value) -> str:
    text = str(value or "chat_completions").strip().lower() or "chat_completions"
    aliases = {
        "openai": "chat_completions", "openai_chat": "chat_completions",
        "chat": "chat_completions", "chat_completion": "chat_completions",
        "response": "responses", "openai_responses": "responses",
    }
    text = aliases.get(text, text)
    if text not in _API_PROTOCOLS:
        raise LLMError("LLM_INVALID", "不支持的 API 协议")
    return text


def _responses_tools(tools: list[dict] | None) -> list[dict]:
    """Chat Completions 的 function 工具定义 → Responses 的扁平格式。"""
    out: list[dict] = []
    for raw in tools or []:
        if not isinstance(raw, dict):
            continue
        fn = raw.get("function") if isinstance(raw.get("function"), dict) else raw
        name = str(fn.get("name") or "").strip()
        if not name:
            continue
        item = {"type": "function", "name": name}
        for key in ("description", "parameters", "strict"):
            if key in fn:
                item[key] = fn[key]
        out.append(item)
    return out


def _responses_tool_choice(value):
    if isinstance(value, dict):
        fn = value.get("function") if isinstance(value.get("function"), dict) else None
        if value.get("type") == "function" or fn:
            name = str((fn or value).get("name") or "")
            return {"type": "function", "name": name} if name else "auto"
    return value or "auto"


def _responses_input(messages: list[dict]) -> tuple[str, list[dict]]:
    """把 chat messages 转成 Responses input，并单独提取 system/developer 指令。"""
    instructions: list[str] = []
    items: list[dict] = []
    for msg in messages:
        if not isinstance(msg, dict):
            continue
        role = str(msg.get("role") or "")
        content = msg.get("content")
        if role in ("system", "developer"):
            if isinstance(content, str) and content.strip():
                instructions.append(content)
            continue
        if role == "tool":
            items.append({
                "type": "function_call_output",
                "call_id": str(msg.get("tool_call_id") or ""),
                "output": content if isinstance(content, str) else json.dumps(
                    content, ensure_ascii=False),
            })
            continue
        if role == "assistant":
            if isinstance(content, str) and content:
                items.append({"role": "assistant", "content": content})
            elif isinstance(content, list):
                items.append({"role": "assistant", "content": content})
            for call in msg.get("tool_calls") or []:
                if not isinstance(call, dict):
                    continue
                fn = call.get("function") if isinstance(call.get("function"), dict) else {}
                items.append({
                    "type": "function_call",
                    "call_id": str(call.get("id") or ""),
                    "name": str(fn.get("name") or ""),
                    "arguments": str(fn.get("arguments") or ""),
                })
            continue
        # user / 其他角色：转换多模态 content part 的类型
        if isinstance(content, list):
            parts: list[dict] = []
            for part in content:
                if not isinstance(part, dict):
                    continue
                ptype = part.get("type")
                if ptype == "text":
                    parts.append({"type": "input_text", "text": str(part.get("text") or "")})
                elif ptype == "image_url":
                    image = part.get("image_url")
                    url = image.get("url") if isinstance(image, dict) else image
                    if url:
                        image_item = {"type": "input_image", "image_url": str(url)}
                        if isinstance(image, dict) and image.get("detail"):
                            image_item["detail"] = image["detail"]
                        parts.append(image_item)
                elif ptype in ("input_text", "input_image", "input_file"):
                    parts.append(part)
                elif ptype == "file" and isinstance(part.get("file"), dict):
                    f = part["file"]
                    file_item = {"type": "input_file"}
                    for src, dst in (("filename", "filename"), ("file_data", "file_data"),
                                     ("file_id", "file_id")):
                        if f.get(src):
                            file_item[dst] = f[src]
                    parts.append(file_item)
                # 其余附件类型 Responses 兼容性不一致，跳过而非让整轮失败
            items.append({"role": role or "user", "content": parts})
        else:
            items.append({"role": role or "user",
                          "content": str(content or "")})
    return "\n\n".join(instructions), items


def _usage_from_responses(raw_usage: dict) -> dict:
    usage = dict(raw_usage) if isinstance(raw_usage, dict) else {}
    if "input_tokens" in usage or "output_tokens" in usage:
        usage.setdefault("prompt_tokens", int(usage.get("input_tokens") or 0))
        usage.setdefault("completion_tokens", int(usage.get("output_tokens") or 0))
        usage.setdefault("total_tokens", int(usage.get("total_tokens") or (
            usage["prompt_tokens"] + usage["completion_tokens"])))
    return usage


def _parse_responses_output(parsed: dict, model_name: str) -> dict:
    content_parts: list[str] = []
    tool_calls: list[dict] = []
    for item in parsed.get("output") or []:
        if not isinstance(item, dict):
            continue
        if item.get("type") == "message":
            for part in item.get("content") or []:
                if not isinstance(part, dict):
                    continue
                if part.get("type") in ("output_text", "text") and part.get("text"):
                    content_parts.append(str(part["text"]))
        elif item.get("type") == "function_call":
            tool_calls.append({
                "id": str(item.get("call_id") or item.get("id") or ""),
                "type": "function",
                "function": {
                    "name": str(item.get("name") or ""),
                    "arguments": str(item.get("arguments") or ""),
                },
            })
    if not content_parts and parsed.get("output_text"):
        content_parts.append(str(parsed["output_text"]))
    content = "".join(content_parts)
    message: dict = {"role": "assistant", "content": content}
    if tool_calls:
        message["tool_calls"] = tool_calls
    return {
        "content": content,
        "tool_calls": tool_calls,
        "message": message,
        "model": str(parsed.get("model") or model_name),
        "usage": _usage_from_responses(parsed.get("usage") or {}),
        "finish_reason": str(parsed.get("status") or "completed"),
    }


def _responses_body(model_name: str, messages: list[dict], temperature,
                    max_output_tokens, effort, tools, tool_choice, stream) -> dict:
    instructions, items = _responses_input(messages)
    body: dict = {
        "model": model_name,
        "input": items,
        "temperature": temperature,
        "max_output_tokens": max_output_tokens,
        "stream": stream,
    }
    if instructions:
        body["instructions"] = instructions
    if effort:
        body["reasoning"] = {"effort": effort}
    if tools:
        body["tools"] = _responses_tools(tools)
        body["tool_choice"] = _responses_tool_choice(tool_choice)
    return body


def _responses_call(root: str, key: str, model_name: str, messages: list[dict], *,
                    temperature, max_output_tokens, effort,
                    tools=None, tool_choice="auto", timeout=60.0,
                    stream=False, on_delta=None, on_reasoning=None,
                    cancel_event=None) -> dict:
    """Responses API 适配层：输入 chat messages，输出统一 chat completion 结构。

    cancel_event：可选 threading.Event；置位时流式读取立即抛 LLMError("LLM_CANCELLED")。"""
    body = _responses_body(model_name, messages, temperature, max_output_tokens,
                           effort, tools, tool_choice, stream)
    url = f"{root}/responses"
    if not stream:
        parsed = _request_json("POST", url, key, timeout, body)
        if parsed.get("error"):
            err = parsed["error"]
            detail = err.get("message") if isinstance(err, dict) else str(err)[:300]
            raise LLMError("LLM_BAD_RESPONSE", f"模型返回异常：{detail}")
        return _parse_responses_output(parsed, model_name)

    data = json.dumps(body, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(url, data=data, method="POST", headers={
        "Content-Type": "application/json",
        "Accept": "text/event-stream",
        "Authorization": f"Bearer {key}",
    })
    content_parts: list[str] = []
    tool_acc: dict[str, dict] = {}
    tool_order: list[str] = []
    usage: dict = {}
    response_model = model_name
    finish_reason = ""
    completed_response: dict = {}
    idle_limit = _stream_idle_timeout(timeout)
    try:
        with _llm_open(req, idle_limit) as resp:
            reader = _StreamLines(resp, idle_limit, cancel_event)
            for raw_line in reader:
                line = raw_line.decode("utf-8", errors="replace").strip()
                if not line or line.startswith(":") or line.startswith("event:"):
                    continue
                if line.startswith("data:"):
                    line = line[5:].lstrip()
                if not line or line == "[DONE]":
                    continue
                try:
                    event = json.loads(line)
                except (json.JSONDecodeError, ValueError):
                    continue
                if not isinstance(event, dict):
                    continue
                etype = str(event.get("type") or "")
                if etype in ("error", "response.failed"):
                    err = event.get("error") or (event.get("response") or {}).get("error")
                    detail = err.get("message") if isinstance(err, dict) else str(err or event)[:300]
                    raise LLMError("LLM_BAD_RESPONSE", f"模型流式响应失败：{detail}")
                if etype == "response.output_text.delta":
                    piece = str(event.get("delta") or "")
                    if piece:
                        content_parts.append(piece)
                        reader.touch()
                        if on_delta is not None:
                            on_delta(piece)
                elif etype == "response.reasoning_summary_text.delta":
                    piece = str(event.get("delta") or "")
                    if piece:
                        reader.touch()
                        if on_reasoning is not None:
                            on_reasoning(piece)
                elif etype == "response.output_item.added":
                    item = event.get("item") if isinstance(event.get("item"), dict) else {}
                    if item.get("type") == "function_call":
                        item_id = str(item.get("id") or event.get("item_id") or uuid.uuid4().hex)
                        if item_id not in tool_acc:
                            tool_order.append(item_id)
                            tool_acc[item_id] = {
                                "id": str(item.get("call_id") or item.get("id") or ""),
                                "name": str(item.get("name") or ""),
                                "arguments": str(item.get("arguments") or ""),
                            }
                elif etype == "response.function_call_arguments.delta":
                    item_id = str(event.get("item_id") or "")
                    acc = tool_acc.get(item_id)
                    if acc is None:
                        acc = {"id": item_id, "name": "", "arguments": ""}
                        tool_acc[item_id] = acc
                        tool_order.append(item_id)
                    args_delta = str(event.get("delta") or "")
                    if args_delta:
                        reader.touch()
                    acc["arguments"] += args_delta
                elif etype == "response.output_item.done":
                    item = event.get("item") if isinstance(event.get("item"), dict) else {}
                    if item.get("type") == "function_call":
                        item_id = str(item.get("id") or event.get("item_id") or "")
                        acc = tool_acc.setdefault(item_id, {
                            "id": "", "name": "", "arguments": ""})
                        if item_id not in tool_order:
                            tool_order.append(item_id)
                        acc["id"] = str(item.get("call_id") or item.get("id") or acc["id"])
                        acc["name"] = str(item.get("name") or acc["name"])
                        # done 携带完整参数，直接覆盖分片，避免重复拼接
                        acc["arguments"] = str(item.get("arguments") or acc["arguments"])
                elif etype == "response.completed":
                    completed_response = event.get("response") if isinstance(
                        event.get("response"), dict) else {}
                    usage = _usage_from_responses(completed_response.get("usage") or {})
                    response_model = str(completed_response.get("model") or response_model)
                    finish_reason = str(completed_response.get("status") or "completed")
    except urllib.error.HTTPError as e:
        detail = ""
        try:
            detail = e.read().decode("utf-8", errors="replace")[:500]
        except Exception:  # noqa: BLE001
            pass
        raise LLMError("LLM_HTTP_ERROR", f"接口返回 HTTP {e.code}：{detail}",
                       http_status=e.code) from None
    except urllib.error.URLError as e:
        raise LLMError("LLM_NETWORK_ERROR", f"无法连接模型接口：{e.reason}") from None
    except (OSError, ValueError) as e:
        raise LLMError("LLM_NETWORK_ERROR", f"流式读取模型响应失败：{e}") from None

    # 某些兼容上游只在 completed.response 给完整 output；仅在未收到增量时补全
    if completed_response and not content_parts and not tool_acc:
        parsed = _parse_responses_output(completed_response, model_name)
        content_parts.append(parsed["content"])
        tool_calls = parsed["tool_calls"]
    else:
        tool_calls = [{
            "id": tool_acc[item_id]["id"],
            "type": "function",
            "function": {
                "name": tool_acc[item_id]["name"],
                "arguments": tool_acc[item_id]["arguments"],
            },
        } for item_id in tool_order if item_id in tool_acc]
    content = "".join(content_parts)
    message: dict = {"role": "assistant", "content": content}
    if tool_calls:
        message["tool_calls"] = tool_calls
    return {
        "content": content,
        "tool_calls": tool_calls,
        "message": message,
        "model": response_model,
        "usage": usage,
        "finish_reason": finish_reason or "completed",
    }


def chat(
    prompt: str,
    system_prompt: str = "",
    model: str = "",
    base_url: str = "",
    api_key: str = "",
    temperature: float | None = None,
    max_tokens: int | None = None,
    max_input_tokens: int | None = None,
    reasoning_effort: str = "",
    protocol: str = "chat_completions",
    timeout: float = 60.0,
    attachments: list[dict] | None = None,
) -> dict:
    """单轮对话：只使用传入的节点配置，返回 {content, model, usage}。

    attachments 支持图片（URL / 本地路径 / data URL）、文本类文件、PDF/Office、
    wav/mp3 音频；多个附件按声明顺序加入同一条 user 消息。
    max_input_tokens / reasoning_effort 仅在填写时写入请求体。
    """
    text_prompt = str(prompt or "").strip()
    atts = [a for a in (attachments or [])
            if isinstance(a, dict) and str(a.get("value") or "").strip()]
    if not text_prompt and not atts:
        raise LLMError("LLM_EMPTY_PROMPT", "提示词不能为空")
    root, key, model_name = _resolve_remote(base_url, api_key, model)
    temp = 0.7 if temperature is None else _coerce("temperature", temperature)
    tokens = 4096 if max_tokens is None else _coerce("max_tokens", max_tokens)
    input_tokens = _optional_positive_int("max_input_tokens", max_input_tokens)
    effort = _reasoning_effort(reasoning_effort)
    sys_text = str(system_prompt or "").strip()
    messages = []
    if sys_text:
        messages.append({"role": "system", "content": sys_text})
    if not atts:
        messages.append({"role": "user", "content": text_prompt})
    else:
        parts: list[dict] = []
        if text_prompt:
            parts.append({"type": "text", "text": text_prompt})
        for att in atts:
            parts.extend(_attachment_parts(att, timeout))
        messages.append({"role": "user", "content": parts})
    if _protocol(protocol) == "responses":
        return _responses_call(
            root, key, model_name, messages,
            temperature=temp, max_output_tokens=tokens, effort=effort,
            timeout=timeout, stream=False,
        )
    body = {
        "model": model_name,
        "messages": messages,
        "temperature": temp,
        "max_tokens": tokens,
        "stream": False,
    }
    if input_tokens:
        body["max_input_tokens"] = input_tokens
    if effort:
        body["reasoning_effort"] = effort
    parsed = _request_json("POST", f"{root}/chat/completions", key, timeout, body)
    choices = parsed.get("choices")
    if not isinstance(choices, list) or not choices:
        err = parsed.get("error")
        detail = err.get("message") if isinstance(err, dict) else str(parsed)[:300]
        raise LLMError("LLM_BAD_RESPONSE", f"模型返回异常：{detail}")
    message = choices[0].get("message") if isinstance(choices[0], dict) else None
    content = str(message.get("content") or "") if isinstance(message, dict) else ""
    usage = parsed.get("usage")
    return {
        "content": content,
        "model": str(parsed.get("model") or model_name),
        "usage": usage if isinstance(usage, dict) else {},
    }


def chat_completion(
    messages: list[dict],
    *,
    model: str = "",
    base_url: str = "",
    api_key: str = "",
    temperature: float | None = None,
    max_tokens: int | None = None,
    max_input_tokens: int | None = None,
    reasoning_effort: str = "",
    protocol: str = "chat_completions",
    tools: list[dict] | None = None,
    tool_choice: str = "auto",
    timeout: float = 60.0,
) -> dict:
    """多轮对话（支持工具调用），默认 POST /chat/completions，不启用流式。

    返回 {content, tool_calls, message, model, usage, finish_reason}；
    message 原样保留，便于把 assistant 的 tool_calls 放回 messages 继续对话。
    仅在传入 tools 时写入 tools / tool_choice。
    """
    # 独立模型调用统一包裹 OTel 模型 span（Agent 内由 suppress 标记抑制）
    return otel_tracing.run_standalone_llm_call(
        func_name="chat_completion",
        args={"temperature": temperature, "max_tokens": max_tokens},
        messages=messages,
        tools=tools,
        model=str(model or ""),
        provider="",
        protocol=str(protocol or ""),
        stream=False,
        invoke=lambda: _chat_completion_impl(
            messages,
            model=model,
            base_url=base_url,
            api_key=api_key,
            temperature=temperature,
            max_tokens=max_tokens,
            max_input_tokens=max_input_tokens,
            reasoning_effort=reasoning_effort,
            protocol=protocol,
            tools=tools,
            tool_choice=tool_choice,
            timeout=timeout,
        ),
    )


def _chat_completion_impl(
    messages: list[dict],
    *,
    model: str = "",
    base_url: str = "",
    api_key: str = "",
    temperature: float | None = None,
    max_tokens: int | None = None,
    max_input_tokens: int | None = None,
    reasoning_effort: str = "",
    protocol: str = "chat_completions",
    tools: list[dict] | None = None,
    tool_choice: str = "auto",
    timeout: float = 60.0,
) -> dict:
    """chat_completion 的实际实现（不含追踪包装）。"""
    if not isinstance(messages, list) or not messages:
        raise LLMError("LLM_EMPTY_MESSAGES", "messages 不能为空")
    root, key, model_name = _resolve_remote(base_url, api_key, model)
    temp = 0.7 if temperature is None else _coerce("temperature", temperature)
    tokens = 2048 if max_tokens is None else _coerce("max_tokens", max_tokens)
    input_tokens = _optional_positive_int("max_input_tokens", max_input_tokens)
    effort = _reasoning_effort(reasoning_effort)
    if _protocol(protocol) == "responses":
        return _responses_call(
            root, key, model_name, messages,
            temperature=temp, max_output_tokens=tokens, effort=effort,
            tools=tools, tool_choice=tool_choice, timeout=timeout, stream=False,
        )
    body = {
        "model": model_name,
        "messages": messages,
        "temperature": temp,
        "max_tokens": tokens,
        "stream": False,
    }
    if input_tokens:
        body["max_input_tokens"] = input_tokens
    if effort:
        body["reasoning_effort"] = effort
    if tools:
        body["tools"] = tools
        body["tool_choice"] = tool_choice or "auto"
    parsed = _request_json("POST", f"{root}/chat/completions", key, timeout, body)
    choices = parsed.get("choices")
    if not isinstance(choices, list) or not choices:
        err = parsed.get("error")
        detail = err.get("message") if isinstance(err, dict) else str(parsed)[:300]
        raise LLMError("LLM_BAD_RESPONSE", f"模型返回异常：{detail}")
    choice = choices[0] if isinstance(choices[0], dict) else {}
    raw_message = choice.get("message")
    message = raw_message if isinstance(raw_message, dict) else {}
    content = str(message.get("content") or "")
    raw_calls = message.get("tool_calls")
    usage = parsed.get("usage")
    return {
        "content": content,
        "tool_calls": raw_calls if isinstance(raw_calls, list) else [],
        "message": message,
        "model": str(parsed.get("model") or model_name),
        "usage": usage if isinstance(usage, dict) else {},
        "finish_reason": str(choice.get("finish_reason") or ""),
    }


def chat_completion_stream(
    messages: list[dict],
    *,
    on_delta=None,
    on_reasoning=None,
    model: str = "",
    base_url: str = "",
    api_key: str = "",
    temperature: float | None = None,
    max_tokens: int | None = None,
    max_input_tokens: int | None = None,
    reasoning_effort: str = "",
    protocol: str = "chat_completions",
    tools: list[dict] | None = None,
    tool_choice: str = "auto",
    timeout: float = 60.0,
    cancel_event=None,
) -> dict:
    """流式多轮对话（支持工具调用分片合并），返回与 chat_completion 相同的结构。

    on_delta(text) 只回调正文 content 增量；on_reasoning(text) 回调思考增量
    （上游返回 reasoning_content / Responses reasoning summary 时），二者不混入最终回答。
    tool_calls 按 index 合并 id/name/arguments，保证多轮工具调用可继续放回 messages。
    """
    # 独立模型调用统一包裹 OTel 模型 span（Agent 内由 suppress 标记抑制）
    return otel_tracing.run_standalone_llm_call(
        func_name="chat_completion_stream",
        args={"temperature": temperature, "max_tokens": max_tokens},
        messages=messages,
        tools=tools,
        model=str(model or ""),
        provider="",
        protocol=str(protocol or ""),
        stream=True,
        invoke=lambda: _chat_completion_stream_impl(
            messages,
            on_delta=on_delta,
            on_reasoning=on_reasoning,
            model=model,
            base_url=base_url,
            api_key=api_key,
            temperature=temperature,
            max_tokens=max_tokens,
            max_input_tokens=max_input_tokens,
            reasoning_effort=reasoning_effort,
            protocol=protocol,
            tools=tools,
            tool_choice=tool_choice,
            timeout=timeout,
            cancel_event=cancel_event,
        ),
    )


def _chat_completion_stream_impl(
    messages: list[dict],
    *,
    on_delta=None,
    on_reasoning=None,
    model: str = "",
    base_url: str = "",
    api_key: str = "",
    temperature: float | None = None,
    max_tokens: int | None = None,
    max_input_tokens: int | None = None,
    reasoning_effort: str = "",
    protocol: str = "chat_completions",
    tools: list[dict] | None = None,
    tool_choice: str = "auto",
    timeout: float = 60.0,
    cancel_event=None,
) -> dict:
    """chat_completion_stream 的实际实现（不含追踪包装）。"""
    if not isinstance(messages, list) or not messages:
        raise LLMError("LLM_EMPTY_MESSAGES", "messages 不能为空")
    root, key, model_name = _resolve_remote(base_url, api_key, model)
    temp = 0.7 if temperature is None else _coerce("temperature", temperature)
    tokens = 2048 if max_tokens is None else _coerce("max_tokens", max_tokens)
    input_tokens = _optional_positive_int("max_input_tokens", max_input_tokens)
    effort = _reasoning_effort(reasoning_effort)
    if _protocol(protocol) == "responses":
        return _responses_call(
            root, key, model_name, messages,
            temperature=temp, max_output_tokens=tokens, effort=effort,
            tools=tools, tool_choice=tool_choice, timeout=timeout, stream=True,
            on_delta=on_delta, on_reasoning=on_reasoning,
            cancel_event=cancel_event,
        )
    body = {
        "model": model_name,
        "messages": messages,
        "temperature": temp,
        "max_tokens": tokens,
        "stream": True,
    }
    if input_tokens:
        body["max_input_tokens"] = input_tokens
    if effort:
        body["reasoning_effort"] = effort
    if tools:
        body["tools"] = tools
        body["tool_choice"] = tool_choice or "auto"

    data = json.dumps(body, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        f"{root}/chat/completions",
        data=data,
        method="POST",
        headers={
            "Content-Type": "application/json",
            "Accept": "text/event-stream",
            "Authorization": f"Bearer {key}",
        },
    )
    content_parts: list[str] = []
    reasoning_parts: list[str] = []
    tool_acc: dict[int, dict] = {}
    usage: dict = {}
    finish_reason = ""
    response_model = model_name
    saw_event = False
    idle_limit = _stream_idle_timeout(timeout)
    try:
        with _llm_open(req, idle_limit) as resp:
            reader = _StreamLines(resp, idle_limit, cancel_event)
            for raw_line in reader:
                line = raw_line.decode("utf-8", errors="replace").strip()
                if not line or line.startswith(":") or line.startswith("event:"):
                    continue
                if line.startswith("data:"):
                    line = line[5:].lstrip()
                if not line:
                    continue
                if line == "[DONE]":
                    break
                try:
                    parsed = json.loads(line)
                except (json.JSONDecodeError, ValueError):
                    # 个别兼容实现会在 SSE 中夹非 JSON 注释/心跳，忽略即可
                    continue
                if not isinstance(parsed, dict):
                    continue
                saw_event = True
                if parsed.get("error"):
                    err = parsed.get("error")
                    detail = err.get("message") if isinstance(err, dict) else str(err)[:300]
                    raise LLMError("LLM_BAD_RESPONSE", f"模型返回异常：{detail}")
                if parsed.get("model"):
                    response_model = str(parsed["model"])
                raw_usage = parsed.get("usage")
                if isinstance(raw_usage, dict):
                    usage = raw_usage
                choices = parsed.get("choices")
                if not isinstance(choices, list) or not choices:
                    continue
                choice = choices[0] if isinstance(choices[0], dict) else {}
                if choice.get("finish_reason"):
                    finish_reason = str(choice["finish_reason"])
                delta = choice.get("delta")
                if not isinstance(delta, dict):
                    # 少数兼容服务流式仍发 message
                    delta = choice.get("message") if isinstance(choice.get("message"), dict) else {}
                piece = delta.get("content")
                if isinstance(piece, list):
                    piece = "".join(
                        str(part.get("text") or "")
                        for part in piece
                        if isinstance(part, dict)
                    )
                if isinstance(piece, str) and piece:
                    content_parts.append(piece)
                    reader.touch()
                    if on_delta is not None:
                        on_delta(piece)
                # DeepSeek 等兼容上游在流式 delta 里带 reasoning_content（思考增量）
                reasoning_piece = delta.get("reasoning_content")
                if isinstance(reasoning_piece, list):
                    reasoning_piece = "".join(
                        str(part.get("text") or "")
                        for part in reasoning_piece
                        if isinstance(part, dict)
                    )
                if isinstance(reasoning_piece, str) and reasoning_piece:
                    reasoning_parts.append(reasoning_piece)
                    reader.touch()
                    if on_reasoning is not None:
                        on_reasoning(reasoning_piece)
                for raw_call in delta.get("tool_calls") or []:
                    if not isinstance(raw_call, dict):
                        continue
                    reader.touch()
                    try:
                        index = int(raw_call.get("index", 0))
                    except (TypeError, ValueError):
                        index = 0
                    acc = tool_acc.setdefault(index, {
                        "id": "", "type": "function",
                        "function": {"name": "", "arguments": ""},
                    })
                    if raw_call.get("id"):
                        acc["id"] = str(raw_call["id"])
                    if raw_call.get("type"):
                        acc["type"] = str(raw_call["type"])
                    fn = raw_call.get("function")
                    if isinstance(fn, dict):
                        if fn.get("name"):
                            acc["function"]["name"] += str(fn["name"])
                        if fn.get("arguments"):
                            acc["function"]["arguments"] += str(fn["arguments"])
    except urllib.error.HTTPError as e:
        detail = ""
        try:
            detail = e.read().decode("utf-8", errors="replace")[:500]
        except Exception:  # noqa: BLE001
            pass
        raise LLMError("LLM_HTTP_ERROR", f"接口返回 HTTP {e.code}：{detail}",
                       http_status=e.code) from None
    except urllib.error.URLError as e:
        raise LLMError("LLM_NETWORK_ERROR", f"无法连接模型接口：{e.reason}") from None
    except (OSError, ValueError) as e:
        raise LLMError("LLM_NETWORK_ERROR", f"流式读取模型响应失败：{e}") from None

    if not saw_event and not content_parts and not tool_acc:
        raise LLMError("LLM_BAD_RESPONSE", "模型流式响应为空")
    content = "".join(content_parts)
    reasoning_text = "".join(reasoning_parts)
    tool_calls = [tool_acc[i] for i in sorted(tool_acc)]
    message: dict = {"role": "assistant", "content": content}
    if reasoning_text:
        message["reasoning_content"] = reasoning_text
    if tool_calls:
        message["tool_calls"] = tool_calls
    return {
        "content": content,
        "tool_calls": tool_calls,
        "message": message,
        "model": response_model,
        "usage": usage,
        "finish_reason": finish_reason,
    }


def _api_root(base_url: str) -> str:
    """把不同的 OpenAI 兼容路径统一还原成接口根地址。"""
    base = str(base_url or "").strip().rstrip("/")
    for suffix in ("/chat/completions", "/responses", "/images/generations",
                   "/audio/speech", "/videos"):
        if base.endswith(suffix):
            return base[: -len(suffix)]
    return base


def _resolve_remote(base_url: str, api_key: str, model: str) -> tuple[str, str, str]:
    """解析工作流节点自带的模型配置；不读取、不依赖工作台全局设置。"""
    root = _api_root(base_url)
    if not root:
        raise LLMError("LLM_NO_BASE_URL", "AI 节点未配置接口地址")
    key = str(api_key or "").strip()
    if not key:
        raise LLMError("LLM_NO_API_KEY", "AI 节点未配置 API Key")
    name = str(model or "").strip()
    if not name:
        raise LLMError("LLM_NO_MODEL", "AI 节点未配置模型名")
    return root, key, name


def _request(
    method: str,
    url: str,
    api_key: str,
    timeout: float,
    body: dict | None = None,
) -> tuple[bytes, str]:
    data = None
    headers = {"Authorization": f"Bearer {api_key}"}
    if body is not None:
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, method=method, headers=headers)
    try:
        with _llm_open(req, max(1.0, float(timeout))) as resp:
            return resp.read(), resp.headers.get("Content-Type", "")
    except urllib.error.HTTPError as e:
        detail = ""
        try:
            detail = e.read().decode("utf-8", errors="replace")[:500]
        except Exception:  # noqa: BLE001
            pass
        raise LLMError("LLM_HTTP_ERROR", f"接口返回 HTTP {e.code}：{detail}",
                       http_status=e.code) from None
    except urllib.error.URLError as e:
        raise LLMError("LLM_NETWORK_ERROR", f"无法连接模型接口：{e.reason}") from None
    except (OSError, ValueError) as e:
        raise LLMError("LLM_NETWORK_ERROR", f"请求模型接口失败：{e}") from None


def _request_json(
    method: str,
    url: str,
    api_key: str,
    timeout: float,
    body: dict | None = None,
) -> dict:
    raw, _ = _request(method, url, api_key, timeout, body)
    try:
        parsed = json.loads(raw.decode("utf-8", errors="replace"))
    except (json.JSONDecodeError, ValueError):
        raise LLMError("LLM_BAD_RESPONSE", f"模型返回非 JSON：{raw[:200]!r}") from None
    if not isinstance(parsed, dict):
        raise LLMError("LLM_BAD_RESPONSE", "模型返回格式异常")
    return parsed


def generate_image(
    prompt: str,
    model: str = "",
    size: str = "1024x1024",
    n: int = 1,
    base_url: str = "",
    api_key: str = "",
    timeout: float = 180.0,
) -> dict:
    """OpenAI 兼容图片生成：POST /images/generations。"""
    text = str(prompt or "").strip()
    if not text:
        raise LLMError("LLM_EMPTY_PROMPT", "图片提示词不能为空")
    root, key, name = _resolve_remote(base_url, api_key, model)
    try:
        count = max(1, min(10, int(n)))
    except (TypeError, ValueError):
        count = 1
    data = _request_json("POST", f"{root}/images/generations", key, timeout, {
        "model": name,
        "prompt": text,
        "n": count,
        "size": str(size or "1024x1024"),
    })
    items = data.get("data")
    if not isinstance(items, list) or not any(isinstance(x, dict) for x in items):
        err = data.get("error")
        detail = err.get("message") if isinstance(err, dict) else str(data)[:300]
        raise LLMError("LLM_BAD_RESPONSE", f"图片模型未返回结果：{detail}")

    assets = _PROJECT_ROOT / "data" / "workflow-assets"
    images = []
    for item in items:
        if not isinstance(item, dict):
            continue
        url = str(item.get("url") or "")
        b64 = str(item.get("b64_json") or "")
        path = ""
        raw = b""
        if b64:
            try:
                raw = base64.b64decode(b64, validate=False)
            except Exception:  # noqa: BLE001
                raw = b""
        elif url.startswith(("http://", "https://")):
            try:
                with _llm_open(url, min(float(timeout), 60.0)) as resp:
                    raw = resp.read()
            except Exception:  # noqa: BLE001 —— 下载失败仍保留远程 URL
                raw = b""
        if raw:
            try:
                assets.mkdir(parents=True, exist_ok=True)
                target = assets / f"image-{uuid.uuid4().hex}.png"
                target.write_bytes(raw)
                path = str(target)
            except OSError:
                path = ""
        images.append({
            "url": url,
            "b64_json": b64,
            "path": path,
            "revised_prompt": str(item.get("revised_prompt") or ""),
        })
    if not images:
        raise LLMError("LLM_BAD_RESPONSE", "图片模型未返回有效结果")
    first = images[0]
    return {
        "url": first["url"],
        "b64_json": first["b64_json"],
        "path": first["path"],
        "revised_prompt": first["revised_prompt"],
        "images": images,
    }


def generate_audio(
    text: str,
    voice: str = "alloy",
    fmt: str = "mp3",
    model: str = "",
    base_url: str = "",
    api_key: str = "",
    timeout: float = 180.0,
) -> dict:
    """OpenAI 兼容语音合成：POST /audio/speech，音频保存到 data/workflow-assets。"""
    content = str(text or "").strip()
    if not content:
        raise LLMError("LLM_EMPTY_TEXT", "音频文本不能为空")
    root, key, name = _resolve_remote(base_url, api_key, model)
    suffix = str(fmt or "mp3").strip().lstrip(".").lower() or "mp3"
    if suffix not in {"mp3", "wav", "opus", "aac", "flac", "pcm"}:
        raise LLMError("LLM_BAD_RESPONSE", f"不支持的音频格式：{suffix}")
    raw, _ = _request("POST", f"{root}/audio/speech", key, timeout, {
        "model": name,
        "input": content,
        "voice": str(voice or "alloy"),
        "response_format": suffix,
    })
    if not raw:
        raise LLMError("LLM_BAD_RESPONSE", "音频模型返回了空内容")
    assets = _PROJECT_ROOT / "data" / "workflow-assets"
    assets.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=str(assets), suffix=".tmp")
    target = assets / f"audio-{uuid.uuid4().hex}.{suffix}"
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(raw)
        os.replace(tmp, target)
    except OSError as e:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise LLMError("LLM_BAD_RESPONSE", f"保存音频失败：{e}") from None
    return {"path": str(target), "format": suffix, "model": name}


def _video_url(data: dict) -> str:
    for key in ("url", "video_url", "output_url"):
        value = data.get(key)
        if isinstance(value, str) and value:
            return value
    for key in ("output", "data"):
        container = data.get(key)
        if isinstance(container, dict):
            for sub in ("url", "video_url"):
                value = container.get(sub)
                if isinstance(value, str) and value:
                    return value
    return ""


def generate_video(
    prompt: str,
    model: str = "",
    size: str = "1280x720",
    seconds: int = 4,
    base_url: str = "",
    api_key: str = "",
    timeout: float = 600.0,
) -> dict:
    """OpenAI 兼容视频生成：POST /videos，必要时轮询 /videos/{id}。"""
    text = str(prompt or "").strip()
    if not text:
        raise LLMError("LLM_EMPTY_PROMPT", "视频提示词不能为空")
    root, key, name = _resolve_remote(base_url, api_key, model)
    try:
        duration = max(1, int(seconds))
    except (TypeError, ValueError):
        duration = 4
    deadline = time.monotonic() + max(10.0, float(timeout))
    data = _request_json("POST", f"{root}/videos", key, min(float(timeout), 120.0), {
        "model": name,
        "prompt": text,
        "size": str(size or "1280x720"),
        "seconds": duration,
    })
    task_id = str(data.get("id") or data.get("task_id") or "")
    status = str(data.get("status") or "").lower()
    url = _video_url(data)
    while (
        task_id and not url
        and status not in ("failed", "error", "cancelled", "canceled")
        and time.monotonic() < deadline
    ):
        time.sleep(2)
        remaining = max(1.0, deadline - time.monotonic())
        data = _request_json("GET", f"{root}/videos/{task_id}", key, min(60.0, remaining))
        status = str(data.get("status") or "").lower()
        url = _video_url(data)
    if status in ("failed", "error", "cancelled", "canceled"):
        err = data.get("error")
        detail = err.get("message") if isinstance(err, dict) else str(data)[:300]
        raise LLMError("LLM_BAD_RESPONSE", f"视频生成失败：{detail}")
    if not url:
        if task_id:
            raise LLMError(
                "LLM_TIMEOUT", f"视频生成超时（{float(timeout):g}s），任务仍在处理中：{task_id}")
        raise LLMError("LLM_BAD_RESPONSE", "视频模型未返回任务或结果地址")
    return {"url": url, "task_id": task_id, "status": status or "completed"}
