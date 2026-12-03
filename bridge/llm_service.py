"""AI 模型配置 service：config/llm.json（本机配置，原子写，不写入 config.json）。

字段：
  enabled        是否启用（UI 开关；供后续 AI 功能读取）
  provider       deepseek / openai / custom
  base_url       OpenAI 兼容接口根地址（不含 /chat/completions）
  api_key        API Key（仅保存在本机配置文件）
  model          模型名
  temperature    0 ~ 2
  max_tokens     1 ~ 131072
  system_prompt  默认系统提示词

约定与 settings_service 一致：相对项目根（frozen → exe 旁）、原子写、
文件缺失/损坏回退默认值；set_root 供测试隔离。
"""
from __future__ import annotations

import json
import os
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Dict

# 项目根（bridge/llm_service.py → 上一级；frozen → exe 旁）
if getattr(sys, "frozen", False):
    _PROJECT_ROOT = Path(sys.executable).resolve().parent
else:
    _PROJECT_ROOT = Path(__file__).resolve().parent.parent
_CONFIG_PATH = _PROJECT_ROOT / "config" / "llm.json"

_DEFAULTS: Dict[str, Any] = {
    "enabled": False,
    "provider": "deepseek",
    "base_url": "https://api.deepseek.com/v1",
    "api_key": "",
    "model": "deepseek-chat",
    "temperature": 0.7,
    "max_tokens": 4096,
    "system_prompt": "",
}

_PROVIDERS = ("deepseek", "openai", "custom")
_MAX_TOKENS_LIMIT = 131072

_write_guard = threading.Lock()


class LLMError(Exception):
    def __init__(self, code: str, message: str = ""):
        self.code = code
        self.message = message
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


def get_config() -> dict:
    """返回叠加默认值后的完整配置。"""
    out = dict(_DEFAULTS)
    out.update(_raw())
    return out


def _coerce(key: str, value: Any) -> Any:
    if key not in _DEFAULTS:
        raise LLMError("LLM_KEY_INVALID", f"未知配置项 {key}")
    default = _DEFAULTS[key]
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
            if not 1 <= number <= _MAX_TOKENS_LIMIT:
                raise LLMError("LLM_INVALID", f"max_tokens 必须在 1 ~ {_MAX_TOKENS_LIMIT} 之间")
            return int(number)
        return number
    if not isinstance(value, str):
        raise LLMError("LLM_INVALID", f"配置项 {key} 需要字符串")
    text = value.strip()
    if key == "provider" and text not in _PROVIDERS:
        raise LLMError("LLM_INVALID", f"provider 必须是 {' / '.join(_PROVIDERS)} 之一")
    if key == "base_url":
        if not text.lower().startswith(("http://", "https://")):
            raise LLMError("LLM_INVALID", "base_url 必须以 http:// 或 https:// 开头")
        return text.rstrip("/")
    if key == "model" and not text:
        raise LLMError("LLM_INVALID", "model 不能为空")
    return value if key == "system_prompt" else text


def save_config(patch: dict) -> dict:
    """读-改-写（原子）；未知键/类型错误抛 LLMError。返回写入后的全量。"""
    if not isinstance(patch, dict) or not patch:
        raise LLMError("LLM_INVALID", "config 必须为非空对象")
    with _write_guard:
        data = dict(_DEFAULTS)
        data.update(_raw())
        for k, v in patch.items():
            data[str(k)] = _coerce(str(k), v)
        _atomic_write(_CONFIG_PATH, data)
        return data


def _endpoint(base_url: str) -> str:
    base = (base_url or "").strip().rstrip("/")
    if base.endswith("/chat/completions"):
        return base
    return f"{base}/chat/completions"


def test_connection(override: dict | None = None) -> dict:
    """用当前（或临时覆盖）配置做一次最小对话请求，返回耗时与回复。

    网络/鉴权错误统一抛 LLMError，便于 RPC 层回传 code + message。
    """
    cfg = get_config()
    if isinstance(override, dict):
        for k, v in override.items():
            if k in _DEFAULTS:
                cfg[k] = _coerce(k, v)
    api_key = str(cfg.get("api_key") or "").strip()
    if not api_key:
        raise LLMError("LLM_NO_API_KEY", "请先填写 API Key")
    model = str(cfg.get("model") or "").strip()
    if not model:
        raise LLMError("LLM_NO_MODEL", "请先填写模型名")
    body = {
        "model": model,
        "messages": [{"role": "user", "content": "ping"}],
        "temperature": 0,
        "max_tokens": 1,
        "stream": False,
    }
    data = json.dumps(body, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        _endpoint(str(cfg.get("base_url") or "")),
        data=data,
        method="POST",
        headers={
            "Content-Type": "application/json",
            "Authorization": f"Bearer {api_key}",
        },
    )
    started = time.perf_counter()
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            raw = resp.read()
    except urllib.error.HTTPError as e:
        detail = ""
        try:
            detail = e.read().decode("utf-8", errors="replace")[:500]
        except Exception:  # noqa: BLE001
            pass
        raise LLMError("LLM_HTTP_ERROR", f"接口返回 HTTP {e.code}：{detail}") from None
    except urllib.error.URLError as e:
        raise LLMError("LLM_NETWORK_ERROR", f"无法连接模型接口：{e.reason}") from None
    except (OSError, ValueError) as e:
        raise LLMError("LLM_NETWORK_ERROR", f"请求模型接口失败：{e}") from None
    latency_ms = int((time.perf_counter() - started) * 1000)
    reply = ""
    try:
        parsed = json.loads(raw.decode("utf-8", errors="replace"))
        choices = parsed.get("choices") if isinstance(parsed, dict) else None
        if isinstance(choices, list) and choices:
            message = choices[0].get("message") if isinstance(choices[0], dict) else None
            if isinstance(message, dict):
                reply = str(message.get("content") or "")
    except (json.JSONDecodeError, ValueError):
        pass
    return {"ok": True, "latency_ms": latency_ms, "model": model, "reply": reply}
