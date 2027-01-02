"""tests/test_otel_tracing.py：run_agent 全链路 OTel 追踪集成测试。

覆盖 spec §7 场景 1–6 核心：
  1. 纯文本单轮：根 span + 模型 span 父子关系、属性完整与校验器通过；
  2. 多轮工具：模型 span / 工具 span 层级与属性；
  3. 工具错误矩阵：参数非法、未知工具、审批拒绝、钩子异常、执行异常、
     返回错误 dict、审批短路；
  4. 模型重试与失败：瞬态重试 attempt 独立 span、非瞬态失败、LLM_CANCELLED；
  5. 非 dict 响应 / 调用前取消 / 超时；
  6. fan-out 子 Agent：跨线程 Context 传播与真实嵌套 run_agent；
  7. 禁用 / 降级 / 重复配置不重复导出；
  8. 密钥脱敏。
"""
from __future__ import annotations

import json
import sys
import threading
import time
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from bridge import agent_service  # noqa: E402
from bridge import llm_service  # noqa: E402
from bridge import otel_tracing  # noqa: E402
from bridge import plugin_service  # noqa: E402
from bridge import subagent_service  # noqa: E402
from bridge import workflow_service as ws  # noqa: E402
from bridge.otel_trace_validator import validate_trace_records  # noqa: E402

try:
    from opentelemetry.sdk.trace import TracerProvider
    from opentelemetry.sdk.trace.export.in_memory_span_exporter import (
        InMemorySpanExporter,
    )
    _HAS_OTEL = True
except Exception:  # noqa: BLE001
    _HAS_OTEL = False

_REPO_ROOT = Path(__file__).resolve().parent.parent


# ============================ fixtures ============================

@pytest.fixture(autouse=True)
def _reset_tracing():
    otel_tracing.reset_tracing()
    yield
    otel_tracing.reset_tracing()


@pytest.fixture
def exporter(monkeypatch):
    if not _HAS_OTEL:
        pytest.skip("opentelemetry-sdk 不可用")
    # Windows 的 time.time_ns() 粒度约 1ms：注入 0.1ms 步进的单调假时钟，
    # 避免 ISO 毫秒截断与 SDK end_time 之间出现 >2ms 的时钟粒度抖动（非业务问题）
    import time as _time
    import opentelemetry.sdk.trace as _sdk_trace
    clock = {"ns": 1_800_000_000_000_000_000}

    def _fake_time_ns():
        clock["ns"] += 100_000
        return clock["ns"]

    monkeypatch.setattr(_time, "time_ns", _fake_time_ns)
    monkeypatch.setattr(_sdk_trace, "time_ns", _fake_time_ns)

    exp = InMemorySpanExporter()
    provider = TracerProvider()
    otel_tracing.reset_tracing()
    otel_tracing.configure_tracing(provider=provider, exporter=exp)
    assert otel_tracing.is_tracing_enabled() is True
    yield exp


@pytest.fixture
def subagent_root(tmp_path):
    subagent_service.set_root(tmp_path)
    yield tmp_path
    subagent_service.set_root(_REPO_ROOT)


@pytest.fixture
def iso_root(tmp_path):
    ws.set_root(tmp_path)
    yield tmp_path
    ws.set_root(_REPO_ROOT)


# ============================ helpers ============================

def _usage(prompt: int = 3, completion: int = 2) -> dict:
    return {"prompt_tokens": prompt, "completion_tokens": completion,
            "total_tokens": prompt + completion}


def _final_response(content: str = "完成", model: str = "fake-model",
                    prompt: int = 3, completion: int = 2) -> dict:
    return {"content": content, "tool_calls": [],
            "message": {"role": "assistant", "content": content},
            "model": model, "usage": _usage(prompt, completion),
            "finish_reason": "stop"}


def _tool_call(call_id: str, name: str, arguments) -> dict:
    args = (arguments if isinstance(arguments, str)
            else json.dumps(arguments, ensure_ascii=False))
    return {"id": call_id, "type": "function",
            "function": {"name": name, "arguments": args}}


def _tool_call_response(calls: list, model: str = "fake-model",
                        prompt: int = 4, completion: int = 2) -> dict:
    return {"content": "", "tool_calls": calls,
            "message": {"role": "assistant", "content": "", "tool_calls": calls},
            "model": model, "usage": _usage(prompt, completion),
            "finish_reason": "tool_calls"}


def _echo_manifest() -> dict:
    return {
        "schema_version": 1,
        "id": "demo",
        "name": "演示插件",
        "version": "1.0.0",
        "description": "",
        "author": "本地用户",
        "category": "示例",
        "icon": "",
        "icon_path": "",
        "runtime": "python",
        "python": {"entry": "main.py", "timeout": 10},
        "tools": [{
            "name": "echo",
            "label": "回声",
            "description": "原样返回输入文本",
            "timeout": 10,
            "inputs": [{"name": "text", "label": "文本", "type": "string",
                        "required": True, "description": "要回显的文本"}],
            "outputs": [{"name": "echo", "label": "回声", "type": "string"}],
        }],
    }


def _last_user(messages) -> str:
    for message in reversed(messages):
        if message.get("role") == "user":
            return str(message.get("content") or "")
    return ""


def _records(exp) -> list[dict]:
    return [otel_tracing.span_to_record(s) for s in exp.get_finished_spans()]


def _validate(records: list[dict]):
    result = validate_trace_records(records)
    assert result.errors == [], result.errors
    return result


def _by_type(records: list[dict], call_type: str) -> list[dict]:
    return [r for r in records
            if r["attributes"].get("daybreak.call.type") == call_type]


def _exception_events(rec: dict) -> list[dict]:
    return [ev for ev in (rec.get("events") or [])
            if isinstance(ev, dict) and ev.get("name") == "exception"]


def _assert_error_span(rec: dict, code: str, *, exc_type: str | None = None,
                       message_contains: str = "") -> None:
    attrs = rec["attributes"]
    assert attrs.get("daybreak.status") == "error"
    assert rec["status"]["code"] == "ERROR"
    assert attrs.get("error.type") == code
    assert attrs.get("daybreak.error.code") == code
    assert attrs.get("daybreak.error.message")
    events = _exception_events(rec)
    assert len(events) == 1
    ev_attrs = events[0]["attributes"]
    assert ev_attrs.get("exception.type") == (exc_type or code)
    assert ev_attrs.get("exception.message")
    assert isinstance(ev_attrs.get("exception.stacktrace"), str)
    assert ev_attrs.get("daybreak.error.code") == code
    assert ev_attrs.get("daybreak.error.message")
    if message_contains:
        assert message_contains in ev_attrs.get("exception.message", "")


def _assert_ok_span(rec: dict) -> None:
    assert rec["attributes"].get("daybreak.status") == "ok"
    assert rec["status"]["code"] == "OK"
    assert _exception_events(rec) == []


# ============================ 1. 纯文本单轮 ============================

def test_single_round_text_spans_and_attributes(exporter):
    def fake_chat(messages, **kwargs):
        return _final_response("你好世界", model="fake-model",
                               prompt=7, completion=5)

    out = agent_service.run_agent(
        {"prompt": "你好", "model": "test-model", "max_steps": 5,
         "base_url": "https://fake/v1", "api_key": "sk-test-key-123456"},
        chat_fn=fake_chat,
    )
    assert out["content"] == "你好世界"
    records = _records(exporter)
    _validate(records)
    assert len(records) == 2

    roots = [r for r in records if r["parent_span_id"] == ""]
    assert len(roots) == 1
    root = roots[0]
    assert root["name"] == "invoke_agent agent"
    assert root["kind"] == "INTERNAL"
    _assert_ok_span(root)
    r_attrs = root["attributes"]
    assert r_attrs["daybreak.call.type"] == "agent"
    assert r_attrs["daybreak.call.target"] == "agent"
    assert len(r_attrs["daybreak.call.id"]) == 32
    assert r_attrs["daybreak.input.summary"]
    assert "你好" in r_attrs["daybreak.input.summary"]
    assert r_attrs["daybreak.depth"] == 0
    assert r_attrs["gen_ai.operation.name"] == "invoke_agent"
    assert r_attrs["gen_ai.request.model"] == "test-model"
    assert r_attrs["daybreak.agent.rounds"] == 1
    assert r_attrs["daybreak.agent.run_key"]
    assert r_attrs["daybreak.agent.max_steps"] == 5
    assert r_attrs["daybreak.agent.tools.count"] == 0
    assert r_attrs["daybreak.agent.steps.count"] == 1
    assert r_attrs["daybreak.agent.tool_calls.count"] == 0
    assert r_attrs["daybreak.agent.tool_errors.count"] == 0
    assert r_attrs["daybreak.agent.truncated"] is False
    assert r_attrs["gen_ai.usage.input_tokens"] == 7
    assert r_attrs["gen_ai.usage.output_tokens"] == 5
    assert r_attrs["daybreak.timestamp.start"].endswith("Z")
    assert r_attrs["daybreak.timestamp.end"].endswith("Z")

    models = _by_type(records, "model")
    assert len(models) == 1
    model = models[0]
    assert model["name"] == "chat test-model"
    assert model["kind"] == "CLIENT"
    assert model["trace_id"] == root["trace_id"]
    assert model["parent_span_id"] == root["span_id"]
    _assert_ok_span(model)
    m_attrs = model["attributes"]
    assert m_attrs["daybreak.call.type"] == "model"
    assert m_attrs["daybreak.call.target"] == "test-model"
    assert m_attrs["daybreak.call.id"] != r_attrs["daybreak.call.id"]
    assert m_attrs["gen_ai.operation.name"] == "chat"
    assert m_attrs["gen_ai.system"] == "openai"
    assert m_attrs["gen_ai.request.model"] == "test-model"
    assert m_attrs["gen_ai.response.model"] == "fake-model"
    assert m_attrs["gen_ai.usage.input_tokens"] == 7
    assert m_attrs["gen_ai.usage.output_tokens"] == 5
    assert m_attrs["gen_ai.response.finish_reasons"] == ["stop"]
    assert m_attrs["daybreak.llm.protocol"] == "chat_completions"
    assert m_attrs["daybreak.llm.stream"] is False
    assert m_attrs["daybreak.llm.round"] == 1
    assert m_attrs["daybreak.llm.attempt"] == 1
    assert m_attrs["daybreak.llm.tool_calls.count"] == 0
    assert m_attrs["daybreak.output.chars"] == len("你好世界")
    assert "fake-model" in m_attrs["daybreak.output.summary"]
    assert "stop" in m_attrs["daybreak.output.summary"]
    input_summary = json.loads(m_attrs["daybreak.input.summary"])
    assert input_summary["round"] == 1
    assert input_summary["attempt"] == 1
    assert input_summary["model"] == "test-model"
    assert input_summary["stream"] is False
    assert input_summary["messages"] == 1
    assert input_summary["roles"] == ["user"]


def test_root_span_backfills_run_key_and_clamped_max_steps(exporter):
    def fake_chat(messages, **kwargs):
        return _final_response("完成")

    out = agent_service.run_agent(
        {"prompt": "回填根属性", "model": "m", "max_steps": 0,
         "base_url": "https://fake/v1", "api_key": "sk"},
        chat_fn=fake_chat,
    )
    assert out["content"] == "完成"
    records = _records(exporter)
    _validate(records)
    root = [r for r in records if r["parent_span_id"] == ""][0]
    _assert_ok_span(root)
    attrs = root["attributes"]
    assert attrs["daybreak.agent.run_key"]
    assert attrs["daybreak.agent.max_steps"] == 1
    assert attrs["daybreak.agent.tools.count"] == 0


# ============================ 2. 多轮工具 ============================

def test_multi_round_tool_spans_hierarchy(exporter, monkeypatch):
    monkeypatch.setattr(plugin_service, "get_plugin",
                        lambda plugin_id: _echo_manifest())
    rounds = {"n": 0}
    tool_name_seen = {"name": ""}

    def fake_chat(messages, **kwargs):
        rounds["n"] += 1
        if rounds["n"] == 1:
            tool_name = kwargs["tools"][0]["function"]["name"]
            tool_name_seen["name"] = tool_name
            return _tool_call_response([
                _tool_call("call_1", tool_name, {"text": "第一"}),
                _tool_call("call_2", tool_name, {"text": "第二"}),
            ])
        return _final_response("完成")

    def runner(name, args, timeout):
        return {"echo": args.get("text")}

    out = agent_service.run_agent(
        {"prompt": "调用两次工具", "tools": ["plugin:demo:echo"],
         "model": "test-model", "base_url": "https://fake/v1",
         "api_key": "sk-test"},
        chat_fn=fake_chat, tool_runner=runner,
    )
    assert out["content"] == "完成"
    records = _records(exporter)
    _validate(records)
    assert len(records) == 5  # 根 + 2 模型 + 2 工具

    root = [r for r in records if r["parent_span_id"] == ""][0]
    _assert_ok_span(root)
    r_attrs = root["attributes"]
    assert r_attrs["daybreak.agent.rounds"] == 2
    assert r_attrs["daybreak.agent.run_key"]
    assert r_attrs["daybreak.agent.max_steps"] == 20
    assert r_attrs["daybreak.agent.tools.count"] == 1
    assert r_attrs["daybreak.agent.steps.count"] == 4  # model + tool + tool + model
    assert r_attrs["daybreak.agent.tool_calls.count"] == 2
    assert r_attrs["daybreak.agent.tool_errors.count"] == 0

    models = _by_type(records, "model")
    assert len(models) == 2
    m_round1 = next(m for m in models
                    if m["attributes"]["daybreak.llm.round"] == 1)
    m_round2 = next(m for m in models
                    if m["attributes"]["daybreak.llm.round"] == 2)
    for m in (m_round1, m_round2):
        assert m["parent_span_id"] == root["span_id"]
        assert m["trace_id"] == root["trace_id"]
        _assert_ok_span(m)
    assert m_round1["attributes"]["daybreak.llm.attempt"] == 1
    assert m_round2["attributes"]["daybreak.llm.attempt"] == 1
    assert m_round1["attributes"]["daybreak.llm.tool_calls.count"] == 2
    assert m_round1["attributes"]["daybreak.llm.tool_names"] == [
        tool_name_seen["name"], tool_name_seen["name"]]
    assert m_round2["attributes"]["daybreak.llm.tool_calls.count"] == 0

    tools = _by_type(records, "tool")
    assert len(tools) == 2
    for tool in tools:
        assert tool["parent_span_id"] == m_round1["span_id"]
        assert tool["trace_id"] == root["trace_id"]
        _assert_ok_span(tool)
        t_attrs = tool["attributes"]
        assert tool["name"] == f"execute_tool {tool_name_seen['name']}"
        assert t_attrs["gen_ai.operation.name"] == "execute_tool"
        assert t_attrs["gen_ai.tool.name"] == tool_name_seen["name"]
        assert t_attrs["gen_ai.tool.type"] == "function"
        assert t_attrs["gen_ai.tool.call.id"] in ("call_1", "call_2")
        assert t_attrs["daybreak.tool.kind"] == "plugin"
        assert t_attrs["daybreak.tool.round"] == 1
        assert t_attrs["daybreak.tool.approval"] == "not_required"
        assert t_attrs["daybreak.tool.short_circuited"] is False
        assert t_attrs["daybreak.depth"] == 0
        assert t_attrs["daybreak.output.chars"] > 0
        assert t_attrs["daybreak.output.summary"]
        assert t_attrs["daybreak.timestamp.start"].endswith("Z")
        assert t_attrs["daybreak.timestamp.end"].endswith("Z")
        assert json.loads(t_attrs["daybreak.input.summary"]) in (
            {"text": "第一"}, {"text": "第二"})
    assert {t["attributes"]["gen_ai.tool.call.id"] for t in tools} == {
        "call_1", "call_2"}


# ============================ 3. 工具错误矩阵 ============================

def test_tool_argument_invalid_span_error(exporter, monkeypatch):
    monkeypatch.setattr(plugin_service, "get_plugin",
                        lambda plugin_id: _echo_manifest())
    rounds = {"n": 0}

    def fake_chat(messages, **kwargs):
        rounds["n"] += 1
        if rounds["n"] == 1:
            tool_name = kwargs["tools"][0]["function"]["name"]
            return _tool_call_response([
                _tool_call("c_bad", tool_name, "{not-json")])
        return _final_response("已恢复")

    out = agent_service.run_agent(
        {"prompt": "参数非法", "tools": ["plugin:demo:echo"],
         "model": "m", "base_url": "https://fake/v1", "api_key": "sk"},
        chat_fn=fake_chat,
        tool_runner=lambda *a: {"echo": "should-not-run"},
    )
    assert out["content"] == "已恢复"
    records = _records(exporter)
    _validate(records)
    root = [r for r in records if r["parent_span_id"] == ""][0]
    _assert_ok_span(root)
    assert root["attributes"]["daybreak.agent.tool_calls.count"] == 1
    assert root["attributes"]["daybreak.agent.tool_errors.count"] == 1
    tools = _by_type(records, "tool")
    assert len(tools) == 1
    tool = tools[0]
    assert tool["parent_span_id"] == _by_type(records, "model")[0]["span_id"]
    _assert_error_span(tool, "TOOL_ARGUMENT_INVALID",
                       message_contains="工具参数不是合法 JSON")
    attrs = tool["attributes"]
    assert attrs["daybreak.tool.round"] == 1
    assert attrs["daybreak.tool.kind"] == "plugin"
    assert attrs["daybreak.output.chars"] > 0
    assert attrs["daybreak.output.summary"]


def test_unknown_tool_span_error(exporter, monkeypatch):
    monkeypatch.setattr(plugin_service, "get_plugin",
                        lambda plugin_id: _echo_manifest())
    rounds = {"n": 0}

    def fake_chat(messages, **kwargs):
        rounds["n"] += 1
        if rounds["n"] == 1:
            return _tool_call_response([
                _tool_call("c_unknown", "ghost_tool", {})])
        return _final_response("已恢复")

    out = agent_service.run_agent(
        {"prompt": "未知工具", "tools": ["plugin:demo:echo"],
         "model": "m", "base_url": "https://fake/v1", "api_key": "sk"},
        chat_fn=fake_chat,
    )
    assert out["content"] == "已恢复"
    records = _records(exporter)
    _validate(records)
    root = [r for r in records if r["parent_span_id"] == ""][0]
    _assert_ok_span(root)
    assert root["attributes"]["daybreak.agent.tool_errors.count"] == 1
    tools = _by_type(records, "tool")
    assert len(tools) == 1
    tool = tools[0]
    _assert_error_span(tool, "TOOL_NOT_FOUND", message_contains="未知工具：ghost_tool")
    assert tool["attributes"]["daybreak.tool.kind"] == "unknown"
    assert tool["attributes"]["gen_ai.tool.name"] == "ghost_tool"
    assert tool["attributes"]["gen_ai.tool.call.id"] == "c_unknown"
    assert tool["attributes"]["daybreak.output.summary"]


def test_before_tool_denied_span_error(exporter, monkeypatch):
    monkeypatch.setattr(plugin_service, "get_plugin",
                        lambda plugin_id: _echo_manifest())
    rounds = {"n": 0}
    executed: list = []

    def fake_chat(messages, **kwargs):
        rounds["n"] += 1
        if rounds["n"] == 1:
            tool_name = kwargs["tools"][0]["function"]["name"]
            return _tool_call_response([
                _tool_call("c_deny", tool_name, {"text": "hi"})])
        return _final_response("已拒绝")

    out = agent_service.run_agent(
        {"prompt": "拒绝", "tools": ["plugin:demo:echo"],
         "model": "m", "base_url": "https://fake/v1", "api_key": "sk"},
        chat_fn=fake_chat,
        tool_runner=lambda *a: executed.append(a) or {"ok": True},
        before_tool=lambda entry, name, args: {
            "approved": False, "reason": "用户拒绝执行该操作；不要重试。"},
    )
    assert out["content"] == "已拒绝"
    assert executed == []
    records = _records(exporter)
    _validate(records)
    root = [r for r in records if r["parent_span_id"] == ""][0]
    _assert_ok_span(root)
    assert root["attributes"]["daybreak.agent.tool_errors.count"] == 1
    tools = _by_type(records, "tool")
    assert len(tools) == 1
    tool = tools[0]
    _assert_error_span(tool, "TOOL_APPROVAL_DENIED",
                       message_contains="用户拒绝执行该操作")
    attrs = tool["attributes"]
    assert attrs["daybreak.tool.denied"] is True
    assert attrs["daybreak.tool.approval"] == "denied"
    assert attrs["daybreak.output.summary"]
    assert attrs["daybreak.output.chars"] > 0


def test_before_tool_hook_exception_marks_tool_and_root_error(
        exporter, monkeypatch):
    monkeypatch.setattr(plugin_service, "get_plugin",
                        lambda plugin_id: _echo_manifest())

    def fake_chat(messages, **kwargs):
        tool_name = kwargs["tools"][0]["function"]["name"]
        return _tool_call_response([
            _tool_call("c_hook", tool_name, {"text": "hi"})])

    def before_tool(entry, name, args):
        raise ValueError("审批钩子炸了")

    with pytest.raises(ValueError, match="审批钩子炸了"):
        agent_service.run_agent(
            {"prompt": "钩子异常", "tools": ["plugin:demo:echo"],
             "model": "m", "base_url": "https://fake/v1", "api_key": "sk"},
            chat_fn=fake_chat, before_tool=before_tool,
        )
    records = _records(exporter)
    _validate(records)
    roots = [r for r in records if r["parent_span_id"] == ""]
    assert len(roots) == 1
    _assert_error_span(roots[0], "NODE_AGENT_FAILED", exc_type="ValueError",
                       message_contains="审批钩子炸了")
    tools = _by_type(records, "tool")
    assert len(tools) == 1
    tool = tools[0]
    _assert_error_span(tool, "TOOL_APPROVAL_HOOK_ERROR", exc_type="ValueError",
                       message_contains="审批钩子炸了")
    # 真实异常带堆栈
    assert _exception_events(tool)[0]["attributes"]["exception.stacktrace"]
    assert len(_by_type(records, "model")) == 1


def test_tool_execution_exception_recoverable(exporter, monkeypatch):
    monkeypatch.setattr(plugin_service, "get_plugin",
                        lambda plugin_id: _echo_manifest())
    rounds = {"n": 0}

    def fake_chat(messages, **kwargs):
        rounds["n"] += 1
        if rounds["n"] == 1:
            tool_name = kwargs["tools"][0]["function"]["name"]
            return _tool_call_response([
                _tool_call("c_exec", tool_name, {"text": "hi"})])
        return _final_response("已恢复")

    def runner(name, args, timeout):
        raise RuntimeError("工具炸了")

    out = agent_service.run_agent(
        {"prompt": "执行异常", "tools": ["plugin:demo:echo"],
         "model": "m", "base_url": "https://fake/v1", "api_key": "sk"},
        chat_fn=fake_chat, tool_runner=runner,
    )
    assert out["content"] == "已恢复"
    records = _records(exporter)
    _validate(records)
    root = [r for r in records if r["parent_span_id"] == ""][0]
    _assert_ok_span(root)
    assert root["attributes"]["daybreak.agent.tool_errors.count"] == 1
    tools = _by_type(records, "tool")
    assert len(tools) == 1
    tool = tools[0]
    _assert_error_span(tool, "TOOL_EXECUTION_FAILED", exc_type="RuntimeError",
                       message_contains="工具炸了")
    assert _exception_events(tool)[0]["attributes"]["exception.stacktrace"]
    assert tool["attributes"]["daybreak.output.summary"]
    # 错误 observation 仍回传模型
    assert "工具炸了" in out["steps"][1]["error"]


def test_tool_returns_error_dict_marks_error(exporter, monkeypatch):
    monkeypatch.setattr(plugin_service, "get_plugin",
                        lambda plugin_id: _echo_manifest())
    rounds = {"n": 0}

    def fake_chat(messages, **kwargs):
        rounds["n"] += 1
        if rounds["n"] == 1:
            tool_name = kwargs["tools"][0]["function"]["name"]
            return _tool_call_response([
                _tool_call("c_err1", tool_name, {"text": "a"}),
                _tool_call("c_err2", tool_name, {"text": "b"}),
            ])
        return _final_response("已恢复")

    def runner(name, args, timeout):
        if args.get("text") == "a":
            return {"ok": False, "error": "boom"}
        return {"error": "bad request", "code": "E_CUSTOM"}

    out = agent_service.run_agent(
        {"prompt": "返回错误 dict", "tools": ["plugin:demo:echo"],
         "model": "m", "base_url": "https://fake/v1", "api_key": "sk"},
        chat_fn=fake_chat, tool_runner=runner,
    )
    assert out["content"] == "已恢复"
    records = _records(exporter)
    _validate(records)
    root = [r for r in records if r["parent_span_id"] == ""][0]
    _assert_ok_span(root)
    assert root["attributes"]["daybreak.agent.tool_calls.count"] == 2
    assert root["attributes"]["daybreak.agent.tool_errors.count"] == 2
    tools = {t["attributes"]["gen_ai.tool.call.id"]: t
             for t in _by_type(records, "tool")}
    assert set(tools) == {"c_err1", "c_err2"}
    _assert_error_span(tools["c_err1"], "TOOL_RETURNED_ERROR",
                       message_contains="boom")
    _assert_error_span(tools["c_err2"], "E_CUSTOM",
                       message_contains="bad request")
    for tool in tools.values():
        assert tool["attributes"]["daybreak.output.summary"]
        assert tool["attributes"]["daybreak.output.chars"] > 0


def test_before_tool_short_circuit_span_ok(exporter, monkeypatch):
    monkeypatch.setattr(plugin_service, "get_plugin",
                        lambda plugin_id: _echo_manifest())
    rounds = {"n": 0}
    executed: list = []

    def fake_chat(messages, **kwargs):
        rounds["n"] += 1
        if rounds["n"] == 1:
            tool_name = kwargs["tools"][0]["function"]["name"]
            return _tool_call_response([
                _tool_call("c_short", tool_name, {"text": "hi"})])
        return _final_response("完成")

    out = agent_service.run_agent(
        {"prompt": "短路", "tools": ["plugin:demo:echo"],
         "model": "m", "base_url": "https://fake/v1", "api_key": "sk"},
        chat_fn=fake_chat,
        tool_runner=lambda *a: executed.append(a) or {"ok": True},
        before_tool=lambda entry, name, args: {"tool_result": {"answer": "ok"}},
    )
    assert out["content"] == "完成"
    assert executed == []
    records = _records(exporter)
    _validate(records)
    root = [r for r in records if r["parent_span_id"] == ""][0]
    _assert_ok_span(root)
    assert root["attributes"]["daybreak.agent.tool_errors.count"] == 0
    tools = _by_type(records, "tool")
    assert len(tools) == 1
    tool = tools[0]
    _assert_ok_span(tool)
    attrs = tool["attributes"]
    assert attrs["daybreak.tool.short_circuited"] is True
    assert attrs["daybreak.tool.approval"] == "short_circuited"
    assert attrs["daybreak.output.chars"] > 0
    assert "ok" in attrs["daybreak.output.summary"]
    assert _exception_events(tool) == []


def test_before_tool_approved_sets_approval_attr(exporter, monkeypatch):
    monkeypatch.setattr(plugin_service, "get_plugin",
                        lambda plugin_id: _echo_manifest())
    rounds = {"n": 0}

    def fake_chat(messages, **kwargs):
        rounds["n"] += 1
        if rounds["n"] == 1:
            tool_name = kwargs["tools"][0]["function"]["name"]
            return _tool_call_response([
                _tool_call("c_ok", tool_name, {"text": "hi"})])
        return _final_response("完成")

    out = agent_service.run_agent(
        {"prompt": "审批通过", "tools": ["plugin:demo:echo"],
         "model": "m", "base_url": "https://fake/v1", "api_key": "sk"},
        chat_fn=fake_chat,
        tool_runner=lambda name, args, timeout: {"echo": args.get("text")},
        before_tool=lambda entry, name, args: {"approved": True},
    )
    assert out["content"] == "完成"
    records = _records(exporter)
    _validate(records)
    tool = _by_type(records, "tool")[0]
    _assert_ok_span(tool)
    assert tool["attributes"]["daybreak.tool.approval"] == "approved"


# ============================ 4. 模型重试与失败 ============================

def test_model_retry_attempt_spans_and_tool_parent(exporter, monkeypatch):
    monkeypatch.setattr(agent_service, "_LLM_RETRY_WAITS", (0.01, 0.01, 0.01))
    monkeypatch.setattr(plugin_service, "get_plugin",
                        lambda plugin_id: _echo_manifest())
    calls = {"n": 0}

    def fake_chat(messages, **kwargs):
        calls["n"] += 1
        if calls["n"] == 1:
            raise llm_service.LLMError("LLM_NETWORK_ERROR", "断连")
        if calls["n"] == 2:
            tool_name = kwargs["tools"][0]["function"]["name"]
            return _tool_call_response([
                _tool_call("c_after_retry", tool_name, {"text": "hi"})])
        return _final_response("完成")

    events: list = []
    out = agent_service.run_agent(
        {"prompt": "重试", "tools": ["plugin:demo:echo"],
         "model": "test-model", "base_url": "https://fake/v1",
         "api_key": "sk", "timeout": 60.0},
        chat_fn=fake_chat,
        tool_runner=lambda name, args, timeout: {"echo": args.get("text")},
        event_fn=events.append,
    )
    assert out["content"] == "完成"
    assert calls["n"] == 3
    assert len([e for e in events if e.get("event") == "model_retry"]) == 1
    records = _records(exporter)
    _validate(records)
    root = [r for r in records if r["parent_span_id"] == ""][0]
    _assert_ok_span(root)
    assert root["attributes"]["daybreak.agent.rounds"] == 2
    assert root["attributes"]["daybreak.agent.tool_calls.count"] == 1
    assert root["attributes"]["daybreak.agent.tool_errors.count"] == 0

    models = _by_type(records, "model")
    # 实际 span：根(1) + 模型(3: round1 attempt1/2 + round2 attempt1) + 工具(1) = 5
    assert len(records) == 5
    assert len(models) == 3
    round1 = sorted(
        [m for m in models if m["attributes"]["daybreak.llm.round"] == 1],
        key=lambda m: m["attributes"]["daybreak.llm.attempt"])
    assert [m["attributes"]["daybreak.llm.attempt"] for m in round1] == [1, 2]
    attempt1, attempt2 = round1
    assert attempt1["parent_span_id"] == root["span_id"]
    assert attempt2["parent_span_id"] == root["span_id"]
    assert attempt1["attributes"]["daybreak.call.id"] != \
        attempt2["attributes"]["daybreak.call.id"]
    _assert_error_span(attempt1, "LLM_NETWORK_ERROR", exc_type="LLMError",
                       message_contains="断连")
    a1 = attempt1["attributes"]
    assert a1["daybreak.llm.error_code"] == "LLM_NETWORK_ERROR"
    assert a1["daybreak.llm.retryable"] is True
    assert a1["gen_ai.operation.name"] == "chat"
    _assert_ok_span(attempt2)
    assert attempt2["attributes"].get("daybreak.llm.error_code") is None
    assert attempt2["attributes"]["daybreak.llm.tool_calls.count"] == 1

    round2 = [m for m in models
              if m["attributes"]["daybreak.llm.round"] == 2]
    assert len(round2) == 1
    assert round2[0]["parent_span_id"] == root["span_id"]
    _assert_ok_span(round2[0])

    tools = _by_type(records, "tool")
    assert len(tools) == 1
    tool = tools[0]
    assert tool["parent_span_id"] == attempt2["span_id"]
    assert tool["parent_span_id"] != attempt1["span_id"]
    assert tool["attributes"]["daybreak.tool.round"] == 1
    _assert_ok_span(tool)
    # 失败 attempt 下无任何子 span
    children_of_attempt1 = [r for r in records
                            if r["parent_span_id"] == attempt1["span_id"]]
    assert children_of_attempt1 == []


def test_model_http_401_final_failure(exporter):
    def fake_chat(messages, **kwargs):
        raise llm_service.LLMError("LLM_HTTP_ERROR", "接口返回 HTTP 401：未授权",
                                   http_status=401)

    with pytest.raises(agent_service.AgentError) as exc:
        agent_service.run_agent(
            {"prompt": "鉴权失败", "model": "m",
             "base_url": "https://fake/v1", "api_key": "sk"},
            chat_fn=fake_chat,
        )
    assert exc.value.code == "LLM_HTTP_ERROR"
    records = _records(exporter)
    _validate(records)
    assert len(records) == 2  # 根 + 1 模型
    root = [r for r in records if r["parent_span_id"] == ""][0]
    _assert_error_span(root, "LLM_HTTP_ERROR", exc_type="AgentError",
                       message_contains="HTTP 401")
    models = _by_type(records, "model")
    assert len(models) == 1
    model = models[0]
    assert model["parent_span_id"] == root["span_id"]
    _assert_error_span(model, "LLM_HTTP_ERROR", exc_type="LLMError",
                       message_contains="HTTP 401")
    assert model["attributes"]["daybreak.llm.error_code"] == "LLM_HTTP_ERROR"
    assert model["attributes"]["daybreak.llm.retryable"] is False
    assert _by_type(records, "tool") == []


def test_model_cancelled_maps_root_to_node_cancelled(exporter):
    def fake_chat(messages, **kwargs):
        raise llm_service.LLMError("LLM_CANCELLED", "用户已取消")

    with pytest.raises(agent_service.AgentError) as exc:
        agent_service.run_agent(
            {"prompt": "取消", "model": "m",
             "base_url": "https://fake/v1", "api_key": "sk"},
            chat_fn=fake_chat,
        )
    assert exc.value.code == "NODE_CANCELLED"
    records = _records(exporter)
    _validate(records)
    assert len(records) == 2
    root = [r for r in records if r["parent_span_id"] == ""][0]
    _assert_error_span(root, "NODE_CANCELLED", exc_type="AgentError")
    model = _by_type(records, "model")[0]
    assert model["parent_span_id"] == root["span_id"]
    _assert_error_span(model, "LLM_CANCELLED", exc_type="LLMError",
                       message_contains="用户已取消")
    assert model["attributes"]["daybreak.llm.error_code"] == "LLM_CANCELLED"
    assert _by_type(records, "tool") == []


# ============================ 5. 非 dict / 取消 / 超时 ============================

def test_non_dict_response_model_span_error(exporter):
    def fake_chat(messages, **kwargs):
        return "oops"

    with pytest.raises(agent_service.AgentError) as exc:
        agent_service.run_agent(
            {"prompt": "非 dict", "model": "m",
             "base_url": "https://fake/v1", "api_key": "sk"},
            chat_fn=fake_chat,
        )
    assert exc.value.code == "NODE_AGENT_FAILED"
    assert exc.value.message == "模型返回格式异常"
    records = _records(exporter)
    _validate(records)
    assert len(records) == 2
    root = [r for r in records if r["parent_span_id"] == ""][0]
    _assert_error_span(root, "NODE_AGENT_FAILED", exc_type="AgentError",
                       message_contains="模型返回格式异常")
    models = _by_type(records, "model")
    assert len(models) == 1
    model = models[0]
    assert model["parent_span_id"] == root["span_id"]
    _assert_error_span(model, "NODE_AGENT_FAILED",
                       exc_type="NODE_AGENT_FAILED",
                       message_contains="模型返回格式异常")
    assert model["attributes"]["gen_ai.operation.name"] == "chat"
    assert _by_type(records, "tool") == []


def test_cancel_before_model_creates_no_model_span(exporter):
    cancel_event = threading.Event()
    cancel_event.set()
    calls = {"n": 0}

    def fake_chat(messages, **kwargs):
        calls["n"] += 1
        return _final_response("不应调用")

    with pytest.raises(agent_service.AgentError) as exc:
        agent_service.run_agent(
            {"prompt": "取消", "model": "m",
             "base_url": "https://fake/v1", "api_key": "sk"},
            chat_fn=fake_chat, cancel_event=cancel_event,
        )
    assert exc.value.code == "NODE_CANCELLED"
    assert calls["n"] == 0
    records = _records(exporter)
    _validate(records)
    assert len(records) == 1  # 仅根 span，无模型 span
    root = records[0]
    _assert_error_span(root, "NODE_CANCELLED", exc_type="AgentError")
    assert root["parent_span_id"] == ""
    assert _by_type(records, "model") == []


def test_timeout_root_error_and_span_hierarchy(exporter, monkeypatch):
    monkeypatch.setattr(plugin_service, "get_plugin",
                        lambda plugin_id: _echo_manifest())

    def slow_chat(messages, **kwargs):
        # timeout 最小被钳制为 1.0s，睡 1.05s 保证后续剩余时间检查必然超时
        time.sleep(1.05)
        tool_name = kwargs["tools"][0]["function"]["name"]
        return _tool_call_response([_tool_call("c_slow", tool_name, {})])

    with pytest.raises(agent_service.AgentError) as exc:
        agent_service.run_agent(
            {"prompt": "超时", "tools": ["plugin:demo:echo"],
             "model": "m", "base_url": "https://fake/v1", "api_key": "sk"},
            chat_fn=slow_chat, timeout=1.0,
            tool_runner=lambda name, args, timeout: {"ok": True},
        )
    assert exc.value.code == "NODE_TIMEOUT"
    records = _records(exporter)
    _validate(records)
    roots = [r for r in records if r["parent_span_id"] == ""]
    assert len(roots) == 1
    _assert_error_span(roots[0], "NODE_TIMEOUT", exc_type="AgentError",
                       message_contains="超时")
    models = _by_type(records, "model")
    assert len(models) == 1
    _assert_ok_span(models[0])
    tools = _by_type(records, "tool")
    # 工具 span 在剩余时间检查前已创建，超时落在该工具 span 上
    assert len(tools) == 1
    assert tools[0]["parent_span_id"] == models[0]["span_id"]
    _assert_error_span(tools[0], "NODE_TIMEOUT", exc_type="AgentError")


# ============================ 6. fan-out 子 Agent 嵌套 ============================

def test_fanout_subagent_nested_trace(exporter, subagent_root, iso_root):
    subagent_service.save_subagent({
        "id": "a", "name": "A", "max_steps": 3,
        "tools_mode": "custom", "tools": ["builtin:list_files"],
    })
    subagent_service.save_subagent({
        "id": "b", "name": "B", "max_steps": 3,
        "tools_mode": "custom", "tools": ["builtin:list_files"],
    })
    lock = threading.Lock()
    barrier = threading.Barrier(2)
    seen_first: set[str] = set()
    parent_calls = {"n": 0}

    def fake_chat(messages, **kwargs):
        user = _last_user(messages)
        if user in ("任务A", "任务B"):
            with lock:
                first = user not in seen_first
                seen_first.add(user)
            if first:
                # 两个 worker 必须并发进入模型调用，验证跨线程 Context 传播
                barrier.wait(timeout=5)
            tool_msgs = [m for m in messages if m.get("role") == "tool"]
            if user == "任务A" and not tool_msgs:
                tool_name = kwargs["tools"][0]["function"]["name"]
                return _tool_call_response(
                    [_tool_call("child_a_tool", tool_name, {})],
                    model="child-model")
            return _final_response(f"子结果-{user}", model="child-model")
        parent_calls["n"] += 1
        if parent_calls["n"] == 1:
            return _tool_call_response([
                _tool_call("c_a", "subagent_a", {"task": "任务A"}),
                _tool_call("c_b", "subagent_b", {"task": "任务B"}),
            ], model="parent-model")
        return _final_response("父汇总", model="parent-model")

    out = agent_service.run_agent(
        {"prompt": "并发任务", "tools": ["subagent:a", "subagent:b"],
         "max_steps": 3, "model": "parent-model",
         "base_url": "https://fake/v1", "api_key": "sk"},
        chat_fn=fake_chat,
    )
    assert out["content"] == "父汇总"
    records = _records(exporter)
    _validate(records)

    # 1 根 + 父 2 模型 + 2 子 Agent 工具 + 子 A(1 根 + 2 模型 + 1 工具)
    # + 子 B(1 根 + 1 模型) = 11
    assert len(records) == 11
    assert len({r["span_id"] for r in records}) == len(records)
    assert len({r["attributes"]["daybreak.call.id"] for r in records}) == len(records)
    assert len({r["trace_id"] for r in records}) == 1

    roots = [r for r in records if r["parent_span_id"] == ""]
    assert len(roots) == 1
    root = roots[0]
    _assert_ok_span(root)
    assert root["attributes"]["daybreak.depth"] == 0
    assert root["attributes"]["daybreak.agent.rounds"] == 2
    assert root["attributes"]["daybreak.agent.tool_calls.count"] == 2
    assert root["attributes"]["daybreak.agent.tool_errors.count"] == 0

    # 父模型 span
    parent_models = [m for m in _by_type(records, "model")
                     if m["parent_span_id"] == root["span_id"]]
    assert len(parent_models) == 2
    p_model_r1 = next(m for m in parent_models
                      if m["attributes"]["daybreak.llm.round"] == 1)
    p_model_r2 = next(m for m in parent_models
                      if m["attributes"]["daybreak.llm.round"] == 2)
    assert p_model_r1["attributes"]["daybreak.llm.tool_calls.count"] == 2

    # 2 个子 Agent 工具 span：父均为父 round1 模型 span
    sub_tools = [t for t in _by_type(records, "tool")
                 if t["attributes"]["daybreak.tool.kind"] == "subagent"]
    assert len(sub_tools) == 2
    assert {t["attributes"]["gen_ai.tool.name"] for t in sub_tools} == {
        "subagent_a", "subagent_b"}
    assert {t["attributes"]["gen_ai.tool.call.id"] for t in sub_tools} == {
        "c_a", "c_b"}
    for tool in sub_tools:
        assert tool["parent_span_id"] == p_model_r1["span_id"]
        assert tool["trace_id"] == root["trace_id"]
        assert tool["attributes"]["daybreak.tool.round"] == 1
        assert tool["attributes"]["daybreak.tool.subagent"] is True
        _assert_ok_span(tool)

    # 每个子 Agent 工具 span 下恰好 1 个嵌套 invoke_agent 根 span
    for tool in sub_tools:
        children = [r for r in records if r["parent_span_id"] == tool["span_id"]]
        nested_agents = [c for c in children
                         if c["attributes"].get("daybreak.call.type") == "agent"]
        assert len(nested_agents) == 1
        nested = nested_agents[0]
        assert nested["trace_id"] == root["trace_id"]
        assert nested["name"].startswith("invoke_agent")
        assert nested["attributes"]["daybreak.depth"] == 1
        assert nested["attributes"]["daybreak.agent.depth"] == 1
        _assert_ok_span(nested)
        # 嵌套模型 span 父为嵌套 agent span
        nested_models = [m for m in _by_type(records, "model")
                         if m["parent_span_id"] == nested["span_id"]]
        assert nested_models
        for m in nested_models:
            _assert_ok_span(m)
            assert m["trace_id"] == root["trace_id"]

    # 子 A 内部再触发一次 builtin 工具：父为子 A round1 模型 span
    builtin_tools = [t for t in _by_type(records, "tool")
                     if t["attributes"]["daybreak.tool.kind"] == "builtin"]
    assert len(builtin_tools) == 1
    child_tool = builtin_tools[0]
    child_model = [m for m in _by_type(records, "model")
                   if m["span_id"] == child_tool["parent_span_id"]][0]
    assert child_model["attributes"]["daybreak.llm.round"] == 1
    assert child_model["attributes"]["daybreak.llm.tool_calls.count"] == 1
    child_agent = [a for a in _by_type(records, "agent")
                   if a["span_id"] == child_model["parent_span_id"]][0]
    assert child_agent["attributes"]["daybreak.depth"] == 1
    assert child_agent["parent_span_id"] in {t["span_id"] for t in sub_tools}
    _assert_ok_span(child_tool)
    # 父第二轮模型 span 仍直接挂在父根 span 下（未误挂到工具/模型下）
    assert p_model_r2["parent_span_id"] == root["span_id"]


def test_fanout_subagent_error_counted_once(exporter, subagent_root, iso_root):
    subagent_service.save_subagent({
        "id": "a", "name": "A", "max_steps": 3,
        "tools_mode": "custom", "tools": ["builtin:list_files"],
    })
    subagent_service.save_subagent({
        "id": "b", "name": "B", "max_steps": 3,
        "tools_mode": "custom", "tools": ["builtin:list_files"],
    })
    parent_calls = {"n": 0}

    def fake_chat(messages, **kwargs):
        parent_calls["n"] += 1
        if parent_calls["n"] == 1:
            return _tool_call_response([
                _tool_call("c_bad", "subagent_a", {"task": "坏任务"}),
                _tool_call("c_ok", "subagent_b", {"task": "好任务"}),
            ], model="parent-model")
        return _final_response("父汇总", model="parent-model")

    def subagent_runner(entry, args, timeout):
        if str(args.get("task")) == "坏任务":
            return {"ok": False, "error": "boom"}
        return {"content": "子成功"}

    out = agent_service.run_agent(
        {"prompt": "并发任务", "tools": ["subagent:a", "subagent:b"],
         "max_steps": 3, "model": "parent-model",
         "base_url": "https://fake/v1", "api_key": "sk"},
        chat_fn=fake_chat, subagent_runner=subagent_runner,
    )
    assert out["content"] == "父汇总"
    records = _records(exporter)
    _validate(records)
    root = [r for r in records if r["parent_span_id"] == ""][0]
    _assert_ok_span(root)
    assert root["attributes"]["daybreak.agent.tool_calls.count"] == 2
    assert root["attributes"]["daybreak.agent.tool_errors.count"] == 1

    tools = {t["attributes"]["gen_ai.tool.call.id"]: t
             for t in _by_type(records, "tool")}
    assert set(tools) == {"c_bad", "c_ok"}
    _assert_error_span(tools["c_bad"], "TOOL_RETURNED_ERROR",
                       message_contains="boom")
    _assert_ok_span(tools["c_ok"])


def test_sequential_subagent_nested_trace(exporter, subagent_root, iso_root):
    """单个子 Agent 走顺序工具路径：嵌套根 span 父为对应工具 span。"""
    subagent_service.save_subagent({"id": "a", "name": "A", "max_steps": 2})
    parent_calls = {"n": 0}

    def fake_chat(messages, **kwargs):
        user = _last_user(messages)
        if user == "单任务":
            return _final_response("子结果", model="child-model")
        parent_calls["n"] += 1
        if parent_calls["n"] == 1:
            return _tool_call_response([
                _tool_call("c_single", "subagent_a", {"task": "单任务"})])
        return _final_response("父汇总", model="parent-model")

    out = agent_service.run_agent(
        {"prompt": "顺序子 Agent", "tools": ["subagent:a"],
         "max_steps": 3, "model": "parent-model",
         "base_url": "https://fake/v1", "api_key": "sk"},
        chat_fn=fake_chat,
    )
    assert out["content"] == "父汇总"
    records = _records(exporter)
    _validate(records)
    assert len(records) == 6  # 根 + 父 2 模型 + 工具 + 子根 + 子模型
    root = [r for r in records if r["parent_span_id"] == ""][0]
    _assert_ok_span(root)
    parent_models = [m for m in _by_type(records, "model")
                     if m["parent_span_id"] == root["span_id"]]
    assert len(parent_models) == 2
    p_r1 = next(m for m in parent_models
                if m["attributes"]["daybreak.llm.round"] == 1)
    tool = _by_type(records, "tool")[0]
    assert tool["parent_span_id"] == p_r1["span_id"]
    assert tool["attributes"]["daybreak.tool.kind"] == "subagent"
    assert tool["attributes"]["daybreak.tool.subagent"] is True
    _assert_ok_span(tool)
    nested = [a for a in _by_type(records, "agent")
              if a["parent_span_id"] == tool["span_id"]]
    assert len(nested) == 1
    assert nested[0]["attributes"]["daybreak.depth"] == 1
    assert nested[0]["trace_id"] == root["trace_id"]
    child_model = [m for m in _by_type(records, "model")
                   if m["parent_span_id"] == nested[0]["span_id"]]
    assert len(child_model) == 1
    _assert_ok_span(child_model[0])


# ============================ 7. 禁用 / 降级 / 重复配置 ============================

def test_disabled_tracing_zero_spans_behavior_unchanged():
    def fake_chat(messages, **kwargs):
        return _final_response("完成")

    assert otel_tracing.is_tracing_enabled() is False
    events: list = []
    out = agent_service.run_agent(
        {"prompt": "禁用", "model": "m",
         "base_url": "https://fake/v1", "api_key": "sk"},
        chat_fn=fake_chat, event_fn=events.append,
    )
    assert out["content"] == "完成"
    assert out["usage"]["total_tokens"] == 5
    names = [e["event"] for e in events]
    assert names[0] == "agent_start"
    assert "model_end" in names
    assert names[-1] == "agent_end"

    if _HAS_OTEL:
        exp = InMemorySpanExporter()
        otel_tracing.configure_tracing(enabled=False, exporter=exp)
        assert otel_tracing.is_tracing_enabled() is False
        out2 = agent_service.run_agent(
            {"prompt": "禁用2", "model": "m",
             "base_url": "https://fake/v1", "api_key": "sk"},
            chat_fn=fake_chat,
        )
        assert out2["content"] == "完成"
        assert exp.get_finished_spans() == ()


@pytest.mark.parametrize("env_name,env_value", [
    ("DAYBREAK_OTEL_ENABLED", "false"),
    ("OTEL_SDK_DISABLED", "true"),
])
def test_env_disable_tracing_produces_no_spans(monkeypatch, env_name, env_value):
    if not _HAS_OTEL:
        pytest.skip("opentelemetry-sdk 不可用")
    other = ("OTEL_SDK_DISABLED" if env_name == "DAYBREAK_OTEL_ENABLED"
             else "DAYBREAK_OTEL_ENABLED")
    monkeypatch.delenv(other, raising=False)
    monkeypatch.setenv(env_name, env_value)
    otel_tracing.reset_tracing()
    exp = InMemorySpanExporter()
    otel_tracing.configure_tracing(exporter=exp)
    assert otel_tracing.is_tracing_enabled() is False

    def fake_chat(messages, **kwargs):
        return _final_response("禁用完成")

    out = agent_service.run_agent(
        {"prompt": "环境变量禁用", "model": "m",
         "base_url": "https://fake/v1", "api_key": "sk"},
        chat_fn=fake_chat,
    )
    assert out["content"] == "禁用完成"
    assert exp.get_finished_spans() == ()


def test_jsonl_exporter_writes_valid_records(monkeypatch, tmp_path):
    if not _HAS_OTEL:
        pytest.skip("opentelemetry-sdk 不可用")
    import time as _time
    import opentelemetry.sdk.trace as _sdk_trace
    clock = {"ns": 1_800_000_000_000_000_000}

    def _fake_time_ns():
        clock["ns"] += 100_000
        return clock["ns"]

    monkeypatch.setattr(_time, "time_ns", _fake_time_ns)
    monkeypatch.setattr(_sdk_trace, "time_ns", _fake_time_ns)
    traces_file = tmp_path / "traces.jsonl"
    monkeypatch.delenv("OTEL_SDK_DISABLED", raising=False)
    monkeypatch.delenv("OTEL_EXPORTER_OTLP_ENDPOINT", raising=False)
    monkeypatch.delenv("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", raising=False)
    monkeypatch.setenv("DAYBREAK_OTEL_ENABLED", "true")
    monkeypatch.setenv("DAYBREAK_OTEL_TRACES_FILE", str(traces_file))
    otel_tracing.reset_tracing()
    otel_tracing.configure_tracing()
    assert otel_tracing.is_tracing_enabled() is True

    def fake_chat(messages, **kwargs):
        return _final_response("JSONL完成", model="fake-model")

    out = agent_service.run_agent(
        {"prompt": "本地 JSONL", "model": "test-model",
         "base_url": "https://fake/v1", "api_key": "sk-test"},
        chat_fn=fake_chat,
    )
    assert out["content"] == "JSONL完成"
    otel_tracing.shutdown_tracing()
    assert traces_file.exists()
    lines = [ln for ln in traces_file.read_text(encoding="utf-8").splitlines()
             if ln.strip()]
    records = [json.loads(ln) for ln in lines]
    assert len(records) == 2  # 根 + 模型
    assert len({r["span_id"] for r in records}) == 2
    _validate(records)
    roots = [r for r in records if r["parent_span_id"] == ""]
    assert len(roots) == 1
    _assert_ok_span(roots[0])
    assert len(_by_type(records, "model")) == 1


def test_repeated_configure_no_duplicate_spans():
    if not _HAS_OTEL:
        pytest.skip("opentelemetry-sdk 不可用")
    exp1 = InMemorySpanExporter()
    exp2 = InMemorySpanExporter()
    provider = TracerProvider()
    otel_tracing.configure_tracing(provider=provider, exporter=exp1)
    otel_tracing.configure_tracing(provider=provider, exporter=exp2)

    def fake_chat(messages, **kwargs):
        return _final_response("完成")

    agent_service.run_agent(
        {"prompt": "重复配置", "model": "m",
         "base_url": "https://fake/v1", "api_key": "sk"},
        chat_fn=fake_chat,
    )
    records = _records(exp1)
    assert len(records) == 2
    assert len({r["span_id"] for r in records}) == 2
    assert exp2.get_finished_spans() == ()
    _validate(records)


def test_otel_unavailable_noop(monkeypatch):
    monkeypatch.setattr(otel_tracing, "_OTEL_AVAILABLE", False)
    exp = InMemorySpanExporter()
    otel_tracing.configure_tracing(provider=TracerProvider(), exporter=exp)
    assert otel_tracing.is_tracing_enabled() is False

    def fake_chat(messages, **kwargs):
        return _final_response("完成")

    out = agent_service.run_agent(
        {"prompt": "不可用", "model": "m",
         "base_url": "https://fake/v1", "api_key": "sk"},
        chat_fn=fake_chat,
    )
    assert out["content"] == "完成"
    assert exp.get_finished_spans() == ()


# ============================ 8. 密钥脱敏 ============================

def test_secrets_masked_in_span_summaries(exporter, monkeypatch):
    monkeypatch.setattr(plugin_service, "get_plugin",
                        lambda plugin_id: _echo_manifest())
    rounds = {"n": 0}
    secret_args = {
        "api_key": "sk-secret123456",
        "token": "tok-SECRET-abc",
        "text": "Bearer secret-token-xyz",
        "prompt": "hello",
    }

    def fake_chat(messages, **kwargs):
        rounds["n"] += 1
        if rounds["n"] == 1:
            tool_name = kwargs["tools"][0]["function"]["name"]
            return _tool_call_response([
                _tool_call("c_sec", tool_name, secret_args)])
        return _final_response("完成")

    out = agent_service.run_agent(
        {"prompt": "请用 sk-secret123456 和 Bearer secret-token-xyz 调用工具",
         "tools": ["plugin:demo:echo"], "model": "test-model",
         "base_url": "https://fake/v1", "api_key": "sk-test-key-123456"},
        chat_fn=fake_chat,
        tool_runner=lambda name, args, timeout: {"echo": "ok"},
    )
    assert out["content"] == "完成"
    records = _records(exporter)
    _validate(records)
    blob = json.dumps(records, ensure_ascii=False, default=str)
    assert "sk-secret123456" not in blob
    assert "sk-test-key-123456" not in blob
    assert "tok-SECRET-abc" not in blob
    assert "Bearer secret-token-xyz" not in blob
    tool_span = _by_type(records, "tool")[0]
    tool_summary = tool_span["attributes"]["daybreak.input.summary"]
    assert "***" in tool_summary
    model_span = _by_type(records, "model")[0]
    model_summary = model_span["attributes"]["daybreak.input.summary"]
    assert "sk-secret123456" not in model_summary
    assert "Bearer secret-token-xyz" not in model_summary
