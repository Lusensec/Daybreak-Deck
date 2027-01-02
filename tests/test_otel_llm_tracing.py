"""tests/test_otel_llm_tracing.py：llm_service 独立模型调用 OTel 追踪集成测试。

覆盖 chat_completion / chat_completion_stream 公共入口：
成功（chat_completions / responses / 流式）、LLMError 与其他异常、
入参脱敏、抑制防重复、禁用降级与重复 configure 去重。
"""
from __future__ import annotations

import json
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import pytest  # noqa: E402
from opentelemetry.sdk.trace import TracerProvider  # noqa: E402
from opentelemetry.sdk.trace.export import SimpleSpanProcessor  # noqa: E402
from opentelemetry.sdk.trace.export.in_memory_span_exporter import (  # noqa: E402
    InMemorySpanExporter,
)

from bridge import llm_service, otel_tracing  # noqa: E402
from bridge.otel_trace_validator import validate_trace_records  # noqa: E402

_HEX32_RE = re.compile(r"^[0-9a-f]{32}$")


# ============================ Fixture 与辅助 ============================

@pytest.fixture
def otel_env(monkeypatch):
    """每个测试独立：清空相关环境变量 → reset → 注入 InMemory exporter。"""
    for key in (
        "OTEL_SDK_DISABLED",
        "DAYBREAK_OTEL_ENABLED",
        "OTEL_EXPORTER_OTLP_ENDPOINT",
        "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
        "DAYBREAK_OTEL_TRACES_FILE",
        "OTEL_TRACES_SAMPLER",
        "OTEL_TRACES_SAMPLER_ARG",
    ):
        monkeypatch.delenv(key, raising=False)
    otel_tracing.reset_tracing()
    # 注入裸 provider + exporter：由 configure_tracing 挂 SimpleSpanProcessor 便于即时读取
    exporter = InMemorySpanExporter()
    otel_tracing.configure_tracing(provider=TracerProvider(), exporter=exporter)
    assert otel_tracing.is_tracing_enabled()
    yield exporter
    otel_tracing.reset_tracing()


def _records(exporter: InMemorySpanExporter) -> list[dict]:
    return [otel_tracing.span_to_record(s) for s in exporter.get_finished_spans()]


def _assert_valid(records: list[dict]) -> None:
    result = validate_trace_records(records, allow_external_parents=False)
    assert result.ok, result.errors


def _patch_request_json(monkeypatch, payload: dict) -> dict:
    captured: dict = {}

    def fake_request_json(method, url, api_key, timeout, body=None):
        captured["method"] = method
        captured["url"] = url
        captured["api_key"] = api_key
        captured["body"] = body or {}
        return payload

    monkeypatch.setattr(llm_service, "_request_json", fake_request_json)
    return captured


_CHAT_OK_PAYLOAD = {
    "model": "resp-model",
    "choices": [
        {
            "message": {"role": "assistant", "content": "你好"},
            "finish_reason": "stop",
        }
    ],
    "usage": {"prompt_tokens": 11, "completion_tokens": 7, "total_tokens": 18},
}


class _FakeStreamResponse:
    """模拟 urlopen 上下文管理器：按行产出 SSE bytes。"""

    def __init__(self, lines):
        self._lines = lines

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def __iter__(self):
        return iter(self._lines)


def _sse(chunks):
    lines = []
    for chunk in chunks:
        lines.append(("data: " + json.dumps(chunk, ensure_ascii=False) + "\n\n").encode("utf-8"))
    lines.append(b"data: [DONE]\n\n")
    return lines


def _patch_stream(monkeypatch, chunks) -> dict:
    captured: dict = {}

    def fake_open(target, timeout):
        captured["request"] = target
        captured["timeout"] = timeout
        return _FakeStreamResponse(_sse(chunks))

    monkeypatch.setattr(llm_service, "_llm_open", fake_open)
    return captured


# ============================ 成功路径 ============================

def test_chat_completion_success_creates_single_model_span(otel_env, monkeypatch):
    exporter = otel_env
    captured = _patch_request_json(monkeypatch, _CHAT_OK_PAYLOAD)

    out = llm_service.chat_completion(
        [{"role": "user", "content": "hi"}],
        model="req-model",
        base_url="https://fake.example/v1",
        api_key="sk-test-secret-1234567890",
        temperature=0.3,
        max_tokens=256,
        tools=[{"type": "function", "function": {"name": "read_file"}}],
    )

    # 返回结构与原实现一致
    assert out == {
        "content": "你好",
        "tool_calls": [],
        "message": {"role": "assistant", "content": "你好"},
        "model": "resp-model",
        "usage": {"prompt_tokens": 11, "completion_tokens": 7, "total_tokens": 18},
        "finish_reason": "stop",
    }
    assert captured["url"] == "https://fake.example/v1/chat/completions"
    assert captured["body"]["temperature"] == 0.3
    assert captured["body"]["max_tokens"] == 256

    spans = exporter.get_finished_spans()
    assert len(spans) == 1
    records = _records(exporter)
    rec = records[0]
    attrs = rec["attributes"]

    assert rec["name"] == "chat req-model"
    assert rec["kind"] == "CLIENT"
    assert rec["status"]["code"] == "OK"
    assert rec["parent_span_id"] == ""
    assert attrs["daybreak.status"] == "ok"
    assert attrs["daybreak.call.type"] == "model"
    assert _HEX32_RE.match(attrs["daybreak.call.id"])
    assert attrs["daybreak.call.target"] == "req-model"
    assert attrs["daybreak.depth"] == 0
    assert attrs["gen_ai.operation.name"] == "chat"
    assert attrs["gen_ai.system"] == "openai"
    assert attrs["gen_ai.request.model"] == "req-model"
    assert attrs["gen_ai.response.model"] == "resp-model"
    assert attrs["gen_ai.request.temperature"] == 0.3
    assert attrs["gen_ai.request.max_tokens"] == 256
    assert attrs["gen_ai.usage.input_tokens"] == 11
    assert attrs["gen_ai.usage.output_tokens"] == 7
    assert attrs["gen_ai.response.finish_reasons"] == ["stop"]
    assert attrs["daybreak.llm.round"] == 0
    assert attrs["daybreak.llm.attempt"] == 1
    assert attrs["daybreak.llm.stream"] is False
    assert attrs["daybreak.llm.protocol"] == "chat_completions"
    assert attrs["daybreak.llm.tools.count"] == 1
    assert attrs["daybreak.llm.tool_calls.count"] == 0
    assert attrs["daybreak.messages.count"] == 1
    assert attrs["daybreak.output.chars"] == 2
    assert attrs["daybreak.timestamp.start"].endswith("Z")
    assert attrs["daybreak.timestamp.end"].endswith("Z")
    assert attrs["daybreak.timestamp.start"] <= attrs["daybreak.timestamp.end"]
    assert rec["events"] == []

    # 输入摘要：≤512 JSON，含 round/attempt/stream/messages/tools/prompt_preview
    raw_summary = attrs["daybreak.input.summary"]
    assert len(raw_summary) <= 512
    summary = json.loads(raw_summary)
    assert summary["round"] == 0
    assert summary["attempt"] == 1
    assert summary["stream"] is False
    assert summary["messages"] == 1
    assert summary["tools"] == ["read_file"]
    assert summary["prompt_preview"] == "hi"

    # 输出摘要
    out_summary = json.loads(attrs["daybreak.output.summary"])
    assert len(attrs["daybreak.output.summary"]) <= 256
    assert out_summary["model"] == "resp-model"
    assert out_summary["finish_reason"] == "stop"
    assert out_summary["content_chars"] == 2
    assert out_summary["tool_calls"] == 0
    assert out_summary["usage"]["prompt_tokens"] == 11

    # 密钥不入 span
    dumped = json.dumps(rec, ensure_ascii=False, default=str)
    assert "sk-test-secret-1234567890" not in dumped
    _assert_valid(records)


def test_chat_completion_responses_protocol_creates_single_span(otel_env, monkeypatch):
    exporter = otel_env
    payload = {
        "model": "resp-model-r",
        "status": "completed",
        "output": [
            {
                "type": "message",
                "content": [{"type": "output_text", "text": "响应文本"}],
            }
        ],
        "usage": {"input_tokens": 9, "output_tokens": 4, "total_tokens": 13},
    }
    captured = _patch_request_json(monkeypatch, payload)

    out = llm_service.chat_completion(
        [{"role": "user", "content": "hi"}],
        model="req-model-r",
        base_url="https://fake.example/v1",
        api_key="sk-test-key",
        protocol="responses",
    )

    assert captured["url"] == "https://fake.example/v1/responses"
    assert out["content"] == "响应文本"
    assert out["model"] == "resp-model-r"
    assert out["finish_reason"] == "completed"
    assert out["usage"]["prompt_tokens"] == 9
    assert out["usage"]["completion_tokens"] == 4

    spans = exporter.get_finished_spans()
    assert len(spans) == 1
    records = _records(exporter)
    attrs = records[0]["attributes"]
    assert records[0]["name"] == "chat req-model-r"
    assert records[0]["kind"] == "CLIENT"
    assert records[0]["status"]["code"] == "OK"
    assert attrs["daybreak.llm.protocol"] == "responses"
    assert attrs["gen_ai.system"] == "openai"
    assert attrs["gen_ai.response.model"] == "resp-model-r"
    assert attrs["gen_ai.usage.input_tokens"] == 9
    assert attrs["gen_ai.usage.output_tokens"] == 4
    assert attrs["gen_ai.response.finish_reasons"] == ["completed"]
    _assert_valid(records)


def test_chat_completion_stream_success_creates_single_span(otel_env, monkeypatch):
    exporter = otel_env
    _patch_stream(monkeypatch, [
        {"model": "stream-resp-model",
         "choices": [{"delta": {"role": "assistant", "content": "你"}}]},
        {"choices": [{"delta": {"content": "好"}, "finish_reason": None}]},
        {"choices": [{"delta": {}, "finish_reason": "stop"}],
         "usage": {"prompt_tokens": 5, "completion_tokens": 2, "total_tokens": 7}},
    ])
    deltas: list[str] = []
    out = llm_service.chat_completion_stream(
        [{"role": "user", "content": "hi"}],
        on_delta=deltas.append,
        model="req-stream-model",
        base_url="https://fake.example/v1",
        api_key="sk-test-key",
    )

    assert deltas == ["你", "好"]
    assert out["content"] == "你好"
    assert out["message"]["content"] == "你好"
    assert out["model"] == "stream-resp-model"
    assert out["finish_reason"] == "stop"
    assert out["usage"]["total_tokens"] == 7
    assert out["tool_calls"] == []

    spans = exporter.get_finished_spans()
    assert len(spans) == 1
    records = _records(exporter)
    rec = records[0]
    attrs = rec["attributes"]
    assert rec["name"] == "chat req-stream-model"
    assert rec["kind"] == "CLIENT"
    assert rec["status"]["code"] == "OK"
    assert attrs["daybreak.status"] == "ok"
    assert attrs["daybreak.llm.stream"] is True
    assert attrs["daybreak.llm.round"] == 0
    assert attrs["daybreak.llm.attempt"] == 1
    assert attrs["gen_ai.request.model"] == "req-stream-model"
    assert attrs["gen_ai.response.model"] == "stream-resp-model"
    assert attrs["gen_ai.usage.input_tokens"] == 5
    assert attrs["gen_ai.usage.output_tokens"] == 2
    assert attrs["gen_ai.response.finish_reasons"] == ["stop"]
    assert json.loads(attrs["daybreak.input.summary"])["stream"] is True
    assert rec["events"] == []
    _assert_valid(records)


# ============================ 失败路径 ============================

def test_chat_completion_llm_error_marks_span_and_reraises(otel_env, monkeypatch):
    exporter = otel_env

    def fake_request_json(method, url, api_key, timeout, body=None):
        raise llm_service.LLMError(
            "LLM_HTTP_ERROR", "接口返回 HTTP 401：invalid key", http_status=401)

    monkeypatch.setattr(llm_service, "_request_json", fake_request_json)

    with pytest.raises(llm_service.LLMError) as ei:
        llm_service.chat_completion(
            [{"role": "user", "content": "hi"}],
            model="req-model",
            base_url="https://fake.example/v1",
            api_key="sk-test-key",
        )
    # 原异常与错误码原样保留
    assert ei.value.code == "LLM_HTTP_ERROR"
    assert ei.value.http_status == 401
    assert "HTTP 401" in ei.value.message

    spans = exporter.get_finished_spans()
    assert len(spans) == 1
    records = _records(exporter)
    rec = records[0]
    attrs = rec["attributes"]
    assert rec["status"]["code"] == "ERROR"
    assert attrs["daybreak.status"] == "error"
    assert attrs["error.type"] == "LLM_HTTP_ERROR"
    assert attrs["daybreak.error.code"] == "LLM_HTTP_ERROR"
    assert attrs["daybreak.llm.error_code"] == "LLM_HTTP_ERROR"
    assert "HTTP 401" in attrs["daybreak.error.message"]
    assert "HTTP 401" in rec["status"]["message"]

    exc_events = [ev for ev in rec["events"] if ev.get("name") == "exception"]
    assert len(exc_events) == 1
    ev_attrs = exc_events[0]["attributes"]
    assert ev_attrs["exception.type"] == "LLMError"
    assert "HTTP 401" in ev_attrs["exception.message"]
    assert ev_attrs["exception.stacktrace"]
    assert ev_attrs["daybreak.error.code"] == "LLM_HTTP_ERROR"
    assert ev_attrs["daybreak.error.message"] == attrs["daybreak.error.message"]
    _assert_valid(records)


def test_chat_completion_validation_error_is_recorded(otel_env, monkeypatch):
    exporter = otel_env
    _patch_request_json(monkeypatch, _CHAT_OK_PAYLOAD)

    with pytest.raises(llm_service.LLMError) as ei:
        llm_service.chat_completion(
            [], model="", base_url="https://fake.example/v1", api_key="sk-test-key")
    assert ei.value.code == "LLM_EMPTY_MESSAGES"

    records = _records(exporter)
    assert len(records) == 1
    rec = records[0]
    attrs = rec["attributes"]
    assert rec["name"] == "chat unknown"
    assert rec["status"]["code"] == "ERROR"
    assert attrs["daybreak.status"] == "error"
    assert attrs["error.type"] == "LLM_EMPTY_MESSAGES"
    assert attrs["daybreak.error.code"] == "LLM_EMPTY_MESSAGES"
    assert attrs["daybreak.llm.error_code"] == "LLM_EMPTY_MESSAGES"
    _assert_valid(records)


def test_chat_completion_unexpected_exception_marks_llm_call_failed(otel_env, monkeypatch):
    exporter = otel_env

    def fake_request_json(method, url, api_key, timeout, body=None):
        raise RuntimeError("boom unexpected")

    monkeypatch.setattr(llm_service, "_request_json", fake_request_json)

    with pytest.raises(RuntimeError) as ei:
        llm_service.chat_completion(
            [{"role": "user", "content": "hi"}],
            model="req-model",
            base_url="https://fake.example/v1",
            api_key="sk-test-key",
        )
    assert "boom unexpected" in str(ei.value)

    spans = exporter.get_finished_spans()
    assert len(spans) == 1
    records = _records(exporter)
    rec = records[0]
    attrs = rec["attributes"]
    assert rec["status"]["code"] == "ERROR"
    assert attrs["daybreak.status"] == "error"
    assert attrs["error.type"] == "LLM_CALL_FAILED"
    assert attrs["daybreak.error.code"] == "LLM_CALL_FAILED"
    assert "daybreak.llm.error_code" not in attrs
    exc_events = [ev for ev in rec["events"] if ev.get("name") == "exception"]
    assert len(exc_events) == 1
    assert exc_events[0]["attributes"]["exception.type"] == "RuntimeError"
    assert "boom unexpected" in exc_events[0]["attributes"]["exception.message"]
    _assert_valid(records)


# ============================ 脱敏 ============================

def test_chat_completion_masks_secrets_in_span(otel_env, monkeypatch):
    exporter = otel_env
    _patch_request_json(monkeypatch, _CHAT_OK_PAYLOAD)
    sk_secret = "sk-proj-SUPERSECRET1234567890"
    bearer_secret = "tok_ABCdef1234567890"
    extra_secret = "sk-another-secret-99999999"

    out = llm_service.chat_completion(
        [
            {
                "role": "user",
                "content": f"请用 {sk_secret} 和 Bearer {bearer_secret} 调用接口",
                "api_key": extra_secret,
            }
        ],
        model="req-model",
        base_url="https://fake.example/v1",
        api_key="sk-test-key",
    )
    assert out["content"] == "你好"

    records = _records(exporter)
    assert len(records) == 1
    dumped = json.dumps(records, ensure_ascii=False, default=str)
    assert sk_secret not in dumped
    assert bearer_secret not in dumped
    assert extra_secret not in dumped
    assert "Bearer tok" not in dumped
    # 摘要中的密钥已掩码
    summary = json.loads(records[0]["attributes"]["daybreak.input.summary"])
    assert "sk-proj-SUPERSECRET" not in summary["prompt_preview"]
    assert "tok_ABCdef" not in summary["prompt_preview"]
    _assert_valid(records)


# ============================ 抑制、降级与幂等 ============================

def test_suppress_llm_model_span_produces_no_span(otel_env, monkeypatch):
    exporter = otel_env
    _patch_request_json(monkeypatch, _CHAT_OK_PAYLOAD)
    msgs = [{"role": "user", "content": "hi"}]

    with otel_tracing.suppress_llm_model_span():
        out1 = llm_service.chat_completion(
            msgs, model="req-model", base_url="https://fake.example/v1",
            api_key="sk-test-key")
        with otel_tracing.suppress_llm_model_span():
            out2 = llm_service.chat_completion(
                msgs, model="req-model", base_url="https://fake.example/v1",
                api_key="sk-test-key")
    assert out1["content"] == "你好"
    assert out2["content"] == "你好"
    assert exporter.get_finished_spans() == ()

    # 退出抑制后再次直接调用产生恰好 1 个 span
    out3 = llm_service.chat_completion(
        msgs, model="req-model", base_url="https://fake.example/v1",
        api_key="sk-test-key")
    assert out3["content"] == "你好"
    assert len(exporter.get_finished_spans()) == 1


def test_disabled_tracing_degrades_without_span_or_error(otel_env, monkeypatch):
    exporter = otel_env
    otel_tracing.reset_tracing()
    assert not otel_tracing.is_tracing_enabled()
    _patch_request_json(monkeypatch, _CHAT_OK_PAYLOAD)

    out = llm_service.chat_completion(
        [{"role": "user", "content": "hi"}],
        model="req-model",
        base_url="https://fake.example/v1",
        api_key="sk-test-key",
    )
    assert out["content"] == "你好"
    assert exporter.get_finished_spans() == ()


def test_duplicate_configure_does_not_duplicate_export(otel_env, monkeypatch):
    exporter = otel_env
    _patch_request_json(monkeypatch, _CHAT_OK_PAYLOAD)

    # 未 reset 再次 configure：应幂等忽略，不重复挂载 processor
    extra = InMemorySpanExporter()
    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(extra))
    otel_tracing.configure_tracing(provider=provider, exporter=extra)

    llm_service.chat_completion(
        [{"role": "user", "content": "hi"}],
        model="req-model",
        base_url="https://fake.example/v1",
        api_key="sk-test-key",
    )
    assert len(exporter.get_finished_spans()) == 1
    assert extra.get_finished_spans() == ()
