"""OpenTelemetry 全链路追踪基础模块：可选依赖、No-op 降级、SpanScope 与摘要脱敏。

设计要点（见 .trae/specs/add-otel-agent-tracing/spec.md §2、§3）：
- opentelemetry-api / opentelemetry-sdk 为可选依赖：缺失时 `_OTEL_AVAILABLE=False`，
  所有 span 上下文管理器 yield 一个 enabled=False 的空 SpanScope，不抛错、不影响业务；
- 默认禁用（No-op）：仅当程序显式 configure_tracing(...) 或环境变量开启时才启用，
  保证既有运行时/测试零开销、零副作用；
- 模块内维护 TracerProvider，不调用全局 `trace.set_tracer_provider`，避免重复初始化冲突；
- 所有属性摘要统一脱敏 + 截断，绝不将 API Key / Authorization / base64 图片写入 span。
"""
from __future__ import annotations

import contextvars
import json
import logging
import os
import re
import threading
import time
import traceback
import uuid
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Iterator

# ============================ 可选 OTel 导入 ============================

try:
    from opentelemetry import context as _otel_context
    from opentelemetry import trace as _otel_trace
    from opentelemetry.sdk.resources import Resource as _OtelResource
    from opentelemetry.sdk.trace import TracerProvider as _OtelTracerProvider
    from opentelemetry.sdk.trace.export import (
        BatchSpanProcessor as _BatchSpanProcessor,
    )
    from opentelemetry.sdk.trace.export import (
        SimpleSpanProcessor as _SimpleSpanProcessor,
    )
    from opentelemetry.sdk.trace.export import SpanExporter as _SpanExporter
    from opentelemetry.sdk.trace.export import (
        SpanExportResult as _SpanExportResult,
    )
    from opentelemetry.sdk.trace.sampling import (
        ALWAYS_OFF as _ALWAYS_OFF,
    )
    from opentelemetry.sdk.trace.sampling import (
        ALWAYS_ON as _ALWAYS_ON,
    )
    from opentelemetry.sdk.trace.sampling import (
        ParentBased as _ParentBased,
    )
    from opentelemetry.sdk.trace.sampling import (
        TraceIdRatioBased as _TraceIdRatioBased,
    )
    from opentelemetry.trace import SpanKind as _SpanKind
    from opentelemetry.trace import Status as _OtelStatus
    from opentelemetry.trace import StatusCode as _StatusCode
    from opentelemetry.trace import set_span_in_context as _set_span_in_context

    _OTEL_AVAILABLE = True
except Exception:  # noqa: BLE001 —— 可选依赖缺失时整体降级为 No-op
    _OTEL_AVAILABLE = False

_LOG = logging.getLogger(__name__)

_TRACER_NAME = "daybreak-deck"
_DEFAULT_SERVICE_NAME = "daybreak-deck-bridge"
_INSTANCE_ID = uuid.uuid4().hex
_SUMMARY_INPUT_LIMIT = 512
_SUMMARY_OUTPUT_LIMIT = 256
_ERROR_MESSAGE_LIMIT = 512
_STACKTRACE_LIMIT = 2048
_TOOL_NAME_LIMIT = 64
_TOOL_NAMES_LIMIT = 20
_PREVIEW_LIMIT = 120
_PROMPT_SCAN_LIMIT = 4096
_MAX_MASK_DEPTH = 6
_MAX_MASK_LIST = 100

# 敏感键名（大小写不敏感；token 仅匹配独立词，避免误伤 max_tokens / input_tokens）
_SECRET_KEY_RE = re.compile(
    r"api_key|apikey|access_token|refresh_token|(?<![a-z])token(?![a-z])"
    r"|secret|password|passwd|authorization|cookie|credential|private_key",
    re.IGNORECASE,
)
_BEARER_RE = re.compile(r"(?i)\bBearer\s+[A-Za-z0-9._\-+/=]+")
_SK_KEY_RE = re.compile(r"\bsk-[A-Za-z0-9_\-]{6,}")
_DATA_URI_RE = re.compile(
    r"data:[A-Za-z0-9.+\-]+/[A-Za-z0-9.+\-]+;base64,[A-Za-z0-9+/=\s]+"
)
_LONG_BASE64_RE = re.compile(r"[A-Za-z0-9+/]{160,}={0,2}")
_URL_USERINFO_RE = re.compile(r"(https?://)([^/\s:@]+):([^/\s@]+)@")
_URL_QUERY_SECRET_RE = re.compile(
    r"(?i)([?&](?:api_key|apikey|access_token|refresh_token|token|secret"
    r"|password|passwd|key|authorization)=)([^&#\s]+)"
)
_JSON_SECRET_FIELD_RE = re.compile(
    r'(?i)("(?:api_key|apikey|access_token|refresh_token|token|secret|password'
    r'|passwd|authorization|cookie|credential|private_key)"\s*:\s*")([^"]*)(")'
)
_KV_SECRET_RE = re.compile(
    r"(?i)\b(api_key|apikey|access_token|refresh_token|token|secret|password"
    r"|passwd|authorization|cookie|credential|private_key)=([^\s&\"',;]+)"
)

# 抑制 llm_service 重复创建模型 span 的上下文变量（深度计数，线程/协程安全）
_SUPPRESS_LLM_MODEL_SPAN: contextvars.ContextVar[int] = contextvars.ContextVar(
    "daybreak_suppress_llm_model_span", default=0)


# ============================ 时间与基础工具 ============================

def _ns_to_iso(ns: int) -> str:
    """纳秒时间戳转 UTC ISO8601 毫秒精度（如 2027-01-02T10:00:00.123Z）。"""
    sec, rem = divmod(int(ns), 1_000_000_000)
    dt = datetime.fromtimestamp(sec, tz=timezone.utc)
    return dt.strftime("%Y-%m-%dT%H:%M:%S.") + f"{rem // 1_000_000:03d}Z"


def _now_iso() -> str:
    """当前 UTC 时间（与 OTel SDK 同用 time.time_ns 时钟源），毫秒精度 ISO8601。"""
    return _ns_to_iso(time.time_ns())


def _truncate(text: str, limit: int, suffix: str = "…[truncated]") -> str:
    """截断字符串并保证总长度不超过 limit（含后缀）。"""
    if limit <= 0:
        return ""
    if len(text) <= limit:
        return text
    if len(suffix) >= limit:
        return text[:limit]
    return text[:limit - len(suffix)] + suffix


def _env_bool(name: str) -> bool | None:
    raw = os.environ.get(name)
    if raw is None:
        return None
    val = raw.strip().lower()
    if val in ("1", "true", "yes", "on"):
        return True
    if val in ("0", "false", "no", "off"):
        return False
    return None


def _as_int(value: Any, default: int | None = None) -> int | None:
    if isinstance(value, bool):
        return default
    if isinstance(value, int):
        return value
    if isinstance(value, float) and value.is_integer():
        return int(value)
    try:
        return int(str(value).strip())
    except Exception:
        return default


def _as_number(value: Any) -> int | float | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return value
    return None


def _otel_attr(value: Any) -> Any:
    """转换为 OTel 可接受的属性值（仅基础类型 / 同类序列）。"""
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float, str)):
        return value
    if isinstance(value, (list, tuple)):
        out: list[Any] = []
        for item in value[:100]:
            if isinstance(item, bool):
                out.append(item)
            elif isinstance(item, (int, float, str)):
                out.append(item)
            else:
                out.append(str(item)[:256])
        return out
    if value is None:
        return None
    return str(value)[:1024]


# ============================ 脱敏、摘要与截断 ============================

def _mask_string(text: str) -> str:
    """对字符串做敏感信息掩码与 base64 折叠。"""
    if not isinstance(text, str) or not text:
        return text
    out = _URL_USERINFO_RE.sub(r"\1***:***@", text)
    out = _URL_QUERY_SECRET_RE.sub(r"\1***", out)
    out = _BEARER_RE.sub("Bearer ***", out)
    out = _SK_KEY_RE.sub("sk-***", out)
    out = _JSON_SECRET_FIELD_RE.sub(r"\1***\3", out)
    out = _KV_SECRET_RE.sub(r"\1=***", out)
    out = _DATA_URI_RE.sub(lambda m: f"<blob:{len(m.group(0))}>", out)
    out = _LONG_BASE64_RE.sub(lambda m: f"<blob:{len(m.group(0))}>", out)
    return out


def mask_secrets(obj: Any, *, _depth: int = 0, _key: str = "") -> Any:
    """递归脱敏：敏感键名值替换为 "***"，字符串掩码 Bearer/sk-/base64 等。

    限制递归深度与列表长度，避免对大对象做全量深拷贝。
    """
    if _depth > _MAX_MASK_DEPTH:
        return "<max-depth>"
    if isinstance(obj, dict):
        out: dict[Any, Any] = {}
        for idx, (k, v) in enumerate(obj.items()):
            if idx >= _MAX_MASK_LIST:
                out["…"] = f"<+{len(obj) - _MAX_MASK_LIST} more>"
                break
            key = str(k)
            if _SECRET_KEY_RE.search(key):
                out[k] = "***" if v not in (None, "") else v
            else:
                out[k] = mask_secrets(v, _depth=_depth + 1, _key=key)
        return out
    if isinstance(obj, (list, tuple)):
        items = [mask_secrets(v, _depth=_depth + 1, _key=_key)
                 for v in list(obj)[:_MAX_MASK_LIST]]
        if len(obj) > _MAX_MASK_LIST:
            items.append(f"<+{len(obj) - _MAX_MASK_LIST} more>")
        return items
    if isinstance(obj, str):
        return _mask_string(obj)
    if isinstance(obj, (bool, int, float)) or obj is None:
        return obj
    try:
        return _mask_string(str(obj))
    except Exception:
        return "<unserializable>"


def _content_stats(content: Any) -> tuple[int, list[str]]:
    """统计消息 content 的文本字符数并生成预览片段（绝不读取 base64 正文）。"""
    if isinstance(content, str):
        return len(content), [content]
    if isinstance(content, list):
        chars = 0
        parts: list[str] = []
        for item in content:
            if isinstance(item, str):
                chars += len(item)
                parts.append(item)
            elif isinstance(item, dict):
                itype = str(item.get("type") or "").lower()
                if itype in ("text", "input_text", "output_text"):
                    txt = item.get("text")
                    if not isinstance(txt, str):
                        txt = item.get("content") if isinstance(item.get("content"), str) else ""
                    chars += len(txt)
                    parts.append(txt)
                else:
                    parts.append("<non-text>")
            else:
                parts.append("<non-text>")
        return chars, parts
    if isinstance(content, dict):
        return _content_stats([content])
    return 0, []


def _messages_chars(messages: Any) -> int:
    total = 0
    if isinstance(messages, list):
        for msg in messages:
            if isinstance(msg, dict):
                chars, _ = _content_stats(msg.get("content"))
                total += chars
    return total


def _last_user_preview(messages: Any) -> str:
    if not isinstance(messages, list):
        return ""
    for msg in reversed(messages):
        if not isinstance(msg, dict):
            continue
        if str(msg.get("role") or "") != "user":
            continue
        _, parts = _content_stats(msg.get("content"))
        text = "".join(parts)
        text = _mask_string(text)
        return text[:_PREVIEW_LIMIT]
    return ""


def _tool_names(tools: Any, limit: int = _TOOL_NAMES_LIMIT) -> list[str]:
    names: list[str] = []
    if not isinstance(tools, (list, tuple)):
        return names
    for tool in tools[:limit]:
        name = ""
        if isinstance(tool, dict):
            fn = tool.get("function")
            if isinstance(fn, dict):
                name = str(fn.get("name") or "")
            if not name:
                name = str(tool.get("name") or "")
        elif isinstance(tool, str):
            name = tool
        name = _mask_string(name)[:_TOOL_NAME_LIMIT]
        if name:
            names.append(name)
    return names


def _dump_json(obj: Any) -> str:
    try:
        return json.dumps(obj, ensure_ascii=False, separators=(",", ":"),
                          default=str)
    except Exception:
        try:
            return json.dumps(str(obj), ensure_ascii=False)
        except Exception:
            return '""'


def _fit_json(obj: dict, limit: int) -> str:
    """序列化摘要 dict，超长时优先压缩 prompt_preview / tools，最终截断。"""
    text = _dump_json(obj)
    if len(text) <= limit:
        return text
    # 优先压缩 prompt_preview 保持 JSON 有效
    preview = obj.get("prompt_preview")
    if isinstance(preview, str) and preview:
        trial = dict(obj)
        over = len(text) - limit
        keep = max(0, len(preview) - over - 16)
        trial["prompt_preview"] = preview[:keep]
        text = _dump_json(trial)
        if len(text) <= limit:
            return text
    # 再压缩 tools 列表
    tools = obj.get("tools")
    if isinstance(tools, list) and tools:
        trial = dict(obj)
        while tools and len(text) > limit:
            tools = tools[:-1]
            trial["tools"] = tools
            text = _dump_json(trial)
        if len(text) <= limit:
            return text
    return _truncate(text, limit)


def summarize_model_input(messages: Any = None, tools: Any = None,
                          model: str = "", stream: bool = False,
                          round_no: int = 0, attempt: int = 0,
                          **_: Any) -> str:
    """模型输入摘要（≤512 JSON）：只包含角色序列/计数/工具名与最后 user 文本预览。"""
    try:
        msg_list = messages if isinstance(messages, list) else []
        roles = [str(m.get("role") or "") if isinstance(m, dict) else ""
                 for m in msg_list[:10]]
        data = {
            "round": _as_int(round_no, 0) or 0,
            "attempt": _as_int(attempt, 0) or 0,
            "model": _mask_string(str(model or ""))[:128],
            "stream": bool(stream),
            "messages": len(msg_list),
            "roles": roles,
            "chars": _messages_chars(msg_list),
            "tools": _tool_names(tools),
            "prompt_preview": _last_user_preview(msg_list),
        }
        return _fit_json(data, _SUMMARY_INPUT_LIMIT)
    except Exception:
        return "{}"


def summarize_tool_args(raw_args: Any) -> tuple[str, int]:
    """工具入参摘要：返回 (≤512 脱敏摘要, 原始长度)。"""
    try:
        if raw_args is None:
            return "", 0
        if isinstance(raw_args, str):
            original = raw_args
            chars = len(original)
            parsed: Any = None
            if len(original) <= 50000:
                try:
                    parsed = json.loads(original)
                except Exception:
                    parsed = None
            if parsed is not None:
                masked = mask_secrets(parsed)
                text = _dump_json(masked)
            else:
                text = _mask_string(original[:_PROMPT_SCAN_LIMIT])
            return _truncate(text, _SUMMARY_INPUT_LIMIT), chars
        # dict / list 等结构：先算原始长度，再脱敏序列化
        try:
            chars = len(json.dumps(raw_args, ensure_ascii=False, default=str))
        except Exception:
            chars = len(str(raw_args))
        masked = mask_secrets(raw_args)
        text = _dump_json(masked)
        return _truncate(text, _SUMMARY_INPUT_LIMIT), chars
    except Exception:
        return "", 0


def summarize_agent_input(data: Any = None, target: str = "") -> str:
    """Agent 输入摘要（≤512 JSON）。"""
    try:
        data = data if isinstance(data, dict) else {}
        prompt = data.get("prompt")
        prompt_text = prompt if isinstance(prompt, str) else ""
        prompt_preview = _mask_string(prompt_text[:_PROMPT_SCAN_LIMIT])[:_PREVIEW_LIMIT]
        tools = data.get("tools")
        tools_count = len(tools) if isinstance(tools, (list, tuple)) else 0
        summary = {
            "model": _mask_string(str(data.get("model") or ""))[:128],
            "max_steps": _as_int(data.get("max_steps"), 20) or 20,
            "tools": tools_count,
            "prompt_preview": prompt_preview,
        }
        return _fit_json(summary, _SUMMARY_INPUT_LIMIT)
    except Exception:
        return "{}"


def summarize_output(value: Any, *, limit: int = _SUMMARY_OUTPUT_LIMIT) -> str:
    """输出摘要（≤limit，默认 256）：字符串脱敏截断，dict/list 序列化脱敏截断。"""
    try:
        if value is None:
            return ""
        if isinstance(value, str):
            masked = _mask_string(value[:_PROMPT_SCAN_LIMIT * 8])
            return _truncate(masked, limit)
        if isinstance(value, (dict, list, tuple)):
            masked = mask_secrets(value)
            return _truncate(_dump_json(masked), limit)
        return _truncate(_mask_string(str(value)), limit)
    except Exception:
        return ""


def _sanitize_text(text: str, limit: int) -> str:
    try:
        return _truncate(_mask_string(str(text or "")), limit)
    except Exception:
        return ""


# ============================ 配置与生命周期 ============================

_LOCK = threading.RLock()
_PROVIDER: Any = None
_TRACER: Any = None
_EXPORTER: Any = None
_ENABLED: bool = False
_CONFIGURED: bool = False
_WARNED: set[str] = set()


def _warn_once(key: str, message: str) -> None:
    if key in _WARNED:
        return
    _WARNED.add(key)
    try:
        _LOG.warning(message)
    except Exception:
        pass


def _service_version() -> str:
    """惰性读取项目版本，失败忽略（避免循环导入）。"""
    try:
        from . import update_service as _update_service
        ver = getattr(_update_service, "APP_VERSION", "")
        return str(ver or "")
    except Exception:
        return ""


def _build_resource(service_name: str | None) -> Any:
    name = (str(service_name).strip() if service_name else "") \
        or os.environ.get("OTEL_SERVICE_NAME", "").strip() \
        or _DEFAULT_SERVICE_NAME
    attrs: dict[str, Any] = {
        "service.name": name,
        "service.instance.id": _INSTANCE_ID,
        "deployment.environment.name": os.environ.get("DAYBREAK_ENV", "").strip() or "desktop",
    }
    version = _service_version()
    if version:
        attrs["service.version"] = version
    return _OtelResource.create(attrs)


def _build_sampler(sample_ratio: float | None) -> Any:
    """默认 ParentBased(AlwaysOn)；支持 OTEL_TRACES_SAMPLER / ARG 与 sample_ratio 覆盖。"""
    try:
        if sample_ratio is not None:
            ratio = max(0.0, min(1.0, float(sample_ratio)))
            if ratio >= 1.0:
                return _ParentBased(_ALWAYS_ON)
            return _ParentBased(_TraceIdRatioBased(ratio))
        name = os.environ.get("OTEL_TRACES_SAMPLER", "").strip().lower()
        if name in ("always_off", "alwaysoff"):
            return _ParentBased(_ALWAYS_OFF)
        if name in ("traceidratio", "trace_id_ratio"):
            raw = os.environ.get("OTEL_TRACES_SAMPLER_ARG", "1.0")
            try:
                ratio = max(0.0, min(1.0, float(raw)))
            except Exception:
                ratio = 1.0
            if ratio >= 1.0:
                return _ParentBased(_ALWAYS_ON)
            return _ParentBased(_TraceIdRatioBased(ratio))
        return _ParentBased(_ALWAYS_ON)
    except Exception:
        return _ALWAYS_ON


def _provider_processor_count(provider: Any) -> int:
    """探测 TracerProvider 已挂载的 SpanProcessor 数量；未知返回 -1。"""
    try:
        active = getattr(provider, "_active_span_processor", None)
        procs = getattr(active, "_span_processors", None)
        if procs is not None:
            return len(procs)
    except Exception:
        pass
    return -1


class _JsonlSpanExporter(_SpanExporter if _OTEL_AVAILABLE else object):  # type: ignore[misc]
    """轻量本地 JSONL exporter：每个 span 一行归一化 JSON，追加写。"""

    def __init__(self, path: str):
        self._path = Path(path)
        self._lock = threading.Lock()

    def export(self, spans) -> Any:
        try:
            lines: list[str] = []
            for span in spans:
                try:
                    record = span_to_record(span)
                    lines.append(json.dumps(record, ensure_ascii=False, default=str))
                except Exception:
                    continue
            if lines:
                self._path.parent.mkdir(parents=True, exist_ok=True)
                with self._lock:
                    with open(self._path, "a", encoding="utf-8") as fh:
                        for line in lines:
                            fh.write(line + "\n")
            return _SpanExportResult.SUCCESS if _OTEL_AVAILABLE else 0
        except Exception:
            return _SpanExportResult.FAILURE if _OTEL_AVAILABLE else 1

    def shutdown(self) -> None:
        return None

    def force_flush(self, timeout_millis: int = 30000) -> bool:
        return True


def _try_otlp_exporter() -> Any:
    try:
        from opentelemetry.exporter.otlp.proto.http.trace_exporter import (
            OTLPSpanExporter,
        )
        return OTLPSpanExporter()
    except Exception:
        return None


def configure_tracing(
    *,
    enabled: bool | None = None,
    provider: Any = None,
    exporter: Any = None,
    service_name: str | None = None,
    sample_ratio: float | None = None,
) -> None:
    """幂等配置模块内 TracerProvider（不覆盖全局 opentelemetry.trace 的 provider）。

    重复调用时仅在显式 reset_tracing() 后重建，避免重复挂载 SpanProcessor。
    """
    global _PROVIDER, _TRACER, _EXPORTER, _ENABLED, _CONFIGURED
    with _LOCK:
        if _CONFIGURED:
            return
        _CONFIGURED = True

        sdk_disabled = _env_bool("OTEL_SDK_DISABLED") is True
        daybreak_env = _env_bool("DAYBREAK_OTEL_ENABLED")
        if sdk_disabled or daybreak_env is False or not _OTEL_AVAILABLE:
            _PROVIDER = None
            _TRACER = None
            _EXPORTER = None
            _ENABLED = False
            return

        otlp_endpoint = (os.environ.get("OTEL_EXPORTER_OTLP_ENDPOINT", "").strip()
                         or os.environ.get("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", "").strip())
        traces_file = os.environ.get("DAYBREAK_OTEL_TRACES_FILE", "").strip()

        if enabled is False:
            enable = False
        elif enabled is True or provider is not None or exporter is not None:
            enable = True
        elif daybreak_env is True or otlp_endpoint or traces_file:
            enable = True
        else:
            enable = False

        if not enable:
            _PROVIDER = None
            _TRACER = None
            _EXPORTER = None
            _ENABLED = False
            return

        try:
            if provider is not None:
                tracer_provider = provider
            else:
                resource = _build_resource(service_name)
                sampler = _build_sampler(sample_ratio)
                tracer_provider = _OtelTracerProvider(resource=resource, sampler=sampler)

            if exporter is not None:
                # 注入 exporter：优先测试即时读取；裸 provider 才挂 SimpleSpanProcessor
                if provider is not None and _provider_processor_count(provider) > 0:
                    pass  # provider 已带 processor，直接复用
                else:
                    tracer_provider.add_span_processor(_SimpleSpanProcessor(exporter))
                _EXPORTER = exporter
            elif provider is not None:
                # 注入 provider 且未传 exporter：按 provider 自身配置使用
                _EXPORTER = None
            else:
                chosen: Any = None
                otlp_failed = False
                if otlp_endpoint:
                    otlp = _try_otlp_exporter()
                    if otlp is not None:
                        chosen = otlp
                    else:
                        otlp_failed = True
                        _warn_once(
                            "otlp_missing",
                            "OTEL endpoint 已配置但未安装 opentelemetry-exporter-otlp-proto-http，"
                            "降级为本地/无导出",
                        )
                if chosen is None and traces_file:
                    chosen = _JsonlSpanExporter(traces_file)
                if chosen is not None:
                    tracer_provider.add_span_processor(_BatchSpanProcessor(chosen))
                    _EXPORTER = chosen
                else:
                    _EXPORTER = None
                    if not otlp_failed:
                        _warn_once(
                            "no_exporter",
                            "追踪已启用但未配置任何 exporter，仅录制不导出",
                        )

            _PROVIDER = tracer_provider
            _TRACER = tracer_provider.get_tracer(_TRACER_NAME)
            _ENABLED = True
        except Exception as exc:  # noqa: BLE001 —— 配置失败降级为 No-op
            _PROVIDER = None
            _TRACER = None
            _EXPORTER = None
            _ENABLED = False
            _warn_once("configure_failed", f"配置 OTel 追踪失败，已降级为 No-op：{exc}")


def shutdown_tracing() -> None:
    """flush 并关闭模块内 provider（进程退出时调用）。"""
    global _PROVIDER, _TRACER, _EXPORTER, _ENABLED, _CONFIGURED
    with _LOCK:
        provider = _PROVIDER
        _PROVIDER = None
        _TRACER = None
        _EXPORTER = None
        _ENABLED = False
        _CONFIGURED = False
        if provider is not None:
            try:
                flush = getattr(provider, "force_flush", None)
                if callable(flush):
                    flush(5000)
            except Exception:
                pass
            try:
                provider.shutdown()
            except Exception:
                pass


def reset_tracing() -> None:
    """仅测试/热重载使用：关闭并清空内部 provider/exporter/抑制状态。"""
    with _LOCK:
        shutdown_tracing()
        _WARNED.clear()
        try:
            _SUPPRESS_LLM_MODEL_SPAN.set(0)
        except Exception:
            pass


def is_tracing_enabled() -> bool:
    return bool(_OTEL_AVAILABLE and _ENABLED and _TRACER is not None)


# ============================ SpanScope ============================

class _NoopSpan:
    """禁用/No-op 降级时使用的空 span。"""

    def set_attribute(self, *args: Any, **kwargs: Any) -> None:
        return None

    def set_attributes(self, *args: Any, **kwargs: Any) -> None:
        return None

    def set_status(self, *args: Any, **kwargs: Any) -> None:
        return None

    def add_event(self, *args: Any, **kwargs: Any) -> None:
        return None

    def record_exception(self, *args: Any, **kwargs: Any) -> None:
        return None

    def end(self, *args: Any, **kwargs: Any) -> None:
        return None

    def update_name(self, *args: Any, **kwargs: Any) -> None:
        return None

    def is_recording(self) -> bool:
        return False

    def get_span_context(self) -> Any:
        return None


@dataclass
class SpanScope:
    """单个 span 的统一状态与异常标记入口。"""

    span: Any = None
    call_id: str = ""
    start_iso: str = ""
    trace_id: str = ""
    span_id: str = ""
    context: Any = None
    enabled: bool = False
    _marked: bool = field(default=False, repr=False)
    _finished: bool = field(default=False, repr=False)

    def set_attr(self, key: str, value: Any) -> None:
        if not self.enabled or self._finished:
            return
        try:
            coerced = _otel_attr(value)
            if coerced is None:
                return
            self.span.set_attribute(str(key), coerced)
        except Exception:
            pass

    def set_attrs(self, attrs: dict[str, Any]) -> None:
        if not self.enabled or self._finished or not isinstance(attrs, dict):
            return
        for key, value in attrs.items():
            self.set_attr(key, value)

    def _write_end_timestamp(self) -> None:
        try:
            self.span.set_attribute("daybreak.timestamp.end", _now_iso())
        except Exception:
            pass

    def mark_ok(self) -> None:
        if not self.enabled or self._marked or self._finished:
            return
        self._marked = True
        try:
            self.span.set_attribute("daybreak.status", "ok")
            self._write_end_timestamp()
            if _OTEL_AVAILABLE:
                self.span.set_status(_OtelStatus(_StatusCode.OK))
        except Exception:
            pass

    def mark_error(self, code: str, message: str = "",
                   exc: BaseException | None = None,
                   exception_type: str | None = None) -> None:
        if not self.enabled or self._marked or self._finished:
            return
        self._marked = True
        try:
            err_code = str(code or "NODE_AGENT_FAILED")[:128]
            err_msg = _sanitize_text(str(message or ""), _ERROR_MESSAGE_LIMIT)
            if not err_msg and exc is not None:
                err_msg = _sanitize_text(
                    str(getattr(exc, "message", "") or "") or str(exc),
                    _ERROR_MESSAGE_LIMIT,
                )
            if not err_msg:
                err_msg = _sanitize_text(err_code, _ERROR_MESSAGE_LIMIT)
            self.span.set_attribute("error.type", err_code)
            self.span.set_attribute("daybreak.error.code", err_code)
            self.span.set_attribute("daybreak.error.message", err_msg)
            self.span.set_attribute("daybreak.status", "error")
            self._write_end_timestamp()
            if _OTEL_AVAILABLE:
                self.span.set_status(_OtelStatus(
                    _StatusCode.ERROR, f"{err_code}: {err_msg}"[:_ERROR_MESSAGE_LIMIT]))
            # 统一自建 exception 事件，保证唯一且字段完整（不使用 record_exception）
            if exc is not None:
                exc_type = str(exception_type or type(exc).__name__)[:128]
                exc_msg = err_msg or _sanitize_text(
                    str(getattr(exc, "message", "") or "") or str(exc),
                    _ERROR_MESSAGE_LIMIT,
                )
                try:
                    tb_text = "".join(traceback.format_exception(
                        type(exc), exc, exc.__traceback__))
                except Exception:
                    tb_text = ""
                stacktrace = _sanitize_text(tb_text, _STACKTRACE_LIMIT)
            else:
                exc_type = str(exception_type or err_code)[:128]
                exc_msg = err_msg
                stacktrace = ""
            self.span.add_event("exception", {
                "exception.type": exc_type,
                "exception.message": exc_msg,
                "exception.stacktrace": stacktrace,
                "daybreak.error.code": err_code,
                "daybreak.error.message": err_msg,
            })
        except Exception:
            pass

    def finish(self) -> None:
        if not self.enabled or self._finished:
            return
        try:
            if not self._marked:
                self.mark_ok()
        except Exception:
            pass
        self._finished = True
        try:
            # 结束前刷新 end 时间戳，保证与 SDK 实际 end_time 语义一致
            self._write_end_timestamp()
        except Exception:
            pass
        try:
            self.span.end()
        except Exception:
            pass


_NOOP_SCOPE = SpanScope(span=_NoopSpan(), enabled=False)


def _parent_depth(parent_context: Any | None, default: int = 0) -> int:
    """从父 span 属性读取 daybreak.depth（取不到时回退 default）。"""
    if not _OTEL_AVAILABLE:
        return default
    try:
        ctx = parent_context if parent_context is not None else _otel_context.get_current()
        parent_span = _otel_trace.get_current_span(ctx)
        attrs = getattr(parent_span, "attributes", None)
        if attrs:
            value = attrs.get("daybreak.depth")
            if isinstance(value, bool):
                return default
            if isinstance(value, int):
                return value
            if value is not None:
                parsed = _as_int(value)
                if parsed is not None:
                    return parsed
    except Exception:
        pass
    return default


def _new_call_id() -> str:
    return uuid.uuid4().hex


def _base_attrs(*, call_id: str, call_type: str, target: str,
                input_summary: str, depth: int, start_iso: str) -> dict[str, Any]:
    return {
        "daybreak.call.id": call_id,
        "daybreak.call.type": call_type,
        "daybreak.call.target": str(target or "unknown")[:256],
        "daybreak.input.summary": _truncate(str(input_summary or ""), _SUMMARY_INPUT_LIMIT),
        "daybreak.timestamp.start": start_iso,
        "daybreak.depth": int(depth),
    }


def _enter_span(name: str, kind: Any, attrs: dict[str, Any],
                parent_context: Any | None,
                call_id: str, start_iso: str) -> tuple[Any, SpanScope] | None:
    """进入 start_as_current_span（end_on_exit=False），返回 (cm, scope)。"""
    cm = _TRACER.start_as_current_span(
        name,
        context=parent_context,
        kind=kind,
        attributes=attrs,
        end_on_exit=False,
        record_exception=False,
        set_status_on_exception=False,
    )
    span = cm.__enter__()
    try:
        span_ctx = span.get_span_context()
        trace_id = f"{int(span_ctx.trace_id):032x}"
        span_id = f"{int(span_ctx.span_id):016x}"
    except Exception:
        trace_id = ""
        span_id = ""
    try:
        # 以 SDK 实际 start_time 回写开始时间戳，保证 ISO 与纳秒时间一致
        actual_start = getattr(span, "start_time", None)
        if isinstance(actual_start, int) and actual_start > 0:
            start_iso = _ns_to_iso(actual_start)
            span.set_attribute("daybreak.timestamp.start", start_iso)
    except Exception:
        pass
    try:
        otel_ctx = (_set_span_in_context(span, parent_context)
                    if parent_context is not None else _set_span_in_context(span))
    except Exception:
        otel_ctx = None
    scope = SpanScope(
        span=span,
        call_id=call_id,
        start_iso=start_iso,
        trace_id=trace_id,
        span_id=span_id,
        context=otel_ctx,
        enabled=True,
    )
    return cm, scope


def _run_span_cm(cm: Any, scope: SpanScope) -> Iterator[SpanScope]:
    """通用 with 体：异常自动 mark_error 后 re-raise；正常退出 mark_ok；finally finish。"""
    try:
        yield scope
    except BaseException as exc:
        try:
            code = getattr(exc, "code", None) or "NODE_AGENT_FAILED"
            message = getattr(exc, "message", "") or str(exc)
            scope.mark_error(str(code), str(message), exc=exc,
                             exception_type=type(exc).__name__)
        except Exception:
            pass
        raise
    else:
        try:
            if not scope._marked:
                scope.mark_ok()
        except Exception:
            pass
    finally:
        try:
            scope.finish()
        except Exception:
            pass
        try:
            cm.__exit__(None, None, None)
        except Exception:
            pass


@contextmanager
def agent_run_span(data: dict | None = None, target: str = "", *,
                   run_key: str = "", request_id: str = "",
                   workflow_id: str = "", node_id: str = "",
                   agent_id: str = "", depth: int = 0,
                   parent_context: Any | None = None) -> Iterator[SpanScope]:
    """根/子 Agent span：invoke_agent {target}（INTERNAL）。"""
    if not is_tracing_enabled():
        yield _NOOP_SCOPE
        return
    cm = None
    scope: SpanScope = _NOOP_SCOPE
    try:
        data_dict = data if isinstance(data, dict) else {}
        call_target = str(target or "").strip()
        if not call_target:
            call_target = str(agent_id or "").strip()
        if not call_target and (workflow_id or node_id):
            call_target = f"workflow:{workflow_id}/node:{node_id}"
        if not call_target:
            call_target = "agent"
        call_id = _new_call_id()
        start_iso = _now_iso()
        input_summary = summarize_agent_input(data_dict, target=call_target)
        attrs = _base_attrs(
            call_id=call_id, call_type="agent", target=call_target,
            input_summary=input_summary, depth=depth, start_iso=start_iso,
        )
        attrs["gen_ai.operation.name"] = "invoke_agent"
        if agent_id:
            attrs["gen_ai.agent.id"] = str(agent_id)[:128]
        model_name = str(data_dict.get("model") or "")
        if model_name:
            attrs["gen_ai.request.model"] = model_name[:256]
        if run_key:
            attrs["daybreak.agent.run_key"] = str(run_key)[:128]
        attrs["daybreak.agent.depth"] = int(depth)
        if request_id:
            attrs["daybreak.request.id"] = str(request_id)[:128]
        if workflow_id:
            attrs["daybreak.workflow.id"] = str(workflow_id)[:128]
        if node_id:
            attrs["daybreak.node.id"] = str(node_id)[:128]
        attrs["daybreak.agent.max_steps"] = _as_int(data_dict.get("max_steps"), 20) or 20
        tools = data_dict.get("tools")
        attrs["daybreak.agent.tools.count"] = (
            len(tools) if isinstance(tools, (list, tuple)) else 0)
        entered = _enter_span(
            f"invoke_agent {call_target}", _SpanKind.INTERNAL, attrs,
            parent_context, call_id, start_iso,
        )
        if entered is not None:
            cm, scope = entered
    except Exception:
        if cm is not None:
            try:
                cm.__exit__(None, None, None)
            except Exception:
                pass
        cm = None
        scope = _NOOP_SCOPE
    if cm is None:
        yield _NOOP_SCOPE
        return
    yield from _run_span_cm(cm, scope)


@contextmanager
def model_call_span(*, model: str, provider: str = "", protocol: str = "",
                    stream: bool, round_no: int, attempt: int,
                    messages: list, tools: list, temperature: Any = None,
                    max_tokens: Any = None,
                    parent_context: Any | None = None) -> Iterator[SpanScope]:
    """模型调用尝试 span：chat {model}（CLIENT）。"""
    if not is_tracing_enabled():
        yield _NOOP_SCOPE
        return
    cm = None
    scope: SpanScope = _NOOP_SCOPE
    try:
        model_name = str(model or "").strip()
        req_model = model_name or "unknown"
        provider_name = str(provider or "").strip()
        if provider_name:
            system = provider_name
        elif str(protocol or "").strip() in ("chat_completions", "responses"):
            system = "openai"
        else:
            system = "custom"
        call_id = _new_call_id()
        start_iso = _now_iso()
        depth = _parent_depth(parent_context, 0)
        input_summary = summarize_model_input(
            messages=messages, tools=tools, model=req_model,
            stream=stream, round_no=round_no, attempt=attempt,
        )
        attrs = _base_attrs(
            call_id=call_id, call_type="model", target=req_model,
            input_summary=input_summary, depth=depth, start_iso=start_iso,
        )
        attrs["gen_ai.operation.name"] = "chat"
        attrs["gen_ai.system"] = system[:128]
        attrs["gen_ai.request.model"] = req_model[:256]
        temp_val = _as_number(temperature)
        if temp_val is not None:
            attrs["gen_ai.request.temperature"] = float(temp_val)
        max_tok = _as_int(max_tokens)
        if max_tok is not None:
            attrs["gen_ai.request.max_tokens"] = int(max_tok)
        attrs["daybreak.llm.protocol"] = str(protocol or "")[:64]
        attrs["daybreak.llm.stream"] = bool(stream)
        attrs["daybreak.llm.round"] = _as_int(round_no, 0) or 0
        attrs["daybreak.llm.attempt"] = _as_int(attempt, 1) or 1
        attrs["daybreak.llm.tools.count"] = (
            len(tools) if isinstance(tools, (list, tuple)) else 0)
        attrs["daybreak.messages.count"] = (
            len(messages) if isinstance(messages, list) else 0)
        attrs["daybreak.input.chars"] = _messages_chars(messages)
        entered = _enter_span(
            f"chat {req_model}", _SpanKind.CLIENT, attrs,
            parent_context, call_id, start_iso,
        )
        if entered is not None:
            cm, scope = entered
    except Exception:
        if cm is not None:
            try:
                cm.__exit__(None, None, None)
            except Exception:
                pass
        cm = None
        scope = _NOOP_SCOPE
    if cm is None:
        yield _NOOP_SCOPE
        return
    yield from _run_span_cm(cm, scope)


@contextmanager
def tool_call_span(*, tool_name: str, tool_call_id: str, tool_kind: str,
                   raw_args: Any, round_no: int,
                   parent_context: Any | None = None) -> Iterator[SpanScope]:
    """工具调用 span：execute_tool {name}（INTERNAL），父为触发它的模型 span。"""
    if not is_tracing_enabled():
        yield _NOOP_SCOPE
        return
    cm = None
    scope: SpanScope = _NOOP_SCOPE
    try:
        name_str = str(tool_name or "").strip()
        target = name_str or "unknown"
        kind_str = str(tool_kind or "").strip() or "unknown"
        call_id = _new_call_id()
        start_iso = _now_iso()
        depth = _parent_depth(parent_context, 0)
        input_summary, input_chars = summarize_tool_args(raw_args)
        attrs = _base_attrs(
            call_id=call_id, call_type="tool", target=target,
            input_summary=input_summary, depth=depth, start_iso=start_iso,
        )
        attrs["gen_ai.operation.name"] = "execute_tool"
        attrs["gen_ai.tool.name"] = name_str[:128]
        attrs["gen_ai.tool.call.id"] = str(tool_call_id or "")[:256]
        attrs["gen_ai.tool.type"] = "function"
        attrs["daybreak.tool.kind"] = kind_str[:64]
        attrs["daybreak.tool.round"] = _as_int(round_no, 0) or 0
        attrs["daybreak.tool.subagent"] = (kind_str == "subagent")
        attrs["daybreak.tool.approval"] = "not_required"
        attrs["daybreak.input.chars"] = int(input_chars)
        entered = _enter_span(
            f"execute_tool {target}", _SpanKind.INTERNAL, attrs,
            parent_context, call_id, start_iso,
        )
        if entered is not None:
            cm, scope = entered
    except Exception:
        if cm is not None:
            try:
                cm.__exit__(None, None, None)
            except Exception:
                pass
        cm = None
        scope = _NOOP_SCOPE
    if cm is None:
        yield _NOOP_SCOPE
        return
    yield from _run_span_cm(cm, scope)


# ============================ 抑制标记 ============================

@contextmanager
def suppress_llm_model_span() -> Iterator[None]:
    """抑制 llm_service 层重复创建模型 span（可嵌套，线程/协程安全）。"""
    token = _SUPPRESS_LLM_MODEL_SPAN.set(_SUPPRESS_LLM_MODEL_SPAN.get() + 1)
    try:
        yield
    finally:
        try:
            _SUPPRESS_LLM_MODEL_SPAN.reset(token)
        except Exception:
            pass


def is_llm_model_span_suppressed() -> bool:
    return _SUPPRESS_LLM_MODEL_SPAN.get() > 0


# ============================ 独立模型调用包装 ============================

def _usage_tokens(usage: Any) -> tuple[int | None, int | None]:
    if not isinstance(usage, dict):
        return None, None
    inp = usage.get("prompt_tokens")
    if inp is None:
        inp = usage.get("input_tokens")
    out = usage.get("completion_tokens")
    if out is None:
        out = usage.get("output_tokens")
    inp_val = int(inp) if isinstance(inp, int) and not isinstance(inp, bool) else None
    out_val = int(out) if isinstance(out, int) and not isinstance(out, bool) else None
    return inp_val, out_val


def _apply_llm_response(scope: SpanScope, result: Any,
                        requested_model: str = "") -> None:
    """从模型返回 dict 回填响应属性与输出摘要。"""
    if not isinstance(result, dict):
        return
    try:
        attrs: dict[str, Any] = {}
        resp_model = str(result.get("model") or "")
        if resp_model:
            attrs["gen_ai.response.model"] = resp_model[:256]
        usage = result.get("usage")
        inp_tokens, out_tokens = _usage_tokens(usage)
        if inp_tokens is not None:
            attrs["gen_ai.usage.input_tokens"] = inp_tokens
            attrs["daybreak.llm.input_tokens"] = inp_tokens
        if out_tokens is not None:
            attrs["gen_ai.usage.output_tokens"] = out_tokens
            attrs["daybreak.llm.output_tokens"] = out_tokens
        finish_reason = result.get("finish_reason")
        finish_text = str(finish_reason) if finish_reason not in (None, "") else ""
        if finish_text:
            attrs["gen_ai.response.finish_reasons"] = [finish_text[:128]]
        content = result.get("content")
        content_chars = len(content) if isinstance(content, str) else 0
        attrs["daybreak.output.chars"] = content_chars
        tool_calls = result.get("tool_calls")
        if not isinstance(tool_calls, list):
            tool_calls = []
        attrs["daybreak.llm.tool_calls.count"] = len(tool_calls)
        names: list[str] = []
        for call in tool_calls[:_TOOL_NAMES_LIMIT]:
            if not isinstance(call, dict):
                continue
            fn = call.get("function") if isinstance(call.get("function"), dict) else {}
            nm = str(fn.get("name") or call.get("name") or "")
            nm = _mask_string(nm)[:_TOOL_NAME_LIMIT]
            if nm:
                names.append(nm)
        if names:
            attrs["daybreak.llm.tool_names"] = names
        meta = {
            "model": resp_model or requested_model,
            "finish_reason": finish_text,
            "content_chars": content_chars,
            "tool_calls": len(tool_calls),
            "usage": usage if isinstance(usage, dict) else {},
        }
        attrs["daybreak.output.summary"] = summarize_output(
            meta, limit=_SUMMARY_OUTPUT_LIMIT)
        scope.set_attrs(attrs)
    except Exception:
        pass


def _is_llm_error(exc: BaseException) -> bool:
    try:
        from .llm_service import LLMError
        return isinstance(exc, LLMError)
    except Exception:
        return type(exc).__name__ == "LLMError" and hasattr(exc, "code")


def run_standalone_llm_call(*, func_name: str, args: dict, messages: list,
                            tools: list | None, model: str, provider: str,
                            protocol: str, stream: bool,
                            invoke: Callable[[], Any]) -> Any:
    """llm_service 独立调用包装：抑制中或未启用时零开销直接调用 invoke()。"""
    if is_llm_model_span_suppressed() or not is_tracing_enabled():
        return invoke()
    with model_call_span(
        model=model, provider=provider, protocol=protocol, stream=stream,
        round_no=0, attempt=1, messages=messages, tools=tools or [],
        temperature=(args or {}).get("temperature"),
        max_tokens=(args or {}).get("max_tokens"),
        parent_context=None,
    ) as scope:
        try:
            result = invoke()
        except BaseException as exc:
            try:
                if _is_llm_error(exc):
                    code = str(getattr(exc, "code", "") or "LLM_CALL_FAILED")
                    msg = str(getattr(exc, "message", "") or "") or str(exc)
                    scope.set_attr("daybreak.llm.error_code", code[:128])
                    scope.mark_error(code, msg, exc=exc,
                                     exception_type=type(exc).__name__)
                else:
                    scope.mark_error("LLM_CALL_FAILED", str(exc), exc=exc,
                                     exception_type=type(exc).__name__)
            except Exception:
                pass
            raise
        _apply_llm_response(scope, result, requested_model=model or "unknown")
        scope.mark_ok()
        return result


# ============================ 归一化 span_to_record ============================

def _json_safe(value: Any) -> Any:
    """确保值可 JSON 序列化（递归转换非基础类型为字符串）。"""
    if value is None or isinstance(value, (bool, int, float, str)):
        return value
    if isinstance(value, dict):
        return {str(k): _json_safe(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_json_safe(v) for v in value]
    return str(value)


def span_to_record(span: Any) -> dict:
    """把 SDK ReadableSpan（或已归一化 dict）转为校验器/JSONL 使用的普通 dict。"""
    if isinstance(span, dict):
        return span
    try:
        span_ctx = span.get_span_context()
    except Exception:
        span_ctx = getattr(span, "context", None)
    trace_id = 0
    span_id = 0
    if span_ctx is not None:
        trace_id = getattr(span_ctx, "trace_id", 0) or 0
        span_id = getattr(span_ctx, "span_id", 0) or 0
    parent = getattr(span, "parent", None)
    parent_id = 0
    if parent is not None:
        parent_id = getattr(parent, "span_id", 0) or 0
    kind = getattr(span, "kind", None)
    kind_name = getattr(kind, "name", None) or str(kind or "INTERNAL")
    kind_name = str(kind_name).split(".")[-1].upper()

    start_time = getattr(span, "start_time", None)
    if start_time is None:
        start_time = getattr(span, "start_time_unix_nano", 0)
    end_time = getattr(span, "end_time", None)
    if end_time is None:
        end_time = getattr(span, "end_time_unix_nano", 0)

    raw_attrs = getattr(span, "attributes", None) or {}
    try:
        attributes = _json_safe(dict(raw_attrs))
    except Exception:
        attributes = {}

    events: list[dict[str, Any]] = []
    for ev in (getattr(span, "events", None) or ()):
        try:
            ev_attrs = getattr(ev, "attributes", None) or {}
            events.append({
                "name": str(getattr(ev, "name", "") or ""),
                "attributes": _json_safe(dict(ev_attrs)),
                "timestamp": int(getattr(ev, "timestamp", 0) or 0),
            })
        except Exception:
            continue

    status_obj = getattr(span, "status", None)
    status_code_raw = getattr(status_obj, "status_code", None)
    status_code = getattr(status_code_raw, "name", None)
    if status_code is None:
        status_code = str(status_code_raw or "UNSET").split(".")[-1]
    status_code = str(status_code).upper()
    if status_code not in ("OK", "ERROR", "UNSET"):
        status_code = "UNSET"
    status_message = getattr(status_obj, "description", "") or ""

    resource_attrs: dict[str, Any] = {}
    resource = getattr(span, "resource", None)
    if resource is not None:
        try:
            resource_attrs = _json_safe(dict(getattr(resource, "attributes", None) or {}))
        except Exception:
            resource_attrs = {}

    return {
        "trace_id": f"{int(trace_id):032x}" if trace_id else "",
        "span_id": f"{int(span_id):016x}" if span_id else "",
        "parent_span_id": f"{int(parent_id):016x}" if parent_id else "",
        "name": str(getattr(span, "name", "") or ""),
        "kind": kind_name,
        "start_time": int(start_time or 0),
        "end_time": int(end_time or 0),
        "attributes": attributes,
        "events": events,
        "status": {"code": status_code, "message": str(status_message)},
        "resource": resource_attrs,
    }


__all__ = [
    "SpanScope",
    "configure_tracing",
    "shutdown_tracing",
    "reset_tracing",
    "is_tracing_enabled",
    "agent_run_span",
    "model_call_span",
    "tool_call_span",
    "suppress_llm_model_span",
    "is_llm_model_span_suppressed",
    "run_standalone_llm_call",
    "mask_secrets",
    "summarize_model_input",
    "summarize_tool_args",
    "summarize_agent_input",
    "summarize_output",
    "span_to_record",
]
