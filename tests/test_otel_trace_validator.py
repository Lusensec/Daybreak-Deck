"""tests/test_otel_trace_validator.py：链路校验器合法样例与 V1–V15 负例。"""
from __future__ import annotations

import copy
import sys
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from bridge.otel_trace_validator import (  # noqa: E402
    ValidationResult,
    build_span_tree,
    validate_trace_records,
)

TRACE_ID = "1" * 32
TRACE_ID_2 = "2" * 32
T0 = 1_800_000_000_000_000_000  # 纳秒基准时间
MS = 1_000_000


# ============================ 构造辅助 ============================

def _iso(ns: int) -> str:
    sec, rem = divmod(ns, 1_000_000_000)
    ms = rem // 1_000_000
    dt = datetime.fromtimestamp(sec, tz=timezone.utc)
    return dt.strftime("%Y-%m-%dT%H:%M:%S.") + f"{ms:03d}Z"


def _common_attrs(call_id: str, call_type: str, target: str, depth: int,
                  start: int, end: int, status: str,
                  input_summary: str = "{}") -> dict:
    return {
        "daybreak.call.id": call_id,
        "daybreak.call.type": call_type,
        "daybreak.call.target": target,
        "daybreak.input.summary": input_summary,
        "daybreak.timestamp.start": _iso(start),
        "daybreak.timestamp.end": _iso(end),
        "daybreak.status": status,
        "daybreak.depth": depth,
    }


def _exception_event(code: str, message: str, exc_type: str | None = None,
                     stacktrace: str = "", timestamp: int = T0) -> dict:
    return {
        "name": "exception",
        "attributes": {
            "exception.type": exc_type or code,
            "exception.message": message,
            "exception.stacktrace": stacktrace,
            "daybreak.error.code": code,
            "daybreak.error.message": message,
        },
        "timestamp": timestamp,
    }


def _apply_error(rec: dict, code: str, message: str = "boom",
                 exc_type: str | None = None,
                 stacktrace: str = "Traceback (most recent call last):\n...") -> dict:
    rec["attributes"].update({
        "error.type": code,
        "daybreak.error.code": code,
        "daybreak.error.message": message,
        "daybreak.status": "error",
    })
    rec["status"] = {"code": "ERROR", "message": f"{code}: {message}"}
    rec["events"] = [_exception_event(code, message, exc_type, stacktrace)]
    return rec


def _record(*, trace_id: str, span_id: str, parent: str, name: str,
            kind: str, start: int, end: int, attributes: dict,
            status: str = "OK", events: list | None = None) -> dict:
    return {
        "trace_id": trace_id,
        "span_id": span_id,
        "parent_span_id": parent,
        "name": name,
        "kind": kind,
        "start_time": start,
        "end_time": end,
        "attributes": dict(attributes),
        "events": list(events or []),
        "status": {"code": status, "message": ""},
        "resource": {"service.name": "daybreak-deck-bridge"},
    }


def _agent_record(*, trace_id: str = TRACE_ID, span_id: str = "0000000000000001",
                  parent: str = "", call_id: str = "a" * 32, depth: int = 0,
                  start: int = T0, end: int = T0 + 100 * MS, status: str = "ok",
                  target: str = "agent", error: tuple | None = None) -> dict:
    attrs = _common_attrs(call_id, "agent", target, depth, start, end, status)
    attrs.update({
        "gen_ai.operation.name": "invoke_agent",
        "daybreak.agent.depth": depth,
        "daybreak.agent.max_steps": 3,
        "daybreak.agent.tools.count": 1,
        "gen_ai.request.model": "test-model",
    })
    events: list = []
    code = "OK"
    if status == "error":
        code = "ERROR"
        err_code, err_msg = error or ("NODE_AGENT_FAILED", "agent failed")
        attrs.update({
            "error.type": err_code,
            "daybreak.error.code": err_code,
            "daybreak.error.message": err_msg,
        })
        events = [_exception_event(err_code, err_msg, "AgentError")]
    return _record(
        trace_id=trace_id, span_id=span_id, parent=parent,
        name=f"invoke_agent {target}", kind="INTERNAL",
        start=start, end=end, attributes=attrs, status=code, events=events,
    )


def _model_record(*, trace_id: str = TRACE_ID, span_id: str = "0000000000000002",
                  parent: str = "0000000000000001", call_id: str = "b" * 32,
                  round_no: int = 1, attempt: int = 1,
                  start: int = T0 + 10 * MS, end: int = T0 + 40 * MS,
                  status: str = "ok", tool_calls_count: int = 1,
                  depth: int = 0, target: str = "test-model",
                  error: tuple | None = None,
                  extra_attrs: dict | None = None) -> dict:
    attrs = _common_attrs(call_id, "model", target, depth, start, end, status)
    attrs.update({
        "gen_ai.operation.name": "chat",
        "gen_ai.system": "openai",
        "gen_ai.request.model": "test-model",
        "gen_ai.response.model": "test-model",
        "gen_ai.usage.input_tokens": 10,
        "gen_ai.usage.output_tokens": 5,
        "daybreak.llm.protocol": "chat_completions",
        "daybreak.llm.stream": False,
        "daybreak.llm.round": round_no,
        "daybreak.llm.attempt": attempt,
        "daybreak.llm.tools.count": 1,
        "daybreak.llm.tool_calls.count": tool_calls_count,
        "daybreak.llm.input_tokens": 10,
        "daybreak.llm.output_tokens": 5,
        "daybreak.messages.count": 1,
        "daybreak.input.chars": 5,
        "daybreak.output.chars": 0,
        "daybreak.output.summary": '{"model":"test-model","finish_reason":"tool_calls"}',
    })
    events: list = []
    code = "OK"
    if status == "error":
        code = "ERROR"
        err_code, err_msg = error or ("LLM_NETWORK_ERROR", "network down")
        attrs.update({
            "error.type": err_code,
            "daybreak.error.code": err_code,
            "daybreak.error.message": err_msg,
            "daybreak.llm.error_code": err_code,
            "daybreak.llm.retryable": True,
        })
        events = [_exception_event(err_code, err_msg, "LLMError", "Traceback\nLLMError")]
    if extra_attrs:
        attrs.update(extra_attrs)
    return _record(
        trace_id=trace_id, span_id=span_id, parent=parent,
        name=f"chat {target}", kind="CLIENT",
        start=start, end=end, attributes=attrs, status=code, events=events,
    )


def _tool_record(*, trace_id: str = TRACE_ID, span_id: str = "0000000000000003",
                 parent: str = "0000000000000002", call_id: str = "c" * 32,
                 round_no: int = 1, tool_name: str = "demo_tool",
                 tool_kind: str = "builtin", start: int = T0 + 40 * MS,
                 end: int = T0 + 60 * MS, status: str = "ok", depth: int = 0,
                 error: tuple | None = None,
                 extra_attrs: dict | None = None) -> dict:
    attrs = _common_attrs(call_id, "tool", tool_name, depth, start, end, status)
    attrs.update({
        "gen_ai.operation.name": "execute_tool",
        "gen_ai.tool.name": tool_name,
        "gen_ai.tool.call.id": "call_1",
        "gen_ai.tool.type": "function",
        "daybreak.tool.kind": tool_kind,
        "daybreak.tool.round": round_no,
        "daybreak.tool.subagent": tool_kind == "subagent",
        "daybreak.tool.approval": "not_required",
        "daybreak.input.chars": 2,
        "daybreak.output.chars": 2,
        "daybreak.output.summary": "ok",
    })
    events: list = []
    code = "OK"
    if status == "error":
        code = "ERROR"
        err_code, err_msg = error or ("TOOL_EXECUTION_FAILED", "tool failed")
        attrs.update({
            "error.type": err_code,
            "daybreak.error.code": err_code,
            "daybreak.error.message": err_msg,
        })
        events = [_exception_event(err_code, err_msg, "RuntimeError")]
    if extra_attrs:
        attrs.update(extra_attrs)
    return _record(
        trace_id=trace_id, span_id=span_id, parent=parent,
        name=f"execute_tool {tool_name}", kind="INTERNAL",
        start=start, end=end, attributes=attrs, status=code, events=events,
    )


def _valid_records() -> list[dict]:
    """合法基础链路：根 Agent → 模型（返回 1 个工具调用）→ 工具。"""
    return [
        _agent_record(),
        _model_record(tool_calls_count=1),
        _tool_record(),
    ]


def _valid_nested_records() -> list[dict]:
    """合法嵌套链路：根 Agent → 模型 → 子 Agent 工具 → 嵌套 Agent → 模型 → 工具。"""
    return [
        _agent_record(end=T0 + 200 * MS),
        _model_record(
            span_id="0000000000000002", parent="0000000000000001",
            call_id="b" * 32, round_no=1, attempt=1,
            start=T0 + 10 * MS, end=T0 + 40 * MS, tool_calls_count=1,
        ),
        _tool_record(
            span_id="0000000000000003", parent="0000000000000002",
            call_id="c" * 32, tool_name="subagent:helper", tool_kind="subagent",
            start=T0 + 40 * MS, end=T0 + 150 * MS,
        ),
        _agent_record(
            span_id="0000000000000004", parent="0000000000000003",
            call_id="d" * 32, depth=1, target="helper",
            start=T0 + 45 * MS, end=T0 + 145 * MS,
        ),
        _model_record(
            span_id="0000000000000005", parent="0000000000000004",
            call_id="e" * 32, round_no=1, attempt=1, depth=1,
            start=T0 + 50 * MS, end=T0 + 80 * MS, tool_calls_count=1,
        ),
        _tool_record(
            span_id="0000000000000006", parent="0000000000000005",
            call_id="f" * 32, round_no=1, tool_name="inner_tool",
            tool_kind="builtin", start=T0 + 80 * MS, end=T0 + 100 * MS,
            depth=1,
        ),
    ]


def _errors_of(records: list[dict], **kwargs) -> list[str]:
    result = validate_trace_records(records, **kwargs)
    return result.errors


def _assert_rule(records: list[dict], rule: str, keyword: str = "") -> None:
    result = validate_trace_records(records)
    assert not result.ok, f"expected errors for {rule}, got ok"
    matched = [e for e in result.errors if rule in e]
    assert matched, f"expected {rule} error, got: {result.errors}"
    if keyword:
        assert any(keyword in e for e in matched), \
            f"expected keyword '{keyword}' in {matched}"


# ============================ 合法样例 ============================

def test_validation_result_ok_property():
    assert ValidationResult().ok
    assert not ValidationResult(errors=["x"]).ok
    assert ValidationResult(warnings=["w"]).ok


def test_valid_basic_trace_passes():
    result = validate_trace_records(_valid_records())
    assert result.ok, result.errors
    assert result.errors == []


def test_valid_nested_subagent_trace_passes():
    result = validate_trace_records(_valid_nested_records())
    assert result.ok, result.errors


def test_valid_standalone_model_root_passes():
    records = [_model_record(
        span_id="0000000000000010", parent="", call_id="9" * 32,
        round_no=0, attempt=1, tool_calls_count=0,
        start=T0, end=T0 + 30 * MS, depth=0,
    )]
    result = validate_trace_records(records)
    assert result.ok, result.errors


def test_valid_fanout_sibling_tools_pass():
    records = [
        _agent_record(),
        _model_record(tool_calls_count=2),
        _tool_record(span_id="0000000000000003", call_id="c" * 32,
                     start=T0 + 40 * MS, end=T0 + 70 * MS),
        _tool_record(span_id="0000000000000004", call_id="d" * 32,
                     tool_name="second_tool", start=T0 + 45 * MS,
                     end=T0 + 65 * MS),
    ]
    result = validate_trace_records(records)
    assert result.ok, result.errors


def test_valid_retry_then_success_passes():
    records = [
        _agent_record(),
        _model_record(span_id="0000000000000002", call_id="b" * 32,
                      round_no=1, attempt=1, status="error",
                      start=T0 + 10 * MS, end=T0 + 20 * MS,
                      tool_calls_count=0),
        _model_record(span_id="0000000000000003", call_id="c" * 32,
                      round_no=1, attempt=2, status="ok",
                      start=T0 + 25 * MS, end=T0 + 40 * MS,
                      tool_calls_count=1),
        _tool_record(span_id="0000000000000004", parent="0000000000000003",
                     call_id="d" * 32, start=T0 + 40 * MS, end=T0 + 60 * MS),
    ]
    result = validate_trace_records(records)
    assert result.ok, result.errors


# ============================ V1 唯一性 ============================

def test_v1_duplicate_span_id():
    records = _valid_records()
    records.append(copy.deepcopy(records[2]))
    _assert_rule(records, "V1", "duplicate span_id")


def test_v1_duplicate_call_id():
    records = _valid_records()
    records[2]["attributes"]["daybreak.call.id"] = records[1]["attributes"]["daybreak.call.id"]
    _assert_rule(records, "V1", "duplicate daybreak.call.id")


# ============================ V2 格式 ============================

def test_v2_invalid_trace_id():
    records = _valid_records()
    records[0]["trace_id"] = "xyz"
    _assert_rule(records, "V2", "trace_id")


def test_v2_invalid_span_id():
    records = _valid_records()
    records[0]["span_id"] = "short"
    _assert_rule(records, "V2", "span_id")


def test_v2_invalid_parent_id():
    records = _valid_records()
    records[2]["parent_span_id"] = "ZZZZ"
    _assert_rule(records, "V2", "parent_span_id")


def test_v2_start_after_end():
    records = _valid_records()
    records[0]["start_time"] = T0 + 200 * MS
    records[0]["end_time"] = T0 + 100 * MS
    _assert_rule(records, "V2", "start_time > end_time")


# ============================ V3 父存在 / 跨 trace / 环 ============================

def test_v3_missing_parent():
    records = _valid_records()
    records[2]["parent_span_id"] = "ffffffffffffffff"
    _assert_rule(records, "V3", "missing parent")


def test_v3_cross_trace_parent():
    records = _valid_records()
    records.append(_agent_record(
        trace_id=TRACE_ID_2, span_id="0000000000000099",
        call_id="9" * 32, target="other", start=T0, end=T0 + 100 * MS,
    ))
    records[2]["parent_span_id"] = "0000000000000099"
    _assert_rule(records, "V3", "different trace")


def test_v3_cycle_detected():
    records = [
        _agent_record(span_id="0000000000000001", parent="0000000000000002",
                      call_id="a" * 32),
        _model_record(span_id="0000000000000002", parent="0000000000000001",
                      call_id="b" * 32, tool_calls_count=0),
    ]
    _assert_rule(records, "V3", "cycle")


# ============================ V4 单根 ============================

def test_v4_no_root():
    records = _valid_records()
    records[0]["parent_span_id"] = "ffffffffffffffff"
    _assert_rule(records, "V4", "no root")


def test_v4_multiple_roots():
    records = _valid_records()
    records.append(_agent_record(
        span_id="0000000000000009", parent="", call_id="8" * 32,
        target="second", start=T0 + 200 * MS, end=T0 + 300 * MS,
    ))
    _assert_rule(records, "V4", "root spans")


# ============================ V5 名称 / kind / operation ============================

def test_v5_agent_name_wrong():
    records = _valid_records()
    records[0]["name"] = "agent_run"
    _assert_rule(records, "V5", "invoke_agent")


def test_v5_agent_kind_wrong():
    records = _valid_records()
    records[0]["kind"] = "SERVER"
    _assert_rule(records, "V5", "INTERNAL")


def test_v5_model_name_wrong():
    records = _valid_records()
    records[1]["name"] = "model call"
    _assert_rule(records, "V5", "chat")


def test_v5_model_kind_wrong():
    records = _valid_records()
    records[1]["kind"] = "INTERNAL"
    _assert_rule(records, "V5", "CLIENT")


def test_v5_model_operation_wrong():
    records = _valid_records()
    records[1]["attributes"]["gen_ai.operation.name"] = "invoke_agent"
    _assert_rule(records, "V5", "operation")


def test_v5_tool_name_wrong():
    records = _valid_records()
    records[2]["name"] = "run_tool"
    _assert_rule(records, "V5", "execute_tool")


def test_v5_tool_kind_wrong():
    records = _valid_records()
    records[2]["kind"] = "CLIENT"
    _assert_rule(records, "V5", "INTERNAL")


def test_v5_tool_operation_wrong():
    records = _valid_records()
    records[2]["attributes"]["gen_ai.operation.name"] = "chat"
    _assert_rule(records, "V5", "operation")


# ============================ V6 Agent 层级 / depth ============================

def test_v6_root_agent_depth_nonzero():
    records = _valid_records()
    records[0]["attributes"]["daybreak.depth"] = 1
    _assert_rule(records, "V6", "depth must be 0")


def test_v6_nested_agent_parent_must_be_tool():
    records = _valid_nested_records()
    # 嵌套 Agent 直接挂到模型下
    records[3]["parent_span_id"] = "0000000000000002"
    _assert_rule(records, "V6", "parent must be tool")


def test_v6_nested_agent_depth_wrong():
    records = _valid_nested_records()
    records[3]["attributes"]["daybreak.depth"] = 2
    records[3]["attributes"]["daybreak.agent.depth"] = 2
    _assert_rule(records, "V6", "expected 1")


def test_v6_agent_under_agent_not_allowed():
    records = _valid_nested_records()
    # 嵌套 Agent 挂到根 Agent 下
    records[3]["parent_span_id"] = "0000000000000001"
    _assert_rule(records, "V6", "parent must be tool")


# ============================ V7 模型父 / attempt ============================

def test_v7_model_parent_must_be_agent():
    records = _valid_nested_records()
    # 把嵌套模型挂到工具 span 下（父类型不是 agent）
    records[4]["parent_span_id"] = "0000000000000003"
    _assert_rule(records, "V7", "parent must be agent")


def test_v7_model_round_must_be_positive_in_agent():
    records = _valid_records()
    records[1]["attributes"]["daybreak.llm.round"] = 0
    _assert_rule(records, "V7", "round")


def test_v7_model_attempt_must_be_positive():
    records = _valid_records()
    records[1]["attributes"]["daybreak.llm.attempt"] = 0
    _assert_rule(records, "V7", "attempt")


def test_v7_duplicate_attempt_same_round():
    records = [
        _agent_record(),
        _model_record(span_id="0000000000000002", call_id="b" * 32,
                      round_no=1, attempt=1, status="error",
                      start=T0 + 10 * MS, end=T0 + 20 * MS,
                      tool_calls_count=0),
        _model_record(span_id="0000000000000003", call_id="c" * 32,
                      round_no=1, attempt=1, status="ok",
                      start=T0 + 25 * MS, end=T0 + 40 * MS,
                      tool_calls_count=1),
        _tool_record(span_id="0000000000000004", parent="0000000000000003",
                     call_id="d" * 32, start=T0 + 40 * MS, end=T0 + 60 * MS),
    ]
    _assert_rule(records, "V7", "duplicate attempt")


def test_v7_model_time_outside_parent():
    records = _valid_records()
    records[1]["end_time"] = T0 + 150 * MS
    records[1]["attributes"]["daybreak.timestamp.end"] = _iso(T0 + 150 * MS)
    _assert_rule(records, "V7", "not contained")


# ============================ V8 工具父规则 ============================

def test_v8_tool_parent_root_not_allowed():
    records = _valid_records()
    records[2]["parent_span_id"] = "0000000000000001"
    _assert_rule(records, "V8", "parent must be model")


def test_v8_tool_parent_failed_model():
    records = [
        _agent_record(),
        _model_record(span_id="0000000000000002", call_id="b" * 32,
                      round_no=1, attempt=1, status="error",
                      start=T0 + 10 * MS, end=T0 + 40 * MS,
                      tool_calls_count=0),
        _tool_record(span_id="0000000000000003", parent="0000000000000002",
                     call_id="c" * 32, start=T0 + 40 * MS, end=T0 + 60 * MS),
    ]
    _assert_rule(records, "V8", "status is not ok")


def test_v8_tool_round_mismatch():
    records = _valid_records()
    records[2]["attributes"]["daybreak.tool.round"] = 2
    _assert_rule(records, "V8", "round")


def test_v8_tool_parent_missing():
    records = _valid_records()
    records[2]["parent_span_id"] = "eeeeeeeeeeeeeeee"
    _assert_rule(records, "V8", "missing")


# ============================ V9 模型→工具数量一致性 ============================

def test_v9_tool_count_mismatch():
    records = _valid_records()
    records[1]["attributes"]["daybreak.llm.tool_calls.count"] = 2
    _assert_rule(records, "V9", "tool children")


def test_v9_no_tool_calls_but_child():
    records = _valid_records()
    records[1]["attributes"]["daybreak.llm.tool_calls.count"] = 0
    _assert_rule(records, "V9", "no tool_calls")


def test_v9_failed_model_must_not_have_tool_child():
    records = _valid_records()
    _apply_error(records[1], "LLM_HTTP_ERROR", "bad gateway", "LLMError")
    records[1]["attributes"]["daybreak.llm.tool_calls.count"] = 0
    _assert_rule(records, "V9", "failed model")


# ============================ V10 重试规则 ============================

def test_v10_attempts_not_consecutive():
    records = [
        _agent_record(),
        _model_record(span_id="0000000000000002", call_id="b" * 32,
                      round_no=1, attempt=1, status="error",
                      start=T0 + 10 * MS, end=T0 + 20 * MS,
                      tool_calls_count=0),
        _model_record(span_id="0000000000000003", call_id="c" * 32,
                      round_no=1, attempt=3, status="ok",
                      start=T0 + 25 * MS, end=T0 + 40 * MS,
                      tool_calls_count=1),
        _tool_record(span_id="0000000000000004", parent="0000000000000003",
                     call_id="d" * 32, start=T0 + 40 * MS, end=T0 + 60 * MS),
    ]
    _assert_rule(records, "V10", "not consecutive")


def test_v10_attempt_after_success_not_allowed():
    records = [
        _agent_record(),
        _model_record(span_id="0000000000000002", call_id="b" * 32,
                      round_no=1, attempt=1, status="ok",
                      start=T0 + 10 * MS, end=T0 + 25 * MS,
                      tool_calls_count=0),
        _model_record(span_id="0000000000000003", call_id="c" * 32,
                      round_no=1, attempt=2, status="error",
                      start=T0 + 30 * MS, end=T0 + 40 * MS,
                      tool_calls_count=0),
    ]
    _assert_rule(records, "V10", "after successful attempt")


# ============================ V11 时间规则 ============================

def test_v11_tool_starts_before_model():
    records = _valid_records()
    records[2]["start_time"] = T0 + 5 * MS
    records[2]["attributes"]["daybreak.timestamp.start"] = _iso(T0 + 5 * MS)
    _assert_rule(records, "V11", "starts before parent model")


def test_v11_tool_ends_after_agent():
    records = _valid_records()
    records[2]["end_time"] = T0 + 150 * MS
    records[2]["attributes"]["daybreak.timestamp.end"] = _iso(T0 + 150 * MS)
    _assert_rule(records, "V11", "after agent ancestor")


def test_v11_child_outside_parent_general():
    records = _valid_nested_records()
    # 嵌套 Agent 结束时间超过父工具 span
    records[3]["end_time"] = T0 + 160 * MS
    records[3]["attributes"]["daybreak.timestamp.end"] = _iso(T0 + 160 * MS)
    _assert_rule(records, "V11", "outside parent")


# ============================ V12 属性完整性 / 长度 / 时间戳 ============================

def test_v12_missing_common_attr():
    records = _valid_records()
    del records[1]["attributes"]["daybreak.input.summary"]
    _assert_rule(records, "V12", "missing required attribute")


def test_v12_empty_target():
    records = _valid_records()
    records[2]["attributes"]["daybreak.call.target"] = ""
    _assert_rule(records, "V12", "daybreak.call.target")


def test_v12_input_summary_too_long():
    records = _valid_records()
    records[1]["attributes"]["daybreak.input.summary"] = "x" * 600
    _assert_rule(records, "V12", "input.summary")


def test_v12_output_summary_too_long():
    records = _valid_records()
    records[2]["attributes"]["daybreak.output.summary"] = "y" * 300
    _assert_rule(records, "V12", "output.summary")


def test_v12_error_message_too_long():
    records = _valid_records()
    _apply_error(records[2], "TOOL_EXECUTION_FAILED", "m" * 600, "RuntimeError")
    _assert_rule(records, "V12", "error.message")


def test_v12_wrong_type_depth():
    records = _valid_records()
    records[0]["attributes"]["daybreak.depth"] = "0"
    _assert_rule(records, "V12", "daybreak.depth")


def test_v12_wrong_type_stream_bool():
    records = _valid_records()
    records[1]["attributes"]["daybreak.llm.stream"] = "false"
    _assert_rule(records, "V12", "daybreak.llm.stream")


def test_v12_missing_model_fields():
    records = _valid_records()
    del records[1]["attributes"]["daybreak.llm.round"]
    _assert_rule(records, "V12", "daybreak.llm.round")


def test_v12_missing_tool_kind():
    records = _valid_records()
    del records[2]["attributes"]["daybreak.tool.kind"]
    _assert_rule(records, "V12", "daybreak.tool.kind")


def test_v12_timestamp_inconsistent_with_ns():
    records = _valid_records()
    records[0]["attributes"]["daybreak.timestamp.start"] = _iso(T0 + 5000 * MS)
    _assert_rule(records, "V12", "inconsistent")


def test_v12_timestamp_start_after_end():
    records = _valid_records()
    attrs = records[2]["attributes"]
    attrs["daybreak.timestamp.start"] = _iso(T0 + 90 * MS)
    attrs["daybreak.timestamp.end"] = _iso(T0 + 60 * MS)
    _assert_rule(records, "V12", "timestamp.start > timestamp.end")


def test_v12_invalid_iso_timestamp():
    records = _valid_records()
    records[0]["attributes"]["daybreak.timestamp.start"] = "not-a-time"
    _assert_rule(records, "V12", "ISO8601")


# ============================ V13 状态 / 异常事件 ============================

def test_v13_status_sync_mismatch():
    records = _valid_records()
    records[0]["status"] = {"code": "ERROR", "message": ""}
    _assert_rule(records, "V13", "status.code")


def test_v13_unset_status():
    records = _valid_records()
    records[0]["status"] = {"code": "UNSET", "message": ""}
    _assert_rule(records, "V13", "UNSET")


def test_v13_ok_span_with_exception_event():
    records = _valid_records()
    records[2]["events"] = [_exception_event("TOOL_EXECUTION_FAILED", "boom")]
    _assert_rule(records, "V13", "must not contain exception")


def test_v13_error_span_missing_exception_event():
    records = _valid_records()
    _apply_error(records[2], "TOOL_EXECUTION_FAILED", "boom", "RuntimeError")
    records[2]["events"] = []
    _assert_rule(records, "V13", "found 0")


def test_v13_duplicate_exception_events():
    records = _valid_records()
    _apply_error(records[2], "TOOL_EXECUTION_FAILED", "boom", "RuntimeError")
    records[2]["events"].append(copy.deepcopy(records[2]["events"][0]))
    _assert_rule(records, "V13", "duplicate exception")


def test_v13_error_span_missing_error_type():
    records = _valid_records()
    _apply_error(records[2], "TOOL_EXECUTION_FAILED", "boom", "RuntimeError")
    del records[2]["attributes"]["error.type"]
    _assert_rule(records, "V13", "error.type")


def test_v13_error_type_code_mismatch():
    records = _valid_records()
    _apply_error(records[2], "TOOL_EXECUTION_FAILED", "boom", "RuntimeError")
    records[2]["attributes"]["error.type"] = "OTHER_CODE"
    _assert_rule(records, "V13", "error.type")


def test_v13_exception_event_missing_fields():
    records = _valid_records()
    _apply_error(records[2], "TOOL_EXECUTION_FAILED", "boom", "RuntimeError")
    del records[2]["events"][0]["attributes"]["exception.stacktrace"]
    _assert_rule(records, "V13", "exception.stacktrace")


def test_v13_error_event_code_mismatch():
    records = _valid_records()
    _apply_error(records[2], "TOOL_EXECUTION_FAILED", "boom", "RuntimeError")
    records[2]["events"][0]["attributes"]["daybreak.error.code"] = "OTHER"
    _assert_rule(records, "V13", "mismatch")


# ============================ V14 脱敏扫描 ============================

def test_v14_plaintext_secret_attribute_key():
    records = _valid_records()
    records[0]["attributes"]["api_key"] = "plain-value"
    _assert_rule(records, "V14", "plaintext secret")


def test_v14_authorization_header_value():
    records = _valid_records()
    records[0]["attributes"]["authorization"] = "Bearer abcdef123456"
    _assert_rule(records, "V14", "plaintext secret")


def test_v14_bearer_token_in_summary():
    records = _valid_records()
    records[1]["attributes"]["daybreak.input.summary"] = \
        '{"prompt_preview":"Authorization: Bearer abcdef1234567890"}'
    _assert_rule(records, "V14", "Bearer")


def test_v14_sk_key_in_output():
    records = _valid_records()
    records[2]["attributes"]["daybreak.output.summary"] = \
        "key is sk-abcdef1234567890"
    _assert_rule(records, "V14", "sk-")


def test_v14_data_image_base64_leak():
    records = _valid_records()
    records[1]["attributes"]["daybreak.input.summary"] = \
        "data:image/png;base64," + "A" * 120
    _assert_rule(records, "V14", "base64")


def test_v14_long_base64_blob_leak():
    records = _valid_records()
    records[2]["attributes"]["daybreak.output.summary"] = "A" * 240
    _assert_rule(records, "V14", "base64")


def test_v14_embedded_json_secret():
    records = _valid_records()
    records[1]["attributes"]["daybreak.input.summary"] = \
        '{"api_key":"super-secret-value"}'
    _assert_rule(records, "V14", "secret")


def test_v14_url_userinfo_leak():
    records = _valid_records()
    records[2]["attributes"]["daybreak.input.summary"] = \
        "https://user:password@example.com/api"
    _assert_rule(records, "V14", "URL credentials")


def test_v14_event_attributes_scanned():
    records = _valid_records()
    _apply_error(records[2], "TOOL_EXECUTION_FAILED", "boom", "RuntimeError")
    records[2]["events"][0]["attributes"]["exception.stacktrace"] = \
        "Authorization: Bearer abcdef1234567890"
    _assert_rule(records, "V14", "Bearer")


# ============================ V15 重复上报 ============================

def test_v15_duplicate_export_same_span():
    records = _valid_records()
    records.extend(copy.deepcopy(records))
    errors = _errors_of(records)
    assert any("V1" in e and "duplicate span_id" in e for e in errors)
    assert any("V1" in e and "duplicate daybreak.call.id" in e for e in errors)


# ============================ allow_external_parents ============================

def test_allow_external_parents():
    records = [_model_record(
        span_id="0000000000000020", parent="abcdefabcdefabcd",
        call_id="7" * 32, round_no=0, attempt=1, tool_calls_count=0,
        start=T0, end=T0 + 30 * MS, depth=0,
    )]
    strict = validate_trace_records(records)
    assert not strict.ok
    assert any("V3" in e or "V4" in e or "V7" in e for e in strict.errors)
    relaxed = validate_trace_records(records, allow_external_parents=True)
    assert relaxed.ok, relaxed.errors


# ============================ build_span_tree ============================

def test_build_span_tree_structure_and_no_mutation():
    records = _valid_nested_records()
    snapshot = copy.deepcopy(records)
    tree = build_span_tree(records)
    assert records == snapshot
    assert TRACE_ID in tree
    roots = tree[TRACE_ID]
    assert len(roots) == 1
    root = roots[0]
    assert root["span_id"] == "0000000000000001"
    assert len(root["children"]) == 1
    model_node = root["children"][0]
    assert model_node["span_id"] == "0000000000000002"
    tool_node = model_node["children"][0]
    assert tool_node["span_id"] == "0000000000000003"
    nested_agent = tool_node["children"][0]
    assert nested_agent["span_id"] == "0000000000000004"
    assert len(nested_agent["children"]) == 1
    assert nested_agent["children"][0]["span_id"] == "0000000000000005"
    assert nested_agent["children"][0]["children"][0]["span_id"] == "0000000000000006"


def test_build_span_tree_multiple_traces():
    records = _valid_records() + [
        _agent_record(trace_id=TRACE_ID_2, span_id="00000000000000a1",
                      call_id="a1" * 16, target="other",
                      start=T0, end=T0 + 50 * MS),
    ]
    tree = build_span_tree(records)
    assert set(tree.keys()) == {TRACE_ID, TRACE_ID_2}
    assert len(tree[TRACE_ID]) == 1
    assert len(tree[TRACE_ID_2]) == 1
