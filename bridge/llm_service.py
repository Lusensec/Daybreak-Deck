"""AI 模型配置 service：config/llm.json（本机配置，原子写，不写入 config.json）。

字段：
  enabled        是否启用（UI 开关；供后续 AI 功能读取）
  provider       deepseek / openai / custom
  base_url       OpenAI 兼容接口根地址（不含 /chat/completions）
  api_key        API Key（仅保存在本机配置文件）
  model          模型名
  temperature    0 ~ 2
  max_tokens     >= 1（不设上限，由用户决定）
  system_prompt  默认系统提示词

约定与 settings_service 一致：相对项目根（frozen → exe 旁）、原子写、
文件缺失/损坏回退默认值；set_root 供测试隔离。
"""
from __future__ import annotations

import base64
import json
import mimetypes
import os
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
import uuid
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
            if number < 1:
                raise LLMError("LLM_INVALID", "max_tokens 必须大于等于 1")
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


def _load_attachment_bytes(value: str, timeout: float) -> bytes:
    if value.startswith("data:"):
        try:
            return base64.b64decode(value.split(",", 1)[1])
        except (IndexError, ValueError):
            raise LLMError("LLM_ATTACHMENT_INVALID", "附件 data URL 解析失败") from None
    if value.startswith(("http://", "https://")):
        try:
            with urllib.request.urlopen(value, timeout=timeout) as resp:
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
    tools: list[dict] | None = None,
    tool_choice: str = "auto",
    timeout: float = 60.0,
) -> dict:
    """多轮对话（支持工具调用）：POST /chat/completions，不启用流式。

    返回 {content, tool_calls, message, model, usage, finish_reason}；
    message 原样保留，便于把 assistant 的 tool_calls 放回 messages 继续对话。
    仅在传入 tools 时写入 tools / tool_choice。
    """
    if not isinstance(messages, list) or not messages:
        raise LLMError("LLM_EMPTY_MESSAGES", "messages 不能为空")
    root, key, model_name = _resolve_remote(base_url, api_key, model)
    temp = 0.7 if temperature is None else _coerce("temperature", temperature)
    tokens = 2048 if max_tokens is None else _coerce("max_tokens", max_tokens)
    input_tokens = _optional_positive_int("max_input_tokens", max_input_tokens)
    effort = _reasoning_effort(reasoning_effort)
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


def _api_root(base_url: str) -> str:
    """把不同的 OpenAI 兼容路径统一还原成接口根地址。"""
    base = str(base_url or "").strip().rstrip("/")
    for suffix in ("/chat/completions", "/images/generations", "/audio/speech", "/videos"):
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
        with urllib.request.urlopen(req, timeout=max(1.0, float(timeout))) as resp:
            return resp.read(), resp.headers.get("Content-Type", "")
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
                with urllib.request.urlopen(url, timeout=min(float(timeout), 60.0)) as resp:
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
